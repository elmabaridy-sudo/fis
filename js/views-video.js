// Video workspace: import, pitch calibration, tracking, overlay preview.
import * as db from './db.js';
import { state, loadMatch, recompute, ensureSession } from './state.js';
import { $, $$, el, toast, modal, fmt, timeFmt, bytes, empty, confBadge, download, matchTitle } from './ui.js';
import { require as requirePerm } from './access.js';
import { exportClip, clipSupported } from './clip.js';
import { homographyDLT, invert3, applyH, rescaleH } from './core/math.js';
import { calibrationPresets, drawPitch, pitchMapper, pitchModelPolylines as corePitchModelPolylines } from './core/pitch.js';
import { autoCalibrate } from './core/autocalib.js';
import { filePickerBlocker } from './core/env.js';
import { Tracker, toGray, motionCandidates, assignTeams, kitSample } from './tracker.js';
import { estimateMotion } from './core/cammotion.js';
import { Detector } from './core/yolo.js';
import { qualityFromSamples, qualityText } from './core/qcheck.js';
import { deriveEvents, EVENT_TYPES } from './events.js';
import { centreLine, ribbonSegments } from './core/overlay.js';
import { clipWindows } from './core/highlights.js';
import { mergeRun } from './core/trackmerge.js';
import { headerLines, chartRows } from './core/composite.js';
import { colorKey, colorMask, blobExtent, trackColorStep, trackMetres, reacquire, shirtBlobs, mergeBlobs, restoreBeforeMerge, keyCoverage, arrowHeads, pathStats } from './core/playertrack.js';
import { createRun, stepRun, finishRun } from './core/trackrun.js';
import { tileRects, mergeBallBoxes, classifyBall, ballPath, ballSummary, ballSummaryText, BALL_TILES } from './core/ballpath.js';
import { shotXg, xgNote, xgTotal, SHOT_TYPES } from './core/xg.js';

// Where the video's picture actually is inside its element.
// The <video> element keeps the file's aspect ratio, but its box is whatever CSS
// gives it (100% width, capped height), so the browser letterboxes the picture
// inside the box. An overlay canvas stretched over the whole box then draws
// every box and trail beside the player on wide screens and in fullscreen.
// fitRect returns the picture's rectangle inside the element, in element pixels.
export function fitRect(rect, videoW, videoH) {
  const w = Math.max(1, Number(rect?.width) || 0);
  const h = Math.max(1, Number(rect?.height) || 0);
  const vw = Number(videoW) || 0, vh = Number(videoH) || 0;
  if (!vw || !vh) return { left: 0, top: 0, width: w, height: h, scale: 1 };
  const scale = Math.min(w / vw, h / vh);
  const width = vw * scale, height = vh * scale;
  return { left: (w - width) / 2, top: (h - height) / 2, width, height, scale };
}

// One column per frame along the bottom of the frame: green = held with a
// confident match, amber = unsure, red = lost, grey = nothing measured. The path
// line skips lost frames, so this strip is where a gap stays visible.
function drawFrameStrip(ctx, steps, width, height) {
  if (!ctx || !steps || !steps.length) return;
  // #49: a 4 px bar on a 360 px overlay is invisible on a phone. The strip is thicker now,
  // and the re-acquisition mark stands well above it.
  const h = Math.max(6, Math.round(height * 0.02));
  const y = height - h - 1;
  const bw = width / steps.length;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    ctx.fillStyle = s.lost ? '#ff5252' : (s.unsure ? '#f0b429' : (s.w > 0 ? '#3ddc97' : '#555'));
    ctx.fillRect(i * bw, y, Math.max(1, bw), h);
    // #49: a frame where he was found again is a different event from a frame that was
    // merely unsure — the identity may have changed there. It gets its own mark above
    // the bar, so a re-acquisition is visible on the timeline and not only in the text.
    if (s.reason === 'refind') {
      ctx.fillStyle = '#4aa8ff';
      ctx.fillRect(i * bw, y - h * 2.4, Math.max(3, bw), h * 2.1);
    } else if (s.reason === 'recover') {
      // #52: the player came back after a lost run. On real footage this is the event that
      // actually happens (occl2: 7 lost frames, back at 2.33 s), so it gets its own mark.
      ctx.fillStyle = '#22d3ee';
      ctx.fillRect(i * bw, y - h * 2.4, Math.max(3, bw), h * 2.1);
    }
  }
}

// Direction arrows on a movement path. The trail says where a player went; the
// heads say which way round he went, so a change of direction shows up as a
// change in the arrows instead of being invisible.
function drawTrailArrows(ctx, points, kx, ky) {
  const heads = arrowHeads(points, { every: 6, size: 6 });
  if (!heads.length) return;
  ctx.fillStyle = 'rgba(61,220,151,0.9)';
  for (const h of heads) {
    ctx.beginPath();
    ctx.moveTo(h.pts[0][0] * kx, h.pts[0][1] * ky);
    ctx.lineTo(h.pts[1][0] * kx, h.pts[1][1] * ky);
    ctx.lineTo(h.pts[2][0] * kx, h.pts[2][1] * ky);
    ctx.closePath();
    ctx.fill();
  }
}

// Maps a tap on the video element to a point on the frame's canvas.
// The tap is measured against the picture, not the element: when the element is
// a different shape from the file the browser letterboxes the picture, and a tap
// on the player would otherwise land outside the frame (tracking then reports
// "no shirt colour under the tap" and nothing can be tracked).
export function videoPoint(clientX, clientY, rect, videoW, videoH, canvasW, canvasH) {
  const f = fitRect(rect, videoW, videoH);
  if (!f.width || !f.height) return null;
  const x = (clientX - rect.left - f.left) / f.width * canvasW;
  const y = (clientY - rect.top - f.top) / f.height * canvasH;
  if (!(x >= 0 && y >= 0 && x <= canvasW && y <= canvasH)) return null;
  return { x, y };
}

// Put the overlay canvas exactly over the video's picture, not over its box.
// The element is 100% wide with a capped height, so the browser letterboxes the
// picture inside it; a canvas stretched over the whole element draws every box
// and trail beside the player on wide screens and in fullscreen.
function syncOverlay(root, videoEl) {
  const ov = root.querySelector('#overlay');
  if (!ov || !videoEl) return null;
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  if (!vw || !vh) return null;
  if (ov.width !== vw) ov.width = vw;
  if (ov.height !== vh) ov.height = vh;
  const r = videoEl.getBoundingClientRect();
  const host = ov.parentElement ? ov.parentElement.getBoundingClientRect() : r;
  const f = fitRect({ width: r.width, height: r.height }, vw, vh);
  ov.style.left = (r.left - host.left + f.left) + 'px';
  ov.style.top = (r.top - host.top + f.top) + 'px';
  ov.style.width = f.width + 'px';
  ov.style.height = f.height + 'px';
  return ov;
}

const allow = async (perm, action) => {
  try { await requirePerm(perm, action); return true; }
  catch (e) { toast(e.message, 'warn', 7000); return false; }
};

// The pitch model in metres, as polylines, so the calibration screen can project
// it back onto the frame. That projection is the only real proof that the four
// tapped points are right: a low RMS only says the points fit each other.
// The model lives in core/pitch.js now: autocalib.js measures against the same
// polylines, and two copies of a pitch model would drift apart.
export function pitchModelPolylines(dims = { length: 105, width: 68 }) {
  return corePitchModelPolylines(dims);
}

// A check that can fail, unlike the residual of an exact four-point fit. It
// rejects quads that are self-intersecting, squashed, or too small to be a pitch.
export function quadSanity(pts, w, h) {
  const area = Math.abs(pts.reduce((a, p, i) => {
    const q = pts[(i + 1) % pts.length];
    return a + (p.x * q.y - q.x * p.y);
  }, 0)) / 2;
  const minGap = Math.min(...pts.map((p, i) => {
    const q = pts[(i + 1) % pts.length];
    return Math.hypot(p.x - q.x, p.y - q.y);
  }));
  const crosses = (() => {
    const seg = (a, b, c, d) => {
      const d1 = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      const d2 = (b.x - a.x) * (d.y - a.y) - (b.y - a.y) * (d.x - a.x);
      const d3 = (d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x);
      const d4 = (d.x - c.x) * (b.y - c.y) - (d.y - c.y) * (b.x - c.x);
      return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0));
    };
    return pts.length === 4 ? (seg(pts[0], pts[1], pts[2], pts[3]) || seg(pts[1], pts[2], pts[3], pts[0])) : false;
  })();
  const canvasArea = w * h;
  if (crosses) return { ok: false, reason: 'الترتيب غلط: النقاط بتتقاطع. اضغط الأركان بالترتيب حوالين الملعب (مثلًا: أعلى يسار → أعلى يمين → أسفل يمين → أسفل يسار).' };
  if (minGap < Math.sqrt(canvasArea) * 0.03) return { ok: false, reason: 'نقطتين قريبين جدًا من بعض — كل نقطة لازم تكون على ركن مختلف.' };
  if (area < canvasArea * 0.02) return { ok: false, reason: 'المساحة بين النقاط صغيرة جدًا على الملعب اللي في الصورة — راجع النقاط.' };
  return { ok: true, area };
}

const AN_W = 960;           // cap on the analysis canvas width (all image coords live here)
const AN_MIN_W = 320;       // floor: below this the player is too few pixels to track
// The analysis canvas follows the width the video is actually shown at, capped at
// AN_W. A 390-wide phone was paying for 960x540 of pixels it never displays:
// measured 84.5 ms/frame at 960x540 vs 36.8 ms at 390x219, with the same 60/60
// confident frames and 1.7 -> 2.5 px centre error on a 30 px wide player.
// CSS pixels on purpose: the cost is per analysis pixel, and a phone's 2.6x DPR
// would put us straight back at 960.
function analysisWidth() {
  const shown = videoEl && videoEl.clientWidth ? videoEl.clientWidth : AN_W;
  return Math.max(AN_MIN_W, Math.min(AN_W, Math.round(shown)));
}
let ctx = null, videoEl = null, canvasEl = null, running = false, cancelRun = false;
let seeds = [];             // {id,label,team,playerId,x,y,kind}
let calibPts = [];          // {x,y}
let presetPoints = [];
let tracker = null;
let seedFrameImage = null;

// One real file input, visible on the screen. A hidden input behind a label is
// the first thing an in-app browser drops, and then the button looks dead.
function filePickerHint() {
  const blocked = filePickerBlocker();
  return `<label class="field" style="margin-top:10px">أو اختار الملف من هنا مباشرة
    <input type="file" id="vidFile" accept="video/*" style="display:block;margin-top:6px;width:100%;padding:10px;border:1px solid var(--line);border-radius:10px;background:#0f172a;color:#e6edf7;font-size:15px">
  </label>
  ${blocked ? `<div class="errbox" style="margin-top:8px">${blocked} اضغط ⋮ فوق واختار «فتح في Chrome»، وبعدها ارجع لنفس اللينك.</div>` : ''}`;
}

export const video = {
  title: 'تحليل الفيديو',
  async render() {
    // No match list in the way: a session is created on the spot, named, and the
    // upload screen opens. It can be attached to a real match afterwards.
    if (!state.match) await ensureSession();
    if (!state.video) {
      return `<h2>فيديو المباراة</h2>
        <div class="card" style="margin-top:10px">
          <p class="muted small">اختر ملف فيديو المباراة من جهازك. يُحفظ داخل قاعدة البيانات المحلية، ويُستورد مرة واحدة.</p>
          <label class="btn" for="vidFile" style="display:inline-block">تحميل فيديو وتحليله</label>
          ${filePickerHint()}
          <p class="muted small" style="margin-top:8px">بعد الرفع بيبدأ الكشف التلقائي على أول 60 ثانية من غير أي خطوات زيادة.
          نصيحة: فيديو بزاوية ثابتة (كاميرا ثابتة أو حامل) يعطي أفضل معايرة وتتبع.</p>
        </div>`;
    }
    const v = state.video;
    // A stored record can keep its name and lose its bytes. The screen used to show the
    // name and the saved calibration over a video that could not play, so the tracking
    // button did nothing and nothing said why. Say it, and point at the fix.
    if (v.missingBlob) {
      return `<h2>فيديو المباراة</h2>
        <div class="card" style="margin-top:10px">
          <p class="small" style="color:#ff8a80">الفيديو المحفوظ «${v.name ?? 'بدون اسم'}» ناقص — الملف مش موجود على الجهاز. ارفعه تاني.</p>
          <label class="btn" for="vidFile" style="display:inline-block">ارفع الفيديو تاني</label>
          ${filePickerHint()}
        </div>`;
    }
    return `
      <div class="between"><h2>تحليل الفيديو — ${matchTitle(state.match, state.video?.name || 'تحليل فيديو')}</h2>
        <div class="row"><span class="badge">${v.name}</span><span class="badge">${bytes(v.size)}</span>
        <button class="link" id="delVid">حذف الفيديو</button></div></div>

      <div class="video-wrap" style="margin-top:10px">
        <video id="vid" controls playsinline preload="metadata"></video>
        <p id="vidErr" class="small" style="color:var(--red);margin-top:6px"></p>
        <canvas id="overlay" class="overlay"></canvas>
      </div>
      <div class="row" style="margin-top:8px">
        <span class="badge mono" id="tNow">00:00</span>
        <button class="btn small ghost" id="frameBtn">التقاط الإطار الحالي</button>
        <button class="btn small ghost" id="playPause">تشغيل/إيقاف</button>
        <span class="spacer"></span>
        <span class="muted small">${state.calib ? 'معايرة محفوظة ✓' : 'لا معايرة'}</span>
      </div>

      <div class="row" style="margin-top:12px;gap:6px">
        <button class="tab active" data-panel="calib">1) معايرة الملعب</button>
        <button class="tab" data-panel="ptrack">تتبع لاعب</button>
        <button class="tab" data-panel="track">2) التتبع</button>
        <button class="tab" data-panel="preview">3) المعاينة</button>
      </div>

      <div id="panel-calib" class="card" style="margin-top:10px">
        <div class="between"><h3>معايرة الملعب (هوموغرافي من 4 نقاط)</h3>
          <select id="preset" style="max-width:280px">${calibrationPresets(state.match.pitch).map(p => `<option value="${p.id}">${p.name}</option>`).join('')}</select></div>
        <p class="muted small" style="margin-top:6px">اضغط «التقاط الإطار»، ثم انقر على النقاط الأربعة بالترتيب المذكور. تُحوَّل بعدها كل نقطة على الشاشة إلى إحداثيات بالأمتار.</p>
        <p class="muted small" style="margin:6px 0">اضغط على الصورة عند كل نقطة بالترتيب. بعد وضع النقطة تقدر تسحبها بإصبعك، وعلامة الزوم في الركن بتوريك مكانها بالظبط.
        ولو الكاميرا بتشوف نص الملعب بس، اختار «نصف الملعب» من القائمة — الأركان اللي مش ظاهرة في الصورة مينفعش تتحدد.</p>
        <div id="calibTargets" class="row" style="margin:8px 0"></div>
        <div class="calib-wrap"><canvas id="calibCanvas" width="${AN_W}" height="540"></canvas></div>
        <p class="muted small" id="calibHint" hidden>اضغط «التقاط الإطار» الأول عشان صورة الفيديو تظهر هنا وتقدر تنقر النقاط.</p>
        <div class="row" style="margin-top:8px">
          <button class="btn small" id="saveCalib" disabled>حفظ المعايرة</button>
          <button class="btn small ghost" id="undoCalib" disabled>تراجع عن آخر نقطة</button>
          <button class="btn small ghost" id="resetCalib">إعادة النقاط</button>
          <span class="muted small" id="calibMsg"></span>
        </div>
        <p class="muted small" style="margin-top:6px" id="calibOverlayNote"></p>
      </div>

      <div id="panel-track" class="card" style="margin-top:10px;display:none">
        <h3>تتبع اللاعبين <span class="badge" style="background:#3a2f00;color:#e0a800">تجريبي</span></h3>
        <p class="muted small">انقر على كل لاعب في الإطار لإضافة هوية تتبع. بعدها يحافظ المحرك على الهوية بين الإطارات.</p>
        <div class="calib-wrap" style="margin-top:8px"><canvas id="seedCanvas" width="${AN_W}" height="540"></canvas></div>
        <div class="row" style="margin-top:6px;gap:10px">
          <label class="row small" style="gap:6px;align-items:center"><input type="checkbox" id="seedBall"> الهوية التالية كرة</label>
          <span class="muted small">انقر داخل الإطار أعلاه لتحديد اللاعبين.</span>
        </div>
        <div class="row">
          <label class="field">من (ث)<input id="trFrom" type="number" value="0" min="0"></label>
          <label class="field">إلى (ث)<input id="trTo" type="number" placeholder="نهاية المقطع"></label>
          <label class="field">معدل التحليل (إطار/ث)<select id="trFps"><option value="2">2</option><option value="5" selected>5</option><option value="10">10</option></select></label>
        </div>
        <div class="row" style="margin-top:8px">
          <button class="btn small ghost" id="seedFromDetect">هويات من الكشف</button>
          <button class="btn small ghost" id="autoSeed">اقتراح مواقع من الحركة</button>
          <button class="btn small ghost" id="autoTeam">تصنيف الفرق من ألوان القميص</button>
          <button class="btn small ghost" id="clearSeeds">مسح الهويات</button>
          <span class="spacer"></span>
          <span class="badge" id="seedCount">0 هوية</span>
        </div>
        <div id="seedList" class="list" style="margin-top:8px"></div>
        <div class="row" style="margin-top:10px">
          <button class="btn" id="runTrack" ${state.calib ? '' : 'disabled'}>ابدأ التتبع</button>
          <button class="btn small danger" id="stopTrack" style="display:none">إيقاف</button>
          <div class="progress" style="flex:1;min-width:120px"><span id="prog" style="width:0%"></span></div>
          <span class="muted small" id="progTxt"></span>
        </div>
        <p class="muted small" id="camLine" style="margin-top:6px"></p>
        <div class="row" style="margin-top:8px">
          <button class="btn small ghost" id="qcheck">فحص جودة الفيديو</button>
          <span class="badge" id="qBadge" style="display:none"></span>
        </div>
        <p class="muted small" id="qLine" style="margin-top:6px">فحص الجودة بيمشي على ١٢ إطار من المقطع ويقول الكشف شاف إيه فعلًا — تغطية، مش دقة.</p>
      </div>

      <div id="panel-ptrack" class="card" style="margin-top:10px;display:none">
        <h3>تتبع لاعب من نقرة</h3>
        <p class="muted small">دوس على اللاعب في الفيديو تحت. التطبيق ياخد لون قميصه ويتتبعه لوحده. لو فقد الهوية بيقول «ضاع» عند الإطار ومش بيقفز لزميل بنفس اللون.</p>
        <div class="row">
          <label class="field">مدة التتبع (ث)<input id="ptDur" type="number" value="6" min="2" max="20"></label>
          <label class="field">إطارات/ث<select id="ptFps"><option value="8">8</option><option value="12" selected>12</option><option value="25">25</option></select></label>
          <span class="spacer"></span>
          <button class="btn small danger" id="ptStop" style="display:none">إيقاف</button>
        </div>
        <p class="small" id="ptStatus">لسه مفيش لاعب متحدد.</p>
        <button class="btn small" id="ptContinue" style="margin-top:6px">كمّل من هنا على نفس اللاعب</button>
        <p class="muted small" style="margin-top:4px">الخطوة دي بتحتاج معايرة الملعب عشان تحوّل الحركة لمترات؛ من غير معايرة بتقيس المسار بالبكسل بس.</p>
        ${state.calib ? '' : '<p class="warnbox" style="margin-top:8px">التتبع يحتاج معايرة أولًا لتحويل المواضع إلى أمتار.</p>'}
        ${state.track ? `<p class="okbox" style="margin-top:8px">يوجد تتبع محفوظ: ${state.track.frames.length} إطار · ${state.track.players.length} هوية · ${timeFmt(state.track.frames.at(-1)?.t ?? 0)}</p>` : ''}

        <hr style="margin:16px 0;border:none;border-top:1px solid #24313a">
        <h3>تتبع الكورة تلقائي</h3>
        <p class="muted small">الكشف بيمشي على ٤ أرباع في كل إطار. القياس على ٦٥ إطار حقيقية: الإطار كامل بيدّي الكورة فوق العتبة في ٣١ إطار، والأرباع بتدّي ٤٥ — التقسيم هو اللي بيفرق، مش التكبير.
        الإطار اللي الثقة فيه أقل من العتبة بيتعلّم «غير مؤكد»، واللي مفيش فيه قراءة خالص بيتسجل مفقود ومش بيتحط له مكان مخترع.</p>
        <div class="row">
          <label class="field">مدة (ث)<input id="btDur" type="number" value="3" min="1" max="20"></label>
          <label class="field">إطارات/ث<select id="btFps"><option value="2">2</option><option value="4" selected>4</option><option value="8">8</option></select></label>
          <span class="spacer"></span>
          <button class="btn small" id="btRun">تتبع الكورة</button>
          <button class="btn small danger" id="btStop" style="display:none">إيقاف</button>
        </div>
        <p class="small" id="btStatus">الكشف محتاج تحميل الموديل مرة واحدة، وبعدها بيتخزن على الجهاز.</p>
        <p class="muted small" id="btCounts"></p>
      </div>

      <div id="panel-preview" class="card" style="margin-top:10px;display:none">
        <h3>معاينة التتبع فوق الفيديو</h3>
        <p class="muted small">شغّل الفيديو وستظهر مواضع اللاعبين المتتبعة. النقاط الباهتة تعني ثقة منخفضة.</p>
        <div id="prevLegend" class="row"></div>
      </div>
    `;
  },

  mount(root) {
    videoEl = $('#vid', root);
    canvasEl = $('#calibCanvas', root);
    // Declared up here on purpose: refreshTargets() below paints through drawFrame(),
    // which reads dragIdx. While the declaration sat further down, the first paint
    // after the video's metadata arrived threw "Cannot access 'dragIdx' before
    // initialization" and the calibration overlay stayed blank.
    let dragIdx = -1;
    // Whether a real frame has been painted into the calibration canvas. readyState
    // alone is not enough: loadeddata can fire before the first paint, and the canvas
    // then stayed empty while the hint said everything was fine.
    let framePainted = false;
    // Size the analysis canvas to the video's displayed width. Points the user
    // already placed are in the old pixel grid, so they are scaled with it rather
    // than thrown away; the homography is rebuilt from the scaled corners.
    const applyAnalysisSize = () => {
      if (!canvasEl || !videoEl || !videoEl.videoWidth || !document.body.contains(canvasEl)) return;
      const w = analysisWidth();
      // #48: a saved calibration is in the pixel grid of the canvas it was drawn on.
      // Opened at another width it used to be used as-is, which put every metre off by
      // that factor while the number still looked normal. Rescale it to this grid.
      if (state.calib?.H && state.calib.canvas?.w && state.calib.canvas.w !== w) {
        const fixed = rescaleH(state.calib.H, w / state.calib.canvas.w);
        if (fixed) {
          state.calib = { ...state.calib, H: fixed, canvas: { w, h: Math.round(w * videoEl.videoHeight / videoEl.videoWidth) } };
        }
      }
      const k = canvasEl.width ? w / canvasEl.width : 1;
      if (k !== 1) {
        calibPts = calibPts.map(p => ({ x: p.x * k, y: p.y * k }));
        seeds = seeds.map(s => ({ ...s, x: s.x * k, y: s.y * k }));
      }
      canvasEl.width = w;
      canvasEl.height = Math.round(w * videoEl.videoHeight / videoEl.videoWidth);
      canvasEl._H = null;
      ctx = canvasEl.getContext('2d');
      syncOverlay(root, videoEl);
      if (calibPts.length === 4) finishCalib();
      drawFrame();
    };
    if (state.video && state.video.blob instanceof Blob) {
      const url = URL.createObjectURL(state.video.blob);
      videoEl.src = url;
      videoEl.addEventListener('loadeddata', paintWhenReady);
      videoEl.addEventListener('canplay', paintWhenReady);
      videoEl.addEventListener('loadedmetadata', async () => {
        const dur = await videoDuration(videoEl);
        applyAnalysisSize();
        window.addEventListener('resize', applyAnalysisSize);
        window.addEventListener('orientationchange', applyAnalysisSize);
        if (!$('#trTo').value) {
          if (dur > 0) $('#trTo').value = Math.floor(dur);
          else toast('لم يتمكن المتصفح من قراءة مدة الفيديو — اكتب نهاية المقطع بالثواني قبل التتبع', 'warn', 6000);
        }
        ctx = canvasEl.getContext('2d');
        drawFrame();
        paintWhenReady();
        // deep link from the analysis screens: #/video?t=12.3 jumps to that moment
        const want = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('t'));
        if (Number.isFinite(want) && want > 0 && (dur <= 0 || want < dur)) {
          try { videoEl.currentTime = want; } catch { /* seek before metadata settles */ }
          $('#tNow').textContent = timeFmt(want);
        }
      });
      videoEl.addEventListener('error', () => {
        const code = videoEl.error?.code;
        const why = code === 4
          ? 'صيغة الفيديو غير مدعومة في هذا المتصفح — جرّب MP4 (H.264) أو WebM.'
          : 'تعذر تشغيل الفيديو.';
        toast(why, 'err', 8000);
        const box = $('#vidErr', root);
        if (box) box.textContent = why;
      });
      videoEl.addEventListener('timeupdate', () => {
        $('#tNow').textContent = timeFmt(videoEl.currentTime);
        drawOverlay();
      });
    } else {
      $('#vidFile')?.addEventListener('change', async e => {
        const f = e.target.files[0];
        if (!f) return;
        if (!(await allow('video.import', 'استيراد فيديو'))) return;
        toast('جارٍ حفظ الفيديو…', 'info');
        await db.put('videos', {
          matchId: state.matchId, name: f.name, type: f.type, size: f.size,
          blob: f, addedAt: new Date().toISOString(),
        });
        await db.audit('محلل', 'استيراد فيديو', f.name);
        await loadMatch();
        toast('تم حفظ الفيديو — جارٍ بدء التحليل التلقائي', 'ok', 4000);
        // No extra taps: land on the detection screen with the auto flag set.
        location.hash = '#/detect?auto=1';
        location.reload();
      });
      return;
    }

    $('#delVid', root)?.addEventListener('click', async () => {
      if (!confirm('حذف فيديو هذه المباراة؟')) return;
      await db.del('videos', state.video.id);
      await loadMatch();
      location.reload();
    });
    $('#playPause', root)?.addEventListener('click', () => videoEl.paused ? videoEl.play() : videoEl.pause());
    $('#frameBtn', root)?.addEventListener('click', () => { drawFrame(); toast('تم التقاط الإطار', 'ok'); });
    $$('[data-panel]', root).forEach(b => b.addEventListener('click', () => {
      $$('[data-panel]', root).forEach(x => x.classList.toggle('active', x === b));
      for (const p of ['calib', 'ptrack', 'track', 'preview']) $('#panel-' + p, root).style.display = p === b.dataset.panel ? '' : 'none';
      if (b.dataset.panel === 'track' || b.dataset.panel === 'calib') { drawFrame(); updateCalibHint(); }
    }));
    // With no video loaded the calibration canvas has nothing to show, so the hint is
    // the only thing on screen that explains why.
    updateCalibHint();

    /* ---- calibration ---- */
    const targets = () => calibrationPresets(state.match.pitch).find(p => p.id === $('#preset', root).value).points;
    const refreshTargets = () => {
      presetPoints = targets();
      calibPts = [];
      $('#calibTargets', root).innerHTML = presetPoints.map((p, i) =>
        `<span class="badge" data-t="${i}">${i + 1}. ${p.name}</span>`).join('');
      $('#saveCalib', root).disabled = true;
      const undoBtn = $('#undoCalib', root); if (undoBtn) undoBtn.disabled = true;
      $('#calibMsg', root).textContent = '';
      canvasEl._H = null;
      const note = $('#calibOverlayNote', root); if (note) note.textContent = '';
      const first = $('#calibTargets', root).querySelector('[data-t="0"]'); if (first) first.classList.add('cur');
      drawFrame();
    };
    $('#preset', root)?.addEventListener('change', refreshTargets);
    refreshTargets();

    // Tapping places a point, and the same finger can drag it until it sits on
    // the right spot. A loupe in the corner shows the pixels under the point, so
    // a phone user can land on a line instead of next to it.
    const hitRadius = () => Math.max(16, canvasEl.width * 0.02);
    const localPt = e => canvasPoint(e.clientX, e.clientY, canvasEl.getBoundingClientRect(), canvasEl.width, canvasEl.height);
    const finishCalib = () => {
      for (const b of $$('[data-t]', root)) b.classList.remove('cur');
      const undo = $('#undoCalib', root); if (undo) undo.disabled = !calibPts.length;
      const note = $('#calibOverlayNote', root);
      if (calibPts.length < presetPoints.length) {
        const next = $('#calibTargets', root).querySelector(`[data-t="${calibPts.length}"]`);
        if (next) next.classList.add('cur');
        canvasEl._H = null;
        if (note) note.textContent = '';
        return;
      }
      const H = homographyDLT(calibPts, presetPoints);
      if (!H.ok) {
        $('#calibMsg', root).innerHTML = `<span style="color:var(--red)">${H.reason}</span>`;
        canvasEl._H = null; return;
      }
      const quad = quadSanity(calibPts, canvasEl.width, canvasEl.height);
      if (!quad.ok) {
        $('#calibMsg', root).innerHTML = `<span style="color:var(--red)">${quad.reason}</span>`;
        canvasEl._H = null; return;
      }
      // With exactly four points the homography passes through all of them, so the
      // residual is zero whatever you tapped. Showing "0 m" as a quality score
      // would be a number that cannot fail; the drawn pitch is the real check.
      // The paint on the frame is the one check that can fail, so the four points
      // are measured against the detected markings and nudged onto them. When the
      // frame has no markings to measure, the manual calibration stands unchanged
      // and the screen says why instead of showing a number it cannot back.
      let Huse = H, lineReport = '';
      try {
        const frameCanvas = document.createElement('canvas');
        frameCanvas.width = canvasEl.width; frameCanvas.height = canvasEl.height;
        frameCanvas.getContext('2d').drawImage(videoEl, 0, 0, frameCanvas.width, frameCanvas.height);
        const ac = autoCalibrate({
          img: frameCanvas.getContext('2d').getImageData(0, 0, frameCanvas.width, frameCanvas.height),
          corners: calibPts, targets: presetPoints, dims: state.match?.pitch || undefined,
        });
        const lineTxt = c => `<b>${c.linesHit}/${c.lines}</b> خط (${Math.round(c.coverage * 100)}٪ من ${c.hits}/${c.samples} عيّنة)`;
        if (ac.ok && ac.applied) {
          lineReport = `<br>خطوط الملعب: ${lineTxt(ac.after)} — كانت ${lineTxt(ac.before)}. النقاط اتظبطت ${ac.meanMove} بكسل في المتوسط.`;
          calibPts = ac.corners.map(p => ({ x: p.x, y: p.y }));
          Huse = { ok: true, H: ac.H, rms: H.rms };
        } else if (ac.ok) {
          lineReport = `<br>خطوط الملعب: ${lineTxt(ac.before)} — مفيش تحسين كفاية، النقاط زي ما هي.`;
        } else {
          lineReport = `<br>مش قادر أتحقق من الخطوط: ${ac.reason}. المعايرة اليدوية زي ما هي.`;
        }
      } catch (e) { lineReport = `<br>فحص الخطوط فشل: ${e.message}.`; }

      const msg = presetPoints.length === 4
        ? 'النقاط الأربعة اتحسبت. <b>مفيش رقم دقة من النقاط نفسها</b> — أربع نقاط بتعدّي من نفسها دايماً. الدليل هو الخطوط البيضاء على الصورة: لازم تنطبق على خطوط الملعب.'
        : `خطأ إعادة الإسقاط: <b>${fmt(H.rms, 2)} م</b> ${H.rms < 1 ? '— معايرة جيدة' : H.rms < 2.5 ? '— مقبولة' : '— ضعيفة، أعد النقر بدقة'}`;
      $('#calibMsg', root).innerHTML = msg + lineReport + calibFitReport();
      $('#saveCalib', root).disabled = false;
      canvasEl._H = Huse;
      drawFrame();
      if (note) note.textContent = 'الخطوط المرسومة على الصورة هي الملعب المحسوب من نقاطك. لو مش منطبقة على خطوط الملعب الحقيقية، اسحب النقاط لحد ما تنطبق — الخطأ بالأمتار لوحده مش دليل إن المعايرة صح.';
    };
    canvasEl.addEventListener('pointerdown', e => {
      if ($('#panel-calib', root).style.display === 'none') return;
      const pt = localPt(e);
      if (!pt) return;
      e.preventDefault();
      const r = hitRadius();
      let near = -1, nd = Infinity;
      calibPts.forEach((p, i) => { const d = Math.hypot(p.x - pt.x, p.y - pt.y); if (d < nd) { nd = d; near = i; } });
      if (near >= 0 && nd <= r * 1.8) dragIdx = near;
      else if (calibPts.length < presetPoints.length) {
        calibPts.push(pt); dragIdx = calibPts.length - 1;
        const badge = $(`[data-t="${dragIdx}"]`, root); if (badge) badge.classList.add('ok');
      } else return;
      try { canvasEl.setPointerCapture(e.pointerId); } catch { /* older browsers */ }
      drawFrame();
    });
    canvasEl.addEventListener('pointermove', e => {
      if (dragIdx < 0) return;
      const pt = localPt(e);
      if (!pt) return;
      e.preventDefault();
      calibPts[dragIdx] = pt;
      drawFrame();
    });
    const endDrag = () => { if (dragIdx < 0) return; dragIdx = -1; finishCalib(); drawFrame(); };
    canvasEl.addEventListener('pointerup', endDrag);
    canvasEl.addEventListener('pointercancel', endDrag);
    $('#undoCalib', root)?.addEventListener('click', () => {
      calibPts.pop();
      $$('[data-t]', root).forEach((b, i) => b.classList.toggle('ok', i < calibPts.length));
      finishCalib(); drawFrame();
    });

    $('#resetCalib', root)?.addEventListener('click', refreshTargets);
    $('#saveCalib', root)?.addEventListener('click', async () => {
      const H = canvasEl._H;
      if (!H?.ok) return;
      // #48: keyed by match + the canvas width it was drawn on. With no id every save
      // added a row, and the load took the first one, so a second save could keep
      // handing back the older homography — drawn on another pixel grid.
      const w = canvasEl.width, h = canvasEl.height;
      await db.put('calibrations', {
        id: `cal:${state.matchId}:${w}`,
        matchId: state.matchId, H: H.H, rms: H.rms, imagePoints: calibPts,
        canvas: { w, h },
        pitchPoints: presetPoints.map(p => ({ x: p.x, y: p.y })), preset: $('#preset', root).value,
        createdAt: new Date().toISOString(),
      });
      await loadMatch();
      toast('تم حفظ المعايرة', 'ok');
      location.reload();
    });

    /* ---- tracking ---- */
    const seedListEl = $('#seedList', root);
    const renderSeeds = () => {
      $('#seedCount', root).textContent = seeds.length + ' هوية';
      seedListEl.innerHTML = seeds.map((s, i) => `
        <div class="item" style="cursor:default">
          <div class="row"><span class="badge ${s.team === 'A' ? 'ok' : 'blue'}">${s.team === 'A' ? 'فريقنا' : 'الخصم'}</span>
            <strong>${s.label}</strong>${s.kind === 'ball' ? '<span class="badge warn">كرة</span>' : ''}</div>
          <div class="row">
            <select data-team="${s.id}" style="width:auto">${['A', 'B'].map(t => `<option value="${t}" ${s.team === t ? 'selected' : ''}>${t === 'A' ? 'فريقنا' : 'الخصم'}</option>`).join('')}</select>
            <select data-player="${s.id}" style="width:auto"><option value="">— لاعب —</option>
              ${state.players.map(p => `<option value="${p.id}" ${s.playerId === p.id ? 'selected' : ''}>${p.name}</option>`).join('')}</select>
            <button class="link" data-del="${s.id}" style="color:var(--red)">حذف</button>
          </div>
        </div>`).join('');
      $$('[data-team]', seedListEl).forEach(sel => sel.addEventListener('change', e => {
        const s = seeds.find(x => x.id === sel.dataset.team); s.team = e.target.value; drawFrame();
      }));
      $$('[data-player]', seedListEl).forEach(sel => sel.addEventListener('change', e => {
        const s = seeds.find(x => x.id === sel.dataset.player); s.playerId = e.target.value || null;
      }));
      $$('[data-del]', seedListEl).forEach(b => b.addEventListener('click', () => {
        seeds = seeds.filter(x => x.id !== b.dataset.del); renderSeeds(); drawFrame();
      }));
    };

    // seed by tapping the frame
    const onSeedClick = e => {
      const src = e.currentTarget;
      if (!src || !src.getBoundingClientRect) return;
      if ($('#panel-track', root).style.display === 'none') return;
      if (calibPts.length && calibPts.length < presetPoints.length) return;
      const pt = canvasPoint(e.clientX, e.clientY, src.getBoundingClientRect(), canvasEl.width, canvasEl.height);
      if (!pt) return;
      const { x, y } = pt;
      const kind = $('#seedBall', root)?.checked ? 'ball' : 'player';
      const s = {
        id: 'tr' + Math.random().toString(36).slice(2, 8),
        label: kind === 'ball' ? 'الكرة' : '#' + (seeds.filter(v => v.kind !== 'ball').length + 1),
        team: 'A', playerId: null, x, y, kind,
      };
      seeds.push(s);
      renderSeeds();
      drawFrame();
    };
    canvasEl.addEventListener('click', onSeedClick);
    $('#seedCanvas', root)?.addEventListener('click', onSeedClick);

    $('#clearSeeds', root)?.addEventListener('click', () => { seeds = []; renderSeeds(); drawFrame(); });

    $('#seedFromDetect', root)?.addEventListener('click', async () => {
      const rows = await db.byIndex('detections', 'matchId', state.matchId);
      const det = rows.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
      if (!det?.frames?.length) {
        toast('مفيش كشف محفوظ — شغّل شاشة «الكشف الذكي» الأول', 'warn', 6000);
        return;
      }
      const from = Number($('#trFrom', root).value) || 0;
      let best = null, bd = Infinity;
      for (const f of det.frames) { const d = Math.abs(f.t - from); if (d < bd) { bd = d; best = f; } }
      if (!best) { toast('نتيجة الكشف فاضية', 'warn'); return; }
      const srcW = det.video?.w || videoEl.videoWidth || canvasEl.width;
      const k = canvasEl.width / srcW;
      const cands = best.boxes
        .filter(b => b.c === 0 && b.h * k >= 18)
        .sort((a, b) => (b.w * b.h) - (a.w * a.h))
        .slice(0, 22);
      if (!cands.length) { toast('الكشف ملقاش لاعبين كبار كفاية في الإطار ده', 'warn', 6000); return; }
      await seek(videoEl, best.t);
      seeds = [];
      for (const b of cands) {
        seeds.push({
          id: 'tr' + Math.random().toString(36).slice(2, 8),
          label: '#' + (seeds.length + 1), team: 'A', playerId: null,
          x: Math.round((b.x + b.w / 2) * k), y: Math.round((b.y + b.h / 2) * k), kind: 'player',
          conf: b.s,
        });
      }
      renderSeeds(); drawFrame();
      toast(`أُضيف ${seeds.length} لاعب من الكشف عند ${timeFmt(best.t)} — راجع الهويات وعدّل الفرق`, 'ok', 6000);
    });

    $('#autoSeed', root)?.addEventListener('click', async () => {
      if (!seedFrameImage) { toast('التقط الإطار أولًا', 'warn'); return; }
      const t = videoEl.currentTime;
      await seek(videoEl, Math.min(videoEl.duration - 0.05, t + 0.6));
      const img2 = grabGray();
      await seek(videoEl, t);
      const cands = motionCandidates(img2, seedFrameImage, { threshold: 26, minArea: 120, maxCandidates: 24 });
      if (!cands.length) { toast('لم أجد حركة كافية — حرّك الإطار الزمني أو انقر يدويًا', 'warn'); return; }
      for (const c of cands) {
        seeds.push({ id: 'tr' + Math.random().toString(36).slice(2, 8), label: '#' + (seeds.length + 1), team: 'A', playerId: null, x: c.x, y: c.y, kind: 'player', conf: c.conf });
      }
      renderSeeds(); drawFrame();
      toast(`أُضيفت ${cands.length} هوية مقترحة من الحركة — احذف ما ليس لاعبًا`, 'ok', 5000);
    });

    $('#autoTeam', root)?.addEventListener('click', () => {
      if (!seedFrameImage) { toast('التقط الإطار أولًا', 'warn'); return; }
      const fake = seeds.filter(s => s.kind !== 'ball').map(s => {
        const t = new Tracker();
        const k = kitSample({ data: seedFrameImage.rgba, width: seedFrameImage.width, height: seedFrameImage.height }, s.x, s.y, 26);
        return { kit: k, team: null, id: s.id };
      });
      const res = assignTeams(fake);
      if (!res.ok) { toast(res.reason ?? 'تعذر تصنيف الفرق', 'warn'); return; }
      for (const f of fake) { const s = seeds.find(x => x.id === f.id); if (s) s.team = f.team ?? 'A'; }
      renderSeeds(); drawFrame();
      toast(`صُنّفت الفرق من الألوان (${res.a} / ${res.b}) — راجعها وعدّل إن لزم`, 'ok', 5000);
    });

    $('#runTrack', root)?.addEventListener('click', async () => {
      if (!seeds.length) { toast('أضف هوية لاعب واحدة على الأقل', 'warn'); return; }
      const fps = Number($('#trFps', root).value);
      const from = Number($('#trFrom', root).value) || 0;
      const to = Number($('#trTo', root).value) || await videoDuration(videoEl);
      if (!(to > from)) {
        toast('مدة الفيديو غير معروفة — اكتب نهاية المقطع بالثواني ثم شغّل التتبع', 'err', 6000);
        return;
      }
      const total = Math.floor((to - from) * fps);
      if (total > 3000) { toast('المقطع طويل جدًا لهذه المعالجة — قلّل المدة أو معدل الإطارات', 'err'); return; }
      running = true; cancelRun = false;
      $('#runTrack', root).disabled = true;
      $('#stopTrack', root).style.display = '';
      await runTracking({ fps, from, to, total, root });
    });
    $('#stopTrack', root)?.addEventListener('click', () => { cancelRun = true; });

    // Coverage check: run the real detector on spread frames and report what it
    // found. It says nothing about positional accuracy - that needs labelled
    // ground truth - and the wording on screen keeps that distinction.
    $('#qcheck', root)?.addEventListener('click', async () => {
      const line = $('#qLine', root), btn = $('#qcheck', root);
      if (!line || !btn) return;
      btn.disabled = true;
      line.textContent = 'بيحمّل الموديل ويفحص ١٢ إطار… (أول مرة بينزّل الموديل مرة واحدة)';
      try {
        const det = new Detector({ size: 640 });
        await det.load(p => { line.textContent = `بيحمّل الموديل… ${Math.round((p.pct ?? 0) * 100)}%`; });
        const dur = await videoDuration(videoEl);
        const n = 12, samples = [];
        for (let i = 0; i < n; i++) {
          const t = dur ? (dur * i) / n : 0;
          await seek(videoEl, t);
          const r = await det.detect(videoEl);
          samples.push({ t, persons: r.boxes.filter(b => b.cls === 0).length, ball: r.boxes.some(b => b.cls === 32), ms: r.ms });
          line.textContent = `بيفحص… ${i + 1} من ${n}`;
        }
        const q = qualityFromSamples(samples);
        line.textContent = qualityText(q);
        const badge = $('#qBadge', root);
        if (badge) {
          badge.style.display = '';
          badge.textContent = q.verdict === 'good' ? 'مناسب' : q.verdict === 'partial' ? 'جزئي' : 'مش كفاية';
        }
        state.qcheck = q;
      } catch (e) {
        line.textContent = `فحص الجودة فشل: ${e.message}`;
      } finally {
        btn.disabled = false;
      }
    });

    /* ---- preview ---- */
    if (state.track) {
      const camEl0 = $('#camLine', root);
      if (camEl0 && state.track.cam) camEl0.innerHTML = camSummaryHTML(state.track.cam);
      const legend = $('#prevLegend', root);
      if (legend) {
        legend.innerHTML = state.track.players.map(p => `<span class="badge ${p.team === 'A' ? 'ok' : 'blue'}">${p.label} — ${p.team === 'A' ? 'فريقنا' : 'الخصم'}</span>`).join('');
      }
    }

    /* ---- helpers ---- */
    // The projected model on the frame is the check the analyst can trust. An
    // automatic "agreement" percentage was tried and rejected: on a calibration
    // that visibly sits on the paint it scored 13%, so that number would have told
    // users their correct calibration was wrong. Nothing here reports it.
    function calibFitReport() {
      return '';
    }

    // Project the pitch model through the inverse homography so it lands on the
    // frame. If the markings line up, the calibration is right; if they float off
    // the paint, the points are wrong no matter what the metre error says.
    function drawPitchFit() {
      const inv = invert3(canvasEl._H.H);
      if (!inv) return;
      const dims = state.match?.pitch || { length: 105, width: 68 };
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 2;
      ctx.shadowColor = 'rgba(0,0,0,0.7)'; ctx.shadowBlur = 3;
      for (const poly of pitchModelPolylines(dims)) {
        ctx.beginPath();
        let started = false;
        for (const [px, py] of poly) {
          const p = applyH(inv, { x: px, y: py });
          if (!p || !isFinite(p.x) || !isFinite(p.y) || Math.abs(p.x) > 20000 || Math.abs(p.y) > 20000) { started = false; continue; }
          if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // Magnified view of the pixels under the point being dragged.
    function drawLoupe() {
      const p = calibPts[dragIdx];
      if (!p) return;
      const R = 72, Z = 4;
      const cx = canvasEl.width - R - 16, cy = R + 16;
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
      ctx.fillStyle = '#000'; ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
      try {
        const sx = videoEl.videoWidth / canvasEl.width, sy = videoEl.videoHeight / canvasEl.height;
        ctx.drawImage(videoEl,
          (p.x - R / Z) * sx, (p.y - R / Z) * sy, ((R * 2) / Z) * sx, ((R * 2) / Z) * sy,
          cx - R, cy - R, R * 2, R * 2);
      } catch { /* frame not ready */ }
      ctx.restore();
      ctx.save();
      ctx.strokeStyle = '#39d98a'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy); ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('نقطة ' + (dragIdx + 1) + ' — ' + (presetPoints[dragIdx]?.name ?? ''), cx, cy + R + 16);
      ctx.restore();
    }

    // The calibration canvas used to stay blank until «التقاط الإطار» was pressed: the
    // only paint ran on loadedmetadata, before the first frame was decodable, and
    // nothing repainted after it. On a phone that reads as a broken screen — the
    // instructions say "tap the image" and the image is empty. Now the frame is painted
    // as soon as one exists, and when none does the hint says what to press.
    function updateCalibHint() {
      const h = $('#calibHint', root);
      if (!h) return;
      h.hidden = !!(framePainted && videoEl && videoEl.readyState >= 2);
    }

    // Painting straight from an event handler can land before the video's first frame
    // is decodable, and a canvas resize clears whatever was there. Waiting one frame
    // means the pixels are actually ready when the draw happens.
    const paintWhenReady = () => requestAnimationFrame(() => { drawFrame(); updateCalibHint(); });

    async function drawFrame() {
      if (!ctx && canvasEl) ctx = canvasEl.getContext('2d');
      if (!ctx) return;
      try { ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height); framePainted = true; } catch { /* frame not ready */ }
      seedFrameImage = grabGray();
      // calibration points
      calibPts.forEach((p, i) => {
        ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(57,217,138,.9)'; ctx.fill();
        ctx.fillStyle = '#04120b'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(String(i + 1), p.x, p.y);
      });
      // the pitch model projected through the calibration points
      if (canvasEl._H?.ok) drawPitchFit();
      if (dragIdx >= 0) drawLoupe();
      // keep the tracking panel's frame in sync so players can be tapped there
      const sc = $('#seedCanvas', root);
      if (sc) {
        try {
          const sctx = sc.getContext('2d');
          sctx.drawImage(canvasEl, 0, 0, sc.width, sc.height);
          for (const sd of seeds) {
            const k = sc.width / canvasEl.width;
            sctx.beginPath(); sctx.arc(sd.x * k, sd.y * k, 9, 0, Math.PI * 2);
            sctx.strokeStyle = sd.team === 'A' ? '#39d98a' : '#4aa8ff'; sctx.lineWidth = 2; sctx.stroke();
            sctx.fillStyle = '#fff'; sctx.font = '10px sans-serif'; sctx.textAlign = 'center';
            sctx.fillText(sd.label, sd.x * k, sd.y * k - 12);
          }
        } catch { /* canvas not ready */ }
      }
      // seeds
      for (const s of seeds) {
        ctx.beginPath(); ctx.arc(s.x, s.y, 9, 0, Math.PI * 2);
        ctx.strokeStyle = s.team === 'A' ? '#39d98a' : '#4aa8ff'; ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = '#fff'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(s.label, s.x, s.y - 12);
      }
    }

    function grabGray() {
      if (!ctx) return null;
      const w = canvasEl.width, h = canvasEl.height;
      const img = ctx.getImageData(0, 0, w, h);
      const g = toGray(img);
      return { gray: g.gray, rgba: img.data, width: w, height: h };
    }

    /* ---- tap a player on the video and follow him ---- */
    let ptRun = null;
    // The last run's per-frame boxes, so the overlay can follow the video after
    // the run instead of freezing on its last frame while the video plays on.
    let ptSteps = null, ptT0 = 0, ptFps = 12, ptKx = 1, ptKy = 1;
    // #42: the frame the run actually ended on, kept as pixels. The overlay used to be painted
    // only from the video's playhead, and the playhead is parked past the last tracked frame
    // after a run, so a finished run showed an empty canvas until the analyst scrubbed. The
    // snapshot needs no seek: it is the frame the trail belongs to.
    let ptSnap = null;
    // While the snapshot is on screen, the playhead must not wipe it: a late timeupdate from the
    // run's last seek cleared the canvas and the finished run looked empty again.
    let ptFrozen = false;
    // #44: re-pointing by hand. After a run that lost frames, the analyst taps the
    // player again and the run continues on the SAME identity, so the gap stays a
    // gap instead of starting a second player path that has to be read separately.
    let ptLastPid = null;
    let ptContinue = false;
    const ptSnapCv = document.createElement('canvas');
    // #35: the centre line in video pixels, kept so it can be repainted every
    // time the overlay is cleared (the video's timeupdate wipes the canvas).
    let ptRibbon = null;
    const ptStatus = (msg, kind) => {
      const n = $('#ptStatus', root); if (!n) return;
      // #46: the same message twice looked like a dead screen — the text did not move,
      // so a second tap on the same wrong spot read as "nothing happened". A repeat
      // blinks once, which is the visible proof that the tap landed.
      const same = n.textContent === msg;
      n.textContent = msg;
      n.style.color = kind === 'bad' ? '#ff8a80' : (kind === 'ok' ? '#3ddc97' : '');
      if (same) {
        n.style.transition = 'none'; n.style.opacity = '0.25';
        requestAnimationFrame(() => { n.style.transition = 'opacity .25s'; n.style.opacity = '1'; });
      }
    };
    async function frameRGBA(t) {
      // #46: a seek that never fired its event hung this await, and a hung run left
      // ptRun set for the rest of the session. Bounded, so the loop always moves on.
      if (t != null) await Promise.race([seek(videoEl, t), new Promise(r => setTimeout(r, 3000))]);
      ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
      const img = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height);
      return { rgba: img.data, w: canvasEl.width, h: canvasEl.height };
    }
    async function pickAndTrack(px, py) {
      if (ptRun) return;
      ptFrozen = false;
      // #41: `cancelRun` is set when this screen unmounts and was only cleared by the
      // seed-based tracking button. Come back to the screen, tap a player, and the loop
      // broke on its first frame: "اتتبع 0.0 ثانية · واثق 0 إطار" and no reason why.
      cancelRun = false;
      if (!ctx) { ptStatus('الفيديو لسه مش جاهز.', 'bad'); return; }
      const fps = Number($('#ptFps', root)?.value) || 12;
      const dur = Math.max(2, Math.min(20, Number($('#ptDur', root)?.value) || 6));
      const t0 = videoEl.currentTime;
      const f0 = await frameRGBA(t0);
      // The tap arrives in the video's own pixels; the frame the tracker works on
      // may be a different size (the capture canvas is bigger), so scale it here.
      // Without this the box sits at two-thirds of the real position.
      const vw0 = videoEl.videoWidth || f0.w, vh0 = videoEl.videoHeight || f0.h;
      px = px * (f0.w / vw0); py = py * (f0.h / vh0);
      const boxH = Math.max(8, Math.round(f0.h * 0.08));
      const boxW = Math.max(4, Math.round(boxH * 0.5));
      let box = { x: Math.round(px - boxW / 2), y: Math.round(py - boxH / 2), w: boxW, h: boxH };
      const key = colorKey(f0.rgba, f0.w, f0.h, box);
      if (!key || key.samples < 20) { ptStatus('مفيش لون قميص واضح تحت النقرة — دوس على نص اللاعب.', 'bad'); return; }
      // A tap on the grass or the crowd gives a colour that covers a big slice of
      // the frame, and tracking it follows the pitch instead of a player. Say so
      // instead of reporting a lost player who was never picked up.
      const cover = keyCoverage(f0.rgba, f0.w, f0.h, key);
      if (cover > 0.04) {
        ptStatus(`النقطة دي على ${cover > 0.12 ? 'الخلفية' : 'أرض الملعب'} مش على لاعب (اللون ده مغطي ${(cover * 100).toFixed(0)}٪ من الصورة) — دوس على جسم اللاعب نفسه.`, 'bad');
        return;
      }
      const m0 = colorMask(f0.rgba, f0.w, f0.h, key);
      const ext0 = blobExtent(m0, f0.w, f0.h, box);
      if (ext0 && ext0.h >= 8) box = { x: ext0.x, y: ext0.y, w: ext0.w, h: ext0.h };
      let c0 = 0;
      for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) if (m0[y * f0.w + x]) c0++;
      const refScore = c0 / (box.w * box.h);
      const H = state.calib?.H ?? null;
      // #47: tapping four corners is not a calibration until it is saved, and a run with
      // no saved H silently loses the metres. Say it once, where the run starts.
      if (!H && calibPts.length === 4) toast('المعايرة مش متحفظة — دوس «حفظ المعايرة» عشان المسافة تتحسب بالمتر', 'warn', 4000);
      const ov = syncOverlay(root, videoEl);
      const oc = ov?.getContext('2d');
      const kx = ov ? ov.width / f0.w : 1, ky = ov ? ov.height / f0.h : 1;
      // Green = held with a confident match, amber = the box is a guess (the
      // player was just re-found, so a swap between team-mates is possible),
      // red = lost. The analyst has to be able to see which is which.
      let trail = [];
      const drawBox = (b, state) => {
        if (!oc) return;
        oc.clearRect(0, 0, ov.width, ov.height);
        // The path he actually covered, drawn under the box. Lost frames are not
        // in it, so the line never crosses a gap the tracker did not see.
        if (trail.length > 1) {
          oc.strokeStyle = 'rgba(61,220,151,0.55)'; oc.lineWidth = 2; oc.beginPath();
          trail.forEach((p, i) => { const X = p[0] * kx, Y = p[1] * ky; if (i === 0) oc.moveTo(X, Y); else oc.lineTo(X, Y); });
          oc.stroke();
          drawTrailArrows(oc, trail, kx, ky);
        }
        oc.strokeStyle = state === 'lost' ? '#ff5252' : (state === 'unsure' ? '#f0b429' : '#3ddc97');
        oc.lineWidth = 2;
        oc.strokeRect(b.x * kx, b.y * ky, b.w * kx, b.h * ky);
        if (state === 'unsure') {
          oc.fillStyle = '#f0b429'; oc.font = '11px sans-serif'; oc.textAlign = 'center';
          oc.fillText('غير مؤكد', b.x * kx + (b.w * kx) / 2, b.y * ky - 4);
        }
      };
      ptRun = { stop: false };
      const total = Math.round(dur * fps);
      // The loop itself lives in core/trackrun.js so the offline harness can run
      // exactly the same code over the same clip and its numbers mean something.
      const run = createRun({ key, box, refScore, extent: ext0, frame0: f0, fps, dur, calibH: H });
      trail = run.trail;
      const stopBtn = $('#ptStop', root); if (stopBtn) stopBtn.style.display = '';
      ptStatus(`بيتتبع… 0 من ${total} إطار`);
      // #46: nothing cleared ptRun when the run threw or when one of its seeks never
      // fired. A stuck ptRun then made every later tap on the video return without a
      // word, which reads as a dead screen. The flag is cleared in finally, always.
      try {
      while (!run.done) {
        if (ptRun.stop || cancelRun) break;
        const f = await frameRGBA(t0 + run.i / fps);
        const ev = stepRun(run, f);
        if (!ev.done) ptSnap = new ImageData(new Uint8ClampedArray(f.rgba), f.w, f.h);
        if (ev.draw) drawBox(ev.draw.box, ev.draw.state);
        if (ev.notice === 'suspect') ptStatus('اشتباه تبديل هوية: اللاعب اللي اتلقى ورا اتجاه الجري — الإطارات الجاية متأشرة كغير مؤكدة.', 'bad');
        const p = ev.progress;
        ptStatus(`بيتتبع… ${p.i} من ${p.total} إطار · واثق ${p.conf} · ضاع ${p.lost} · غير مؤكد ${p.unsure}`
          + (p.reacq ? ` · رجعته ${p.reacq} مرة` : ''));
        // #36: one breath per frame, so the stop button and the video controls stay usable.
        await new Promise(r => setTimeout(r, 0));
      }
      const fin = finishRun(run);
      const { steps, conf, lost, unsure, reacq, firstLost } = fin;
      const firstLostT = firstLost == null ? null : (t0 + firstLost / fps).toFixed(2);
      const dist = H ? trackMetres(steps, H, { fps }) : { metres: null, frames: 0, gaps: 0, uncertain: unsure, uncertainSeconds: null, reason: 'no-calibration' };
      const metres = dist.metres == null
        ? (dist.reason === 'too-few-frames' ? 'مش محسوبة (إطارات قليلة)' : 'مش محسوبة (محتاج معايرة الملعب)')
        : `${fmt(dist.metres, 1)} م`
          + (dist.gaps ? ` · ${dist.gaps} فجوة مش محسوبة` : '')
          + (dist.uncertainSeconds ? ` · ${fmt(dist.uncertainSeconds, 1)} ثانية غير مؤكدة` : '');
      // Straightness of the path, shown so nobody reads a hop between two men in
      // the same kit as movement. Over 2.5 the path is called unreliable in words,
      // not just in a number.
      const ps = pathStats(steps);
      const pathTxt = ps.ratio == null ? ''
        : ` · المسار ${ps.ratio}× إزاحته` + (ps.ratio > 2.5 ? ' — مسار غير موثوق' : '');
      // Write the run into the match track first, so the tactical screens and
      // the centre line below work from this run and not from an older one.
      let merged = null;
      if (H && steps?.length) {
        const known = (state.track?.players ?? []).find(p => p.id === ptLastPid);
        const continuing = !!(ptContinue && known);
        const pid = continuing ? ptLastPid : 'trk' + ((state.track?.players?.length ?? 0) + 1);
        merged = mergeRun(state.track?.frames ?? [], steps, {
          t0, fps, H, pid, team: known?.team ?? 'A',
          label: continuing ? known.label : `تتبع ${(state.track?.players?.length ?? 0) + 1}`,
        });
        if (merged.ok) {
          state.track = {
            ...(state.track ?? {}),
            players: [...(state.track?.players ?? []).filter(p => p.id !== pid), merged.player],
            frames: merged.frames,
            canvas: { w: ov?.width ?? f0.w, h: ov?.height ?? f0.h },
            fps,
          };
          // #56: the manual run used to live in memory only, so a reload threw away the
          // analyst's work. It is saved now, under its own key and marked `kind: 'manual'`,
          // so it never overwrites the detector's track for the same match.
          try {
            const canvasW = ov?.width ?? f0.w, canvasH = ov?.height ?? f0.h;
            await db.put('tracks', {
              id: `track:manual:${state.matchId}:${canvasW}`,
              kind: 'manual',
              matchId: state.matchId,
              fps,
              players: [...(state.track?.players ?? []).filter(p => p.id !== pid), merged.player],
              frames: merged.frames,
              canvas: { w: canvasW, h: canvasH },
              cam: { frames: 0, compensated: 0, meanMag: 0, maxMag: 0 },
              calibRms: state.calib?.rms ?? null,
              createdAt: new Date().toISOString(),
            });
            state.trackKinds = ['manual'];
          } catch (err) { ptStatus('التتبع اتحسب بس الحفظ فشل: ' + (err?.message || err), 'bad'); }
          await recompute();
          ptLastPid = pid;
        }
      }
      ptContinue = false;
      // #47: this button used to appear only after a run that had a saved calibration,
      // so a screen with four tapped corners and no button read as broken. It is on the
      // screen from the start now, and it names what is missing when it is pressed.
      // #35: the team's centre line over the clip, drawn on the video itself.
      const cl = centreLine(state.shape?.series ?? []);
      let ribbonTxt = '';
      ptRibbon = null;
      if (oc && cl.ok) {
        const rb = ribbonSegments(cl.samples, H);
        if (rb.ok) {
          const Hinv = invert3(H);
          const centres = [];
          if (Hinv) {
            cl.samples.forEach((s2) => {
              const p = applyH(Hinv, { x: s2.x, y: (s2.yMin + s2.yMax) / 2 });
              if (p) centres.push({ x: p.x, y: p.y });
            });
          }
          ptRibbon = { segments: rb.segments, centres };
          drawRibbon(oc, kx, ky);
          ribbonTxt = ` · خط التمركز اترسم على الفيديو من ${cl.n} إطار (اتحرك ${cl.spread} م على العمق)`
            + (merged?.ok ? ` · اتضاف للتتبع ${merged.added} إطار` : '');
        } else ribbonTxt = ` · خط التمركز: ${rb.reason}`;
      } else if (!cl.ok) ribbonTxt = ` · ${cl.reason}`;
      ptStatus(`اتتبع ${(conf / fps).toFixed(1)} ثانية · واثق ${conf} إطار · ضاع ${lost} إطار`
        + (firstLostT ? ` · أول فقد عند الثانية ${firstLostT}` : ' · مفيش فقد')
        + ` · المسافة ${metres}`
        + pathTxt
        + ribbonTxt
        + (reacq ? ` · لقيت الهوية تاني ${reacq} مرة بعد ما ضاعت` : ''),
        (lost > conf || (dist.uncertainSeconds ?? 0) >= 0.5 || (ps.ratio ?? 0) > 2.5) ? 'bad' : 'ok');
      if (stopBtn) stopBtn.style.display = 'none';
      ptSteps = steps; ptT0 = t0; ptFps = fps; ptKx = kx; ptKy = ky;
      if (oc) drawFrameStrip(oc, steps, ov.width, ov.height);
      // #42: the run ends on the last frame and no timeupdate follows, so the trail and its
      // arrows stayed off the screen until the analyst moved the video. The canvas was empty
      // (0 non-transparent pixels) right after a run of 70 tracked frames. Draw it here, and
      // only after ptRun is cleared: redrawAtTime() refuses to paint while a run is live.
      ptRun = null;
      // #42: draw the frozen last tracked frame with the whole path on it, instead of asking the
      // video's playhead to land somewhere it will not (the webm seek snapped to 6.99 s when the
      // last tracked frame was 5.92 s). The snapshot is the frame the run ended on, so the trail
      // sits on the right picture and a finished run is never an empty canvas.
      drawTrailSnapshot();
      } catch (err) {
        ptStatus('التتبع اتوقف: ' + (err?.message || err), 'bad');
      } finally {
        ptRun = null;
        if (stopBtn) stopBtn.style.display = 'none';
      }
    }
    videoEl?.addEventListener('pointerdown', (e) => {
      // #46: every early return here used to be silent, so a tap that could not
      // start a run looked exactly like a dead screen. Each one says why now.
      if (ptRun) {
        // #46: the running loop rewrites #ptStatus on every frame, so a status line
        // alone is gone before the analyst can read it. The toast sits above the loop.
        const why = 'فيه تتبع شغال دلوقتي — استنى يخلص أو دوس «إيقاف».';
        ptStatus(why, 'bad'); toast(why, 'warn', 4000);
        return;
      }
      if (!canvasEl || !canvasEl.width) { ptStatus('الفيديو لسه مش جاهز للتحليل — استنى ثانية وجرب تاني.', 'bad'); return; }
      const pt = videoPoint(e.clientX, e.clientY, videoEl.getBoundingClientRect(),
        videoEl.videoWidth, videoEl.videoHeight, videoEl.videoWidth, videoEl.videoHeight);
      if (!pt) { ptStatus('النقرة كانت بره صورة الفيديو.', 'bad'); return; }
      pickAndTrack(pt.x, pt.y).catch(err => { ptStatus('التتبع اتوقف: ' + err.message, 'bad'); ptRun = null; });
    });
    $('#ptStop', root)?.addEventListener('click', () => { if (ptRun) ptRun.stop = true; });
    $('#ptContinue', root)?.addEventListener('click', async () => {
      if (ptRun) {
        const why = 'فيه تتبع شغال دلوقتي — استنى يخلص أو دوس «إيقاف».';
        ptStatus(why, 'bad'); toast(why, 'warn', 4000); return;
      }
      // #47: two things can be missing here, and each one is named instead of the
      // button doing nothing.
      if (!state.calib?.H) {
        ptStatus('محتاج معايرة محفوظة الأول: عاير ٤ أركان، وبعدها دوس «حفظ المعايرة». بعد كده الزرار ده بيكمّل المسار على نفس اللاعب.', 'bad');
        return;
      }
      const lastPid = ptLastPid || (state.track?.players ?? []).at(-1)?.id || null;
      if (!lastPid) {
        ptStatus('لسه مفيش مسار: دوس على اللاعب في الفيديو. بعد أول تتبع، الزرار ده بيكمّل عليه بنفس الهوية.', 'bad');
        return;
      }
      ptLastPid = lastPid;
      ptContinue = true;
      // Land on the first frame after the last one that was tracked, so the new tap
      // starts where the identity was lost instead of an arbitrary place.
      const lastT = state.track?.frames?.filter(f => ptLastPid && f.pos?.[ptLastPid]).at(-1)?.t;
      if (Number.isFinite(lastT)) {
        const fps2 = Number($('#ptFps', root)?.value) || 12;
        try { await seek(videoEl, lastT + 1 / fps2); } catch { /* keep the current frame */ }
      }
      ptStatus('دوس على نفس اللاعب في الإطار ده — المسار هيكمّل بنفس الهوية، والفجوة اللي فاتت هتفضل مش محسوبة.');
    });

    // Follow the video: at any moment inside the run, draw the box and the path
    // up to that moment. Outside the run nothing is drawn, so a box can never sit
    // over a frame it does not belong to.
    // The centre line lives in video pixels and is repainted here, otherwise the
    // clearRect above wipes it the moment the video's time moves.
    function drawRibbon(oc3, kx = ptKx, ky = ptKy) {
      if (!ptRibbon || !oc3) return;
      oc3.save();
      oc3.lineWidth = 2; oc3.strokeStyle = 'rgba(255,196,61,0.8)';
      for (const sg of ptRibbon.segments) {
        oc3.beginPath(); oc3.moveTo(sg.x1 * kx, sg.y1 * ky); oc3.lineTo(sg.x2 * kx, sg.y2 * ky); oc3.stroke();
      }
      if (ptRibbon.centres.length > 1) {
        oc3.beginPath(); oc3.strokeStyle = 'rgba(255,196,61,0.4)'; oc3.lineWidth = 1;
        ptRibbon.centres.forEach((p, i) => {
          const X = p.x * kx, Y = p.y * ky;
          if (i) oc3.lineTo(X, Y); else oc3.moveTo(X, Y);
        });
        oc3.stroke();
      }
      oc3.restore();
    }
    // Draw the frozen last tracked frame and the whole path on top of it. No playhead, no seek.
    function drawTrailSnapshot() {
      const ov = syncOverlay(root, videoEl);
      if (!ov) return 0;
      const c = ov.getContext('2d');
      // The analysis canvas already holds the last frame the loop drew (frameRGBA draws into it
      // every frame), so the snapshot is taken from there and never from the video's playhead.
      c.clearRect(0, 0, ov.width, ov.height);
      if (canvasEl && canvasEl.width && canvasEl.height) c.drawImage(canvasEl, 0, 0, ov.width, ov.height);
      ptFrozen = true;
      drawRibbon(c);
      if (!ptSteps) return 0;
      const pts = ptSteps.filter(x => !x.lost && x.w > 0).map(x => [x.x + x.w / 2, x.y + x.h / 2]);
      if (pts.length > 1) {
        c.strokeStyle = 'rgba(61,220,151,0.55)'; c.lineWidth = 2; c.beginPath();
        pts.forEach((p, k) => { const X = p[0] * ptKx, Y = p[1] * ptKy; if (k === 0) c.moveTo(X, Y); else c.lineTo(X, Y); });
        c.stroke();
        drawTrailArrows(c, pts, ptKx, ptKy);
      }
      drawFrameStrip(c, ptSteps, ov.width, ov.height);
      const last = [...ptSteps].reverse().find(x => x.w > 0);
      if (last) {
        c.strokeStyle = last.lost ? '#ff5252' : (last.unsure ? '#f0b429' : '#3ddc97');
        c.lineWidth = 2;
        c.strokeRect(last.x * ptKx, last.y * ptKy, last.w * ptKx, last.h * ptKy);
      }
      return pts.length;
    }
    const redrawAtTime = () => {
      const ov = syncOverlay(root, videoEl);
      if (!ov) return;
      if (ptFrozen) { drawTrailSnapshot(); return; }
      const oc2 = ov.getContext('2d');
      oc2.clearRect(0, 0, ov.width, ov.height);
      drawRibbon(oc2);
      if (!ptSteps || ptRun) return;
      const i = Math.round((videoEl.currentTime - ptT0) * ptFps) - 1;
      if (i < 0 || i >= ptSteps.length) return;
      const pts = ptSteps.slice(0, i + 1).filter(x => !x.lost && x.w > 0)
        .map(x => [x.x + x.w / 2, x.y + x.h / 2]);
      if (pts.length > 1) {
        oc2.strokeStyle = 'rgba(61,220,151,0.55)'; oc2.lineWidth = 2; oc2.beginPath();
        pts.forEach((p, k) => { const X = p[0] * ptKx, Y = p[1] * ptKy; if (k === 0) oc2.moveTo(X, Y); else oc2.lineTo(X, Y); });
        oc2.stroke();
        drawTrailArrows(oc2, pts, ptKx, ptKy);
      }
      drawFrameStrip(oc2, ptSteps, ov.width, ov.height);
      const st = ptSteps[i];
      if (!st || !st.w) return;
      oc2.strokeStyle = st.lost ? '#ff5252' : (st.unsure ? '#f0b429' : '#3ddc97');
      oc2.lineWidth = 2;
      oc2.strokeRect(st.x * ptKx, st.y * ptKy, st.w * ptKx, st.h * ptKy);
    };
    videoEl?.addEventListener('timeupdate', redrawAtTime);
    videoEl?.addEventListener('seeked', redrawAtTime);

    /* ---- automatic ball path: tiled detection, three states, no invented positions ---- */
    let btRun = null, btDet = null;
    const btStatus = (msg, kind) => {
      const n = $('#btStatus', root); if (!n) return;
      n.textContent = msg;
      n.style.color = kind === 'bad' ? '#ff8a80' : (kind === 'ok' ? '#3ddc97' : '');
    };
    async function ensureDetector() {
      if (btDet?.ready) return btDet;
      btStatus('بيحمّل الموديل…');
      const d = new Detector({ conf: 0.25, ballConf: 0.02 });
      await d.load(p => { if (p.total) btStatus(`بيحمّل الموديل… ${Math.round((p.pct || 0) * 100)}%`); });
      btDet = d;
      return d;
    }
    async function ballAutoTrack() {
      if (btRun) return;
      if (ptRun) { btStatus('سيب تتبع اللاعب يخلص الأول.', 'bad'); return; }
      if (!ctx) { btStatus('الفيديو لسه مش جاهز.', 'bad'); return; }
      const fps = Number($('#btFps', root)?.value) || 4;
      const dur = Math.max(1, Math.min(20, Number($('#btDur', root)?.value) || 3));
      btRun = { stop: false };
      const stopBtn = $('#btStop', root); if (stopBtn) stopBtn.style.display = '';
      const runBtn = $('#btRun', root); if (runBtn) runBtn.disabled = true;
      const counts = $('#btCounts', root); if (counts) counts.textContent = '';
      try {
        const det = await ensureDetector();
        const t0 = videoEl.currentTime;
        const total = Math.max(1, Math.round(dur * fps));
        const ov = syncOverlay(root, videoEl);
        const oc = ov?.getContext('2d');
        const kx = ov ? ov.width / canvasEl.width : 1, ky = ov ? ov.height / canvasEl.height : 1;
        const tileCv = document.createElement('canvas');
        const tctx = tileCv.getContext('2d');
        const frames = [];
        let msTotal = 0;
        for (let i = 0; i <= total; i++) {
          if (btRun.stop || cancelRun) break;
          const t = t0 + i / fps;
          const f = await frameRGBA(t);
          const rects = tileRects(f.w, f.h, BALL_TILES, BALL_TILES);
          if (!rects.length) throw new Error('الإطار أصغر من إنه يتقسم.');
          const tStart = performance.now();
          const tileResults = [];
          for (const rect of rects) {
            tileCv.width = rect.w; tileCv.height = rect.h;
            tctx.drawImage(canvasEl, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
            const d = await det.detect(tileCv);
            tileResults.push({ rect, boxes: d.boxes || [] });
          }
          const ms = performance.now() - tStart;
          msTotal += ms;
          const best = mergeBallBoxes(tileResults);
          const score = best ? best.score : 0;
          const st = classifyBall(score);
          frames.push({ t, score, state: st, box: st === 'lost' ? null : best });
          if (oc) {
            oc.clearRect(0, 0, ov.width, ov.height);
            if (best && st !== 'lost') {
              const r = Math.max(7, best.h * 1.6);
              oc.beginPath();
              oc.arc(best.cx * kx, best.cy * ky, r, 0, Math.PI * 2);
              oc.strokeStyle = st === 'unsure' ? '#f0b429' : '#3ddc97';
              oc.lineWidth = 2;
              if (st === 'unsure') oc.setLineDash([4, 3]); else oc.setLineDash([]);
              oc.stroke();
              oc.setLineDash([]);
              oc.fillStyle = st === 'unsure' ? '#f0b429' : '#3ddc97';
              oc.font = '11px sans-serif'; oc.textAlign = 'center';
              oc.fillText(st === 'unsure' ? 'غير مؤكد' : 'كرة', best.cx * kx, best.cy * ky - r - 4);
            }
          }
          const done = i + 1;
          const per = msTotal / done;
          btStatus(`بيتتبع الكورة… ${done} من ${total + 1} إطار · ${(per / 1000).toFixed(2)} ثانية/إطار`
            + (per * (total + 1 - done) / 1000 > 3 ? ` · باقي ~${Math.round(per * (total + 1 - done) / 1000)} ث` : ''));
        }
        const path = ballPath(frames);
        const sum = ballSummary(frames);
        state.ballTrack = { fps, from: t0, frames: path, summary: sum };
        const perFrame = frames.length ? msTotal / frames.length / 1000 : 0;
        if (counts) counts.textContent = ballSummaryText(sum) + ` · ${perFrame.toFixed(2)} ثانية/إطار على الجهاز ده`;
        btStatus(sum.confident
          ? `خلاص: ${sum.confident} إطار الكورة فيه مقروءة، ${sum.unsure} غير مؤكد، ${sum.lost} مفقود.`
          : 'مفيش ولا إطار قُرئت فيه الكورة فوق العتبة في المقطع ده — ده مش خطأ في التشغيل، الكشف مش شايفها.',
          sum.confident ? 'ok' : 'bad');
        toast('مسار الكورة اتسجل', 'ok');
      } catch (err) {
        btStatus('تتبع الكورة اتوقف: ' + err.message, 'bad');
      } finally {
        if (stopBtn) stopBtn.style.display = 'none';
        if (runBtn) runBtn.disabled = false;
        btRun = null;
      }
    }
    $('#btRun', root)?.addEventListener('click', () => { ballAutoTrack(); });
    $('#btStop', root)?.addEventListener('click', () => { if (btRun) btRun.stop = true; });

    function drawOverlay() {
      const ov = syncOverlay(root, videoEl);
      if (!ov || !state.track || !state.calib) return;
      const c = ov.getContext('2d');
      c.clearRect(0, 0, ov.width, ov.height);
      const t = videoEl.currentTime;
      const frames = state.track.frames;
      let best = null, bd = Infinity;
      for (const f of frames) { const d = Math.abs(f.t - t); if (d < bd) { bd = d; best = f; } }
      if (!best || bd > 1.5) return;
      const inv = invert3(state.calib.H);
      if (!inv) return;
      const sx = ov.width / state.track.canvas.w, sy = ov.height / state.track.canvas.h;
      for (const [id, p] of Object.entries(best.pos ?? {})) {
        const tr = state.track.players.find(x => x.id === id);
        if (!tr) continue;
        const img = applyH(inv, { x: p[0], y: p[1] });
        if (!img) continue;
        c.beginPath();
        c.arc(img.x * sx, img.y * sy, 8, 0, Math.PI * 2);
        c.strokeStyle = p[2] > 0.5 ? (tr.team === 'A' ? '#39d98a' : '#4aa8ff') : 'rgba(255,255,255,.35)';
        c.lineWidth = 2; c.stroke();
        c.fillStyle = '#fff'; c.font = '10px sans-serif'; c.textAlign = 'center';
        c.fillText(tr.label, img.x * sx, img.y * sy - 12);
      }
      if (best.ball) {
        const img = applyH(inv, { x: best.ball[0], y: best.ball[1] });
        if (img) { c.beginPath(); c.arc(img.x * sx, img.y * sy, 5, 0, Math.PI * 2); c.fillStyle = '#f0b429'; c.fill(); }
      }
    }

    // The same summary is shown when the run finishes and when the panel is
    // rebuilt from the saved track, so the analyst still sees it after a reload.
    function camSummaryHTML(cam) {
      if (!cam) return '';
      if (!cam.frames) return 'حركة الكاميرا: مش مقاسة (إطار واحد أو مفيش إطارات كفاية).';
      if (!cam.compensated) return `<span style="color:var(--amber,#e0a800)">حركة الكاميرا: المقارنة فشلت في كل ${cam.frames} إطار، فمفيش تعويض — المواضع خام.</span>`;
      return `حركة الكاميرا: اتعوّضت في <b>${cam.compensated}</b> من <b>${cam.frames}</b> إطار
               (متوسط ${fmt(cam.meanMag, 1)} بكسل/إطار، أقصى ${fmt(cam.maxMag, 1)}، إجمالي إزاحة ${fmt(Math.abs(cam.totalShift.x), 0)}×${fmt(Math.abs(cam.totalShift.y), 0)} بكسل).
               ${cam.compensated < cam.frames ? `${cam.frames - cam.compensated} إطار من غير تعويض.` : ''}
               التعويض إزاحة فقط، وبحد أقصى ٤٨ بكسل بين الإطارات — التكبير/التصغير والدوران مش متعوّضين.`;
    }

    async function runTracking({ fps, from, to, total, root }) {
      const H = state.calib.H;
      tracker = new Tracker({ dt: 1 / fps, patchSize: 26, searchRadius: 14, minScore: 0.5 });
      await seek(videoEl, from);
      ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
      const img0 = grabGray();
      for (const s of seeds) {
        const t = tracker.seed(img0, s.x, s.y, { kind: s.kind, label: s.label });
        t.team = s.team; t.playerId = s.playerId ?? null; t._seedId = s.id;
      }
      const frames = [];
      const dt = 1 / fps;
      // Camera motion: on handheld or panning footage every tracked pixel moves with the
      // camera, so the accumulated shift is taken out before a position becomes metres.
      // Frames whose estimate is not trustworthy keep their raw position and are counted.
      let prevRGBA = null, accX = 0, accY = 0, camOk = 0, camSum = 0, camMax = 0;
      const cam = { frames: 0, compensated: 0, meanMag: 0, maxMag: 0 };
      // #36: per-stage timing, measured on the device that runs it. "The page looks frozen"
      // becomes a number instead of an impression, and the number is saved with the track.
      const perf = { frames: 0, seek: 0, gray: 0, motion: 0, track: 0, frame: 0, maxFrame: 0 };
      for (let i = 0; i < total; i++) {
        if (cancelRun) break;
        const t = from + i * dt;
        if (t > to) break;
        const f0 = performance.now();
        if (i > 0) {
          await seek(videoEl, t);
          ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
        }
        const tSeek = performance.now();
        const img = grabGray();
        const tGray = performance.now();
        let mv = null;
        if (prevRGBA) {
          mv = estimateMotion(prevRGBA, img, { maxShift: 48 });
          cam.frames++;
          if (mv.ok) { accX += mv.dx; accY += mv.dy; camOk++; camSum += mv.magnitude; camMax = Math.max(camMax, mv.magnitude); }
        }
        prevRGBA = img;
        const tMotion = performance.now();
        const res = tracker.step(img, t, mv && mv.ok ? { offsetX: mv.dx, offsetY: mv.dy } : {});
        const pos = {};
        for (const r of res) {
          const tr = tracker.tracks.find(x => x.id === r.id);
          if (tr?.kind === 'ball') continue;
          const pitch = applyH(H, { x: r.x - accX, y: r.y - accY });
          if (!pitch) continue;
          pos[tr._seedId] = [Math.round(pitch.x * 100) / 100, Math.round(pitch.y * 100) / 100, Math.round(r.conf * 100) / 100];
        }
        const ballTr = res.find(r => tracker.tracks.find(x => x.id === r.id)?.kind === 'ball');
        let ball = null;
        if (ballTr) { const p = applyH(H, { x: ballTr.x - accX, y: ballTr.y - accY }); if (p) ball = [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100, Math.round(ballTr.conf * 100) / 100]; }
        frames.push({ t: Math.round(t * 100) / 100, pos, ball });
        // #36: hand the frame back to the browser after EVERY frame. Yielding every fifth
        // frame let up to five frames of work run without a break, and on a phone that is a
        // screen that does not answer until it is done.
        const f1 = performance.now();
        perf.frames++;
        perf.seek += tSeek - f0;
        perf.gray += tGray - tSeek;
        perf.motion += tMotion - tGray;
        perf.track += f1 - tMotion;
        perf.frame += f1 - f0;
        perf.maxFrame = Math.max(perf.maxFrame, f1 - f0);
        $('#prog', root).style.width = Math.round(((i + 1) / total) * 100) + '%';
        $('#progTxt', root).textContent = `${i + 1} / ${total} · ${Math.round(perf.frame / perf.frames)} مللي/إطار`;
        await new Promise(r => setTimeout(r, 0));
      }
      running = false;
      $('#runTrack', root).disabled = false;
      $('#stopTrack', root).style.display = 'none';
      $('#prog', root).style.width = '100%';
      const perFrame = perf.frames ? perf.frame / perf.frames : 0;
      $('#progTxt', root).textContent = `${frames.length} إطار · ${Math.round(perFrame)} مللي/إطار`;

      cam.compensated = camOk;
      cam.meanMag = camOk ? Math.round((camSum / camOk) * 10) / 10 : 0;
      cam.maxMag = Math.round(camMax * 10) / 10;
      cam.totalShift = { x: Math.round(accX * 10) / 10, y: Math.round(accY * 10) / 10 };
      const camEl = $('#camLine', root);
      if (camEl) camEl.innerHTML = camSummaryHTML(cam);
      const players = seeds.filter(s => s.kind !== 'ball').map(s => ({
        id: s.id, label: s.label, team: s.team, playerId: s.playerId ?? null,
      }));
      // replace previous track for this match
      for (const old of await db.byIndex('tracks', 'matchId', state.matchId)) await db.del('tracks', old.id);
      await db.put('tracks', {
        matchId: state.matchId, fps, players, frames,
        canvas: { w: canvasEl.width, h: canvasEl.height }, cam,
        perf: { frames: perf.frames, seek: Math.round(perf.seek), gray: Math.round(perf.gray), motion: Math.round(perf.motion), track: Math.round(perf.track), total: Math.round(perf.frame), maxFrame: Math.round(perf.maxFrame) },
        calibRms: state.calib.rms, createdAt: new Date().toISOString(),
      });
      // auto-link squad players that were assigned
      for (const s of seeds) {
        if (s.playerId) {
          const p = await db.get('players', s.playerId);
          if (p && p.trackId !== s.id) await db.put('players', { ...p, trackId: s.id });
        }
      }
      await db.audit('محلل', 'تتبع فيديو', `${frames.length} إطار`);
      await loadMatch();
      toast('تم حفظ التتبع وحساب المؤشرات', 'ok');
      location.reload();
    }
  },
  unmount() { cancelRun = true; },
};

// Maps a pointer position on a rendered canvas back to video pixel coordinates.
// Returns null when the canvas has no layout size yet (hidden panel, zero width).
export function canvasPoint(clientX, clientY, rect, w, h) {
  if (!rect || !rect.width || !rect.height) return null;
  const x = (clientX - rect.left) * (w / rect.width);
  const y = (clientY - rect.top) * (h / rect.height);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

// Some recorders (phone camera apps, MediaRecorder) write no duration metadata, so the
// element reports Infinity until it is seeked past the end once. Resolve it properly.
export async function videoDuration(v) {
  if (Number.isFinite(v.duration) && v.duration > 0) return v.duration;
  const changed = new Promise(r => v.addEventListener('durationchange', r, { once: true }));
  const prev = v.currentTime;
  try { v.currentTime = 1e101; } catch { /* ignore */ }
  await Promise.race([changed, new Promise(r => setTimeout(r, 1500))]);
  const d = Number.isFinite(v.duration) ? v.duration : 0;
  try { v.currentTime = prev || 0; } catch { /* ignore */ }
  return d;
}

function seek(v, t) {
  return new Promise(res => {
    const onSeek = () => { v.removeEventListener('seeked', onSeek); res(); };
    v.addEventListener('seeked', onSeek);
    try { v.currentTime = t; } catch { res(); }
    setTimeout(res, 1200);   // never hang on a stubborn decoder
  });
}

/* ---------------- EVENTS ---------------- */
export const events = {
  title: 'الأحداث',
  async render() {
    if (!state.match) return empty('اختر مباراة أولًا.');
    const evs = state.events;
    const confirmed = evs.filter(e => e.status === 'confirmed');
    // xG only from confirmed shots that carry a pitch position. Nothing else
    // is counted, and the card below says how many were left out and why.
    const shotsA = confirmed.filter(e => SHOT_TYPES.has(e.type) && e.team !== 'B');
    const shotsB = confirmed.filter(e => SHOT_TYPES.has(e.type) && e.team === 'B');
    const xgA = xgTotal(shotsA), xgB = xgTotal(shotsB);
    const xgLeftOut = (shotsA.length - xgA.shots) + (shotsB.length - xgB.shots);
    const xgCell = e => {
      if (!SHOT_TYPES.has(e.type) || e.status !== 'confirmed') return '—';
      const r = shotXg({ x: e.x, y: e.y });
      return r ? fmt(r.p, 2) : '—';
    };
    const cands = evs.filter(e => e.status === 'candidate');
    const groups = ['off', 'def', 'set', 'other'];
    return `
      <div class="between"><h2>تسجيل الأحداث</h2>
        <div class="row"><span class="badge ok">${confirmed.length} مؤكد</span><span class="badge warn">${cands.length} مرشح</span></div></div>

      ${state.video ? `<div class="video-wrap" style="margin-top:10px"><video id="vid2" controls playsinline preload="metadata"></video></div>
        <div class="row" style="margin-top:6px"><span class="badge mono" id="tNow2">00:00</span>
        <span class="muted small">اضغط على نوع الحدث في اللحظة نفسها.</span></div>
        <p class="muted small" id="evPosHint">اضغط على مكان الحدث في الفيديو عشان يتسجّل موقعه على الملعب من غير أي تتبع${state.calib ? '' : ' — محتاج معايرة الملعب الأول'}.</p>` :
        `<div class="warnbox" style="margin-top:10px">لا يوجد فيديو لهذه المباراة — يمكنك تسجيل الأحداث بالوقت يدويًا لكن بدون تثبيت على الفيديو.</div>`}

      <div class="card" style="margin-top:10px">
        <div class="row" style="margin-bottom:8px">
          <label class="field">اللاعب<select id="evPlayer"><option value="">— بدون —</option>
            ${state.players.map(p => `<option value="${p.id}">${p.name}</option>`).join('')}</select></label>
          <label class="field">الفريق<select id="evTeam"><option value="A">فريقنا</option><option value="B">الخصم</option></select></label>
          <label class="field">الوقت (ث)<input id="evTime" type="number" step="0.1" value="0"></label>
        </div>
        ${groups.map(g => `
          <h4 style="margin:10px 0 6px">${({ off: 'هجومي', def: 'دفاعي', set: 'كرات ثابتة', other: 'أخرى' })[g]}</h4>
          <div class="palette">
            ${Object.entries(EVENT_TYPES).filter(([, v]) => v.group === g).map(([k, v]) => `
              <button class="ev-btn ${g}" data-ev="${k}">${v.name}</button>`).join('')}
          </div>`).join('')}
        <div class="row" style="margin-top:10px">
          <button class="btn small ghost" id="derive">استخراج مرشحين من التتبع</button>
          <button class="btn small ghost" id="autoClips">مقاطع تلقائية من الأحداث</button>
          <button class="btn small ghost" id="analyticVideo">فيديو تحليلي بالتعليقات</button>
          <span class="muted small">المرشحون لا يُحتسبون في الأرقام قبل تأكيدك.</span>
        </div>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>الأهداف المتوقعة (xG)</h3>
        ${(shotsA.length + shotsB.length) === 0 ? `<p class="muted small">xG بيتحسب من التسديدات المؤكدة اللي ليها مكان على الملعب. لسه مفيش ولا تسديدة مؤكدة بموقع.</p>` : ''}
        <div class="row" style="gap:14px;flex-wrap:wrap">
          <span>فريقنا: <b class="mono">${fmt(xgA.total, 2)}</b> <span class="muted small">(${xgA.shots} تسديدة)</span></span>
          <span>الخصم: <b class="mono">${fmt(xgB.total, 2)}</b> <span class="muted small">(${xgB.shots} تسديدة)</span></span>
        </div>
        ${xgLeftOut ? `<p class="muted small" style="margin-top:6px">${xgLeftOut} تسديدة مش محسوبة في الـxG لأن مكانها على الملعب مش مسجّل — اضغط على مكانها في الفيديو وهي تتسجل.</p>` : ''}
        <p class="muted small" style="margin-top:6px">${xgNote()}</p>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>الأحداث (${evs.length})</h3>
        <div class="table-wrap">
          <table><thead><tr><th>الوقت</th><th>الحدث</th><th>اللاعب</th><th>الفريق</th><th>الموقع</th><th>xG</th><th>المصدر</th><th>الحالة</th><th></th></tr></thead>
          <tbody>${evs.length ? evs.map(e => `<tr>
            <td class="mono">${timeFmt(e.t)}</td><td>${EVENT_TYPES[e.type]?.name ?? e.type}</td>
            <td>${state.players.find(p => p.id === e.playerId)?.name ?? '—'}</td>
            <td>${e.team === 'B' ? 'الخصم' : 'فريقنا'}</td>
            <td class="muted">${e.x != null ? fmt(e.x, 0) + 'م' : '—'}</td>
            <td class="mono">${xgCell(e)}</td>
            <td>${e.source === 'derived' ? '<span class="badge">مستخرج</span>' : '<span class="badge blue">يدوي</span>'}</td>
            <td>${e.status === 'confirmed' ? '<span class="badge ok">مؤكد</span>' : e.status === 'rejected' ? '<span class="badge bad">مرفوض</span>' : '<span class="badge warn">مرشح</span>'}</td>
            <td class="row">
              ${e.status === 'candidate' ? `<button class="link" data-ok="${e.id}">تأكيد</button><button class="link" data-no="${e.id}" style="color:var(--red)">رفض</button>` : ''}
              ${state.video ? `<button class="link" data-seek="${e.t}">مشاهدة</button>` : ''}
              ${state.video ? `<button class="link" data-clip="${e.t}">كليب</button>` : ''}
              <button class="link" data-del="${e.id}" style="color:var(--red)">حذف</button>
            </td></tr>`).join('') : '<tr><td colspan="9" class="muted">لا توجد أحداث</td></tr>'}</tbody></table>
        </div>
      </div>`;
  },
  mount(root) {
    const v = $('#vid2', root);
    if (v && state.video) {
      v.src = URL.createObjectURL(state.video.blob);
      v.addEventListener('timeupdate', () => {
        $('#tNow2').textContent = timeFmt(v.currentTime);
        if (document.activeElement?.id !== 'evTime') $('#evTime').value = v.currentTime.toFixed(1);
      });
    }
    // Position from a tap on the frame: the calibration maps the click straight
    // into pitch metres, so a manual event lands on the maps with no tracking.
    let evPos = null, evPos2 = null;
    if (v && state.video) {
      const hint = $('#evPosHint', root);
      v.addEventListener('click', e => {
        if (!state.calib?.H) { if (hint) hint.textContent = 'المعايرة مطلوبة قبل ما تحدّد مكان الحدث على الملعب.'; return; }
        const r = v.getBoundingClientRect();
        const cw = state.calib.canvas?.w || v.videoWidth || r.width;
        const ch = state.calib.canvas?.h || v.videoHeight || r.height;
        const px = (e.clientX - r.left) * (cw / r.width);
        const py = (e.clientY - r.top) * (ch / r.height);
        const p = applyH(state.calib.H, { x: px, y: py });
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) { if (hint) hint.textContent = 'النقطة دي مش على الملعب — جرّب جوّه الخطوط.'; return; }
        const pt = { x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 };
        if (!evPos || evPos2) {
          // First tap (or a tap after a completed pair) starts a new event.
          evPos = pt; evPos2 = null;
          if (hint) hint.textContent = `مكان الحدث: ${pt.x.toFixed(1)} × ${pt.y.toFixed(1)} م — هيتسجّل مع الحدث الجاي. دوسة تانية تحدد وصول الكرة (اختياري، للتمريرات).`;
        } else {
          evPos2 = pt;
          if (hint) hint.textContent = `من ${evPos.x.toFixed(1)} × ${evPos.y.toFixed(1)} م إلى ${evPos2.x.toFixed(1)} × ${evPos2.y.toFixed(1)} م — الحدث هيتسجّل بالمسار ده.`;
        }
      });
    }
    const add = async (type) => {
      if (!(await allow('events.write', 'تسجيل الأحداث'))) return;
      const t = v ? v.currentTime : Number($('#evTime').value) || 0;
      const playerId = $('#evPlayer').value || null;
      const team = $('#evTeam').value;
      let x = null, y = null;
      if (playerId && state.track) {
        const pl = state.players.find(p => p.id === playerId);
        if (pl?.trackId) {
          let best = null, bd = Infinity;
          for (const f of state.track.frames) { const d = Math.abs(f.t - t); if (d < bd) { bd = d; best = f; } }
          const pos = best?.pos?.[pl.trackId];
          if (pos) { x = pos[0]; y = pos[1]; }
        }
      }
      if (x == null && evPos) { x = evPos.x; y = evPos.y; }
      const x2 = evPos2 ? evPos2.x : null, y2 = evPos2 ? evPos2.y : null;
      await db.put('events', {
        matchId: state.matchId, type, t: Math.round(t * 1000) / 1000, playerId, team,
        x, y, x2, y2, source: 'manual', status: 'confirmed',
        posSource: x == null ? null : (playerId && state.track ? 'track' : 'tap'),
        createdAt: new Date().toISOString(),
      });
      evPos = null; evPos2 = null;
      const hintAfter = $('#evPosHint', root);
      if (hintAfter) hintAfter.textContent = 'اضغط على مكان الحدث في الفيديو عشان يتسجّل موقعه على الملعب من غير أي تتبع.';
      toast(`${EVENT_TYPES[type].name} عند ${timeFmt(t)}`, 'ok', 1500);
      await reload();
    };
    $$('[data-ev]', root).forEach(b => b.addEventListener('click', () => add(b.dataset.ev)));
    $('#derive', root)?.addEventListener('click', async () => {
      if (!state.track) { toast('لا يوجد تتبع لاستخراج أحداث منه', 'warn'); return; }
      const cands = deriveEvents(state.track, state.match.pitch ?? { length: 105, width: 68 });
      if (!cands.length) { toast('لم أستخرج مرشحين — التتبع أو الكرة غير كافيين', 'warn'); return; }
      let n = 0;
      for (const c of cands) {
        const pl = state.players.find(p => p.trackId === c.playerId);
        await db.put('events', {
          matchId: state.matchId, type: c.type, t: Math.round(c.t * 10) / 10,
          playerId: pl?.id ?? null, team: c.team, x: c.x, y: c.y,
          source: 'derived', status: 'candidate', conf: c.conf, evidence: c.evidence,
          createdAt: new Date().toISOString(),
        });
        n++;
      }
      toast(`أُضيف ${n} مرشحًا — راجعها وأكّد أو ارفض`, 'ok', 4000);
      await reload();
    });
    $$('[data-ok]', root).forEach(b => b.addEventListener('click', async () => {
      const e = await db.get('events', b.dataset.ok); await db.put('events', { ...e, status: 'confirmed' }); await reload();
    }));
    $$('[data-no]', root).forEach(b => b.addEventListener('click', async () => {
      const e = await db.get('events', b.dataset.no); await db.put('events', { ...e, status: 'rejected' }); await reload();
    }));
    $$('[data-del]', root).forEach(b => b.addEventListener('click', async () => {
      if (!(await allow('events.delete', 'حذف الأحداث'))) return;
      await db.del('events', b.dataset.del); await reload();
    }));
    $$('[data-seek]', root).forEach(b => b.addEventListener('click', () => { if (v) { v.currentTime = Number(b.dataset.seek); v.play(); } }));

    $('#analyticVideo', root)?.addEventListener('click', async () => {
      const dur = Number.isFinite(v?.duration) ? v.duration : 0;
      if (!(dur > 0)) { toast('مدة الفيديو مش معروفة — لازم الفيديو محمّل.', 'warn', 6000); return; }
      if (!clipSupported()) { toast('المتصفح ده مش بيدعم تسجيل الفيديو', 'err', 6000); return; }
      const evs = state.events.filter(e => e.status !== 'rejected' && Number.isFinite(e.t));
      const head = headerLines([matchTitle(state.match), `${evs.length} حدث · ${timeFmt(dur)} فيديو`]);
      const caps = evs.map(e => ({
        t0: Math.max(0, e.t - 1.5), t1: Math.min(dur, e.t + 3),
        text: `${EVENT_TYPES[e.type]?.name ?? e.type} · ${timeFmt(e.t)}${e.team === 'B' ? ' · الخصم' : ''}`,
      }));
      // #38: a publish-ready clip, not a raw export — title card, the key
      // numbers on a lower third, and an end card with the measured figures.
      const titleCard = {
        title: matchTitle(state.match),
        subtitle: `مقطع تحليلي · ${timeFmt(0)} — ${timeFmt(dur)}`,
        footer: 'محلل الأداء · FIS',
      };
      const stats = [];
      if (state.shape) {
        stats.push({ label: 'عرض الفريق', value: `${fmt(state.shape.width)} م` });
        stats.push({ label: 'عمق الفريق', value: `${fmt(state.shape.depth)} م` });
      }
      if (state.shape?.line?.ok) stats.push({ label: 'خط الدفاع', value: `${fmt(state.shape.line.depth)} م` });
      if (state.formation?.ok) stats.push({ label: 'التشكيل التقديري', value: state.formation.shape });
      // #37: the same measured figures as bars that grow through the outro.
      const barSource = [];
      if (state.shape) {
        barSource.push({ label: 'عرض الفريق', value: state.shape.width, unit: 'م' });
        barSource.push({ label: 'عمق الفريق', value: state.shape.depth, unit: 'م' });
      }
      if (state.shape?.line?.ok) barSource.push({ label: 'خط الدفاع', value: state.shape.line.depth, unit: 'م' });
      const bars = chartRows(barSource, { max: 4 });
      // A card that promises numbers and has none is worse than no card: it is
      // only built when at least one measured figure exists.
      const endCard = stats.length ? { title: 'الأرقام من التتبع', stats, bars } : null;
      const lowerThirdFor = (t) => {
        const near = evs
          .map(e => ({ e, d: Math.abs(e.t - t) }))
          .filter(x => x.d <= 1.5)
          .sort((a, b) => a.d - b.d)[0];
        return {
          label: near ? (EVENT_TYPES[near.e.type]?.name ?? near.e.type) : 'اللحظة الحالية',
          value: timeFmt(t),
        };
      };
      const m = modal({
        title: 'فيديو تحليلي جاهز للنشر',
        body: `<p class="small">الفيديو بيطلع مركّب: كارت عنوان في الأول (${titleCard.title})، شريط عنوان فوق، شريط سفلي باسم اللحظة (اسم الحدث + الوقت)، تعليق عند كل حدث (${caps.length} تعليق)، ${endCard ? `وكارت أرقام في الآخر فيه ${stats.length} رقم مقاس${bars.length ? ` و${bars.length} عمود بيطولوا مع كارت الأرقام` : ''}` : 'ومن غير كارت أرقام، لأن مفيش أرقام مقاسة في الماتش ده'}. كل بلوك نص على بلاطة غامقة جوه هامش آمن ٥٪.</p>
          <label class="field">من (ث)<input id="avFrom" type="number" min="0" step="1" value="0"></label>
          <label class="field">إلى (ث)<input id="avTo" type="number" min="1" step="1" value="${Math.round(Math.min(dur, 90))}"></label>
          <p class="muted small" style="margin-top:8px">التسجيل بياخد وقت المقطع نفسه تقريبًا، وفيديو فقط من غير صوت.</p>
          <p class="small" id="avState">جاهز.</p>`,
        actions: [{
          label: 'ابدأ التسجيل', kind: '',
          onClick: async () => {
            if (!(await allow('reports.export', 'تصدير فيديو تحليلي'))) return false;
            const from = Math.max(0, Number($('#avFrom', m.box).value) || 0);
            const to = Math.min(dur, Number($('#avTo', m.box).value) || Math.min(dur, 90));
            if (!(to > from)) { toast('النطاق مش صحيح', 'err'); return false; }
            const st = $('#avState', m.box);
            st.textContent = 'جارٍ التسجيل…';
            try {
              const r = await exportClip({
                video: v, from, to, header: head, captions: caps,
                titleCard, endCard, lowerThird: lowerThirdFor,
                onProgress: p => { st.textContent = `جارٍ التسجيل… ${timeFmt(p.t)} / ${timeFmt(p.total)}`; },
              });
              download(`fis-analytic-${timeFmt(from).replace(':', 'm')}-${timeFmt(to).replace(':', 'm')}.webm`, r.blob, r.mime);
              await db.audit('محلل', 'فيديو تحليلي', `${from}→${to} ث · ${r.captions} تعليق`);
              toast(`اتصدّر الفيديو التحليلي المركّب (${r.seconds} ث · ${r.captions} تعليق · كارت بداية ونهاية)`, 'ok', 5000);
              return true;
            } catch (err) {
              st.textContent = 'فشل: ' + err.message;
              toast(err.message, 'err', 7000);
              return false;
            }
          },
        }],
      });
    });

    $('#autoClips', root)?.addEventListener('click', async () => {
      const dur = Number.isFinite(v?.duration) ? v.duration : 0;
      const res = clipWindows(state.events, { duration: dur, before: 5, after: 5 });
      if (!res.ok) { toast(res.reason, 'warn', 6000); return; }
      if (!clipSupported()) { toast('المتصفح ده مش بيدعم تسجيل الكليب', 'err', 6000); return; }
      if (!(await allow('reports.export', 'تصدير المقاطع'))) return;
      const m = modal({
        title: `مقاطع تلقائية: ${res.count} مقطع`,
        body: `<p class="small">اتحسبت من ${state.events.filter(e => e.status !== 'rejected').length} حدث عندك،
            إجمالي ${res.totalSeconds} ثانية. كل مقطع ٥ ثواني قبل الحدث و٥ بعده${res.merged ? `، و${res.merged} حدث متقارب اتدمجوا مع اللي قبلهم` : ''}.</p>
          <ul class="small" style="line-height:1.9">${res.windows.map((w, i) =>
            `<li>${i + 1}. ${timeFmt(w.start)} → ${timeFmt(w.end)} · ${EVENT_TYPES[w.type]?.name ?? w.type}</li>`).join('')}</ul>
          <p class="small" id="acState">جاهز — التسجيل بياخد وقت المقاطع نفسها، سيب الشاشة مفتوحة.</p>`,
        actions: [{
          label: 'صدّر كل المقاطع', kind: '',
          onClick: async () => {
            const st = $('#acState', m.box);
            let done = 0;
            for (const w of res.windows) {
              st.textContent = `جارٍ تسجيل المقطع ${done + 1} من ${res.windows.length}…`;
              try {
                const r = await exportClip({
                  video: v, from: w.start, to: w.end,
                  onProgress: p => { st.textContent = `المقطع ${done + 1}/${res.windows.length} · ${timeFmt(p.t)} / ${timeFmt(p.total)}`; },
                });
                download(`fis-highlight-${String(done + 1).padStart(2, '0')}-${timeFmt(w.start).replace(':', 'm')}.webm`, r.blob, r.mime);
                done++;
              } catch (err) {
                st.textContent = `فشل المقطع ${done + 1}: ${err.message}`;
                toast(err.message, 'err', 7000);
                return false;
              }
            }
            await db.audit('محلل', 'مقاطع تلقائية', `${done} مقطع من ${res.windows.length}`);
            toast(`اتصدّر ${done} مقطع تلقائي`, 'ok', 5000);
            return true;
          },
        }],
      });
    });

    $$('[data-clip]', root).forEach(b => b.addEventListener('click', () => {
      const t = Number(b.dataset.clip) || 0;
      const dur = Number.isFinite(v?.duration) ? v.duration : t + 12;
      const det = null;
      const m = modal({
        title: `تصدير كليب عند ${timeFmt(t)}`,
        body: `<div class="row">
            <label class="field">قبل الحدث (ث)<input id="cbBefore" type="number" min="0" step="1" value="5"></label>
            <label class="field">بعد الحدث (ث)<input id="cbAfter" type="number" min="0" step="1" value="5"></label>
          </div>
          <label class="row small" style="gap:6px;align-items:center;margin-top:8px">
            <input type="checkbox" id="cbBurn" checked> حرق مربعات الكشف على الكليب (لو فيه كشف محفوظ)</label>
          <p class="muted small" style="margin-top:8px">الكليب بيتسجل من الفيديو الموجود على الجهاز، بصيغة WebM وفيديو فقط (من غير صوت).
          التسجيل بياخد وقت المقطع نفسه تقريبًا، فسيب الشاشة مفتوحة.</p>
          <p class="small" id="cbState"></p>`,
        actions: [{
          label: 'تصدير الكليب', kind: '',
          onClick: async () => {
            if (!(await allow('reports.export', 'تصدير الكليب'))) return false;
            if (!clipSupported()) { toast('المتصفح ده مش بيدعم تسجيل الكليب', 'err', 6000); return false; }
            const before = Number($('#cbBefore', m.box).value) || 0;
            const after = Number($('#cbAfter', m.box).value) || 0;
            const from = Math.max(0, t - before);
            const to = Math.min(dur, t + after);
            const burn = $('#cbBurn', m.box).checked;
            const dets = burn ? ((await db.byIndex('detections', 'matchId', state.matchId)).sort((a, b2) => (b2.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0] ?? null) : null;
            const st = $('#cbState', m.box);
            st.textContent = 'جارٍ التسجيل…';
            try {
              const r = await exportClip({
                video: v, from, to, detections: dets, burnBoxes: !!dets,
                onProgress: p => { st.textContent = `جارٍ التسجيل… ${timeFmt(p.t)} / ${timeFmt(p.total)}`; },
              });
              const name = `fis-clip-${timeFmt(t).replace(':', 'm')}s-${r.seconds}s.webm`;
              download(name, r.blob, r.mime);
              await db.audit('محلل', 'تصدير كليب', `${name} · ${r.frames} إطار · ${r.width}x${r.height}`);
              toast(`تم تصدير الكليب (${r.seconds} ث · ${r.width}×${r.height})`, 'ok', 5000);
              return true;
            } catch (err) {
              st.textContent = 'فشل: ' + err.message;
              toast(err.message, 'err', 7000);
              return false;
            }
          },
        }],
      });
    }));

    async function reload() {
      const { reloadEvents } = await import('./state.js');
      await reloadEvents();
      const r = await events.render();
      $('#view').innerHTML = r;
      events.mount($('#view'));
    }
  },
};
  const width = vw * scale, height = vh * scale;
  return { left: (w - width) / 2, top: (h - height) / 2, width, height, scale };
}

// One column per frame along the bottom of the frame: green = held with a
// confident match, amber = unsure, red = lost, grey = nothing measured. The path
// line skips lost frames, so this strip is where a gap stays visible.
function drawFrameStrip(ctx, steps, width, height) {
  if (!ctx || !steps || !steps.length) return;
  // #49: a 4 px bar on a 360 px overlay is invisible on a phone. The strip is thicker now,
  // and the re-acquisition mark stands well above it.
  const h = Math.max(6, Math.round(height * 0.02));
  const y = height - h - 1;
  const bw = width / steps.length;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    ctx.fillStyle = s.lost ? '#ff5252' : (s.unsure ? '#f0b429' : (s.w > 0 ? '#3ddc97' : '#555'));
    ctx.fillRect(i * bw, y, Math.max(1, bw), h);
    // #49: a frame where he was found again is a different event from a frame that was
    // merely unsure — the identity may have changed there. It gets its own mark above
    // the bar, so a re-acquisition is visible on the timeline and not only in the text.
    if (s.reason === 'refind') {
      ctx.fillStyle = '#4aa8ff';
      ctx.fillRect(i * bw, y - h * 2.4, Math.max(3, bw), h * 2.1);
    } else if (s.reason === 'recover') {
      // #52: the player came back after a lost run. On real footage this is the event that
      // actually happens (occl2: 7 lost frames, back at 2.33 s), so it gets its own mark.
      ctx.fillStyle = '#22d3ee';
      ctx.fillRect(i * bw, y - h * 2.4, Math.max(3, bw), h * 2.1);
    }
  }
}

// Direction arrows on a movement path. The trail says where a player went; the
// heads say which way round he went, so a change of direction shows up as a
// change in the arrows instead of being invisible.
function drawTrailArrows(ctx, points, kx, ky) {
  const heads = arrowHeads(points, { every: 6, size: 6 });
  if (!heads.length) return;
  ctx.fillStyle = 'rgba(61,220,151,0.9)';
  for (const h of heads) {
    ctx.beginPath();
    ctx.moveTo(h.pts[0][0] * kx, h.pts[0][1] * ky);
    ctx.lineTo(h.pts[1][0] * kx, h.pts[1][1] * ky);
    ctx.lineTo(h.pts[2][0] * kx, h.pts[2][1] * ky);
    ctx.closePath();
    ctx.fill();
  }
}

// Maps a tap on the video element to a point on the frame's canvas.
// The tap is measured against the picture, not the element: when the element is
// a different shape from the file the browser letterboxes the picture, and a tap
// on the player would otherwise land outside the frame (tracking then reports
// "no shirt colour under the tap" and nothing can be tracked).
export function videoPoint(clientX, clientY, rect, videoW, videoH, canvasW, canvasH) {
  const f = fitRect(rect, videoW, videoH);
  if (!f.width || !f.height) return null;
  const x = (clientX - rect.left - f.left) / f.width * canvasW;
  const y = (clientY - rect.top - f.top) / f.height * canvasH;
  if (!(x >= 0 && y >= 0 && x <= canvasW && y <= canvasH)) return null;
  return { x, y };
}

// Put the overlay canvas exactly over the video's picture, not over its box.
// The element is 100% wide with a capped height, so the browser letterboxes the
// picture inside it; a canvas stretched over the whole element draws every box
// and trail beside the player on wide screens and in fullscreen.
function syncOverlay(root, videoEl) {
  const ov = root.querySelector('#overlay');
  if (!ov || !videoEl) return null;
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  if (!vw || !vh) return null;
  if (ov.width !== vw) ov.width = vw;
  if (ov.height !== vh) ov.height = vh;
  const r = videoEl.getBoundingClientRect();
  const host = ov.parentElement ? ov.parentElement.getBoundingClientRect() : r;
  const f = fitRect({ width: r.width, height: r.height }, vw, vh);
  ov.style.left = (r.left - host.left + f.left) + 'px';
  ov.style.top = (r.top - host.top + f.top) + 'px';
  ov.style.width = f.width + 'px';
  ov.style.height = f.height + 'px';
  return ov;
}

const allow = async (perm, action) => {
  try { await requirePerm(perm, action); return true; }
  catch (e) { toast(e.message, 'warn', 7000); return false; }
};

// The pitch model in metres, as polylines, so the calibration screen can project
// it back onto the frame. That projection is the only real proof that the four
// tapped points are right: a low RMS only says the points fit each other.
// The model lives in core/pitch.js now: autocalib.js measures against the same
// polylines, and two copies of a pitch model would drift apart.
export function pitchModelPolylines(dims = { length: 105, width: 68 }) {
  return corePitchModelPolylines(dims);
}

// A check that can fail, unlike the residual of an exact four-point fit. It
// rejects quads that are self-intersecting, squashed, or too small to be a pitch.
export function quadSanity(pts, w, h) {
  const area = Math.abs(pts.reduce((a, p, i) => {
    const q = pts[(i + 1) % pts.length];
    return a + (p.x * q.y - q.x * p.y);
  }, 0)) / 2;
  const minGap = Math.min(...pts.map((p, i) => {
    const q = pts[(i + 1) % pts.length];
    return Math.hypot(p.x - q.x, p.y - q.y);
  }));
  const crosses = (() => {
    const seg = (a, b, c, d) => {
      const d1 = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      const d2 = (b.x - a.x) * (d.y - a.y) - (b.y - a.y) * (d.x - a.x);
      const d3 = (d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x);
      const d4 = (d.x - c.x) * (b.y - c.y) - (d.y - c.y) * (b.x - c.x);
      return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0));
    };
    return pts.length === 4 ? (seg(pts[0], pts[1], pts[2], pts[3]) || seg(pts[1], pts[2], pts[3], pts[0])) : false;
  })();
  const canvasArea = w * h;
  if (crosses) return { ok: false, reason: 'الترتيب غلط: النقاط بتتقاطع. اضغط الأركان بالترتيب حوالين الملعب (مثلًا: أعلى يسار → أعلى يمين → أسفل يمين → أسفل يسار).' };
  if (minGap < Math.sqrt(canvasArea) * 0.03) return { ok: false, reason: 'نقطتين قريبين جدًا من بعض — كل نقطة لازم تكون على ركن مختلف.' };
  if (area < canvasArea * 0.02) return { ok: false, reason: 'المساحة بين النقاط صغيرة جدًا على الملعب اللي في الصورة — راجع النقاط.' };
  return { ok: true, area };
}

const AN_W = 960;           // cap on the analysis canvas width (all image coords live here)
const AN_MIN_W = 320;       // floor: below this the player is too few pixels to track
// The analysis canvas follows the width the video is actually shown at, capped at
// AN_W. A 390-wide phone was paying for 960x540 of pixels it never displays:
// measured 84.5 ms/frame at 960x540 vs 36.8 ms at 390x219, with the same 60/60
// confident frames and 1.7 -> 2.5 px centre error on a 30 px wide player.
// CSS pixels on purpose: the cost is per analysis pixel, and a phone's 2.6x DPR
// would put us straight back at 960.
function analysisWidth() {
  const shown = videoEl && videoEl.clientWidth ? videoEl.clientWidth : AN_W;
  return Math.max(AN_MIN_W, Math.min(AN_W, Math.round(shown)));
}
let ctx = null, videoEl = null, canvasEl = null, running = false, cancelRun = false;
let seeds = [];             // {id,label,team,playerId,x,y,kind}
let calibPts = [];          // {x,y}
let presetPoints = [];
let tracker = null;
let seedFrameImage = null;

// One real file input, visible on the screen. A hidden input behind a label is
// the first thing an in-app browser drops, and then the button looks dead.
function filePickerHint() {
  const blocked = filePickerBlocker();
  return `<label class="field" style="margin-top:10px">أو اختار الملف من هنا مباشرة
    <input type="file" id="vidFile" accept="video/*" style="display:block;margin-top:6px;width:100%;padding:10px;border:1px solid var(--line);border-radius:10px;background:#0f172a;color:#e6edf7;font-size:15px">
  </label>
  ${blocked ? `<div class="errbox" style="margin-top:8px">${blocked} اضغط ⋮ فوق واختار «فتح في Chrome»، وبعدها ارجع لنفس اللينك.</div>` : ''}`;
}

export const video = {
  title: 'تحليل الفيديو',
  async render() {
    // No match list in the way: a session is created on the spot, named, and the
    // upload screen opens. It can be attached to a real match afterwards.
    if (!state.match) await ensureSession();
    if (!state.video) {
      return `<h2>فيديو المباراة</h2>
        <div class="card" style="margin-top:10px">
          <p class="muted small">اختر ملف فيديو المباراة من جهازك. يُحفظ داخل قاعدة البيانات المحلية، ويُستورد مرة واحدة.</p>
          <label class="btn" for="vidFile" style="display:inline-block">تحميل فيديو وتحليله</label>
          ${filePickerHint()}
          <p class="muted small" style="margin-top:8px">بعد الرفع بيبدأ الكشف التلقائي على أول 60 ثانية من غير أي خطوات زيادة.
          نصيحة: فيديو بزاوية ثابتة (كاميرا ثابتة أو حامل) يعطي أفضل معايرة وتتبع.</p>
        </div>`;
    }
    const v = state.video;
    // A stored record can keep its name and lose its bytes. The screen used to show the
    // name and the saved calibration over a video that could not play, so the tracking
    // button did nothing and nothing said why. Say it, and point at the fix.
    if (v.missingBlob) {
      return `<h2>فيديو المباراة</h2>
        <div class="card" style="margin-top:10px">
          <p class="small" style="color:#ff8a80">الفيديو المحفوظ «${v.name ?? 'بدون اسم'}» ناقص — الملف مش موجود على الجهاز. ارفعه تاني.</p>
          <label class="btn" for="vidFile" style="display:inline-block">ارفع الفيديو تاني</label>
          ${filePickerHint()}
        </div>`;
    }
    return `
      <div class="between"><h2>تحليل الفيديو — ${matchTitle(state.match, state.video?.name || 'تحليل فيديو')}</h2>
        <div class="row"><span class="badge">${v.name}</span><span class="badge">${bytes(v.size)}</span>
        <button class="link" id="delVid">حذف الفيديو</button></div></div>

      <div class="video-wrap" style="margin-top:10px">
        <video id="vid" controls playsinline preload="metadata"></video>
        <p id="vidErr" class="small" style="color:var(--red);margin-top:6px"></p>
        <canvas id="overlay" class="overlay"></canvas>
      </div>
      <div class="row" style="margin-top:8px">
        <span class="badge mono" id="tNow">00:00</span>
        <button class="btn small ghost" id="frameBtn">التقاط الإطار الحالي</button>
        <button class="btn small ghost" id="playPause">تشغيل/إيقاف</button>
        <span class="spacer"></span>
        <span class="muted small">${state.calib ? 'معايرة محفوظة ✓' : 'لا معايرة'}</span>
      </div>

      <div class="row" style="margin-top:12px;gap:6px">
        <button class="tab active" data-panel="calib">1) معايرة الملعب</button>
        <button class="tab" data-panel="ptrack">تتبع لاعب</button>
        <button class="tab" data-panel="track">2) التتبع</button>
        <button class="tab" data-panel="preview">3) المعاينة</button>
      </div>

      <div id="panel-calib" class="card" style="margin-top:10px">
        <div class="between"><h3>معايرة الملعب (هوموغرافي من 4 نقاط)</h3>
          <select id="preset" style="max-width:280px">${calibrationPresets(state.match.pitch).map(p => `<option value="${p.id}">${p.name}</option>`).join('')}</select></div>
        <p class="muted small" style="margin-top:6px">اضغط «التقاط الإطار»، ثم انقر على النقاط الأربعة بالترتيب المذكور. تُحوَّل بعدها كل نقطة على الشاشة إلى إحداثيات بالأمتار.</p>
        <p class="muted small" style="margin:6px 0">اضغط على الصورة عند كل نقطة بالترتيب. بعد وضع النقطة تقدر تسحبها بإصبعك، وعلامة الزوم في الركن بتوريك مكانها بالظبط.
        ولو الكاميرا بتشوف نص الملعب بس، اختار «نصف الملعب» من القائمة — الأركان اللي مش ظاهرة في الصورة مينفعش تتحدد.</p>
        <div id="calibTargets" class="row" style="margin:8px 0"></div>
        <div class="calib-wrap"><canvas id="calibCanvas" width="${AN_W}" height="540"></canvas></div>
        <p class="muted small" id="calibHint" hidden>اضغط «التقاط الإطار» الأول عشان صورة الفيديو تظهر هنا وتقدر تنقر النقاط.</p>
        <div class="row" style="margin-top:8px">
          <button class="btn small" id="saveCalib" disabled>حفظ المعايرة</button>
          <button class="btn small ghost" id="undoCalib" disabled>تراجع عن آخر نقطة</button>
          <button class="btn small ghost" id="resetCalib">إعادة النقاط</button>
          <span class="muted small" id="calibMsg"></span>
        </div>
        <p class="muted small" style="margin-top:6px" id="calibOverlayNote"></p>
      </div>

      <div id="panel-track" class="card" style="margin-top:10px;display:none">
        <h3>تتبع اللاعبين <span class="badge" style="background:#3a2f00;color:#e0a800">تجريبي</span></h3>
        <p class="muted small">انقر على كل لاعب في الإطار لإضافة هوية تتبع. بعدها يحافظ المحرك على الهوية بين الإطارات.</p>
        <div class="calib-wrap" style="margin-top:8px"><canvas id="seedCanvas" width="${AN_W}" height="540"></canvas></div>
        <div class="row" style="margin-top:6px;gap:10px">
          <label class="row small" style="gap:6px;align-items:center"><input type="checkbox" id="seedBall"> الهوية التالية كرة</label>
          <span class="muted small">انقر داخل الإطار أعلاه لتحديد اللاعبين.</span>
        </div>
        <div class="row">
          <label class="field">من (ث)<input id="trFrom" type="number" value="0" min="0"></label>
          <label class="field">إلى (ث)<input id="trTo" type="number" placeholder="نهاية المقطع"></label>
          <label class="field">معدل التحليل (إطار/ث)<select id="trFps"><option value="2">2</option><option value="5" selected>5</option><option value="10">10</option></select></label>
        </div>
        <div class="row" style="margin-top:8px">
          <button class="btn small ghost" id="seedFromDetect">هويات من الكشف</button>
          <button class="btn small ghost" id="autoSeed">اقتراح مواقع من الحركة</button>
          <button class="btn small ghost" id="autoTeam">تصنيف الفرق من ألوان القميص</button>
          <button class="btn small ghost" id="clearSeeds">مسح الهويات</button>
          <span class="spacer"></span>
          <span class="badge" id="seedCount">0 هوية</span>
        </div>
        <div id="seedList" class="list" style="margin-top:8px"></div>
        <div class="row" style="margin-top:10px">
          <button class="btn" id="runTrack" ${state.calib ? '' : 'disabled'}>ابدأ التتبع</button>
          <button class="btn small danger" id="stopTrack" style="display:none">إيقاف</button>
          <div class="progress" style="flex:1;min-width:120px"><span id="prog" style="width:0%"></span></div>
          <span class="muted small" id="progTxt"></span>
        </div>
        <p class="muted small" id="camLine" style="margin-top:6px"></p>
        <div class="row" style="margin-top:8px">
          <button class="btn small ghost" id="qcheck">فحص جودة الفيديو</button>
          <span class="badge" id="qBadge" style="display:none"></span>
        </div>
        <p class="muted small" id="qLine" style="margin-top:6px">فحص الجودة بيمشي على ١٢ إطار من المقطع ويقول الكشف شاف إيه فعلًا — تغطية، مش دقة.</p>
      </div>

      <div id="panel-ptrack" class="card" style="margin-top:10px;display:none">
        <h3>تتبع لاعب من نقرة</h3>
        <p class="muted small">دوس على اللاعب في الفيديو تحت. التطبيق ياخد لون قميصه ويتتبعه لوحده. لو فقد الهوية بيقول «ضاع» عند الإطار ومش بيقفز لزميل بنفس اللون.</p>
        <div class="row">
          <label class="field">مدة التتبع (ث)<input id="ptDur" type="number" value="6" min="2" max="20"></label>
          <label class="field">إطارات/ث<select id="ptFps"><option value="8">8</option><option value="12" selected>12</option><option value="25">25</option></select></label>
          <span class="spacer"></span>
          <button class="btn small danger" id="ptStop" style="display:none">إيقاف</button>
        </div>
        <p class="small" id="ptStatus">لسه مفيش لاعب متحدد.</p>
        <button class="btn small" id="ptContinue" style="margin-top:6px">كمّل من هنا على نفس اللاعب</button>
        <p class="muted small" style="margin-top:4px">الخطوة دي بتحتاج معايرة الملعب عشان تحوّل الحركة لمترات؛ من غير معايرة بتقيس المسار بالبكسل بس.</p>
        ${state.calib ? '' : '<p class="warnbox" style="margin-top:8px">التتبع يحتاج معايرة أولًا لتحويل المواضع إلى أمتار.</p>'}
        ${state.track ? `<p class="okbox" style="margin-top:8px">يوجد تتبع محفوظ: ${state.track.frames.length} إطار · ${state.track.players.length} هوية · ${timeFmt(state.track.frames.at(-1)?.t ?? 0)}</p>` : ''}

        <hr style="margin:16px 0;border:none;border-top:1px solid #24313a">
        <h3>تتبع الكورة تلقائي</h3>
        <p class="muted small">الكشف بيمشي على ٤ أرباع في كل إطار. القياس على ٦٥ إطار حقيقية: الإطار كامل بيدّي الكورة فوق العتبة في ٣١ إطار، والأرباع بتدّي ٤٥ — التقسيم هو اللي بيفرق، مش التكبير.
        الإطار اللي الثقة فيه أقل من العتبة بيتعلّم «غير مؤكد»، واللي مفيش فيه قراءة خالص بيتسجل مفقود ومش بيتحط له مكان مخترع.</p>
        <div class="row">
          <label class="field">مدة (ث)<input id="btDur" type="number" value="3" min="1" max="20"></label>
          <label class="field">إطارات/ث<select id="btFps"><option value="2">2</option><option value="4" selected>4</option><option value="8">8</option></select></label>
          <span class="spacer"></span>
          <button class="btn small" id="btRun">تتبع الكورة</button>
          <button class="btn small danger" id="btStop" style="display:none">إيقاف</button>
        </div>
        <p class="small" id="btStatus">الكشف محتاج تحميل الموديل مرة واحدة، وبعدها بيتخزن على الجهاز.</p>
        <p class="muted small" id="btCounts"></p>
      </div>

      <div id="panel-preview" class="card" style="margin-top:10px;display:none">
        <h3>معاينة التتبع فوق الفيديو</h3>
        <p class="muted small">شغّل الفيديو وستظهر مواضع اللاعبين المتتبعة. النقاط الباهتة تعني ثقة منخفضة.</p>
        <div id="prevLegend" class="row"></div>
      </div>
    `;
  },

  mount(root) {
    videoEl = $('#vid', root);
    canvasEl = $('#calibCanvas', root);
    // Declared up here on purpose: refreshTargets() below paints through drawFrame(),
    // which reads dragIdx. While the declaration sat further down, the first paint
    // after the video's metadata arrived threw "Cannot access 'dragIdx' before
    // initialization" and the calibration overlay stayed blank.
    let dragIdx = -1;
    // Whether a real frame has been painted into the calibration canvas. readyState
    // alone is not enough: loadeddata can fire before the first paint, and the canvas
    // then stayed empty while the hint said everything was fine.
    let framePainted = false;
    // Size the analysis canvas to the video's displayed width. Points the user
    // already placed are in the old pixel grid, so they are scaled with it rather
    // than thrown away; the homography is rebuilt from the scaled corners.
    const applyAnalysisSize = () => {
      if (!canvasEl || !videoEl || !videoEl.videoWidth || !document.body.contains(canvasEl)) return;
      const w = analysisWidth();
      // #48: a saved calibration is in the pixel grid of the canvas it was drawn on.
      // Opened at another width it used to be used as-is, which put every metre off by
      // that factor while the number still looked normal. Rescale it to this grid.
      if (state.calib?.H && state.calib.canvas?.w && state.calib.canvas.w !== w) {
        const fixed = rescaleH(state.calib.H, w / state.calib.canvas.w);
        if (fixed) {
          state.calib = { ...state.calib, H: fixed, canvas: { w, h: Math.round(w * videoEl.videoHeight / videoEl.videoWidth) } };
        }
      }
      const k = canvasEl.width ? w / canvasEl.width : 1;
      if (k !== 1) {
        calibPts = calibPts.map(p => ({ x: p.x * k, y: p.y * k }));
        seeds = seeds.map(s => ({ ...s, x: s.x * k, y: s.y * k }));
      }
      canvasEl.width = w;
      canvasEl.height = Math.round(w * videoEl.videoHeight / videoEl.videoWidth);
      canvasEl._H = null;
      ctx = canvasEl.getContext('2d');
      syncOverlay(root, videoEl);
      if (calibPts.length === 4) finishCalib();
      drawFrame();
    };
    if (state.video && state.video.blob instanceof Blob) {
      const url = URL.createObjectURL(state.video.blob);
      videoEl.src = url;
      videoEl.addEventListener('loadeddata', () => { drawFrame(); updateCalibHint(); });
      videoEl.addEventListener('loadedmetadata', async () => {
        const dur = await videoDuration(videoEl);
        applyAnalysisSize();
        window.addEventListener('resize', applyAnalysisSize);
        window.addEventListener('orientationchange', applyAnalysisSize);
        if (!$('#trTo').value) {
          if (dur > 0) $('#trTo').value = Math.floor(dur);
          else toast('لم يتمكن المتصفح من قراءة مدة الفيديو — اكتب نهاية المقطع بالثواني قبل التتبع', 'warn', 6000);
        }
        ctx = canvasEl.getContext('2d');
        drawFrame();
        // deep link from the analysis screens: #/video?t=12.3 jumps to that moment
        const want = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('t'));
        if (Number.isFinite(want) && want > 0 && (dur <= 0 || want < dur)) {
          try { videoEl.currentTime = want; } catch { /* seek before metadata settles */ }
          $('#tNow').textContent = timeFmt(want);
        }
      });
      videoEl.addEventListener('error', () => {
        const code = videoEl.error?.code;
        const why = code === 4
          ? 'صيغة الفيديو غير مدعومة في هذا المتصفح — جرّب MP4 (H.264) أو WebM.'
          : 'تعذر تشغيل الفيديو.';
        toast(why, 'err', 8000);
        const box = $('#vidErr', root);
        if (box) box.textContent = why;
      });
      videoEl.addEventListener('timeupdate', () => {
        $('#tNow').textContent = timeFmt(videoEl.currentTime);
        drawOverlay();
      });
    } else {
      $('#vidFile')?.addEventListener('change', async e => {
        const f = e.target.files[0];
        if (!f) return;
        if (!(await allow('video.import', 'استيراد فيديو'))) return;
        toast('جارٍ حفظ الفيديو…', 'info');
        await db.put('videos', {
          matchId: state.matchId, name: f.name, type: f.type, size: f.size,
          blob: f, addedAt: new Date().toISOString(),
        });
        await db.audit('محلل', 'استيراد فيديو', f.name);
        await loadMatch();
        toast('تم حفظ الفيديو — جارٍ بدء التحليل التلقائي', 'ok', 4000);
        // No extra taps: land on the detection screen with the auto flag set.
        location.hash = '#/detect?auto=1';
        location.reload();
      });
      return;
    }

    $('#delVid', root)?.addEventListener('click', async () => {
      if (!confirm('حذف فيديو هذه المباراة؟')) return;
      await db.del('videos', state.video.id);
      await loadMatch();
      location.reload();
    });
    $('#playPause', root)?.addEventListener('click', () => videoEl.paused ? videoEl.play() : videoEl.pause());
    $('#frameBtn', root)?.addEventListener('click', () => { drawFrame(); toast('تم التقاط الإطار', 'ok'); });
    $$('[data-panel]', root).forEach(b => b.addEventListener('click', () => {
      $$('[data-panel]', root).forEach(x => x.classList.toggle('active', x === b));
      for (const p of ['calib', 'ptrack', 'track', 'preview']) $('#panel-' + p, root).style.display = p === b.dataset.panel ? '' : 'none';
      if (b.dataset.panel === 'track' || b.dataset.panel === 'calib') { drawFrame(); updateCalibHint(); }
    }));
    // With no video loaded the calibration canvas has nothing to show, so the hint is
    // the only thing on screen that explains why.
    updateCalibHint();

    /* ---- calibration ---- */
    const targets = () => calibrationPresets(state.match.pitch).find(p => p.id === $('#preset', root).value).points;
    const refreshTargets = () => {
      presetPoints = targets();
      calibPts = [];
      $('#calibTargets', root).innerHTML = presetPoints.map((p, i) =>
        `<span class="badge" data-t="${i}">${i + 1}. ${p.name}</span>`).join('');
      $('#saveCalib', root).disabled = true;
      const undoBtn = $('#undoCalib', root); if (undoBtn) undoBtn.disabled = true;
      $('#calibMsg', root).textContent = '';
      canvasEl._H = null;
      const note = $('#calibOverlayNote', root); if (note) note.textContent = '';
      const first = $('#calibTargets', root).querySelector('[data-t="0"]'); if (first) first.classList.add('cur');
      drawFrame();
    };
    $('#preset', root)?.addEventListener('change', refreshTargets);
    refreshTargets();

    // Tapping places a point, and the same finger can drag it until it sits on
    // the right spot. A loupe in the corner shows the pixels under the point, so
    // a phone user can land on a line instead of next to it.
    const hitRadius = () => Math.max(16, canvasEl.width * 0.02);
    const localPt = e => canvasPoint(e.clientX, e.clientY, canvasEl.getBoundingClientRect(), canvasEl.width, canvasEl.height);
    const finishCalib = () => {
      for (const b of $$('[data-t]', root)) b.classList.remove('cur');
      const undo = $('#undoCalib', root); if (undo) undo.disabled = !calibPts.length;
      const note = $('#calibOverlayNote', root);
      if (calibPts.length < presetPoints.length) {
        const next = $('#calibTargets', root).querySelector(`[data-t="${calibPts.length}"]`);
        if (next) next.classList.add('cur');
        canvasEl._H = null;
        if (note) note.textContent = '';
        return;
      }
      const H = homographyDLT(calibPts, presetPoints);
      if (!H.ok) {
        $('#calibMsg', root).innerHTML = `<span style="color:var(--red)">${H.reason}</span>`;
        canvasEl._H = null; return;
      }
      const quad = quadSanity(calibPts, canvasEl.width, canvasEl.height);
      if (!quad.ok) {
        $('#calibMsg', root).innerHTML = `<span style="color:var(--red)">${quad.reason}</span>`;
        canvasEl._H = null; return;
      }
      // With exactly four points the homography passes through all of them, so the
      // residual is zero whatever you tapped. Showing "0 m" as a quality score
      // would be a number that cannot fail; the drawn pitch is the real check.
      // The paint on the frame is the one check that can fail, so the four points
      // are measured against the detected markings and nudged onto them. When the
      // frame has no markings to measure, the manual calibration stands unchanged
      // and the screen says why instead of showing a number it cannot back.
      let Huse = H, lineReport = '';
      try {
        const frameCanvas = document.createElement('canvas');
        frameCanvas.width = canvasEl.width; frameCanvas.height = canvasEl.height;
        frameCanvas.getContext('2d').drawImage(videoEl, 0, 0, frameCanvas.width, frameCanvas.height);
        const ac = autoCalibrate({
          img: frameCanvas.getContext('2d').getImageData(0, 0, frameCanvas.width, frameCanvas.height),
          corners: calibPts, targets: presetPoints, dims: state.match?.pitch || undefined,
        });
        const lineTxt = c => `<b>${c.linesHit}/${c.lines}</b> خط (${Math.round(c.coverage * 100)}٪ من ${c.hits}/${c.samples} عيّنة)`;
        if (ac.ok && ac.applied) {
          lineReport = `<br>خطوط الملعب: ${lineTxt(ac.after)} — كانت ${lineTxt(ac.before)}. النقاط اتظبطت ${ac.meanMove} بكسل في المتوسط.`;
          calibPts = ac.corners.map(p => ({ x: p.x, y: p.y }));
          Huse = { ok: true, H: ac.H, rms: H.rms };
        } else if (ac.ok) {
          lineReport = `<br>خطوط الملعب: ${lineTxt(ac.before)} — مفيش تحسين كفاية، النقاط زي ما هي.`;
        } else {
          lineReport = `<br>مش قادر أتحقق من الخطوط: ${ac.reason}. المعايرة اليدوية زي ما هي.`;
        }
      } catch (e) { lineReport = `<br>فحص الخطوط فشل: ${e.message}.`; }

      const msg = presetPoints.length === 4
        ? 'النقاط الأربعة اتحسبت. <b>مفيش رقم دقة من النقاط نفسها</b> — أربع نقاط بتعدّي من نفسها دايماً. الدليل هو الخطوط البيضاء على الصورة: لازم تنطبق على خطوط الملعب.'
        : `خطأ إعادة الإسقاط: <b>${fmt(H.rms, 2)} م</b> ${H.rms < 1 ? '— معايرة جيدة' : H.rms < 2.5 ? '— مقبولة' : '— ضعيفة، أعد النقر بدقة'}`;
      $('#calibMsg', root).innerHTML = msg + lineReport + calibFitReport();
      $('#saveCalib', root).disabled = false;
      canvasEl._H = Huse;
      drawFrame();
      if (note) note.textContent = 'الخطوط المرسومة على الصورة هي الملعب المحسوب من نقاطك. لو مش منطبقة على خطوط الملعب الحقيقية، اسحب النقاط لحد ما تنطبق — الخطأ بالأمتار لوحده مش دليل إن المعايرة صح.';
    };
    canvasEl.addEventListener('pointerdown', e => {
      if ($('#panel-calib', root).style.display === 'none') return;
      const pt = localPt(e);
      if (!pt) return;
      e.preventDefault();
      const r = hitRadius();
      let near = -1, nd = Infinity;
      calibPts.forEach((p, i) => { const d = Math.hypot(p.x - pt.x, p.y - pt.y); if (d < nd) { nd = d; near = i; } });
      if (near >= 0 && nd <= r * 1.8) dragIdx = near;
      else if (calibPts.length < presetPoints.length) {
        calibPts.push(pt); dragIdx = calibPts.length - 1;
        const badge = $(`[data-t="${dragIdx}"]`, root); if (badge) badge.classList.add('ok');
      } else return;
      try { canvasEl.setPointerCapture(e.pointerId); } catch { /* older browsers */ }
      drawFrame();
    });
    canvasEl.addEventListener('pointermove', e => {
      if (dragIdx < 0) return;
      const pt = localPt(e);
      if (!pt) return;
      e.preventDefault();
      calibPts[dragIdx] = pt;
      drawFrame();
    });
    const endDrag = () => { if (dragIdx < 0) return; dragIdx = -1; finishCalib(); drawFrame(); };
    canvasEl.addEventListener('pointerup', endDrag);
    canvasEl.addEventListener('pointercancel', endDrag);
    $('#undoCalib', root)?.addEventListener('click', () => {
      calibPts.pop();
      $$('[data-t]', root).forEach((b, i) => b.classList.toggle('ok', i < calibPts.length));
      finishCalib(); drawFrame();
    });

    $('#resetCalib', root)?.addEventListener('click', refreshTargets);
    $('#saveCalib', root)?.addEventListener('click', async () => {
      const H = canvasEl._H;
      if (!H?.ok) return;
      // #48: keyed by match + the canvas width it was drawn on. With no id every save
      // added a row, and the load took the first one, so a second save could keep
      // handing back the older homography — drawn on another pixel grid.
      const w = canvasEl.width, h = canvasEl.height;
      await db.put('calibrations', {
        id: `cal:${state.matchId}:${w}`,
        matchId: state.matchId, H: H.H, rms: H.rms, imagePoints: calibPts,
        canvas: { w, h },
        pitchPoints: presetPoints.map(p => ({ x: p.x, y: p.y })), preset: $('#preset', root).value,
        createdAt: new Date().toISOString(),
      });
      await loadMatch();
      toast('تم حفظ المعايرة', 'ok');
      location.reload();
    });

    /* ---- tracking ---- */
    const seedListEl = $('#seedList', root);
    const renderSeeds = () => {
      $('#seedCount', root).textContent = seeds.length + ' هوية';
      seedListEl.innerHTML = seeds.map((s, i) => `
        <div class="item" style="cursor:default">
          <div class="row"><span class="badge ${s.team === 'A' ? 'ok' : 'blue'}">${s.team === 'A' ? 'فريقنا' : 'الخصم'}</span>
            <strong>${s.label}</strong>${s.kind === 'ball' ? '<span class="badge warn">كرة</span>' : ''}</div>
          <div class="row">
            <select data-team="${s.id}" style="width:auto">${['A', 'B'].map(t => `<option value="${t}" ${s.team === t ? 'selected' : ''}>${t === 'A' ? 'فريقنا' : 'الخصم'}</option>`).join('')}</select>
            <select data-player="${s.id}" style="width:auto"><option value="">— لاعب —</option>
              ${state.players.map(p => `<option value="${p.id}" ${s.playerId === p.id ? 'selected' : ''}>${p.name}</option>`).join('')}</select>
            <button class="link" data-del="${s.id}" style="color:var(--red)">حذف</button>
          </div>
        </div>`).join('');
      $$('[data-team]', seedListEl).forEach(sel => sel.addEventListener('change', e => {
        const s = seeds.find(x => x.id === sel.dataset.team); s.team = e.target.value; drawFrame();
      }));
      $$('[data-player]', seedListEl).forEach(sel => sel.addEventListener('change', e => {
        const s = seeds.find(x => x.id === sel.dataset.player); s.playerId = e.target.value || null;
      }));
      $$('[data-del]', seedListEl).forEach(b => b.addEventListener('click', () => {
        seeds = seeds.filter(x => x.id !== b.dataset.del); renderSeeds(); drawFrame();
      }));
    };

    // seed by tapping the frame
    const onSeedClick = e => {
      const src = e.currentTarget;
      if (!src || !src.getBoundingClientRect) return;
      if ($('#panel-track', root).style.display === 'none') return;
      if (calibPts.length && calibPts.length < presetPoints.length) return;
      const pt = canvasPoint(e.clientX, e.clientY, src.getBoundingClientRect(), canvasEl.width, canvasEl.height);
      if (!pt) return;
      const { x, y } = pt;
      const kind = $('#seedBall', root)?.checked ? 'ball' : 'player';
      const s = {
        id: 'tr' + Math.random().toString(36).slice(2, 8),
        label: kind === 'ball' ? 'الكرة' : '#' + (seeds.filter(v => v.kind !== 'ball').length + 1),
        team: 'A', playerId: null, x, y, kind,
      };
      seeds.push(s);
      renderSeeds();
      drawFrame();
    };
    canvasEl.addEventListener('click', onSeedClick);
    $('#seedCanvas', root)?.addEventListener('click', onSeedClick);

    $('#clearSeeds', root)?.addEventListener('click', () => { seeds = []; renderSeeds(); drawFrame(); });

    $('#seedFromDetect', root)?.addEventListener('click', async () => {
      const rows = await db.byIndex('detections', 'matchId', state.matchId);
      const det = rows.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
      if (!det?.frames?.length) {
        toast('مفيش كشف محفوظ — شغّل شاشة «الكشف الذكي» الأول', 'warn', 6000);
        return;
      }
      const from = Number($('#trFrom', root).value) || 0;
      let best = null, bd = Infinity;
      for (const f of det.frames) { const d = Math.abs(f.t - from); if (d < bd) { bd = d; best = f; } }
      if (!best) { toast('نتيجة الكشف فاضية', 'warn'); return; }
      const srcW = det.video?.w || videoEl.videoWidth || canvasEl.width;
      const k = canvasEl.width / srcW;
      const cands = best.boxes
        .filter(b => b.c === 0 && b.h * k >= 18)
        .sort((a, b) => (b.w * b.h) - (a.w * a.h))
        .slice(0, 22);
      if (!cands.length) { toast('الكشف ملقاش لاعبين كبار كفاية في الإطار ده', 'warn', 6000); return; }
      await seek(videoEl, best.t);
      seeds = [];
      for (const b of cands) {
        seeds.push({
          id: 'tr' + Math.random().toString(36).slice(2, 8),
          label: '#' + (seeds.length + 1), team: 'A', playerId: null,
          x: Math.round((b.x + b.w / 2) * k), y: Math.round((b.y + b.h / 2) * k), kind: 'player',
          conf: b.s,
        });
      }
      renderSeeds(); drawFrame();
      toast(`أُضيف ${seeds.length} لاعب من الكشف عند ${timeFmt(best.t)} — راجع الهويات وعدّل الفرق`, 'ok', 6000);
    });

    $('#autoSeed', root)?.addEventListener('click', async () => {
      if (!seedFrameImage) { toast('التقط الإطار أولًا', 'warn'); return; }
      const t = videoEl.currentTime;
      await seek(videoEl, Math.min(videoEl.duration - 0.05, t + 0.6));
      const img2 = grabGray();
      await seek(videoEl, t);
      const cands = motionCandidates(img2, seedFrameImage, { threshold: 26, minArea: 120, maxCandidates: 24 });
      if (!cands.length) { toast('لم أجد حركة كافية — حرّك الإطار الزمني أو انقر يدويًا', 'warn'); return; }
      for (const c of cands) {
        seeds.push({ id: 'tr' + Math.random().toString(36).slice(2, 8), label: '#' + (seeds.length + 1), team: 'A', playerId: null, x: c.x, y: c.y, kind: 'player', conf: c.conf });
      }
      renderSeeds(); drawFrame();
      toast(`أُضيفت ${cands.length} هوية مقترحة من الحركة — احذف ما ليس لاعبًا`, 'ok', 5000);
    });

    $('#autoTeam', root)?.addEventListener('click', () => {
      if (!seedFrameImage) { toast('التقط الإطار أولًا', 'warn'); return; }
      const fake = seeds.filter(s => s.kind !== 'ball').map(s => {
        const t = new Tracker();
        const k = kitSample({ data: seedFrameImage.rgba, width: seedFrameImage.width, height: seedFrameImage.height }, s.x, s.y, 26);
        return { kit: k, team: null, id: s.id };
      });
      const res = assignTeams(fake);
      if (!res.ok) { toast(res.reason ?? 'تعذر تصنيف الفرق', 'warn'); return; }
      for (const f of fake) { const s = seeds.find(x => x.id === f.id); if (s) s.team = f.team ?? 'A'; }
      renderSeeds(); drawFrame();
      toast(`صُنّفت الفرق من الألوان (${res.a} / ${res.b}) — راجعها وعدّل إن لزم`, 'ok', 5000);
    });

    $('#runTrack', root)?.addEventListener('click', async () => {
      if (!seeds.length) { toast('أضف هوية لاعب واحدة على الأقل', 'warn'); return; }
      const fps = Number($('#trFps', root).value);
      const from = Number($('#trFrom', root).value) || 0;
      const to = Number($('#trTo', root).value) || await videoDuration(videoEl);
      if (!(to > from)) {
        toast('مدة الفيديو غير معروفة — اكتب نهاية المقطع بالثواني ثم شغّل التتبع', 'err', 6000);
        return;
      }
      const total = Math.floor((to - from) * fps);
      if (total > 3000) { toast('المقطع طويل جدًا لهذه المعالجة — قلّل المدة أو معدل الإطارات', 'err'); return; }
      running = true; cancelRun = false;
      $('#runTrack', root).disabled = true;
      $('#stopTrack', root).style.display = '';
      await runTracking({ fps, from, to, total, root });
    });
    $('#stopTrack', root)?.addEventListener('click', () => { cancelRun = true; });

    // Coverage check: run the real detector on spread frames and report what it
    // found. It says nothing about positional accuracy - that needs labelled
    // ground truth - and the wording on screen keeps that distinction.
    $('#qcheck', root)?.addEventListener('click', async () => {
      const line = $('#qLine', root), btn = $('#qcheck', root);
      if (!line || !btn) return;
      btn.disabled = true;
      line.textContent = 'بيحمّل الموديل ويفحص ١٢ إطار… (أول مرة بينزّل الموديل مرة واحدة)';
      try {
        const det = new Detector({ size: 640 });
        await det.load(p => { line.textContent = `بيحمّل الموديل… ${Math.round((p.pct ?? 0) * 100)}%`; });
        const dur = await videoDuration(videoEl);
        const n = 12, samples = [];
        for (let i = 0; i < n; i++) {
          const t = dur ? (dur * i) / n : 0;
          await seek(videoEl, t);
          const r = await det.detect(videoEl);
          samples.push({ t, persons: r.boxes.filter(b => b.cls === 0).length, ball: r.boxes.some(b => b.cls === 32), ms: r.ms });
          line.textContent = `بيفحص… ${i + 1} من ${n}`;
        }
        const q = qualityFromSamples(samples);
        line.textContent = qualityText(q);
        const badge = $('#qBadge', root);
        if (badge) {
          badge.style.display = '';
          badge.textContent = q.verdict === 'good' ? 'مناسب' : q.verdict === 'partial' ? 'جزئي' : 'مش كفاية';
        }
        state.qcheck = q;
      } catch (e) {
        line.textContent = `فحص الجودة فشل: ${e.message}`;
      } finally {
        btn.disabled = false;
      }
    });

    /* ---- preview ---- */
    if (state.track) {
      const camEl0 = $('#camLine', root);
      if (camEl0 && state.track.cam) camEl0.innerHTML = camSummaryHTML(state.track.cam);
      const legend = $('#prevLegend', root);
      if (legend) {
        legend.innerHTML = state.track.players.map(p => `<span class="badge ${p.team === 'A' ? 'ok' : 'blue'}">${p.label} — ${p.team === 'A' ? 'فريقنا' : 'الخصم'}</span>`).join('');
      }
    }

    /* ---- helpers ---- */
    // The projected model on the frame is the check the analyst can trust. An
    // automatic "agreement" percentage was tried and rejected: on a calibration
    // that visibly sits on the paint it scored 13%, so that number would have told
    // users their correct calibration was wrong. Nothing here reports it.
    function calibFitReport() {
      return '';
    }

    // Project the pitch model through the inverse homography so it lands on the
    // frame. If the markings line up, the calibration is right; if they float off
    // the paint, the points are wrong no matter what the metre error says.
    function drawPitchFit() {
      const inv = invert3(canvasEl._H.H);
      if (!inv) return;
      const dims = state.match?.pitch || { length: 105, width: 68 };
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 2;
      ctx.shadowColor = 'rgba(0,0,0,0.7)'; ctx.shadowBlur = 3;
      for (const poly of pitchModelPolylines(dims)) {
        ctx.beginPath();
        let started = false;
        for (const [px, py] of poly) {
          const p = applyH(inv, { x: px, y: py });
          if (!p || !isFinite(p.x) || !isFinite(p.y) || Math.abs(p.x) > 20000 || Math.abs(p.y) > 20000) { started = false; continue; }
          if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // Magnified view of the pixels under the point being dragged.
    function drawLoupe() {
      const p = calibPts[dragIdx];
      if (!p) return;
      const R = 72, Z = 4;
      const cx = canvasEl.width - R - 16, cy = R + 16;
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
      ctx.fillStyle = '#000'; ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
      try {
        const sx = videoEl.videoWidth / canvasEl.width, sy = videoEl.videoHeight / canvasEl.height;
        ctx.drawImage(videoEl,
          (p.x - R / Z) * sx, (p.y - R / Z) * sy, ((R * 2) / Z) * sx, ((R * 2) / Z) * sy,
          cx - R, cy - R, R * 2, R * 2);
      } catch { /* frame not ready */ }
      ctx.restore();
      ctx.save();
      ctx.strokeStyle = '#39d98a'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy); ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('نقطة ' + (dragIdx + 1) + ' — ' + (presetPoints[dragIdx]?.name ?? ''), cx, cy + R + 16);
      ctx.restore();
    }

    // The calibration canvas used to stay blank until «التقاط الإطار» was pressed: the
    // only paint ran on loadedmetadata, before the first frame was decodable, and
    // nothing repainted after it. On a phone that reads as a broken screen — the
    // instructions say "tap the image" and the image is empty. Now the frame is painted
    // as soon as one exists, and when none does the hint says what to press.
    function updateCalibHint() {
      const h = $('#calibHint', root);
      if (!h) return;
      h.hidden = !!(framePainted && videoEl && videoEl.readyState >= 2);
    }

    async function drawFrame() {
      if (!ctx && canvasEl) ctx = canvasEl.getContext('2d');
      if (!ctx) return;
      try { ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height); framePainted = true; } catch { /* frame not ready */ }
      seedFrameImage = grabGray();
      // calibration points
      calibPts.forEach((p, i) => {
        ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(57,217,138,.9)'; ctx.fill();
        ctx.fillStyle = '#04120b'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(String(i + 1), p.x, p.y);
      });
      // the pitch model projected through the calibration points
      if (canvasEl._H?.ok) drawPitchFit();
      if (dragIdx >= 0) drawLoupe();
      // keep the tracking panel's frame in sync so players can be tapped there
      const sc = $('#seedCanvas', root);
      if (sc) {
        try {
          const sctx = sc.getContext('2d');
          sctx.drawImage(canvasEl, 0, 0, sc.width, sc.height);
          for (const sd of seeds) {
            const k = sc.width / canvasEl.width;
            sctx.beginPath(); sctx.arc(sd.x * k, sd.y * k, 9, 0, Math.PI * 2);
            sctx.strokeStyle = sd.team === 'A' ? '#39d98a' : '#4aa8ff'; sctx.lineWidth = 2; sctx.stroke();
            sctx.fillStyle = '#fff'; sctx.font = '10px sans-serif'; sctx.textAlign = 'center';
            sctx.fillText(sd.label, sd.x * k, sd.y * k - 12);
          }
        } catch { /* canvas not ready */ }
      }
      // seeds
      for (const s of seeds) {
        ctx.beginPath(); ctx.arc(s.x, s.y, 9, 0, Math.PI * 2);
        ctx.strokeStyle = s.team === 'A' ? '#39d98a' : '#4aa8ff'; ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = '#fff'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(s.label, s.x, s.y - 12);
      }
    }

    function grabGray() {
      if (!ctx) return null;
      const w = canvasEl.width, h = canvasEl.height;
      const img = ctx.getImageData(0, 0, w, h);
      const g = toGray(img);
      return { gray: g.gray, rgba: img.data, width: w, height: h };
    }

    /* ---- tap a player on the video and follow him ---- */
    let ptRun = null;
    // The last run's per-frame boxes, so the overlay can follow the video after
    // the run instead of freezing on its last frame while the video plays on.
    let ptSteps = null, ptT0 = 0, ptFps = 12, ptKx = 1, ptKy = 1;
    // #42: the frame the run actually ended on, kept as pixels. The overlay used to be painted
    // only from the video's playhead, and the playhead is parked past the last tracked frame
    // after a run, so a finished run showed an empty canvas until the analyst scrubbed. The
    // snapshot needs no seek: it is the frame the trail belongs to.
    let ptSnap = null;
    // While the snapshot is on screen, the playhead must not wipe it: a late timeupdate from the
    // run's last seek cleared the canvas and the finished run looked empty again.
    let ptFrozen = false;
    // #44: re-pointing by hand. After a run that lost frames, the analyst taps the
    // player again and the run continues on the SAME identity, so the gap stays a
    // gap instead of starting a second player path that has to be read separately.
    let ptLastPid = null;
    let ptContinue = false;
    const ptSnapCv = document.createElement('canvas');
    // #35: the centre line in video pixels, kept so it can be repainted every
    // time the overlay is cleared (the video's timeupdate wipes the canvas).
    let ptRibbon = null;
    const ptStatus = (msg, kind) => {
      const n = $('#ptStatus', root); if (!n) return;
      // #46: the same message twice looked like a dead screen — the text did not move,
      // so a second tap on the same wrong spot read as "nothing happened". A repeat
      // blinks once, which is the visible proof that the tap landed.
      const same = n.textContent === msg;
      n.textContent = msg;
      n.style.color = kind === 'bad' ? '#ff8a80' : (kind === 'ok' ? '#3ddc97' : '');
      if (same) {
        n.style.transition = 'none'; n.style.opacity = '0.25';
        requestAnimationFrame(() => { n.style.transition = 'opacity .25s'; n.style.opacity = '1'; });
      }
    };
    async function frameRGBA(t) {
      // #46: a seek that never fired its event hung this await, and a hung run left
      // ptRun set for the rest of the session. Bounded, so the loop always moves on.
      if (t != null) await Promise.race([seek(videoEl, t), new Promise(r => setTimeout(r, 3000))]);
      ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
      const img = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height);
      return { rgba: img.data, w: canvasEl.width, h: canvasEl.height };
    }
    async function pickAndTrack(px, py) {
      if (ptRun) return;
      ptFrozen = false;
      // #41: `cancelRun` is set when this screen unmounts and was only cleared by the
      // seed-based tracking button. Come back to the screen, tap a player, and the loop
      // broke on its first frame: "اتتبع 0.0 ثانية · واثق 0 إطار" and no reason why.
      cancelRun = false;
      if (!ctx) { ptStatus('الفيديو لسه مش جاهز.', 'bad'); return; }
      const fps = Number($('#ptFps', root)?.value) || 12;
      const dur = Math.max(2, Math.min(20, Number($('#ptDur', root)?.value) || 6));
      const t0 = videoEl.currentTime;
      const f0 = await frameRGBA(t0);
      // The tap arrives in the video's own pixels; the frame the tracker works on
      // may be a different size (the capture canvas is bigger), so scale it here.
      // Without this the box sits at two-thirds of the real position.
      const vw0 = videoEl.videoWidth || f0.w, vh0 = videoEl.videoHeight || f0.h;
      px = px * (f0.w / vw0); py = py * (f0.h / vh0);
      const boxH = Math.max(8, Math.round(f0.h * 0.08));
      const boxW = Math.max(4, Math.round(boxH * 0.5));
      let box = { x: Math.round(px - boxW / 2), y: Math.round(py - boxH / 2), w: boxW, h: boxH };
      const key = colorKey(f0.rgba, f0.w, f0.h, box);
      if (!key || key.samples < 20) { ptStatus('مفيش لون قميص واضح تحت النقرة — دوس على نص اللاعب.', 'bad'); return; }
      // A tap on the grass or the crowd gives a colour that covers a big slice of
      // the frame, and tracking it follows the pitch instead of a player. Say so
      // instead of reporting a lost player who was never picked up.
      const cover = keyCoverage(f0.rgba, f0.w, f0.h, key);
      if (cover > 0.04) {
        ptStatus(`النقطة دي على ${cover > 0.12 ? 'الخلفية' : 'أرض الملعب'} مش على لاعب (اللون ده مغطي ${(cover * 100).toFixed(0)}٪ من الصورة) — دوس على جسم اللاعب نفسه.`, 'bad');
        return;
      }
      const m0 = colorMask(f0.rgba, f0.w, f0.h, key);
      const ext0 = blobExtent(m0, f0.w, f0.h, box);
      if (ext0 && ext0.h >= 8) box = { x: ext0.x, y: ext0.y, w: ext0.w, h: ext0.h };
      let c0 = 0;
      for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) if (m0[y * f0.w + x]) c0++;
      const refScore = c0 / (box.w * box.h);
      const H = state.calib?.H ?? null;
      // #47: tapping four corners is not a calibration until it is saved, and a run with
      // no saved H silently loses the metres. Say it once, where the run starts.
      if (!H && calibPts.length === 4) toast('المعايرة مش متحفظة — دوس «حفظ المعايرة» عشان المسافة تتحسب بالمتر', 'warn', 4000);
      const ov = syncOverlay(root, videoEl);
      const oc = ov?.getContext('2d');
      const kx = ov ? ov.width / f0.w : 1, ky = ov ? ov.height / f0.h : 1;
      // Green = held with a confident match, amber = the box is a guess (the
      // player was just re-found, so a swap between team-mates is possible),
      // red = lost. The analyst has to be able to see which is which.
      let trail = [];
      const drawBox = (b, state) => {
        if (!oc) return;
        oc.clearRect(0, 0, ov.width, ov.height);
        // The path he actually covered, drawn under the box. Lost frames are not
        // in it, so the line never crosses a gap the tracker did not see.
        if (trail.length > 1) {
          oc.strokeStyle = 'rgba(61,220,151,0.55)'; oc.lineWidth = 2; oc.beginPath();
          trail.forEach((p, i) => { const X = p[0] * kx, Y = p[1] * ky; if (i === 0) oc.moveTo(X, Y); else oc.lineTo(X, Y); });
          oc.stroke();
          drawTrailArrows(oc, trail, kx, ky);
        }
        oc.strokeStyle = state === 'lost' ? '#ff5252' : (state === 'unsure' ? '#f0b429' : '#3ddc97');
        oc.lineWidth = 2;
        oc.strokeRect(b.x * kx, b.y * ky, b.w * kx, b.h * ky);
        if (state === 'unsure') {
          oc.fillStyle = '#f0b429'; oc.font = '11px sans-serif'; oc.textAlign = 'center';
          oc.fillText('غير مؤكد', b.x * kx + (b.w * kx) / 2, b.y * ky - 4);
        }
      };
      ptRun = { stop: false };
      const total = Math.round(dur * fps);
      // The loop itself lives in core/trackrun.js so the offline harness can run
      // exactly the same code over the same clip and its numbers mean something.
      const run = createRun({ key, box, refScore, extent: ext0, frame0: f0, fps, dur, calibH: H });
      trail = run.trail;
      const stopBtn = $('#ptStop', root); if (stopBtn) stopBtn.style.display = '';
      ptStatus(`بيتتبع… 0 من ${total} إطار`);
      // #46: nothing cleared ptRun when the run threw or when one of its seeks never
      // fired. A stuck ptRun then made every later tap on the video return without a
      // word, which reads as a dead screen. The flag is cleared in finally, always.
      try {
      while (!run.done) {
        if (ptRun.stop || cancelRun) break;
        const f = await frameRGBA(t0 + run.i / fps);
        const ev = stepRun(run, f);
        if (!ev.done) ptSnap = new ImageData(new Uint8ClampedArray(f.rgba), f.w, f.h);
        if (ev.draw) drawBox(ev.draw.box, ev.draw.state);
        if (ev.notice === 'suspect') ptStatus('اشتباه تبديل هوية: اللاعب اللي اتلقى ورا اتجاه الجري — الإطارات الجاية متأشرة كغير مؤكدة.', 'bad');
        const p = ev.progress;
        ptStatus(`بيتتبع… ${p.i} من ${p.total} إطار · واثق ${p.conf} · ضاع ${p.lost} · غير مؤكد ${p.unsure}`
          + (p.reacq ? ` · رجعته ${p.reacq} مرة` : ''));
        // #36: one breath per frame, so the stop button and the video controls stay usable.
        await new Promise(r => setTimeout(r, 0));
      }
      const fin = finishRun(run);
      const { steps, conf, lost, unsure, reacq, firstLost } = fin;
      const firstLostT = firstLost == null ? null : (t0 + firstLost / fps).toFixed(2);
      const dist = H ? trackMetres(steps, H, { fps }) : { metres: null, frames: 0, gaps: 0, uncertain: unsure, uncertainSeconds: null, reason: 'no-calibration' };
      const metres = dist.metres == null
        ? (dist.reason === 'too-few-frames' ? 'مش محسوبة (إطارات قليلة)' : 'مش محسوبة (محتاج معايرة الملعب)')
        : `${fmt(dist.metres, 1)} م`
          + (dist.gaps ? ` · ${dist.gaps} فجوة مش محسوبة` : '')
          + (dist.uncertainSeconds ? ` · ${fmt(dist.uncertainSeconds, 1)} ثانية غير مؤكدة` : '');
      // Straightness of the path, shown so nobody reads a hop between two men in
      // the same kit as movement. Over 2.5 the path is called unreliable in words,
      // not just in a number.
      const ps = pathStats(steps);
      const pathTxt = ps.ratio == null ? ''
        : ` · المسار ${ps.ratio}× إزاحته` + (ps.ratio > 2.5 ? ' — مسار غير موثوق' : '');
      // Write the run into the match track first, so the tactical screens and
      // the centre line below work from this run and not from an older one.
      let merged = null;
      if (H && steps?.length) {
        const known = (state.track?.players ?? []).find(p => p.id === ptLastPid);
        const continuing = !!(ptContinue && known);
        const pid = continuing ? ptLastPid : 'trk' + ((state.track?.players?.length ?? 0) + 1);
        merged = mergeRun(state.track?.frames ?? [], steps, {
          t0, fps, H, pid, team: known?.team ?? 'A',
          label: continuing ? known.label : `تتبع ${(state.track?.players?.length ?? 0) + 1}`,
        });
        if (merged.ok) {
          state.track = {
            ...(state.track ?? {}),
            players: [...(state.track?.players ?? []).filter(p => p.id !== pid), merged.player],
            frames: merged.frames,
            canvas: { w: ov?.width ?? f0.w, h: ov?.height ?? f0.h },
            fps,
          };
          // #56: the manual run used to live in memory only, so a reload threw away the
          // analyst's work. It is saved now, under its own key and marked `kind: 'manual'`,
          // so it never overwrites the detector's track for the same match.
          try {
            const canvasW = ov?.width ?? f0.w, canvasH = ov?.height ?? f0.h;
            await db.put('tracks', {
              id: `track:manual:${state.matchId}:${canvasW}`,
              kind: 'manual',
              matchId: state.matchId,
              fps,
              players: [...(state.track?.players ?? []).filter(p => p.id !== pid), merged.player],
              frames: merged.frames,
              canvas: { w: canvasW, h: canvasH },
              cam: { frames: 0, compensated: 0, meanMag: 0, maxMag: 0 },
              calibRms: state.calib?.rms ?? null,
              createdAt: new Date().toISOString(),
            });
            state.trackKinds = ['manual'];
          } catch (err) { ptStatus('التتبع اتحسب بس الحفظ فشل: ' + (err?.message || err), 'bad'); }
          await recompute();
          ptLastPid = pid;
        }
      }
      ptContinue = false;
      // #47: this button used to appear only after a run that had a saved calibration,
      // so a screen with four tapped corners and no button read as broken. It is on the
      // screen from the start now, and it names what is missing when it is pressed.
      // #35: the team's centre line over the clip, drawn on the video itself.
      const cl = centreLine(state.shape?.series ?? []);
      let ribbonTxt = '';
      ptRibbon = null;
      if (oc && cl.ok) {
        const rb = ribbonSegments(cl.samples, H);
        if (rb.ok) {
          const Hinv = invert3(H);
          const centres = [];
          if (Hinv) {
            cl.samples.forEach((s2) => {
              const p = applyH(Hinv, { x: s2.x, y: (s2.yMin + s2.yMax) / 2 });
              if (p) centres.push({ x: p.x, y: p.y });
            });
          }
          ptRibbon = { segments: rb.segments, centres };
          drawRibbon(oc, kx, ky);
          ribbonTxt = ` · خط التمركز اترسم على الفيديو من ${cl.n} إطار (اتحرك ${cl.spread} م على العمق)`
            + (merged?.ok ? ` · اتضاف للتتبع ${merged.added} إطار` : '');
        } else ribbonTxt = ` · خط التمركز: ${rb.reason}`;
      } else if (!cl.ok) ribbonTxt = ` · ${cl.reason}`;
      ptStatus(`اتتبع ${(conf / fps).toFixed(1)} ثانية · واثق ${conf} إطار · ضاع ${lost} إطار`
        + (firstLostT ? ` · أول فقد عند الثانية ${firstLostT}` : ' · مفيش فقد')
        + ` · المسافة ${metres}`
        + pathTxt
        + ribbonTxt
        + (reacq ? ` · لقيت الهوية تاني ${reacq} مرة بعد ما ضاعت` : ''),
        (lost > conf || (dist.uncertainSeconds ?? 0) >= 0.5 || (ps.ratio ?? 0) > 2.5) ? 'bad' : 'ok');
      if (stopBtn) stopBtn.style.display = 'none';
      ptSteps = steps; ptT0 = t0; ptFps = fps; ptKx = kx; ptKy = ky;
      if (oc) drawFrameStrip(oc, steps, ov.width, ov.height);
      // #42: the run ends on the last frame and no timeupdate follows, so the trail and its
      // arrows stayed off the screen until the analyst moved the video. The canvas was empty
      // (0 non-transparent pixels) right after a run of 70 tracked frames. Draw it here, and
      // only after ptRun is cleared: redrawAtTime() refuses to paint while a run is live.
      ptRun = null;
      // #42: draw the frozen last tracked frame with the whole path on it, instead of asking the
      // video's playhead to land somewhere it will not (the webm seek snapped to 6.99 s when the
      // last tracked frame was 5.92 s). The snapshot is the frame the run ended on, so the trail
      // sits on the right picture and a finished run is never an empty canvas.
      drawTrailSnapshot();
      } catch (err) {
        ptStatus('التتبع اتوقف: ' + (err?.message || err), 'bad');
      } finally {
        ptRun = null;
        if (stopBtn) stopBtn.style.display = 'none';
      }
    }
    videoEl?.addEventListener('pointerdown', (e) => {
      // #46: every early return here used to be silent, so a tap that could not
      // start a run looked exactly like a dead screen. Each one says why now.
      if (ptRun) {
        // #46: the running loop rewrites #ptStatus on every frame, so a status line
        // alone is gone before the analyst can read it. The toast sits above the loop.
        const why = 'فيه تتبع شغال دلوقتي — استنى يخلص أو دوس «إيقاف».';
        ptStatus(why, 'bad'); toast(why, 'warn', 4000);
        return;
      }
      if (!canvasEl || !canvasEl.width) { ptStatus('الفيديو لسه مش جاهز للتحليل — استنى ثانية وجرب تاني.', 'bad'); return; }
      const pt = videoPoint(e.clientX, e.clientY, videoEl.getBoundingClientRect(),
        videoEl.videoWidth, videoEl.videoHeight, videoEl.videoWidth, videoEl.videoHeight);
      if (!pt) { ptStatus('النقرة كانت بره صورة الفيديو.', 'bad'); return; }
      pickAndTrack(pt.x, pt.y).catch(err => { ptStatus('التتبع اتوقف: ' + err.message, 'bad'); ptRun = null; });
    });
    $('#ptStop', root)?.addEventListener('click', () => { if (ptRun) ptRun.stop = true; });
    $('#ptContinue', root)?.addEventListener('click', async () => {
      if (ptRun) {
        const why = 'فيه تتبع شغال دلوقتي — استنى يخلص أو دوس «إيقاف».';
        ptStatus(why, 'bad'); toast(why, 'warn', 4000); return;
      }
      // #47: two things can be missing here, and each one is named instead of the
      // button doing nothing.
      if (!state.calib?.H) {
        ptStatus('محتاج معايرة محفوظة الأول: عاير ٤ أركان، وبعدها دوس «حفظ المعايرة». بعد كده الزرار ده بيكمّل المسار على نفس اللاعب.', 'bad');
        return;
      }
      const lastPid = ptLastPid || (state.track?.players ?? []).at(-1)?.id || null;
      if (!lastPid) {
        ptStatus('لسه مفيش مسار: دوس على اللاعب في الفيديو. بعد أول تتبع، الزرار ده بيكمّل عليه بنفس الهوية.', 'bad');
        return;
      }
      ptLastPid = lastPid;
      ptContinue = true;
      // Land on the first frame after the last one that was tracked, so the new tap
      // starts where the identity was lost instead of an arbitrary place.
      const lastT = state.track?.frames?.filter(f => ptLastPid && f.pos?.[ptLastPid]).at(-1)?.t;
      if (Number.isFinite(lastT)) {
        const fps2 = Number($('#ptFps', root)?.value) || 12;
        try { await seek(videoEl, lastT + 1 / fps2); } catch { /* keep the current frame */ }
      }
      ptStatus('دوس على نفس اللاعب في الإطار ده — المسار هيكمّل بنفس الهوية، والفجوة اللي فاتت هتفضل مش محسوبة.');
    });

    // Follow the video: at any moment inside the run, draw the box and the path
    // up to that moment. Outside the run nothing is drawn, so a box can never sit
    // over a frame it does not belong to.
    // The centre line lives in video pixels and is repainted here, otherwise the
    // clearRect above wipes it the moment the video's time moves.
    function drawRibbon(oc3, kx = ptKx, ky = ptKy) {
      if (!ptRibbon || !oc3) return;
      oc3.save();
      oc3.lineWidth = 2; oc3.strokeStyle = 'rgba(255,196,61,0.8)';
      for (const sg of ptRibbon.segments) {
        oc3.beginPath(); oc3.moveTo(sg.x1 * kx, sg.y1 * ky); oc3.lineTo(sg.x2 * kx, sg.y2 * ky); oc3.stroke();
      }
      if (ptRibbon.centres.length > 1) {
        oc3.beginPath(); oc3.strokeStyle = 'rgba(255,196,61,0.4)'; oc3.lineWidth = 1;
        ptRibbon.centres.forEach((p, i) => {
          const X = p.x * kx, Y = p.y * ky;
          if (i) oc3.lineTo(X, Y); else oc3.moveTo(X, Y);
        });
        oc3.stroke();
      }
      oc3.restore();
    }
    // Draw the frozen last tracked frame and the whole path on top of it. No playhead, no seek.
    function drawTrailSnapshot() {
      const ov = syncOverlay(root, videoEl);
      if (!ov) return 0;
      const c = ov.getContext('2d');
      // The analysis canvas already holds the last frame the loop drew (frameRGBA draws into it
      // every frame), so the snapshot is taken from there and never from the video's playhead.
      c.clearRect(0, 0, ov.width, ov.height);
      if (canvasEl && canvasEl.width && canvasEl.height) c.drawImage(canvasEl, 0, 0, ov.width, ov.height);
      ptFrozen = true;
      drawRibbon(c);
      if (!ptSteps) return 0;
      const pts = ptSteps.filter(x => !x.lost && x.w > 0).map(x => [x.x + x.w / 2, x.y + x.h / 2]);
      if (pts.length > 1) {
        c.strokeStyle = 'rgba(61,220,151,0.55)'; c.lineWidth = 2; c.beginPath();
        pts.forEach((p, k) => { const X = p[0] * ptKx, Y = p[1] * ptKy; if (k === 0) c.moveTo(X, Y); else c.lineTo(X, Y); });
        c.stroke();
        drawTrailArrows(c, pts, ptKx, ptKy);
      }
      drawFrameStrip(c, ptSteps, ov.width, ov.height);
      const last = [...ptSteps].reverse().find(x => x.w > 0);
      if (last) {
        c.strokeStyle = last.lost ? '#ff5252' : (last.unsure ? '#f0b429' : '#3ddc97');
        c.lineWidth = 2;
        c.strokeRect(last.x * ptKx, last.y * ptKy, last.w * ptKx, last.h * ptKy);
      }
      return pts.length;
    }
    const redrawAtTime = () => {
      const ov = syncOverlay(root, videoEl);
      if (!ov) return;
      if (ptFrozen) { drawTrailSnapshot(); return; }
      const oc2 = ov.getContext('2d');
      oc2.clearRect(0, 0, ov.width, ov.height);
      drawRibbon(oc2);
      if (!ptSteps || ptRun) return;
      const i = Math.round((videoEl.currentTime - ptT0) * ptFps) - 1;
      if (i < 0 || i >= ptSteps.length) return;
      const pts = ptSteps.slice(0, i + 1).filter(x => !x.lost && x.w > 0)
        .map(x => [x.x + x.w / 2, x.y + x.h / 2]);
      if (pts.length > 1) {
        oc2.strokeStyle = 'rgba(61,220,151,0.55)'; oc2.lineWidth = 2; oc2.beginPath();
        pts.forEach((p, k) => { const X = p[0] * ptKx, Y = p[1] * ptKy; if (k === 0) oc2.moveTo(X, Y); else oc2.lineTo(X, Y); });
        oc2.stroke();
        drawTrailArrows(oc2, pts, ptKx, ptKy);
      }
      drawFrameStrip(oc2, ptSteps, ov.width, ov.height);
      const st = ptSteps[i];
      if (!st || !st.w) return;
      oc2.strokeStyle = st.lost ? '#ff5252' : (st.unsure ? '#f0b429' : '#3ddc97');
      oc2.lineWidth = 2;
      oc2.strokeRect(st.x * ptKx, st.y * ptKy, st.w * ptKx, st.h * ptKy);
    };
    videoEl?.addEventListener('timeupdate', redrawAtTime);
    videoEl?.addEventListener('seeked', redrawAtTime);

    /* ---- automatic ball path: tiled detection, three states, no invented positions ---- */
    let btRun = null, btDet = null;
    const btStatus = (msg, kind) => {
      const n = $('#btStatus', root); if (!n) return;
      n.textContent = msg;
      n.style.color = kind === 'bad' ? '#ff8a80' : (kind === 'ok' ? '#3ddc97' : '');
    };
    async function ensureDetector() {
      if (btDet?.ready) return btDet;
      btStatus('بيحمّل الموديل…');
      const d = new Detector({ conf: 0.25, ballConf: 0.02 });
      await d.load(p => { if (p.total) btStatus(`بيحمّل الموديل… ${Math.round((p.pct || 0) * 100)}%`); });
      btDet = d;
      return d;
    }
    async function ballAutoTrack() {
      if (btRun) return;
      if (ptRun) { btStatus('سيب تتبع اللاعب يخلص الأول.', 'bad'); return; }
      if (!ctx) { btStatus('الفيديو لسه مش جاهز.', 'bad'); return; }
      const fps = Number($('#btFps', root)?.value) || 4;
      const dur = Math.max(1, Math.min(20, Number($('#btDur', root)?.value) || 3));
      btRun = { stop: false };
      const stopBtn = $('#btStop', root); if (stopBtn) stopBtn.style.display = '';
      const runBtn = $('#btRun', root); if (runBtn) runBtn.disabled = true;
      const counts = $('#btCounts', root); if (counts) counts.textContent = '';
      try {
        const det = await ensureDetector();
        const t0 = videoEl.currentTime;
        const total = Math.max(1, Math.round(dur * fps));
        const ov = syncOverlay(root, videoEl);
        const oc = ov?.getContext('2d');
        const kx = ov ? ov.width / canvasEl.width : 1, ky = ov ? ov.height / canvasEl.height : 1;
        const tileCv = document.createElement('canvas');
        const tctx = tileCv.getContext('2d');
        const frames = [];
        let msTotal = 0;
        for (let i = 0; i <= total; i++) {
          if (btRun.stop || cancelRun) break;
          const t = t0 + i / fps;
          const f = await frameRGBA(t);
          const rects = tileRects(f.w, f.h, BALL_TILES, BALL_TILES);
          if (!rects.length) throw new Error('الإطار أصغر من إنه يتقسم.');
          const tStart = performance.now();
          const tileResults = [];
          for (const rect of rects) {
            tileCv.width = rect.w; tileCv.height = rect.h;
            tctx.drawImage(canvasEl, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
            const d = await det.detect(tileCv);
            tileResults.push({ rect, boxes: d.boxes || [] });
          }
          const ms = performance.now() - tStart;
          msTotal += ms;
          const best = mergeBallBoxes(tileResults);
          const score = best ? best.score : 0;
          const st = classifyBall(score);
          frames.push({ t, score, state: st, box: st === 'lost' ? null : best });
          if (oc) {
            oc.clearRect(0, 0, ov.width, ov.height);
            if (best && st !== 'lost') {
              const r = Math.max(7, best.h * 1.6);
              oc.beginPath();
              oc.arc(best.cx * kx, best.cy * ky, r, 0, Math.PI * 2);
              oc.strokeStyle = st === 'unsure' ? '#f0b429' : '#3ddc97';
              oc.lineWidth = 2;
              if (st === 'unsure') oc.setLineDash([4, 3]); else oc.setLineDash([]);
              oc.stroke();
              oc.setLineDash([]);
              oc.fillStyle = st === 'unsure' ? '#f0b429' : '#3ddc97';
              oc.font = '11px sans-serif'; oc.textAlign = 'center';
              oc.fillText(st === 'unsure' ? 'غير مؤكد' : 'كرة', best.cx * kx, best.cy * ky - r - 4);
            }
          }
          const done = i + 1;
          const per = msTotal / done;
          btStatus(`بيتتبع الكورة… ${done} من ${total + 1} إطار · ${(per / 1000).toFixed(2)} ثانية/إطار`
            + (per * (total + 1 - done) / 1000 > 3 ? ` · باقي ~${Math.round(per * (total + 1 - done) / 1000)} ث` : ''));
        }
        const path = ballPath(frames);
        const sum = ballSummary(frames);
        state.ballTrack = { fps, from: t0, frames: path, summary: sum };
        const perFrame = frames.length ? msTotal / frames.length / 1000 : 0;
        if (counts) counts.textContent = ballSummaryText(sum) + ` · ${perFrame.toFixed(2)} ثانية/إطار على الجهاز ده`;
        btStatus(sum.confident
          ? `خلاص: ${sum.confident} إطار الكورة فيه مقروءة، ${sum.unsure} غير مؤكد، ${sum.lost} مفقود.`
          : 'مفيش ولا إطار قُرئت فيه الكورة فوق العتبة في المقطع ده — ده مش خطأ في التشغيل، الكشف مش شايفها.',
          sum.confident ? 'ok' : 'bad');
        toast('مسار الكورة اتسجل', 'ok');
      } catch (err) {
        btStatus('تتبع الكورة اتوقف: ' + err.message, 'bad');
      } finally {
        if (stopBtn) stopBtn.style.display = 'none';
        if (runBtn) runBtn.disabled = false;
        btRun = null;
      }
    }
    $('#btRun', root)?.addEventListener('click', () => { ballAutoTrack(); });
    $('#btStop', root)?.addEventListener('click', () => { if (btRun) btRun.stop = true; });

    function drawOverlay() {
      const ov = syncOverlay(root, videoEl);
      if (!ov || !state.track || !state.calib) return;
      const c = ov.getContext('2d');
      c.clearRect(0, 0, ov.width, ov.height);
      const t = videoEl.currentTime;
      const frames = state.track.frames;
      let best = null, bd = Infinity;
      for (const f of frames) { const d = Math.abs(f.t - t); if (d < bd) { bd = d; best = f; } }
      if (!best || bd > 1.5) return;
      const inv = invert3(state.calib.H);
      if (!inv) return;
      const sx = ov.width / state.track.canvas.w, sy = ov.height / state.track.canvas.h;
      for (const [id, p] of Object.entries(best.pos ?? {})) {
        const tr = state.track.players.find(x => x.id === id);
        if (!tr) continue;
        const img = applyH(inv, { x: p[0], y: p[1] });
        if (!img) continue;
        c.beginPath();
        c.arc(img.x * sx, img.y * sy, 8, 0, Math.PI * 2);
        c.strokeStyle = p[2] > 0.5 ? (tr.team === 'A' ? '#39d98a' : '#4aa8ff') : 'rgba(255,255,255,.35)';
        c.lineWidth = 2; c.stroke();
        c.fillStyle = '#fff'; c.font = '10px sans-serif'; c.textAlign = 'center';
        c.fillText(tr.label, img.x * sx, img.y * sy - 12);
      }
      if (best.ball) {
        const img = applyH(inv, { x: best.ball[0], y: best.ball[1] });
        if (img) { c.beginPath(); c.arc(img.x * sx, img.y * sy, 5, 0, Math.PI * 2); c.fillStyle = '#f0b429'; c.fill(); }
      }
    }

    // The same summary is shown when the run finishes and when the panel is
    // rebuilt from the saved track, so the analyst still sees it after a reload.
    function camSummaryHTML(cam) {
      if (!cam) return '';
      if (!cam.frames) return 'حركة الكاميرا: مش مقاسة (إطار واحد أو مفيش إطارات كفاية).';
      if (!cam.compensated) return `<span style="color:var(--amber,#e0a800)">حركة الكاميرا: المقارنة فشلت في كل ${cam.frames} إطار، فمفيش تعويض — المواضع خام.</span>`;
      return `حركة الكاميرا: اتعوّضت في <b>${cam.compensated}</b> من <b>${cam.frames}</b> إطار
               (متوسط ${fmt(cam.meanMag, 1)} بكسل/إطار، أقصى ${fmt(cam.maxMag, 1)}، إجمالي إزاحة ${fmt(Math.abs(cam.totalShift.x), 0)}×${fmt(Math.abs(cam.totalShift.y), 0)} بكسل).
               ${cam.compensated < cam.frames ? `${cam.frames - cam.compensated} إطار من غير تعويض.` : ''}
               التعويض إزاحة فقط، وبحد أقصى ٤٨ بكسل بين الإطارات — التكبير/التصغير والدوران مش متعوّضين.`;
    }

    async function runTracking({ fps, from, to, total, root }) {
      const H = state.calib.H;
      tracker = new Tracker({ dt: 1 / fps, patchSize: 26, searchRadius: 14, minScore: 0.5 });
      await seek(videoEl, from);
      ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
      const img0 = grabGray();
      for (const s of seeds) {
        const t = tracker.seed(img0, s.x, s.y, { kind: s.kind, label: s.label });
        t.team = s.team; t.playerId = s.playerId ?? null; t._seedId = s.id;
      }
      const frames = [];
      const dt = 1 / fps;
      // Camera motion: on handheld or panning footage every tracked pixel moves with the
      // camera, so the accumulated shift is taken out before a position becomes metres.
      // Frames whose estimate is not trustworthy keep their raw position and are counted.
      let prevRGBA = null, accX = 0, accY = 0, camOk = 0, camSum = 0, camMax = 0;
      const cam = { frames: 0, compensated: 0, meanMag: 0, maxMag: 0 };
      // #36: per-stage timing, measured on the device that runs it. "The page looks frozen"
      // becomes a number instead of an impression, and the number is saved with the track.
      const perf = { frames: 0, seek: 0, gray: 0, motion: 0, track: 0, frame: 0, maxFrame: 0 };
      for (let i = 0; i < total; i++) {
        if (cancelRun) break;
        const t = from + i * dt;
        if (t > to) break;
        const f0 = performance.now();
        if (i > 0) {
          await seek(videoEl, t);
          ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
        }
        const tSeek = performance.now();
        const img = grabGray();
        const tGray = performance.now();
        let mv = null;
        if (prevRGBA) {
          mv = estimateMotion(prevRGBA, img, { maxShift: 48 });
          cam.frames++;
          if (mv.ok) { accX += mv.dx; accY += mv.dy; camOk++; camSum += mv.magnitude; camMax = Math.max(camMax, mv.magnitude); }
        }
        prevRGBA = img;
        const tMotion = performance.now();
        const res = tracker.step(img, t, mv && mv.ok ? { offsetX: mv.dx, offsetY: mv.dy } : {});
        const pos = {};
        for (const r of res) {
          const tr = tracker.tracks.find(x => x.id === r.id);
          if (tr?.kind === 'ball') continue;
          const pitch = applyH(H, { x: r.x - accX, y: r.y - accY });
          if (!pitch) continue;
          pos[tr._seedId] = [Math.round(pitch.x * 100) / 100, Math.round(pitch.y * 100) / 100, Math.round(r.conf * 100) / 100];
        }
        const ballTr = res.find(r => tracker.tracks.find(x => x.id === r.id)?.kind === 'ball');
        let ball = null;
        if (ballTr) { const p = applyH(H, { x: ballTr.x - accX, y: ballTr.y - accY }); if (p) ball = [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100, Math.round(ballTr.conf * 100) / 100]; }
        frames.push({ t: Math.round(t * 100) / 100, pos, ball });
        // #36: hand the frame back to the browser after EVERY frame. Yielding every fifth
        // frame let up to five frames of work run without a break, and on a phone that is a
        // screen that does not answer until it is done.
        const f1 = performance.now();
        perf.frames++;
        perf.seek += tSeek - f0;
        perf.gray += tGray - tSeek;
        perf.motion += tMotion - tGray;
        perf.track += f1 - tMotion;
        perf.frame += f1 - f0;
        perf.maxFrame = Math.max(perf.maxFrame, f1 - f0);
        $('#prog', root).style.width = Math.round(((i + 1) / total) * 100) + '%';
        $('#progTxt', root).textContent = `${i + 1} / ${total} · ${Math.round(perf.frame / perf.frames)} مللي/إطار`;
        await new Promise(r => setTimeout(r, 0));
      }
      running = false;
      $('#runTrack', root).disabled = false;
      $('#stopTrack', root).style.display = 'none';
      $('#prog', root).style.width = '100%';
      const perFrame = perf.frames ? perf.frame / perf.frames : 0;
      $('#progTxt', root).textContent = `${frames.length} إطار · ${Math.round(perFrame)} مللي/إطار`;

      cam.compensated = camOk;
      cam.meanMag = camOk ? Math.round((camSum / camOk) * 10) / 10 : 0;
      cam.maxMag = Math.round(camMax * 10) / 10;
      cam.totalShift = { x: Math.round(accX * 10) / 10, y: Math.round(accY * 10) / 10 };
      const camEl = $('#camLine', root);
      if (camEl) camEl.innerHTML = camSummaryHTML(cam);
      const players = seeds.filter(s => s.kind !== 'ball').map(s => ({
        id: s.id, label: s.label, team: s.team, playerId: s.playerId ?? null,
      }));
      // replace previous track for this match
      for (const old of await db.byIndex('tracks', 'matchId', state.matchId)) await db.del('tracks', old.id);
      await db.put('tracks', {
        matchId: state.matchId, fps, players, frames,
        canvas: { w: canvasEl.width, h: canvasEl.height }, cam,
        perf: { frames: perf.frames, seek: Math.round(perf.seek), gray: Math.round(perf.gray), motion: Math.round(perf.motion), track: Math.round(perf.track), total: Math.round(perf.frame), maxFrame: Math.round(perf.maxFrame) },
        calibRms: state.calib.rms, createdAt: new Date().toISOString(),
      });
      // auto-link squad players that were assigned
      for (const s of seeds) {
        if (s.playerId) {
          const p = await db.get('players', s.playerId);
          if (p && p.trackId !== s.id) await db.put('players', { ...p, trackId: s.id });
        }
      }
      await db.audit('محلل', 'تتبع فيديو', `${frames.length} إطار`);
      await loadMatch();
      toast('تم حفظ التتبع وحساب المؤشرات', 'ok');
      location.reload();
    }
  },
  unmount() { cancelRun = true; },
};

// Maps a pointer position on a rendered canvas back to video pixel coordinates.
// Returns null when the canvas has no layout size yet (hidden panel, zero width).
export function canvasPoint(clientX, clientY, rect, w, h) {
  if (!rect || !rect.width || !rect.height) return null;
  const x = (clientX - rect.left) * (w / rect.width);
  const y = (clientY - rect.top) * (h / rect.height);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

// Some recorders (phone camera apps, MediaRecorder) write no duration metadata, so the
// element reports Infinity until it is seeked past the end once. Resolve it properly.
export async function videoDuration(v) {
  if (Number.isFinite(v.duration) && v.duration > 0) return v.duration;
  const changed = new Promise(r => v.addEventListener('durationchange', r, { once: true }));
  const prev = v.currentTime;
  try { v.currentTime = 1e101; } catch { /* ignore */ }
  await Promise.race([changed, new Promise(r => setTimeout(r, 1500))]);
  const d = Number.isFinite(v.duration) ? v.duration : 0;
  try { v.currentTime = prev || 0; } catch { /* ignore */ }
  return d;
}

function seek(v, t) {
  return new Promise(res => {
    const onSeek = () => { v.removeEventListener('seeked', onSeek); res(); };
    v.addEventListener('seeked', onSeek);
    try { v.currentTime = t; } catch { res(); }
    setTimeout(res, 1200);   // never hang on a stubborn decoder
  });
}

/* ---------------- EVENTS ---------------- */
export const events = {
  title: 'الأحداث',
  async render() {
    if (!state.match) return empty('اختر مباراة أولًا.');
    const evs = state.events;
    const confirmed = evs.filter(e => e.status === 'confirmed');
    // xG only from confirmed shots that carry a pitch position. Nothing else
    // is counted, and the card below says how many were left out and why.
    const shotsA = confirmed.filter(e => SHOT_TYPES.has(e.type) && e.team !== 'B');
    const shotsB = confirmed.filter(e => SHOT_TYPES.has(e.type) && e.team === 'B');
    const xgA = xgTotal(shotsA), xgB = xgTotal(shotsB);
    const xgLeftOut = (shotsA.length - xgA.shots) + (shotsB.length - xgB.shots);
    const xgCell = e => {
      if (!SHOT_TYPES.has(e.type) || e.status !== 'confirmed') return '—';
      const r = shotXg({ x: e.x, y: e.y });
      return r ? fmt(r.p, 2) : '—';
    };
    const cands = evs.filter(e => e.status === 'candidate');
    const groups = ['off', 'def', 'set', 'other'];
    return `
      <div class="between"><h2>تسجيل الأحداث</h2>
        <div class="row"><span class="badge ok">${confirmed.length} مؤكد</span><span class="badge warn">${cands.length} مرشح</span></div></div>

      ${state.video ? `<div class="video-wrap" style="margin-top:10px"><video id="vid2" controls playsinline preload="metadata"></video></div>
        <div class="row" style="margin-top:6px"><span class="badge mono" id="tNow2">00:00</span>
        <span class="muted small">اضغط على نوع الحدث في اللحظة نفسها.</span></div>
        <p class="muted small" id="evPosHint">اضغط على مكان الحدث في الفيديو عشان يتسجّل موقعه على الملعب من غير أي تتبع${state.calib ? '' : ' — محتاج معايرة الملعب الأول'}.</p>` :
        `<div class="warnbox" style="margin-top:10px">لا يوجد فيديو لهذه المباراة — يمكنك تسجيل الأحداث بالوقت يدويًا لكن بدون تثبيت على الفيديو.</div>`}

      <div class="card" style="margin-top:10px">
        <div class="row" style="margin-bottom:8px">
          <label class="field">اللاعب<select id="evPlayer"><option value="">— بدون —</option>
            ${state.players.map(p => `<option value="${p.id}">${p.name}</option>`).join('')}</select></label>
          <label class="field">الفريق<select id="evTeam"><option value="A">فريقنا</option><option value="B">الخصم</option></select></label>
          <label class="field">الوقت (ث)<input id="evTime" type="number" step="0.1" value="0"></label>
        </div>
        ${groups.map(g => `
          <h4 style="margin:10px 0 6px">${({ off: 'هجومي', def: 'دفاعي', set: 'كرات ثابتة', other: 'أخرى' })[g]}</h4>
          <div class="palette">
            ${Object.entries(EVENT_TYPES).filter(([, v]) => v.group === g).map(([k, v]) => `
              <button class="ev-btn ${g}" data-ev="${k}">${v.name}</button>`).join('')}
          </div>`).join('')}
        <div class="row" style="margin-top:10px">
          <button class="btn small ghost" id="derive">استخراج مرشحين من التتبع</button>
          <button class="btn small ghost" id="autoClips">مقاطع تلقائية من الأحداث</button>
          <button class="btn small ghost" id="analyticVideo">فيديو تحليلي بالتعليقات</button>
          <span class="muted small">المرشحون لا يُحتسبون في الأرقام قبل تأكيدك.</span>
        </div>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>الأهداف المتوقعة (xG)</h3>
        ${(shotsA.length + shotsB.length) === 0 ? `<p class="muted small">xG بيتحسب من التسديدات المؤكدة اللي ليها مكان على الملعب. لسه مفيش ولا تسديدة مؤكدة بموقع.</p>` : ''}
        <div class="row" style="gap:14px;flex-wrap:wrap">
          <span>فريقنا: <b class="mono">${fmt(xgA.total, 2)}</b> <span class="muted small">(${xgA.shots} تسديدة)</span></span>
          <span>الخصم: <b class="mono">${fmt(xgB.total, 2)}</b> <span class="muted small">(${xgB.shots} تسديدة)</span></span>
        </div>
        ${xgLeftOut ? `<p class="muted small" style="margin-top:6px">${xgLeftOut} تسديدة مش محسوبة في الـxG لأن مكانها على الملعب مش مسجّل — اضغط على مكانها في الفيديو وهي تتسجل.</p>` : ''}
        <p class="muted small" style="margin-top:6px">${xgNote()}</p>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>الأحداث (${evs.length})</h3>
        <div class="table-wrap">
          <table><thead><tr><th>الوقت</th><th>الحدث</th><th>اللاعب</th><th>الفريق</th><th>الموقع</th><th>xG</th><th>المصدر</th><th>الحالة</th><th></th></tr></thead>
          <tbody>${evs.length ? evs.map(e => `<tr>
            <td class="mono">${timeFmt(e.t)}</td><td>${EVENT_TYPES[e.type]?.name ?? e.type}</td>
            <td>${state.players.find(p => p.id === e.playerId)?.name ?? '—'}</td>
            <td>${e.team === 'B' ? 'الخصم' : 'فريقنا'}</td>
            <td class="muted">${e.x != null ? fmt(e.x, 0) + 'م' : '—'}</td>
            <td class="mono">${xgCell(e)}</td>
            <td>${e.source === 'derived' ? '<span class="badge">مستخرج</span>' : '<span class="badge blue">يدوي</span>'}</td>
            <td>${e.status === 'confirmed' ? '<span class="badge ok">مؤكد</span>' : e.status === 'rejected' ? '<span class="badge bad">مرفوض</span>' : '<span class="badge warn">مرشح</span>'}</td>
            <td class="row">
              ${e.status === 'candidate' ? `<button class="link" data-ok="${e.id}">تأكيد</button><button class="link" data-no="${e.id}" style="color:var(--red)">رفض</button>` : ''}
              ${state.video ? `<button class="link" data-seek="${e.t}">مشاهدة</button>` : ''}
              ${state.video ? `<button class="link" data-clip="${e.t}">كليب</button>` : ''}
              <button class="link" data-del="${e.id}" style="color:var(--red)">حذف</button>
            </td></tr>`).join('') : '<tr><td colspan="9" class="muted">لا توجد أحداث</td></tr>'}</tbody></table>
        </div>
      </div>`;
  },
  mount(root) {
    const v = $('#vid2', root);
    if (v && state.video) {
      v.src = URL.createObjectURL(state.video.blob);
      v.addEventListener('timeupdate', () => {
        $('#tNow2').textContent = timeFmt(v.currentTime);
        if (document.activeElement?.id !== 'evTime') $('#evTime').value = v.currentTime.toFixed(1);
      });
    }
    // Position from a tap on the frame: the calibration maps the click straight
    // into pitch metres, so a manual event lands on the maps with no tracking.
    let evPos = null, evPos2 = null;
    if (v && state.video) {
      const hint = $('#evPosHint', root);
      v.addEventListener('click', e => {
        if (!state.calib?.H) { if (hint) hint.textContent = 'المعايرة مطلوبة قبل ما تحدّد مكان الحدث على الملعب.'; return; }
        const r = v.getBoundingClientRect();
        const cw = state.calib.canvas?.w || v.videoWidth || r.width;
        const ch = state.calib.canvas?.h || v.videoHeight || r.height;
        const px = (e.clientX - r.left) * (cw / r.width);
        const py = (e.clientY - r.top) * (ch / r.height);
        const p = applyH(state.calib.H, { x: px, y: py });
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) { if (hint) hint.textContent = 'النقطة دي مش على الملعب — جرّب جوّه الخطوط.'; return; }
        const pt = { x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 };
        if (!evPos || evPos2) {
          // First tap (or a tap after a completed pair) starts a new event.
          evPos = pt; evPos2 = null;
          if (hint) hint.textContent = `مكان الحدث: ${pt.x.toFixed(1)} × ${pt.y.toFixed(1)} م — هيتسجّل مع الحدث الجاي. دوسة تانية تحدد وصول الكرة (اختياري، للتمريرات).`;
        } else {
          evPos2 = pt;
          if (hint) hint.textContent = `من ${evPos.x.toFixed(1)} × ${evPos.y.toFixed(1)} م إلى ${evPos2.x.toFixed(1)} × ${evPos2.y.toFixed(1)} م — الحدث هيتسجّل بالمسار ده.`;
        }
      });
    }
    const add = async (type) => {
      if (!(await allow('events.write', 'تسجيل الأحداث'))) return;
      const t = v ? v.currentTime : Number($('#evTime').value) || 0;
      const playerId = $('#evPlayer').value || null;
      const team = $('#evTeam').value;
      let x = null, y = null;
      if (playerId && state.track) {
        const pl = state.players.find(p => p.id === playerId);
        if (pl?.trackId) {
          let best = null, bd = Infinity;
          for (const f of state.track.frames) { const d = Math.abs(f.t - t); if (d < bd) { bd = d; best = f; } }
          const pos = best?.pos?.[pl.trackId];
          if (pos) { x = pos[0]; y = pos[1]; }
        }
      }
      if (x == null && evPos) { x = evPos.x; y = evPos.y; }
      const x2 = evPos2 ? evPos2.x : null, y2 = evPos2 ? evPos2.y : null;
      await db.put('events', {
        matchId: state.matchId, type, t: Math.round(t * 1000) / 1000, playerId, team,
        x, y, x2, y2, source: 'manual', status: 'confirmed',
        posSource: x == null ? null : (playerId && state.track ? 'track' : 'tap'),
        createdAt: new Date().toISOString(),
      });
      evPos = null; evPos2 = null;
      const hintAfter = $('#evPosHint', root);
      if (hintAfter) hintAfter.textContent = 'اضغط على مكان الحدث في الفيديو عشان يتسجّل موقعه على الملعب من غير أي تتبع.';
      toast(`${EVENT_TYPES[type].name} عند ${timeFmt(t)}`, 'ok', 1500);
      await reload();
    };
    $$('[data-ev]', root).forEach(b => b.addEventListener('click', () => add(b.dataset.ev)));
    $('#derive', root)?.addEventListener('click', async () => {
      if (!state.track) { toast('لا يوجد تتبع لاستخراج أحداث منه', 'warn'); return; }
      const cands = deriveEvents(state.track, state.match.pitch ?? { length: 105, width: 68 });
      if (!cands.length) { toast('لم أستخرج مرشحين — التتبع أو الكرة غير كافيين', 'warn'); return; }
      let n = 0;
      for (const c of cands) {
        const pl = state.players.find(p => p.trackId === c.playerId);
        await db.put('events', {
          matchId: state.matchId, type: c.type, t: Math.round(c.t * 10) / 10,
          playerId: pl?.id ?? null, team: c.team, x: c.x, y: c.y,
          source: 'derived', status: 'candidate', conf: c.conf, evidence: c.evidence,
          createdAt: new Date().toISOString(),
        });
        n++;
      }
      toast(`أُضيف ${n} مرشحًا — راجعها وأكّد أو ارفض`, 'ok', 4000);
      await reload();
    });
    $$('[data-ok]', root).forEach(b => b.addEventListener('click', async () => {
      const e = await db.get('events', b.dataset.ok); await db.put('events', { ...e, status: 'confirmed' }); await reload();
    }));
    $$('[data-no]', root).forEach(b => b.addEventListener('click', async () => {
      const e = await db.get('events', b.dataset.no); await db.put('events', { ...e, status: 'rejected' }); await reload();
    }));
    $$('[data-del]', root).forEach(b => b.addEventListener('click', async () => {
      if (!(await allow('events.delete', 'حذف الأحداث'))) return;
      await db.del('events', b.dataset.del); await reload();
    }));
    $$('[data-seek]', root).forEach(b => b.addEventListener('click', () => { if (v) { v.currentTime = Number(b.dataset.seek); v.play(); } }));

    $('#analyticVideo', root)?.addEventListener('click', async () => {
      const dur = Number.isFinite(v?.duration) ? v.duration : 0;
      if (!(dur > 0)) { toast('مدة الفيديو مش معروفة — لازم الفيديو محمّل.', 'warn', 6000); return; }
      if (!clipSupported()) { toast('المتصفح ده مش بيدعم تسجيل الفيديو', 'err', 6000); return; }
      const evs = state.events.filter(e => e.status !== 'rejected' && Number.isFinite(e.t));
      const head = headerLines([matchTitle(state.match), `${evs.length} حدث · ${timeFmt(dur)} فيديو`]);
      const caps = evs.map(e => ({
        t0: Math.max(0, e.t - 1.5), t1: Math.min(dur, e.t + 3),
        text: `${EVENT_TYPES[e.type]?.name ?? e.type} · ${timeFmt(e.t)}${e.team === 'B' ? ' · الخصم' : ''}`,
      }));
      // #38: a publish-ready clip, not a raw export — title card, the key
      // numbers on a lower third, and an end card with the measured figures.
      const titleCard = {
        title: matchTitle(state.match),
        subtitle: `مقطع تحليلي · ${timeFmt(0)} — ${timeFmt(dur)}`,
        footer: 'محلل الأداء · FIS',
      };
      const stats = [];
      if (state.shape) {
        stats.push({ label: 'عرض الفريق', value: `${fmt(state.shape.width)} م` });
        stats.push({ label: 'عمق الفريق', value: `${fmt(state.shape.depth)} م` });
      }
      if (state.shape?.line?.ok) stats.push({ label: 'خط الدفاع', value: `${fmt(state.shape.line.depth)} م` });
      if (state.formation?.ok) stats.push({ label: 'التشكيل التقديري', value: state.formation.shape });
      // #37: the same measured figures as bars that grow through the outro.
      const barSource = [];
      if (state.shape) {
        barSource.push({ label: 'عرض الفريق', value: state.shape.width, unit: 'م' });
        barSource.push({ label: 'عمق الفريق', value: state.shape.depth, unit: 'م' });
      }
      if (state.shape?.line?.ok) barSource.push({ label: 'خط الدفاع', value: state.shape.line.depth, unit: 'م' });
      const bars = chartRows(barSource, { max: 4 });
      // A card that promises numbers and has none is worse than no card: it is
      // only built when at least one measured figure exists.
      const endCard = stats.length ? { title: 'الأرقام من التتبع', stats, bars } : null;
      const lowerThirdFor = (t) => {
        const near = evs
          .map(e => ({ e, d: Math.abs(e.t - t) }))
          .filter(x => x.d <= 1.5)
          .sort((a, b) => a.d - b.d)[0];
        return {
          label: near ? (EVENT_TYPES[near.e.type]?.name ?? near.e.type) : 'اللحظة الحالية',
          value: timeFmt(t),
        };
      };
      const m = modal({
        title: 'فيديو تحليلي جاهز للنشر',
        body: `<p class="small">الفيديو بيطلع مركّب: كارت عنوان في الأول (${titleCard.title})، شريط عنوان فوق، شريط سفلي باسم اللحظة (اسم الحدث + الوقت)، تعليق عند كل حدث (${caps.length} تعليق)، ${endCard ? `وكارت أرقام في الآخر فيه ${stats.length} رقم مقاس${bars.length ? ` و${bars.length} عمود بيطولوا مع كارت الأرقام` : ''}` : 'ومن غير كارت أرقام، لأن مفيش أرقام مقاسة في الماتش ده'}. كل بلوك نص على بلاطة غامقة جوه هامش آمن ٥٪.</p>
          <label class="field">من (ث)<input id="avFrom" type="number" min="0" step="1" value="0"></label>
          <label class="field">إلى (ث)<input id="avTo" type="number" min="1" step="1" value="${Math.round(Math.min(dur, 90))}"></label>
          <p class="muted small" style="margin-top:8px">التسجيل بياخد وقت المقطع نفسه تقريبًا، وفيديو فقط من غير صوت.</p>
          <p class="small" id="avState">جاهز.</p>`,
        actions: [{
          label: 'ابدأ التسجيل', kind: '',
          onClick: async () => {
            if (!(await allow('reports.export', 'تصدير فيديو تحليلي'))) return false;
            const from = Math.max(0, Number($('#avFrom', m.box).value) || 0);
            const to = Math.min(dur, Number($('#avTo', m.box).value) || Math.min(dur, 90));
            if (!(to > from)) { toast('النطاق مش صحيح', 'err'); return false; }
            const st = $('#avState', m.box);
            st.textContent = 'جارٍ التسجيل…';
            try {
              const r = await exportClip({
                video: v, from, to, header: head, captions: caps,
                titleCard, endCard, lowerThird: lowerThirdFor,
                onProgress: p => { st.textContent = `جارٍ التسجيل… ${timeFmt(p.t)} / ${timeFmt(p.total)}`; },
              });
              download(`fis-analytic-${timeFmt(from).replace(':', 'm')}-${timeFmt(to).replace(':', 'm')}.webm`, r.blob, r.mime);
              await db.audit('محلل', 'فيديو تحليلي', `${from}→${to} ث · ${r.captions} تعليق`);
              toast(`اتصدّر الفيديو التحليلي المركّب (${r.seconds} ث · ${r.captions} تعليق · كارت بداية ونهاية)`, 'ok', 5000);
              return true;
            } catch (err) {
              st.textContent = 'فشل: ' + err.message;
              toast(err.message, 'err', 7000);
              return false;
            }
          },
        }],
      });
    });

    $('#autoClips', root)?.addEventListener('click', async () => {
      const dur = Number.isFinite(v?.duration) ? v.duration : 0;
      const res = clipWindows(state.events, { duration: dur, before: 5, after: 5 });
      if (!res.ok) { toast(res.reason, 'warn', 6000); return; }
      if (!clipSupported()) { toast('المتصفح ده مش بيدعم تسجيل الكليب', 'err', 6000); return; }
      if (!(await allow('reports.export', 'تصدير المقاطع'))) return;
      const m = modal({
        title: `مقاطع تلقائية: ${res.count} مقطع`,
        body: `<p class="small">اتحسبت من ${state.events.filter(e => e.status !== 'rejected').length} حدث عندك،
            إجمالي ${res.totalSeconds} ثانية. كل مقطع ٥ ثواني قبل الحدث و٥ بعده${res.merged ? `، و${res.merged} حدث متقارب اتدمجوا مع اللي قبلهم` : ''}.</p>
          <ul class="small" style="line-height:1.9">${res.windows.map((w, i) =>
            `<li>${i + 1}. ${timeFmt(w.start)} → ${timeFmt(w.end)} · ${EVENT_TYPES[w.type]?.name ?? w.type}</li>`).join('')}</ul>
          <p class="small" id="acState">جاهز — التسجيل بياخد وقت المقاطع نفسها، سيب الشاشة مفتوحة.</p>`,
        actions: [{
          label: 'صدّر كل المقاطع', kind: '',
          onClick: async () => {
            const st = $('#acState', m.box);
            let done = 0;
            for (const w of res.windows) {
              st.textContent = `جارٍ تسجيل المقطع ${done + 1} من ${res.windows.length}…`;
              try {
                const r = await exportClip({
                  video: v, from: w.start, to: w.end,
                  onProgress: p => { st.textContent = `المقطع ${done + 1}/${res.windows.length} · ${timeFmt(p.t)} / ${timeFmt(p.total)}`; },
                });
                download(`fis-highlight-${String(done + 1).padStart(2, '0')}-${timeFmt(w.start).replace(':', 'm')}.webm`, r.blob, r.mime);
                done++;
              } catch (err) {
                st.textContent = `فشل المقطع ${done + 1}: ${err.message}`;
                toast(err.message, 'err', 7000);
                return false;
              }
            }
            await db.audit('محلل', 'مقاطع تلقائية', `${done} مقطع من ${res.windows.length}`);
            toast(`اتصدّر ${done} مقطع تلقائي`, 'ok', 5000);
            return true;
          },
        }],
      });
    });

    $$('[data-clip]', root).forEach(b => b.addEventListener('click', () => {
      const t = Number(b.dataset.clip) || 0;
      const dur = Number.isFinite(v?.duration) ? v.duration : t + 12;
      const det = null;
      const m = modal({
        title: `تصدير كليب عند ${timeFmt(t)}`,
        body: `<div class="row">
            <label class="field">قبل الحدث (ث)<input id="cbBefore" type="number" min="0" step="1" value="5"></label>
            <label class="field">بعد الحدث (ث)<input id="cbAfter" type="number" min="0" step="1" value="5"></label>
          </div>
          <label class="row small" style="gap:6px;align-items:center;margin-top:8px">
            <input type="checkbox" id="cbBurn" checked> حرق مربعات الكشف على الكليب (لو فيه كشف محفوظ)</label>
          <p class="muted small" style="margin-top:8px">الكليب بيتسجل من الفيديو الموجود على الجهاز، بصيغة WebM وفيديو فقط (من غير صوت).
          التسجيل بياخد وقت المقطع نفسه تقريبًا، فسيب الشاشة مفتوحة.</p>
          <p class="small" id="cbState"></p>`,
        actions: [{
          label: 'تصدير الكليب', kind: '',
          onClick: async () => {
            if (!(await allow('reports.export', 'تصدير الكليب'))) return false;
            if (!clipSupported()) { toast('المتصفح ده مش بيدعم تسجيل الكليب', 'err', 6000); return false; }
            const before = Number($('#cbBefore', m.box).value) || 0;
            const after = Number($('#cbAfter', m.box).value) || 0;
            const from = Math.max(0, t - before);
            const to = Math.min(dur, t + after);
            const burn = $('#cbBurn', m.box).checked;
            const dets = burn ? ((await db.byIndex('detections', 'matchId', state.matchId)).sort((a, b2) => (b2.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0] ?? null) : null;
            const st = $('#cbState', m.box);
            st.textContent = 'جارٍ التسجيل…';
            try {
              const r = await exportClip({
                video: v, from, to, detections: dets, burnBoxes: !!dets,
                onProgress: p => { st.textContent = `جارٍ التسجيل… ${timeFmt(p.t)} / ${timeFmt(p.total)}`; },
              });
              const name = `fis-clip-${timeFmt(t).replace(':', 'm')}s-${r.seconds}s.webm`;
              download(name, r.blob, r.mime);
              await db.audit('محلل', 'تصدير كليب', `${name} · ${r.frames} إطار · ${r.width}x${r.height}`);
              toast(`تم تصدير الكليب (${r.seconds} ث · ${r.width}×${r.height})`, 'ok', 5000);
              return true;
            } catch (err) {
              st.textContent = 'فشل: ' + err.message;
              toast(err.message, 'err', 7000);
              return false;
            }
          },
        }],
      });
    }));

    async function reload() {
      const { reloadEvents } = await import('./state.js');
      await reloadEvents();
      const r = await events.render();
      $('#view').innerHTML = r;
      events.mount($('#view'));
    }
  },
};
  const width = vw * scale, height = vh * scale;
  return { left: (w - width) / 2, top: (h - height) / 2, width, height, scale };
}

// One column per frame along the bottom of the frame: green = held with a
// confident match, amber = unsure, red = lost, grey = nothing measured. The path
// line skips lost frames, so this strip is where a gap stays visible.
function drawFrameStrip(ctx, steps, width, height) {
  if (!ctx || !steps || !steps.length) return;
  // #49: a 4 px bar on a 360 px overlay is invisible on a phone. The strip is thicker now,
  // and the re-acquisition mark stands well above it.
  const h = Math.max(6, Math.round(height * 0.02));
  const y = height - h - 1;
  const bw = width / steps.length;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    ctx.fillStyle = s.lost ? '#ff5252' : (s.unsure ? '#f0b429' : (s.w > 0 ? '#3ddc97' : '#555'));
    ctx.fillRect(i * bw, y, Math.max(1, bw), h);
    // #49: a frame where he was found again is a different event from a frame that was
    // merely unsure — the identity may have changed there. It gets its own mark above
    // the bar, so a re-acquisition is visible on the timeline and not only in the text.
    if (s.reason === 'refind') {
      ctx.fillStyle = '#4aa8ff';
      ctx.fillRect(i * bw, y - h * 2.4, Math.max(3, bw), h * 2.1);
    } else if (s.reason === 'recover') {
      // #52: the player came back after a lost run. On real footage this is the event that
      // actually happens (occl2: 7 lost frames, back at 2.33 s), so it gets its own mark.
      ctx.fillStyle = '#22d3ee';
      ctx.fillRect(i * bw, y - h * 2.4, Math.max(3, bw), h * 2.1);
    }
  }
}

// Direction arrows on a movement path. The trail says where a player went; the
// heads say which way round he went, so a change of direction shows up as a
// change in the arrows instead of being invisible.
function drawTrailArrows(ctx, points, kx, ky) {
  const heads = arrowHeads(points, { every: 6, size: 6 });
  if (!heads.length) return;
  ctx.fillStyle = 'rgba(61,220,151,0.9)';
  for (const h of heads) {
    ctx.beginPath();
    ctx.moveTo(h.pts[0][0] * kx, h.pts[0][1] * ky);
    ctx.lineTo(h.pts[1][0] * kx, h.pts[1][1] * ky);
    ctx.lineTo(h.pts[2][0] * kx, h.pts[2][1] * ky);
    ctx.closePath();
    ctx.fill();
  }
}

// Maps a tap on the video element to a point on the frame's canvas.
// The tap is measured against the picture, not the element: when the element is
// a different shape from the file the browser letterboxes the picture, and a tap
// on the player would otherwise land outside the frame (tracking then reports
// "no shirt colour under the tap" and nothing can be tracked).
export function videoPoint(clientX, clientY, rect, videoW, videoH, canvasW, canvasH) {
  const f = fitRect(rect, videoW, videoH);
  if (!f.width || !f.height) return null;
  const x = (clientX - rect.left - f.left) / f.width * canvasW;
  const y = (clientY - rect.top - f.top) / f.height * canvasH;
  if (!(x >= 0 && y >= 0 && x <= canvasW && y <= canvasH)) return null;
  return { x, y };
}

// Put the overlay canvas exactly over the video's picture, not over its box.
// The element is 100% wide with a capped height, so the browser letterboxes the
// picture inside it; a canvas stretched over the whole element draws every box
// and trail beside the player on wide screens and in fullscreen.
function syncOverlay(root, videoEl) {
  const ov = root.querySelector('#overlay');
  if (!ov || !videoEl) return null;
  const vw = videoEl.videoWidth, vh = videoEl.videoHeight;
  if (!vw || !vh) return null;
  if (ov.width !== vw) ov.width = vw;
  if (ov.height !== vh) ov.height = vh;
  const r = videoEl.getBoundingClientRect();
  const host = ov.parentElement ? ov.parentElement.getBoundingClientRect() : r;
  const f = fitRect({ width: r.width, height: r.height }, vw, vh);
  ov.style.left = (r.left - host.left + f.left) + 'px';
  ov.style.top = (r.top - host.top + f.top) + 'px';
  ov.style.width = f.width + 'px';
  ov.style.height = f.height + 'px';
  return ov;
}

const allow = async (perm, action) => {
  try { await requirePerm(perm, action); return true; }
  catch (e) { toast(e.message, 'warn', 7000); return false; }
};

// The pitch model in metres, as polylines, so the calibration screen can project
// it back onto the frame. That projection is the only real proof that the four
// tapped points are right: a low RMS only says the points fit each other.
// The model lives in core/pitch.js now: autocalib.js measures against the same
// polylines, and two copies of a pitch model would drift apart.
export function pitchModelPolylines(dims = { length: 105, width: 68 }) {
  return corePitchModelPolylines(dims);
}

// A check that can fail, unlike the residual of an exact four-point fit. It
// rejects quads that are self-intersecting, squashed, or too small to be a pitch.
export function quadSanity(pts, w, h) {
  const area = Math.abs(pts.reduce((a, p, i) => {
    const q = pts[(i + 1) % pts.length];
    return a + (p.x * q.y - q.x * p.y);
  }, 0)) / 2;
  const minGap = Math.min(...pts.map((p, i) => {
    const q = pts[(i + 1) % pts.length];
    return Math.hypot(p.x - q.x, p.y - q.y);
  }));
  const crosses = (() => {
    const seg = (a, b, c, d) => {
      const d1 = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      const d2 = (b.x - a.x) * (d.y - a.y) - (b.y - a.y) * (d.x - a.x);
      const d3 = (d.x - c.x) * (a.y - c.y) - (d.y - c.y) * (a.x - c.x);
      const d4 = (d.x - c.x) * (b.y - c.y) - (d.y - c.y) * (b.x - c.x);
      return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0));
    };
    return pts.length === 4 ? (seg(pts[0], pts[1], pts[2], pts[3]) || seg(pts[1], pts[2], pts[3], pts[0])) : false;
  })();
  const canvasArea = w * h;
  if (crosses) return { ok: false, reason: 'الترتيب غلط: النقاط بتتقاطع. اضغط الأركان بالترتيب حوالين الملعب (مثلًا: أعلى يسار → أعلى يمين → أسفل يمين → أسفل يسار).' };
  if (minGap < Math.sqrt(canvasArea) * 0.03) return { ok: false, reason: 'نقطتين قريبين جدًا من بعض — كل نقطة لازم تكون على ركن مختلف.' };
  if (area < canvasArea * 0.02) return { ok: false, reason: 'المساحة بين النقاط صغيرة جدًا على الملعب اللي في الصورة — راجع النقاط.' };
  return { ok: true, area };
}

const AN_W = 960;           // cap on the analysis canvas width (all image coords live here)
const AN_MIN_W = 320;       // floor: below this the player is too few pixels to track
// The analysis canvas follows the width the video is actually shown at, capped at
// AN_W. A 390-wide phone was paying for 960x540 of pixels it never displays:
// measured 84.5 ms/frame at 960x540 vs 36.8 ms at 390x219, with the same 60/60
// confident frames and 1.7 -> 2.5 px centre error on a 30 px wide player.
// CSS pixels on purpose: the cost is per analysis pixel, and a phone's 2.6x DPR
// would put us straight back at 960.
function analysisWidth() {
  const shown = videoEl && videoEl.clientWidth ? videoEl.clientWidth : AN_W;
  return Math.max(AN_MIN_W, Math.min(AN_W, Math.round(shown)));
}
let ctx = null, videoEl = null, canvasEl = null, running = false, cancelRun = false;
let seeds = [];             // {id,label,team,playerId,x,y,kind}
let calibPts = [];          // {x,y}
let presetPoints = [];
let tracker = null;
let seedFrameImage = null;

// One real file input, visible on the screen. A hidden input behind a label is
// the first thing an in-app browser drops, and then the button looks dead.
function filePickerHint() {
  const blocked = filePickerBlocker();
  return `<label class="field" style="margin-top:10px">أو اختار الملف من هنا مباشرة
    <input type="file" id="vidFile" accept="video/*" style="display:block;margin-top:6px;width:100%;padding:10px;border:1px solid var(--line);border-radius:10px;background:#0f172a;color:#e6edf7;font-size:15px">
  </label>
  ${blocked ? `<div class="errbox" style="margin-top:8px">${blocked} اضغط ⋮ فوق واختار «فتح في Chrome»، وبعدها ارجع لنفس اللينك.</div>` : ''}`;
}

export const video = {
  title: 'تحليل الفيديو',
  async render() {
    // No match list in the way: a session is created on the spot, named, and the
    // upload screen opens. It can be attached to a real match afterwards.
    if (!state.match) await ensureSession();
    if (!state.video) {
      return `<h2>فيديو المباراة</h2>
        <div class="card" style="margin-top:10px">
          <p class="muted small">اختر ملف فيديو المباراة من جهازك. يُحفظ داخل قاعدة البيانات المحلية، ويُستورد مرة واحدة.</p>
          <label class="btn" for="vidFile" style="display:inline-block">تحميل فيديو وتحليله</label>
          ${filePickerHint()}
          <p class="muted small" style="margin-top:8px">بعد الرفع بيبدأ الكشف التلقائي على أول 60 ثانية من غير أي خطوات زيادة.
          نصيحة: فيديو بزاوية ثابتة (كاميرا ثابتة أو حامل) يعطي أفضل معايرة وتتبع.</p>
        </div>`;
    }
    const v = state.video;
    // A stored record can keep its name and lose its bytes. The screen used to show the
    // name and the saved calibration over a video that could not play, so the tracking
    // button did nothing and nothing said why. Say it, and point at the fix.
    if (v.missingBlob) {
      return `<h2>فيديو المباراة</h2>
        <div class="card" style="margin-top:10px">
          <p class="small" style="color:#ff8a80">الفيديو المحفوظ «${v.name ?? 'بدون اسم'}» ناقص — الملف مش موجود على الجهاز. ارفعه تاني.</p>
          <label class="btn" for="vidFile" style="display:inline-block">ارفع الفيديو تاني</label>
          ${filePickerHint()}
        </div>`;
    }
    return `
      <div class="between"><h2>تحليل الفيديو — ${matchTitle(state.match, state.video?.name || 'تحليل فيديو')}</h2>
        <div class="row"><span class="badge">${v.name}</span><span class="badge">${bytes(v.size)}</span>
        <button class="link" id="delVid">حذف الفيديو</button></div></div>

      <div class="video-wrap" style="margin-top:10px">
        <video id="vid" controls playsinline preload="metadata"></video>
        <p id="vidErr" class="small" style="color:var(--red);margin-top:6px"></p>
        <canvas id="overlay" class="overlay"></canvas>
      </div>
      <div class="row" style="margin-top:8px">
        <span class="badge mono" id="tNow">00:00</span>
        <button class="btn small ghost" id="frameBtn">التقاط الإطار الحالي</button>
        <button class="btn small ghost" id="playPause">تشغيل/إيقاف</button>
        <span class="spacer"></span>
        <span class="muted small">${state.calib ? 'معايرة محفوظة ✓' : 'لا معايرة'}</span>
      </div>

      <div class="row" style="margin-top:12px;gap:6px">
        <button class="tab active" data-panel="calib">1) معايرة الملعب</button>
        <button class="tab" data-panel="ptrack">تتبع لاعب</button>
        <button class="tab" data-panel="track">2) التتبع</button>
        <button class="tab" data-panel="preview">3) المعاينة</button>
      </div>

      <div id="panel-calib" class="card" style="margin-top:10px">
        <div class="between"><h3>معايرة الملعب (هوموغرافي من 4 نقاط)</h3>
          <select id="preset" style="max-width:280px">${calibrationPresets(state.match.pitch).map(p => `<option value="${p.id}">${p.name}</option>`).join('')}</select></div>
        <p class="muted small" style="margin-top:6px">اضغط «التقاط الإطار»، ثم انقر على النقاط الأربعة بالترتيب المذكور. تُحوَّل بعدها كل نقطة على الشاشة إلى إحداثيات بالأمتار.</p>
        <p class="muted small" style="margin:6px 0">اضغط على الصورة عند كل نقطة بالترتيب. بعد وضع النقطة تقدر تسحبها بإصبعك، وعلامة الزوم في الركن بتوريك مكانها بالظبط.
        ولو الكاميرا بتشوف نص الملعب بس، اختار «نصف الملعب» من القائمة — الأركان اللي مش ظاهرة في الصورة مينفعش تتحدد.</p>
        <div id="calibTargets" class="row" style="margin:8px 0"></div>
        <div class="calib-wrap"><canvas id="calibCanvas" width="${AN_W}" height="540"></canvas></div>
        <p class="muted small" id="calibHint" hidden>اضغط «التقاط الإطار» الأول عشان صورة الفيديو تظهر هنا وتقدر تنقر النقاط.</p>
        <div class="row" style="margin-top:8px">
          <button class="btn small" id="saveCalib" disabled>حفظ المعايرة</button>
          <button class="btn small ghost" id="undoCalib" disabled>تراجع عن آخر نقطة</button>
          <button class="btn small ghost" id="resetCalib">إعادة النقاط</button>
          <span class="muted small" id="calibMsg"></span>
        </div>
        <p class="muted small" style="margin-top:6px" id="calibOverlayNote"></p>
      </div>

      <div id="panel-track" class="card" style="margin-top:10px;display:none">
        <h3>تتبع اللاعبين <span class="badge" style="background:#3a2f00;color:#e0a800">تجريبي</span></h3>
        <p class="muted small">انقر على كل لاعب في الإطار لإضافة هوية تتبع. بعدها يحافظ المحرك على الهوية بين الإطارات.</p>
        <div class="calib-wrap" style="margin-top:8px"><canvas id="seedCanvas" width="${AN_W}" height="540"></canvas></div>
        <div class="row" style="margin-top:6px;gap:10px">
          <label class="row small" style="gap:6px;align-items:center"><input type="checkbox" id="seedBall"> الهوية التالية كرة</label>
          <span class="muted small">انقر داخل الإطار أعلاه لتحديد اللاعبين.</span>
        </div>
        <div class="row">
          <label class="field">من (ث)<input id="trFrom" type="number" value="0" min="0"></label>
          <label class="field">إلى (ث)<input id="trTo" type="number" placeholder="نهاية المقطع"></label>
          <label class="field">معدل التحليل (إطار/ث)<select id="trFps"><option value="2">2</option><option value="5" selected>5</option><option value="10">10</option></select></label>
        </div>
        <div class="row" style="margin-top:8px">
          <button class="btn small ghost" id="seedFromDetect">هويات من الكشف</button>
          <button class="btn small ghost" id="autoSeed">اقتراح مواقع من الحركة</button>
          <button class="btn small ghost" id="autoTeam">تصنيف الفرق من ألوان القميص</button>
          <button class="btn small ghost" id="clearSeeds">مسح الهويات</button>
          <span class="spacer"></span>
          <span class="badge" id="seedCount">0 هوية</span>
        </div>
        <div id="seedList" class="list" style="margin-top:8px"></div>
        <div class="row" style="margin-top:10px">
          <button class="btn" id="runTrack" ${state.calib ? '' : 'disabled'}>ابدأ التتبع</button>
          <button class="btn small danger" id="stopTrack" style="display:none">إيقاف</button>
          <div class="progress" style="flex:1;min-width:120px"><span id="prog" style="width:0%"></span></div>
          <span class="muted small" id="progTxt"></span>
        </div>
        <p class="muted small" id="camLine" style="margin-top:6px"></p>
        <div class="row" style="margin-top:8px">
          <button class="btn small ghost" id="qcheck">فحص جودة الفيديو</button>
          <span class="badge" id="qBadge" style="display:none"></span>
        </div>
        <p class="muted small" id="qLine" style="margin-top:6px">فحص الجودة بيمشي على ١٢ إطار من المقطع ويقول الكشف شاف إيه فعلًا — تغطية، مش دقة.</p>
      </div>

      <div id="panel-ptrack" class="card" style="margin-top:10px;display:none">
        <h3>تتبع لاعب من نقرة</h3>
        <p class="muted small">دوس على اللاعب في الفيديو تحت. التطبيق ياخد لون قميصه ويتتبعه لوحده. لو فقد الهوية بيقول «ضاع» عند الإطار ومش بيقفز لزميل بنفس اللون.</p>
        <div class="row">
          <label class="field">مدة التتبع (ث)<input id="ptDur" type="number" value="6" min="2" max="20"></label>
          <label class="field">إطارات/ث<select id="ptFps"><option value="8">8</option><option value="12" selected>12</option><option value="25">25</option></select></label>
          <span class="spacer"></span>
          <button class="btn small danger" id="ptStop" style="display:none">إيقاف</button>
        </div>
        <p class="small" id="ptStatus">لسه مفيش لاعب متحدد.</p>
        <button class="btn small" id="ptContinue" style="margin-top:6px">كمّل من هنا على نفس اللاعب</button>
        <p class="muted small" style="margin-top:4px">الخطوة دي بتحتاج معايرة الملعب عشان تحوّل الحركة لمترات؛ من غير معايرة بتقيس المسار بالبكسل بس.</p>
        ${state.calib ? '' : '<p class="warnbox" style="margin-top:8px">التتبع يحتاج معايرة أولًا لتحويل المواضع إلى أمتار.</p>'}
        ${state.track ? `<p class="okbox" style="margin-top:8px">يوجد تتبع محفوظ: ${state.track.frames.length} إطار · ${state.track.players.length} هوية · ${timeFmt(state.track.frames.at(-1)?.t ?? 0)}</p>` : ''}

        <hr style="margin:16px 0;border:none;border-top:1px solid #24313a">
        <h3>تتبع الكورة تلقائي</h3>
        <p class="muted small">الكشف بيمشي على ٤ أرباع في كل إطار. القياس على ٦٥ إطار حقيقية: الإطار كامل بيدّي الكورة فوق العتبة في ٣١ إطار، والأرباع بتدّي ٤٥ — التقسيم هو اللي بيفرق، مش التكبير.
        الإطار اللي الثقة فيه أقل من العتبة بيتعلّم «غير مؤكد»، واللي مفيش فيه قراءة خالص بيتسجل مفقود ومش بيتحط له مكان مخترع.</p>
        <div class="row">
          <label class="field">مدة (ث)<input id="btDur" type="number" value="3" min="1" max="20"></label>
          <label class="field">إطارات/ث<select id="btFps"><option value="2">2</option><option value="4" selected>4</option><option value="8">8</option></select></label>
          <span class="spacer"></span>
          <button class="btn small" id="btRun">تتبع الكورة</button>
          <button class="btn small danger" id="btStop" style="display:none">إيقاف</button>
        </div>
        <p class="small" id="btStatus">الكشف محتاج تحميل الموديل مرة واحدة، وبعدها بيتخزن على الجهاز.</p>
        <p class="muted small" id="btCounts"></p>
      </div>

      <div id="panel-preview" class="card" style="margin-top:10px;display:none">
        <h3>معاينة التتبع فوق الفيديو</h3>
        <p class="muted small">شغّل الفيديو وستظهر مواضع اللاعبين المتتبعة. النقاط الباهتة تعني ثقة منخفضة.</p>
        <div id="prevLegend" class="row"></div>
      </div>
    `;
  },

  mount(root) {
    videoEl = $('#vid', root);
    canvasEl = $('#calibCanvas', root);
    // Declared up here on purpose: refreshTargets() below paints through drawFrame(),
    // which reads dragIdx. While the declaration sat further down, the first paint
    // after the video's metadata arrived threw "Cannot access 'dragIdx' before
    // initialization" and the calibration overlay stayed blank.
    let dragIdx = -1;
    // Size the analysis canvas to the video's displayed width. Points the user
    // already placed are in the old pixel grid, so they are scaled with it rather
    // than thrown away; the homography is rebuilt from the scaled corners.
    const applyAnalysisSize = () => {
      if (!canvasEl || !videoEl || !videoEl.videoWidth || !document.body.contains(canvasEl)) return;
      const w = analysisWidth();
      // #48: a saved calibration is in the pixel grid of the canvas it was drawn on.
      // Opened at another width it used to be used as-is, which put every metre off by
      // that factor while the number still looked normal. Rescale it to this grid.
      if (state.calib?.H && state.calib.canvas?.w && state.calib.canvas.w !== w) {
        const fixed = rescaleH(state.calib.H, w / state.calib.canvas.w);
        if (fixed) {
          state.calib = { ...state.calib, H: fixed, canvas: { w, h: Math.round(w * videoEl.videoHeight / videoEl.videoWidth) } };
        }
      }
      const k = canvasEl.width ? w / canvasEl.width : 1;
      if (k !== 1) {
        calibPts = calibPts.map(p => ({ x: p.x * k, y: p.y * k }));
        seeds = seeds.map(s => ({ ...s, x: s.x * k, y: s.y * k }));
      }
      canvasEl.width = w;
      canvasEl.height = Math.round(w * videoEl.videoHeight / videoEl.videoWidth);
      canvasEl._H = null;
      ctx = canvasEl.getContext('2d');
      syncOverlay(root, videoEl);
      if (calibPts.length === 4) finishCalib();
      drawFrame();
    };
    if (state.video && state.video.blob instanceof Blob) {
      const url = URL.createObjectURL(state.video.blob);
      videoEl.src = url;
      videoEl.addEventListener('loadeddata', () => { drawFrame(); updateCalibHint(); });
      videoEl.addEventListener('loadedmetadata', async () => {
        const dur = await videoDuration(videoEl);
        applyAnalysisSize();
        window.addEventListener('resize', applyAnalysisSize);
        window.addEventListener('orientationchange', applyAnalysisSize);
        if (!$('#trTo').value) {
          if (dur > 0) $('#trTo').value = Math.floor(dur);
          else toast('لم يتمكن المتصفح من قراءة مدة الفيديو — اكتب نهاية المقطع بالثواني قبل التتبع', 'warn', 6000);
        }
        ctx = canvasEl.getContext('2d');
        drawFrame();
        // deep link from the analysis screens: #/video?t=12.3 jumps to that moment
        const want = Number(new URLSearchParams(location.hash.split('?')[1] ?? '').get('t'));
        if (Number.isFinite(want) && want > 0 && (dur <= 0 || want < dur)) {
          try { videoEl.currentTime = want; } catch { /* seek before metadata settles */ }
          $('#tNow').textContent = timeFmt(want);
        }
      });
      videoEl.addEventListener('error', () => {
        const code = videoEl.error?.code;
        const why = code === 4
          ? 'صيغة الفيديو غير مدعومة في هذا المتصفح — جرّب MP4 (H.264) أو WebM.'
          : 'تعذر تشغيل الفيديو.';
        toast(why, 'err', 8000);
        const box = $('#vidErr', root);
        if (box) box.textContent = why;
      });
      videoEl.addEventListener('timeupdate', () => {
        $('#tNow').textContent = timeFmt(videoEl.currentTime);
        drawOverlay();
      });
    } else {
      $('#vidFile')?.addEventListener('change', async e => {
        const f = e.target.files[0];
        if (!f) return;
        if (!(await allow('video.import', 'استيراد فيديو'))) return;
        toast('جارٍ حفظ الفيديو…', 'info');
        await db.put('videos', {
          matchId: state.matchId, name: f.name, type: f.type, size: f.size,
          blob: f, addedAt: new Date().toISOString(),
        });
        await db.audit('محلل', 'استيراد فيديو', f.name);
        await loadMatch();
        toast('تم حفظ الفيديو — جارٍ بدء التحليل التلقائي', 'ok', 4000);
        // No extra taps: land on the detection screen with the auto flag set.
        location.hash = '#/detect?auto=1';
        location.reload();
      });
      return;
    }

    $('#delVid', root)?.addEventListener('click', async () => {
      if (!confirm('حذف فيديو هذه المباراة؟')) return;
      await db.del('videos', state.video.id);
      await loadMatch();
      location.reload();
    });
    $('#playPause', root)?.addEventListener('click', () => videoEl.paused ? videoEl.play() : videoEl.pause());
    $('#frameBtn', root)?.addEventListener('click', () => { drawFrame(); toast('تم التقاط الإطار', 'ok'); });
    $$('[data-panel]', root).forEach(b => b.addEventListener('click', () => {
      $$('[data-panel]', root).forEach(x => x.classList.toggle('active', x === b));
      for (const p of ['calib', 'ptrack', 'track', 'preview']) $('#panel-' + p, root).style.display = p === b.dataset.panel ? '' : 'none';
      if (b.dataset.panel === 'track' || b.dataset.panel === 'calib') { drawFrame(); updateCalibHint(); }
    }));
    // With no video loaded the calibration canvas has nothing to show, so the hint is
    // the only thing on screen that explains why.
    updateCalibHint();

    /* ---- calibration ---- */
    const targets = () => calibrationPresets(state.match.pitch).find(p => p.id === $('#preset', root).value).points;
    const refreshTargets = () => {
      presetPoints = targets();
      calibPts = [];
      $('#calibTargets', root).innerHTML = presetPoints.map((p, i) =>
        `<span class="badge" data-t="${i}">${i + 1}. ${p.name}</span>`).join('');
      $('#saveCalib', root).disabled = true;
      const undoBtn = $('#undoCalib', root); if (undoBtn) undoBtn.disabled = true;
      $('#calibMsg', root).textContent = '';
      canvasEl._H = null;
      const note = $('#calibOverlayNote', root); if (note) note.textContent = '';
      const first = $('#calibTargets', root).querySelector('[data-t="0"]'); if (first) first.classList.add('cur');
      drawFrame();
    };
    $('#preset', root)?.addEventListener('change', refreshTargets);
    refreshTargets();

    // Tapping places a point, and the same finger can drag it until it sits on
    // the right spot. A loupe in the corner shows the pixels under the point, so
    // a phone user can land on a line instead of next to it.
    const hitRadius = () => Math.max(16, canvasEl.width * 0.02);
    const localPt = e => canvasPoint(e.clientX, e.clientY, canvasEl.getBoundingClientRect(), canvasEl.width, canvasEl.height);
    const finishCalib = () => {
      for (const b of $$('[data-t]', root)) b.classList.remove('cur');
      const undo = $('#undoCalib', root); if (undo) undo.disabled = !calibPts.length;
      const note = $('#calibOverlayNote', root);
      if (calibPts.length < presetPoints.length) {
        const next = $('#calibTargets', root).querySelector(`[data-t="${calibPts.length}"]`);
        if (next) next.classList.add('cur');
        canvasEl._H = null;
        if (note) note.textContent = '';
        return;
      }
      const H = homographyDLT(calibPts, presetPoints);
      if (!H.ok) {
        $('#calibMsg', root).innerHTML = `<span style="color:var(--red)">${H.reason}</span>`;
        canvasEl._H = null; return;
      }
      const quad = quadSanity(calibPts, canvasEl.width, canvasEl.height);
      if (!quad.ok) {
        $('#calibMsg', root).innerHTML = `<span style="color:var(--red)">${quad.reason}</span>`;
        canvasEl._H = null; return;
      }
      // With exactly four points the homography passes through all of them, so the
      // residual is zero whatever you tapped. Showing "0 m" as a quality score
      // would be a number that cannot fail; the drawn pitch is the real check.
      // The paint on the frame is the one check that can fail, so the four points
      // are measured against the detected markings and nudged onto them. When the
      // frame has no markings to measure, the manual calibration stands unchanged
      // and the screen says why instead of showing a number it cannot back.
      let Huse = H, lineReport = '';
      try {
        const frameCanvas = document.createElement('canvas');
        frameCanvas.width = canvasEl.width; frameCanvas.height = canvasEl.height;
        frameCanvas.getContext('2d').drawImage(videoEl, 0, 0, frameCanvas.width, frameCanvas.height);
        const ac = autoCalibrate({
          img: frameCanvas.getContext('2d').getImageData(0, 0, frameCanvas.width, frameCanvas.height),
          corners: calibPts, targets: presetPoints, dims: state.match?.pitch || undefined,
        });
        const lineTxt = c => `<b>${c.linesHit}/${c.lines}</b> خط (${Math.round(c.coverage * 100)}٪ من ${c.hits}/${c.samples} عيّنة)`;
        if (ac.ok && ac.applied) {
          lineReport = `<br>خطوط الملعب: ${lineTxt(ac.after)} — كانت ${lineTxt(ac.before)}. النقاط اتظبطت ${ac.meanMove} بكسل في المتوسط.`;
          calibPts = ac.corners.map(p => ({ x: p.x, y: p.y }));
          Huse = { ok: true, H: ac.H, rms: H.rms };
        } else if (ac.ok) {
          lineReport = `<br>خطوط الملعب: ${lineTxt(ac.before)} — مفيش تحسين كفاية، النقاط زي ما هي.`;
        } else {
          lineReport = `<br>مش قادر أتحقق من الخطوط: ${ac.reason}. المعايرة اليدوية زي ما هي.`;
        }
      } catch (e) { lineReport = `<br>فحص الخطوط فشل: ${e.message}.`; }

      const msg = presetPoints.length === 4
        ? 'النقاط الأربعة اتحسبت. <b>مفيش رقم دقة من النقاط نفسها</b> — أربع نقاط بتعدّي من نفسها دايماً. الدليل هو الخطوط البيضاء على الصورة: لازم تنطبق على خطوط الملعب.'
        : `خطأ إعادة الإسقاط: <b>${fmt(H.rms, 2)} م</b> ${H.rms < 1 ? '— معايرة جيدة' : H.rms < 2.5 ? '— مقبولة' : '— ضعيفة، أعد النقر بدقة'}`;
      $('#calibMsg', root).innerHTML = msg + lineReport + calibFitReport();
      $('#saveCalib', root).disabled = false;
      canvasEl._H = Huse;
      drawFrame();
      if (note) note.textContent = 'الخطوط المرسومة على الصورة هي الملعب المحسوب من نقاطك. لو مش منطبقة على خطوط الملعب الحقيقية، اسحب النقاط لحد ما تنطبق — الخطأ بالأمتار لوحده مش دليل إن المعايرة صح.';
    };
    canvasEl.addEventListener('pointerdown', e => {
      if ($('#panel-calib', root).style.display === 'none') return;
      const pt = localPt(e);
      if (!pt) return;
      e.preventDefault();
      const r = hitRadius();
      let near = -1, nd = Infinity;
      calibPts.forEach((p, i) => { const d = Math.hypot(p.x - pt.x, p.y - pt.y); if (d < nd) { nd = d; near = i; } });
      if (near >= 0 && nd <= r * 1.8) dragIdx = near;
      else if (calibPts.length < presetPoints.length) {
        calibPts.push(pt); dragIdx = calibPts.length - 1;
        const badge = $(`[data-t="${dragIdx}"]`, root); if (badge) badge.classList.add('ok');
      } else return;
      try { canvasEl.setPointerCapture(e.pointerId); } catch { /* older browsers */ }
      drawFrame();
    });
    canvasEl.addEventListener('pointermove', e => {
      if (dragIdx < 0) return;
      const pt = localPt(e);
      if (!pt) return;
      e.preventDefault();
      calibPts[dragIdx] = pt;
      drawFrame();
    });
    const endDrag = () => { if (dragIdx < 0) return; dragIdx = -1; finishCalib(); drawFrame(); };
    canvasEl.addEventListener('pointerup', endDrag);
    canvasEl.addEventListener('pointercancel', endDrag);
    $('#undoCalib', root)?.addEventListener('click', () => {
      calibPts.pop();
      $$('[data-t]', root).forEach((b, i) => b.classList.toggle('ok', i < calibPts.length));
      finishCalib(); drawFrame();
    });

    $('#resetCalib', root)?.addEventListener('click', refreshTargets);
    $('#saveCalib', root)?.addEventListener('click', async () => {
      const H = canvasEl._H;
      if (!H?.ok) return;
      // #48: keyed by match + the canvas width it was drawn on. With no id every save
      // added a row, and the load took the first one, so a second save could keep
      // handing back the older homography — drawn on another pixel grid.
      const w = canvasEl.width, h = canvasEl.height;
      await db.put('calibrations', {
        id: `cal:${state.matchId}:${w}`,
        matchId: state.matchId, H: H.H, rms: H.rms, imagePoints: calibPts,
        canvas: { w, h },
        pitchPoints: presetPoints.map(p => ({ x: p.x, y: p.y })), preset: $('#preset', root).value,
        createdAt: new Date().toISOString(),
      });
      await loadMatch();
      toast('تم حفظ المعايرة', 'ok');
      location.reload();
    });

    /* ---- tracking ---- */
    const seedListEl = $('#seedList', root);
    const renderSeeds = () => {
      $('#seedCount', root).textContent = seeds.length + ' هوية';
      seedListEl.innerHTML = seeds.map((s, i) => `
        <div class="item" style="cursor:default">
          <div class="row"><span class="badge ${s.team === 'A' ? 'ok' : 'blue'}">${s.team === 'A' ? 'فريقنا' : 'الخصم'}</span>
            <strong>${s.label}</strong>${s.kind === 'ball' ? '<span class="badge warn">كرة</span>' : ''}</div>
          <div class="row">
            <select data-team="${s.id}" style="width:auto">${['A', 'B'].map(t => `<option value="${t}" ${s.team === t ? 'selected' : ''}>${t === 'A' ? 'فريقنا' : 'الخصم'}</option>`).join('')}</select>
            <select data-player="${s.id}" style="width:auto"><option value="">— لاعب —</option>
              ${state.players.map(p => `<option value="${p.id}" ${s.playerId === p.id ? 'selected' : ''}>${p.name}</option>`).join('')}</select>
            <button class="link" data-del="${s.id}" style="color:var(--red)">حذف</button>
          </div>
        </div>`).join('');
      $$('[data-team]', seedListEl).forEach(sel => sel.addEventListener('change', e => {
        const s = seeds.find(x => x.id === sel.dataset.team); s.team = e.target.value; drawFrame();
      }));
      $$('[data-player]', seedListEl).forEach(sel => sel.addEventListener('change', e => {
        const s = seeds.find(x => x.id === sel.dataset.player); s.playerId = e.target.value || null;
      }));
      $$('[data-del]', seedListEl).forEach(b => b.addEventListener('click', () => {
        seeds = seeds.filter(x => x.id !== b.dataset.del); renderSeeds(); drawFrame();
      }));
    };

    // seed by tapping the frame
    const onSeedClick = e => {
      const src = e.currentTarget;
      if (!src || !src.getBoundingClientRect) return;
      if ($('#panel-track', root).style.display === 'none') return;
      if (calibPts.length && calibPts.length < presetPoints.length) return;
      const pt = canvasPoint(e.clientX, e.clientY, src.getBoundingClientRect(), canvasEl.width, canvasEl.height);
      if (!pt) return;
      const { x, y } = pt;
      const kind = $('#seedBall', root)?.checked ? 'ball' : 'player';
      const s = {
        id: 'tr' + Math.random().toString(36).slice(2, 8),
        label: kind === 'ball' ? 'الكرة' : '#' + (seeds.filter(v => v.kind !== 'ball').length + 1),
        team: 'A', playerId: null, x, y, kind,
      };
      seeds.push(s);
      renderSeeds();
      drawFrame();
    };
    canvasEl.addEventListener('click', onSeedClick);
    $('#seedCanvas', root)?.addEventListener('click', onSeedClick);

    $('#clearSeeds', root)?.addEventListener('click', () => { seeds = []; renderSeeds(); drawFrame(); });

    $('#seedFromDetect', root)?.addEventListener('click', async () => {
      const rows = await db.byIndex('detections', 'matchId', state.matchId);
      const det = rows.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
      if (!det?.frames?.length) {
        toast('مفيش كشف محفوظ — شغّل شاشة «الكشف الذكي» الأول', 'warn', 6000);
        return;
      }
      const from = Number($('#trFrom', root).value) || 0;
      let best = null, bd = Infinity;
      for (const f of det.frames) { const d = Math.abs(f.t - from); if (d < bd) { bd = d; best = f; } }
      if (!best) { toast('نتيجة الكشف فاضية', 'warn'); return; }
      const srcW = det.video?.w || videoEl.videoWidth || canvasEl.width;
      const k = canvasEl.width / srcW;
      const cands = best.boxes
        .filter(b => b.c === 0 && b.h * k >= 18)
        .sort((a, b) => (b.w * b.h) - (a.w * a.h))
        .slice(0, 22);
      if (!cands.length) { toast('الكشف ملقاش لاعبين كبار كفاية في الإطار ده', 'warn', 6000); return; }
      await seek(videoEl, best.t);
      seeds = [];
      for (const b of cands) {
        seeds.push({
          id: 'tr' + Math.random().toString(36).slice(2, 8),
          label: '#' + (seeds.length + 1), team: 'A', playerId: null,
          x: Math.round((b.x + b.w / 2) * k), y: Math.round((b.y + b.h / 2) * k), kind: 'player',
          conf: b.s,
        });
      }
      renderSeeds(); drawFrame();
      toast(`أُضيف ${seeds.length} لاعب من الكشف عند ${timeFmt(best.t)} — راجع الهويات وعدّل الفرق`, 'ok', 6000);
    });

    $('#autoSeed', root)?.addEventListener('click', async () => {
      if (!seedFrameImage) { toast('التقط الإطار أولًا', 'warn'); return; }
      const t = videoEl.currentTime;
      await seek(videoEl, Math.min(videoEl.duration - 0.05, t + 0.6));
      const img2 = grabGray();
      await seek(videoEl, t);
      const cands = motionCandidates(img2, seedFrameImage, { threshold: 26, minArea: 120, maxCandidates: 24 });
      if (!cands.length) { toast('لم أجد حركة كافية — حرّك الإطار الزمني أو انقر يدويًا', 'warn'); return; }
      for (const c of cands) {
        seeds.push({ id: 'tr' + Math.random().toString(36).slice(2, 8), label: '#' + (seeds.length + 1), team: 'A', playerId: null, x: c.x, y: c.y, kind: 'player', conf: c.conf });
      }
      renderSeeds(); drawFrame();
      toast(`أُضيفت ${cands.length} هوية مقترحة من الحركة — احذف ما ليس لاعبًا`, 'ok', 5000);
    });

    $('#autoTeam', root)?.addEventListener('click', () => {
      if (!seedFrameImage) { toast('التقط الإطار أولًا', 'warn'); return; }
      const fake = seeds.filter(s => s.kind !== 'ball').map(s => {
        const t = new Tracker();
        const k = kitSample({ data: seedFrameImage.rgba, width: seedFrameImage.width, height: seedFrameImage.height }, s.x, s.y, 26);
        return { kit: k, team: null, id: s.id };
      });
      const res = assignTeams(fake);
      if (!res.ok) { toast(res.reason ?? 'تعذر تصنيف الفرق', 'warn'); return; }
      for (const f of fake) { const s = seeds.find(x => x.id === f.id); if (s) s.team = f.team ?? 'A'; }
      renderSeeds(); drawFrame();
      toast(`صُنّفت الفرق من الألوان (${res.a} / ${res.b}) — راجعها وعدّل إن لزم`, 'ok', 5000);
    });

    $('#runTrack', root)?.addEventListener('click', async () => {
      if (!seeds.length) { toast('أضف هوية لاعب واحدة على الأقل', 'warn'); return; }
      const fps = Number($('#trFps', root).value);
      const from = Number($('#trFrom', root).value) || 0;
      const to = Number($('#trTo', root).value) || await videoDuration(videoEl);
      if (!(to > from)) {
        toast('مدة الفيديو غير معروفة — اكتب نهاية المقطع بالثواني ثم شغّل التتبع', 'err', 6000);
        return;
      }
      const total = Math.floor((to - from) * fps);
      if (total > 3000) { toast('المقطع طويل جدًا لهذه المعالجة — قلّل المدة أو معدل الإطارات', 'err'); return; }
      running = true; cancelRun = false;
      $('#runTrack', root).disabled = true;
      $('#stopTrack', root).style.display = '';
      await runTracking({ fps, from, to, total, root });
    });
    $('#stopTrack', root)?.addEventListener('click', () => { cancelRun = true; });

    // Coverage check: run the real detector on spread frames and report what it
    // found. It says nothing about positional accuracy - that needs labelled
    // ground truth - and the wording on screen keeps that distinction.
    $('#qcheck', root)?.addEventListener('click', async () => {
      const line = $('#qLine', root), btn = $('#qcheck', root);
      if (!line || !btn) return;
      btn.disabled = true;
      line.textContent = 'بيحمّل الموديل ويفحص ١٢ إطار… (أول مرة بينزّل الموديل مرة واحدة)';
      try {
        const det = new Detector({ size: 640 });
        await det.load(p => { line.textContent = `بيحمّل الموديل… ${Math.round((p.pct ?? 0) * 100)}%`; });
        const dur = await videoDuration(videoEl);
        const n = 12, samples = [];
        for (let i = 0; i < n; i++) {
          const t = dur ? (dur * i) / n : 0;
          await seek(videoEl, t);
          const r = await det.detect(videoEl);
          samples.push({ t, persons: r.boxes.filter(b => b.cls === 0).length, ball: r.boxes.some(b => b.cls === 32), ms: r.ms });
          line.textContent = `بيفحص… ${i + 1} من ${n}`;
        }
        const q = qualityFromSamples(samples);
        line.textContent = qualityText(q);
        const badge = $('#qBadge', root);
        if (badge) {
          badge.style.display = '';
          badge.textContent = q.verdict === 'good' ? 'مناسب' : q.verdict === 'partial' ? 'جزئي' : 'مش كفاية';
        }
        state.qcheck = q;
      } catch (e) {
        line.textContent = `فحص الجودة فشل: ${e.message}`;
      } finally {
        btn.disabled = false;
      }
    });

    /* ---- preview ---- */
    if (state.track) {
      const camEl0 = $('#camLine', root);
      if (camEl0 && state.track.cam) camEl0.innerHTML = camSummaryHTML(state.track.cam);
      const legend = $('#prevLegend', root);
      if (legend) {
        legend.innerHTML = state.track.players.map(p => `<span class="badge ${p.team === 'A' ? 'ok' : 'blue'}">${p.label} — ${p.team === 'A' ? 'فريقنا' : 'الخصم'}</span>`).join('');
      }
    }

    /* ---- helpers ---- */
    // The projected model on the frame is the check the analyst can trust. An
    // automatic "agreement" percentage was tried and rejected: on a calibration
    // that visibly sits on the paint it scored 13%, so that number would have told
    // users their correct calibration was wrong. Nothing here reports it.
    function calibFitReport() {
      return '';
    }

    // Project the pitch model through the inverse homography so it lands on the
    // frame. If the markings line up, the calibration is right; if they float off
    // the paint, the points are wrong no matter what the metre error says.
    function drawPitchFit() {
      const inv = invert3(canvasEl._H.H);
      if (!inv) return;
      const dims = state.match?.pitch || { length: 105, width: 68 };
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 2;
      ctx.shadowColor = 'rgba(0,0,0,0.7)'; ctx.shadowBlur = 3;
      for (const poly of pitchModelPolylines(dims)) {
        ctx.beginPath();
        let started = false;
        for (const [px, py] of poly) {
          const p = applyH(inv, { x: px, y: py });
          if (!p || !isFinite(p.x) || !isFinite(p.y) || Math.abs(p.x) > 20000 || Math.abs(p.y) > 20000) { started = false; continue; }
          if (!started) { ctx.moveTo(p.x, p.y); started = true; } else ctx.lineTo(p.x, p.y);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    // Magnified view of the pixels under the point being dragged.
    function drawLoupe() {
      const p = calibPts[dragIdx];
      if (!p) return;
      const R = 72, Z = 4;
      const cx = canvasEl.width - R - 16, cy = R + 16;
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
      ctx.fillStyle = '#000'; ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
      try {
        const sx = videoEl.videoWidth / canvasEl.width, sy = videoEl.videoHeight / canvasEl.height;
        ctx.drawImage(videoEl,
          (p.x - R / Z) * sx, (p.y - R / Z) * sy, ((R * 2) / Z) * sx, ((R * 2) / Z) * sy,
          cx - R, cy - R, R * 2, R * 2);
      } catch { /* frame not ready */ }
      ctx.restore();
      ctx.save();
      ctx.strokeStyle = '#39d98a'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy); ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('نقطة ' + (dragIdx + 1) + ' — ' + (presetPoints[dragIdx]?.name ?? ''), cx, cy + R + 16);
      ctx.restore();
    }

    // The calibration canvas used to stay blank until «التقاط الإطار» was pressed: the
    // only paint ran on loadedmetadata, before the first frame was decodable, and
    // nothing repainted after it. On a phone that reads as a broken screen — the
    // instructions say "tap the image" and the image is empty. Now the frame is painted
    // as soon as one exists, and when none does the hint says what to press.
    function updateCalibHint() {
      const h = $('#calibHint', root);
      if (!h) return;
      const hasFrame = !!(videoEl && videoEl.readyState >= 2 && videoEl.videoWidth && canvasEl?.width);
      h.hidden = hasFrame;
    }

    async function drawFrame() {
      if (!ctx) return;
      try { ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height); } catch { /* frame not ready */ }
      seedFrameImage = grabGray();
      // calibration points
      calibPts.forEach((p, i) => {
        ctx.beginPath(); ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(57,217,138,.9)'; ctx.fill();
        ctx.fillStyle = '#04120b'; ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(String(i + 1), p.x, p.y);
      });
      // the pitch model projected through the calibration points
      if (canvasEl._H?.ok) drawPitchFit();
      if (dragIdx >= 0) drawLoupe();
      // keep the tracking panel's frame in sync so players can be tapped there
      const sc = $('#seedCanvas', root);
      if (sc) {
        try {
          const sctx = sc.getContext('2d');
          sctx.drawImage(canvasEl, 0, 0, sc.width, sc.height);
          for (const sd of seeds) {
            const k = sc.width / canvasEl.width;
            sctx.beginPath(); sctx.arc(sd.x * k, sd.y * k, 9, 0, Math.PI * 2);
            sctx.strokeStyle = sd.team === 'A' ? '#39d98a' : '#4aa8ff'; sctx.lineWidth = 2; sctx.stroke();
            sctx.fillStyle = '#fff'; sctx.font = '10px sans-serif'; sctx.textAlign = 'center';
            sctx.fillText(sd.label, sd.x * k, sd.y * k - 12);
          }
        } catch { /* canvas not ready */ }
      }
      // seeds
      for (const s of seeds) {
        ctx.beginPath(); ctx.arc(s.x, s.y, 9, 0, Math.PI * 2);
        ctx.strokeStyle = s.team === 'A' ? '#39d98a' : '#4aa8ff'; ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = '#fff'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(s.label, s.x, s.y - 12);
      }
    }

    function grabGray() {
      if (!ctx) return null;
      const w = canvasEl.width, h = canvasEl.height;
      const img = ctx.getImageData(0, 0, w, h);
      const g = toGray(img);
      return { gray: g.gray, rgba: img.data, width: w, height: h };
    }

    /* ---- tap a player on the video and follow him ---- */
    let ptRun = null;
    // The last run's per-frame boxes, so the overlay can follow the video after
    // the run instead of freezing on its last frame while the video plays on.
    let ptSteps = null, ptT0 = 0, ptFps = 12, ptKx = 1, ptKy = 1;
    // #42: the frame the run actually ended on, kept as pixels. The overlay used to be painted
    // only from the video's playhead, and the playhead is parked past the last tracked frame
    // after a run, so a finished run showed an empty canvas until the analyst scrubbed. The
    // snapshot needs no seek: it is the frame the trail belongs to.
    let ptSnap = null;
    // While the snapshot is on screen, the playhead must not wipe it: a late timeupdate from the
    // run's last seek cleared the canvas and the finished run looked empty again.
    let ptFrozen = false;
    // #44: re-pointing by hand. After a run that lost frames, the analyst taps the
    // player again and the run continues on the SAME identity, so the gap stays a
    // gap instead of starting a second player path that has to be read separately.
    let ptLastPid = null;
    let ptContinue = false;
    const ptSnapCv = document.createElement('canvas');
    // #35: the centre line in video pixels, kept so it can be repainted every
    // time the overlay is cleared (the video's timeupdate wipes the canvas).
    let ptRibbon = null;
    const ptStatus = (msg, kind) => {
      const n = $('#ptStatus', root); if (!n) return;
      // #46: the same message twice looked like a dead screen — the text did not move,
      // so a second tap on the same wrong spot read as "nothing happened". A repeat
      // blinks once, which is the visible proof that the tap landed.
      const same = n.textContent === msg;
      n.textContent = msg;
      n.style.color = kind === 'bad' ? '#ff8a80' : (kind === 'ok' ? '#3ddc97' : '');
      if (same) {
        n.style.transition = 'none'; n.style.opacity = '0.25';
        requestAnimationFrame(() => { n.style.transition = 'opacity .25s'; n.style.opacity = '1'; });
      }
    };
    async function frameRGBA(t) {
      // #46: a seek that never fired its event hung this await, and a hung run left
      // ptRun set for the rest of the session. Bounded, so the loop always moves on.
      if (t != null) await Promise.race([seek(videoEl, t), new Promise(r => setTimeout(r, 3000))]);
      ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
      const img = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height);
      return { rgba: img.data, w: canvasEl.width, h: canvasEl.height };
    }
    async function pickAndTrack(px, py) {
      if (ptRun) return;
      ptFrozen = false;
      // #41: `cancelRun` is set when this screen unmounts and was only cleared by the
      // seed-based tracking button. Come back to the screen, tap a player, and the loop
      // broke on its first frame: "اتتبع 0.0 ثانية · واثق 0 إطار" and no reason why.
      cancelRun = false;
      if (!ctx) { ptStatus('الفيديو لسه مش جاهز.', 'bad'); return; }
      const fps = Number($('#ptFps', root)?.value) || 12;
      const dur = Math.max(2, Math.min(20, Number($('#ptDur', root)?.value) || 6));
      const t0 = videoEl.currentTime;
      const f0 = await frameRGBA(t0);
      // The tap arrives in the video's own pixels; the frame the tracker works on
      // may be a different size (the capture canvas is bigger), so scale it here.
      // Without this the box sits at two-thirds of the real position.
      const vw0 = videoEl.videoWidth || f0.w, vh0 = videoEl.videoHeight || f0.h;
      px = px * (f0.w / vw0); py = py * (f0.h / vh0);
      const boxH = Math.max(8, Math.round(f0.h * 0.08));
      const boxW = Math.max(4, Math.round(boxH * 0.5));
      let box = { x: Math.round(px - boxW / 2), y: Math.round(py - boxH / 2), w: boxW, h: boxH };
      const key = colorKey(f0.rgba, f0.w, f0.h, box);
      if (!key || key.samples < 20) { ptStatus('مفيش لون قميص واضح تحت النقرة — دوس على نص اللاعب.', 'bad'); return; }
      // A tap on the grass or the crowd gives a colour that covers a big slice of
      // the frame, and tracking it follows the pitch instead of a player. Say so
      // instead of reporting a lost player who was never picked up.
      const cover = keyCoverage(f0.rgba, f0.w, f0.h, key);
      if (cover > 0.04) {
        ptStatus(`النقطة دي على ${cover > 0.12 ? 'الخلفية' : 'أرض الملعب'} مش على لاعب (اللون ده مغطي ${(cover * 100).toFixed(0)}٪ من الصورة) — دوس على جسم اللاعب نفسه.`, 'bad');
        return;
      }
      const m0 = colorMask(f0.rgba, f0.w, f0.h, key);
      const ext0 = blobExtent(m0, f0.w, f0.h, box);
      if (ext0 && ext0.h >= 8) box = { x: ext0.x, y: ext0.y, w: ext0.w, h: ext0.h };
      let c0 = 0;
      for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) if (m0[y * f0.w + x]) c0++;
      const refScore = c0 / (box.w * box.h);
      const H = state.calib?.H ?? null;
      // #47: tapping four corners is not a calibration until it is saved, and a run with
      // no saved H silently loses the metres. Say it once, where the run starts.
      if (!H && calibPts.length === 4) toast('المعايرة مش متحفظة — دوس «حفظ المعايرة» عشان المسافة تتحسب بالمتر', 'warn', 4000);
      const ov = syncOverlay(root, videoEl);
      const oc = ov?.getContext('2d');
      const kx = ov ? ov.width / f0.w : 1, ky = ov ? ov.height / f0.h : 1;
      // Green = held with a confident match, amber = the box is a guess (the
      // player was just re-found, so a swap between team-mates is possible),
      // red = lost. The analyst has to be able to see which is which.
      let trail = [];
      const drawBox = (b, state) => {
        if (!oc) return;
        oc.clearRect(0, 0, ov.width, ov.height);
        // The path he actually covered, drawn under the box. Lost frames are not
        // in it, so the line never crosses a gap the tracker did not see.
        if (trail.length > 1) {
          oc.strokeStyle = 'rgba(61,220,151,0.55)'; oc.lineWidth = 2; oc.beginPath();
          trail.forEach((p, i) => { const X = p[0] * kx, Y = p[1] * ky; if (i === 0) oc.moveTo(X, Y); else oc.lineTo(X, Y); });
          oc.stroke();
          drawTrailArrows(oc, trail, kx, ky);
        }
        oc.strokeStyle = state === 'lost' ? '#ff5252' : (state === 'unsure' ? '#f0b429' : '#3ddc97');
        oc.lineWidth = 2;
        oc.strokeRect(b.x * kx, b.y * ky, b.w * kx, b.h * ky);
        if (state === 'unsure') {
          oc.fillStyle = '#f0b429'; oc.font = '11px sans-serif'; oc.textAlign = 'center';
          oc.fillText('غير مؤكد', b.x * kx + (b.w * kx) / 2, b.y * ky - 4);
        }
      };
      ptRun = { stop: false };
      const total = Math.round(dur * fps);
      // The loop itself lives in core/trackrun.js so the offline harness can run
      // exactly the same code over the same clip and its numbers mean something.
      const run = createRun({ key, box, refScore, extent: ext0, frame0: f0, fps, dur, calibH: H });
      trail = run.trail;
      const stopBtn = $('#ptStop', root); if (stopBtn) stopBtn.style.display = '';
      ptStatus(`بيتتبع… 0 من ${total} إطار`);
      // #46: nothing cleared ptRun when the run threw or when one of its seeks never
      // fired. A stuck ptRun then made every later tap on the video return without a
      // word, which reads as a dead screen. The flag is cleared in finally, always.
      try {
      while (!run.done) {
        if (ptRun.stop || cancelRun) break;
        const f = await frameRGBA(t0 + run.i / fps);
        const ev = stepRun(run, f);
        if (!ev.done) ptSnap = new ImageData(new Uint8ClampedArray(f.rgba), f.w, f.h);
        if (ev.draw) drawBox(ev.draw.box, ev.draw.state);
        if (ev.notice === 'suspect') ptStatus('اشتباه تبديل هوية: اللاعب اللي اتلقى ورا اتجاه الجري — الإطارات الجاية متأشرة كغير مؤكدة.', 'bad');
        const p = ev.progress;
        ptStatus(`بيتتبع… ${p.i} من ${p.total} إطار · واثق ${p.conf} · ضاع ${p.lost} · غير مؤكد ${p.unsure}`
          + (p.reacq ? ` · رجعته ${p.reacq} مرة` : ''));
        // #36: one breath per frame, so the stop button and the video controls stay usable.
        await new Promise(r => setTimeout(r, 0));
      }
      const fin = finishRun(run);
      const { steps, conf, lost, unsure, reacq, firstLost } = fin;
      const firstLostT = firstLost == null ? null : (t0 + firstLost / fps).toFixed(2);
      const dist = H ? trackMetres(steps, H, { fps }) : { metres: null, frames: 0, gaps: 0, uncertain: unsure, uncertainSeconds: null, reason: 'no-calibration' };
      const metres = dist.metres == null
        ? (dist.reason === 'too-few-frames' ? 'مش محسوبة (إطارات قليلة)' : 'مش محسوبة (محتاج معايرة الملعب)')
        : `${fmt(dist.metres, 1)} م`
          + (dist.gaps ? ` · ${dist.gaps} فجوة مش محسوبة` : '')
          + (dist.uncertainSeconds ? ` · ${fmt(dist.uncertainSeconds, 1)} ثانية غير مؤكدة` : '');
      // Straightness of the path, shown so nobody reads a hop between two men in
      // the same kit as movement. Over 2.5 the path is called unreliable in words,
      // not just in a number.
      const ps = pathStats(steps);
      const pathTxt = ps.ratio == null ? ''
        : ` · المسار ${ps.ratio}× إزاحته` + (ps.ratio > 2.5 ? ' — مسار غير موثوق' : '');
      // Write the run into the match track first, so the tactical screens and
      // the centre line below work from this run and not from an older one.
      let merged = null;
      if (H && steps?.length) {
        const known = (state.track?.players ?? []).find(p => p.id === ptLastPid);
        const continuing = !!(ptContinue && known);
        const pid = continuing ? ptLastPid : 'trk' + ((state.track?.players?.length ?? 0) + 1);
        merged = mergeRun(state.track?.frames ?? [], steps, {
          t0, fps, H, pid, team: known?.team ?? 'A',
          label: continuing ? known.label : `تتبع ${(state.track?.players?.length ?? 0) + 1}`,
        });
        if (merged.ok) {
          state.track = {
            ...(state.track ?? {}),
            players: [...(state.track?.players ?? []).filter(p => p.id !== pid), merged.player],
            frames: merged.frames,
            canvas: { w: ov?.width ?? f0.w, h: ov?.height ?? f0.h },
            fps,
          };
          // #56: the manual run used to live in memory only, so a reload threw away the
          // analyst's work. It is saved now, under its own key and marked `kind: 'manual'`,
          // so it never overwrites the detector's track for the same match.
          try {
            const canvasW = ov?.width ?? f0.w, canvasH = ov?.height ?? f0.h;
            await db.put('tracks', {
              id: `track:manual:${state.matchId}:${canvasW}`,
              kind: 'manual',
              matchId: state.matchId,
              fps,
              players: [...(state.track?.players ?? []).filter(p => p.id !== pid), merged.player],
              frames: merged.frames,
              canvas: { w: canvasW, h: canvasH },
              cam: { frames: 0, compensated: 0, meanMag: 0, maxMag: 0 },
              calibRms: state.calib?.rms ?? null,
              createdAt: new Date().toISOString(),
            });
            state.trackKinds = ['manual'];
          } catch (err) { ptStatus('التتبع اتحسب بس الحفظ فشل: ' + (err?.message || err), 'bad'); }
          await recompute();
          ptLastPid = pid;
        }
      }
      ptContinue = false;
      // #47: this button used to appear only after a run that had a saved calibration,
      // so a screen with four tapped corners and no button read as broken. It is on the
      // screen from the start now, and it names what is missing when it is pressed.
      // #35: the team's centre line over the clip, drawn on the video itself.
      const cl = centreLine(state.shape?.series ?? []);
      let ribbonTxt = '';
      ptRibbon = null;
      if (oc && cl.ok) {
        const rb = ribbonSegments(cl.samples, H);
        if (rb.ok) {
          const Hinv = invert3(H);
          const centres = [];
          if (Hinv) {
            cl.samples.forEach((s2) => {
              const p = applyH(Hinv, { x: s2.x, y: (s2.yMin + s2.yMax) / 2 });
              if (p) centres.push({ x: p.x, y: p.y });
            });
          }
          ptRibbon = { segments: rb.segments, centres };
          drawRibbon(oc, kx, ky);
          ribbonTxt = ` · خط التمركز اترسم على الفيديو من ${cl.n} إطار (اتحرك ${cl.spread} م على العمق)`
            + (merged?.ok ? ` · اتضاف للتتبع ${merged.added} إطار` : '');
        } else ribbonTxt = ` · خط التمركز: ${rb.reason}`;
      } else if (!cl.ok) ribbonTxt = ` · ${cl.reason}`;
      ptStatus(`اتتبع ${(conf / fps).toFixed(1)} ثانية · واثق ${conf} إطار · ضاع ${lost} إطار`
        + (firstLostT ? ` · أول فقد عند الثانية ${firstLostT}` : ' · مفيش فقد')
        + ` · المسافة ${metres}`
        + pathTxt
        + ribbonTxt
        + (reacq ? ` · لقيت الهوية تاني ${reacq} مرة بعد ما ضاعت` : ''),
        (lost > conf || (dist.uncertainSeconds ?? 0) >= 0.5 || (ps.ratio ?? 0) > 2.5) ? 'bad' : 'ok');
      if (stopBtn) stopBtn.style.display = 'none';
      ptSteps = steps; ptT0 = t0; ptFps = fps; ptKx = kx; ptKy = ky;
      if (oc) drawFrameStrip(oc, steps, ov.width, ov.height);
      // #42: the run ends on the last frame and no timeupdate follows, so the trail and its
      // arrows stayed off the screen until the analyst moved the video. The canvas was empty
      // (0 non-transparent pixels) right after a run of 70 tracked frames. Draw it here, and
      // only after ptRun is cleared: redrawAtTime() refuses to paint while a run is live.
      ptRun = null;
      // #42: draw the frozen last tracked frame with the whole path on it, instead of asking the
      // video's playhead to land somewhere it will not (the webm seek snapped to 6.99 s when the
      // last tracked frame was 5.92 s). The snapshot is the frame the run ended on, so the trail
      // sits on the right picture and a finished run is never an empty canvas.
      drawTrailSnapshot();
      } catch (err) {
        ptStatus('التتبع اتوقف: ' + (err?.message || err), 'bad');
      } finally {
        ptRun = null;
        if (stopBtn) stopBtn.style.display = 'none';
      }
    }
    videoEl?.addEventListener('pointerdown', (e) => {
      // #46: every early return here used to be silent, so a tap that could not
      // start a run looked exactly like a dead screen. Each one says why now.
      if (ptRun) {
        // #46: the running loop rewrites #ptStatus on every frame, so a status line
        // alone is gone before the analyst can read it. The toast sits above the loop.
        const why = 'فيه تتبع شغال دلوقتي — استنى يخلص أو دوس «إيقاف».';
        ptStatus(why, 'bad'); toast(why, 'warn', 4000);
        return;
      }
      if (!canvasEl || !canvasEl.width) { ptStatus('الفيديو لسه مش جاهز للتحليل — استنى ثانية وجرب تاني.', 'bad'); return; }
      const pt = videoPoint(e.clientX, e.clientY, videoEl.getBoundingClientRect(),
        videoEl.videoWidth, videoEl.videoHeight, videoEl.videoWidth, videoEl.videoHeight);
      if (!pt) { ptStatus('النقرة كانت بره صورة الفيديو.', 'bad'); return; }
      pickAndTrack(pt.x, pt.y).catch(err => { ptStatus('التتبع اتوقف: ' + err.message, 'bad'); ptRun = null; });
    });
    $('#ptStop', root)?.addEventListener('click', () => { if (ptRun) ptRun.stop = true; });
    $('#ptContinue', root)?.addEventListener('click', async () => {
      if (ptRun) {
        const why = 'فيه تتبع شغال دلوقتي — استنى يخلص أو دوس «إيقاف».';
        ptStatus(why, 'bad'); toast(why, 'warn', 4000); return;
      }
      // #47: two things can be missing here, and each one is named instead of the
      // button doing nothing.
      if (!state.calib?.H) {
        ptStatus('محتاج معايرة محفوظة الأول: عاير ٤ أركان، وبعدها دوس «حفظ المعايرة». بعد كده الزرار ده بيكمّل المسار على نفس اللاعب.', 'bad');
        return;
      }
      const lastPid = ptLastPid || (state.track?.players ?? []).at(-1)?.id || null;
      if (!lastPid) {
        ptStatus('لسه مفيش مسار: دوس على اللاعب في الفيديو. بعد أول تتبع، الزرار ده بيكمّل عليه بنفس الهوية.', 'bad');
        return;
      }
      ptLastPid = lastPid;
      ptContinue = true;
      // Land on the first frame after the last one that was tracked, so the new tap
      // starts where the identity was lost instead of an arbitrary place.
      const lastT = state.track?.frames?.filter(f => ptLastPid && f.pos?.[ptLastPid]).at(-1)?.t;
      if (Number.isFinite(lastT)) {
        const fps2 = Number($('#ptFps', root)?.value) || 12;
        try { await seek(videoEl, lastT + 1 / fps2); } catch { /* keep the current frame */ }
      }
      ptStatus('دوس على نفس اللاعب في الإطار ده — المسار هيكمّل بنفس الهوية، والفجوة اللي فاتت هتفضل مش محسوبة.');
    });

    // Follow the video: at any moment inside the run, draw the box and the path
    // up to that moment. Outside the run nothing is drawn, so a box can never sit
    // over a frame it does not belong to.
    // The centre line lives in video pixels and is repainted here, otherwise the
    // clearRect above wipes it the moment the video's time moves.
    function drawRibbon(oc3, kx = ptKx, ky = ptKy) {
      if (!ptRibbon || !oc3) return;
      oc3.save();
      oc3.lineWidth = 2; oc3.strokeStyle = 'rgba(255,196,61,0.8)';
      for (const sg of ptRibbon.segments) {
        oc3.beginPath(); oc3.moveTo(sg.x1 * kx, sg.y1 * ky); oc3.lineTo(sg.x2 * kx, sg.y2 * ky); oc3.stroke();
      }
      if (ptRibbon.centres.length > 1) {
        oc3.beginPath(); oc3.strokeStyle = 'rgba(255,196,61,0.4)'; oc3.lineWidth = 1;
        ptRibbon.centres.forEach((p, i) => {
          const X = p.x * kx, Y = p.y * ky;
          if (i) oc3.lineTo(X, Y); else oc3.moveTo(X, Y);
        });
        oc3.stroke();
      }
      oc3.restore();
    }
    // Draw the frozen last tracked frame and the whole path on top of it. No playhead, no seek.
    function drawTrailSnapshot() {
      const ov = syncOverlay(root, videoEl);
      if (!ov) return 0;
      const c = ov.getContext('2d');
      // The analysis canvas already holds the last frame the loop drew (frameRGBA draws into it
      // every frame), so the snapshot is taken from there and never from the video's playhead.
      c.clearRect(0, 0, ov.width, ov.height);
      if (canvasEl && canvasEl.width && canvasEl.height) c.drawImage(canvasEl, 0, 0, ov.width, ov.height);
      ptFrozen = true;
      drawRibbon(c);
      if (!ptSteps) return 0;
      const pts = ptSteps.filter(x => !x.lost && x.w > 0).map(x => [x.x + x.w / 2, x.y + x.h / 2]);
      if (pts.length > 1) {
        c.strokeStyle = 'rgba(61,220,151,0.55)'; c.lineWidth = 2; c.beginPath();
        pts.forEach((p, k) => { const X = p[0] * ptKx, Y = p[1] * ptKy; if (k === 0) c.moveTo(X, Y); else c.lineTo(X, Y); });
        c.stroke();
        drawTrailArrows(c, pts, ptKx, ptKy);
      }
      drawFrameStrip(c, ptSteps, ov.width, ov.height);
      const last = [...ptSteps].reverse().find(x => x.w > 0);
      if (last) {
        c.strokeStyle = last.lost ? '#ff5252' : (last.unsure ? '#f0b429' : '#3ddc97');
        c.lineWidth = 2;
        c.strokeRect(last.x * ptKx, last.y * ptKy, last.w * ptKx, last.h * ptKy);
      }
      return pts.length;
    }
    const redrawAtTime = () => {
      const ov = syncOverlay(root, videoEl);
      if (!ov) return;
      if (ptFrozen) { drawTrailSnapshot(); return; }
      const oc2 = ov.getContext('2d');
      oc2.clearRect(0, 0, ov.width, ov.height);
      drawRibbon(oc2);
      if (!ptSteps || ptRun) return;
      const i = Math.round((videoEl.currentTime - ptT0) * ptFps) - 1;
      if (i < 0 || i >= ptSteps.length) return;
      const pts = ptSteps.slice(0, i + 1).filter(x => !x.lost && x.w > 0)
        .map(x => [x.x + x.w / 2, x.y + x.h / 2]);
      if (pts.length > 1) {
        oc2.strokeStyle = 'rgba(61,220,151,0.55)'; oc2.lineWidth = 2; oc2.beginPath();
        pts.forEach((p, k) => { const X = p[0] * ptKx, Y = p[1] * ptKy; if (k === 0) oc2.moveTo(X, Y); else oc2.lineTo(X, Y); });
        oc2.stroke();
        drawTrailArrows(oc2, pts, ptKx, ptKy);
      }
      drawFrameStrip(oc2, ptSteps, ov.width, ov.height);
      const st = ptSteps[i];
      if (!st || !st.w) return;
      oc2.strokeStyle = st.lost ? '#ff5252' : (st.unsure ? '#f0b429' : '#3ddc97');
      oc2.lineWidth = 2;
      oc2.strokeRect(st.x * ptKx, st.y * ptKy, st.w * ptKx, st.h * ptKy);
    };
    videoEl?.addEventListener('timeupdate', redrawAtTime);
    videoEl?.addEventListener('seeked', redrawAtTime);

    /* ---- automatic ball path: tiled detection, three states, no invented positions ---- */
    let btRun = null, btDet = null;
    const btStatus = (msg, kind) => {
      const n = $('#btStatus', root); if (!n) return;
      n.textContent = msg;
      n.style.color = kind === 'bad' ? '#ff8a80' : (kind === 'ok' ? '#3ddc97' : '');
    };
    async function ensureDetector() {
      if (btDet?.ready) return btDet;
      btStatus('بيحمّل الموديل…');
      const d = new Detector({ conf: 0.25, ballConf: 0.02 });
      await d.load(p => { if (p.total) btStatus(`بيحمّل الموديل… ${Math.round((p.pct || 0) * 100)}%`); });
      btDet = d;
      return d;
    }
    async function ballAutoTrack() {
      if (btRun) return;
      if (ptRun) { btStatus('سيب تتبع اللاعب يخلص الأول.', 'bad'); return; }
      if (!ctx) { btStatus('الفيديو لسه مش جاهز.', 'bad'); return; }
      const fps = Number($('#btFps', root)?.value) || 4;
      const dur = Math.max(1, Math.min(20, Number($('#btDur', root)?.value) || 3));
      btRun = { stop: false };
      const stopBtn = $('#btStop', root); if (stopBtn) stopBtn.style.display = '';
      const runBtn = $('#btRun', root); if (runBtn) runBtn.disabled = true;
      const counts = $('#btCounts', root); if (counts) counts.textContent = '';
      try {
        const det = await ensureDetector();
        const t0 = videoEl.currentTime;
        const total = Math.max(1, Math.round(dur * fps));
        const ov = syncOverlay(root, videoEl);
        const oc = ov?.getContext('2d');
        const kx = ov ? ov.width / canvasEl.width : 1, ky = ov ? ov.height / canvasEl.height : 1;
        const tileCv = document.createElement('canvas');
        const tctx = tileCv.getContext('2d');
        const frames = [];
        let msTotal = 0;
        for (let i = 0; i <= total; i++) {
          if (btRun.stop || cancelRun) break;
          const t = t0 + i / fps;
          const f = await frameRGBA(t);
          const rects = tileRects(f.w, f.h, BALL_TILES, BALL_TILES);
          if (!rects.length) throw new Error('الإطار أصغر من إنه يتقسم.');
          const tStart = performance.now();
          const tileResults = [];
          for (const rect of rects) {
            tileCv.width = rect.w; tileCv.height = rect.h;
            tctx.drawImage(canvasEl, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
            const d = await det.detect(tileCv);
            tileResults.push({ rect, boxes: d.boxes || [] });
          }
          const ms = performance.now() - tStart;
          msTotal += ms;
          const best = mergeBallBoxes(tileResults);
          const score = best ? best.score : 0;
          const st = classifyBall(score);
          frames.push({ t, score, state: st, box: st === 'lost' ? null : best });
          if (oc) {
            oc.clearRect(0, 0, ov.width, ov.height);
            if (best && st !== 'lost') {
              const r = Math.max(7, best.h * 1.6);
              oc.beginPath();
              oc.arc(best.cx * kx, best.cy * ky, r, 0, Math.PI * 2);
              oc.strokeStyle = st === 'unsure' ? '#f0b429' : '#3ddc97';
              oc.lineWidth = 2;
              if (st === 'unsure') oc.setLineDash([4, 3]); else oc.setLineDash([]);
              oc.stroke();
              oc.setLineDash([]);
              oc.fillStyle = st === 'unsure' ? '#f0b429' : '#3ddc97';
              oc.font = '11px sans-serif'; oc.textAlign = 'center';
              oc.fillText(st === 'unsure' ? 'غير مؤكد' : 'كرة', best.cx * kx, best.cy * ky - r - 4);
            }
          }
          const done = i + 1;
          const per = msTotal / done;
          btStatus(`بيتتبع الكورة… ${done} من ${total + 1} إطار · ${(per / 1000).toFixed(2)} ثانية/إطار`
            + (per * (total + 1 - done) / 1000 > 3 ? ` · باقي ~${Math.round(per * (total + 1 - done) / 1000)} ث` : ''));
        }
        const path = ballPath(frames);
        const sum = ballSummary(frames);
        state.ballTrack = { fps, from: t0, frames: path, summary: sum };
        const perFrame = frames.length ? msTotal / frames.length / 1000 : 0;
        if (counts) counts.textContent = ballSummaryText(sum) + ` · ${perFrame.toFixed(2)} ثانية/إطار على الجهاز ده`;
        btStatus(sum.confident
          ? `خلاص: ${sum.confident} إطار الكورة فيه مقروءة، ${sum.unsure} غير مؤكد، ${sum.lost} مفقود.`
          : 'مفيش ولا إطار قُرئت فيه الكورة فوق العتبة في المقطع ده — ده مش خطأ في التشغيل، الكشف مش شايفها.',
          sum.confident ? 'ok' : 'bad');
        toast('مسار الكورة اتسجل', 'ok');
      } catch (err) {
        btStatus('تتبع الكورة اتوقف: ' + err.message, 'bad');
      } finally {
        if (stopBtn) stopBtn.style.display = 'none';
        if (runBtn) runBtn.disabled = false;
        btRun = null;
      }
    }
    $('#btRun', root)?.addEventListener('click', () => { ballAutoTrack(); });
    $('#btStop', root)?.addEventListener('click', () => { if (btRun) btRun.stop = true; });

    function drawOverlay() {
      const ov = syncOverlay(root, videoEl);
      if (!ov || !state.track || !state.calib) return;
      const c = ov.getContext('2d');
      c.clearRect(0, 0, ov.width, ov.height);
      const t = videoEl.currentTime;
      const frames = state.track.frames;
      let best = null, bd = Infinity;
      for (const f of frames) { const d = Math.abs(f.t - t); if (d < bd) { bd = d; best = f; } }
      if (!best || bd > 1.5) return;
      const inv = invert3(state.calib.H);
      if (!inv) return;
      const sx = ov.width / state.track.canvas.w, sy = ov.height / state.track.canvas.h;
      for (const [id, p] of Object.entries(best.pos ?? {})) {
        const tr = state.track.players.find(x => x.id === id);
        if (!tr) continue;
        const img = applyH(inv, { x: p[0], y: p[1] });
        if (!img) continue;
        c.beginPath();
        c.arc(img.x * sx, img.y * sy, 8, 0, Math.PI * 2);
        c.strokeStyle = p[2] > 0.5 ? (tr.team === 'A' ? '#39d98a' : '#4aa8ff') : 'rgba(255,255,255,.35)';
        c.lineWidth = 2; c.stroke();
        c.fillStyle = '#fff'; c.font = '10px sans-serif'; c.textAlign = 'center';
        c.fillText(tr.label, img.x * sx, img.y * sy - 12);
      }
      if (best.ball) {
        const img = applyH(inv, { x: best.ball[0], y: best.ball[1] });
        if (img) { c.beginPath(); c.arc(img.x * sx, img.y * sy, 5, 0, Math.PI * 2); c.fillStyle = '#f0b429'; c.fill(); }
      }
    }

    // The same summary is shown when the run finishes and when the panel is
    // rebuilt from the saved track, so the analyst still sees it after a reload.
    function camSummaryHTML(cam) {
      if (!cam) return '';
      if (!cam.frames) return 'حركة الكاميرا: مش مقاسة (إطار واحد أو مفيش إطارات كفاية).';
      if (!cam.compensated) return `<span style="color:var(--amber,#e0a800)">حركة الكاميرا: المقارنة فشلت في كل ${cam.frames} إطار، فمفيش تعويض — المواضع خام.</span>`;
      return `حركة الكاميرا: اتعوّضت في <b>${cam.compensated}</b> من <b>${cam.frames}</b> إطار
               (متوسط ${fmt(cam.meanMag, 1)} بكسل/إطار، أقصى ${fmt(cam.maxMag, 1)}، إجمالي إزاحة ${fmt(Math.abs(cam.totalShift.x), 0)}×${fmt(Math.abs(cam.totalShift.y), 0)} بكسل).
               ${cam.compensated < cam.frames ? `${cam.frames - cam.compensated} إطار من غير تعويض.` : ''}
               التعويض إزاحة فقط، وبحد أقصى ٤٨ بكسل بين الإطارات — التكبير/التصغير والدوران مش متعوّضين.`;
    }

    async function runTracking({ fps, from, to, total, root }) {
      const H = state.calib.H;
      tracker = new Tracker({ dt: 1 / fps, patchSize: 26, searchRadius: 14, minScore: 0.5 });
      await seek(videoEl, from);
      ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
      const img0 = grabGray();
      for (const s of seeds) {
        const t = tracker.seed(img0, s.x, s.y, { kind: s.kind, label: s.label });
        t.team = s.team; t.playerId = s.playerId ?? null; t._seedId = s.id;
      }
      const frames = [];
      const dt = 1 / fps;
      // Camera motion: on handheld or panning footage every tracked pixel moves with the
      // camera, so the accumulated shift is taken out before a position becomes metres.
      // Frames whose estimate is not trustworthy keep their raw position and are counted.
      let prevRGBA = null, accX = 0, accY = 0, camOk = 0, camSum = 0, camMax = 0;
      const cam = { frames: 0, compensated: 0, meanMag: 0, maxMag: 0 };
      // #36: per-stage timing, measured on the device that runs it. "The page looks frozen"
      // becomes a number instead of an impression, and the number is saved with the track.
      const perf = { frames: 0, seek: 0, gray: 0, motion: 0, track: 0, frame: 0, maxFrame: 0 };
      for (let i = 0; i < total; i++) {
        if (cancelRun) break;
        const t = from + i * dt;
        if (t > to) break;
        const f0 = performance.now();
        if (i > 0) {
          await seek(videoEl, t);
          ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
        }
        const tSeek = performance.now();
        const img = grabGray();
        const tGray = performance.now();
        let mv = null;
        if (prevRGBA) {
          mv = estimateMotion(prevRGBA, img, { maxShift: 48 });
          cam.frames++;
          if (mv.ok) { accX += mv.dx; accY += mv.dy; camOk++; camSum += mv.magnitude; camMax = Math.max(camMax, mv.magnitude); }
        }
        prevRGBA = img;
        const tMotion = performance.now();
        const res = tracker.step(img, t, mv && mv.ok ? { offsetX: mv.dx, offsetY: mv.dy } : {});
        const pos = {};
        for (const r of res) {
          const tr = tracker.tracks.find(x => x.id === r.id);
          if (tr?.kind === 'ball') continue;
          const pitch = applyH(H, { x: r.x - accX, y: r.y - accY });
          if (!pitch) continue;
          pos[tr._seedId] = [Math.round(pitch.x * 100) / 100, Math.round(pitch.y * 100) / 100, Math.round(r.conf * 100) / 100];
        }
        const ballTr = res.find(r => tracker.tracks.find(x => x.id === r.id)?.kind === 'ball');
        let ball = null;
        if (ballTr) { const p = applyH(H, { x: ballTr.x - accX, y: ballTr.y - accY }); if (p) ball = [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100, Math.round(ballTr.conf * 100) / 100]; }
        frames.push({ t: Math.round(t * 100) / 100, pos, ball });
        // #36: hand the frame back to the browser after EVERY frame. Yielding every fifth
        // frame let up to five frames of work run without a break, and on a phone that is a
        // screen that does not answer until it is done.
        const f1 = performance.now();
        perf.frames++;
        perf.seek += tSeek - f0;
        perf.gray += tGray - tSeek;
        perf.motion += tMotion - tGray;
        perf.track += f1 - tMotion;
        perf.frame += f1 - f0;
        perf.maxFrame = Math.max(perf.maxFrame, f1 - f0);
        $('#prog', root).style.width = Math.round(((i + 1) / total) * 100) + '%';
        $('#progTxt', root).textContent = `${i + 1} / ${total} · ${Math.round(perf.frame / perf.frames)} مللي/إطار`;
        await new Promise(r => setTimeout(r, 0));
      }
      running = false;
      $('#runTrack', root).disabled = false;
      $('#stopTrack', root).style.display = 'none';
      $('#prog', root).style.width = '100%';
      const perFrame = perf.frames ? perf.frame / perf.frames : 0;
      $('#progTxt', root).textContent = `${frames.length} إطار · ${Math.round(perFrame)} مللي/إطار`;

      cam.compensated = camOk;
      cam.meanMag = camOk ? Math.round((camSum / camOk) * 10) / 10 : 0;
      cam.maxMag = Math.round(camMax * 10) / 10;
      cam.totalShift = { x: Math.round(accX * 10) / 10, y: Math.round(accY * 10) / 10 };
      const camEl = $('#camLine', root);
      if (camEl) camEl.innerHTML = camSummaryHTML(cam);
      const players = seeds.filter(s => s.kind !== 'ball').map(s => ({
        id: s.id, label: s.label, team: s.team, playerId: s.playerId ?? null,
      }));
      // replace previous track for this match
      for (const old of await db.byIndex('tracks', 'matchId', state.matchId)) await db.del('tracks', old.id);
      await db.put('tracks', {
        matchId: state.matchId, fps, players, frames,
        canvas: { w: canvasEl.width, h: canvasEl.height }, cam,
        perf: { frames: perf.frames, seek: Math.round(perf.seek), gray: Math.round(perf.gray), motion: Math.round(perf.motion), track: Math.round(perf.track), total: Math.round(perf.frame), maxFrame: Math.round(perf.maxFrame) },
        calibRms: state.calib.rms, createdAt: new Date().toISOString(),
      });
      // auto-link squad players that were assigned
      for (const s of seeds) {
        if (s.playerId) {
          const p = await db.get('players', s.playerId);
          if (p && p.trackId !== s.id) await db.put('players', { ...p, trackId: s.id });
        }
      }
      await db.audit('محلل', 'تتبع فيديو', `${frames.length} إطار`);
      await loadMatch();
      toast('تم حفظ التتبع وحساب المؤشرات', 'ok');
      location.reload();
    }
  },
  unmount() { cancelRun = true; },
};

// Maps a pointer position on a rendered canvas back to video pixel coordinates.
// Returns null when the canvas has no layout size yet (hidden panel, zero width).
export function canvasPoint(clientX, clientY, rect, w, h) {
  if (!rect || !rect.width || !rect.height) return null;
  const x = (clientX - rect.left) * (w / rect.width);
  const y = (clientY - rect.top) * (h / rect.height);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

// Some recorders (phone camera apps, MediaRecorder) write no duration metadata, so the
// element reports Infinity until it is seeked past the end once. Resolve it properly.
export async function videoDuration(v) {
  if (Number.isFinite(v.duration) && v.duration > 0) return v.duration;
  const changed = new Promise(r => v.addEventListener('durationchange', r, { once: true }));
  const prev = v.currentTime;
  try { v.currentTime = 1e101; } catch { /* ignore */ }
  await Promise.race([changed, new Promise(r => setTimeout(r, 1500))]);
  const d = Number.isFinite(v.duration) ? v.duration : 0;
  try { v.currentTime = prev || 0; } catch { /* ignore */ }
  return d;
}

function seek(v, t) {
  return new Promise(res => {
    const onSeek = () => { v.removeEventListener('seeked', onSeek); res(); };
    v.addEventListener('seeked', onSeek);
    try { v.currentTime = t; } catch { res(); }
    setTimeout(res, 1200);   // never hang on a stubborn decoder
  });
}

/* ---------------- EVENTS ---------------- */
export const events = {
  title: 'الأحداث',
  async render() {
    if (!state.match) return empty('اختر مباراة أولًا.');
    const evs = state.events;
    const confirmed = evs.filter(e => e.status === 'confirmed');
    // xG only from confirmed shots that carry a pitch position. Nothing else
    // is counted, and the card below says how many were left out and why.
    const shotsA = confirmed.filter(e => SHOT_TYPES.has(e.type) && e.team !== 'B');
    const shotsB = confirmed.filter(e => SHOT_TYPES.has(e.type) && e.team === 'B');
    const xgA = xgTotal(shotsA), xgB = xgTotal(shotsB);
    const xgLeftOut = (shotsA.length - xgA.shots) + (shotsB.length - xgB.shots);
    const xgCell = e => {
      if (!SHOT_TYPES.has(e.type) || e.status !== 'confirmed') return '—';
      const r = shotXg({ x: e.x, y: e.y });
      return r ? fmt(r.p, 2) : '—';
    };
    const cands = evs.filter(e => e.status === 'candidate');
    const groups = ['off', 'def', 'set', 'other'];
    return `
      <div class="between"><h2>تسجيل الأحداث</h2>
        <div class="row"><span class="badge ok">${confirmed.length} مؤكد</span><span class="badge warn">${cands.length} مرشح</span></div></div>

      ${state.video ? `<div class="video-wrap" style="margin-top:10px"><video id="vid2" controls playsinline preload="metadata"></video></div>
        <div class="row" style="margin-top:6px"><span class="badge mono" id="tNow2">00:00</span>
        <span class="muted small">اضغط على نوع الحدث في اللحظة نفسها.</span></div>
        <p class="muted small" id="evPosHint">اضغط على مكان الحدث في الفيديو عشان يتسجّل موقعه على الملعب من غير أي تتبع${state.calib ? '' : ' — محتاج معايرة الملعب الأول'}.</p>` :
        `<div class="warnbox" style="margin-top:10px">لا يوجد فيديو لهذه المباراة — يمكنك تسجيل الأحداث بالوقت يدويًا لكن بدون تثبيت على الفيديو.</div>`}

      <div class="card" style="margin-top:10px">
        <div class="row" style="margin-bottom:8px">
          <label class="field">اللاعب<select id="evPlayer"><option value="">— بدون —</option>
            ${state.players.map(p => `<option value="${p.id}">${p.name}</option>`).join('')}</select></label>
          <label class="field">الفريق<select id="evTeam"><option value="A">فريقنا</option><option value="B">الخصم</option></select></label>
          <label class="field">الوقت (ث)<input id="evTime" type="number" step="0.1" value="0"></label>
        </div>
        ${groups.map(g => `
          <h4 style="margin:10px 0 6px">${({ off: 'هجومي', def: 'دفاعي', set: 'كرات ثابتة', other: 'أخرى' })[g]}</h4>
          <div class="palette">
            ${Object.entries(EVENT_TYPES).filter(([, v]) => v.group === g).map(([k, v]) => `
              <button class="ev-btn ${g}" data-ev="${k}">${v.name}</button>`).join('')}
          </div>`).join('')}
        <div class="row" style="margin-top:10px">
          <button class="btn small ghost" id="derive">استخراج مرشحين من التتبع</button>
          <button class="btn small ghost" id="autoClips">مقاطع تلقائية من الأحداث</button>
          <button class="btn small ghost" id="analyticVideo">فيديو تحليلي بالتعليقات</button>
          <span class="muted small">المرشحون لا يُحتسبون في الأرقام قبل تأكيدك.</span>
        </div>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>الأهداف المتوقعة (xG)</h3>
        ${(shotsA.length + shotsB.length) === 0 ? `<p class="muted small">xG بيتحسب من التسديدات المؤكدة اللي ليها مكان على الملعب. لسه مفيش ولا تسديدة مؤكدة بموقع.</p>` : ''}
        <div class="row" style="gap:14px;flex-wrap:wrap">
          <span>فريقنا: <b class="mono">${fmt(xgA.total, 2)}</b> <span class="muted small">(${xgA.shots} تسديدة)</span></span>
          <span>الخصم: <b class="mono">${fmt(xgB.total, 2)}</b> <span class="muted small">(${xgB.shots} تسديدة)</span></span>
        </div>
        ${xgLeftOut ? `<p class="muted small" style="margin-top:6px">${xgLeftOut} تسديدة مش محسوبة في الـxG لأن مكانها على الملعب مش مسجّل — اضغط على مكانها في الفيديو وهي تتسجل.</p>` : ''}
        <p class="muted small" style="margin-top:6px">${xgNote()}</p>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>الأحداث (${evs.length})</h3>
        <div class="table-wrap">
          <table><thead><tr><th>الوقت</th><th>الحدث</th><th>اللاعب</th><th>الفريق</th><th>الموقع</th><th>xG</th><th>المصدر</th><th>الحالة</th><th></th></tr></thead>
          <tbody>${evs.length ? evs.map(e => `<tr>
            <td class="mono">${timeFmt(e.t)}</td><td>${EVENT_TYPES[e.type]?.name ?? e.type}</td>
            <td>${state.players.find(p => p.id === e.playerId)?.name ?? '—'}</td>
            <td>${e.team === 'B' ? 'الخصم' : 'فريقنا'}</td>
            <td class="muted">${e.x != null ? fmt(e.x, 0) + 'م' : '—'}</td>
            <td class="mono">${xgCell(e)}</td>
            <td>${e.source === 'derived' ? '<span class="badge">مستخرج</span>' : '<span class="badge blue">يدوي</span>'}</td>
            <td>${e.status === 'confirmed' ? '<span class="badge ok">مؤكد</span>' : e.status === 'rejected' ? '<span class="badge bad">مرفوض</span>' : '<span class="badge warn">مرشح</span>'}</td>
            <td class="row">
              ${e.status === 'candidate' ? `<button class="link" data-ok="${e.id}">تأكيد</button><button class="link" data-no="${e.id}" style="color:var(--red)">رفض</button>` : ''}
              ${state.video ? `<button class="link" data-seek="${e.t}">مشاهدة</button>` : ''}
              ${state.video ? `<button class="link" data-clip="${e.t}">كليب</button>` : ''}
              <button class="link" data-del="${e.id}" style="color:var(--red)">حذف</button>
            </td></tr>`).join('') : '<tr><td colspan="9" class="muted">لا توجد أحداث</td></tr>'}</tbody></table>
        </div>
      </div>`;
  },
  mount(root) {
    const v = $('#vid2', root);
    if (v && state.video) {
      v.src = URL.createObjectURL(state.video.blob);
      v.addEventListener('timeupdate', () => {
        $('#tNow2').textContent = timeFmt(v.currentTime);
        if (document.activeElement?.id !== 'evTime') $('#evTime').value = v.currentTime.toFixed(1);
      });
    }
    // Position from a tap on the frame: the calibration maps the click straight
    // into pitch metres, so a manual event lands on the maps with no tracking.
    let evPos = null, evPos2 = null;
    if (v && state.video) {
      const hint = $('#evPosHint', root);
      v.addEventListener('click', e => {
        if (!state.calib?.H) { if (hint) hint.textContent = 'المعايرة مطلوبة قبل ما تحدّد مكان الحدث على الملعب.'; return; }
        const r = v.getBoundingClientRect();
        const cw = state.calib.canvas?.w || v.videoWidth || r.width;
        const ch = state.calib.canvas?.h || v.videoHeight || r.height;
        const px = (e.clientX - r.left) * (cw / r.width);
        const py = (e.clientY - r.top) * (ch / r.height);
        const p = applyH(state.calib.H, { x: px, y: py });
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) { if (hint) hint.textContent = 'النقطة دي مش على الملعب — جرّب جوّه الخطوط.'; return; }
        const pt = { x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 };
        if (!evPos || evPos2) {
          // First tap (or a tap after a completed pair) starts a new event.
          evPos = pt; evPos2 = null;
          if (hint) hint.textContent = `مكان الحدث: ${pt.x.toFixed(1)} × ${pt.y.toFixed(1)} م — هيتسجّل مع الحدث الجاي. دوسة تانية تحدد وصول الكرة (اختياري، للتمريرات).`;
        } else {
          evPos2 = pt;
          if (hint) hint.textContent = `من ${evPos.x.toFixed(1)} × ${evPos.y.toFixed(1)} م إلى ${evPos2.x.toFixed(1)} × ${evPos2.y.toFixed(1)} م — الحدث هيتسجّل بالمسار ده.`;
        }
      });
    }
    const add = async (type) => {
      if (!(await allow('events.write', 'تسجيل الأحداث'))) return;
      const t = v ? v.currentTime : Number($('#evTime').value) || 0;
      const playerId = $('#evPlayer').value || null;
      const team = $('#evTeam').value;
      let x = null, y = null;
      if (playerId && state.track) {
        const pl = state.players.find(p => p.id === playerId);
        if (pl?.trackId) {
          let best = null, bd = Infinity;
          for (const f of state.track.frames) { const d = Math.abs(f.t - t); if (d < bd) { bd = d; best = f; } }
          const pos = best?.pos?.[pl.trackId];
          if (pos) { x = pos[0]; y = pos[1]; }
        }
      }
      if (x == null && evPos) { x = evPos.x; y = evPos.y; }
      const x2 = evPos2 ? evPos2.x : null, y2 = evPos2 ? evPos2.y : null;
      await db.put('events', {
        matchId: state.matchId, type, t: Math.round(t * 1000) / 1000, playerId, team,
        x, y, x2, y2, source: 'manual', status: 'confirmed',
        posSource: x == null ? null : (playerId && state.track ? 'track' : 'tap'),
        createdAt: new Date().toISOString(),
      });
      evPos = null; evPos2 = null;
      const hintAfter = $('#evPosHint', root);
      if (hintAfter) hintAfter.textContent = 'اضغط على مكان الحدث في الفيديو عشان يتسجّل موقعه على الملعب من غير أي تتبع.';
      toast(`${EVENT_TYPES[type].name} عند ${timeFmt(t)}`, 'ok', 1500);
      await reload();
    };
    $$('[data-ev]', root).forEach(b => b.addEventListener('click', () => add(b.dataset.ev)));
    $('#derive', root)?.addEventListener('click', async () => {
      if (!state.track) { toast('لا يوجد تتبع لاستخراج أحداث منه', 'warn'); return; }
      const cands = deriveEvents(state.track, state.match.pitch ?? { length: 105, width: 68 });
      if (!cands.length) { toast('لم أستخرج مرشحين — التتبع أو الكرة غير كافيين', 'warn'); return; }
      let n = 0;
      for (const c of cands) {
        const pl = state.players.find(p => p.trackId === c.playerId);
        await db.put('events', {
          matchId: state.matchId, type: c.type, t: Math.round(c.t * 10) / 10,
          playerId: pl?.id ?? null, team: c.team, x: c.x, y: c.y,
          source: 'derived', status: 'candidate', conf: c.conf, evidence: c.evidence,
          createdAt: new Date().toISOString(),
        });
        n++;
      }
      toast(`أُضيف ${n} مرشحًا — راجعها وأكّد أو ارفض`, 'ok', 4000);
      await reload();
    });
    $$('[data-ok]', root).forEach(b => b.addEventListener('click', async () => {
      const e = await db.get('events', b.dataset.ok); await db.put('events', { ...e, status: 'confirmed' }); await reload();
    }));
    $$('[data-no]', root).forEach(b => b.addEventListener('click', async () => {
      const e = await db.get('events', b.dataset.no); await db.put('events', { ...e, status: 'rejected' }); await reload();
    }));
    $$('[data-del]', root).forEach(b => b.addEventListener('click', async () => {
      if (!(await allow('events.delete', 'حذف الأحداث'))) return;
      await db.del('events', b.dataset.del); await reload();
    }));
    $$('[data-seek]', root).forEach(b => b.addEventListener('click', () => { if (v) { v.currentTime = Number(b.dataset.seek); v.play(); } }));

    $('#analyticVideo', root)?.addEventListener('click', async () => {
      const dur = Number.isFinite(v?.duration) ? v.duration : 0;
      if (!(dur > 0)) { toast('مدة الفيديو مش معروفة — لازم الفيديو محمّل.', 'warn', 6000); return; }
      if (!clipSupported()) { toast('المتصفح ده مش بيدعم تسجيل الفيديو', 'err', 6000); return; }
      const evs = state.events.filter(e => e.status !== 'rejected' && Number.isFinite(e.t));
      const head = headerLines([matchTitle(state.match), `${evs.length} حدث · ${timeFmt(dur)} فيديو`]);
      const caps = evs.map(e => ({
        t0: Math.max(0, e.t - 1.5), t1: Math.min(dur, e.t + 3),
        text: `${EVENT_TYPES[e.type]?.name ?? e.type} · ${timeFmt(e.t)}${e.team === 'B' ? ' · الخصم' : ''}`,
      }));
      // #38: a publish-ready clip, not a raw export — title card, the key
      // numbers on a lower third, and an end card with the measured figures.
      const titleCard = {
        title: matchTitle(state.match),
        subtitle: `مقطع تحليلي · ${timeFmt(0)} — ${timeFmt(dur)}`,
        footer: 'محلل الأداء · FIS',
      };
      const stats = [];
      if (state.shape) {
        stats.push({ label: 'عرض الفريق', value: `${fmt(state.shape.width)} م` });
        stats.push({ label: 'عمق الفريق', value: `${fmt(state.shape.depth)} م` });
      }
      if (state.shape?.line?.ok) stats.push({ label: 'خط الدفاع', value: `${fmt(state.shape.line.depth)} م` });
      if (state.formation?.ok) stats.push({ label: 'التشكيل التقديري', value: state.formation.shape });
      // #37: the same measured figures as bars that grow through the outro.
      const barSource = [];
      if (state.shape) {
        barSource.push({ label: 'عرض الفريق', value: state.shape.width, unit: 'م' });
        barSource.push({ label: 'عمق الفريق', value: state.shape.depth, unit: 'م' });
      }
      if (state.shape?.line?.ok) barSource.push({ label: 'خط الدفاع', value: state.shape.line.depth, unit: 'م' });
      const bars = chartRows(barSource, { max: 4 });
      // A card that promises numbers and has none is worse than no card: it is
      // only built when at least one measured figure exists.
      const endCard = stats.length ? { title: 'الأرقام من التتبع', stats, bars } : null;
      const lowerThirdFor = (t) => {
        const near = evs
          .map(e => ({ e, d: Math.abs(e.t - t) }))
          .filter(x => x.d <= 1.5)
          .sort((a, b) => a.d - b.d)[0];
        return {
          label: near ? (EVENT_TYPES[near.e.type]?.name ?? near.e.type) : 'اللحظة الحالية',
          value: timeFmt(t),
        };
      };
      const m = modal({
        title: 'فيديو تحليلي جاهز للنشر',
        body: `<p class="small">الفيديو بيطلع مركّب: كارت عنوان في الأول (${titleCard.title})، شريط عنوان فوق، شريط سفلي باسم اللحظة (اسم الحدث + الوقت)، تعليق عند كل حدث (${caps.length} تعليق)، ${endCard ? `وكارت أرقام في الآخر فيه ${stats.length} رقم مقاس${bars.length ? ` و${bars.length} عمود بيطولوا مع كارت الأرقام` : ''}` : 'ومن غير كارت أرقام، لأن مفيش أرقام مقاسة في الماتش ده'}. كل بلوك نص على بلاطة غامقة جوه هامش آمن ٥٪.</p>
          <label class="field">من (ث)<input id="avFrom" type="number" min="0" step="1" value="0"></label>
          <label class="field">إلى (ث)<input id="avTo" type="number" min="1" step="1" value="${Math.round(Math.min(dur, 90))}"></label>
          <p class="muted small" style="margin-top:8px">التسجيل بياخد وقت المقطع نفسه تقريبًا، وفيديو فقط من غير صوت.</p>
          <p class="small" id="avState">جاهز.</p>`,
        actions: [{
          label: 'ابدأ التسجيل', kind: '',
          onClick: async () => {
            if (!(await allow('reports.export', 'تصدير فيديو تحليلي'))) return false;
            const from = Math.max(0, Number($('#avFrom', m.box).value) || 0);
            const to = Math.min(dur, Number($('#avTo', m.box).value) || Math.min(dur, 90));
            if (!(to > from)) { toast('النطاق مش صحيح', 'err'); return false; }
            const st = $('#avState', m.box);
            st.textContent = 'جارٍ التسجيل…';
            try {
              const r = await exportClip({
                video: v, from, to, header: head, captions: caps,
                titleCard, endCard, lowerThird: lowerThirdFor,
                onProgress: p => { st.textContent = `جارٍ التسجيل… ${timeFmt(p.t)} / ${timeFmt(p.total)}`; },
              });
              download(`fis-analytic-${timeFmt(from).replace(':', 'm')}-${timeFmt(to).replace(':', 'm')}.webm`, r.blob, r.mime);
              await db.audit('محلل', 'فيديو تحليلي', `${from}→${to} ث · ${r.captions} تعليق`);
              toast(`اتصدّر الفيديو التحليلي المركّب (${r.seconds} ث · ${r.captions} تعليق · كارت بداية ونهاية)`, 'ok', 5000);
              return true;
            } catch (err) {
              st.textContent = 'فشل: ' + err.message;
              toast(err.message, 'err', 7000);
              return false;
            }
          },
        }],
      });
    });

    $('#autoClips', root)?.addEventListener('click', async () => {
      const dur = Number.isFinite(v?.duration) ? v.duration : 0;
      const res = clipWindows(state.events, { duration: dur, before: 5, after: 5 });
      if (!res.ok) { toast(res.reason, 'warn', 6000); return; }
      if (!clipSupported()) { toast('المتصفح ده مش بيدعم تسجيل الكليب', 'err', 6000); return; }
      if (!(await allow('reports.export', 'تصدير المقاطع'))) return;
      const m = modal({
        title: `مقاطع تلقائية: ${res.count} مقطع`,
        body: `<p class="small">اتحسبت من ${state.events.filter(e => e.status !== 'rejected').length} حدث عندك،
            إجمالي ${res.totalSeconds} ثانية. كل مقطع ٥ ثواني قبل الحدث و٥ بعده${res.merged ? `، و${res.merged} حدث متقارب اتدمجوا مع اللي قبلهم` : ''}.</p>
          <ul class="small" style="line-height:1.9">${res.windows.map((w, i) =>
            `<li>${i + 1}. ${timeFmt(w.start)} → ${timeFmt(w.end)} · ${EVENT_TYPES[w.type]?.name ?? w.type}</li>`).join('')}</ul>
          <p class="small" id="acState">جاهز — التسجيل بياخد وقت المقاطع نفسها، سيب الشاشة مفتوحة.</p>`,
        actions: [{
          label: 'صدّر كل المقاطع', kind: '',
          onClick: async () => {
            const st = $('#acState', m.box);
            let done = 0;
            for (const w of res.windows) {
              st.textContent = `جارٍ تسجيل المقطع ${done + 1} من ${res.windows.length}…`;
              try {
                const r = await exportClip({
                  video: v, from: w.start, to: w.end,
                  onProgress: p => { st.textContent = `المقطع ${done + 1}/${res.windows.length} · ${timeFmt(p.t)} / ${timeFmt(p.total)}`; },
                });
                download(`fis-highlight-${String(done + 1).padStart(2, '0')}-${timeFmt(w.start).replace(':', 'm')}.webm`, r.blob, r.mime);
                done++;
              } catch (err) {
                st.textContent = `فشل المقطع ${done + 1}: ${err.message}`;
                toast(err.message, 'err', 7000);
                return false;
              }
            }
            await db.audit('محلل', 'مقاطع تلقائية', `${done} مقطع من ${res.windows.length}`);
            toast(`اتصدّر ${done} مقطع تلقائي`, 'ok', 5000);
            return true;
          },
        }],
      });
    });

    $$('[data-clip]', root).forEach(b => b.addEventListener('click', () => {
      const t = Number(b.dataset.clip) || 0;
      const dur = Number.isFinite(v?.duration) ? v.duration : t + 12;
      const det = null;
      const m = modal({
        title: `تصدير كليب عند ${timeFmt(t)}`,
        body: `<div class="row">
            <label class="field">قبل الحدث (ث)<input id="cbBefore" type="number" min="0" step="1" value="5"></label>
            <label class="field">بعد الحدث (ث)<input id="cbAfter" type="number" min="0" step="1" value="5"></label>
          </div>
          <label class="row small" style="gap:6px;align-items:center;margin-top:8px">
            <input type="checkbox" id="cbBurn" checked> حرق مربعات الكشف على الكليب (لو فيه كشف محفوظ)</label>
          <p class="muted small" style="margin-top:8px">الكليب بيتسجل من الفيديو الموجود على الجهاز، بصيغة WebM وفيديو فقط (من غير صوت).
          التسجيل بياخد وقت المقطع نفسه تقريبًا، فسيب الشاشة مفتوحة.</p>
          <p class="small" id="cbState"></p>`,
        actions: [{
          label: 'تصدير الكليب', kind: '',
          onClick: async () => {
            if (!(await allow('reports.export', 'تصدير الكليب'))) return false;
            if (!clipSupported()) { toast('المتصفح ده مش بيدعم تسجيل الكليب', 'err', 6000); return false; }
            const before = Number($('#cbBefore', m.box).value) || 0;
            const after = Number($('#cbAfter', m.box).value) || 0;
            const from = Math.max(0, t - before);
            const to = Math.min(dur, t + after);
            const burn = $('#cbBurn', m.box).checked;
            const dets = burn ? ((await db.byIndex('detections', 'matchId', state.matchId)).sort((a, b2) => (b2.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0] ?? null) : null;
            const st = $('#cbState', m.box);
            st.textContent = 'جارٍ التسجيل…';
            try {
              const r = await exportClip({
                video: v, from, to, detections: dets, burnBoxes: !!dets,
                onProgress: p => { st.textContent = `جارٍ التسجيل… ${timeFmt(p.t)} / ${timeFmt(p.total)}`; },
              });
              const name = `fis-clip-${timeFmt(t).replace(':', 'm')}s-${r.seconds}s.webm`;
              download(name, r.blob, r.mime);
              await db.audit('محلل', 'تصدير كليب', `${name} · ${r.frames} إطار · ${r.width}x${r.height}`);
              toast(`تم تصدير الكليب (${r.seconds} ث · ${r.width}×${r.height})`, 'ok', 5000);
              return true;
            } catch (err) {
              st.textContent = 'فشل: ' + err.message;
              toast(err.message, 'err', 7000);
              return false;
            }
          },
        }],
      });
    }));

    async function reload() {
      const { reloadEvents } = await import('./state.js');
      await reloadEvents();
      const r = await events.render();
      $('#view').innerHTML = r;
      events.mount($('#view'));
    }
  },
};
