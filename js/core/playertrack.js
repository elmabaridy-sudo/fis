// Player patch tracking: the analyst taps one player, the app keeps a picture
// patch of him and finds it again in the next frame near where it was.
//
// This is what makes player identity work on any video quality: it needs no
// detector and no model, only the pixels around the player at the moment of the
// tap. When the patch stops matching (occlusion, camera cut, player leaves the
// frame) the step reports lost instead of inventing a position.

export function toGray(rgba, w, h) {
  const out = new Float32Array(w * h);
  for (let i = 0, p = 0; p < out.length; i += 4, p++) {
    out[p] = (0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]) / 255;
  }
  return out;
}

export function patchAt(gray, w, h, box) {
  const x0 = Math.max(0, Math.round(box.x)), y0 = Math.max(0, Math.round(box.y));
  const pw = Math.max(2, Math.min(w - x0, Math.round(box.w)));
  const ph = Math.max(2, Math.min(h - y0, Math.round(box.h)));
  const patch = new Float32Array(pw * ph);
  let sum = 0;
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const v = gray[(y0 + y) * w + (x0 + x)];
    patch[y * pw + x] = v; sum += v;
  }
  const mean = sum / patch.length;
  let varSum = 0;
  for (let i = 0; i < patch.length; i++) { patch[i] -= mean; varSum += patch[i] * patch[i]; }
  const norm = Math.sqrt(varSum);
  if (norm > 1e-6) for (let i = 0; i < patch.length; i++) patch[i] /= norm;
  return { patch, pw, ph, mean, flat: norm <= 1e-6 };
}

// Normalised cross-correlation of the patch at one position.
function scoreAt(gray, w, h, patch, pw, ph, x0, y0) {
  let sum = 0;
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) sum += gray[(y0 + y) * w + (x0 + x)];
  const mean = sum / (pw * ph);
  let dot = 0, varSum = 0;
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const v = gray[(y0 + y) * w + (x0 + x)] - mean;
    dot += patch[y * pw + x] * v;
    varSum += v * v;
  }
  const den = Math.sqrt(varSum);
  return den > 1e-6 ? dot / den : 0;
}

/**
 * Find the patch again near `prevBox`.
 * Returns { box, score, lost }. Box is the matched patch position, kept at the
 * original patch size so the trail stays comparable between frames.
 */
export function trackStep(gray, w, h, prevBox, grabbed, opts = {}) {
  const { radius = 30, minScore = 0.5, coarse = 2 } = opts;
  const { patch, pw, ph } = grabbed;
  const cx = prevBox.x + prevBox.w / 2, cy = prevBox.y + prevBox.h / 2;
  const half = { w: pw / 2, h: ph / 2 };
  let best = { x: null, y: null, score: -1 };
  const clampX = x => Math.max(0, Math.min(w - pw, x));
  const clampY = y => Math.max(0, Math.min(h - ph, y));

  for (let dy = -radius; dy <= radius; dy += coarse) {
    for (let dx = -radius; dx <= radius; dx += coarse) {
      const x0 = clampX(Math.round(cx + dx - half.w));
      const y0 = clampY(Math.round(cy + dy - half.h));
      const s = scoreAt(gray, w, h, patch, pw, ph, x0, y0);
      if (s > best.score) best = { x: x0, y: y0, score: s };
    }
  }
  if (coarse > 1 && best.x != null) {
    for (let dy = -coarse; dy <= coarse; dy++) {
      for (let dx = -coarse; dx <= coarse; dx++) {
        const x0 = clampX(best.x + dx), y0 = clampY(best.y + dy);
        const s = scoreAt(gray, w, h, patch, pw, ph, x0, y0);
        if (s > best.score) best = { x: x0, y: y0, score: s };
      }
    }
  }
  const lost = !(best.score >= minScore);
  return {
    box: { x: best.x ?? prevBox.x, y: best.y ?? prevBox.y, w: pw, h: ph },
    score: Math.round(best.score * 1000) / 1000,
    lost,
  };
}

