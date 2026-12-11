import { applyH } from './math.js';

// Pitch line detection: finds the white markings of the pitch in a frame.
//
// This is the first half of automatic calibration. It does not claim a full
// homography by itself: it produces line candidates in image space, which the
// calibration screen snaps a four-point suggestion to and the analyst confirms.
// Every output carries the evidence behind it, and every number is measured on
// the frame it ran on.

// Turf mask: the pitch is green, and that is the one reliable cue about where
// the markings can be. Anything bright outside it (crowd, banners, LED boards)
// is not a pitch line, and on a real broadcast frame those are most of the
// bright pixels in the shot.
export function turfMask(img, {
  minGreen = 28, maxLuma = 235,
  dryGreen = 10, dryTolerance = 15, dryMaxLuma = 200,
} = {}) {
  const { data, width, height } = img;
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    const r = data[p], g = data[p + 1], b = data[p + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    // Saturated green turf: green clearly above both red and blue.
    const saturated = g - Math.max(r, b) >= minGreen && luma <= maxLuma;
    // Dry, dusty or floodlit grass: green only a little above blue, and red may
    // sit slightly above green. Measured on two licensed Pixabay clips where the
    // saturated rule found 0% turf on grass that fills a third of the frame.
    // The tighter luma ceiling keeps bright sky and LED boards out.
    const dry = g >= r - dryTolerance && g - b >= dryGreen && luma <= dryMaxLuma;
    out[i] = saturated || dry ? 1 : 0;
  }
  return out;
}

// Grow a mask by a few pixels, so a line painted on the turf boundary still
// counts as "on the pitch".
export function dilate(mask, width, height, radius = 3) {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      const y0 = Math.max(0, y - radius), y1 = Math.min(height - 1, y + radius);
      const x0 = Math.max(0, x - radius), x1 = Math.min(width - 1, x + radius);
      for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) out[yy * width + xx] = 1;
    }
  }
  return out;
}

// White pixels, but only where the turf is: bright, low saturation, and inside
// (or a few pixels from) green.
export function lineMask(img, turf, { minLuma = 140, maxSat = 55 } = {}) {
  const { data, width, height } = img;
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    if (!turf[i]) continue;
    const r = data[p], g = data[p + 1], b = data[p + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = mx === 0 ? 0 : ((mx - mn) / mx) * 100;
    if (luma >= minLuma && sat <= maxSat) out[i] = 1;
  }
  return out;
}

// White-ish mask with no turf gate, for callers that only have a frame.
export function whiteMask(img, { minLuma = 150, maxSat = 60 } = {}) {
  const { data } = img;
  const out = new Uint8Array(img.width * img.height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    const r = data[p], g = data[p + 1], b = data[p + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = mx === 0 ? 0 : ((mx - mn) / mx) * 100;
    out[i] = luma >= minLuma && sat <= maxSat ? 1 : 0;
  }
  return out;
}

// Drop dense white blobs (goal nets, boards, shirts). A painted line is thin:
// in any small window it covers a few pixels, while a net or a board fills the
// window. This is what keeps the net out of the line set.
export function thinWhiteOnly(mask, width, height, { radius = 10, maxDensity = 0.32 } = {}) {
  const out = new Uint8Array(mask.length);
  const step = 2;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = y * width + x;
      if (!mask[i]) continue;
      let on = 0, tot = 0;
      for (let yy = Math.max(0, y - radius); yy <= Math.min(height - 1, y + radius); yy += 2) {
        for (let xx = Math.max(0, x - radius); xx <= Math.min(width - 1, x + radius); xx += 2) {
          tot++; if (mask[yy * width + xx]) on++;
        }
      }
      if (tot && on / tot <= maxDensity) out[i] = 1;
    }
  }
  return out;
}

