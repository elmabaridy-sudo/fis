// البث المباشر من الكاميرا: تحليل لحظي بحدود صريحة.
//
// الكاميرا بتفتح بـ getUserMedia، والكشف بيشتغل على إطارات متباعدة (إطار كل ثانية
// افتراضيًا) لأن موديل YOLOv8n على المتصفح مش أسرع من 25 إطار/ثانية على الموبايل.
// كل رقم هنا مقاس على الجهاز اللي شغّال، ولو أبطأ من اللحظي الشاشة بتقول كده.
import * as db from './db.js';
import { state , ensureSession } from './state.js';
import { cameraBlocker } from './core/env.js';
import { $, toast, empty, fmt, bytes, kpi, matchTitle } from './ui.js';
import { Detector, drawBoxes, COCO } from './core/yolo.js';

let stream = null;
let videoEl = null;
let rootEl = null;
let running = false;
let detector = null;
let loopPromise = null;
let rec = null;
let recChunks = [];
let stats = { frames: 0, persons: 0, maxPersons: 0, ballFrames: 0, msSum: 0, msMax: 0, startedAt: 0, gaps: [] };

export const live = {
  title: 'الكاميرا المباشرة',
  async render() {
    if (!state.match) await ensureSession();
    return `
      <div class="between"><h2>الكاميرا المباشرة — تحليل لحظي</h2>
        <span class="badge">${matchTitle(state.match)}</span></div>

      ${(() => { const b = cameraBlocker(); return b ? `<div class="errbox" style="margin-bottom:10px">الكاميرا مش هتفتح هنا: ${b}<br>افتح التطبيق في <b>كروم</b> على الأندرويد، أو ارفع فيديو من المعرض:<br><button class="btn small" data-go="video" style="margin-top:6px">شاشة رفع الفيديو</button></div>` : ''; })()}
      <div class="card" style="margin-top:10px">
        <p class="small">الكاميرا بتفتح على جهازك والكشف بيشتغل على <b>إطارات متباعدة</b> (إطار كل ثانية افتراضيًا)
        بدل كل إطارات الفيديو. ده مش بث كامل 25 إطار/ثانية — الموديل على المتصفح مش أسرع من كده على موبايل.
        الأرقام اللي تحت مقاسة على جهازك في اللحظة دي.</p>
        <div class="row" style="margin-top:8px">
          <label class="field">إطار كل
            <select id="lvEvery">
              <option value="2000">2 ثانية</option>
              <option value="1000" selected>1 ثانية</option>
              <option value="500">0.5 ثانية</option>
            </select></label>
          <label class="field">الجودة
            <select id="lvSize"><option value="320" selected>سريع 320</option><option value="640">دقيق 640</option></select></label>
          <button class="btn" id="lvStart">افتح الكاميرا وابدأ</button>
          <button class="btn small danger" id="lvStop" hidden>إيقاف</button>
        </div>
        <p class="muted small" id="lvState" style="margin-top:8px">الكاميرا مقفولة.</p>
      </div>

      <div class="video-wrap" style="margin-top:10px">
        <video id="lvVid" playsinline muted autoplay></video>
        <canvas id="lvOverlay" class="overlay"></canvas>
      </div>

      <div id="lvStats"></div>

      <div class="card" style="margin-top:12px">
        <h3>مش لحظي؟ سجّل وحلّل بعدين</h3>
        <p class="small muted">لو السرعة المقاسة أقل من إطار كل ثانية، سجّل المقطع من هنا (كاميرا + صوت مش مطلوب)
        وبعدها حلّله بالكامل على راحتك من شاشة «الكشف الذكي» — نفس المحرك، بس من غير ضغط الوقت.</p>
        <div class="row" style="margin-top:8px">
          <button class="btn small ghost" id="lvRec">تسجيل المقطع</button>
          <button class="btn small danger" id="lvRecStop" hidden>إيقاف التسجيل</button>
          <span class="muted small" id="lvRecState"></span>
        </div>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>حدود الشاشة دي</h3>
        <ul class="small muted" style="margin:6px 18px 0;line-height:1.8">
          <li>مفيش تتبّع هوية ولا إحداثيات ملعب هنا — الكشف بيقول «فيه لاعب في المكان ده» في الإطار اللي اتحلل.</li>
          <li>الإطارات اللي بين التحليلين مش بتتحلل، فأي حركة سريعة بينهم ممكن تفوت.</li>
          <li>كلاس «الكرة» في الموديل ضعيف على اللقطات الواسعة؛ نسبة الإطارات اللي فيها كرة معروضة تحت بصراحة.</li>
          <li>التحليل بيتم على الجهاز: الفيديو مش بيتبعت لأي سيرفر.</li>
        </ul>
      </div>`;
  },

  mount(root) {
    rootEl = root;
    // A device with no camera must say so on the screen. Without this the start
    // button looks live everywhere and only fails after a click.
    (async () => {
      try {
        if (!navigator.mediaDevices?.enumerateDevices) return;
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cams = devices.filter(d => d.kind === 'videoinput');
        const st = $('#lvState', root);
        if (!cams.length && st) {
          st.textContent = 'محتاج كاميرا الجهاز — الجهاز اللي فاتح عليه التطبيق مفيش فيه كاميرا متاحة. ارفع فيديو من المعرض بدل منها.';
        }
      } catch (e) { /* enumerateDevices refused: leave the default line as it is */ }
    })();
    videoEl = $('#lvVid', root);
    const stateEl = $('#lvState', root);

    $('#lvStart', root)?.addEventListener('click', async () => {
      const every = Number($('#lvEvery', root).value);
      const size = Number($('#lvSize', root).value);
      try {
        stateEl.textContent = 'طلب إذن الكاميرا…';
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false });
        videoEl.srcObject = stream;
        await videoEl.play().catch(() => {});
        await new Promise(r => { if (videoEl.videoWidth) return r(); videoEl.onloadedmetadata = r; setTimeout(r, 2500); });
        const ov = $('#lvOverlay', root);
        ov.width = videoEl.videoWidth; ov.height = videoEl.videoHeight;

        stateEl.textContent = 'تحميل الموديل…';
        detector = new Detector({ size });
        await detector.load();

        stats = { frames: 0, persons: 0, maxPersons: 0, ballFrames: 0, msSum: 0, msMax: 0, startedAt: performance.now(), gaps: [] };
        running = true;
        $('#lvStart', root).disabled = true;
        $('#lvStop', root).hidden = false;
        stateEl.textContent = `شغّال: إطار كل ${every / 1000} ثانية · ${size}px · ${detector.source === 'local' ? 'موديل محلي' : 'موديل من الكاش/الإنترنت'}`;
        loopPromise = loop(every, root);
      } catch (err) {
        console.error(err);
        const why = err?.name === 'NotAllowedError'
          ? 'الإذن مرفوض. اضغط أيقونة القفل جنب اللينك في كروم ← «أذونات» ← «الكاميرا» ← «سماح» ← أعد تحميل الصفحة، وبعدها اضغط الزرار تاني.'
          : err?.name === 'NotFoundError' ? 'مفيش كاميرا متاحة على الجهاز ده — ارفع فيديو من المعرض من شاشة «تحليل الفيديو».'
          : err?.name === 'NotReadableError' ? 'الكاميرا مشغولة بتطبيق تاني. اقفل التطبيق اللي بيستخدمها وجرب تاني.'
          : (err?.message || String(err));
        stateEl.textContent = 'تعذر فتح الكاميرا: ' + why;
        toast(why, 'err', 8000);
      }
    });

    $('#lvStop', root)?.addEventListener('click', () => stopAll(root));

    $('#lvRec', root)?.addEventListener('click', () => {
      if (!stream) { toast('افتح الكاميرا الأول', 'warn'); return; }
      const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m));
      if (!mime) { toast('المتصفح ده مش بيدعم التسجيل', 'err'); return; }
      recChunks = [];
      rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
      rec.ondataavailable = e => { if (e.data?.size) recChunks.push(e.data); };
      rec.onstop = async () => {
        const blob = new Blob(recChunks, { type: mime });
        if (!blob.size) { $('#lvRecState', root).textContent = 'التسجيل خرج فاضي.'; return; }
        for (const old of await db.byIndex('videos', 'matchId', state.matchId)) await db.del('videos', old.id);
        await db.put('videos', {
          matchId: state.matchId, name: `camera-${Date.now()}.webm`, type: mime, size: blob.size,
          blob, addedAt: new Date().toISOString(),
        });
        $('#lvRecState', root).innerHTML = `تم حفظ التسجيل (${bytes(blob.size)}) — <a href="#/detect">حلّله من شاشة الكشف الذكي</a>`;
        toast('تم حفظ التسجيل على المباراة', 'ok', 5000);
      };
      rec.start(250);
      $('#lvRec', root).hidden = true;
      $('#lvRecStop', root).hidden = false;
      $('#lvRecState', root).textContent = 'جارٍ التسجيل…';
    });
    $('#lvRecStop', root)?.addEventListener('click', () => {
      try { rec?.stop(); } catch { }
      $('#lvRec', root).hidden = false;
      $('#lvRecStop', root).hidden = true;
    });
  },

  unmount() { stopAll(rootEl); },
};