/**
 * Run a tap-started track over a list of frames.
 * frames: [{ gray, w, h, t }]. The first frame is where the tap happened.
 */
export function trackPlayer(frames, startBox, opts = {}) {
  if (!frames.length) return { steps: [], lostAt: null, reason: 'no frames' };
  const g0 = patchAt(frames[0].gray, frames[0].w, frames[0].h, startBox);
  if (g0.flat) return { steps: [], lostAt: 0, reason: 'الرقعة اللي اتحددت مفيهاش تفاصيل كفاية (أرضية أو خط).' };
  const steps = [{ t: frames[0].t, box: { x: Math.round(startBox.x), y: Math.round(startBox.y), w: g0.pw, h: g0.ph }, score: 1, lost: false }];
  let prev = steps[0].box;
  let lostAt = null;
  for (let i = 1; i < frames.length; i++) {
    const r = trackStep(frames[i].gray, frames[i].w, frames[i].h, prev, g0, opts);
    steps.push({ t: frames[i].t, box: r.box, score: r.score, lost: r.lost });
    if (r.lost && lostAt == null) lostAt = i;
    prev = r.box;
  }
  return { steps, lostAt, reason: lostAt == null ? null : `التتبع ضاع عند الإطار ${lostAt + 1}.` };
}

/** Total path length in the frame's own pixels. */
export function pathLength(steps) {
  let d = 0;
  for (let i = 1; i < steps.length; i++) {
    const a = steps[i - 1].box, b = steps[i].box;
    d += Math.hypot((b.x + b.w / 2) - (a.x + a.w / 2), (b.y + b.h / 2) - (a.y + a.h / 2));
  }
  return Math.round(d * 10) / 10;
}

/* ---------- colour identity ----------
 * A shirt colour survives turning, limb movement and low resolution, which is
 * where raw-pixel matching fails. This path keys on the colour of the tapped
 * player (ignoring grass), then finds the densest window of that colour near
 * where the player should be.
 */

const isGrass = (r, g, b) => g > 60 && g > r * 1.12 && g > b * 1.12;

export function colorKey(rgba, w, h, box) {
  const x0 = Math.max(0, Math.round(box.x)), y0 = Math.max(0, Math.round(box.y));
  const x1 = Math.min(w, Math.round(box.x + box.w)), y1 = Math.min(h, Math.round(box.y + box.h));
  const px = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * w + x) * 4;
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    if (isGrass(r, g, b)) continue;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    px.push({ r, g, b, sat: mx - mn });
  }
  if (px.length < 8) return null;
  px.sort((a, b) => b.sat - a.sat);
  const top = px.slice(0, Math.max(8, Math.round(px.length * 0.4)));
  const mean = top.reduce((a, p) => ({ r: a.r + p.r / top.length, g: a.g + p.g / top.length, b: a.b + p.b / top.length }), { r: 0, g: 0, b: 0 });
  return { r: Math.round(mean.r), g: Math.round(mean.g), b: Math.round(mean.b), samples: px.length };
}

export function colorMask(rgba, w, h, key, tol = 60) {
  const mask = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < mask.length; p++, i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    if (isGrass(r, g, b)) continue;
    const d = Math.abs(r - key.r) + Math.abs(g - key.g) + Math.abs(b - key.b);
    if (d <= tol) mask[p] = 1;
  }
  return mask;
}

// Integral image so a window count is O(1).
export function integral(mask, w, h) {
  const ii = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += mask[y * w + x];
      ii[(y + 1) * (w + 1) + (x + 1)] = ii[y * (w + 1) + (x + 1)] + row;
    }
  }
  return ii;
}

const winSum = (ii, w, x0, y0, pw, ph) =>
  ii[(y0 + ph) * (w + 1) + (x0 + pw)] - ii[y0 * (w + 1) + (x0 + pw)] - ii[(y0 + ph) * (w + 1) + x0] + ii[y0 * (w + 1) + x0];