// Hough transform over (theta, rho). Returns the strongest lines with their
// vote counts, so the caller can see how much evidence each line has.
export function houghLines(mask, width, height, { thetaSteps = 90, minVotes = 40, maxLines = 24, minSeparation = 12 } = {}) {
  const rhoMax = Math.ceil(Math.hypot(width, height));
  const rhoBins = rhoMax * 2 + 1;
  const acc = new Uint32Array(thetaSteps * rhoBins);
  const cos = new Float32Array(thetaSteps), sin = new Float32Array(thetaSteps);
  for (let t = 0; t < thetaSteps; t++) {
    const th = (t * Math.PI) / thetaSteps;
    cos[t] = Math.cos(th); sin[t] = Math.sin(th);
  }
  let points = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      points++;
      for (let t = 0; t < thetaSteps; t++) {
        const rho = Math.round(x * cos[t] + y * sin[t]) + rhoMax;
        acc[t * rhoBins + rho]++;
      }
    }
  }
  const cand = [];
  for (let t = 0; t < thetaSteps; t++) {
    for (let r = 0; r < rhoBins; r++) {
      const v = acc[t * rhoBins + r];
      if (v >= minVotes) cand.push({ theta: (t * Math.PI) / thetaSteps, rho: r - rhoMax, votes: v });
    }
  }
  cand.sort((a, b) => b.votes - a.votes);
  const keep = [];
  for (const c of cand) {
    if (keep.length >= maxLines) break;
    const near = keep.some(k => {
      const dTheta = Math.abs(k.theta - c.theta);
      return (dTheta < 0.12 || Math.abs(dTheta - Math.PI) < 0.12) && Math.abs(k.rho - c.rho) < minSeparation;
    });
    if (!near) keep.push(c);
  }
  return { lines: keep, points, thetaSteps };
}

// Turn an infinite Hough line into the real painted segments on it: walk the
// line and keep the runs of mask pixels long enough to be a marking. Without
// this step every line is infinite, and drawing it looks like stripes over the
// pitch instead of the pitch's own lines.
export function lineSegments(mask, width, height, line, { minLen = 60, band = 2, step = 2 } = {}) {
  const { theta, rho } = line;
  const cos = Math.cos(theta), sin = Math.sin(theta);
  const fx = cos * rho, fy = sin * rho;      // foot of the perpendicular
  const dx = -sin, dy = cos;                 // direction along the line
  const maxT = Math.hypot(width, height);
  const hits = [];
  for (let t = -maxT; t <= maxT; t += step) {
    const x = Math.round(fx + dx * t), y = Math.round(fy + dy * t);
    if (x < 0 || y < 0 || x >= width || y >= height) { hits.push(0); continue; }
    let hit = 0;
    for (let b = -band; b <= band; b++) {
      const xx = Math.round(x - sin * b), yy = Math.round(y + cos * b);
      if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
      if (mask[yy * width + xx]) { hit = 1; break; }
    }
    hits.push(hit);
  }
  const segs = [];
  let start = -1;
  for (let i = 0; i <= hits.length; i++) {
    const on = hits[i] === 1;
    if (on && start < 0) start = i;
    if (!on && start >= 0) {
      const len = (i - start) * step;
      if (len >= minLen) {
        const t0 = -maxT + start * step, t1 = -maxT + (i - 1) * step;
        segs.push({
          x1: +(fx + dx * t0).toFixed(1), y1: +(fy + dy * t0).toFixed(1),
          x2: +(fx + dx * t1).toFixed(1), y2: +(fy + dy * t1).toFixed(1),
          len: Math.round(len), votes: line.votes, theta, rho,
        });
      }
      start = -1;
    }
  }
  return segs;
}

// Rough families by angle. On a broadcast camera the markings are diagonal and
// converge, so this is only a hint for the calibration UI; the verdict does not
// depend on it.
export function groupLines(lines, { angleTolerance = 0.35 } = {}) {
  const horizontal = [], vertical = [];
  for (const l of lines) {
    const a = ((l.theta % Math.PI) + Math.PI) % Math.PI;
    if (a < angleTolerance || a > Math.PI - angleTolerance) vertical.push(l);
    else if (Math.abs(a - Math.PI / 2) < angleTolerance) horizontal.push(l);
  }
  return { horizontal, vertical };
}

// One call the calibration screen can use: turf, line mask, Hough, families and
// the numbers behind the verdict.
export function detectPitchLines(img, opts = {}) {
  const { width, height } = img;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = now();
  const turf = turfMask(img, opts);
  const grown = dilate(turf, width, height, opts.turfGrow ?? 3);
  let turfPixels = 0;
  for (let i = 0; i < turf.length; i++) turfPixels += turf[i];
  const rawMask = lineMask(img, grown, opts);
  const mask = thinWhiteOnly(rawMask, width, height, opts);
  let white = 0;
  for (let i = 0; i < mask.length; i++) white += mask[i];
  const { lines, points } = houghLines(mask, width, height, opts);
  const segments = [];
  for (const l of lines) segments.push(...lineSegments(mask, width, height, l, opts));
  segments.sort((a, b) => b.len - a.len);
  const longEnough = sg => sg.len >= (opts.minSegLen ?? Math.round(width * 0.15));
  const { horizontal, vertical } = groupLines(lines, opts);
  const t1 = now();
  const strong = lines.filter(l => l.votes >= (opts.strongVotes ?? 120)).length;
  const turfShare = turfPixels / (width * height);
  return {
    width, height,
    turfShare: +turfShare.toFixed(3),
    whiteShare: +((white / (width * height)).toFixed(4)),
    linePoints: points,
    lines,
    segments,
    horizontal, vertical,
    quality: {
      strongLines: strong,
      longSegments: segments.filter(longEnough).length,
      strongest: lines[0]?.votes ?? 0,
      hasBothFamilies: horizontal.length > 0 && vertical.length > 0,
      // A usable frame needs real pitch area and a few long markings.
      usable: turfShare >= (opts.minTurf ?? 0.12) && segments.filter(longEnough).length >= (opts.minLongSegs ?? 2),
      ms: Math.round(t1 - t0),
    },
  };
}