function stopAll(root) {
  running = false;
  try { rec && rec.state !== 'inactive' && rec.stop(); } catch { }
  rec = null;
  try { stream?.getTracks().forEach(t => t.stop()); } catch { }
  stream = null;
  if (videoEl) { try { videoEl.srcObject = null; } catch { } }
  if (root) {
    const b = $('#lvStart', root); if (b) b.disabled = false;
    const s = $('#lvStop', root); if (s) s.hidden = true;
    const st = $('#lvState', root); if (st) st.textContent = 'الكاميرا مقفولة.';
  }
}

async function loop(every, root) {
  let lastT = 0;
  let prevStart = 0;
  while (running) {
    const started = performance.now();
    if (started - lastT < every) { await new Promise(r => setTimeout(r, 40)); continue; }
    lastT = started;
    try {
      const r = await detector.detect(videoEl);
      const persons = r.boxes.filter(b => b.cls === COCO.PERSON).length;
      const balls = r.boxes.filter(b => b.cls === COCO.BALL).length;
      stats.frames++; stats.persons += persons; stats.maxPersons = Math.max(stats.maxPersons, persons);
      if (balls) stats.ballFrames++;
      stats.msSum += r.ms; stats.msMax = Math.max(stats.msMax, r.ms);
      // interval between successive analyses, not the detect duration
      if (prevStart) stats.gaps.push(started - prevStart);
      prevStart = started;
      if (stats.gaps.length > 60) stats.gaps.shift();
      const ov = $('#lvOverlay', root);
      if (ov) {
        if (ov.width !== videoEl.videoWidth) { ov.width = videoEl.videoWidth; ov.height = videoEl.videoHeight; }
        drawBoxes(ov, r.boxes, { lineWidth: 3 });
      }
      paintStats(root);
    } catch (err) {
      console.error('live detect', err);
      running = false;
    }
  }
}

