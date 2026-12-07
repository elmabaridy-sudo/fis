// Detection runner: samples frames out of the match video, runs the YOLOv8n
// detector on each one, and returns per-frame boxes plus the measured speed.
//
// Everything here is measured on the device that runs it. The speed numbers are
// this phone's numbers, not an estimate from a datasheet.

import { Detector, COCO } from './core/yolo.js';
import { BallTracker } from './core/balltrack.js';

export const MAX_CLIP_SECONDS = 60;
export const MAX_FRAMES = 320;

// Seek and wait until the decoder has actually presented the new frame.
// Without the second wait, drawImage can hand back the previous frame.
export async function seekExact(v, t) {
  await new Promise(res => {
    let done = false;
    const finish = () => { if (!done) { done = true; v.removeEventListener('seeked', finish); res(); } };
    v.addEventListener('seeked', finish);
    try { v.currentTime = t; } catch { finish(); }
    setTimeout(finish, 1500);
  });
  if (v.requestVideoFrameCallback) {
    await new Promise(res => {
      let done = false;
      const finish = () => { if (!done) { done = true; res(); } };
      try { v.requestVideoFrameCallback(finish); } catch { finish(); }
      setTimeout(finish, 500);
    });
  } else {
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
  }
}

export function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

// opts: {video, from, to, fps, size, onProgress, shouldStop, onFrame, detector}
export async function runDetection(opts) {
  const { video, from = 0, to, fps = 2, size = 320, onProgress, shouldStop, onFrame } = opts;

  let dur = Number.isFinite(video.duration) ? video.duration : 0;
  if (!dur) throw new Error('لم يتمكن المتصفح من قراءة مدة الفيديو — جرّب ملف MP4 (H.264) أو WebM.');

  const start = Math.max(0, Math.min(from, dur - 0.1));
  let end = Math.min(to ?? dur, dur);
  const clipLimited = end - start > MAX_CLIP_SECONDS;
  if (clipLimited) end = start + MAX_CLIP_SECONDS;

  const step = 1 / fps;
  const total = Math.max(1, Math.floor((end - start) / step) + 1);
  if (total > MAX_FRAMES) throw new Error(`عدد الإطارات ${total} أكبر من الحد ${MAX_FRAMES} — قلّل المدة أو معدل الإطارات.`);

  const detector = opts.detector ?? new Detector({ size });
  if (!detector.ready) {
    await detector.load(p => onProgress?.({ phase: 'model', pct: p.pct, got: p.got, total: p.total }));
  }

  // Ball: at 320px the ball is a handful of pixels and the measured hit rate is
  // 0 of 12 frames; a 640 pass sees it but costs 440 ms. So the ball comes from
  // a BallTracker instead: a small crop around where the ball should be, blown
  // up to 320, and a whole-frame search that widens by itself when the ball
  // leaves the crop. Its cost is added to each frame's ms, so the speed number
  // stays the real number.
  const ballTrack = opts.ballTrack !== false;
  const tracker = ballTrack ? (opts.ballTracker ?? new BallTracker({ crop: opts.ballCrop ?? 128 })) : null;
  let trackMs = 0, trackHits = 0, trackSteps = 0;

  // A player does not move far between two frames, and the tracker carries each
  // player forward from its own patch, so the person detection runs every Nth
  // frame and the tracker fills the frames in between. Skipped frames are
  // marked, and the person averages are taken over detection frames only.
  const personEvery = Math.max(1, opts.personEvery ?? 2);

  const frames = [];
  const times = [];
  const t0 = performance.now();
  let personsTotal = 0, maxPersons = 0, ballFrames = 0, zeroFrames = 0, detFrames = 0;

  for (let i = 0; i < total; i++) {
    if (shouldStop?.()) break;
    const t = Math.min(end, start + i * step);
    await seekExact(video, t);
    const doPersons = i % personEvery === 0 || !detFrames;
    const r = doPersons ? await detector.detect(video) : { boxes: [], ms: 0 };
    let tracked = null;
    let ballMs = 0;
    if (tracker) {
      if (!tracker.ready) await tracker.load();
      const st = await tracker.step(video, t);
      tracked = st.ball;
      ballMs = st.ms;
      trackMs += st.ms; trackSteps++;
      if (tracked) trackHits++;
    }
    times.push(r.ms + ballMs);

    const boxes = r.boxes.map(b => ({
      c: b.cls === COCO.BALL ? 1 : 0,
      s: Math.round(b.score * 100) / 100,
      x: Math.round(b.x), y: Math.round(b.y),
      w: Math.round(b.w), h: Math.round(b.h),
    }));
    // The tracker only supplies the ball, and only when the person pass missed
    // it, so its boxes can never become phantom players.
    if (!boxes.some(b => b.c === 1) && tracked) {
      boxes.push({
        c: 1, s: Math.round(tracked.score * 100) / 100,
        x: Math.round(tracked.x), y: Math.round(tracked.y), w: Math.round(tracked.w), h: Math.round(tracked.h),
        tracked: 1,
      });
    }
    const persons = boxes.filter(b => b.c === 0).length;
    const balls = boxes.filter(b => b.c === 1).length;
    if (doPersons) {
      detFrames++;
      personsTotal += persons;
      maxPersons = Math.max(maxPersons, persons);
      if (!persons) zeroFrames++;
    }
    if (balls) ballFrames++;
    frames.push({ t: Math.round(t * 100) / 100, ms: Math.round(r.ms + ballMs), boxes, det: doPersons ? 1 : 0 });
    onFrame?.({ frame: frames.at(-1), index: i, total });
    onProgress?.({ phase: 'frames', done: i + 1, total, pct: (i + 1) / total, ms: r.ms });
    if (i % 2 === 0) await new Promise(r => setTimeout(r, 0));
  }

  const elapsedMs = performance.now() - t0;
  const avgMs = times.length ? times.reduce((a, b) => a + b, 0) / times.length : 0;
  return {
    params: { from: start, to: end, fps, size, clipLimited, ballTrack, ballCrop: opts.ballCrop ?? 128 },
    video: { w: video.videoWidth, h: video.videoHeight },
    frames,
    stats: {
      frames: frames.length,
      personsTotal,
      avgPersons: detFrames ? Math.round((personsTotal / detFrames) * 10) / 10 : 0,
      detFrames,
      personEvery,
      maxPersons,
      ballFrames,
      zeroFrames,
      avgMs: Math.round(avgMs * 10) / 10,
      medianMs: Math.round(median(times) * 10) / 10,
      p95Ms: Math.round(percentile(times, 95) * 10) / 10,
      inferFps: avgMs ? Math.round((1000 / avgMs) * 10) / 10 : 0,
      elapsedMs: Math.round(elapsedMs),
      loadMs: Math.round(detector.loadMs),
      backend: 'wasm (onnxruntime-web)',
      modelSource: detector.source ?? 'unknown',
      threads: 1,
      size,
      ballTrack: { on: ballTrack, crop: opts.ballCrop ?? 128, steps: trackSteps, hits: trackHits, avgMs: trackSteps ? Math.round(trackMs / trackSteps) : 0, stats: tracker ? tracker.stats : null },
      realtime: avgMs ? 1000 / avgMs >= fps : false,
    },
  };
}