/** Bounding extent of the keyed pixels inside a window, expanded a little so
 * a player standing half outside it still measures. Used as the depth cue:
 * a player who walks towards the camera grows, away shrinks, and a swap to a
 * team-mate at a different distance shows up as a sudden size change. */
export function blobExtent(mask, w, h, box, pad = 3) {
  const x0 = Math.max(0, Math.round(box.x) - pad), y0 = Math.max(0, Math.round(box.y) - pad);
  const x1 = Math.min(w, Math.round(box.x + box.w) + pad), y1 = Math.min(h, Math.round(box.y + box.h) + pad);
  let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    if (!mask[y * w + x]) continue;
    n++;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  if (n < 6) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, n };
}

/**
 * Is the player standing inside a wide blob that is really two men?
 *
 * The per-window extent cannot answer this: it is measured inside the search
 * box and saturates at the window width. This looks at the blobs of the whole
 * frame instead, so a same-kit crossing shows up as one blob about twice the
 * width the player had a moment ago. Returns that blob, or null.
 */
/**
 * The box and velocity from before a crossing started.
 *
 * By the time a merge is wide enough to detect, the box has already slid a frame
 * or two toward the middle of the two players, and the velocity with it. Judging
 * direction from that corrupted velocity is what lets the wrong man be taken as
 * the right one, so the state is rewound to the frame before the merge.
 * `history` is oldest-first; `back` is how many frames to rewind.
 */
export function restoreBeforeMerge(history, back = 2, { fromPositions = true } = {}) {
  if (!Array.isArray(history) || history.length <= back + 1) return null;
  const h = history[history.length - 1 - back];
  const h0 = history[history.length - 2 - back];
  if (!h || !h.box) return null;
  // Velocity comes from where the box actually was over those two frames, not
  // from the stored velocity: the stored one has already been pulled toward the
  // middle of the two men by the time the merge is wide enough to see.
  let vel = { ...(h.vel || { x: 0, y: 0 }) };
  if (fromPositions && h0 && h0.box) {
    const dx = (h.box.x + h.box.w / 2) - (h0.box.x + h0.box.w / 2);
    const dy = (h.box.y + h.box.h / 2) - (h0.box.y + h0.box.h / 2);
    if (Number.isFinite(dx) && Number.isFinite(dy)) vel = { x: dx, y: dy };
  }
  return { box: { ...h.box }, vel };
}

export function mergeBlobs(blobs, box, prevExtent, { radiusX = 2.5, radiusY = 1.5, widthRatio = 1.6 } = {}) {
  if (!blobs || !blobs.length || !box) return null;
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  const near = blobs.filter(b => Math.abs(b.cx - cx) <= box.w * radiusX && Math.abs(b.cy - cy) <= box.h * radiusY);
  if (!near.length) return null;
  const ref = Math.max(6, prevExtent?.w ?? box.w);
  const wide = near.filter(b => b.w > ref * widthRatio);
  if (!wide.length) return null;
  wide.sort((a, b) => b.w - a.w);
  return wide[0];
}

