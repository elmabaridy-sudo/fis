// One-call analysis pipeline: detection -> seeds -> tracking -> candidate events.
//
// This is the same maths the video workspace runs by hand, put behind a single
// call so an uploaded clip can be analysed without extra taps. Nothing here is
// invented: the track comes from the tracker, the events come from deriveEvents,
// and every step is skipped with a stated reason when its input is missing
// (no calibration means no pitch coordinates, so no track and no events).
import * as db from './db.js';
import { Tracker, toGray } from './tracker.js';
import { applyH } from './core/math.js';
import { deriveEvents } from './events.js';
import { estimateMotion } from './core/cammotion.js';
import { seekExact } from './detect.js';

// Turn the person boxes of one detection frame into tracker seeds in canvas space.
export function seedsFromDetection(det, t, canvasW, { minBoxHeight = 18, maxSeeds = 22 } = {}) {
  if (!det?.frames?.length) return { seeds: [], frame: null };
  let best = null, bd = Infinity;
  for (const f of det.frames) { const d = Math.abs(f.t - t); if (d < bd) { bd = d; best = f; } }
  if (!best) return { seeds: [], frame: null };
  const srcW = det.video?.w || canvasW;
  const k = canvasW / srcW;
  // A referee is a person the model found and the kit classifier read as neither
  // team's colour. Tracking him as a player would put a non-player in every
  // team average, so his box is dropped here and the caller is told how many.
  let pi = -1, droppedRefs = 0;
  const persons = [];
  for (const b of best.boxes) {
    if (b.c !== 0) continue;
    pi++;
    if (best.roles?.[pi] === 'referee') { droppedRefs++; continue; }
    persons.push(b);
  }
  const seeds = persons
    .filter(b => b.h * k >= minBoxHeight)
    .sort((a, b) => b.w * b.h - a.w * a.h)
    .slice(0, maxSeeds)
    .map((b, i) => ({
      id: 'tr' + Math.random().toString(36).slice(2, 8),
      label: '#' + (i + 1), team: 'A', playerId: null,
      x: Math.round((b.x + b.w / 2) * k), y: Math.round((b.y + b.h / 2) * k),
      kind: 'player', conf: b.s,
    }));
  return { seeds, frame: best, droppedRefs };
}

