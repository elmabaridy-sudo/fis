// الكشف الذكي: كشف اللاعبين والكرة من البكسل بموديل YOLOv8n داخل المتصفح.
//
// كل رقم على هذه الشاشة مقاس على الجهاز اللي شغّلها. لو الكشف أبطأ من الزمن
// الحقيقي، الشاشة تقول كده صريح بدل ما تدّعي إنها سريعة.
import * as db from './db.js';
import { state, loadMatch } from './state.js';
import { $, toast, empty, fmt, timeFmt, bytes, kpi, download, matchTitle } from './ui.js';
import { drawBoxes, COCO, MODEL_URL } from './core/yolo.js';
import { arDigits } from './core/labels.js';
import { runDetection, seekExact, MAX_CLIP_SECONDS, MAX_FRAMES } from './detect.js';
import { seedsFromDetection, runAutoTrack, saveTrack, deriveAndSaveEvents } from './pipeline.js';

let last = null;          // آخر نتيجة كشف في الذاكرة (للعرض والتصدير)
let stopFlag = false;
let videoEl = null;
let rootEl = null;

export const detect = {
  title: 'الكشف الذكي',
  async render() {
    if (!state.match) return empty('اختر مباراة أولًا، وبعدها ارفع فيديو المباراة من شاشة تحليل الفيديو.',
      '<button class="btn" data-go="matches">المباريات</button>');
    if (!state.video) return `
      <h2>الكشف الذكي — اللاعبون والكرة من البكسل</h2>
      <div class="card" style="margin-top:10px">
        <h3>حمّل فيديو المباراة</h3>
        <p class="muted small">بمجرد ما تختار الملف، بيتحفظ على الجهاز ويبدأ التحليل التلقائي
        (كشف اللاعبين والكرة على أول 60 ثانية) من غير أي خطوات زيادة.</p>
        <label class="btn" for="dmFile" style="display:inline-block;margin-top:8px">تحميل فيديو وتحليله</label>
        <input type="file" id="dmFile" accept="video/*" style="display:none">
      </div>`;

    const saved = (await db.byIndex('detections', 'matchId', state.matchId))[0] ?? null;
    last = saved;

    return `
      <div class="between"><h2>الكشف الذكي — اللاعبون والكرة من البكسل</h2>
        <span class="badge">${matchTitle(state.match)}</span></div>

      <div class="card" style="margin-top:10px">
        <p class="small">موديل <b>YOLOv8n</b> حقيقي (COCO) يشتغل جوه المتصفح على جهازك عن طريق onnxruntime-web
        (WebAssembly). <b>أول تشغيل للكشف محتاج إنترنت مرة واحدة</b> عشان ينزّل الموديل (~12 ميجا) ومحرّك التشغيل (~11 ميجا)،
        وبعدها بيتخزنوا على الجهاز والكشف يشتغل بدون إنترنت. مفيش رفع للفيديو ولا سيرفر: الصورة بتتحلل على جهازك.</p>
        <div class="row" style="margin-top:8px">
          <label class="field">الجودة
            <select id="dmSize">
              <option value="640" selected>دقيق — 640 (افتراضي · ٤٥/٤٥ لاعب في عيّنة القياس)</option>
              <option value="320">سريع — 320 (٤٠/٤٥ لاعب · أسرع ×٣)</option>
            </select></label>
          <label class="field">إطارات/ثانية
            <select id="dmFps"><option value="1">1</option><option value="2" selected>2</option><option value="5">5</option></select></label>
          <label class="field">من (ث)<input id="dmFrom" type="number" min="0" value="0" step="1"></label>
          <label class="field">إلى (ث)<input id="dmTo" type="number" min="0" step="1"></label>
        </div>
        <p class="muted small" style="margin-top:6px">الحد الأقصى ${MAX_CLIP_SECONDS} ثانية في المرة الواحدة (حتى ${MAX_FRAMES} إطار).
        قياس بالعين على ٥ إطارات: 640 لقى ٤٥ من ٤٥ لاعب ظاهر، و320 لقى ٤٠ من ٤٥ (سايب الحارس الواقع ولاعبين بعاد). 640 بيكلف ٣٥٥ م.ث/إطار مقابل ١٠٥ لـ320.</p>
        <div class="row" style="margin-top:8px">
          <button class="btn" id="dmRun">ابدأ الكشف</button>
          <button class="btn small danger" id="dmStop" hidden>إيقاف</button>
          <div class="progress" style="flex:1;min-width:120px"><span id="dmBar" style="width:0%"></span></div>
          <span class="muted small" id="dmProgTxt"></span>
        </div>
        <p class="muted small" id="dmLive"></p>
      </div>

      <div class="video-wrap" style="margin-top:10px">
        <video id="dmVid" controls playsinline preload="metadata"></video>
        <canvas id="dmOverlay" class="overlay"></canvas>
      </div>
      <div class="row" id="dmScrubRow" style="margin-top:8px;display:none">
        <span class="muted small">إطار</span>
        <input type="range" id="dmScrub" min="0" max="0" value="0" style="flex:1">
        <span class="badge mono" id="dmScrubTxt">—</span>
      </div>

      <div id="dmResult"></div>

      <div class="card" style="margin-top:12px">
        <h3>اللي الشاشة دي مش بتعمله</h3>
        <ul class="small muted" style="margin:6px 18px 0;line-height:1.8">
          <li>مفيش تتبّع هوية هنا: الكشف يعرف «فيه لاعب في المكان ده» في كل إطار، لكن ربط نفس اللاعب بين الإطارات بيحصل في شاشة «تحليل الفيديو».</li>
          <li>مفيش تحويل لإحداثيات الملعب في الشاشة دي — يحتاج معايرة الملعب الأول (شاشة تحليل الفيديو).</li>
          <li>موديل COCO بيتعرّف على «الشخص» ككائن عام، مش لاعب كرة متخصص؛ اللاعبين المتلاصقين أو البعيدين جدًا ممكن يفوتوه.</li>
          <li>تصنيف الحكم بلون الطقم مش سحر: حكم لابس لون قريب من أحد الفريقين، أو لقطة بعيدة جدًا، مش هيتصنّف حكم. الشاشة بتعدّ الصناديق الغامقة المحايدة اللي واقعة جوه مدى لون فريق وتقول عددها، ومش بتشيلها من اللاعبين لأن لاعب في الضل (الظل) بيبان زيهم — القرار بعينك.</li>
          <li>كلاس «الكرة» في COCO ضعيف على لقطات المباريات (الكرة صغيرة وسريعة). الأرقام تحت بتقول نسبة الإطارات اللي فيها كرة فعلًا.</li>
        </ul>
      </div>`;
  },

  mount(root) {
    rootEl = root;

    // Upload straight from this screen: save the file, then analyse it with no extra taps.
    $('#dmFile', root)?.addEventListener('change', async e => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        toast('جارٍ حفظ الفيديو…', 'info');
        for (const old of await db.byIndex('videos', 'matchId', state.matchId)) await db.del('videos', old.id);
        await db.put('videos', {
          matchId: state.matchId, name: f.name, type: f.type, size: f.size, blob: f, addedAt: new Date().toISOString(),
        });
        await db.audit('محلل', 'استيراد فيديو', f.name);
        location.hash = '#/detect?auto=1';
        location.reload();
      } catch (err) {
        toast('تعذر حفظ الفيديو: ' + err.message, 'err', 7000);
      }
    });

    videoEl = $('#dmVid', root);
    if (!videoEl) return;
    if (!(state.video?.blob instanceof Blob)) {
      const wrap = videoEl.parentElement;
      if (wrap) wrap.innerHTML = '<div class="warnbox" style="margin:8px">ملف الفيديو المحفوظ للمباراة دي غير صالح (سجل من غير ملف). ارفع الفيديو من جديد من شاشة «تحليل الفيديو».</div>';
      return;
    }
    videoEl.src = URL.createObjectURL(state.video.blob);

    const auto = new URLSearchParams(location.hash.split('?')[1] ?? '').get('auto') === '1';
    videoEl.addEventListener('loadedmetadata', () => {
      const d = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
      const to = $('#dmTo', root);
      if (to && !to.value && d) to.value = Math.floor(Math.min(MAX_CLIP_SECONDS, d));
      const ov = $('#dmOverlay', root);
      if (ov) { ov.width = videoEl.videoWidth; ov.height = videoEl.videoHeight; }
      if (last) renderResult(root, last);
      if (auto) {
        $('#dmLive', root).textContent = 'تحليل تلقائي بعد الرفع…';
        startRun(root, { size: 640, fps: 2, from: 0, to: Math.min(MAX_CLIP_SECONDS, d || 60), auto: true });
      }
    });
    videoEl.addEventListener('error', () => toast('تعذر تشغيل الفيديو في هذا المتصفح — جرّب MP4 (H.264) أو WebM', 'err', 7000));

    async function startRun(root, opts) {
      const size = opts.size, fps = opts.fps, from = opts.from, to = opts.to;
      if (!(to > from)) { toast('حدد نهاية المقطع بالثواني (الفيديو من غير مدة معروفة)', 'warn'); return; }
      const btn = $('#dmRun', root), stop = $('#dmStop', root);
      if (btn) btn.disabled = true;
      if (stop) stop.hidden = false;
      stopFlag = false;
      const live = $('#dmLive', root);
      if (live) live.textContent = 'تحميل الموديل…';
      const resHost = $('#dmResult', root);
      if (resHost) resHost.innerHTML = '';
      try {
        const res = await runDetection({
          video: videoEl, from, to, fps, size,
          shouldStop: () => stopFlag,
          onProgress: p => {
            if (p.phase === 'model') {
              if (live) live.textContent = `تنزيل الموديل… ${Math.round(p.pct * 100)}%${p.total ? ` (${bytes(p.got)} / ${bytes(p.total)})` : ''}`;
              const bar = $('#dmBar', root); if (bar) bar.style.width = `${Math.round(p.pct * 100)}%`;
            } else {
              const bar = $('#dmBar', root); if (bar) bar.style.width = `${Math.round(p.pct * 100)}%`;
              const pt = $('#dmProgTxt', root); if (pt) pt.textContent = `${p.done} / ${p.total} إطار`;
              if (live) live.textContent = `زمن الإطار: ${fmt(p.ms, 0)} م.ث · تقديري المتبقي: ${timeFmt(Math.max(0, ((p.total - p.done) * p.ms) / 1000))}`;
            }
          },
          onFrame: ({ frame }) => paintFrame(root, frame),
        });
        last = {
          id: 'det-' + state.matchId, matchId: state.matchId,
          createdAt: new Date().toISOString(),
          videoName: state.video.name,
          ...res,
        };
        await db.put('detections', last);
        await db.audit('محلل', 'كشف تلقائي', `${res.stats.frames} إطار · ${size}px · ${res.stats.avgMs} م.ث/إطار`);
        const pt = $('#dmProgTxt', root); if (pt) pt.textContent = `${res.stats.frames} إطار`;
        if (live) live.textContent = `خلص: ${res.stats.frames} إطار في ${fmt(res.stats.elapsedMs / 1000, 1)} ثانية.`;
        renderResult(root, last);
        toast('تم حفظ نتيجة الكشف', 'ok');
        if (opts.auto) await autoChain(root, last);
      } catch (err) {
        console.error(err);
        if (live) live.textContent = '';
        toast(err.message || String(err), 'err', 7000);
      } finally {
        if (btn) btn.disabled = false;
        if (stop) stop.hidden = true;
      }
    }

    // The rest of the pipeline after an automatic run: seeds -> track -> candidate events.
    async function autoChain(root, det) {
      const host = $('#dmResult', root);
      if (!host) return;
      const box = document.createElement('div');
      box.className = 'card';
      box.style.marginTop = '10px';
      box.innerHTML = '<h3>التحليل التلقائي</h3><p class="small" id="autoMsg">…</p>';
      host.append(box);
      const msg = $('#autoMsg', box);

      if (!state.calib) {
        msg.innerHTML = `الكشف خلص (${det.stats.frames} إطار · ${det.stats.avgPersons} لاعب/إطار).
          الأحداث والمسافات محتاجة <b>معايرة الملعب</b> مرة واحدة لكل فيديو: 4 نقرات على أرضية الملعب،
          وبعدها كل التحليل التلقائي بيشتغل لوحده.
          <div class="row" style="margin-top:8px"><button class="btn small" id="autoCalib">معايرة الملعب الآن</button></div>`;
        $('#autoCalib', box)?.addEventListener('click', () => { location.hash = '#/video'; });
        return;
      }

      msg.textContent = 'الكشف خلص — جارٍ تتبع اللاعبين من الكشف…';
      try {
        const { seeds, droppedRefs } = seedsFromDetection(det, det.params.from, 960);
        if (!seeds.length) { msg.textContent = 'الكشف ملقاش لاعبين كبار كفاية في بداية المقطع — مفيش تتبع ممكن.'; return; }
        const track = await runAutoTrack({
          video: videoEl, calib: state.calib, seeds,
          from: det.params.from, to: det.params.to,
          fps: Math.min(5, Math.max(2, det.params.fps * 2)), canvasW: 960,
          onProgress: p => { msg.textContent = `تتبع اللاعبين… ${p.done} / ${p.total}`; },
        });
        await saveTrack({ matchId: state.matchId, track, calibRms: state.calib.rms });
        const n = await deriveAndSaveEvents({
          matchId: state.matchId, track,
          dims: state.match?.pitch ?? { length: 105, width: 68 }, players: track.players,
        });
        await loadMatch();
        const why0 = n === 0
          ? `<br><span class="muted small">0 حدث مرشح: الأحداث بتتولد من حركة الكرة، والكورة مش متكتشفة في المقطع ده
             (جرب جودة 640 من الإعدادات فوق، أو علّم الكرة يدويًا من شاشة تحليل الفيديو).</span>`
          : '';
        const c = track.cam;
        const camLine = !c || !c.frames
          ? `<br><span class="muted small">حركة الكاميرا: مش مقاسة في التشغيل ده (إطار واحد أو مفيش إطارات كفاية).</span>`
          : c.compensated === 0
            ? `<br><span class="warnbox small" style="display:block;margin-top:6px">حركة الكاميرا: المقارنة فشلت في كل ${c.frames} إطار، فمفيش تعويض — المواضع خام زي ما التقطها التتبع.</span>`
            : `<br><span class="muted small">حركة الكاميرا: اتعوّضت في <b>${c.compensated}</b> من <b>${c.frames}</b> إطار
               (متوسط ${fmt(c.meanMag, 1)} بكسل/إطار، أقصى ${fmt(c.maxMag, 1)}، إجمالي إزاحة ${fmt(c.totalShift.x, 0)}×${fmt(c.totalShift.y, 0)} بكسل).
               ${c.compensated < c.frames ? `${c.frames - c.compensated} إطار من غير تعويض (المشهد اتغير أكتر من اللازم).` : ''}
               التعويض إزاحة فقط، وبحد أقصى ٤٨ بكسل بين الإطارات — التكبير/التصغير والدوران والحركة الأسرع من كده مش متعوّضين.</span>`;
        msg.innerHTML = `تم: ${det.stats.frames} إطار كشف · ${track.frames.length} إطار تتبع · <b>${n} حدث مرشح</b> للمراجعة.${droppedRefs ? ` الحكم اتشال من هويات التتبع (${droppedRefs} صندوق).` : ''}${camLine}${why0}
          <div class="row" style="margin-top:8px"><button class="btn small" id="autoEvents">راجع الأحداث</button>
          <button class="btn small ghost" id="autoCoach">لوحة المدرب</button></div>`;
        $('#autoEvents', box)?.addEventListener('click', () => { location.hash = '#/events'; });
        $('#autoCoach', box)?.addEventListener('click', () => { location.hash = '#/coach'; });
      } catch (err) {
        console.error(err);
        msg.textContent = 'التتبع التلقائي وقف: ' + err.message;
      }
    }

    $('#dmRun', root)?.addEventListener('click', () => {
      const size = Number($('#dmSize', root).value);
      const fps = Number($('#dmFps', root).value);
      const from = Number($('#dmFrom', root).value) || 0;
      const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
      const to = Number($('#dmTo', root).value) || dur;
      startRun(root, { size, fps, from, to, auto: false });
    });

    $('#dmStop', root)?.addEventListener('click', () => { stopFlag = true; });
  },
  unmount() { stopFlag = true; },
};