export function trackColorStep(rgba, w, h, prevBox, key, opts = {}) {
  const { tol = 60, pred = null } = opts;
  const radius = opts.radius != null ? opts.radius : Math.max(12, Math.round(prevBox.h * 0.9));
  const maxJump = opts.maxJump != null ? opts.maxJump : 1.0;
  const refScore = opts.refScore != null ? opts.refScore : null;
  const pw = Math.max(4, Math.round(prevBox.w)), ph = Math.max(4, Math.round(prevBox.h));
  const mask = colorMask(rgba, w, h, key, tol);
  const ii = integral(mask, w, h);
  const px = pred ? pred.x : prevBox.x + prevBox.w / 2;
  const py = pred ? pred.y : prevBox.y + prevBox.h / 2;
  // Density alone picks the fattest same-colour blob in the window, and on a wide
  // shot that is whichever red shirt happens to be nearest the camera. The
  // penalty pulls the pick back toward where the velocity says he is, so a
  // team-mate a few pixels away does not win just for being bigger.
  const pen = opts.distancePenalty || 0;
  const sw = opts.shapeWeight || 0, template = opts.template || null;
  const zw = opts.sizeWeight || 0, wantFill = opts.refScore != null ? opts.refScore : null;
  const area = pw * ph;
  let best = { x: 0, y: 0, count: -1, merit: -Infinity, iou: null, fill: null };
  for (let dy = -radius; dy <= radius; dy += 2) {
    for (let dx = -radius; dx <= radius; dx += 2) {
      const x0 = Math.max(0, Math.min(w - pw, Math.round(px + dx - pw / 2)));
      const y0 = Math.max(0, Math.min(h - ph, Math.round(py + dy - ph / 2)));
      const c = winSum(ii, w, x0, y0, pw, ph);
      let merit = pen ? c - pen * (dx * dx + dy * dy) : c;
      let iou = null, fill = null;
      if (template && sw) {
        iou = gridIoU(maskGrid(mask, w, h, { x: x0, y: y0, w: pw, h: ph }), template);
        merit += sw * iou * area;
      }
      if (zw && wantFill != null) {
        fill = c / area;
        merit -= zw * Math.abs(fill - wantFill) * area;
      }
      if (merit > best.merit) best = { x: x0, y: y0, count: c, merit, iou, fill };
    }
  }
  const frac = best.count / (pw * ph);
  const box = { x: best.x, y: best.y, w: pw, h: ph };
  const extent = blobExtent(mask, w, h, box);
  const gate = identityOk(prevBox, box, frac, {
    maxJump, minScore: opts.minScore, refScore,
    vel: opts.vel, prevExtent: opts.prevExtent, extent, shift: opts.shift,
  });
  return {
    box,
    score: Math.round(frac * 1000) / 1000,
    iou: best.iou == null ? null : Math.round(best.iou * 1000) / 1000,
    lost: !gate.ok,
    reason: gate.reason,
    extent,
    cx: box.x + box.w / 2,
    cy: box.y + box.h / 2,
  };
}

/**
 * How straight the drawn path is: total distance walked divided by the distance
 * between the first and last point. A clean run is close to 1; a tracker that
 * hops between team-mates in the same kit makes it 3 or more, and the drawn
 * path then looks like movement that never happened. Lost frames are skipped,
 * and a step across a gap is not counted, because that jump is the re-find, not
 * a step.
 */
export function pathStats(steps) {
  if (!Array.isArray(steps) || steps.length < 2) return { length: 0, displacement: 0, ratio: null, points: 0 };
  const pts = steps.filter(s => s && !s.lost && s.w > 0).map(s => [s.x + s.w / 2, s.y + s.h / 2]);
  if (pts.length < 2) return { length: 0, displacement: 0, ratio: null, points: pts.length };
  let length = 0;
  for (let i = 1; i < steps.length; i++) {
    const a = steps[i - 1], b = steps[i];
    if (!a || !b || a.lost || b.lost || !(a.w > 0) || !(b.w > 0)) continue;
    length += Math.hypot((b.x + b.w / 2) - (a.x + a.w / 2), (b.y + b.h / 2) - (a.y + a.h / 2));
  }
  const displacement = Math.hypot(pts[pts.length - 1][0] - pts[0][0], pts[pts.length - 1][1] - pts[0][1]);
  return {
    length: Math.round(length * 10) / 10,
    displacement: Math.round(displacement * 10) / 10,
    ratio: displacement > 0.5 ? Math.round((length / displacement) * 100) / 100 : null,
    points: pts.length,
  };
}

/**
 * Coarse occupancy grid of the shirt mask inside a box (default 8x8). Two men in
 * the same kit have different shapes: one is a torso and legs, the other a
 * different pose. Comparing grids tells them apart where colour cannot.
 */