// --- Gradient path -----------------------------------------------------------
// The colour path above cannot separate a painted line from a pitch that fog and
// floodlights have washed out: on a real frame the "white on green" mask covered
// 18-32% of the picture as one blob. A marking is still an intensity step even
// when the surface is bright, so this path finds edges (Sobel) and then keeps
// only long straight runs that have turf on both sides. Everything it returns is
// measured on the frame it ran on.

export function sobelEdges(img, { minMag = 90 } = {}) {
  const { data, width, height } = img;
  const gray = new Float32Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  const out = new Uint8Array(width * height);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const gx = -gray[i - width - 1] - 2 * gray[i - 1] - gray[i + width - 1]
        + gray[i - width + 1] + 2 * gray[i + 1] + gray[i + width + 1];
      const gy = -gray[i - width - 1] - 2 * gray[i - width] - gray[i - width + 1]
        + gray[i + width - 1] + 2 * gray[i + width] + gray[i + width + 1];
      if (Math.abs(gx) + Math.abs(gy) >= minMag) out[i] = 1;
    }
  }
  return out;
}

// How much of a segment has turf on both sides of it. A pitch marking has green
// either side; an advertising board or a crowd edge does not.
export function turfAlongSegment(turf, width, height, seg, { offset = 7, samples = 24 } = {}) {
  const dx = seg.x2 - seg.x1, dy = seg.y2 - seg.y1;
  const len = Math.hypot(dx, dy) || 1;
  const px = -dy / len, py = dx / len;
  let both = 0, any = 0;
  for (let k = 0; k < samples; k++) {
    const f = (k + 0.5) / samples;
    const x = seg.x1 + dx * f, y = seg.y1 + dy * f;
    let a = 0, b = 0;
    for (let o = 3; o <= offset; o++) {
      const xa = Math.round(x + px * o), ya = Math.round(y + py * o);
      const xb = Math.round(x - px * o), yb = Math.round(y - py * o);
      if (xa >= 0 && ya >= 0 && xa < width && ya < height && turf[ya * width + xa]) a = 1;
      if (xb >= 0 && yb >= 0 && xb < width && yb < height && turf[yb * width + xb]) b = 1;
    }
    if (a || b) any++;
    if (a && b) both++;
  }
  return { both: both / samples, any: any / samples };
}

