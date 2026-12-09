// unused — kept for future integration, see docs/DEAD-CODE-AUDIT.md
// Ball from pixels, not from the model.
//
// Measured on a real app clip (2-leao-h264.mp4, 408x358): the COCO ball class
// finds something in 4 of 10 whole frames and 9 of 10 with 2x2 tiles, but the
// best tiled box (0.71) sits on empty grass while the real ball, a white dot
// next to the keeper, is missed. A confident box on grass is worse than no box,
// so the model is not asked for the ball here. This module looks for what a ball
// actually is in the pixels: a small, round, bright, low-saturation blob that
// moves fast against the pitch and keeps a steady direction.
//
// Everything is pure and takes plain RGBA pixels, so it runs and is tested with
// no browser and no model.

const DEFAULT = {
  bright: 120,        // loosened once: a ball on the grey net reads ~120-150, not 150+
  satMax: 110,        // a ball on grass reads yellow-white (222,246,154): max-min 92, not 45
  minArea: 2,         // a 2x2 dot at 408 px wide is the smallest honest reading
  maxArea: 90,        // bigger than this is a shirt, a head or a line junction
  aspect: 2.2,        // width/height outside 1/2.2..2.2 is a line, not a dot
  fillMin: 0.45,      // a dot fills its own box; a line does not
  lineRun: 3,         // bright run through the centre > 3x the blob width = a line
  maxShift: 24,       // camera pan search window, pixels
  minSpeed: 3,        // px/frame: slower than this is not a ball in flight
  maxSpeed: 140,
  globalTol: 4,       // px/frame: closer than this to the camera motion = background
  minFrames: 3,       // three linked sightings before anything is reported
  grassMin: 0.30,     // loosened once: a ball next to the net has less grass around it
  peak: true,         // the ball is the brightest thing in its neighbourhood
  peakWin: 2,         // ...in a 5x5 window
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// Coarse grayscale, for the camera-motion estimate only.
export function grayDown(rgba, w, h, factor = 8) {
  const gw = Math.max(1, Math.floor(w / factor));
  const gh = Math.max(1, Math.floor(h / factor));
  const out = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let sum = 0, n = 0;
      for (let y = gy * factor; y < Math.min(h, (gy + 1) * factor); y++) {
        for (let x = gx * factor; x < Math.min(w, (gx + 1) * factor); x++) {
          const i = (y * w + x) * 4;
          sum += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
          n++;
        }
      }
      out[gy * gw + gx] = n ? sum / n : 0;
    }
  }
  return { w: gw, h: gh, data: out };
}

// How far the whole picture moved between two frames. A pan moves the pitch and
// the ball together, so this is what has to be subtracted before a candidate can
// be called "moving".
export function estimateShift(a, b, maxShift = DEFAULT.maxShift, factor = 8) {
  const ga = grayDown(a.rgba ?? a.data, a.w, a.h, factor);
  const gb = grayDown(b.rgba ?? b.data, b.w, b.h, factor);
  const lim = Math.max(1, Math.round(maxShift / factor));
  let best = { dx: 0, dy: 0, score: Infinity };
  for (let dy = -lim; dy <= lim; dy++) {
    for (let dx = -lim; dx <= lim; dx++) {
      let sum = 0, n = 0;
      for (let y = lim; y < ga.h - lim; y++) {
        for (let x = lim; x < ga.w - lim; x++) {
          const j = (y + dy) * gb.w + (x + dx);
          if (j < 0 || j >= gb.data.length) continue;
          sum += Math.abs(ga.data[y * ga.w + x] - gb.data[j]);
          n++;
        }
      }
      if (!n) continue;
      const score = sum / n;
      if (score < best.score) best = { dx: dx * factor, dy: dy * factor, score };
    }
  }
  return best;
}

