// How many frames of tracked velocity the drawn centre should add back.
// The drawn centre is the median of the last three accepted centres, so it sits one
// frame behind a moving player; #57 adds one frame of velocity to cancel that.
// This harness measures the error against the same independent shirt centroid that
// tests/gt-real-body.mjs uses, for a range of gains, so the shipped value is a
// measured choice and not a constant.
//   node tests/lag-sweep.mjs <raw.rgba> <W> <H> <fps> <tapX> <tapY> [i0] [dur] [frameFrom] [frameTo]
// Measured 2026-12-10 on /tmp/real/occl2.raw (real clip, 960x540, not broadcast):
//   gain 0    running 10.4 px / standing 2.7 px, bias +1.09
//   gain 1    running 10.4 px / standing 2.2 px, bias -0.29   <- shipped
//   gain 1.5  running 10.4 px / standing 2.3 px, bias -2.29
//   gain 2.5  running 10.4 px / standing 4.3 px, bias -4.29
//   gain 3    running  9.4 px / standing 5.3 px, bias -5.29
// Raising the gain does not reduce the running error by a single pixel and only adds
// overshoot when he stands still, so no extra compensation is shipped. `lagGain` is a
// parameter of the local variant only: on a tree without it every row below is identical,
// and this harness says so instead of printing a table that looks measured.
import { readFileSync } from 'node:fs';
import { colorKey, colorMask } from '../js/core/playertrack.js';
import { createRun, stepRun } from '../js/core/trackrun.js';

const [raw, W, H, F, tx, ty, i0s, durs, f0s, f1s] = process.argv.slice(2);
if (!raw) { console.log('usage: node tests/lag-sweep.mjs <raw.rgba> <W> <H> <fps> <tapX> <tapY> [i0] [dur] [frameFrom] [frameTo]'); process.exit(2); }
const w = +W, h = +H, fps = +F, tx0 = +tx, ty0 = +ty, i0 = +(i0s || 0), dur = +(durs || 4);
const WIN0 = f0s ? +f0s : -1, WIN1 = f1s ? +f1s : 1e9;
const buf = readFileSync(raw); const n = Math.floor(buf.length / (w * h * 4));
const frameAt = i => ({ rgba: buf.subarray(i * w * h * 4, (i + 1) * w * h * 4), w, h });
const f0 = frameAt(i0);
const boxH = Math.max(8, Math.round(h * 0.08)), boxW = Math.max(4, Math.round(boxH * 0.5));
const tbox = { x: Math.round(tx0 - boxW / 2), y: Math.round(ty0 - boxH / 2), w: boxW, h: boxH };
const key = colorKey(f0.rgba, f0.w, f0.h, tbox);
if (!key || key.samples < 20) { console.log('REFUSED: no shirt colour under the tap'); process.exit(3); }
const m0 = colorMask(f0.rgba, f0.w, f0.h, key);
let c0 = 0; for (let y = tbox.y; y < tbox.y + tbox.h; y++) for (let x = tbox.x; x < tbox.x + tbox.w; x++) if (m0[y * f0.w + x]) c0++;

const runWith = gain => {
  const run = createRun({ key, box: { ...tbox }, refScore: c0 / (tbox.w * tbox.h), extent: null, frame0: f0, fps, dur, lagGain: gain });
  const supported = run.lagGain !== undefined;
  const steps = [];
  while (!run.done && i0 + run.i < n) {
    const idx = i0 + run.i;
    stepRun(run, frameAt(idx));
    const st = run.steps[run.steps.length - 1];
    steps.push({ raw: idx, cx: st.x + st.w / 2, lost: !!st.lost });
  }
  return { steps, supported };
};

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
const rows = []; let supported = null;
for (const g of [0, 0.5, 1, 1.5, 2, 2.5, 3]) {
  const r = runWith(g);
  if (supported === null) supported = r.supported;
  const pairs = r.steps.map(s => { const b = body[s.raw - i0]; return (s.lost || !b) ? null : { f: s.raw, d: +(s.cx - b.cx).toFixed(2), width: b.width }; }).filter(Boolean);
  const seg = pairs.filter(p => p.width >= 20 && p.width <= 40 && p.f >= WIN0 && p.f <= WIN1);
  rows.push({ gain: g, n: seg.length, medAbs: +med(seg.map(p => Math.abs(p.d))).toFixed(2), maxAbs: seg.length ? +Math.max(...seg.map(p => Math.abs(p.d))).toFixed(2) : null, medSigned: +med(seg.map(p => p.d)).toFixed(2) });
}
console.log(JSON.stringify({ clip: raw, window: [WIN0, WIN1], lagGainSupported: supported, rows }));
if (!supported) console.log('NOTE: this trackrun has no lagGain, so every row is the shipped default and the sweep cannot be reproduced here. The numbers in the header were measured on the local variant.');
