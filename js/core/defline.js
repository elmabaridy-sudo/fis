// #17: the defensive line ("آخر لاعب") — the deepest outfield tracked player toward
// the team's own goal (x = 0) plus everyone within bandM of that depth, frame by
// frame. The goalkeeper is taken out first: he is the deepest player on the pitch
// but he is not part of the back line (#35). Frames with fewer than minPlayers
// outfield points are skipped, and the refusal says the line was unreadable
// instead of blaming the number of tracked players.

import { mean, stdev, percentile } from './math.js';

const r1 = v => Math.round(v * 10) / 10;

export function defensiveLine(series, { minPlayers = 3, bandM = 5, gkGapM = 5 } = {}) {
  const samples = [];
  for (const f of series ?? []) {
    // #35: the goalkeeper is the deepest player, but he is not the last defender.
    // Counting him made the "line" one man deep in every frame, so the metric
    // returned nothing on every match with a tracked keeper while the message
    // blamed the number of tracked players. He is dropped when he stands gkGapM
    // behind everyone else; the line is then built from the outfield players.
    const pts = (f.points ?? []).slice().sort((a, b) => a.x - b.x);
    const out = (pts.length >= 5 && pts[1].x - pts[0].x > gkGapM) ? pts.slice(1) : pts;
    if (out.length < minPlayers) continue;
    const deepest = out[0].x;
    const four = out.slice(0, Math.min(4, out.length));
    const inBand = four.filter(p => p.x - deepest <= bandM);
    const line = inBand.length >= 2 ? inBand : four.slice(0, Math.min(3, four.length));
    const ys = line.map(p => p.y);
    samples.push({
      t: f.t, x: r1(deepest), y: r1(mean(ys)),
      span: r1(percentile(ys, 95) - percentile(ys, 5)),
      n: line.length, players: line.map(p => p.id),
    });
  }
  if (!samples.length) {
    return { ok: false, reason: `خط الدفاع مش مقروء — مفيش ${minPlayers} لاعبين غير الحارس على خط واحد في أي إطار (اتفحص ${(series ?? []).length} إطار)` };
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
