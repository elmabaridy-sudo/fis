// Heatmap and space-occupancy engine. Grid is metres; every cell accumulates the
// time a player/team actually spent in it (from tracked coordinates).

import { clamp } from './math.js';

export function makeGrid(dims = { length: 105, width: 68 }, cell = 2) {
  const nx = Math.ceil(dims.length / cell), ny = Math.ceil(dims.width / cell);
  return { nx, ny, cell, dims, grid: new Float32Array(nx * ny), total: 0 };
}

export function addPoint(g, x, y, weight = 1) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const ix = clamp(Math.floor(x / g.cell), 0, g.nx - 1);
  const iy = clamp(Math.floor(y / g.cell), 0, g.ny - 1);
  g.grid[iy * g.nx + ix] += weight;
  g.total += weight;
}

// points: [{x,y,w}] in metres
export function buildHeatmap(points, { dims = { length: 105, width: 68 }, cell = 2, sigma = 1.2 } = {}) {
  const g = makeGrid(dims, cell);
  for (const p of points) addPoint(g, p.x, p.y, p.w ?? 1);
  if (sigma > 0) g.grid = gaussianBlur(g.grid, g.nx, g.ny, sigma);
  let max = 0;
  for (let i = 0; i < g.grid.length; i++) if (g.grid[i] > max) max = g.grid[i];
  g.max = max;
  return g;
}

export function gaussianBlur(src, nx, ny, sigma) {
  const radius = Math.max(1, Math.ceil(sigma * 2.5));
  const kernel = [];
  let ksum = 0;
  for (let i = -radius; i <= radius; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); kernel.push(v); ksum += v; }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= ksum;
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    let s = 0;
    for (let k = -radius; k <= radius; k++) {
      const xx = clamp(x + k, 0, nx - 1);
      s += src[y * nx + xx] * kernel[k + radius];
    }
    tmp[y * nx + x] = s;
  }
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    let s = 0;
    for (let k = -radius; k <= radius; k++) {
      const yy = clamp(y + k, 0, ny - 1);
      s += tmp[yy * nx + x] * kernel[k + radius];
    }
    out[y * nx + x] = s;
  }
  return out;
}

// Colour ramp (transparent -> blue -> green -> yellow -> red)
export function heatColor(v) {
  const t = clamp(v, 0, 1);
  if (t < 0.02) return [0, 0, 0, 0];
  const stops = [
    [0.0, 20, 60, 200], [0.25, 0, 170, 220], [0.5, 40, 200, 90],
    [0.75, 240, 200, 40], [1.0, 230, 40, 40],
  ];
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [a0, r0, g0, b0] = stops[i - 1], [a1, r1, g1, b1] = stops[i];
      const f = (t - a0) / (a1 - a0);
      return [r0 + (r1 - r0) * f, g0 + (g1 - g0) * f, b0 + (b1 - b0) * f, 60 + 175 * t];
    }
  }
  return [230, 40, 40, 235];
}

export function drawHeatmap(ctx, g, mapper) {
  const cw = g.cell * mapper.scale;
  for (let iy = 0; iy < g.ny; iy++) {
    for (let ix = 0; ix < g.nx; ix++) {
      const v = g.max > 0 ? g.grid[iy * g.nx + ix] / g.max : 0;
      if (v < 0.02) continue;
      const [r, gr, b, a] = heatColor(v);
      ctx.fillStyle = `rgba(${r | 0},${gr | 0},${b | 0},${(a / 255).toFixed(3)})`;
      ctx.fillRect(mapper.X(ix * g.cell), mapper.Y(iy * g.cell), cw + 1, cw + 1);
    }
  }
}

// Occupancy summary in pitch terms, used by the analyst and the tactical view.
export function occupancyStats(g, dims = { length: 105, width: 68 }) {
  const { nx, ny, cell, grid, total } = g;
  const third = { def: 0, mid: 0, att: 0 }, chan = [0, 0, 0, 0, 0];
  let used = 0;
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const v = grid[iy * nx + ix];
    if (v > 1e-6) used++;
    const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
    if (x < dims.length / 3) third.def += v; else if (x < (2 * dims.length) / 3) third.mid += v; else third.att += v;
    chan[Math.min(4, Math.floor((y / dims.width) * 5))] += v;
  }
  const share = o => { const s = third.def + third.mid + third.att; return s ? Math.round((o / s) * 1000) / 10 : 0; };
  const csum = chan.reduce((a, b) => a + b, 0) || 1;
  return {
    cellsUsed: used, cellsTotal: nx * ny, coveragePct: Math.round((used / (nx * ny)) * 1000) / 10,
    third: { def: share(third.def), mid: share(third.mid), att: share(third.att) },
    channels: chan.map(c => Math.round((c / csum) * 1000) / 10),
    total: Math.round(total * 10) / 10,
  };
}

// Entropy of the spatial distribution: high = spread out, low = stuck in one area.
export function spatialEntropy(g) {
  const { grid, total } = g;
  if (!total) return 0;
  let h = 0;
  for (let i = 0; i < grid.length; i++) {
    const p = grid[i] / total;
    if (p > 1e-9) h -= p * Math.log(p);
  }
  return Math.round(h * 1000) / 1000;
}