function paintFrame(root, frame) {
  const ov = $('#dmOverlay', root);
  if (!ov || !videoEl) return;
  if (ov.width !== videoEl.videoWidth) { ov.width = videoEl.videoWidth; ov.height = videoEl.videoHeight; }
  // الصندوق الأزرق المتقطع = مرشح حكم (طقم غامق بعيد عن لوني الفريقين).
  let pi = -1;
  const boxes = (frame.boxes ?? []).map(b => {
    if (b.c === 1) return { cls: COCO.BALL, score: b.s, x: b.x, y: b.y, w: b.w, h: b.h };
    pi++;
    const ref = frame.roles?.[pi] === 'referee';
    return { cls: ref ? 2 : COCO.PERSON, score: b.s, x: b.x, y: b.y, w: b.w, h: b.h };
  });
  drawBoxes(ov, boxes);
}

function hex(rgb) {
  const h = v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return '#' + h(rgb[0]) + h(rgb[1]) + h(rgb[2]);
}

function swatch(rgb) {
  const c = hex(rgb);
  return `<span style="display:inline-block;width:12px;height:12px;border-radius:3px;background:${c};border:1px solid rgba(255,255,255,.35);vertical-align:-2px"></span> <span class="mono">${c}</span>`;
}

// كارت الطقمين والحكم: مقاس للموبايل الأول (محمد بيشتغل من أندرويد ٦.٧ بوصة،
// مش من لابتوب). خط الكارت لوحده ١٥ بكسل، والسواتش أكبر من النص، وتفاصيل
// الطريقة مطوية تحت «إزاي بيتحسب؟» عشان الكارت ما يبقاش صفحة شرح.
export function kitCard(kit) {
  if (!kit) return '';
  const a = arDigits;
  const hexOf = rgb => hex(rgb);
  const hasRef = kit.refereeBoxes > 0;
  const badge = hasRef
    ? `<span style="display:inline-block;background:#12324a;color:#a9d8ff;border:1px solid #2f6591;border-radius:999px;padding:7px 14px;font-size:15px;font-weight:700">حكم: ${a(kit.refereeBoxes)} صندوق</span>`
    : `<span style="display:inline-block;background:#16302a;color:#a6ebc4;border:1px solid #2f6a4a;border-radius:999px;padding:7px 14px;font-size:15px;font-weight:700">مفيش حكم متعرَّف عليه</span>`;

  const swatchRow = (c, letter) => `<div style="display:flex;align-items:center;gap:9px">
      <span style="width:28px;height:28px;border-radius:7px;background:${hexOf(c.rgb)};border:1px solid rgba(255,255,255,.45)"></span>
      <span style="font-size:17px;font-weight:800">${letter}</span>
      <span style="font-size:15px;font-family:ui-monospace,monospace;color:#d7e3f3">${hexOf(c.rgb)}</span>
    </div>`;

  const teams = kit.teams === 2
    ? `<div style="display:flex;gap:20px;flex-wrap:wrap;margin-top:12px">${swatchRow(kit.palette[0], 'A')}${swatchRow(kit.palette[1], 'B')}</div>
       <p style="margin:11px 0 0;font-size:15px">المسافة بين الطقمين ${a(kit.separation)}</p>`
    : kit.palette.length
      ? `<div style="display:flex;gap:20px;flex-wrap:wrap;margin-top:12px">${swatchRow(kit.palette[0], 'A')}</div>
         <p style="margin:11px 0 0;font-size:15px">طقم واحد بس — الفرق بين المركزين ${a(kit.separation)} أقل من الحد</p>`
      : `<p style="margin:11px 0 0;font-size:15px">مفيش طقم اتقرأ في المقطع</p>`;

  const refLine = hasRef
    ? `<p style="margin:11px 0 0;font-size:15px">في ${a(kit.refereeFrames)} من ${a(kit.detFrames)} إطار · مستبعد من متوسط اللاعبين ومن هويات التتبع</p>`
    : '';

  return `<div class="card" style="margin-top:10px;direction:rtl">
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <h3 style="margin:0;font-size:17px">طقم الفريقين والحكم</h3>${badge}
    </div>
    ${teams}
    ${refLine}
    <details style="margin-top:12px">
      <summary style="font-size:15px;color:#a9bdd8;cursor:pointer">إزاي بيتحسب؟</summary>
      <p style="margin:9px 0 0;font-size:14px;line-height:1.9;color:#bcc9dc">
        التصنيف من لون الجزء العلوي من الصندوق (٢٢٪–٥٥٪ من ارتفاعه). الحكم = طقم غامق <b>ومحايد</b> (فرق القنوات ≤ ${a(34)}) وبعيد عن لوني الفريقين.
        صندوق صغير أو إضاءة غامقة = «لون مش مقروء»، ومفيش تخمين مكانه.
        ${kit.otherKitBoxes ? `${a(kit.otherKitBoxes)} صندوق بلون مختلف بس مش غامق (غالبًا حارس) — محسوبين لاعبين.` : ''}
        ${kit.nearRefBoxes ? `و${a(kit.nearRefBoxes)} صندوق بطقم <b>غامق ومحايد جوه مدى لون أحد الفريقين</b> — دول مش متصنّفين حكم ومحسوبين لاعبين، لأن لاعب في الضل (الظل) بيبان كده بالظبط. محتاجين عينك.` : ''}
        مقاس على ${a(kit.ms)} م.ث من زمن الكشف.
      </p>
    </details>
  </div>`;
}

