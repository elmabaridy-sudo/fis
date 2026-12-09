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

// ---------------------------------------------------------------------------
// Publish-ready pieces: a title card, a metric lower third, an end card with the
// key numbers, and the tracked players burned into the frame. Every one of them
// returns false and draws nothing when it has nothing to say, so a clip without
// data never gets a blank band over the picture.

export function clockText(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

// Where the lower third sits: inside the frame and clear of the caption strip.
export function lowerThirdBox(w, h, opts = {}) {
  const bw = Math.round(w * (opts.widthPct ?? 0.46));
  const bh = Math.round(Math.max(34, h * 0.12));
  const margin = Math.round(w * 0.03);
  const captionBand = Math.max(28, Math.round(h * 0.11));
  return { x: margin, y: h - captionBand - bh - Math.round(h * 0.04), w: bw, h: bh };
}

export function drawLowerThird(ctx, w, h, entry) {
  const label = String(entry?.label ?? '').trim();
  const value = String(entry?.value ?? '').trim();
  if (!label && !value) return false;
  const b = lowerThirdBox(w, h, entry);
  ctx.fillStyle = 'rgba(4,18,11,0.82)';
  ctx.fillRect(b.x, b.y, b.w, b.h);
  ctx.fillStyle = '#39d98a';
  ctx.fillRect(b.x, b.y, Math.max(4, Math.round(w * 0.006)), b.h);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#cfe3ff';
  ctx.font = `${Math.round(Math.max(11, w * 0.015))}px sans-serif`;
  ctx.fillText(label, b.x + Math.round(w * 0.018), b.y + b.h * 0.32);
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${Math.round(Math.max(14, w * 0.024))}px sans-serif`;
  ctx.fillText(value, b.x + Math.round(w * 0.018), b.y + b.h * 0.7);
  return true;
}

export function drawTitleCard(ctx, w, h, card) {
  const title = String(card?.title ?? '').trim();
  const subtitle = String(card?.subtitle ?? '').trim();
  const footer = String(card?.footer ?? '').trim();
  if (!title && !subtitle) return false;
  ctx.fillStyle = 'rgba(3,10,7,0.88)';
  ctx.fillRect(0, 0, w, h);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (title) {
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold ${Math.round(Math.max(18, w * 0.036))}px sans-serif`;
    ctx.fillText(title, w / 2, h * 0.42);
  }
  if (subtitle) {
    ctx.fillStyle = '#39d98a';
    ctx.font = `${Math.round(Math.max(13, w * 0.021))}px sans-serif`;
    ctx.fillText(subtitle, w / 2, h * 0.42 + Math.round(h * 0.1));
  }
  if (footer) {
    ctx.fillStyle = '#8fa3bf';
    ctx.font = `${Math.round(Math.max(11, w * 0.015))}px sans-serif`;
    ctx.fillText(footer, w / 2, h * 0.86);
  }
  return true;
}

export function endCardLines(stats, max = 4) {
  const rows = [];
  for (const s of stats ?? []) {
    const label = String(s?.label ?? '').trim();
    const value = String(s?.value ?? '').trim();
    if (label && value) rows.push(`${label}: ${value}`);
    if (rows.length >= max) break;
  }
  return rows;
}

export function drawEndCard(ctx, w, h, card) {
  const title = String(card?.title ?? '').trim();
  const rows = endCardLines(card?.stats, card?.max ?? 4);
  if (!title && !rows.length) return false;
  ctx.fillStyle = 'rgba(3,10,7,0.9)';
  ctx.fillRect(0, 0, w, h);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (title) {
    ctx.fillStyle = '#39d98a';
    ctx.font = `bold ${Math.round(Math.max(15, w * 0.026))}px sans-serif`;
    ctx.fillText(title, w / 2, h * 0.24);
  }
  const fs = Math.round(Math.max(12, w * 0.02));
  ctx.font = `${fs}px sans-serif`;
  const step = Math.round(h * 0.12);
  const top = h * 0.24 + step;
  rows.forEach((row, i) => {
    ctx.fillStyle = i % 2 ? '#cfe3ff' : '#ffffff';
    ctx.fillText(row, w / 2, top + i * step);
  });
  return true;
}

// The analysed team burned into the picture: a dot per tracked player plus the
// recent trail of the highlighted one, all in canvas pixels.
export function drawTracks(ctx, w, h, opts = {}) {
  const pts = (opts.points ?? []).filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (!pts.length) return false;
  const r = Math.max(3, Math.round(w * 0.006));
  const trail = (opts.trail ?? []).filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (trail.length > 1) {
    ctx.beginPath();
    trail.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.strokeStyle = 'rgba(255,209,102,0.85)';
    ctx.lineWidth = Math.max(2, Math.round(w * 0.003));
    ctx.stroke();
  }
  for (const p of pts) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = p.color || '#39d98a';
    ctx.fill();
    ctx.strokeStyle = 'rgba(4,18,11,0.9)';
    ctx.lineWidth = 2;
    ctx.stroke();
    if (p.label) {
      ctx.fillStyle = '#ffffff';
      ctx.font = `bold ${Math.round(Math.max(10, w * 0.014))}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(String(p.label), p.x, p.y - r - 2);
    }
  }
  return true;
}
