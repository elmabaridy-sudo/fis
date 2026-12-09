// Shared UI helpers: DOM, toasts, modals, canvas drawing, formatting.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v != null) node.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

export function toast(msg, kind = 'info', ms = 3200) {
  const host = document.getElementById('toasts');
  const t = el('div', { class: `toast toast-${kind}` }, msg);
  host.append(t);
  setTimeout(() => { t.style.opacity = '0'; setTimeout(() => t.remove(), 400); }, ms);
}

// Runs a modal action and closes the dialog only after it settles. Handlers read form
// fields after awaits, so closing first (the old behaviour) broke every async action.
export async function runModalAction(onClick, close, btn) {
  if (btn) btn.disabled = true;
  let r;
  try { r = await onClick?.(); } catch (err) { console.error(err); r = false; }
  if (btn) btn.disabled = false;
  if (r !== false) close();
  return r;
}

export function modal({ title, body, actions = [], wide = false }) {
  const back = el('div', { class: 'modal-back' });
  const box = el('div', { class: 'modal' + (wide ? ' wide' : '') });
  box.append(el('div', { class: 'modal-head' }, el('h3', {}, title), el('button', { class: 'icon-btn', onclick: () => back.remove() }, '✕')));
  const content = el('div', { class: 'modal-body' });
  if (typeof body === 'string') content.innerHTML = body; else content.append(body);
  box.append(content);
  if (actions.length) {
    const foot = el('div', { class: 'modal-foot' });
    for (const a of actions) foot.append(el('button', { class: 'btn ' + (a.kind ?? 'ghost'), onclick: (ev) => runModalAction(a.onClick, () => back.remove(), ev.currentTarget) }, a.label));
    box.append(foot);
  }
  back.append(box);
  back.addEventListener('click', e => { if (e.target === back) back.remove(); });
  document.body.append(back);
  return { close: () => back.remove(), box, content };
}

// What to call a match on screen: the two team names when both exist,
// otherwise the match's own name, otherwise a neutral label. A screen must
// never print "undefined" where a match title goes.
export function matchTitle(m, fallback = 'مباراة') {
  if (!m) return 'لا مباراة محددة';
  const h = (m.home ?? '').trim(), a = (m.away ?? '').trim();
  if (h && a) return `${h} × ${a}`;
  const n = (m.name ?? '').trim();
  return n || fallback;
}

export const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? '—' : (Math.round(v * 10 ** d) / 10 ** d).toLocaleString('en-US'));
export const km = m => (m == null ? '—' : fmt(m / 1000, 2));
export const timeFmt = t => {
  if (t == null || Number.isNaN(t)) return '—';
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};
export const dateFmt = d => (d ? new Date(d).toLocaleDateString('ar-EG', { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
export const bytes = b => (b == null ? '—' : b > 1e9 ? fmt(b / 1e9, 2) + ' GB' : b > 1e6 ? fmt(b / 1e6, 1) + ' MB' : fmt(b / 1e3, 0) + ' KB');

export function confBadge(pct) {
  const kind = pct <= 10 ? 'ok' : pct <= 22 ? 'warn' : 'bad';
  return `<span class="badge ${kind}">±${pct}%</span>`;
}

export function kpi(label, value, sub = '') {
  return `<div class="kpi"><span class="kpi-label">${label}</span><span class="kpi-value">${value}</span>${sub ? `<span class="kpi-sub">${sub}</span>` : ''}</div>`;
}

export function empty(msg, action = '') {
  return `<div class="empty"><div class="empty-icon">◻</div><p>${msg}</p>${action}</div>`;
}

// Draw a small pitch preview with dots (used in lists and cards).
// unused — kept for future integration, see docs/DEAD-CODE-AUDIT.md
export function pitchThumb(canvas, { dots = [], lines = true, w = 300, h = 194 } = {}) {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = w * dpr; canvas.height = h * dpr;
  canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  import('./core/pitch.js').then(({ drawPitch, pitchMapper }) => {
    drawPitch(ctx, w, h);
    const m = pitchMapper(w, h);
    for (const d of dots) {
      ctx.beginPath();
      ctx.fillStyle = d.color ?? '#39d98a';
      ctx.arc(m.X(d.x), m.Y(d.y), d.r ?? 3, 0, Math.PI * 2);
      ctx.fill();
    }
  });
}

export function download(filename, content, type = 'text/plain;charset=utf-8') {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function bar(value, max, color = '#39d98a') {
  const w = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return `<div class="bar"><span style="width:${w}%;background:${color}"></span></div>`;
}
