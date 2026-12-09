// FIS core math: linear algebra, homography (DLT), statistics, Kalman, clustering.
// Pure functions only: no DOM, so they run in the browser and under node tests.

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export function mean(a) {
  if (!a.length) return 0;
  let s = 0;
  for (const v of a) s += v;
  return s / a.length;
}

export function stdev(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  let s = 0;
  for (const v of a) s += (v - m) * (v - m);
  return Math.sqrt(s / (a.length - 1));
}

export function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Linear-interpolated percentile. p in 0..100
export function percentile(a, p) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const idx = clamp((p / 100) * (s.length - 1), 0, s.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

// Solve A x = b for dense n x n A (array of rows). Gaussian elimination with
// partial pivoting. Returns null when the system is singular.
export function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    if (piv !== col) { const t = M[piv]; M[piv] = M[col]; M[col] = t; }
    const pv = M[col][col];
    for (let r = col + 1; r < n; r++) {
      const f = M[r][col] / pv;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let c = r + 1; c < n; c++) s -= M[r][c] * x[c];
    x[r] = s / M[r][r];
  }
  return x;
}

export function invert3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-14) return null;
  const id = 1 / det;
  return [
    A * id, (c * h - b * i) * id, (b * f - c * e) * id,
    B * id, (a * i - c * g) * id, (c * d - a * f) * id,
    C * id, (b * g - a * h) * id, (a * e - b * d) * id,
  ];
}

export function mul3(a, b) {
  const r = new Array(9).fill(0);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++) {
      let s = 0;
      for (let k = 0; k < 3; k++) s += a[i * 3 + k] * b[k * 3 + j];
      r[i * 3 + j] = s;
    }
  return r;
}

export function applyH(H, p) {
  const w = H[6] * p.x + H[7] * p.y + H[8];
  if (Math.abs(w) < 1e-12) return null;
  return { x: (H[0] * p.x + H[1] * p.y + H[2]) / w, y: (H[3] * p.x + H[4] * p.y + H[5]) / w };
}

// Hartley normalization: translate centroid to origin, scale mean distance to sqrt(2).
function normalizer(pts) {
  const cx = mean(pts.map(p => p.x));
  const cy = mean(pts.map(p => p.y));
  const d = mean(pts.map(p => Math.hypot(p.x - cx, p.y - cy))) || 1;
  const s = Math.SQRT2 / d;
  return { T: [s, 0, -s * cx, 0, s, -s * cy, 0, 0, 1], apply: p => ({ x: s * (p.x - cx), y: s * (p.y - cy) }) };
}

// True when the points carry no 2-D spread (all collinear / coincident), which
// makes a homography meaningless even if the linear system happens to solve.
function degenerate(pts) {
  const n = pts.length;
  const mx = mean(pts.map(p => p.x)), my = mean(pts.map(p => p.y));
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of pts) { const dx = p.x - mx, dy = p.y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
  const tr = sxx + syy, det = sxx * syy - sxy * sxy;
  const disc = Math.max(0, (tr * tr) / 4 - det);
  const l1 = tr / 2 + Math.sqrt(disc), l2 = tr / 2 - Math.sqrt(disc);
  return !(l1 > 0) || l2 / l1 < 1e-4;
}

// Normalized DLT homography from >=4 correspondences.
// src: image points, dst: pitch points (metres). Returns {H, rms, ok, reason}
export function homographyDLT(src, dst) {
  if (src.length !== dst.length) return { ok: false, reason: 'عدد النقاط غير متطابق' };
  if (src.length < 4) return { ok: false, reason: 'أقل من 4 نقاط' };
  if (degenerate(src) || degenerate(dst)) return { ok: false, reason: 'النقاط على خط واحد أو متطابقة — اختر نقاطًا موزعة على الملعب' };
  const ns = normalizer(src), nd = normalizer(dst);
  const S = src.map(ns.apply), D = dst.map(nd.apply);
  const rows = [], rhs = [];
  for (let i = 0; i < S.length; i++) {
    const { x, y } = S[i], { x: u, y: v } = D[i];
    rows.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); rhs.push(u);
    rows.push([0, 0, 0, x, y, 1, -v * x, -v * y]); rhs.push(v);
  }
  // Normal equations (8x8) with tiny ridge for numerical stability.
  const N = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const r = new Array(8).fill(0);
  for (let k = 0; k < rows.length; k++) {
    for (let i = 0; i < 8; i++) {
      r[i] += rows[k][i] * rhs[k];
      for (let j = 0; j < 8; j++) N[i][j] += rows[k][i] * rows[k][j];
    }
  }
  for (let i = 0; i < 8; i++) N[i][i] += 1e-9;
  const h = solveLinear(N, r);
  if (!h) return { ok: false, reason: 'النقاط لا تصلح للحساب (متطابقة أو على خط واحد)' };
  const Hn = [...h, 1];
  const TdInv = invert3(nd.T);
  if (!TdInv) return { ok: false, reason: 'مصفوفة غير قابلة للعكس' };
  const H = mul3(TdInv, mul3(Hn, ns.T));
  const norm = H[8] !== 0 ? H.map(v => v / H[8]) : H;
  const rms = rmsError(norm, src, dst);
  return { ok: true, H: norm, rms };
}

