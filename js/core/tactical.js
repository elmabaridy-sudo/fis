// Tactical intelligence: team shape, line distances, compactness, width/depth,
// formation estimate, pressing height, numerical superiority, passing network.

import { mean, stdev, percentile, kmeans1d, clamp } from './math.js';
import { thirdOf, channelOf } from './pitch.js';

const r1 = v => Math.round(v * 10) / 10;

// frames: [{t, pos:{id:[x,y,conf]}}], ids: tracked ids of one team
export function shapeSeries(track, ids, dims = { length: 105, width: 68 }) {
  const out = [];
  for (const f of track.frames ?? []) {
    const pts = [];
    for (const id of ids) {
      const p = f.pos?.[id];
      if (p && p[2] > 0.15) pts.push({ id, x: p[0], y: p[1] });
    }
    if (pts.length < 3) continue;
    const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
    out.push({
      t: f.t, n: pts.length,
      cx: mean(xs), cy: mean(ys),
      width: percentile(ys, 95) - percentile(ys, 5),
      depth: percentile(xs, 95) - percentile(xs, 5),
      compact: mean(pts.map(p => Math.hypot(p.x - mean(xs), p.y - mean(ys)))),
      points: pts,
    });
  }
  return out;
}

export function shapeSummary(series, dims = { length: 105, width: 68 }) {
  if (!series.length) return null;
  const avg = key => mean(series.map(s => s[key]));
  const sd = key => stdev(series.map(s => s[key]));
  const centroidX = avg('cx'), centroidY = avg('cy');
  return {
    samples: series.length,
    playersTracked: Math.round(avg('n')),
    centroid: { x: r1(centroidX), y: r1(centroidY) },
    width: r1(avg('width')), widthSd: r1(sd('width')),
    depth: r1(avg('depth')), depthSd: r1(sd('depth')),
    compactness: r1(avg('compact')),
    blockHeight: Math.round((centroidX / dims.length) * 100), // % of pitch, 0 = own goal line
    shapeLabel: describeShape(avg('width'), avg('depth'), avg('compact')),
    series,
  };
}

// #17: the defensive line ("آخر لاعب") — the deepest tracked player toward the
// team's own goal (x = 0) plus everyone within bandM of that depth, frame by
// frame. Frames with fewer than minPlayers tracked points are skipped, and the
// refusal names the shortfall instead of returning an empty number.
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

function describeShape(width, depth, compact) {
  const w = width > 42 ? 'عريض' : width > 30 ? 'متوازن العرض' : 'ضيق';
  const d = depth > 40 ? 'عميق' : depth > 26 ? 'متوسط العمق' : 'مضغوط طوليًا';
  const c = compact < 12 ? 'كتلة متراصة' : compact < 18 ? 'ترابط متوسط' : 'متباعد';
  return `${w} · ${d} · ${c}`;
}

// Formation estimate from the average position of each tracked player.
// players: [{id, label, avg:{x,y}}]; returns lines + a shape string when enough players.
export function estimateFormation(players, dims = { length: 105, width: 68 }, teamSide = 'right') {
  const pts = players.filter(p => p.avg && Number.isFinite(p.avg.x));
  if (pts.length < 7) {
    return { ok: false, reason: `عدد اللاعبين المتتبعين ${pts.length} فقط — التشكيل يحتاج 7 على الأقل`, players: pts.length };
  }
  // Normalise so x=0 is always the team's own goal.
  const xs = pts.map(p => (teamSide === 'left' ? dims.length - p.avg.x : p.avg.x));
  const { centers, assign } = kmeans1d(xs, 3);
  const lines = [[], [], []];
  pts.forEach((p, i) => lines[assign[i]].push(p));
  const counts = lines.map(l => l.length);
  // GK = the deepest single player, excluded from outfield lines when it fits.
  const shape = counts.filter(c => c > 0).join('-');
  const gaps = [r1(centers[1] - centers[0]), r1(centers[2] - centers[1])];
  const totalSpread = r1(centers[2] - centers[0]);
  return {
    ok: true, shape, lines: counts, centers: centers.map(r1), gaps, totalSpread,
    confidence: clamp(pts.length / 10, 0.5, 1),
    note: pts.length < 10 ? 'التشكيل تقديري: عدد اللاعبين المتتبعين أقل من 10' : null,
    assignment: Object.fromEntries(pts.map((p, i) => [p.id, assign[i]])),
  };
}

