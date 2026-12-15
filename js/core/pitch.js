// Pitch geometry: dimensions, zone model, canvas drawing.
// Coordinate convention: origin at the corner of the LEFT goal line / TOP touchline
// (defending team's left-back corner). x runs 0..length (towards the right goal),
// y runs 0..width (top touchline to bottom touchline). Units: metres.

import { applyH } from './math.js';

export const DEFAULT_DIMS = { length: 105, width: 68 };

// Real pitches are not all 105x68. A youth coach's training ground usually is
// not, and a model that assumes one size puts every metre off. These are the
// sizes the analyst can pick from.
export const PITCH_PRESETS = [
  { id: 'full', name: 'ملعب كامل ١٠٥×٦٨', length: 105, width: 68 },
  { id: 'y9', name: 'ناشئين ٩×٩ (٨٠×٥٠)', length: 80, width: 50 },
  { id: 'y7', name: 'ناشئين ٧×٧ (٦٠×٤٠)', length: 60, width: 40 },
  { id: 'training', name: 'ملعب تدريب (٩٠×٦٠)', length: 90, width: 60 },
];

// The penalty area is 40.32 m wide under the laws, so the share it takes of the
// pitch width is the cheapest test of whether the chosen pitch size matches the
// frame: 40.32/68 = 59% on a full pitch, and visibly less on a wider one.
export const PENALTY_BOX_WIDTH = 40.32;
export function boxWidthShare(width = DEFAULT_DIMS.width) { return PENALTY_BOX_WIDTH / width; }

// What width does the paint in this frame actually imply? The four box corners
// fix the scale, so once the homography exists every detected touchline can be
// read in pitch metres. The two outermost near-horizontal runs are the
// touchlines, and the distance between them is the width this frame shows -
// measured from the picture instead of assumed.
export function fitPitchWidth({ H, segments, minShare = 0.12 }) {
  if (!H || !segments || !segments.length) return null;
  const ys = [];
  for (const s of segments) {
    const a = applyH(H, { x: s.x1, y: s.y1 });
    const b = applyH(H, { x: s.x2, y: s.y2 });
    if (!a || !b) continue;
    const dx = Math.abs(a.x - b.x), dy = Math.abs(a.y - b.y);
    if (!(dx > 1e-6)) continue;
    if (dy / dx > minShare) continue; // not across the pitch, so not a touchline
    ys.push((a.y + b.y) / 2);
  }
  if (ys.length < 2) return null;
  ys.sort((p, q) => p - q);
  const top = ys[0], bottom = ys[ys.length - 1];
  const width = +(bottom - top).toFixed(1);
  if (!(width > 20 && width < 130)) return null;
  return { width, top: +top.toFixed(1), bottom: +bottom.toFixed(1), lines: ys.length };
}

export function zones(dims = DEFAULT_DIMS) {
  const L = dims.length, W = dims.width;
  return {
    thirds: [
      { id: 'def', name: 'الثلث الدفاعي', x0: 0, x1: L / 3 },
      { id: 'mid', name: 'الثلث الأوسط', x0: L / 3, x1: (2 * L) / 3 },
      { id: 'att', name: 'الثلث الهجومي', x0: (2 * L) / 3, x1: L },
    ],
    channels: [
      { id: 'c1', name: 'الطرف الأيسر الدفاعي', y0: 0, y1: W / 5 },
      { id: 'c2', name: 'العمق الأيسر', y0: W / 5, y1: (2 * W) / 5 },
      { id: 'c3', name: 'العمق الأوسط', y0: (2 * W) / 5, y1: (3 * W) / 5 },
      { id: 'c4', name: 'العمق الأيمن', y0: (3 * W) / 5, y1: (4 * W) / 5 },
      { id: 'c5', name: 'الطرف الأيمن الهجومي', y0: (4 * W) / 5, y1: W },
    ],
    boxes: {
      penaltyLeft: { x0: 0, x1: 16.5, y0: W / 2 - 20.16, y1: W / 2 + 20.16 },
      penaltyRight: { x0: L - 16.5, x1: L, y0: W / 2 - 20.16, y1: W / 2 + 20.16 },
      goalLeft: { x0: 0, x1: 5.5, y0: W / 2 - 9.16, y1: W / 2 + 9.16 },
      goalRight: { x0: L - 5.5, x1: L, y0: W / 2 - 9.16, y1: W / 2 + 9.16 },
    },
  };
}

export function thirdOf(x, dims = DEFAULT_DIMS) {
  if (x < dims.length / 3) return 'def';
  if (x < (2 * dims.length) / 3) return 'mid';
  return 'att';
}

