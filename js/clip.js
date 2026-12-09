// Clip export: cut a short clip out of the match video, in the browser.
//
// Chrome has no "trim this file" API, so the clip is re-recorded: the segment is
// played back into a canvas and captured with MediaRecorder. That means the
// output is WebM (VP9/VP8), video only — the audio track is not carried over,
// because the recorder path for audio adds a second failure mode for no gain in
// a coaching clip. Detection boxes can be burned into the picture.

import { COCO } from './core/yolo.js';
import {
  captionAt, drawHeader, drawCaption,
  drawTitleCard, drawEndCard, drawLowerThird, drawTracks,
} from './core/composite.js';

function pickMime() {
  const candidates = [
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  for (const c of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(c)) return c;
  }
  return '';
}

export function clipSupported() {
  return !!(window.MediaRecorder && HTMLCanvasElement.prototype.captureStream);
}

// Nearest tracked-players frame to a timestamp, or null when nothing is close
// enough (a stale set of dots on the wrong moment is worse than none).
export function nearestTrack(list, t, tol = 0.4) {
  if (!list?.length) return null;
  let best = null, bd = Infinity;
  for (const f of list) {
    const d = Math.abs(f.t - t);
    if (d < bd) { bd = d; best = f; }
  }
  return bd <= tol ? best : null;
}

// Nearest detection frame to a timestamp, or null when nothing is close enough.
export function nearestFrame(detections, t, tol = 0.6) {
  if (!detections?.frames?.length) return null;
  let best = null, bd = Infinity;
  for (const f of detections.frames) {
    const d = Math.abs(f.t - t);
    if (d < bd) { bd = d; best = f; }
  }
  return bd <= tol ? best : null;
}

function seek(v, t) {
  return new Promise(res => {
    let done = false;
    const fin = () => { if (!done) { done = true; v.removeEventListener('seeked', fin); res(); } };
    v.addEventListener('seeked', fin);
    try { v.currentTime = t; } catch { fin(); }
    setTimeout(fin, 1500);
  });
}

// opts: {video, from, to, detections, burnBoxes, maxWidth, onProgress, shouldStop,
//        header, captions}  — header lines and event captions are burned in when given.
// Resolves to {blob, mime, seconds, frames, fps, width, height}
export async function exportClip(opts) {
  const { video, from, to, detections = null, burnBoxes = false, maxWidth = 960, onProgress, shouldStop,
    header = null, captions = null, titleCard = null, endCard = null, lowerThird = null,
    tracks = null, intro = 1.6, outro = 2.2 } = opts;
  if (!clipSupported()) throw new Error('المتصفح ده مش بيدعم تسجيل الكليب (MediaRecorder غير متاح)');

  const start = Math.max(0, from);
  const end = Math.min(to, Number.isFinite(video.duration) ? video.duration : to);
  if (!(end > start)) throw new Error('نطاق الكليب غير صحيح');

  const vw = video.videoWidth || 640, vh = video.videoHeight || 360;
  const scale = Math.min(1, maxWidth / vw);
  const w = Math.max(2, Math.round(vw * scale / 2) * 2);
  const h = Math.max(2, Math.round(vh * scale / 2) * 2);

  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d', { alpha: false });

  const fps = 25;
  const stream = canvas.captureStream(fps);
  const mime = pickMime();
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 2_500_000 } : undefined);
  const chunks = [];
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  const stopped = new Promise(res => { rec.onstop = res; });

  await seek(video, start);
  ctx.drawImage(video, 0, 0, w, h);

  let raf = 0, drawn = 0;
  const paint = () => {
    if (!video.isConnected) return;
    ctx.drawImage(video, 0, 0, w, h);
    if (burnBoxes && detections) {
      const f = nearestFrame(detections, video.currentTime);
      if (f) {
        ctx.lineWidth = 2;
        for (const b of f.boxes) {
          ctx.strokeStyle = b.c === 1 ? '#ffd166' : '#3ddc97';
          ctx.strokeRect(b.x * scale, b.y * scale, b.w * scale, b.h * scale);
        }
      }
    }
    // A publish-ready clip opens on a title card and closes on the numbers; the
    // analysis overlays only run on the action in between.
    const elapsed = video.currentTime - start;
    const total = Math.max(0.1, end - start);
    const inIntro = titleCard && intro > 0 && elapsed < intro;
    const inOutro = endCard && outro > 0 && elapsed > total - outro;
    if (inIntro) {
      drawTitleCard(ctx, w, h, titleCard);
    } else if (inOutro) {
      // #37: the outro's chart grows with the outro itself, so the numbers move
      // instead of appearing as a still picture.
      const p = outro > 0 ? Math.min(1, Math.max(0, (elapsed - (total - outro)) / outro)) : 1;
      drawEndCard(ctx, w, h, { ...endCard, progress: p });
    } else {
      if (header?.length) drawHeader(ctx, w, header);
      if (tracks?.length) {
        const tf = nearestTrack(tracks, video.currentTime);
        if (tf) {
          drawTracks(ctx, w, h, {
            points: (tf.points ?? []).map(p => ({ x: p.x * scale, y: p.y * scale, label: p.label, color: p.color })),
            trail: (tf.trail ?? []).map(p => ({ x: p.x * scale, y: p.y * scale })),
          });
        }
      }
      if (lowerThird) drawLowerThird(ctx, w, h, typeof lowerThird === 'function' ? lowerThird(video.currentTime) : lowerThird);
      if (captions?.length) {
        const cap = captionAt(captions, video.currentTime);
        if (cap) drawCaption(ctx, w, h, cap.text);
      }
    }
    drawn++;
    onProgress?.({ t: video.currentTime - start, total: end - start });
    if (video.currentTime >= end - 0.02 || video.ended || shouldStop?.()) {
      try { video.pause(); } catch { }
      cancelAnimationFrame(raf);
      return;
    }
    raf = requestAnimationFrame(paint);
  };

  rec.start(120);
  try { video.muted = true; await video.play(); } catch { /* autoplay block: paint still runs */ }
  raf = requestAnimationFrame(paint);

  const guard = setTimeout(() => { try { video.pause(); } catch { } }, (end - start) * 1000 + 8000);
  await new Promise(res => {
    const check = setInterval(() => {
      if (video.currentTime >= end - 0.02 || video.ended || shouldStop?.()) { clearInterval(check); res(); }
    }, 60);
  });
  clearTimeout(guard);
  cancelAnimationFrame(raf);
  try { video.pause(); } catch { }
  rec.stop();
  await stopped;
  for (const t of stream.getTracks()) t.stop();

  const blob = new Blob(chunks, { type: mime || 'video/webm' });
  if (!blob.size) throw new Error('التسجيل خرج فاضي — جرّب مقطع أطول أو متصفح مختلف');
  return {
    blob, mime: mime || 'video/webm',
    seconds: Math.round((end - start) * 10) / 10,
    frames: drawn, fps: Math.round((drawn / Math.max(0.1, end - start)) * 10) / 10,
    width: w, height: h,
    from: start, to: end,
    captions: captions?.length ? captions.length : 0,
    titleCard: !!titleCard, endCard: !!endCard, lowerThird: !!lowerThird,
    intro, outro,
  };
}