export function detectPitchLinesGradient(img, opts = {}) {
  const { width, height } = img;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = now();
  const turf = turfMask(img, opts);
  const edges = sobelEdges(img, opts);
  let turfPixels = 0, edgePixels = 0;
  for (let i = 0; i < turf.length; i++) { turfPixels += turf[i]; edgePixels += edges[i]; }
  const { lines } = houghLines(edges, width, height, {
    thetaSteps: opts.thetaSteps ?? 180,
    minVotes: opts.minVotes ?? 120,
    maxLines: opts.maxLines ?? 24,
    minSeparation: opts.minSeparation ?? 10,
  });
  const minLen = opts.minSegLen ?? Math.round(width * 0.12);
  const raw = [];
  for (const l of lines) {
    for (const sg of lineSegments(edges, width, height, l, { minLen, band: 2, step: 2 })) {
      const r = refineSegment(edges, width, height, sg, opts) || sg;
      raw.push({ ...r, votes: sg.votes });
    }
  }
  const segments = [];
  for (const sg of mergeSegments(raw, opts)) {
    const s = turfAlongSegment(turf, width, height, sg, opts);
    segments.push({ ...sg, turfBoth: +s.both.toFixed(2), turfAny: +s.any.toFixed(2) });
  }
  segments.sort((a, b) => b.len - a.len);
  const onTurf = segments.filter(s => s.turfBoth >= (opts.minTurfBoth ?? 0.5));
  const vp = estimateVanishingPoint(onTurf.length >= 2 ? onTurf : segments, opts);
  const t1 = now();
  return {
    width, height,
    turfShare: +(turfPixels / (width * height)).toFixed(3),
    edgeShare: +(edgePixels / (width * height)).toFixed(4),
    lines, segments, onTurf, vp,
    quality: {
      strongLines: lines.filter(l => l.votes >= (opts.strongVotes ?? 200)).length,
      longSegments: segments.length,
      onTurfSegments: onTurf.length,
      longest: segments[0]?.len ?? 0,
      // Usable means "there is enough paint here to offer a calibration", not
      // just "some white lines exist". Two lines that sit on grass, and at least
      // one of them a quarter of the frame wide: measured against 20 labelled
      // frames of real footage, the old rule (3 lines, 10% turf) called a dark
      // club graphic, a player close-up and a goal-net close-up "usable" while
      // rejecting wide pitch views. This rule kept every labelled pitch frame
      // that has markings to fit and let none of the eight non-pitch frames
      // through.
      usable: onTurf.length >= (opts.minOnTurf ?? 2) &&
        turfPixels / (width * height) >= (opts.minTurf ?? 0.38) &&
        (onTurf[0]?.len ?? 0) >= width * (opts.minLongestShare ?? 0.25),
      ms: Math.round(t1 - t0),
    },
  };
}

// Refit a segment to the edge pixels that actually support it. Hough quantises
// the angle to one degree, which on a long line shifts it several pixels away
// from the paint; a least-squares fit over the supporting pixels puts it back on
// the marking and reports the real angle.
export function refineSegment(edges, width, height, seg, { maxDist = 3 } = {}) {
  const dx = seg.x2 - seg.x1, dy = seg.y2 - seg.y1;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const px = -uy, py = ux;
  const pts = [];
  for (let t = 0; t <= len; t += 1) {
    const cx = seg.x1 + ux * t, cy = seg.y1 + uy * t;
    for (let o = -maxDist; o <= maxDist; o++) {
      const x = Math.round(cx + px * o), y = Math.round(cy + py * o);
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      if (edges[y * width + x]) pts.push([x, y]);
    }
  }
  if (pts.length < 12) return null;
  let mx = 0, my = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; }
  mx /= pts.length; my /= pts.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of pts) { const a = p[0] - mx, b = p[1] - my; sxx += a * a; syy += b * b; sxy += a * b; }
  const dir = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const cx = Math.cos(dir), cy = Math.sin(dir);
  let tmin = Infinity, tmax = -Infinity;
  for (const p of pts) {
    const t = (p[0] - mx) * cx + (p[1] - my) * cy;
    if (t < tmin) tmin = t;
    if (t > tmax) tmax = t;
  }
  return {
    x1: +(mx + cx * tmin).toFixed(1), y1: +(my + cy * tmin).toFixed(1),
    x2: +(mx + cx * tmax).toFixed(1), y2: +(my + cy * tmax).toFixed(1),
    len: Math.round(tmax - tmin),
    angle: +((dir * 180) / Math.PI).toFixed(2),
    support: pts.length,
    votes: seg.votes,
  };
}

// Two segments that share a direction and sit within a few pixels of each other
// are the same marking seen twice; keep the longer one.
export function mergeSegments(segs, { angleTol = 2, offsetTol = 8 } = {}) {
  const out = [];
  for (const s of [...segs].sort((a, b) => b.len - a.len)) {
    const ang = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
    const keep = out.some(o => {
      const oang = Math.atan2(o.y2 - o.y1, o.x2 - o.x1);
      let d = Math.abs(ang - oang);
      if (d > Math.PI / 2) d = Math.PI - d;
      if ((d * 180) / Math.PI > angleTol) return false;
      const mx = (s.x1 + s.x2) / 2, my = (s.y1 + s.y2) / 2;
      const ox = (o.x1 + o.x2) / 2, oy = (o.y1 + o.y2) / 2;
      const nx = -Math.sin(oang), ny = Math.cos(oang);
      return Math.abs((mx - ox) * nx + (my - oy) * ny) <= offsetTol;
    });
    if (!keep) out.push(s);
  }
  return out;
}

