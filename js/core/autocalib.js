// Automatic calibration from the pitch markings.
//
// pitchdetect finds the white markings in a frame. This module turns them into
// the two things the calibration screen needs: a match number that can be low
// (so a wrong calibration is caught instead of trusted), and a nudge of the
// analyst's four points onto the paint.
//
// It never invents a homography: the four points still come from the analyst.
// When the frame has no markings to measure against, every function here says
// so with a reason and the manual calibration stands unchanged.
import { applyH, invert3, homographyDLT } from './math.js';
import { detectPitchLinesGradient } from './pitchdetect.js';
import { pitchModelPolylines, DEFAULT_DIMS } from './pitch.js';

// Markings in one frame, with the numbers behind the verdict.
export function frameMarkings(img, opts = {}) {
  const d = detectPitchLinesGradient(img, opts);
  const onTurf = d.onTurf || [];
  const segs = onTurf.length ? onTurf : (d.segments || []);
  return {
    segments: segs,
    onTurf: onTurf.length,
    all: (d.segments || []).length,
    quality: d.quality,
    turfShare: d.turfShare,
    vp: d.vp,
    usedFallback: !onTurf.length && (d.segments || []).length > 0,
  };
}

// Clip one projected model edge to the frame (Liang–Barsky) and keep only the
// visible runs long enough to mean anything. A 3-pixel sliver at the frame edge
// says nothing about whether a calibration is right.
function visibleRuns(poly, invH, width, height, minLen) {
  const runs = [];
  for (let i = 0; i + 1 < poly.length; i++) {
    const a0 = applyH(invH, { x: poly[i][0], y: poly[i][1] });
    const b0 = applyH(invH, { x: poly[i + 1][0], y: poly[i + 1][1] });
    if (!a0 || !b0) continue;
    if (![a0.x, a0.y, b0.x, b0.y].every(Number.isFinite)) continue;
    const dx = b0.x - a0.x, dy = b0.y - a0.y;
    let t0 = 0, t1 = 1, keep = true;
    const p = [-dx, dx, -dy, dy];
    const q = [a0.x, width - a0.x, a0.y, height - a0.y];
    for (let k = 0; k < 4; k++) {
      if (p[k] === 0) { if (q[k] < 0) { keep = false; break; } continue; }
      const r = q[k] / p[k];
      if (p[k] < 0) { if (r > t1) { keep = false; break; } if (r > t0) t0 = r; }
      else { if (r < t0) { keep = false; break; } if (r < t1) t1 = r; }
    }
    if (!keep || t1 <= t0) continue;
    const a = { x: a0.x + dx * t0, y: a0.y + dy * t0 };
    const b = { x: a0.x + dx * t1, y: a0.y + dy * t1 };
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < minLen) continue;
    runs.push([a, b, len]);
  }
  return runs;
}

