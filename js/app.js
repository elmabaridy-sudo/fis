// FIS application shell: boot, routing, navigation.
import * as db from './db.js';
import { state, boot as bootState, loadMatch } from './state.js';
import { $, toast, matchTitle } from './ui.js';
import { showInAppBar } from './core/env.js';
import { shouldAutoBackup } from './core/backup-policy.js';
import { backupDownload } from './backup-io.js';
import { seedIntegrations } from './integrations.js';
import * as core from './views.js';
import * as vid from './views-video.js';
import * as an from './views-analysis.js';
import { coach } from './views-coach.js';
import { detect } from './views-detect.js';
import { access } from './views-access.js';
import { live } from './views-live.js';
import { groundtruth } from './views-groundtruth.js';
import { shooting } from './views-shooting.js';

const ROUTES = {
  home: core.home,
  coach,
  matches: core.matches,
  detect,
  live,
  groundtruth,
  shooting,
  video: vid.video,
  events: vid.events,
  physical: an.physical,
  heat: an.heat,
  tactical: an.tactical,
  setpiece: an.setpiece,
  compare: an.compare,
  reports: an.reports,
  analyst: core.analyst,
  teams: core.teams,
  players: core.players,
  integrations: core.integrations,
  access,
  settings: core.settings,
};

const ORDER = ['home', 'coach', 'matches', 'detect', 'live', 'video', 'groundtruth', 'shooting', 'events', 'physical', 'heat', 'tactical', 'setpiece', 'compare', 'reports', 'analyst', 'teams', 'players', 'integrations', 'access', 'settings'];

let currentView = null;

async function renderRoute() {
  const name = (location.hash.replace(/^#\/?/, '') || 'home').split('?')[0];
  const view = ROUTES[name] ?? ROUTES.home;
  if (currentView?.unmount) { try { currentView.unmount(); } catch {} }
  currentView = view;
  const host = $('#view');
  host.innerHTML = '<div class="muted" style="padding:24px;text-align:center">…تحميل</div>';
  try {
    host.innerHTML = await view.render();
    view.mount?.(host);
  } catch (err) {
    console.error(err);
    host.innerHTML = `<div class="errbox">خطأ في عرض الصفحة: ${err.message}<br><span class="muted small">${(err.stack ?? '').split('\n')[1] ?? ''}</span></div>`;
  }
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.route === name);
  updateChip();
  window.scrollTo(0, 0);
}

function updateChip() {
  const chip = $('#matchChip');
  if (!chip) return;
  chip.textContent = matchTitle(state.match);
  chip.onclick = () => { location.hash = '#/matches'; };
}

function buildTabs() {
  const nav = $('#tabs');
  nav.innerHTML = ORDER.map(r => `<button class="tab" data-route="${r}">${ROUTES[r].title}</button>`).join('');
  for (const t of nav.querySelectorAll('.tab')) {
    t.addEventListener('click', () => { location.hash = '#/' + t.dataset.route; });
  }
}

// A copy of the data into Downloads, once a day at most, and only when something
// changed since the last one. No message: the settings screen shows the date.
// This is the copy that survives the browser's own data being cleared.
async function autoBackup() {
  try {
    const st = await db.backupState();
    const dirty = st ? !!st.dirty : await db.hasAnyData();
    if (!shouldAutoBackup({ dirty, lastAt: st?.lastAt })) return;
    await backupDownload();
  } catch { /* an automatic backup must never break the app */ }
}

async function main() {
  buildTabs();
  try {
    await db.openDB();
    await seedIntegrations(db);
    await bootState();
  } catch (err) {
    document.body.insertAdjacentHTML('afterbegin', `<div class="errbox" style="margin:12px">تعذر فتح قاعدة البيانات: ${err.message}. جرّب متصفح Chrome وامسح بيانات الموقع إذا تكرر.</div>`);
  }
  // Name the host before the first screen: inside WhatsApp's browser the upload
  // and camera buttons cannot answer, and the person needs to know why.
  try { showInAppBar(); } catch { /* the app still runs */ }

  window.addEventListener('hashchange', renderRoute);
  await renderRoute();
  autoBackup();

  // network state
  const net = $('#netState');
  const paint = () => { if (net) net.textContent = navigator.onLine ? 'متصل' : 'بدون إنترنت — التطبيق يعمل'; };
  paint();
  window.addEventListener('online', paint);
  window.addEventListener('offline', paint);

  // install prompt (PWA)
  let deferred = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); deferred = e;
    const btn = $('#installBtn');
    if (btn) {
      btn.hidden = false;
      btn.onclick = async () => { btn.hidden = true; deferred.prompt(); await deferred.userChoice; deferred = null; };
    }
  });

  if ('serviceWorker' in navigator) {
    // updateViaCache:'none' makes the browser fetch sw.js from the network every
    // time. Without it GitHub Pages' 10-minute cache keeps the old worker, and a
    // fresh deploy runs the previous version for up to ten minutes.
    try { await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }); } catch (e) { console.warn('SW', e); }
  }

  // ask for persistent storage once
  if (navigator.storage?.persist) { try { await navigator.storage.persist(); } catch {} }
}

main();