// Run the tracker over [from, to] starting from the given seeds, in canvas space.
export async function runAutoTrack({ video, calib, seeds, from = 0, to, fps = 2, canvasW = 960, onProgress, shouldStop }) {
  if (!calib?.H) throw new Error('التتبع يحتاج معايرة الملعب أولًا');
  if (!seeds?.length) throw new Error('مفيش هويات لاعبين للبدء منها');
  const H = calib.H;
  const dur = Number.isFinite(video.duration) ? video.duration : 0;
  const end = Math.min(to ?? dur, dur);
  const step = 1 / fps;
  const total = Math.max(1, Math.floor((end - from) / step) + 1);
  if (total > 3000) throw new Error('المقطع طويل جدًا على هذه المعالجة');

  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = Math.round(canvasW * (video.videoHeight || 9) / (video.videoWidth || 16));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const grab = () => toGray(ctx.getImageData(0, 0, canvas.width, canvas.height));

  await seekExact(video, from);
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const tracker = new Tracker({ dt: step, patchSize: 26, searchRadius: 14, minScore: 0.5 });
  const img0 = grab();
  for (const s of seeds) {
    const t = tracker.seed(img0, s.x, s.y, { kind: s.kind, label: s.label });
    t.team = s.team; t.playerId = s.playerId ?? null; t._seedId = s.id;
  }

  const frames = [];
  // Camera motion: every tracked pixel moves with the camera, so the accumulated
  // motion is taken back out before a position is turned into metres. Frames where
  // the estimate is not trustworthy keep their raw position and are counted.
  let lastMv = null, prevFrame = null, prevPrevFrame = null, accX = 0, accY = 0, camOk = 0, camSum = 0, camMax = 0, camRejects = 0;
  const cam = { frames: 0, compensated: 0, meanMag: 0, maxMag: 0, rejected: 0 };
  for (let i = 0; i < total; i++) {
    if (shouldStop?.()) break;
    const t = Math.min(end, from + i * step);
    if (i > 0) { await seekExact(video, t); ctx.drawImage(video, 0, 0, canvas.width, canvas.height); }
    const img = grab();
    const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height);
    if (prevFrame) {
      const mv = estimateMotion(prevFrame, rgba, { maxShift: 48 });
      lastMv = mv;
      cam.frames++;
      // Consistency guard: over two steps the camera must have moved about twice as far as
      // over one. A repeating texture (mowing stripes, crowd rows) makes every single step
      // snap to the same wrong offset, so the two-step estimate exposes it.
      let consistent = true;
      if (mv.ok && prevPrevFrame) {
        const two = estimateMotion(prevPrevFrame, rgba, { maxShift: 48 });
        if (two.ok) {
          const err = Math.hypot(two.dx - 2 * mv.dx, two.dy - 2 * mv.dy);
          if (err > 3) { consistent = false; camRejects++; }
        }
      }
      if (mv.ok && consistent) {
        accX += mv.dx; accY += mv.dy; camOk++;
        camSum += mv.magnitude; camMax = Math.max(camMax, mv.magnitude);
      }
    }
    prevPrevFrame = prevFrame;
    prevFrame = rgba;
    const res = tracker.step(img, t, lastMv && lastMv.ok ? { offsetX: lastMv.dx, offsetY: lastMv.dy } : {});
    const pos = {};
    for (const r of res) {
      const tr = tracker.tracks.find(x => x.id === r.id);
      if (!tr || tr.kind === 'ball') continue;
      const pitch = applyH(H, { x: r.x - accX, y: r.y - accY });
      if (!pitch) continue;
      pos[tr._seedId] = [Math.round(pitch.x * 100) / 100, Math.round(pitch.y * 100) / 100, Math.round(r.conf * 100) / 100];
    }
    frames.push({ t: Math.round(t * 100) / 100, pos, ball: null });
    if (i % 5 === 0) { onProgress?.({ done: i + 1, total }); await new Promise(r => setTimeout(r, 0)); }
  }

  const players = seeds.map(s => ({ id: s.id, label: s.label, team: s.team, playerId: s.playerId ?? null }));
  cam.compensated = camOk;
  cam.rejected = camRejects;
  cam.meanMag = camOk ? Math.round((camSum / camOk) * 10) / 10 : 0;
  cam.maxMag = Math.round(camMax * 10) / 10;
  cam.totalShift = { x: Math.round(accX * 10) / 10, y: Math.round(accY * 10) / 10 };
  return { frames, players, fps, canvas: { w: canvas.width, h: canvas.height }, cam };
}

// Save the track, then turn it into candidate events the analyst confirms.
export async function saveTrack({ matchId, track, calibRms }) {
  for (const old of await db.byIndex('tracks', 'matchId', matchId)) await db.del('tracks', old.id);
  return db.put('tracks', {
    matchId, fps: track.fps, players: track.players, frames: track.frames,
    canvas: track.canvas, calibRms: calibRms ?? null, cam: track.cam ?? null, createdAt: new Date().toISOString(),
    source: 'auto',
  });
}

export async function deriveAndSaveEvents({ matchId, track, dims, players }) {
  const cands = deriveEvents(track, dims);
  let n = 0;
  for (const c of cands) {
    const pl = players.find(p => p.trackId === c.playerId || p.id === c.playerId);
    await db.put('events', {
      matchId, type: c.type, t: Math.round(c.t * 10) / 10,
      playerId: pl?.playerId ?? null, team: c.team, x: c.x, y: c.y,
      source: 'derived', status: 'candidate', conf: c.conf, evidence: c.evidence,
      createdAt: new Date().toISOString(),
    });
    n++;
  }
  return n;
}
