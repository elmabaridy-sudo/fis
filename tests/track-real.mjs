// Tracking on real footage, offline: the same loop the screen runs
// (js/core/trackrun.js) over frames decoded from a real clip.
//   node tests/track-real.mjs <raw.rgba> <W> <H> <fps> <tapX> <tapY> [i0] [dur]
// Prints the counters the screen shows, plus the box every second, so a loss
// can be located instead of guessed.

import { readFileSync } from 'node:fs';
import { colorKey, colorMask, blobExtent, keyCoverage } from '../js/core/playertrack.js';
import { createRun, stepRun, finishRun } from '../js/core/trackrun.js';

const [raw, W, H, fps, tapX, tapY, i0s, durs] = process.argv.slice(2);
const w = Number(W), h = Number(H), F = Number(fps), tx = Number(tapX), ty = Number(tapY);
const i0 = Number(i0s || 3), dur = Number(durs || 3);
const gate = Number(process.argv[9] || 1.2);
const buf = readFileSync(raw);
const n = Math.floor(buf.length / (w * h * 4));
const frameAt = (i) => ({ rgba: buf.subarray(i * w * h * 4, (i + 1) * w * h * 4), w, h });
console.log(`clip ${w}x${h}, ${n} frames at ${F} fps (${(n / F).toFixed(1)} s); tap (${tx},${ty}) at frame ${i0}`);

const f0 = frameAt(i0);
const boxH = Math.max(8, Math.round(h * 0.08)), boxW = Math.max(4, Math.round(boxH * 0.5));
let box = { x: Math.round(tx - boxW / 2), y: Math.round(ty - boxH / 2), w: boxW, h: boxH };
const key = colorKey(f0.rgba, f0.w, f0.h, box);
if (!key || key.samples < 20) { console.log('REFUSED: no shirt colour under the tap'); process.exit(2); }
const cover = keyCoverage(f0.rgba, f0.w, f0.h, key);
console.log(`key rgb(${key.r},${key.g},${key.b}) covers ${(cover * 100).toFixed(1)}% of the frame`);
if (cover > 0.04) { console.log('REFUSED: that colour is the pitch/background, not a player'); process.exit(3); }
const m0 = colorMask(f0.rgba, f0.w, f0.h, key);
const ext0 = blobExtent(m0, f0.w, f0.h, box);
if (ext0 && ext0.h >= 8) box = { x: ext0.x, y: ext0.y, w: ext0.w, h: ext0.h };
let c0 = 0;
for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) if (m0[y * f0.w + x]) c0++;
const run = createRun({ key, box, refScore: c0 / (box.w * box.h), extent: ext0, frame0: f0, fps: F, dur, jumpGate: gate });
while (!run.done && i0 + run.i < n) {
  const ev = stepRun(run, frameAt(i0 + run.i));
  const p = ev.progress;
  if (process.argv.includes('--frames')) {
    const st = run.steps[run.steps.length - 1];
    const sh = st && st.shift ? `${st.shift.dx},${st.shift.dy}` : '-';
    console.log(`   f${p.i} t=${(i0 / F + p.i / F).toFixed(2)} c=${st ? Math.round(st.x + st.w / 2) : '-'} w=${st ? st.w : '-'} h=${st ? st.h : '-'} ${st && st.lost ? 'LOST' : (st && st.unsure ? 'unsure' : 'ok')} shift=${sh}`);
  } else if (p.i % F === 0) console.log(`  ${(i0 / F + p.i / F).toFixed(1)}s conf=${p.conf} lost=${p.lost} unsure=${p.unsure} reacq=${p.reacq}`);
}
const fin = finishRun(run);
const shifts = fin.steps.map(s => s.shift).filter(Boolean);
const meanShift = shifts.length ? shifts.reduce((a, s) => a + Math.hypot(s.dx, s.dy), 0) / shifts.length : 0;
console.log(`CAMERA framesWithShift=${shifts.length}/${fin.steps.length} meanShift=${meanShift.toFixed(2)}px maxShift=${shifts.length ? Math.max(...shifts.map(s => Math.hypot(s.dx, s.dy))).toFixed(2) : '0'}`);
const held = fin.steps.filter(s => !s.lost).length, total = fin.steps.length;
console.log(`RESULT conf=${fin.conf} lost=${fin.lost} unsure=${fin.unsure} reacq=${fin.reacq} firstLost=${fin.firstLost == null ? 'none' : (i0 / F + fin.firstLost / F).toFixed(2) + 's'} held=${held}/${total} (${total ? Math.round(100 * fin.lost / total) : 0}% lost)`);
