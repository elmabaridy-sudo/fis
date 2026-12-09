// #17: the defensive line ("آخر لاعب") — the deepest tracked player toward the
// team's own goal (x = 0) plus everyone within bandM of that depth, frame by
// frame. Frames with fewer than minPlayers tracked points are skipped, and the
// refusal names the shortfall instead of returning an empty number.

import { mean, stdev, percentile } from './math.js';

const r1 = v => Math.round(v * 10) / 10;

export function defensiveLine(series, { minPlayers = 3, bandM = 5 } = {}) {
  const samples = [];
  let best = 0;
  for (const f of series ?? []) {
    const pts = f.points ?? [];
    best = Math.max(best, pts.length);
    if (pts.length < minPlayers) continue;
    const deepest = Math.min(...pts.map(p => p.x));
    const line = pts.filter(p => p.x - deepest <= bandM);
    if (line.length < 2) continue;
    const ys = line.map(p => p.y);
    samples.push({
      t: f.t, x: r1(deepest), y: r1(mean(ys)),
      span: r1(percentile(ys, 95) - percentile(ys, 5)),
      n: line.length, players: line.map(p => p.id),
    });
  }
  if (!samples.length) {
    return { ok: false, reason: `خط الدفاع محتاج ${minPlayers} لاعبين متتبعين في الإطار — أقصى عدد عندك ${best}` };
  }
  const xs = samples.map(s => s.x);
  return {
    ok: true, samples, n: samples.length,
    depth: r1(mean(xs)), depthSd: r1(stdev(xs)),
    span: r1(mean(samples.map(s => s.span))),
    linePlayers: r1(mean(samples.map(s => s.n))),
    deepest: r1(Math.max(...xs)), highest: r1(Math.min(...xs)),
    y: r1(mean(samples.map(s => s.y))),
  };
}
