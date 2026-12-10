// Environment guards.
//
// Two things the app needs cannot work inside the browser that WhatsApp,
// Instagram and Facebook open links in: choosing a file and the camera. The
// buttons are not broken there, the host is. This module names the host on
// screen and gives the three taps that get the person into Chrome, instead of
// leaving them tapping a button that can never answer.
export function inAppBrowser() {
  const u = navigator.userAgent || '';
  if (/WhatsApp/i.test(u)) return 'واتساب';
  if (/Instagram/i.test(u)) return 'انستجرام';
  if (/FBAN|FBAV|FB_IAB|FBIOS/i.test(u)) return 'فيسبوك';
  if (/Snapchat/i.test(u)) return 'سناب شات';
  if (/TikTok|musical_ly/i.test(u)) return 'تيك توك';
  if (/Line\//i.test(u)) return 'لاين';
  if (/Twitter/i.test(u)) return 'تويتر';
  if (/Telegram/i.test(u)) return 'تليجرام';
  return null;
}

// Why the camera cannot open here, or null when nothing is in the way.
export function cameraBlocker() {
  if (!window.isSecureContext) return 'الصفحة مش على لينك آمن (https)، والكاميرا مش بتفتح غير على https.';
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return 'المتصفح اللي فاتح بيه مش بيدعم الكاميرا من الصفحة.';
  }
  return null;
}

// File picking inside these hosts either does nothing or opens a gallery the
// page never receives, so the upload screen says the same thing.
export function filePickerBlocker() {
  const host = inAppBrowser();
  return host ? `انت جوه متصفح ${host}، واختيار الملفات مش بيوصل للتطبيق من هنا.` : null;
}

export function copyAppLink() {
  const link = location.href.split('#')[0];
  const done = () => {
    const b = document.getElementById('copyLinkBtn');
    if (b) { b.textContent = 'اتنسخ ✓'; setTimeout(() => { b.textContent = 'انسخ اللينك'; }, 2500); }
  };
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(link).then(done).catch(() => fallback(link, done));
  return fallback(link, done);
}

function fallback(link, done) {
  const ta = document.createElement('textarea');
  ta.value = link; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); done(); } catch { /* the steps still stand */ }
  ta.remove();
}

// Show the bar at the top of the app when the host is one of those browsers.
export function showInAppBar() {
  const host = inAppBrowser();
  const bar = document.getElementById('inappBar');
  if (!bar) return;
  if (!host) { bar.hidden = true; return; }
  bar.hidden = false;
  bar.innerHTML = `<div class="inapp-in">
    <span class="inapp-ico">!</span>
    <div>
      <strong>انت فاتح التطبيق جوه متصفح ${host}.</strong>
      الرفع والكاميرا مش بيشتغلوا جوه المتصفح الداخلي ده — اضغط <b>⋮</b> (النقط التلاتة) فوق، واختار
      <b>«فتح في Chrome»</b> أو <b>«Open in browser»</b>، وبعدين ارجع لنفس اللينك من كروم.
    </div>
    <button class="btn small" id="copyLinkBtn" type="button">انسخ اللينك</button>
  </div>`;
  document.getElementById('copyLinkBtn')?.addEventListener('click', copyAppLink);
}