// Vanishing point: where the pitch lines of one family meet. Two families
// (the two sets of parallel markings) give two points; a single point plus the
// goal line is enough to start fitting the pitch model, which is why this comes
// before any homography.
export function estimateVanishingPoint(segments, { minLen = 80, minAngleDeg = 4, cell = 24 } = {}) {
  const segs = segments.filter(s => s.len >= minLen);
  const pts = [];
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const a = segs[i], b = segs[j];
      const a1 = Math.atan2(a.y2 - a.y1, a.x2 - a.x1), b1 = Math.atan2(b.y2 - b.y1, b.x2 - b.x1);
      let dAng = Math.abs(a1 - b1) * 180 / Math.PI;
      if (dAng > 90) dAng = 180 - dAng;
      if (dAng < minAngleDeg) continue;                       // parallel: no useful intersection
      const dax = a.x2 - a.x1, day = a.y2 - a.y1, dbx = b.x2 - b.x1, dby = b.y2 - b.y1;
      const den = dax * dby - day * dbx;
      if (Math.abs(den) < 1e-6) continue;
      const t = ((b.x1 - a.x1) * dby - (b.y1 - a.y1) * dbx) / den;
      const x = a.x1 + dax * t, y = a.y1 + day * t;
      if (!isFinite(x) || !isFinite(y)) continue;
      if (Math.abs(x) > 20000 || Math.abs(y) > 20000) continue;  // near-parallel blow-up
      pts.push({ x, y, a: i, b: j });
    }
  }
  if (!pts.length) return { x: null, y: null, votes: 0, pairs: 0, inliers: 0 };
  const bins = new Map();
  for (const p of pts) {
    const k = `${Math.round(p.x / cell)},${Math.round(p.y / cell)}`;
    bins.set(k, (bins.get(k) || 0) + 1);
  }
  let best = null, bestN = 0;
  for (const [k, n] of bins) if (n > bestN) { bestN = n; best = k; }
  const [bx, by] = best.split(',').map(Number);
  const near = pts.filter(p => Math.abs(p.x / cell - bx) <= 1.5 && Math.abs(p.y / cell - by) <= 1.5);
  const x = near.reduce((s, p) => s + p.x, 0) / near.length;
  const y = near.reduce((s, p) => s + p.y, 0) / near.length;
  return { x: +x.toFixed(1), y: +y.toFixed(1), votes: bestN, pairs: pts.length, inliers: near.length };
}

// How well the projected pitch model agrees with the markings actually visible in
// the frame. Every model line is sampled and each sample is measured against the
// detected line segments; the result is the share of samples that land on a
// detected marking. Unlike the residual of a four-point fit, this number can be
// low, which is the whole point: it is the check that says a calibration is wrong.
export function modelLineCoverage(modelPolys, invH, segments, { tol = 8, samples = 12 } = {}) {
  if (!segments?.length) return { ok: false, reason: 'مفيش خطوط ملعب مكتشفة في الإطار', coverage: null, matchedLines: 0, totalLines: 0 };
  const distToSeg = (px, py, s) => {
    const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
    const len2 = dx * dx + dy * dy;
    if (!len2) return Math.hypot(px - s.x1, py - s.y1);
    let t = ((px - s.x1) * dx + (py - s.y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (s.x1 + t * dx), py - (s.y1 + t * dy));
  };
  let total = 0, hit = 0, matchedLines = 0;
  for (const poly of modelPolys) {
    let lineHit = 0, lineTotal = 0;
    for (let i = 0; i + 1 < poly.length; i++) {
      const a = applyH(invH, { x: poly[i][0], y: poly[i][1] });
      const b = applyH(invH, { x: poly[i + 1][0], y: poly[i + 1][1] });
      if (!a || !b || !isFinite(a.x) || !isFinite(b.x)) continue;
      if (Math.abs(a.x) > 20000 || Math.abs(b.x) > 20000) continue;
      for (let k = 0; k < samples; k++) {
        const f = (k + 0.5) / samples;
        const px = a.x + (b.x - a.x) * f, py = a.y + (b.y - a.y) * f;
        if (px < 0 || py < 0 || px > 1e5 || py > 1e5) continue;
        let best = Infinity;
        for (const s of segments) { const d = distToSeg(px, py, s); if (d < best) { best = d; if (best <= tol) break; } }
        lineTotal++; total++;
        if (best <= tol) { lineHit++; hit++; }
      }
    }
    if (lineTotal >= 6 && lineHit / lineTotal >= 0.5) matchedLines++;
    if (lineTotal >= 6) total && 0;
  }
  const coverage = total ? hit / total : 0;
  return { ok: true, coverage: +coverage.toFixed(2), matchedLines, totalLines: modelPolys.length };
}
