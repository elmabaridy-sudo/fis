// Label placement on the pitch.
//
// A fixed offset around a disc is not placement: it just moves the collision
// somewhere else. This module measures every plate, tries the four directions
// around its disc, keeps the one with the most free room, clamps the plate
// inside the pitch rectangle, and then slides it on the vertical axis until it
// touches neither another disc nor another plate. Everything here is pure
// geometry so it can be tested without a canvas.

const EPS = 0.01;

function overlapRect(a, b) {
  return !(a.x + a.w <= b.x + EPS || b.x + b.w <= a.x + EPS ||
           a.y + a.h <= b.y + EPS || b.y + b.h <= a.y + EPS);
}

function rectCircle(r, c) {
  const nx = Math.max(r.x, Math.min(c.x, r.x + r.w));
  const ny = Math.max(r.y, Math.min(c.y, r.y + r.h));
  const dx = c.x - nx, dy = c.y - ny;
  return dx * dx + dy * dy < (c.r - EPS) * (c.r - EPS);
}

function clampRect(r, b) {
  const w = Math.min(r.w, b.x1 - b.x0);
  const h = Math.min(r.h, b.y1 - b.y0);
  return {
    ...r,
    w, h,
    x: Math.min(Math.max(r.x, b.x0), b.x1 - w),
    y: Math.min(Math.max(r.y, b.y0), b.y1 - h),
  };
}

function free(box, discs, plates, ownId) {
  for (const p of plates) if (overlapRect(box, p)) return false;
  for (const d of discs) if (rectCircle(box, d)) return false;
  return true;
}

/**
 * Place a plate for every disc.
 * @param {Array} items [{id, x, y, r, w, h}] disc centre, disc radius, plate size
 * @param {Object} bounds {x0, y0, x1, y1} the pitch rectangle in canvas pixels
 * @param {Object} opts {pad, step, maxSteps}
 * @returns {Array} [{id, x, y, w, h, dir}] plate top-left corners, in canvas px
 */
export function layoutLabels(items, bounds, opts = {}) {
  const pad = opts.pad ?? 4;
  const step = opts.step ?? 2;
  const maxSteps = opts.maxSteps ?? 200;
  const discs = items.map(it => ({ id: it.id, x: it.x, y: it.y, r: it.r }));
  const plates = [];
  const out = [];

  // Bigger plates and discs nearer the pitch edge are the hardest to place, so
  // they get the room first and the small ones fill in around them.
  const order = [...items].sort((a, b) => (b.w * b.h) - (a.w * a.h));

  for (const it of order) {
    const dirs = [
      { dir: 'up', x: it.x - it.w / 2, y: it.y - it.r - pad - it.h },
      { dir: 'right', x: it.x + it.r + pad, y: it.y - it.h / 2 },
      { dir: 'down', x: it.x - it.w / 2, y: it.y + it.r + pad },
      { dir: 'left', x: it.x - it.r - pad - it.w, y: it.y - it.h / 2 },
    ];
    let best = null;
    for (const d of dirs) {
      const box = clampRect({ x: d.x, y: d.y, w: it.w, h: it.h }, bounds);
      if (free(box, discs, plates)) { best = { ...box, dir: d.dir }; break; }
    }
    if (!best) {
      // Nothing is clean: start from the least-bad direction, then slide.
      let score = -Infinity;
      for (const d of dirs) {
        const box = clampRect({ x: d.x, y: d.y, w: it.w, h: it.h }, bounds);
        let s = 0;
        for (const p of plates) if (overlapRect(box, p)) s -= 2;
        for (const dc of discs) if (rectCircle(box, dc)) s -= 1;
        const inside = box.x > bounds.x0 + EPS && box.x + box.w < bounds.x1 - EPS &&
                       box.y > bounds.y0 + EPS && box.y + box.h < bounds.y1 - EPS;
        if (inside) s += 0.5;
        if (s > score) { score = s; best = { ...box, dir: d.dir }; }
      }
      const start = { ...best };
      let done = false;
      for (let k = 1; k <= maxSteps && !done; k++) {
        for (const dy of [k * step, -k * step]) {
          const box = clampRect({ x: start.x, y: start.y + dy, w: it.w, h: it.h }, bounds);
          if (free(box, discs, plates)) { best = { ...box, dir: start.dir }; done = true; break; }
        }
      }
      if (!done) {
        for (let k = 1; k <= maxSteps && !done; k++) {
          for (const dx of [k * step, -k * step]) {
            const box = clampRect({ x: start.x + dx, y: start.y, w: it.w, h: it.h }, bounds);
            if (free(box, discs, plates)) { best = { ...box, dir: start.dir }; done = true; break; }
          }
        }
      }
    }
    plates.push({ x: best.x, y: best.y, w: best.w, h: best.h });
    out.push({ id: it.id, x: best.x, y: best.y, w: best.w, h: best.h, dir: best.dir });
  }
  // Return in the caller's order so drawing order stays predictable.
  return items.map(it => out.find(o => o.id === it.id));
}

/**
 * Count how many placed plates still touch a disc or another plate. Zero is
 * the only acceptable result; the pitch view shows the number when it is not.
 */
export function labelCollisions(items, placed) {
  let n = 0;
  for (let i = 0; i < placed.length; i++) {
    const p = placed[i];
    for (const d of items) if (rectCircle(p, d)) n++;
    for (let j = i + 1; j < placed.length; j++) if (overlapRect(p, placed[j])) n++;
  }
  return n;
}

export { overlapRect, rectCircle, clampRect };

// Arabic-Indic digits for on-pitch labels. Latin digits next to a bracket inside
// RTL text get reordered by bidi ("خط 1 (5)" reads as "(15)"), so the pitch
// labels use digits that cannot reorder.
const AR_DIGITS = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];

export function arDigits(n) {
  return String(n).replace(/[0-9]/g, d => AR_DIGITS[Number(d)]);
}

/**
 * One marker per tracked player for the average-positions pitch. Built only
 * from the track passed in, so switching from a 22-player track to an
 * 11-player one cannot leave the opponent's markers behind.
 * @param {Array} players [{id, team, label}]
 * @param {Array} frames  track frames [{pos:{id:[x,y,conf]}}]
 * @param {Object} avgPositions {id: {x,y}} averages already computed
 * @param {Object} map {X, Y} pitch -> canvas
 */
export function markersFor(players, frames, avgPositions, map) {
  const avgOf = (id) => {
    const a = avgPositions?.[id];
    if (a && Number.isFinite(a.x)) return a;
    let sx = 0, sy = 0, n = 0;
    for (const f of frames ?? []) {
      const p = f.pos?.[id];
      if (p && p[2] >= 0.3 && Number.isFinite(p[0])) { sx += p[0]; sy += p[1]; n++; }
    }
    return n ? { x: sx / n, y: sy / n } : null;
  };
  const out = [];
  for (const [team, color] of [['A', 'rgba(57,217,138,.9)'], ['B', 'rgba(90,169,255,.9)']]) {
    const ids = (players ?? []).filter(p => p.team === team).map(p => p.id);
    ids.forEach((id, i) => {
      const a = avgOf(id);
      if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) return;
      out.push({
        id, team, color, num: arDigits(i + 1),
        x: map.X(a.x), y: map.Y(a.y), r: 12,
        label: players.find(p => p.id === id)?.label ?? id,
      });
    });
  }
  return out;
}
