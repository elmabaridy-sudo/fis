// Offline crossing test: runs the app's own tracking loop (js/core/trackrun.js)
// over frames decoded from the synthetic crossing clip, so identity can be
// measured without a browser. Frames come from ffmpeg:
//   ffmpeg -i /downloads/xt/cross2.mp4 -vf fps=12 -pix_fmt rgba -f rawvideo /tmp/cross2_12.rgba
// Usage: node tests/track-cross.mjs [/tmp/cross2_12.rgba]

import { readFileSync } from 'node:fs';
import { colorKey, colorMask, blobExtent, keyCoverage } from '../js/core/playertrack.js';
import { createRun, stepRun, finishRun, lastHeld } from '../js/core/trackrun.js';

const W = 640, H = 360, FPS = 12;
const path = process.argv[2] || '/tmp/cross2_12.rgba';
const raw = readFileSync(path);
const count = Math.floor(raw.length / (W * H * 4));
const frameAt = (i) => ({ rgba: raw.subarray(i * W * H * 4, (i + 1) * W * H * 4), w: W, h: H });

// Where the red shirts actually are in a frame: contiguous column runs with
// enough red pixels. This is the ground truth the box is judged against.
function redRuns(f) {
  const cols = new Int32Array(W);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, r = f.rgba[i], g = f.rgba[i + 1], b = f.rgba[i + 2];
    if (r > 110 && r > g + 35 && r > b + 35) cols[x]++;
  }
  const runs = [];
  let start = -1;
  for (let x = 0; x <= W; x++) {
    const on = x < W && cols[x] > 4;
    if (on && start < 0) start = x;
    if (!on && start >= 0) { runs.push({ x0: start, x1: x - 1, n: cols[start] }); start = -1; }
  }
  return runs.filter(r => r.x1 - r.x0 >= 5);
}

const truth = [];
for (let i = 0; i < count; i++) truth.push(redRuns(frameAt(i)));

const fmt = (rs) => rs.map(r => `${r.x0}..${r.x1}`).join(' ') || '-';
console.log('frames:', count, 'at', FPS, 'fps');
for (const t of [0.25, 1.5, 2.9, 4.2, 4.8, 5.2, 5.6, 6.0, 7.0]) {
  const i = Math.round(t * FPS);
  console.log(`  t=${t}s frame ${i}: ${fmt(truth[i] || [])}`);
}

// The tapped player's true centre, from the clip's own geometry: the left player
// starts at x=112 and the right one at x=437, both at ~55 px/s toward each other.
// Fitted from the clip's own frames (blob centres at t=0.25 and t=1.5): both
// players run at 54 px/s, one from x=121 and one from x=427.
const leftAt = (t) => 121 + 54 * t;
const rightAt = (t) => 427 - 54 * t;

// Same setup the video view does for a tap: a 14x29 box around the tap point,
// then the colour key under it.
function startFrom(tapX, tapY, i0) {
  const f0 = frameAt(i0);
  const boxH = Math.max(8, Math.round(H * 0.08));
  const boxW = Math.max(4, Math.round(boxH * 0.5));
  let box = { x: Math.round(tapX - boxW / 2), y: Math.round(tapY - boxH / 2), w: boxW, h: boxH };
  const key = colorKey(f0.rgba, f0.w, f0.h, box);
  if (!key || key.samples < 20) return { refused: true, key };
  const m0 = colorMask(f0.rgba, f0.w, f0.h, key);
  const ext0 = blobExtent(m0, f0.w, f0.h, box);
  if (ext0 && ext0.h >= 8) box = { x: ext0.x, y: ext0.y, w: ext0.w, h: ext0.h };
  let c0 = 0;
  for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) if (m0[y * f0.w + x]) c0++;
  return { refused: false, key, box, ext0, f0, refScore: c0 / (box.w * box.h) };
}

function runFrom(tapX, tapY, { i0 = 3, dur = 6, fps = FPS, velFromPositions = true, legacy = false } = {}) {
  const s = startFrom(tapX, tapY, i0);
  if (s.refused) return { refused: true };
  // legacy turns off every guard added after the crossing fix, so the "old
  // behaviour" side of the test stays a real failing case instead of quietly
  // inheriting the new guards.
  const run = createRun({
    key: s.key, box: s.box, refScore: s.refScore, extent: s.ext0, frame0: s.f0, fps, dur, velFromPositions,
    ...(legacy ? { distancePenalty: 0, camComp: false, clamp: 0, smoothPath: false, keyRefresh: 0, adaptiveRef: false, legacyRadius: true } : {}),
  });
  while (!run.done && i0 + run.i < count) stepRun(run, frameAt(i0 + run.i));
  const fin = finishRun(run);
  const held = lastHeld(run);
  const tEnd = i0 / fps + (held ? (run.steps.lastIndexOf(held) + 1) / fps : 0);
  return { refused: false, fin, held, tEnd, centre: held ? held.x + held.w / 2 : null, key: s.key, box0: s.box };
}