function paintStats(root) {
  const host = $('#lvStats', root);
  if (!host || !stats.frames) return;
  const avgMs = stats.msSum / stats.frames;
  const elapsed = (performance.now() - stats.startedAt) / 1000;
  const rate = stats.frames / Math.max(0.1, elapsed);
  const avgGap = stats.gaps.reduce((a, b) => a + b, 0) / Math.max(1, stats.gaps.length) / 1000;
  const slow = rate < 0.9;
  host.innerHTML = `<div class="card" style="margin-top:10px">
    <div class="between"><h3>أرقام لحظية</h3>
      <span class="badge ${slow ? 'warn' : 'ok'}">${slow ? 'أبطأ من إطار/ثانية' : 'أسرع من إطار/ثانية'}</span></div>
    <div class="kpis" style="margin-top:8px">
      ${kpi('إطارات محللة', fmt(stats.frames, 0), `${fmt(elapsed, 0)} ثانية`) }
      ${kpi('معدل التحليل', `${fmt(rate, 2)} إطار/ث`, `الفاصل الفعلي ${fmt(avgGap, 2)} ث`)}
      ${kpi('زمن الإطار', `${fmt(avgMs, 0)} م.ث`, `أقصى ${fmt(stats.msMax, 0)}`)}
      ${kpi('لاعبون/إطار', fmt(stats.persons / stats.frames, 1), `أقصى ${stats.maxPersons}`)}
      ${kpi('إطارات فيها كرة', `${Math.round((stats.ballFrames / stats.frames) * 100)}%`, `${stats.ballFrames} من ${stats.frames}`)}
    </div>
    ${slow ? `<p class="warnbox" style="margin-top:10px">الجهاز مش ملاحق إطار كل ثانية: ${fmt(rate, 2)} إطار/ثانية فعليًا.
      يعني التحليل بيشوف لقطات متباعدة والحركة بينها بتفوت. سجّل المقطع من الزر تحت وحلّله بعدين بدقة أعلى.</p>`
      : `<p class="okbox" style="margin-top:10px">التحليل بيلحق إطار كل ثانية على الجهاز ده.</p>`}
  </div>`;
}
