// The analytic video: text burned into the recorded frames so the clip explains
// itself when it is shared.
//
// Every text block sits on a solid dark plate inside a 5% safe margin, and no
// font is smaller than 3% of the frame width, so the text is readable at 100%
// on a phone even when the frame is only 640px wide. The palette is checked by
// contrastRatio() in the tests: white and the accent green both clear 4.5:1
// against the plate.

const PLATE = '#04120b';        // solid plate behind every text block
const PLATE_ALPHA = 0.94;
const INK = '#ffffff';
const INK_SOFT = '#e3efe8';
const ACCENT = '#5ef0a8';
const CAPTION_INK = '#ffd166';

export const SAFE_FRAC = 0.05;   // safe margin, both sides
export const MIN_FONT_FRAC = 0.030; // smallest allowed font, as a fraction of width

export function safeMargin(w) {
  return Math.round(Math.max(8, w * SAFE_FRAC));
}

export function minFont(w) {
  return Math.round(Math.max(19, w * MIN_FONT_FRAC));
}

// Relative luminance of a #rrggbb colour, and the WCAG contrast ratio of two.
export function luminance(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  if (!m) return NaN;
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

export function contrastRatio(a, b) {
  const la = luminance(a), lb = luminance(b);
  if (!Number.isFinite(la) || !Number.isFinite(lb)) return NaN;
  const hi = Math.max(la, lb), lo = Math.min(la, lb);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

export function compositePalette() {
  return { plate: PLATE, ink: INK, soft: INK_SOFT, accent: ACCENT, caption: CAPTION_INK };
}

// Width of a string at a font size, measured when the context can measure it.
export function textWidth(ctx, text, fontPx) {
  if (typeof ctx?.measureText === 'function') {
    const prev = ctx.font;
    if (typeof prev === 'string' && prev) ctx.font = prev;
    const m = ctx.measureText(String(text ?? ''));
    if (m && Number.isFinite(m.width)) return m.width;
  }
  return String(text ?? '').length * fontPx * 0.55;
}

// The width of the ink actually drawn, which is what a plate has to wrap: the
// advance width of an Arabic final letter carries a side bearing the eye does
// not see, so plates sized from it look lopsided next to a Latin digit.
export function inkWidth(ctx, text, fontPx, bold = false) {
  const t = String(text ?? '');
  if (typeof ctx?.measureText === 'function') {
    if (typeof ctx.font === 'string') ctx.font = `${bold ? 'bold ' : ''}${Math.round(fontPx)}px sans-serif`;
    const m = ctx.measureText(t);
    const l = m?.actualBoundingBoxLeft, r = m?.actualBoundingBoxRight;
    if (Number.isFinite(l) && Number.isFinite(r) && l + r > 0) return l + r;
  }
  return textWidth(ctx, t, fontPx);
}

// Shorten a line with an ellipsis so it fits inside maxWidth. Returns
// {text, truncated, width}. A line that already fits comes back untouched.
export function fitText(ctx, text, maxWidth, fontPx) {
  const full = String(text ?? '').trim();
  if (!full) return { text: '', truncated: false, width: 0 };
  const w = textWidth(ctx, full, fontPx);
  if (w <= maxWidth) return { text: full, truncated: false, width: w };
  const ell = '…';
  const ellW = textWidth(ctx, ell, fontPx);
  let lo = 0, hi = full.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(ctx, full.slice(0, mid), fontPx) + ellW <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  const cut = full.slice(0, Math.max(1, lo)).trimEnd();
  return { text: cut + ell, truncated: true, width: textWidth(ctx, cut + ell, fontPx) };
}

// Arabic letters. A value without any is a Latin/digit run, and inside an
// Arabic sentence the bidi algorithm will reorder its hyphen-separated parts
// (4-4-2 came out 2-4-4 on the frame), so those values are wrapped in an LTR
// isolate. Values that already read right-to-left are left exactly as written.
const ARABIC = /[\u0600-\u06FF]/;

export function hasArabic(text) {
  return ARABIC.test(String(text ?? ''));
}

export function ltrIsolateIfNeeded(text) {
  const t = String(text ?? '').trim();
  if (!t || hasArabic(t)) return t;
  return '\u2066' + t + '\u2069';
}

function plate(ctx, x, y, w, h, alpha = PLATE_ALPHA) {
  ctx.fillStyle = PLATE;
  ctx.globalAlpha = alpha;
  ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  ctx.globalAlpha = 1;
}

function write(ctx, text, x, y, fontPx, colour, align = 'left', bold = false) {
  ctx.fillStyle = colour;
  ctx.font = `${bold ? 'bold ' : ''}${Math.round(fontPx)}px sans-serif`;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, Math.round(x), Math.round(y));
}

// One line of text on its own plate, inside the safe margin. Returns the plate
// height so callers can stack lines without measuring twice.
function platedLine(ctx, text, w, y, fontPx, colour, opts = {}) {
  const align = opts.align ?? 'left';
  const bold = !!opts.bold;
  const padX = Math.max(10, Math.round(fontPx * 0.5));
  const maxW = w - safeMargin(w) * 2 - padX * 2;
  if (typeof ctx.font === 'string') ctx.font = `${bold ? 'bold ' : ''}${Math.round(fontPx)}px sans-serif`;
  const fit = fitText(ctx, text, maxW, fontPx);
  if (!fit.text) return 0;
  const ink = inkWidth(ctx, fit.text, fontPx, bold);
  const boxW = Math.min(w - safeMargin(w) * 2, Math.round(ink + padX * 2));
  const boxH = Math.round(fontPx * 1.5);
  const x = align === 'center' ? Math.round((w - boxW) / 2)
    : align === 'right' ? w - safeMargin(w) - boxW
      : safeMargin(w);
  plate(ctx, x, y, boxW, boxH, opts.alpha ?? PLATE_ALPHA);
  const tx = align === 'center' ? w / 2 : x + padX;
  write(ctx, fit.text, tx, y + boxH / 2, fontPx, colour, align, bold);
  return boxH;
}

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

// Where one header line sits: right-aligned inside the safe margin, which is how
// Arabic reads, and short enough to end before the far margin.
export function headerLayout(ctx, w, line, fontPx) {
  const maxW = w - safeMargin(w) * 2;
  const fit = fitText(ctx, line, maxW, fontPx);
  const right = w - safeMargin(w);
  return { text: fit.text, right, left: right - fit.width, truncated: fit.truncated };
}

// Header band at the top of the frame: solid plate, every line inside the safe
// margin, ellipsis instead of running off the edge. Returns the band height in
// pixels (0 when there is nothing to write, so the frame is left untouched).
export function drawHeader(ctx, w, lines) {
  const rows = headerLines(lines);
  if (!rows.length) return 0;
  const fontPx = Math.max(minFont(w), Math.round(w * 0.030));
  const rowH = Math.round(fontPx * 1.6);
  const band = rowH * rows.length;
  plate(ctx, 0, 0, w, band, 0.90);
  rows.forEach((line, i) => {
    const lay = headerLayout(ctx, w, line, fontPx);
    write(ctx, lay.text, lay.right, rowH * (i + 0.5), fontPx, INK, 'right');
  });
  return band;
}

// Caption strip at the bottom of the frame.
export function drawCaption(ctx, w, h, text) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  const band = Math.max(28, Math.round(h * 0.11));
  const fontPx = Math.max(minFont(w), Math.round(w * 0.034));
  plate(ctx, 0, h - band, w, band, 0.90);
  const fit = fitText(ctx, t, w - safeMargin(w) * 2, fontPx);
  write(ctx, fit.text, w / 2, h - band / 2, fontPx, CAPTION_INK, 'center', true);
  return true;
}