export function maskGrid(mask, w, h, box, g = 8) {
  const out = new Uint8Array(g * g);
  const bw = box.w / g, bh = box.h / g;
  for (let gy = 0; gy < g; gy++) {
    for (let gx = 0; gx < g; gx++) {
      let on = 0, tot = 0;
      const x0 = Math.round(box.x + gx * bw), x1 = Math.round(box.x + (gx + 1) * bw);
      const y0 = Math.round(box.y + gy * bh), y1 = Math.round(box.y + (gy + 1) * bh);
      for (let y = y0; y < y1; y++) {
        if (y < 0 || y >= h) continue;
        for (let x = x0; x < x1; x++) {
          if (x < 0 || x >= w) continue;
          tot++; if (mask[y * w + x]) on++;
        }
      }
      out[gy * g + gx] = tot && on / tot >= 0.5 ? 1 : 0;
    }
  }
  return out;
}

/** Intersection over union of two occupancy grids, 0..1. */
export function gridIoU(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let inter = 0, uni = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] && b[i]) inter++;
    if (a[i] || b[i]) uni++;
  }
  return uni ? inter / uni : 0;
}

/**
 * Connected blobs of shirt colour in a frame: the candidate list for finding a
 * player again after he disappeared (occlusion, a camera cut, a crowd of
 * bodies). Returns bounding boxes in frame pixels with their fill density.
 */
export function shirtBlobs(mask, w, h, { minArea = 12 } = {}) {
  const seen = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const out = [];
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p] || seen[p]) continue;
    let sp = 0; stack[sp++] = p; seen[p] = 1;
    let n = 0, minX = w, maxX = -1, minY = h, maxY = -1;
    while (sp) {
      const q = stack[--sp];
      const x = q % w, y = (q - x) / w;
      n++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0 && mask[q - 1] && !seen[q - 1]) { seen[q - 1] = 1; stack[sp++] = q - 1; }
      if (x < w - 1 && mask[q + 1] && !seen[q + 1]) { seen[q + 1] = 1; stack[sp++] = q + 1; }
      if (y > 0 && mask[q - w] && !seen[q - w]) { seen[q - w] = 1; stack[sp++] = q - w; }
      if (y < h - 1 && mask[q + w] && !seen[q + w]) { seen[q + w] = 1; stack[sp++] = q + w; }
    }
    if (n < minArea) continue;
    const bw = maxX - minX + 1, bh = maxY - minY + 1;
    out.push({ x: minX, y: minY, w: bw, h: bh, n, density: n / (bw * bh), cx: minX + bw / 2, cy: minY + bh / 2 });
  }
  return out;
}

/**
 * Find the player again anywhere in the frame after the track lost him.
 *
 * This is the one place a track is allowed to move a long way, so the gate
 * matters more than the search: a blob only counts if it is as full of the
 * shirt colour as the player was when he was picked, and if its height on
 * screen still fits the depth he had (a team-mate standing nearer or further
 * is a different person, not a re-found one). Among the survivors the nearest
 * to where he was last seen wins. Nothing passing the gate means null — a
 * missing player stays missing.
 */
/**
 * Pick the re-found blob that is most likely to be the same player.
 *
 * Nearest-to-last is not enough: when two team-mates in the same kit cross, the
 * other one is nearest right after the crossing, so a nearest-only rule hands
 * the identity to the wrong man. A player who was running one way is ahead of
 * his last position, not behind it, so a candidate behind the motion is only
 * accepted when nothing else is there, and then it is flagged as a suspect.
 */
