// Drawings that go on top of the video itself: the team's centre line over the
// clip, and the small animation helper the charts use. Everything here works on
// numbers the app already measured; nothing is invented when the data is thin.
import { invert3, applyH } from './math.js';

const r1 = v => Math.round(v * 10) / 10;

// Per-frame centre line of the tracked players, in pitch coordinates.
// A frame with fewer than minPlayers tracked players is skipped, because two
// men do not make a line.
export function centreLine(series, { minPlayers = 3 } = {}) {
  const samples = [];
  let best = 0;
  for (const f of series ?? []) {
    const pts = f?.points ?? [];
    best = Math.max(best, pts.length);
    if (pts.length < minPlayers) continue;
    const ys = pts.map(p => p.y).sort((a, b) => a - b);
    const q = p => ys[Math.min(ys.length - 1, Math.max(0, Math.round((ys.length - 1) * p)))];
    samples.push({ t: f.t, n: pts.length, x: r1(f.cx), yMin: r1(q(0.05)), yMax: r1(q(0.95)) });
  }
  if (!samples.length) {
    return {
      ok: false,
      reason: `خط التمركز محتاج ${minPlayers} لاعبين متتبعين في الإطار — أقصى عدد عندك ${best}`,
    };
  }
  const xs = samples.map(s => s.x);
  return {
    ok: true, samples, n: samples.length,
    minX: r1(Math.min(...xs)), maxX: r1(Math.max(...xs)),
    spread: r1(Math.max(...xs) - Math.min(...xs)),
  };
}

// One segment per sample: where the line was at that moment, in video pixels.
// H is the calibration (image -> pitch), so it is inverted here.
export function ribbonSegments(samples, H) {
  if (!H) return { ok: false, reason: 'محتاج معايرة الملعب عشان الخط يترسم على الفيديو' };
  const Hinv = invert3(H);
  if (!Hinv) return { ok: false, reason: 'المعايرة مش قابلة للعكس — أعد المعايرة' };
  const segments = [];
  for (const s of samples ?? []) {
    const a = applyH(Hinv, { x: s.x, y: s.yMin });
    const b = applyH(Hinv, { x: s.x, y: s.yMax });
    if (!a || !b || !Number.isFinite(a.x) || !Number.isFinite(b.x)) continue;
    segments.push({ t: s.t, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  return segments.length ? { ok: true, segments } : { ok: false, reason: 'مفيش خطوط قابلة للإسقاط على الكادر' };
}

// The part of a series that has been drawn so far, for the self-drawing charts.
export function visiblePrefix(series, k) {
  const n = series?.length ?? 0;
  if (!n) return [];
  const f = Math.min(1, Math.max(0, Number(k) || 0));
  return series.slice(0, Math.max(1, Math.round(n * f)));
}