export function rmsError(H, src, dst) {
  let s = 0, n = 0;
  for (let i = 0; i < src.length; i++) {
    const p = applyH(H, src[i]);
    if (!p) continue;
    s += (p.x - dst[i].x) ** 2 + (p.y - dst[i].y) ** 2;
    n++;
  }
  return n ? Math.sqrt(s / n) : Infinity;
}

// Constant-velocity Kalman filter on one axis (state: position, velocity).
export class Kalman1D {
  constructor({ p = 0, v = 0, dt = 0.1, pPos = 4, pVel = 16, meas = 1.2, qPos = 0.05, qVel = 1.0 } = {}) {
    this.x = p; this.v = v; this.dt = dt;
    this.P = [[pPos, 0], [0, pVel]];
    this.R = meas; this.qPos = qPos; this.qVel = qVel;
  }
  predict(dt) {
    if (dt) this.dt = dt;
    const d = this.dt;
    this.x += this.v * d;
    // F P F^T
    const a = this.P[0][0] + d * (this.P[1][0] + this.P[0][1]) + d * d * this.P[1][1];
    const b = this.P[0][1] + d * this.P[1][1];
    const c = this.P[1][0] + d * this.P[1][1];
    const e = this.P[1][1];
    this.P = [[a + this.qPos, b], [c, e + this.qVel]];
    return this;
  }
  update(z) {
    const S = this.P[0][0] + this.R;
    if (S <= 0) return this;
    const k0 = this.P[0][0] / S, k1 = this.P[1][0] / S;
    const y = z - this.x;
    this.x += k0 * y;
    this.v += k1 * y;
    const p00 = this.P[0][0], p01 = this.P[0][1];
    this.P[0][0] = (1 - k0) * p00;
    this.P[0][1] = (1 - k0) * p01;
    this.P[1][0] = this.P[1][0] - k1 * p00;
    this.P[1][1] = this.P[1][1] - k1 * p01;
    return this;
  }
}

// 2D constant-velocity filter used by the tracker.
export class KalmanCV {
  constructor(x, y, dt = 0.1, meas = 1.5) {
    this.fx = new Kalman1D({ p: x, dt, meas });
    this.fy = new Kalman1D({ p: y, dt, meas });
  }
  predict(dt) { this.fx.predict(dt); this.fy.predict(dt); return this; }
  update(x, y) { this.fx.update(x); this.fy.update(y); return this; }
  get pos() { return { x: this.fx.x, y: this.fy.x }; }
  get vel() { return { x: this.fx.v, y: this.fy.v }; }
  get speed() { return Math.hypot(this.fx.v, this.fy.v); }
}

// 1-D k-means (k clusters of scalars) - used to find team lines and formations.
export function kmeans1d(values, k, iters = 30) {
  if (!values.length) return { centers: [], assign: [] };
  const sorted = [...values].sort((a, b) => a - b);
  let centers = [];
  for (let i = 0; i < k; i++) {
    const q = (i + 0.5) / k;
    centers.push(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
  }
  let assign = new Array(values.length).fill(0);
  for (let it = 0; it < iters; it++) {
    let changed = false;
    for (let i = 0; i < values.length; i++) {
      let best = 0, bd = Infinity;
      for (let c = 0; c < centers.length; c++) {
        const d = Math.abs(values[i] - centers[c]);
        if (d < bd) { bd = d; best = c; }
      }
      if (assign[i] !== best) { assign[i] = best; changed = true; }
    }
    const sums = new Array(k).fill(0), counts = new Array(k).fill(0);
    for (let i = 0; i < values.length; i++) { sums[assign[i]] += values[i]; counts[assign[i]]++; }
    for (let c = 0; c < k; c++) if (counts[c]) centers[c] = sums[c] / counts[c];
    if (!changed) break;
  }
  const order = centers.map((c, i) => [c, i]).sort((a, b) => a[0] - b[0]);
  const remap = {}; order.forEach(([, old], ni) => (remap[old] = ni));
  return { centers: order.map(o => o[0]), assign: assign.map(a => remap[a]) };
}

// 2-means on 1-D values with a stability guard (used for kit-hue team split).
// unused — kept for future integration, see docs/DEAD-CODE-AUDIT.md
export function splitTwo(values) {
  if (values.length < 4) return { ok: false, reason: 'بيانات قليلة' };
  const { centers, assign } = kmeans1d(values, 2);
  const spread = Math.abs(centers[1] - centers[0]);
  return { ok: spread > 0.04, centers, assign, spread };
}

// A homography solved on one pixel grid, moved to another grid k times as wide.
// The matrix maps image pixels to pitch metres, so the input coordinates have to
// shrink by k before the old matrix sees them: H' = H · diag(1/k, 1/k, 1).
// Without this, a calibration saved at one canvas width and loaded at another gives
// distances that are wrong by that factor and still look like ordinary numbers.
export function rescaleH(H, k) {
  if (!Array.isArray(H) || H.length !== 9 || !Number.isFinite(k) || k <= 0) return null;
  return [H[0] / k, H[1] / k, H[2], H[3] / k, H[4] / k, H[5], H[6] / k, H[7] / k, H[8]];
}