export function rankRefind(cands, { last = null, vel = null, travelFrames = 1 } = {}) {
  if (!cands || !cands.length) return null;
  const v = vel && Math.hypot(vel.x, vel.y) >= 2 ? vel : null;
  const pred = last && v ? { x: last.x + v.x * travelFrames, y: last.y + v.y * travelFrames } : last;
  const scored = cands.map(b => {
    const toPred = pred ? Math.hypot(b.cx - pred.x, b.cy - pred.y) : 0;
    const dx = last ? b.cx - last.x : 0, dy = last ? b.cy - last.y : 0;
    const cos = v && Math.hypot(dx, dy) >= 2
      ? (dx * v.x + dy * v.y) / (Math.hypot(dx, dy) * Math.hypot(v.x, v.y))
      : 1;
    const behind = !!v && cos < -0.2;
    return { blob: b, toPred, cos, behind, cost: toPred + (behind ? 1e6 : 0) };
  });
  scored.sort((a, b) => a.cost - b.cost);
  const best = scored[0];
  // #49: two candidates near enough to each other are not a decision. A player who was
  // out of sight can be either of them, and picking one hands the identity to the wrong
  // man silently. Near-equal comes back as ambiguous, and the caller keeps him lost.
  if (scored.length > 1) {
    const second = scored[1];
    const gap = second.cost - best.cost;
    if (gap <= Math.max(4, best.cost * 0.35)) {
      return { ambiguous: true, gap, best: best.blob, second: second.blob };
    }
  }
  return { blob: best.blob, suspect: best.behind, cos: best.cos, toPred: best.toPred, ranked: scored };
}

/**
 * How much of the frame the colour under the tap covers.
 *
 * A shirt covers a fraction of a percent of the frame. Grass, crowd and the
 * advertising boards cover several percent, and a tap that lands on those
 * produces a key that tracks the pitch instead of a player: the box then walks
 * off with the camera and the analyst is told a player was lost who was never
 * found. This is the measurement that tells the two apart, and it is a ratio so
 * it does not depend on the clip's resolution.
 */
/**
 * Arrow heads for a movement path.
 *
 * The trail shows where a player went; without a direction it does not say which
 * way round he went. One head every `every` points, pointing along the segment it
 * sits on, so a change of direction is visible as a change in the arrow.
 * Points are [x, y] in frame pixels; the size is in the same units.
 */
export function arrowHeads(points, { every = 6, size = 7, minPoints = 5, maxStep } = {}) {
  const out = [];
  if (!Array.isArray(points) || points.length < Math.max(2, minPoints)) return out;
  // A trail with a jump in it is a trail with a gap the tracker did not see, and
  // the line across that gap is not a direction he ran. The median step is what a
  // real frame-to-frame move looks like here, so a step several times longer than
  // that is a jump and gets no arrow.
  const steps = [];
  for (let i = 1; i < points.length; i++) steps.push(Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
  const sorted = steps.slice().sort((a, b) => a - b);
  const med = sorted.length ? sorted[sorted.length >> 1] : 0;
  const cap = maxStep ?? (med > 0 ? med * 4 : Infinity);
  for (let i = every; i < points.length; i += every) {
    const a = points[i - 1], b = points[i];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1.5) continue;
    if (len > cap) continue;
    const ux = dx / len, uy = dy / len;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    out.push({
      x: mx, y: my, angle: Math.atan2(uy, ux),
      pts: [
        [mx + ux * size, my + uy * size],
        [mx - ux * size * 0.5 - uy * size * 0.55, my - uy * size * 0.5 + ux * size * 0.55],
        [mx - ux * size * 0.5 + uy * size * 0.55, my - uy * size * 0.5 - ux * size * 0.55],
      ],
    });
  }
  return out;
}

export function keyCoverage(rgba, w, h, key) {
  if (!rgba || !key) return 0;
  const m = colorMask(rgba, w, h, key);
  let n = 0;
  for (let i = 0; i < m.length; i++) if (m[i]) n++;
  return n / (w * h);
}

