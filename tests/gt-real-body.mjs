// Ground truth for the tracker's box on REAL footage, without a hand-labelled set:
// the drawn box centre is compared with an independent estimate of the same player,
// the centroid of his shirt colour inside a 60 px window that follows the body itself.
// The estimate never reads tracker state, so a trailing box shows up as a positive
// offset while he runs and vanishes while he stands still.
//   node tests/gt-real-body.mjs <raw.rgba> <W> <H> <fps> <tapX> <tapY> [i0] [dur]
// Measured 2026-12-10 on two real clips, split by how fast the player himself moves
// (from the independent body track, so the split means the same thing in any clip):
//   occl2, 960x540, 12 fps, tap (236,264)@3, 4 s: 41 confident, 35 clean
//     still <2 px/frame  median 3.59, max 25.83 (n=14)
//     slow 2-6           median 2.15, max 3.55  (n=9)
//     fast >=6           median 9.06, max 16.37 (n=11)   overall 3.36, bias +0.28
//   Wikimedia clip, 854x480, 30 fps, tap (215,240)@30, 8 s: 240 confident, 192 clean
//     still              median 1.38, max 12.83 (n=120)
//     slow               median 3.05, max 7.10  (n=53)
//     fast               median 6.58, max 8.37  (n=19)   overall 2.24, bias -0.38
// The two agree in direction and size: the error grows with the player's speed and
// shrinks to a couple of px when he stands, with bias near zero. They are not identical,
// so no single pair of numbers is a constant for all footage.
// The cause is the smoothing itself: the drawn centre is the median of the last three
// accepted centres, so it sits one frame behind a moving player by construction.
import { readFileSync } from 'node:fs';
import { colorKey, colorMask } from '../js/core/playertrack.js';
import { createRun, stepRun } from '../js/core/trackrun.js';

const [raw, W, H, F, tx, ty, i0s, durs] = process.argv.slice(2);
if (!raw) { console.log('usage: node tests/gt-real-body.mjs <raw.rgba> <W> <H> <fps> <tapX> <tapY> [i0] [dur]'); process.exit(2); }
const w = +W, h = +H, fps = +F, tx0 = +tx, ty0 = +ty, i0 = +(i0s || 0), dur = +(durs || 4);
const buf = readFileSync(raw); const n = Math.floor(buf.length / (w * h * 4));
const frameAt = i => ({ rgba: buf.subarray(i * w * h * 4, (i + 1) * w * h * 4), w, h });
const f0 = frameAt(i0);
const boxH = Math.max(8, Math.round(h * 0.08)), boxW = Math.max(4, Math.round(boxH * 0.5));
const tbox = { x: Math.round(tx0 - boxW / 2), y: Math.round(ty0 - boxH / 2), w: boxW, h: boxH };
const key = colorKey(f0.rgba, f0.w, f0.h, tbox);
if (!key || key.samples < 20) { console.log('REFUSED: no shirt colour under the tap'); process.exit(3); }
const m0 = colorMask(f0.rgba, f0.w, f0.h, key);
let c0 = 0; for (let y = tbox.y; y < tbox.y + tbox.h; y++) for (let x = tbox.x; x < tbox.x + tbox.w; x++) if (m0[y * f0.w + x]) c0++;

const run = createRun({ key, box: { ...tbox }, refScore: c0 / (tbox.w * tbox.h), extent: null, frame0: f0, fps, dur });
const steps = [];
while (!run.done && i0 + run.i < n) {
  const idx = i0 + run.i;              // the frame this step is fed
  stepRun(run, frameAt(idx));
  const st = run.steps[run.steps.length - 1];
  steps.push({ raw: idx, cx: st.x + st.w / 2, lost: !!st.lost });
}

// independent body track: shirt-colour centroid in a window that follows the body,
// never the tracker's box
const body = []; let prev = tx0;
for (let i = i0; i < Math.min(n, i0 + Math.round(dur * fps)); i++) {
  const f = frameAt(i); const m = colorMask(f.rgba, f.w, f.h, key);
  const x0 = Math.max(0, Math.round(prev - 30)), x1 = Math.min(w - 1, Math.round(prev + 30));
  const y0 = Math.max(0, Math.round(ty0 - 70)), y1 = Math.min(h - 1, Math.round(ty0 + 70));
  let sx = 0, c = 0, mn = 1e9, mx = -1;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (m[y * w + x]) { sx += x; c++; if (x < mn) mn = x; if (x > mx) mx = x; }
  if (!c) { body.push(null); continue; }
  const cx = sx / c; body.push({ cx, width: mx - mn }); prev = cx;
}
const med = a => { const b = [...a].sort((p, q) => p - q); return b.length ? (b.length % 2 ? b[(b.length - 1) / 2] : (b[b.length / 2 - 1] + b[b.length / 2]) / 2) : NaN; };
// Clip-independent split: how fast the player himself moves, from the independent body
// track, not from fixed frame numbers that only mean something in one clip. A clip shot
// at a different frame rate or a different length would make fixed windows meaningless.
const speedOf = i => { const a = body[i], b = body[i - 1]; return (a && b) ? Math.hypot(a.cx - b.cx, 0) : null; };
const pairs = steps.map(s => { const b = body[s.raw - i0]; return (s.lost || !b) ? null : { f: s.raw, pred: s.cx, body: b.cx, width: b.width, d: +(s.cx - b.cx).toFixed(2) }; }).filter(Boolean);
// a window 20..40 px wide holds one shirt; wider means two players in the same kit
const clean = pairs.filter(p => p.width >= 20 && p.width <= 40);
const seg = (a, b) => clean.filter(p => p.f >= a && p.f <= b);
const row = (label, arr) => ({ label, n: arr.length, medAbs: +med(arr.map(p => Math.abs(p.d))).toFixed(2), maxAbs: arr.length ? +Math.max(...arr.map(p => Math.abs(p.d))).toFixed(2) : null });
const cls = { still: [], slow: [], fast: [] };
for (const p of clean) {
  const v = speedOf(p.f - i0);
  if (v == null) continue;
  if (v < 2) cls.still.push(p); else if (v < 6) cls.slow.push(p); else cls.fast.push(p);
}
console.log(JSON.stringify({
  clip: raw, size: w + 'x' + h, fps, confident: pairs.length, cleanFrames: clean.length,
  overall: { medAbs: +med(clean.map(p => Math.abs(p.d))).toFixed(2), medSigned: +med(clean.map(p => p.d)).toFixed(2) },
  bySpeed: [row('still <2px/f', cls.still), row('slow 2-6px/f', cls.slow), row('fast >=6px/f', cls.fast)],
  windows: [row('all', clean), row('standing 13-19', seg(13, 19)), row('running 4-12', seg(4, 12))],
  perFrame: pairs.map(p => ({ f: p.f, d: p.d })),
}, null, 0));
