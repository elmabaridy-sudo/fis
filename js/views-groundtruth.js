// Ground-truth labelling: 200 frames, corrected from what the detector found.
//
// The analyst never clicks 22 players per frame. Each frame starts with the
// detector's boxes; a tap on a box removes it (not a player), a tap on empty
// grass adds a player the detector missed, and the ball is marked with one tap
// or declared not visible. The numbers that come out are the only evidence of
// accuracy this app accepts.

import * as db from './db.js';
import { state } from './state.js';
import { $, toast, timeFmt } from './ui.js';
import { Detector } from './core/yolo.js';
import { sampleTimes, scoreLabels, groundTruthText } from './core/groundtruth.js';
import { videoDuration } from './views-video.js';

let vid = null, det = null, canvas = null, ctx = null;
let times = [], labels = [], idx = 0, busy = false, ballMode = false, saved = null;

const metaKey = () => `gt:${state.matchId ?? 'none'}`;

export const groundtruth = {
  title: 'الحقيقة الأرضية',
  render() {
    return `
    <div class="card">
      <h3>الأرضية الحقيقية — تعليم ٢٠٠ إطار</h3>
      <p class="muted small">كل إطار بيبدأ من بوكسات الكاشف. اضغط على بوكس عشان تشيله (مش لاعب)، واضغط على مكان فاضي عشان تضيف لاعب الكاشف فوّته، وحدّد مكان الكرة بنقرة أو «الكرة مش ظاهرة». الأرقام اللي بتطلع من هنا هي الدليل الوحيد على دقة التتبع.</p>
      <div class="row" style="gap:10px;margin-top:8px">
        <label class="field">عدد الإطارات<input id="gtN" type="number" value="200" min="10" max="600"></label>
        <button class="btn" id="gtStart">ابدأ التعليم</button>
        <button class="btn small ghost" id="gtBall">الكرة هنا</button>
        <button class="btn small ghost" id="gtNoBall">الكرة مش ظاهرة</button>
        <span class="spacer"></span>
        <button class="btn small ghost" id="gtPrev">السابق</button>
        <button class="btn small ghost" id="gtNext">التالي</button>
        <button class="btn small ghost" id="gtSave">حفظ</button>
        <button class="btn small ghost" id="gtExport">تصدير JSON</button>
      </div>
      <p class="muted small" id="gtStatus" style="margin-top:8px">جاهز.</p>
      <div class="calib-wrap" style="margin-top:8px"><canvas id="gtCanvas" width="960" height="540"></canvas></div>
      <p class="small" id="gtFrameInfo" style="margin-top:6px"></p>
      <p class="small" id="gtScore" style="margin-top:6px"></p>
    </div>`;
  },

  async mount(host) {
    canvas = $('#gtCanvas', host);
    ctx = canvas?.getContext('2d', { willReadFrequently: true });
    const status = t => { const e = $('#gtStatus', host); if (e) e.textContent = t; };

    if (!state.video?.blob) { status('افتح مباراة فيها فيديو الأول، وبعدها ارجع هنا.'); return; }
    if (!ctx) { status('الكانفس مش جاهز.'); return; }

    vid = document.createElement('video');
    vid.muted = true; vid.playsInline = true; vid.preload = 'auto';
    vid.src = URL.createObjectURL(state.video.blob);
    await new Promise(r => { vid.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 4000); });

    try {
      const prev = await db.get('meta', metaKey());
      if (prev?.labels?.length) {
        labels = prev.labels; times = labels.map(l => l.t); saved = prev;
        status(`فيه تعليم محفوظ لـ${labels.length} إطار — تقدر تكمّل أو تبدأ من جديد.`);
      }
    } catch { /* no saved labels */ }

    const info = () => {
      const el = $('#gtFrameInfo', host);
      if (!el) return;
      const l = labels[idx];
      if (!l) { el.textContent = ''; return; }
      const kept = l.detected.length - (l.removed?.length ?? 0) + (l.added?.length ?? 0);
      el.textContent = `إطار ${idx + 1} من ${labels.length} · ${timeFmt(l.t)} · الكاشف لقى ${l.detected.length} · الحقيقة ${kept} · الكرة: ${l.ball ? 'معلَّمة' : 'مش ظاهرة'}${ballMode ? ' · وضع الكرة شغال: اضغط مكانها' : ''}`;
    };

    const draw = () => {
      const l = labels[idx];
      if (!l) return;
      ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
      const sx = canvas.width / (vid.videoWidth || canvas.width), sy = canvas.height / (vid.videoHeight || canvas.height);
      l.detected.forEach((b, i) => {
        const gone = (l.removed ?? []).includes(i);
        ctx.strokeStyle = gone ? '#ff5c5c' : '#39d98a';
        ctx.lineWidth = 2;
        ctx.strokeRect(b.x * sx, b.y * sy, b.w * sx, b.h * sy);
        ctx.fillStyle = gone ? '#ff5c5c' : '#39d98a';
        ctx.font = 'bold 13px sans-serif';
        ctx.fillText(String(i + 1), b.x * sx + 3, b.y * sy + 14);
      });
      ctx.strokeStyle = '#5ac8fa'; ctx.lineWidth = 2;
      for (const a of l.added ?? []) ctx.strokeRect(a.x * sx - 12, a.y * sy - 12, 24, 24);
      if (l.ball) {
        ctx.strokeStyle = '#ffd60a'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(l.ball.x * sx, l.ball.y * sy, 12, 0, Math.PI * 2); ctx.stroke();
      }
      info();
    };

    const seek = (v, t) => new Promise(res => {
      const done = () => res();
      v.addEventListener('seeked', done, { once: true });
      try { v.currentTime = Math.max(0, t); } catch { res(); }
      setTimeout(done, 2500);
    });

    const loadFrame = async (i) => {
      if (busy) return;
      idx = Math.max(0, Math.min(labels.length - 1, i));
      busy = true;
      try {
        const l = labels[idx];
        status(`بيحمّل الإطار ${idx + 1}…`);
        await seek(vid, l.t);
        if (!l.detected?.length && !l.labelled) {
          if (!det) {
            det = new Detector({ size: 640 });
            await det.load(p => status(`بيحمّل الموديل… ${Math.round((p.pct ?? 0) * 100)}%`));
          }
          const r = await det.detect(vid);
          l.detected = r.boxes.filter(b => b.cls === 0).map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h, s: b.score }));
          l.ballDetected = r.boxes.some(b => b.cls === 32);
          l.labelled = true;
        }
        draw();
        status(`إطار ${idx + 1} من ${labels.length} — صحّح البوكسات وحدّد الكرة.`);
      } finally { busy = false; }
    };

    const scoreNow = () => {
      const s = scoreLabels(labels.filter(l => l.labelled));
      const e = $('#gtScore', host);
      if (e) e.textContent = groundTruthText(s);
      return s;
    };

    $('#gtStart', host)?.addEventListener('click', async () => {
      const n = Math.max(10, Math.min(600, Number($('#gtN', host).value) || 200));
      const dur = await videoDuration(vid);
      if (!(dur > 0)) { toast('مدة الفيديو مش معروفة', 'warn'); return; }
      times = sampleTimes(dur, n);
      labels = times.map(t => ({ t, detected: [], removed: [], added: [], ball: null, ballDetected: false, labelled: false }));
      idx = 0;
      await loadFrame(0);
      status(`اتجهّز ${labels.length} إطار. ابدأ التصحيح.`);
    });

    canvas?.addEventListener('click', e => {
      const l = labels[idx];
      if (!l) return;
      const r = canvas.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * canvas.width;
      const y = ((e.clientY - r.top) / r.height) * canvas.height;
      const sx = canvas.width / (vid.videoWidth || canvas.width), sy = canvas.height / (vid.videoHeight || canvas.height);
      const vx = x / sx, vy = y / sy;
      if (ballMode) { l.ball = { x: vx, y: vy }; ballMode = false; draw(); return; }
      // a tap inside a box toggles it; a tap on empty grass adds a missed player
      const hit = l.detected.findIndex(b => vx >= b.x && vx <= b.x + b.w && vy >= b.y && vy <= b.y + b.h);
      if (hit >= 0) {
        l.removed = l.removed ?? [];
        const at = l.removed.indexOf(hit);
        if (at >= 0) l.removed.splice(at, 1); else l.removed.push(hit);
      } else {
        l.added = l.added ?? [];
        l.added.push({ x: vx, y: vy });
      }
      draw();
    });

    $('#gtBall', host)?.addEventListener('click', () => { ballMode = true; draw(); });
    $('#gtNoBall', host)?.addEventListener('click', () => { const l = labels[idx]; if (l) { l.ball = null; draw(); } });
    $('#gtPrev', host)?.addEventListener('click', () => loadFrame(idx - 1));
    $('#gtNext', host)?.addEventListener('click', async () => { if (idx + 1 >= labels.length) { scoreNow(); toast('خلصت الإطارات — النتيجة ظاهرة تحت', 'ok'); return; } await loadFrame(idx + 1); });
    $('#gtSave', host)?.addEventListener('click', async () => {
      if (!labels.length) { toast('مفيش تعليم تحفظه', 'warn'); return; }
      const s = scoreNow();
      await db.put('meta', { k: metaKey(), matchId: state.matchId ?? null, labels, score: s, savedAt: new Date().toISOString() });
      toast('اتحفظ التعليم', 'ok');
    });
    $('#gtExport', host)?.addEventListener('click', () => {
      if (!labels.length) { toast('مفيش تعليم تصدّره', 'warn'); return; }
      const s = scoreNow();
      const blob = new Blob([JSON.stringify({ matchId: state.matchId ?? null, video: state.video?.name ?? null, score: s, labels }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `groundtruth-${state.matchId ?? 'match'}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    });

    if (labels.length) { await loadFrame(0); scoreNow(); }
  },

  unmount() {
    if (vid) { try { vid.pause(); URL.revokeObjectURL(vid.src); } catch { /* ignore */ } }
    vid = null; det = null; canvas = null; ctx = null; labels = []; times = []; idx = 0; ballMode = false;
  },
};