export function reacquire(mask, w, h, opts = {}) {
  const { refScore = null, prevExtent = null, last = null, maxRatio = 1.45, minRatio = 0.69, maxTravel = null } = opts;
  const minDensity = refScore != null ? Math.max(0.45 * refScore, 0.015) : 0.02;
  const minArea = opts.minArea != null ? opts.minArea : Math.max(12, Math.round((prevExtent?.n ?? 0) * 0.25));
  const blobs = shirtBlobs(mask, w, h, { minArea });
  const cands = blobs.filter(b => {
    if (b.density < minDensity) return false;
    // A player covers a bounded distance while he is out of sight. Without this
    // limit a same-kit team-mate anywhere on the pitch can be taken for him.
    if (maxTravel != null && last && Math.hypot(b.cx - last.x, b.cy - last.y) > maxTravel) return false;
    if (prevExtent && prevExtent.h >= 6 && b.h >= 6) {
      const ratio = b.h / prevExtent.h;
      if (ratio > maxRatio || ratio < minRatio) return false;
    }
    return true;
  });
  if (!cands.length) return null;
  if (!last) return cands.sort((a, b) => b.n - a.n)[0];
  const pick = rankRefind(cands, { last, vel: opts.vel ?? null, travelFrames: opts.travelFrames ?? 1 });
  if (pick?.ambiguous) return { ambiguous: true };
  return pick ? { ...pick.blob, suspect: pick.suspect, cos: pick.cos } : null;
}

import { applyH } from './math.js';

/**
 * Turn a tracked path into metres on the pitch.
 *
 * Each step is {x, y, w, h, lost, shift:{dx,dy}}. `shift` is how far the whole
 * picture moved since the previous step (camera pan), so it is taken out
 * before the feet position goes through the calibration homography: without
 * that, a panning camera looks like a player running. Lost steps break the
 * path instead of joining across the gap.
 */
export function trackMetres(steps, H, opts = {}) {
  const { maxGap = 1, fps = null, resync = 3 } = opts;
  if (!H) return { metres: null, frames: 0, gaps: 0, uncertain: 0, uncertainSeconds: null, reason: 'no-calibration' };
  let camX = 0, camY = 0, prev = null, metres = 0, frames = 0, gaps = 0, broken = false;
  let uncertain = 0, sinceGap = null;
  for (const st of steps) {
    if (st.shift) { camX += st.shift.dx ?? 0; camY += st.shift.dy ?? 0; }
    if (st.lost) {
      // A held box is not evidence of the player: it never becomes distance,
      // and the moment counts as uncertain time.
      uncertain++;
      prev = null; broken = true; continue;
    }
    const feet = applyH(H, { x: st.x + st.w / 2 - camX, y: st.y + st.h - camY });
    if (!feet) { uncertain++; prev = null; broken = true; continue; }
    if (broken && frames > 0) {
      // The path resumes where the player was found again; the stretch across
      // the gap is never invented, and the first frames after it stay marked
      // uncertain because a swap between two team-mates could have happened.
      gaps++; broken = false; sinceGap = resync;
    }
    if (sinceGap != null && sinceGap > 0) { uncertain++; sinceGap--; if (sinceGap === 0) sinceGap = null; }
    if (prev) {
      const d = Math.hypot(feet.x - prev.x, feet.y - prev.y);
      if (d <= maxGap * 30) metres += d;
    }
    prev = feet;
    frames++;
  }
  return {
    metres, frames, gaps, uncertain,
    uncertainSeconds: fps ? Math.round((uncertain / fps) * 10) / 10 : null,
    reason: frames < 2 ? 'too-few-frames' : 'ok',
  };
}

/**
 * The identity gate. Colour says "a player in this kit", never "this player",
 * so a dense window of the right colour is not enough: the window must also
 * be close enough to where the player was (people do not teleport a body
 * length between two frames) and still as full of the shirt colour as it was
 * when it was picked. When either check fails the track is reported lost
 * rather than silently hopping to a team-mate.
 */