function renderResult(root, d) {
  const host = $('#dmResult', root);
  if (!host || !d) return;
  const s = d.stats;
  const slow = !s.realtime;
  const ballPct = s.frames ? Math.round((s.ballFrames / s.frames) * 100) : 0;
  const kit = s.kit;
  const playersSub = kit && kit.refereeBoxes
    ? `أقصى ${s.maxPersons} · بعد استبعاد الحكم ${fmt(kit.avgPlayers, 1)}`
    : `أقصى ${s.maxPersons}`;

  host.innerHTML = `
    <div class="card" style="margin-top:10px">
      <div class="between"><h3>نتيجة الكشف</h3>
        <span class="badge ${slow ? 'warn' : 'ok'}">${slow ? 'أبطأ من الزمن الحقيقي' : 'أسرع من الزمن الحقيقي'}</span></div>
      <div class="kpis" style="margin-top:8px">
        ${kpi('إطارات محللة', fmt(s.frames, 0), `${timeFmt(d.params.from)} → ${timeFmt(d.params.to)} · ${d.params.fps} إطار/ث`)}
        ${kpi('متوسط اللاعبين/إطار', fmt(s.avgPersons, 1), playersSub)}
        ${kit ? kpi('حكم (مرشح)/إطار', fmt(kit.avgReferees, 1), kit.refereeBoxes ? `${kit.refereeBoxes} صندوق في ${kit.refereeFrames} إطار` : 'مفيش ولا واحد') : ''}
        ${kpi('إطارات فيها كرة', `${ballPct}%`, `${s.ballFrames} من ${s.frames}`)}
        ${kpi('زمن الإطار', `${fmt(s.avgMs, 0)} م.ث`, `وسيط ${fmt(s.medianMs, 0)} · p95 ${fmt(s.p95Ms, 0)}`)}
        ${kpi('سرعة المعالجة', `${fmt(s.inferFps, 1)} إطار/ث`, `مطلوب ${d.params.fps}`)}
        ${kpi('دقة الإدخال', `${s.size}px`, `WASM · ${s.threads} خيط · ${s.modelSource === 'local' ? 'موديل محلي' : 'موديل من الإنترنت (متخزن)'}`)}
      </div>
      ${slow ? `<p class="warnbox" style="margin-top:10px">المعالجة على الجهاز ده أبطأ من الزمن الحقيقي:
        ${fmt(s.inferFps, 1)} إطار/ثانية بدل ${d.params.fps} مطلوبة. يعني دقيقة فيديو بمعدل 5 إطارات/ثانية
        هتاخد حوالي ${fmt((60 * 5) / Math.max(0.1, s.inferFps), 0)} ثانية معالجة. للحصول على سرعة أعلى استخدم جودة 320
        و1–2 إطار/ثانية.</p>` : `<p class="okbox" style="margin-top:10px">المعالجة أسرع من المعدل المطلوب على الجهاز ده.</p>`}
      ${d.params.clipLimited ? `<p class="muted small" style="margin-top:6px">تم قص المقطع عند ${MAX_CLIP_SECONDS} ثانية (الحد الأقصى للمرة الواحدة).</p>` : ''}
      ${s.ballFrames === 0 ? `<p class="muted small" style="margin-top:6px">الموديل ملقاش الكرة في أي إطار من المقطع ده.
        كلاس «الكرة» في COCO ضعيف على لقطات المباريات (الكرة صغيرة وسريعة). الطريقة الشغالة حاليًا: علّم الكرة يدويًا
        من شاشة «تحليل الفيديو» بخيار «الهوية التالية كرة».</p>` : ''}
      ${s.zeroFrames ? `<p class="muted small" style="margin-top:6px">${s.zeroFrames} إطار من غير أي لاعب مكتشف (لقطة بعيدة، أو إضاءة ضعيفة، أو إطار غامق).</p>` : ''}
      ${kitCard(kit)}
      <div class="row" style="margin-top:10px">
        <button class="btn small" id="dmToTrack">استخدام الكشف في التتبع</button>
        <button class="btn small ghost" id="dmExport">تصدير JSON</button>
        <button class="btn small ghost" id="dmSavePng">حفظ صورة الإطار</button>
        <span class="spacer"></span>
        <span class="muted small">${new Date(d.createdAt).toLocaleString('ar-EG')}</span>
      </div>
      <p class="muted small" style="margin-top:6px">تحميل الموديل: ${fmt(s.loadMs / 1000, 1)} ثانية · إجمالي: ${fmt(s.elapsedMs / 1000, 1)} ثانية · الملف: ${d.videoName ?? '—'}</p>
    </div>`;

  const scrub = $('#dmScrub', root), row = $('#dmScrubRow', root);
  if (scrub && row) {
    row.style.display = '';
    scrub.max = String(Math.max(0, d.frames.length - 1));
    scrub.value = '0';
    const show = async i => {
      const f = d.frames[i];
      if (!f) return;
      $('#dmScrubTxt', root).textContent = `${timeFmt(f.t)} · ${f.boxes.filter(b => b.c === 0).length} لاعب${(f.roles ?? []).filter(r => r === 'referee').length ? ` · ${(f.roles ?? []).filter(r => r === 'referee').length} حكم` : ''}`;
      await seekExact(videoEl, f.t);
      paintFrame(root, f);
    };
    scrub.oninput = () => show(Number(scrub.value));
    show(0);
  }

  $('#dmToTrack', root)?.addEventListener('click', () => {
    location.hash = '#/video';
    toast('من شاشة تحليل الفيديو اضغط «هويات من الكشف» جوه خطوة التتبع', 'info', 6000);
  });
  $('#dmExport', root)?.addEventListener('click', () => {
    const name = `fis-detection-${(state.match?.home ?? 'match')}-${Date.now()}.json`;
    download(name, JSON.stringify({
      app: 'محلل الأداء', model: 'yolov8n (COCO)', modelUrl: MODEL_URL, match: state.matchId,
      video: d.video, params: d.params, stats: d.stats, frames: d.frames,
    }, null, 1), 'application/json');
  });
  $('#dmSavePng', root)?.addEventListener('click', () => {
    const ov = $('#dmOverlay', root);
    const c = document.createElement('canvas');
    c.width = ov.width; c.height = ov.height;
    const cx = c.getContext('2d');
    cx.drawImage(videoEl, 0, 0, c.width, c.height);
    cx.drawImage(ov, 0, 0);
    c.toBlob(b => download(`fis-frame-${Date.now()}.png`, b, 'image/png'), 'image/png');
  });
}