// Geometry for drawing the estimated formation: one polyline per line, in
// pitch coordinates, ordered across the pitch. Returns a reason instead of an
// empty drawing when there is nothing to draw.
export function formationGeometry(formation, avg = {}) {
  if (!formation?.ok || !formation.assignment) return { ok: false, reason: 'مفيش تشكيل محسوب للرسم' };
  const lines = [[], [], []];
  for (const [id, li] of Object.entries(formation.assignment)) {
    const a = avg[id];
    if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
    (lines[li] ?? lines[0]).push({ id, x: a.x, y: a.y });
  }
  const out = lines.filter(l => l.length).map(l => l.sort((p, q) => p.y - q.y));
  if (!out.length) return { ok: false, reason: 'مفيش مواضع متوسطة للاعبين' };
  return { ok: true, lines: out, counts: out.map(l => l.length) };
}

// Per-player average position + zone profile.
export function averagePositions(track, dims = { length: 105, width: 68 }) {
  const acc = {};
  for (const f of track.frames ?? []) {
    for (const [id, p] of Object.entries(f.pos ?? {})) {
      if (!p || p[2] <= 0.15) continue;
      (acc[id] ??= { n: 0, sx: 0, sy: 0, zones: {}, channels: {} });
      acc[id].n++; acc[id].sx += p[0]; acc[id].sy += p[1];
      const z = thirdOf(p[0], dims), c = channelOf(p[1], dims);
      acc[id].zones[z] = (acc[id].zones[z] ?? 0) + 1;
      acc[id].channels[c] = (acc[id].channels[c] ?? 0) + 1;
    }
  }
  const out = {};
  for (const [id, a] of Object.entries(acc)) {
    const zones = Object.fromEntries(Object.entries(a.zones).map(([k, v]) => [k, Math.round((v / a.n) * 100)]));
    const channels = Object.fromEntries(Object.entries(a.channels).map(([k, v]) => [k, Math.round((v / a.n) * 100)]));
    out[id] = { x: a.sx / a.n, y: a.sy / a.n, samples: a.n, zones, channels };
  }
  return out;
}

// Pressing: how high the team wins the ball, and how often it presses in the
// opponent's half. Uses derived possession changes with confirmed coordinates.
export function pressingMetrics(possessionChanges, dims = { length: 105, width: 68 }) {
  if (!possessionChanges.length) return { ok: false, reason: 'لا توجد تغييرات استحواذ مسجّلة' };
  const heights = possessionChanges.map(c => c.x);
  const high = heights.filter(x => x > (2 * dims.length) / 3).length;
  const mid = heights.filter(x => x >= dims.length / 3 && x <= (2 * dims.length) / 3).length;
  const low = heights.filter(x => x < dims.length / 3).length;
  return {
    ok: true, events: possessionChanges.length,
    avgRecoveryX: r1(mean(heights)),
    highPct: Math.round((high / heights.length) * 100),
    midPct: Math.round((mid / heights.length) * 100),
    lowPct: Math.round((low / heights.length) * 100),
    label: high / heights.length > 0.4 ? 'ضغط عالي' : mid / heights.length > 0.4 ? 'ضغط متوسط' : 'ضغط منخفض',
  };
}

// Passing network from confirmed pass events: {from,to,x,y,team}
export function passingNetwork(passes, dims = { length: 105, width: 68 }) {
  const nodes = {}, edges = {};
  for (const p of passes) {
    if (!p.from || !p.to) continue;
    nodes[p.from] ??= { id: p.from, passes: 0, received: 0 };
    nodes[p.to] ??= { id: p.to, passes: 0, received: 0 };
    nodes[p.from].passes++; nodes[p.to].received++;
    const key = p.from + '>' + p.to;
    edges[key] = (edges[key] ?? 0) + 1;
  }
  const list = Object.values(edges).sort((a, b) => b - a);
  return { nodes, edges, topLinks: Object.entries(edges).sort((a, b) => b[1] - a[1]).slice(0, 10) };
}

// Numerical superiority per zone: count of players per team per third.
export function superiority(track, dims = { length: 105, width: 68 }) {
  const teamOf = Object.fromEntries((track.players ?? []).map(p => [p.id, p.team]));
  const acc = {};
  for (const f of track.frames ?? []) {
    for (const [id, p] of Object.entries(f.pos ?? {})) {
      if (!p || p[2] <= 0.15) continue;
      const team = teamOf[id] ?? '?';
      const z = thirdOf(p[0], dims);
      (acc[z] ??= {});
      acc[z][team] = (acc[z][team] ?? 0) + 1;
    }
  }
  const out = {};
  for (const [z, teams] of Object.entries(acc)) {
    const total = Object.values(teams).reduce((a, b) => a + b, 0) || 1;
    out[z] = Object.fromEntries(Object.entries(teams).map(([t, n]) => [t, Math.round((n / total) * 100)]));
  }
  return out;
}
