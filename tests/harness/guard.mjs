// Guards for the frame-measurement harness.
//
// Why this file exists: an earlier version of the harness reported "the ball
// was found in 0 of 65 frames" on the same clip the app finds it in 50 of 65.
// The cause was that the frame image never finished loading, and the harness
// happily measured a blank canvas. A zero is only an answer if the frames were
// really read, so every run now passes these guards first and throws instead of
// reporting a number it cannot stand behind.

// Throws unless the image actually decoded. Takes anything with
// naturalWidth/naturalHeight (Image, ImageBitmap-like) and a label for the error.
export function assertDecodedFrame(im, label = 'frame') {
  // Accepts a live image (naturalWidth) or a measurement record ({ w, h }).
  const w = im?.naturalWidth ?? im?.w ?? 0;
  const h = im?.naturalHeight ?? im?.h ?? 0;
  if (!(w > 0 && h > 0)) {
    throw new Error(`guard: ${label} did not decode (${w}x${h}) — refusing to measure a blank frame`);
  }
  return { w, h };
}

// Throws unless exactly `expected` frames were measured and every one of them
// carries real pixel dimensions.
export function assertFrameCount(records, expected = 65) {
  const rows = records || [];
  if (rows.length !== expected) {
    throw new Error(`guard: read ${rows.length} frames, expected ${expected}`);
  }
  for (const r of rows) {
    if (!(r?.w > 0 && r?.h > 0)) {
      throw new Error(`guard: frame ${r?.i ?? '?'} carries no pixels (${r?.w}x${r?.h})`);
    }
  }
  return rows.length;
}

// Counts at the thresholds the app and this report use. `run` is the longest
// consecutive stretch of frames at or above `runAt`, which is what makes a
// track possible at all.
export function summarise(records, { thresholds = [0.02, 0.12, 0.25, 0.5], runAt = 0.12 } = {}) {
  const rows = records || [];
  const scores = rows.map(r => Number(r.best) || 0);
  const n = scores.length;
  const counts = {};
  for (const t of thresholds) counts[String(t)] = scores.filter(s => s >= t).length;
  let run = 0, longest = 0;
  for (const s of scores) { run = s >= runAt ? run + 1 : 0; if (run > longest) longest = run; }
  return {
    frames: n,
    counts,
    mean: n ? Math.round((scores.reduce((a, b) => a + b, 0) / n) * 1000) / 1000 : 0,
    max: n ? Math.max(...scores) : 0,
    longestRun: longest,
  };
}
