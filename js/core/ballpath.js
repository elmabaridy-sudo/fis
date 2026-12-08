// Automatic ball path from the detector.
//
// Why tiles: the detector shrinks every frame it is given to 640x640 before it
// looks at it, so feeding it an upscaled frame changes nothing. Measured on 65
// real frames of the same clip (js/core/yolo.js, ball class):
//
//   whole frame, 360p         31/65 frames with a ball >= 0.12
//   whole frame, Lanczos 2x   35/65
//   whole frame, ESPCN 4x     32/65
//   4 tiles, 360p (no SR)     45/65   <- the gain is the tiles, not the upscale
//   4 tiles, ESPCN 4x         45/65
//
// So this module splits the frame into tiles and runs the detector on each one.
// Everything here is pure so it can be tested without a browser.

export const BALL_CONF = 0.12;   // the app's threshold: a ball read counts here
export const BALL_LOW = 0.05;    // below the threshold but above noise: "غير مؤكد"
export const BALL_TILES = 2;     // cols = rows = 2

// Rectangles covering the frame, left to right, top to bottom.
export function tileRects(w, h, cols = BALL_TILES, rows = BALL_TILES) {
  const out = [];
  const tw = Math.floor(w / cols), th = Math.floor(h / rows);
  if (!(tw > 0 && th > 0)) return out;
  for (let ry = 0; ry < rows; ry++) {
    for (let rx = 0; rx < cols; rx++) {
      const x = rx * tw, y = ry * th;
      out.push({
        x, y,
        w: rx === cols - 1 ? w - x : tw,
        h: ry === rows - 1 ? h - y : th,
      });
    }
  }
  return out;
}

// tileResults: [{ rect, boxes: [{ cls, score, x, y, w, h }] }] in tile pixels.
// Returns the single best ball box in frame pixels, or null.
export function mergeBallBoxes(tileResults, ballCls = 32) {
  let best = null;
  for (const t of tileResults || []) {
    const rect = t?.rect || { x: 0, y: 0 };
    for (const b of t?.boxes || []) {
      if (b.cls !== ballCls) continue;
      const s = Number(b.score) || 0;
      if (!best || s > best.score) {
        best = {
          score: s,
          x: b.x + rect.x,
          y: b.y + rect.y,
          w: b.w,
          h: b.h,
          cx: b.x + rect.x + b.w / 2,
          cy: b.y + rect.y + b.h / 2,
        };
      }
    }
  }
  return best;
}

// Three states the analyst sees. "lost" is a frame with no usable read, and it
// never gets a guessed position.
export function classifyBall(score, { conf = BALL_CONF, low = BALL_LOW } = {}) {
  const s = Number(score) || 0;
  if (s >= conf) return 'confident';
  if (s >= low) return 'unsure';
  return 'lost';
}

// One entry per frame, in order. Lost frames keep their slot with a null
// position so the path can never jump across a gap.
export function ballPath(frames) {
  return (frames || []).map(f => {
    const st = f.state || classifyBall(f.score);
    return {
      t: f.t,
      state: st,
      score: Number(f.score) || 0,
      x: st === 'lost' ? null : (f.box?.cx ?? null),
      y: st === 'lost' ? null : (f.box?.cy ?? null),
      box: st === 'lost' ? null : (f.box || null),
    };
  });
}

export function ballSummary(frames) {
  const path = ballPath(frames);
  let confident = 0, unsure = 0, lost = 0, run = 0, longest = 0;
  for (const p of path) {
    if (p.state === 'confident') { confident++; run++; if (run > longest) longest = run; }
    else { run = 0; if (p.state === 'unsure') unsure++; else lost++; }
  }
  const n = path.length;
  return {
    frames: n,
    confident,
    unsure,
    lost,
    longestRun: longest,
    confidentPct: n ? Math.round((confident / n) * 100) : 0,
  };
}

// The one line the screen shows. It names the frames that were not read
// instead of quietly dropping them.
export function ballSummaryText(sum) {
  if (!sum || !sum.frames) return 'لسه مفيش كشف كرة.';
  return `إطارات ${sum.frames} · الكرة مقروءة ${sum.confident} · غير مؤكد ${sum.unsure} · مفقودة ${sum.lost}`
    + ` · أطول سلسلة متصلة ${sum.longestRun}`;
}