const distToSeg = (px, py, s) => {
  const dx = s.x2 - s.x1, dy = s.y2 - s.y1;
  const len2 = dx * dx + dy * dy;
  if (!len2) return Math.hypot(px - s.x1, py - s.y1);
  let t = ((px - s.x1) * dx + (py - s.y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (s.x1 + t * dx), py - (s.y1 + t * dy));
};

// The check that can fail: how much of the pitch model lands on detected paint.
// Only model edges that are actually visible and long enough in the frame are
// counted, and the tolerance scales with the frame, so the number means the
// same thing on a 960-pixel canvas and on a 390-pixel phone canvas.
export function calibCoverage({ H, dims = DEFAULT_DIMS, segments, width, height, tol, minLenPx, samples = 10 }) {
  const inv = invert3(H);
  if (!inv) return { ok: false, reason: 'المعايرة مش قابلة للعكس' };
  if (!segments || !segments.length) return { ok: false, reason: 'مفيش خطوط ملعب مكتشفة في الإطار' };
  const tolPx = tol ?? Math.max(4, Math.round(Math.min(width, height) / 90));
  const minLen = minLenPx ?? Math.round(Math.min(width, height) * 0.06);
  let hits = 0, total = 0, lines = 0, linesHit = 0, sumD = 0;
  for (const poly of pitchModelPolylines(dims, { circle: false })) {
    const runs = visibleRuns(poly, inv, width, height, minLen);
    if (!runs.length) continue;
    lines++;
    let lh = 0, ln = 0;
    for (const [a, b, len] of runs) {
      const n = Math.max(2, Math.round(samples * Math.min(1, len / 200)));
      for (let k = 0; k < n; k++) {
        const f = (k + 0.5) / n;
        const px = a.x + (b.x - a.x) * f, py = a.y + (b.y - a.y) * f;
        let best = Infinity;
        for (const s of segments) { const d = distToSeg(px, py, s); if (d < best) { best = d; if (best <= tolPx) break; } }
        sumD += Math.min(best, tolPx * 4); ln++; total++;
        if (best <= tolPx) { lh++; hits++; }
      }
    }
    if (ln >= 6 && lh / ln >= 0.5) linesHit++;
  }
  if (!total) return { ok: false, reason: 'الملعب المحسوب كله خارج الكادر', lines: 0, linesHit: 0 };
  return {
    ok: true,
    coverage: +(hits / total).toFixed(2),
    hits, samples: total,
    meanDist: +(sumD / total).toFixed(2),
    lines, linesHit, tolPx,
  };
}

// Move the four points by small steps until the projected model sits on the
// paint. Coverage is the reported number; the mean distance is what is being
// minimised, because it changes smoothly while coverage is quantised.
export function refineCalib({ corners, targets, segments, width, height, dims = DEFAULT_DIMS, steps = [8, 4, 2, 1], maxPasses = 3 }) {
  const start = corners.map(p => ({ x: p.x, y: p.y }));
  const baseLines = calibCoverage({ H: homographyDLT(start, targets).H, dims, segments, width, height }).lines || 0;
  const evaluate = pts => {
    const h = homographyDLT(pts, targets);
    if (!h.ok) return { cost: Infinity, cov: null };
    const c = calibCoverage({ H: h.H, dims, segments, width, height });
    if (!c.ok) return { cost: Infinity, cov: null };
    // Losing visible lines would let the cost fall by measuring less, so it is
    // charged for, not rewarded.
    const penalty = Math.max(0, baseLines - c.lines) * 40;
    return { cost: c.meanDist + penalty, cov: c };
  };
  let pts = start;
  let cur = evaluate(pts);
  if (!cur.cov) return { ok: false, reason: cur.cov === null ? 'مش قادر أحسب تطابق الخطوط' : '', corners: start };
  let moved = 0;
  for (let pass = 0; pass < maxPasses; pass++) {
    let any = false;
    for (let i = 0; i < pts.length; i++) {
      for (const axis of ['x', 'y']) {
        for (const st of steps) {
          for (const dir of [1, -1]) {
            const trial = pts.map((p, j) => (j === i ? { ...p, [axis]: p[axis] + dir * st } : p));
            const e = evaluate(trial);
            if (e.cost < cur.cost - 0.05) { cur = e; pts = trial; any = true; moved += st; }
          }
        }
      }
    }
    if (!any) break;
  }
  const H = homographyDLT(pts, targets);
  const after = calibCoverage({ H: H.H, dims, segments, width, height });
  const meanMove = pts.reduce((a, p, i) => a + Math.hypot(p.x - start[i].x, p.y - start[i].y), 0) / pts.length;
  return { ok: after.ok, H: H.H, corners: pts, after, meanMove: +meanMove.toFixed(1), stepsMoved: moved };
}

// One call for the calibration screen: read the markings in the frame, measure
// the analyst's four points against them, nudge them onto the paint, and report
// both numbers. The nudged points are only used when they are measurably
// better; otherwise the analyst's own points stand and the screen says why.
export function autoCalibrate({ img, corners, targets, dims = DEFAULT_DIMS, minGain = 0.05, minCoverage = 0.5 }) {
  const mk = frameMarkings(img);
  const info = { segments: mk.segments.length, onTurf: mk.onTurf, all: mk.all, quality: mk.quality, marks: mk.segments };
  if (!mk.segments.length) return { ok: false, applied: false, reason: 'مفيش خطوط ملعب مكتشفة في الإطار ده', ...info };
  const h0 = homographyDLT(corners, targets);
  if (!h0.ok) return { ok: false, applied: false, reason: h0.reason, ...info };
  const before = calibCoverage({ H: h0.H, dims, segments: mk.segments, width: img.width, height: img.height });
  if (!before.ok) return { ok: false, applied: false, reason: before.reason, ...info };
  const ref = refineCalib({ corners, targets, segments: mk.segments, width: img.width, height: img.height, dims });
  if (!ref.ok || !ref.after?.ok) return { ok: false, applied: false, reason: 'التحسين فشل', before, ...info };
  const gain = +(ref.after.coverage - before.coverage).toFixed(2);
  const applied = gain >= minGain && ref.after.lines >= before.lines && ref.after.coverage >= minCoverage;
  return {
    ok: true, applied, gain,
    before, after: ref.after, meanMove: ref.meanMove,
    corners: applied ? ref.corners : corners,
    H: applied ? ref.H : h0.H,
    ...info,
  };
}