export function channelOf(y, dims = DEFAULT_DIMS) {
  const i = Math.min(4, Math.max(0, Math.floor((y / dims.width) * 5)));
  return ['c1', 'c2', 'c3', 'c4', 'c5'][i];
}

export function inBox(x, y, dims = DEFAULT_DIMS, side = 'right') {
  const z = zones(dims).boxes;
  const b = side === 'right' ? z.penaltyRight : z.penaltyLeft;
  return x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1;
}

export function inPitch(x, y, dims = DEFAULT_DIMS, tol = 1.5) {
  return x >= -tol && x <= dims.length + tol && y >= -tol && y <= dims.width + tol;
}

// How much of a track ends up off the pitch. A four-point calibration passes through
// its own points, so its residual is always zero and cannot fail; this can. If the
// tapped corners are wrong, the players project outside the lines and the number says so.
export function trackPitchShare(track, dims = DEFAULT_DIMS, tol = 1.5) {
  let total = 0, inside = 0;
  for (const f of track?.frames ?? []) {
    for (const p of Object.values(f.pos ?? {})) {
      if (!Array.isArray(p) || p.length < 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
      total++;
      if (inPitch(p[0], p[1], dims, tol)) inside++;
    }
  }
  const outside = total - inside;
  return { total, inside, outside, shareOutside: total ? Math.round((outside / total) * 100) : null };
}

// Draw a standard pitch into a canvas 2D context.
// opts: {flip:boolean (attack right->left), line, grass, showGrid, gridCell}
export function drawPitch(ctx, w, h, dims = DEFAULT_DIMS, opts = {}) {
  const L = dims.length, W = dims.width;
  const pad = opts.pad ?? 8;
  const scale = Math.min((w - pad * 2) / L, (h - pad * 2) / W);
  const ox = (w - L * scale) / 2, oy = (h - W * scale) / 2;
  const X = x => ox + x * scale;
  const Y = y => oy + (opts.flip ? (W - y) : y) * scale;

  ctx.save();
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = opts.grass ?? '#0d2b1c';
  ctx.fillRect(0, 0, w, h);

  // mowing stripes
  const stripes = 10;
  for (let i = 0; i < stripes; i++) {
    if (i % 2) continue;
    ctx.fillStyle = 'rgba(255,255,255,0.025)';
    ctx.fillRect(X((i * L) / stripes), Y(0) === oy ? oy : oy, (L / stripes) * scale, W * scale);
  }

  if (opts.showGrid) {
    const cell = opts.gridCell ?? 10;
    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.lineWidth = 1;
    for (let x = 0; x <= L; x += cell) { ctx.beginPath(); ctx.moveTo(X(x), Y(0)); ctx.lineTo(X(x), Y(W)); ctx.stroke(); }
    for (let y = 0; y <= W; y += cell) { ctx.beginPath(); ctx.moveTo(X(0), Y(y)); ctx.lineTo(X(L), Y(y)); ctx.stroke(); }
  }

  ctx.strokeStyle = opts.line ?? 'rgba(255,255,255,0.75)';
  ctx.lineWidth = Math.max(1, scale * 0.12);
  ctx.strokeRect(X(0), Y(0), L * scale, W * scale);

  // halfway line + centre circle
  ctx.beginPath(); ctx.moveTo(X(L / 2), Y(0)); ctx.lineTo(X(L / 2), Y(W)); ctx.stroke();
  ctx.beginPath(); ctx.arc(X(L / 2), Y(W / 2), 9.15 * scale, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(X(L / 2), Y(W / 2), 0.4 * scale, 0, Math.PI * 2); ctx.fillStyle = ctx.strokeStyle; ctx.fill();

  // boxes + goals
  const box = (x0, x1, y0, y1) => ctx.strokeRect(X(x0), Math.min(Y(y0), Y(y1)), (x1 - x0) * scale, (y1 - y0) * scale);
  box(0, 16.5, W / 2 - 20.16, W / 2 + 20.16);
  box(L - 16.5, L, W / 2 - 20.16, W / 2 + 20.16);
  box(0, 5.5, W / 2 - 9.16, W / 2 + 9.16);
  box(L - 5.5, L, W / 2 - 9.16, W / 2 + 9.16);

  // penalty spots + arcs
  const spot = (x) => { ctx.beginPath(); ctx.arc(X(x), Y(W / 2), 0.35 * scale, 0, Math.PI * 2); ctx.fillStyle = ctx.strokeStyle; ctx.fill(); };
  spot(11); spot(L - 11);
  ctx.beginPath(); ctx.arc(X(11), Y(W / 2), 9.15 * scale, -Math.PI / 2.6, Math.PI / 2.6); ctx.stroke();
  ctx.beginPath(); ctx.arc(X(L - 11), Y(W / 2), 9.15 * scale, Math.PI - Math.PI / 2.6, Math.PI + Math.PI / 2.6); ctx.stroke();

  // corner arcs
  const corner = (cx, cy, a0) => { ctx.beginPath(); ctx.arc(X(cx), Y(cy), 1 * scale, a0, a0 + Math.PI / 2); ctx.stroke(); };
  corner(0, 0, 0); corner(L, 0, Math.PI / 2); corner(L, W, Math.PI); corner(0, W, -Math.PI / 2);

  ctx.restore();
  return { scale, ox, oy, X, Y };
}

// Canvas mapping helpers (pitch metres -> canvas pixels) matching drawPitch.
export function pitchMapper(w, h, dims = DEFAULT_DIMS, opts = {}) {
  const pad = opts.pad ?? 8;
  const scale = Math.min((w - pad * 2) / dims.length, (h - pad * 2) / dims.width);
  const ox = (w - dims.length * scale) / 2, oy = (h - dims.width * scale) / 2;
  return {
    scale,
    X: x => ox + x * scale,
    Y: y => oy + (opts.flip ? dims.width - y : y) * scale,
    inv: (px, py) => ({ x: (px - ox) / scale, y: (opts.flip ? dims.width - (py - oy) / scale : (py - oy) / scale) }),
  };
}

// Standard calibration reference points offered in the UI. Points a coach can
// actually see in a wide camera frame.
export function calibrationPresets(dims = DEFAULT_DIMS) {
  const L = dims.length, W = dims.width;
  return [
    { id: 'pitch', name: 'أركان الملعب الأربعة', points: [
      { name: 'الركن العلوي الأيسر', x: 0, y: 0 }, { name: 'الركن العلوي الأيمن', x: L, y: 0 },
      { name: 'الركن السفلي الأيمن', x: L, y: W }, { name: 'الركن السفلي الأيسر', x: 0, y: W }] },
    { id: 'boxLeft', name: 'منطقة الجزاء اليسرى', points: [
      { name: 'أعلى خط الـ16.5', x: 0, y: W / 2 - 20.16 }, { name: 'أعلى نقطة الجزاء', x: 16.5, y: W / 2 - 20.16 },
      { name: 'أسفل نقطة الجزاء', x: 16.5, y: W / 2 + 20.16 }, { name: 'أسفل خط الـ16.5', x: 0, y: W / 2 + 20.16 }] },
    { id: 'perimeter', name: 'أركان الملعب + خط المنتصف (٦ نقاط — خطأ حقيقي)', points: [
      { name: 'الركن أعلى اليسار', x: 0, y: 0 }, { name: 'خط المنتصف أعلى', x: L / 2, y: 0 },
      { name: 'الركن أعلى اليمين', x: L, y: 0 }, { name: 'الركن أسفل اليمين', x: L, y: W },
      { name: 'خط المنتصف أسفل', x: L / 2, y: W }, { name: 'الركن أسفل اليسار', x: 0, y: W }] },
    { id: 'half', name: 'نصف الملعب (خط المنتصف + خط المرمى)', points: [
      { name: 'خط المرمى أعلى', x: 0, y: 0 }, { name: 'خط المنتصف أعلى', x: L / 2, y: 0 },
      { name: 'خط المنتصف أسفل', x: L / 2, y: W }, { name: 'خط المرمى أسفل', x: 0, y: W }] },
  ];
}

// The pitch model in metres, as polylines, so a calibration can be projected
// back onto the frame and measured against the paint. This lives in core
// because the calibration maths (autocalib.js) and the calibration screen both
// need the same model: two copies would drift apart.
// `circle: false` drops the centre circle. The line detector only finds
// straight runs, so a curve can never match one, and counting it would measure
// the detector instead of the calibration.
export function pitchModelPolylines(dims = DEFAULT_DIMS, { circle = true } = {}) {
  const L = dims.length, W = dims.width, cx = L / 2, cy = W / 2;
  const segs = [];
  const rect = (x0, y0, x1, y1) => segs.push([[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]);
  rect(0, 0, L, W);
  segs.push([[cx, 0], [cx, W]]);
  rect(0, cy - 20.16, 16.5, cy + 20.16);
  rect(L - 16.5, cy - 20.16, L, cy + 20.16);
  rect(0, cy - 9.16, 5.5, cy + 9.16);
  rect(L - 5.5, cy - 9.16, L, cy + 9.16);
  if (circle) {
    const c = [];
    for (let i = 0; i <= 48; i++) { const a = (i / 48) * Math.PI * 2; c.push([cx + 9.15 * Math.cos(a), cy + 9.15 * Math.sin(a)]); }
    segs.push(c);
  }
  return segs;
}