// How much of the square around a point is grass. A ball is surrounded by pitch;
// a speck in the crowd or on an advertising board is not.
export function grassShare(rgba, w, h, cx, cy, radius = 10) {
  let green = 0, total = 0;
  for (let y = cy - radius; y <= cy + radius; y++) {
    if (y < 0 || y >= h) continue;
    for (let x = cx - radius; x <= cx + radius; x++) {
      if (x < 0 || x >= w) continue;
      const i = (y * w + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      total++;
      if (g > 55 && g > r * 1.1 && g > b * 1.1) green++;
    }
  }
  return total ? green / total : 0;
}

// Small bright round blobs in one frame. Connected components over the pixels
// that pass the brightness/saturation test, then a shape filter that rejects
// lines (pitch markings) and big bright areas (shirts, heads, the crowd).
export function whiteBlobs(rgba, w, h, opts = {}) {
  const o = { ...DEFAULT, ...opts };
  const seen = new Uint8Array(w * h);
  const blobs = [];
  const bright = (i) => {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    return mx >= o.bright && mx - mn <= o.satMax;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (seen[p]) continue;
      seen[p] = 1;
      if (!bright(p * 4)) continue;
      // flood fill, bounded: a component bigger than maxArea is abandoned
      const stack = [[x, y]];
      let area = 0, x0 = x, x1 = x, y0 = y, y1 = y, sx = 0, sy = 0;
      while (stack.length) {
        const [cx, cy] = stack.pop();
        area++;
        sx += cx; sy += cy;
        if (cx < x0) x0 = cx; if (cx > x1) x1 = cx;
        if (cy < y0) y0 = cy; if (cy > y1) y1 = cy;
        if (area > o.maxArea * 4) break;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx, ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const q = ny * w + nx;
            if (seen[q]) continue;
            seen[q] = 1;
            if (bright(q * 4)) stack.push([nx, ny]);
          }
        }
      }
      if (area < o.minArea || area > o.maxArea) continue;
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      const aspect = bw / Math.max(1, bh);
      if (aspect > o.aspect || aspect < 1 / o.aspect) continue;
      const fill = area / (bw * bh);
      if (fill < o.fillMin) continue;
      const cx = Math.round(sx / area), cy = Math.round(sy / area);
      // A blob sitting on a pitch line has a long bright run through its centre,
      // horizontally or vertically: the markings run in both directions.
      let runX = 0, runY = 0;
      for (let k = cx - 6; k <= cx + 6; k++) {
        if (k < 0 || k >= w) continue;
        if (bright((cy * w + k) * 4)) runX++;
      }
      for (let k = cy - 6; k <= cy + 6; k++) {
        if (k < 0 || k >= h) continue;
        if (bright((k * w + cx) * 4)) runY++;
      }
      const runLim = Math.max(3, bw * o.lineRun);
      if (runX > runLim || runY > runLim) continue;
      // A ball sits on grass. The crowd, the advertising boards and the stands are
      // full of small bright specks that are not green around them, so the pixels
      // around the blob decide: measured on a real clip, this is what kept a path
      // in the stands and a path on the touchline from being called a ball.
      const share = grassShare(rgba, w, h, cx, cy, 10);
      if (share < o.grassMin) continue;
      // A ball is the brightest thing around it, even when it sits on the goal net:
      // the net is grey and the ball is white. Nothing else on the pitch has that.
      if (o.peak) {
        let peak = 0;
        for (let y = cy - o.peakWin; y <= cy + o.peakWin; y++) {
          if (y < 0 || y >= h) continue;
          for (let x = cx - o.peakWin; x <= cx + o.peakWin; x++) {
            if (x < 0 || x >= w) continue;
            const j = (y * w + x) * 4;
            const m = Math.max(rgba[j], rgba[j + 1], rgba[j + 2]);
            if (m > peak) peak = m;
          }
        }
        const mine = Math.max(rgba[(cy * w + cx) * 4], rgba[(cy * w + cx) * 4 + 1], rgba[(cy * w + cx) * 4 + 2]);
        if (mine < peak - 2) continue;
      }
      blobs.push({ x: cx, y: cy, area, w: bw, h: bh, fill: Math.round(fill * 100) / 100, grass: Math.round(share * 100) / 100 });
    }
  }
  return blobs;
}