export function identityOk(prevBox, box, score, opts = {}) {
  const { maxJump = 1.0, refScore = null, vel = null, prevExtent = null, extent = null, shift = null } = opts;
  // A player box at broadcast resolution is only ~9% shirt pixels: the rest is
  // grass, skin and shorts. So the density floor is relative to the density
  // measured when the player was picked, never an absolute constant.
  const minScore = opts.minScore != null ? opts.minScore
    : (refScore != null ? Math.max(0.45 * refScore, 0.015) : 0.02);
  const hRef = Math.max(4, prevBox.h);
  const dcx = (box.x + box.w / 2) - (prevBox.x + prevBox.w / 2);
  const dcy = (box.y + box.h / 2) - (prevBox.y + prevBox.h / 2);
  const jump = Math.hypot(dcx, dcy) / hRef;
  if (score < minScore) return { ok: false, reason: 'faded', jump, score };
  if (jump > maxJump) return { ok: false, reason: 'jump', jump, score };
  if (refScore != null && score < refScore * 0.45) return { ok: false, reason: 'thinned', jump, score };
  // Direction: a player running one way does not switch to running the other
  // way between two frames. A window that does is a different player.
  // The step and the velocity have to be in the SAME frame of reference: the
  // velocity is world-frame (the camera's shift is already taken out of it), so
  // the step must be too. Comparing the raw screen step against a compensated
  // velocity made a panning camera look like a reversal: on the Commons clip
  // the picture moved 7.1 px while he moved 5, the step read as -2.1 against a
  // velocity of -2.4, and cos came out -1. Both sides are also measured in body
  // heights, not pixels, so the same gate means the same thing at 390 and 960.
  if (vel) {
    const sdx = shift ? (shift.dx || 0) : 0, sdy = shift ? (shift.dy || 0) : 0;
    const wdx = dcx - sdx, wdy = dcy - sdy;
    const minMove = 0.1 * hRef;
    const stepMag = Math.hypot(wdx, wdy), velMag = Math.hypot(vel.x, vel.y);
    if (stepMag >= minMove && velMag >= minMove) {
      const cos = (wdx * vel.x + wdy * vel.y) / (stepMag * velMag);
      if (cos < -0.3) return { ok: false, reason: 'reversed', jump, score, cos };
    }
  }
  // A merge: two players in the same kit crossing make one wide blob. While it
  // is wide the box follows the middle of two men, so the identity is not known
  // and the step is reported lost instead of sliding onto the other player.
  if (prevExtent && extent && prevExtent.w >= 6 && extent.w >= 6) {
    const wr = extent.w / prevExtent.w;
    if (wr > 1.55) return { ok: false, reason: 'merged', jump, score, wr };
  }
  // Depth: the shirt blob's height on screen changes slowly. A step change
  // means the window landed on a team-mate standing nearer or further away.
  if (prevExtent && extent && prevExtent.h >= 6 && extent.h >= 6) {
    const ratio = extent.h / prevExtent.h;
    if (ratio > 1.45 || ratio < 0.69) return { ok: false, reason: 'resized', jump, score, ratio };
  }
  return { ok: true, reason: 'held', jump, score };
}

/**
 * The movement trail for the overlay: one point per tracked frame, taken from
 * the box centre. Frames where the identity was lost are left out, so the trail
 * never draws a line across a gap the tracker did not actually see.
 * `stride` thins the points for drawing; `max` caps the array for long runs.
 */
export function trailPoints(steps, { stride = 2, max = 600 } = {}) {
  const pts = [];
  for (let i = 0; i < (steps?.length ?? 0); i++) {
    const s = steps[i];
    if (!s || s.lost) continue;
    if (i % stride !== 0 && i !== steps.length - 1) continue;
    pts.push([s.x + s.w / 2, s.y + s.h / 2]);
  }
  if (pts.length <= max) return pts;
  const thinned = [];
  const step = pts.length / max;
  for (let i = 0; i < max; i++) thinned.push(pts[Math.floor(i * step)]);
  return thinned;
}
