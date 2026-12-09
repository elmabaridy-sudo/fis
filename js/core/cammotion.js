// Camera motion: how much the picture moved between two frames.
//
// On handheld or panning footage every tracked position drifts with the camera,
// so distances measured in metres are wrong until the motion is taken out. This
// module estimates one global motion per frame pair (shift, plus an optional
// zoom) by coarse-to-fine search on grayscale, which is cheap enough to run on a
// phone. It reports a score, and it says so when the estimate is not trustworthy
// instead of returning a number that looks fine.

// unused — kept for future integration, see docs/DEAD-CODE-AUDIT.md
export const CAMMOTION_VERSION = '2026-12-08-c';

export function toGray(img) {
  const { data, width, height } = img;
  const out = new Float32Array(width * height);
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    out[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return out;
}

// Average-pool a grayscale plane by an integer factor.
export function pool(g, width, height, factor) {
  const w = Math.floor(width / factor), h = Math.floor(height / factor);
  const out = new Float32Array(w * h);
  const n = factor * factor;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let yy = 0; yy < factor; yy++) {
        const row = (y * factor + yy) * width + x * factor;
        for (let xx = 0; xx < factor; xx++) s += g[row + xx];
      }
      out[y * w + x] = s / n;
    }
  }
  return { g: out, w, h };
}

// Mean absolute difference for a candidate shift. Lower is better.
function sad(a, b, w, h, dx, dy, stride = 2) {
  let sum = 0, n = 0;
  const x0 = Math.max(0, -dx), x1 = Math.min(w, w - dx);
  const y0 = Math.max(0, -dy), y1 = Math.min(h, h - dy);
  for (let y = y0; y < y1; y += stride) {
    const ra = y * w, rb = (y + dy) * w;
    for (let x = x0; x < x1; x += stride) {
      sum += Math.abs(a[ra + x] - b[rb + x + dx]);
      n++;
    }
  }
  return n ? sum / n : Infinity;
}

// Coarse-to-fine integer shift search, then a parabola fit for sub-pixel.
export function estimateShift(a, b, width, height, { maxShift = 24, levels = 5 } = {}) {
  const pyrA = [], pyrB = [];
  let ga = a, gb = b, w = width, h = height;
  pyrA.push({ g: ga, w, h }); pyrB.push({ g: gb, w, h });
  for (let l = 1; l < levels; l++) {
    const pa = pool(ga, w, h, 2), pb = pool(gb, w, h, 2);
    pyrA.push(pa); pyrB.push(pb);
    ga = pa.g; gb = pb.g; w = pa.w; h = pb.h;
  }
  let dx = 0, dy = 0, ambiguous = null;
  for (let l = levels - 1; l >= 0; l--) {
    const A = pyrA[l], B = pyrB[l];
    const scale = 2 ** l;
    const range = l === levels - 1 ? Math.ceil(maxShift / scale) : 2;
    dx *= 2; dy *= 2;                              // carry the estimate to this level
    const cost = new Map();
    let best = Infinity;
    for (let yy = dy - range; yy <= dy + range; yy++) {
      for (let xx = dx - range; xx <= dx + range; xx++) {
        const v = sad(A.g, B.g, A.w, A.h, xx, yy);
        cost.set(xx + ',' + yy, v);
        if (v < best) best = v;
      }
    }
    // Repeating texture (mowing stripes, advertising boards, crowd rows) makes a shift one
    // period away score as well as the true one. Rather than pick one and be confidently
    // wrong, keep every local minimum and report the ambiguity upward: no compensation is
    // safer than a wrong compensation.
    const locals = [];
    for (const [k, v] of cost) {
      const [x, y] = k.split(',').map(Number);
      const n1 = cost.get((x + 1) + ',' + y), n2 = cost.get((x - 1) + ',' + y);
      const n3 = cost.get(x + ',' + (y + 1)), n4 = cost.get(x + ',' + (y - 1));
      if (n1 === undefined || n2 === undefined || n3 === undefined || n4 === undefined) continue;
      if (v <= n1 && v <= n2 && v <= n3 && v <= n4) locals.push({ x, y, v });
    }
    locals.sort((p, q) => p.v - q.v);
    let bx = dx, by = dy;
    if (locals.length) {
      // A shift one texture period away can beat the true one by a hair. Take the smallest
      // motion among the minima that are within 25% of the best cost; a genuinely larger pan
      // has to be clearly better than the small shifts, which is what the 25% buys.
      const near = locals.filter(c => c.v <= locals[0].v * 1.25 + 0.5);
      let pick = near[0];
      for (const c of near) if (Math.abs(c.x) + Math.abs(c.y) < Math.abs(pick.x) + Math.abs(pick.y)) pick = c;
      bx = pick.x; by = pick.y;
    }
    if (l === levels - 1) {
      // Only the coarsest level decides globally; finer levels just refine.
      const rival = locals.find(c => Math.abs(c.x - bx) + Math.abs(c.y - by) > 2 && c.v <= locals[0].v * 1.4 + 0.5);
      if (rival) {
        ambiguous = { at: [bx, by], rival: [rival.x, rival.y], cost: +locals[0].v.toFixed(2), rivalCost: +rival.v.toFixed(2) };
      }
    }
    dx = bx; dy = by;
  }
  // sub-pixel refinement on the finest level
  const A0 = pyrA[0], B0 = pyrB[0];
  const c = sad(A0.g, B0.g, A0.w, A0.h, dx, dy, 1);
  const cx1 = sad(A0.g, B0.g, A0.w, A0.h, dx + 1, dy, 1), cx0 = sad(A0.g, B0.g, A0.w, A0.h, dx - 1, dy, 1);
  const cy1 = sad(A0.g, B0.g, A0.w, A0.h, dx, dy + 1, 1), cy0 = sad(A0.g, B0.g, A0.w, A0.h, dx, dy - 1, 1);
  const sub = (m, p1, p0) => {
    const den = p1 - 2 * m + p0;
    return den === 0 ? 0 : (0.5 * (p0 - p1)) / den;
  };
  const fx = dx + sub(c, cx1, cx0);
  const fy = dy + sub(c, cy1, cy0);
  // Confidence: how much better the best match is than an average random shift.
  const base = sad(A0.g, B0.g, A0.w, A0.h, Math.round(dx) + 12, Math.round(dy), 4);
  const gain = base > 0 ? 1 - c / base : 0;
  // Self-similarity check: match the frame against ITSELF at the chosen shift. A real scene
  // is not a copy of itself a few pixels away, so this cost is high; a pitch with mowing
  // stripes (or a row of identical ad boards) scores as low as the real match, which means
  // the shift we found is a texture period, not the camera movement.
  const selfCost = sad(A0.g, A0.g, A0.w, A0.h, Math.round(dx), Math.round(dy), 2);
  const selfSimilar = selfCost < 2 * c + 2;
  return { dx: +fx.toFixed(2), dy: +fy.toFixed(2), sad: +c.toFixed(2), gain: +Math.max(0, Math.min(1, gain)).toFixed(3), ambiguous, selfCost: +selfCost.toFixed(2), selfSimilar };
}

