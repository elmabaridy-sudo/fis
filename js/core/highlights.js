// Automatic highlight windows: one clip per event the analyst already has.
// Events that land close together become one clip instead of three overlapping
// ones, and every window is clamped to the clip the app actually holds.
const r2 = v => Math.round(v * 100) / 100;

export function clipWindows(events, { duration, before = 5, after = 5, minGap = 2 } = {}) {
  const evs = (events ?? []).filter(e => e && Number.isFinite(e.t) && e.status !== 'rejected');
  if (!evs.length) return { ok: false, reason: 'مفيش أحداث تتعلّم عليها — سجّل أحداث أو استخرج مرشحين الأول.' };
  if (!(duration > 0)) return { ok: false, reason: 'مدة الفيديو مش معروفة — لازم الفيديو محمّل عشان المقاطع تتحسب.' };
  const sorted = [...evs].sort((a, b) => a.t - b.t);
  const out = [];
  for (const e of sorted) {
    const start = Math.max(0, e.t - before);
    const end = Math.min(duration, e.t + after);
    if (!(end > start)) continue;                     // event outside the clip
    const last = out[out.length - 1];
    if (last && start - last.end <= minGap) {
      last.end = r2(Math.max(last.end, end));
      last.events.push(e);
      continue;
    }
    out.push({ start: r2(start), end: r2(end), t: e.t, type: e.type, events: [e] });
  }
  if (!out.length) return { ok: false, reason: 'كل الأحداث بره مدة الفيديو.' };
  return {
    ok: true, windows: out, count: out.length,
    totalSeconds: r2(out.reduce((s, w) => s + (w.end - w.start), 0)),
    merged: evs.length - out.length,
  };
}
