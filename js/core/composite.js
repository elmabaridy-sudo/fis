// The analytic video: a header band with the facts and one caption per event,
// burned into the recorded frames so the clip explains itself when it is shared.

export function captionAt(captions, t) {
  let hit = null;
  for (const c of captions ?? []) {
    if (!Number.isFinite(c?.t0) || !Number.isFinite(c?.t1)) continue;
    if (t >= c.t0 && t < c.t1) hit = c;
  }
  return hit;
}

export function headerLines(lines, max = 2) {
  return (lines ?? []).map(s => String(s ?? '').trim()).filter(Boolean).slice(0, max);
}

// Header band at the top of the frame. Returns the band height in pixels (0 when
// there is nothing to write, so the frame is left untouched).
export function drawHeader(ctx, w, lines) {
  const rows = headerLines(lines);
  if (!rows.length) return 0;
  const rowH = Math.max(26, Math.round(w * 0.038));
  const band = rowH * rows.length;
  ctx.fillStyle = 'rgba(4,18,11,0.78)';
  ctx.fillRect(0, 0, w, band);
  ctx.fillStyle = '#e8f5ee';
  ctx.font = `${Math.round(Math.max(11, w * 0.016))}px sans-serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  rows.forEach((line, i) => {
    ctx.fillText(line, Math.round(w * 0.012), Math.round(rowH * (i + 0.5)));
  });
  return band;
}

// Caption strip at the bottom of the frame.
export function drawCaption(ctx, w, h, text) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  const band = Math.max(28, Math.round(h * 0.11));
  ctx.fillStyle = 'rgba(4,18,11,0.8)';
  ctx.fillRect(0, h - band, w, band);
  ctx.fillStyle = '#ffd166';
  ctx.font = `${Math.round(Math.max(12, w * 0.019))}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(t, Math.round(w / 2), h - Math.round(band / 2));
  return true;
}