// One frame pair -> the motion the tracker has to undo.
// scale is only searched when the caller asks for it, because a zoom search costs
// several times a plain shift search.
export function estimateMotion(imgA, imgB, { maxShift = 24, minGain = 0.15 } = {}) {
  if (!imgA || !imgB || imgA.width !== imgB.width || imgA.height !== imgB.height) {
    return { ok: false, reason: 'الإطارين مش بنفس المقاس' };
  }
  // #36: a caller that already has the grayscale plane (the tracker builds one every frame)
  // passes it in `gray`, so the frame is not converted a second and third time.
  const a = imgA.gray ?? toGray(imgA), b = imgB.gray ?? toGray(imgB);
  const s = estimateShift(a, b, imgA.width, imgA.height, { maxShift });
  const ok = s.gain >= minGain && !s.ambiguous && !s.selfSimilar;
  let reason = null;
  if (s.ambiguous) reason = 'الحركة غير محددة: الصورة فيها نمط متكرر (خطوط جزّ/جمهور) — مفيش تعويض بدل تعويض غلط';
  else if (s.selfSimilar) reason = 'الصورة متشابهة مع نفسها عند نفس الإزاحة (نمط متكرر) — الإزاحة دي مش حركة كاميرا، مفيش تعويض';
  else if (s.gain < minGain) reason = 'الثقة في تقدير الحركة ضعيفة (تغيّر مشهد كبير أو إطار مشابه جدًا)';
  return {
    ok,
    dx: s.dx, dy: s.dy,
    magnitude: +Math.hypot(s.dx, s.dy).toFixed(2),
    gain: s.gain,
    ambiguous: s.ambiguous || null,
    reason,
  };
}

// Undo a chain of frame-to-frame motions so a position stays in the reference
// frame the calibration was done in. Motions are accumulated as a translation;
// that is exact for pans and shake, and an approximation when the camera zooms.
export function accumulateMotion(chain) {
  let x = 0, y = 0;
  for (const m of chain) { if (!m?.ok) return { ok: false, x: null, y: null }; x += m.dx; y += m.dy; }
  return { ok: true, x: +x.toFixed(2), y: +y.toFixed(2) };
}