// Frames: [{ t, rgba, w, h }]. Returns the single best ball path, or a reason.
// A path is only reported when at least minFrames sightings line up with a
// steady, fast direction that the camera motion does not explain.
export function ballMotionPath(frames, opts = {}) {
  const o = { ...DEFAULT, ...opts };
  const list = (frames ?? []).filter(f => f && f.rgba && f.w > 0 && f.h > 0);
  if (list.length < 2) return { ok: false, reason: 'محتاج إطارين على الأقل', points: [], stats: { frames: list.length } };

  const perFrame = [];
  let blobsTotal = 0;
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    const blobs = whiteBlobs(f.rgba, f.w, f.h, o);
    blobsTotal += blobs.length;
    const shift = i === 0 ? { dx: 0, dy: 0 } : estimateShift(list[i - 1], f, o.maxShift);
    perFrame.push({ t: f.t, blobs, shift, dt: i === 0 ? 0 : Math.max(1e-3, f.t - list[i - 1].t) });
  }

  // Link blobs across frames: nearest next blob that is fast enough, not faster
  // than the camera itself, and whose direction stays within 60 degrees.
  const paths = [];
  for (let i = 0; i < perFrame.length; i++) {
    for (const b of perFrame[i].blobs) {
      const path = [{ t: perFrame[i].t, x: b.x, y: b.y, area: b.area }];
      let cur = b, idx = i;
      while (idx + 1 < perFrame.length) {
        const nf = perFrame[idx + 1];
        const dt = nf.dt || 1;
        const camX = nf.shift.dx, camY = nf.shift.dy;   // pixels per frame
        let best = null, bestD = Infinity;
        for (const nb of nf.blobs) {
          const stepX = nb.x - cur.x, stepY = nb.y - cur.y;
          const vx = stepX / dt, vy = stepY / dt;
          const speed = Math.hypot(vx, vy);
          if (speed < o.minSpeed || speed > o.maxSpeed) continue;
          // moving the same way the whole picture moved = background, not a ball
          const residual = Math.hypot(stepX - camX, stepY - camY);
          if (residual < o.globalTol) continue;
          if (path.length >= 2) {
            const prev = path[path.length - 2], last = path[path.length - 1];
            const pdt = Math.max(1e-3, last.t - prev.t);
            const pvx = (last.x - prev.x) / pdt, pvy = (last.y - prev.y) / pdt;
            const dot = pvx * vx + pvy * vy;
            const mag = Math.hypot(pvx, pvy) * speed;
            if (mag > 0 && dot / mag < 0.5) continue; // direction turned > 60 degrees
          }
          const d = Math.hypot(nb.x - cur.x, nb.y - cur.y);
          if (d < bestD) { bestD = d; best = nb; }
        }
        if (!best) break;
        path.push({ t: nf.t, x: best.x, y: best.y, area: best.area });
        cur = best; idx++;
      }
      if (path.length >= o.minFrames) paths.push(path);
    }
  }

  if (!paths.length) {
    return {
      ok: false,
      reason: `مفيش مسار كرة: ${blobsTotal} بلوب فاتح في ${list.length} إطار، ومفيش ${o.minFrames} إطارات ورا بعض بسرعة واتجاه ثابت`,
      points: [],
      stats: { frames: list.length, blobs: blobsTotal, paths: 0 },
    };
  }
  paths.sort((a, b) => b.length - a.length || (a[0].area - b[0].area));
  const best = paths[0];
  const score = Math.round(clamp(best.length / list.length, 0, 1) * 100) / 100;
  return { ok: true, points: best, score, reason: `${best.length} إطارات متتابعة على مسار واحد`, stats: { frames: list.length, blobs: blobsTotal, paths: paths.length } };
}