const results = [];
function caseOf(name, tapX, tapY, tapPred, otherPred) {
  const r = runFrom(tapX, tapY);
  // The same case on the old velocity handling: if it does not fail, this test
  // cannot tell a fix from a coincidence.
  const old = runFrom(tapX, tapY, { velFromPositions: false, legacy: true });
  if (r.refused) { results.push({ name, ok: false, why: 'tap refused (no shirt colour)' }); return; }
  const i0 = 3;
  let held = 0, wrong = 0, firstWrongT = null, runLen = 0, worstRun = 0;
  const worst = [];
  r.fin.steps.forEach((st, k) => {
    if (st.lost || !st.w) return;
    held++;
    const t = i0 / FPS + (k + 1) / FPS;
    const c = st.x + st.w / 2;
    const dTap = Math.abs(c - tapPred(t)), dOther = Math.abs(c - otherPred(t));
    if (dOther + 5 < dTap) {
      wrong++; runLen++; if (runLen > worstRun) worstRun = runLen;
      if (firstWrongT == null) firstWrongT = +t.toFixed(2);
      worst.push({ t: +t.toFixed(2), c: Math.round(c), tap: Math.round(tapPred(t)), other: Math.round(otherPred(t)) });
    } else runLen = 0;
  });
  // One frame at the instant the two men physically overlap cannot be decided
  // from pixels, and the run recovers on the next frame. A swap is a run of
  // wrong frames that keeps going, which is what this rejects.
  let ok = worstRun <= 2 && wrong <= Math.max(2, Math.round(held * 0.1));
  let oldWrong = 0, oldRun = 0, oldWorst = 0;
  if (!old.refused) old.fin.steps.forEach((st, k) => {
    if (st.lost || !st.w) return;
    const t = i0 / FPS + (k + 1) / FPS, c = st.x + st.w / 2;
    if (Math.abs(c - otherPred(t)) + 5 < Math.abs(c - tapPred(t))) { oldWrong++; oldRun++; if (oldRun > oldWorst) oldWorst = oldRun; } else oldRun = 0;
  });
  const oldOk = oldWorst <= 2 && oldWrong <= Math.max(2, Math.round(held * 0.1));
  results.push({
    name, ok, oldBehaviour: { wrongFrames: oldWrong, worstWrongRun: oldWorst, failed: !oldOk },
    tap: [tapX, tapY], heldFrames: held, wrongFrames: wrong, worstWrongRun: worstRun,
    firstWrongT, sampleWrong: worst.slice(0, 4),
    conf: r.fin.conf, lost: r.fin.lost, unsure: r.fin.unsure, reacq: r.fin.reacq,
    firstLostT: r.fin.firstLost == null ? null : +((i0 / FPS) + r.fin.firstLost / FPS).toFixed(2),
    lastHeldT: r.tEnd == null ? null : +r.tEnd.toFixed(2),
    lastHeldCentre: r.centre == null ? null : +r.centre.toFixed(1),
  });
}

// Tap the left player: every held frame must sit nearer his true position than
// the other man's. Tap the right player: the same, opposite answer. One passing
// while the other fails means the tracker is not following the tap at all.
caseOf('left player stays the left player', 134, 167, leftAt, rightAt);
caseOf('right player stays the right player', 414, 167, rightAt, leftAt);

// Per-frame dump around the crossing, so a swap can be read off rather than guessed.
if (process.argv.includes('--debug')) {
  for (const [nm, tx] of [['left', 134], ['right', 414]]) {
    const r = runFrom(tx, 167);
    console.log(`\n-- ${nm} tap, frames 2.3..3.6 s`);
    r.fin.steps.forEach((st, k) => {
      const t = 3 / FPS + (k + 1) / FPS;
      if (t < 2.3 || t > 3.6) return;
      console.log('  t=' + t.toFixed(2), 'c=' + Math.round(st.x + st.w / 2), 'w=' + st.w, st.lost ? 'LOST' : (st.unsure ? 'unsure' : 'ok'), st.merged ? 'merged' : '');
    });
  }
}

// A tap on empty grass must be refused, not tracked.
const empty = startFrom(300, 167, 3);

// The colour under a shirt tap covers a fraction of the frame; the colour under
// a grass tap covers several percent. Both directions are checked here because
// the refusal is only worth having if it does not also refuse real players.
{
  const f = frameAt(3);
  const shirtBox = { x: 126, y: 152, w: 14, h: 29 };
  const shirtKey = colorKey(f.rgba, f.w, f.h, shirtBox);
  const shirtCover = shirtKey ? keyCoverage(f.rgba, f.w, f.h, shirtKey) : 1;
  // The grass key comes straight from a pitch pixel: colorKey refuses a flat
  // patch (nothing to key on), but that colour still has to be recognised as the
  // pitch when someone taps it.
  const gp = (200 * f.w + 300) * 4;
  const grassKey = { r: f.rgba[gp], g: f.rgba[gp + 1], b: f.rgba[gp + 2], samples: 99 };
  const grassCover = keyCoverage(f.rgba, f.w, f.h, grassKey);
  // A shirt tap must pass the gate. A pitch colour must not: either the pitch is
  // filtered out when the key is taken (coverage 0, so there is no key at all) or
  // it covers more than 4% and the gate refuses it. Both mean a grass tap cannot
  // start a track.
  const ok = shirtCover < 0.04 && (grassCover === 0 || grassCover > 0.04);
  results.push({ name: 'grass tap refused, shirt tap accepted', ok, shirtCover: +shirtCover.toFixed(3), grassCover: +grassCover.toFixed(3) });
}

console.log('\nrun results:');
for (const r of results) console.log(' ', r.ok ? 'PASS' : 'FAIL', JSON.stringify(r));
console.log('  empty-grass tap refused:', empty.refused ? 'yes (correct)' : 'NO — it started a run');

// The suite only means something if the old behaviour actually fails a case:
// otherwise it cannot tell a fix from a coincidence.
const discriminates = results.some(r => r.oldBehaviour && r.oldBehaviour.failed);
const failed = results.filter(r => !r.ok).length + (empty.refused ? 0 : 1) + (discriminates ? 0 : 1);
if (!discriminates) console.log('  FAIL: no case separates the fix from the old behaviour');
console.log(`\n${results.length + 1 - failed} of ${results.length + 1} crossing checks passed`);
process.exit(failed ? 1 : 0);
