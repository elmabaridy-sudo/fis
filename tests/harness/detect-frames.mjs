// Frame-set detector harness: runs the app's own detector (js/core/yolo.js) over
// a directory of frames and records the ball score for every frame.
//
// It exists so the numbers in the reports can be reproduced exactly, on the same
// frames, with the same thresholds. It refuses to report anything unless the
// guards in guard.mjs pass (frames decoded, count matched) — the "0 of 65" bug.
//
// Setup, in two terminals from the repo root:
//   1) python3 -m http.server 8138 --bind 127.0.0.1
//   2) google-chrome --headless=new --remote-debugging-port=9440 \
//        --user-data-dir=/tmp/fis-harness http://127.0.0.1:8138/index.html
// then:
//   node tests/harness/detect-frames.mjs --dir /tests/frames --cols 1 --rows 1 --expect 65 --out /tmp/det.json
//
// --cols/--rows split each frame into a grid before detection. The detector
// shrinks whatever it is given to 640x640, so tiles are the only way to give it
// more pixels per object. Measured on the 65-frame clip: 1x1 = 31/65 frames with
// a ball >= 0.12, 2x2 = 45/65.

import fs from 'node:fs';
import { assertDecodedFrame, assertFrameCount, summarise } from './guard.mjs';

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : dflt;
};
const dir = arg('dir', '/tests/frames');
const cols = Number(arg('cols', 1));
const rows = Number(arg('rows', 1));
const expect = Number(arg('expect', 65));
const out = arg('out', '/tmp/det.json');
const port = Number(arg('port', 9440));
const appUrl = arg('url', 'http://127.0.0.1:8138/index.html');

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = list.find(t => t.type === 'page');
if (!page) throw new Error('no page in the debug target — is Chrome running with --remote-debugging-port?');
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pend = new Map();
ws.addEventListener('message', e => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
});
await new Promise(r => ws.addEventListener('open', r));
const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
await send('Runtime.enable');

// The app page has to be up with its detector loaded; otherwise measure nothing.
if (!(await ev('!!window.__d'))) {
  await send('Page.navigate', { url: appUrl });
  await new Promise(r => setTimeout(r, 3000));
  await ev(`(async()=>{const Y=await import('/js/core/yolo.js');const d=new Y.Detector({conf:0.25,ballConf:0.02});await d.load();window.__d=d;return 'ok';})()`);
}
if (!(await ev('!!window.__d'))) throw new Error('detector did not load on the page');

const records = [];
for (let i = 1; i <= expect; i++) {
  const f = String(i).padStart(3, '0');
  const r = JSON.parse(await ev(`(async()=>{
    const im = new Image(); im.src = '${dir}/f${f}.jpg';
    await im.decode();
    const C = ${cols}, R = ${rows};
    const tw = Math.floor(im.naturalWidth / C), th = Math.floor(im.naturalHeight / R);
    let best = 0, scores = [], persons = 0, n = 0;
    for (let ry=0; ry<R; ry++) for (let rx=0; rx<C; rx++) {
      const cv = document.createElement('canvas'); cv.width=tw; cv.height=th;
      cv.getContext('2d').drawImage(im, rx*tw, ry*th, tw, th, 0, 0, tw, th);
      const d = await window.__d.detect(cv);
      n++;
      for (const b of (d.boxes||[])) {
        if (b.cls === 32) { scores.push(Math.round(b.score*1000)/1000); if (b.score > best) best = b.score; }
        else if (b.cls === 0 && b.score >= 0.25) persons++;
      }
    }
    return JSON.stringify({ i:${i}, best: Math.round(best*1000)/1000, balls: scores, persons, tiles:n, w:im.naturalWidth, h:im.naturalHeight });
  })()`));
  // The guard runs per frame: a frame that did not decode stops the run here
  // instead of quietly contributing a zero.
  assertDecodedFrame(r, `frame ${f} at ${dir}`);
  records.push(r);
  if (i % 10 === 0) process.stderr.write(`  ${i}/${expect}\n`);
}

assertFrameCount(records, expect);
const summary = summarise(records);
fs.writeFileSync(out, JSON.stringify({ meta: { dir, cols, rows, expect, summary }, frames: records }, null, 0));
console.log(JSON.stringify({ dir, cols, rows, ...summary }));
process.exit(0);