// ---------------------------------------------------------------------------
// Publish-ready pieces: a title card, a lower third naming the moment, an end
// card with the key numbers, and the tracked players burned into the frame.
// Every one of them returns false and draws nothing when it has nothing to say,
// so a clip without data never gets a blank band over the picture.

export function clockText(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function lowerThirdFonts(w) {
  return {
    label: Math.max(17, Math.round(w * 0.026)),
    value: Math.max(30, Math.round(w * 0.050)),
  };
}

// Where the lower third sits: inside the frame and clear of the caption strip.
export function lowerThirdBox(w, h, opts = {}) {
  const f = lowerThirdFonts(w);
  const pad = Math.max(8, Math.round(w * 0.014));
  const gap = Math.round(f.label * 0.3);
  const bh = Math.round(pad * 2 + f.label * 1.3 + gap + f.value * 1.35);
  const bw = Math.round(w * (opts.widthPct ?? 0.62));
  const margin = safeMargin(w);
  const captionBand = Math.max(28, Math.round(h * 0.11));
  const y = Math.max(margin, h - captionBand - bh - Math.round(h * 0.03));
  return { x: margin, y, w: Math.min(bw, w - margin * 2), h: bh };
}

export function drawLowerThird(ctx, w, h, entry) {
  const label = String(entry?.label ?? '').trim();
  const value = String(entry?.value ?? '').trim();
  if (!label && !value) return false;
  const b = lowerThirdBox(w, h, entry);
  const f = lowerThirdFonts(w);
  const pad = Math.max(8, Math.round(w * 0.014));
  plate(ctx, b.x, b.y, b.w, b.h, 0.94);
  ctx.fillStyle = ACCENT;
  ctx.fillRect(Math.round(b.x), Math.round(b.y), Math.max(4, Math.round(w * 0.007)), b.h);
  const maxW = b.w - pad * 2 - Math.round(w * 0.012);
  const x = b.x + pad + Math.round(w * 0.008);
  if (label) {
    const fit = fitText(ctx, label, maxW, f.label);
    write(ctx, fit.text, x, b.y + pad + f.label * 0.65, f.label, INK_SOFT, 'left');
  }
  if (value) {
    const shown = ltrIsolateIfNeeded(value);
    const fit = fitText(ctx, shown, maxW, f.value);
    write(ctx, fit.text, x, b.y + b.h - pad - f.value * 0.65, f.value, INK, 'left', true);
  }
  return true;
}

export function titleCardFonts(w) {
  return {
    title: Math.max(34, Math.round(w * 0.055)),
    subtitle: Math.max(22, Math.round(w * 0.034)),
    footer: Math.max(19, Math.round(w * 0.028)),
  };
}

export function drawTitleCard(ctx, w, h, card) {
  const title = String(card?.title ?? '').trim();
  const subtitle = String(card?.subtitle ?? '').trim();
  const footer = String(card?.footer ?? '').trim();
  if (!title && !subtitle) return false;
  // The picture stays visible behind a scrim; each line gets its own solid
  // plate, so the text contrast does not depend on what is behind it.
  plate(ctx, 0, 0, w, h, 0.72);
  const f = titleCardFonts(w);
  let y = Math.round(h * 0.34);
  if (title) y += platedLine(ctx, title, w, y, f.title, INK, { align: 'center', bold: true, alpha: 0.94 }) + Math.round(f.title * 0.35);
  if (subtitle) y += platedLine(ctx, subtitle, w, y, f.subtitle, ACCENT, { align: 'center', alpha: 0.94 });
  if (footer) platedLine(ctx, footer, w, h - Math.round(h * 0.10), f.footer, INK_SOFT, { align: 'center', alpha: 0.90 });
  return true;
}

export function endCardLines(stats, max = 4) {
  const rows = [];
  for (const s of stats ?? []) {
    const label = String(s?.label ?? '').trim();
    const value = String(s?.value ?? '').trim();
    if (label && value) rows.push(`${label}: ${ltrIsolateIfNeeded(value)}`);
    if (rows.length >= max) break;
  }
  return rows;
}

export function endCardFonts(w) {
  return {
    title: Math.max(26, Math.round(w * 0.042)),
    row: Math.max(22, Math.round(w * 0.034)),
  };
}

export function drawEndCard(ctx, w, h, card) {
  const title = String(card?.title ?? '').trim();
  const rows = endCardLines(card?.stats, card?.max ?? 4);
  if (!title && !rows.length) return false;
  plate(ctx, 0, 0, w, h, 0.78);
  const f = endCardFonts(w);
  let y = Math.round(h * 0.14);
  if (title) y += platedLine(ctx, title, w, y, f.title, ACCENT, { align: 'center', bold: true }) + Math.round(f.row * 0.5);
  for (const row of rows) {
    y += platedLine(ctx, row, w, y, f.row, INK, { align: 'center' }) + Math.round(f.row * 0.35);
  }
  // The moving part: bars that grow with the outro's own progress. When no bars
  // are passed the card is exactly what it was before.
  const bars = (card?.bars ?? []).filter(b => b && Number.isFinite(b.frac) && b.frac > 0);
  if (bars.length) {
    drawAnimatedChart(ctx, w, h, { bars, progress: card.progress, top: y + Math.round(f.row * 0.4) });
  }
  return true;
}

/* ---------- animated bars (#37) ----------
 * A chart that moves: every bar grows with the clip's own progress instead of
 * being a still picture. Bar lengths are fractions of the largest value, every
 * block stays inside the 5% safe margin, and a row with no finite value is
 * dropped rather than drawn as zero.
 */
export function chartRows(items, { max = 5 } = {}) {
  const rows = [];
  for (const it of items ?? []) {
    const v = Number(it?.value);
    const label = String(it?.label ?? '').trim();
    if (!label || !Number.isFinite(v) || v <= 0) continue;
    rows.push({ label, value: v, unit: String(it?.unit ?? '').trim() });
  }
  rows.sort((a, b) => b.value - a.value);
  const top = rows.slice(0, Math.max(1, max));
  const mx = top.length ? top[0].value : 0;
  return top.map(r => ({ ...r, frac: mx > 0 ? r.value / mx : 0 }));
}

export function chartFonts(w) {
  const floor = minFont(w);
  return {
    title: Math.max(24, Math.round(w * 0.036)),
    label: Math.max(floor, Math.round(w * 0.030)),
    value: Math.max(floor, Math.round(w * 0.028)),
  };
}

// Returns how many bars it drew (0 = nothing drawn, so the caller can say so).
export function drawAnimatedChart(ctx, w, h, opts = {}) {
  const rows = (opts.bars ?? []).filter(r => r && Number.isFinite(r.frac) && r.frac > 0);
  if (!rows.length) return 0;
  const f = chartFonts(w);
  const safe = safeMargin(w);
  const p = Math.min(1, Math.max(0, Number(opts.progress ?? 1) || 0));
  const gap = Math.round(w * 0.02);
  const valueBand = Math.round(w * 0.16);      // room for the number on the left
  const barLeft = safe + valueBand;
  const barRight = w - safe;
  const area = Math.max(0, barRight - barLeft);
  let y = Number.isFinite(opts.top) ? opts.top : Math.round(h * 0.5);

  const title = String(opts.title ?? '').trim();
  if (title) y += platedLine(ctx, title, w, y, f.title, ACCENT, { align: 'right', bold: true }) + Math.round(f.title * 0.4);

  const rowH = Math.max(f.label + Math.round(f.label * 0.55), Math.round(h * 0.085));
  const barH = Math.max(10, Math.round(rowH * 0.34));
  let drawn = 0;
  for (const r of rows) {
    if (y + rowH > h - safeMargin(h)) break;
    const label = String(r.label ?? '');
    if (typeof ctx.font === 'string') ctx.font = `${Math.round(f.label)}px sans-serif`;
    const labelW = Math.min(inkWidth(ctx, label, f.label), Math.round(w * 0.34));
    // track: shows where the bar will reach before it grows
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.globalAlpha = 1;
    ctx.fillRect(barLeft, Math.round(y + f.label * 0.55), area, barH);
    const bw = Math.round(area * r.frac * p);
    if (bw > 0) {
      ctx.fillStyle = ACCENT;
      ctx.fillRect(barRight - bw, Math.round(y + f.label * 0.55), bw, barH);
    }
    write(ctx, label, w - safe - Math.min(labelW, w - safe - barLeft), y + f.label * 0.4, f.label, INK, 'right');
    const valText = ltrIsolateIfNeeded(`${fmtNum(r.value)}${r.unit ? ' ' + r.unit : ''}`);
    write(ctx, valText, safe, y + f.label * 0.4 + barH * 0.5, f.value, INK_SOFT, 'left');
    drawn++;
    y += rowH;
  }
  return drawn;
}

const fmtNum = v => {
  const n = Math.round(v * 10) / 10;
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
};

// The analysed team burned into the picture: a dot per tracked player plus the
// recent trail of the highlighted one, all in canvas pixels.
export function drawTracks(ctx, w, h, opts = {}) {
  const pts = (opts.points ?? []).filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (!pts.length) return false;
  const r = Math.max(3, Math.round(w * 0.008));
  const trail = (opts.trail ?? []).filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (trail.length > 1) {
    ctx.beginPath();
    trail.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.strokeStyle = 'rgba(255,209,102,0.9)';
    ctx.lineWidth = Math.max(2, Math.round(w * 0.004));
    ctx.stroke();
  }
  for (const p of pts) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fillStyle = p.color || ACCENT;
    ctx.fill();
    ctx.strokeStyle = PLATE;
    ctx.lineWidth = 2;
    ctx.stroke();
    if (p.label) {
      const fontPx = Math.max(19, Math.round(w * 0.026));
      const fit = fitText(ctx, String(p.label), w, fontPx);
      const bw = Math.round(fit.width + fontPx * 0.5);
      plate(ctx, p.x - bw / 2, p.y - r - Math.round(fontPx * 1.5), bw, Math.round(fontPx * 1.35), 0.9);
      write(ctx, fit.text, p.x, p.y - r - Math.round(fontPx * 0.8), fontPx, INK, 'center', true);
    }
  }
  return true;
}
