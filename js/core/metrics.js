// Physical performance engine. Everything here is computed from tracked pitch
// coordinates: no synthetic values, and every metric carries a confidence
// estimate derived from calibration error, sampling rate and tracking coverage.

import { percentile, median, mean, clamp } from './math.js';

export const BANDS = [
  { id: 'walk', name: 'مشي', min: 0, max: 2.0 },
  { id: 'jog', name: 'هرولة', min: 2.0, max: 4.0 },
  { id: 'run', name: 'جري', min: 4.0, max: 5.5 },
  { id: 'hsr', name: 'جري عالي السرعة', min: 5.5, max: 7.0 },
  { id: 'sprint', name: 'انطلاق', min: 7.0, max: 99 },
];
export const SPRINT_START = 7.0, SPRINT_STOP = 6.5;   // m/s hysteresis
export const MAX_PLAUSIBLE_SPEED = 9.5;               // m/s - a human does not run faster; above this it is a tracking glitch
// How far above a player's own median speed a single step may be before it is
// read as a swap rather than movement. Small players in a wide shot jitter by a
// pixel or two, which on this scale is several km/h; the median is the honest
// baseline for that player and the multiple keeps real sprints.
export const SWAP_SPEED_FACTOR = 3.0;
export const SWAP_SPEED_FLOOR = 4.0;                  // m/s - never cap below a jog
export const MAX_BRIDGE_GAP = 1.0;                    // s - kept for callers that quote it
// #53: the bridge used to allow a full second, so a 7-frame hole at 12 fps was bridged by a
// straight line: the distance across the hole was added and its speed fed maxSpeed and the
// sprint count. A number built on movement nobody saw, and it looked normal. A gap is now
// bridged only when a single frame is missing; anything longer is a gap, is counted, and its
// seconds are reported next to the distance.
export const BRIDGE_FRAMES = 1.5;                     // frame intervals a gap may span

const r2 = v => Math.round(v * 100) / 100;

// track shape: { fps, players:[{id, team, label}], frames:[{t, pos:{id:[x,y,conf]}}] }
export function computePhysical(track, opts = {}) {
  const dims = opts.dims ?? { length: 105, width: 68 };
  const calibRms = opts.calibRms ?? null;        // metres RMS from homography
  const halfBreak = opts.halfBreak ?? null;      // seconds (analysis clock)
  const players = track.players ?? [];
  const frames = track.frames ?? [];
  const out = { perPlayer: {}, team: {}, coverage: 0, fps: track.fps ?? 0, samples: frames.length };

  if (!frames.length) return out;

  const t0 = frames[0].t, t1 = frames[frames.length - 1].t;
  const span = Math.max(1e-6, t1 - t0);

  for (const pl of players) {
    const series = [];   // {t, x, y, conf}
    for (const f of frames) {
      const p = f.pos?.[pl.id];
      if (p && p[2] > 0) series.push({ t: f.t, x: p[0], y: p[1], conf: p[2] });
    }
    const res = analyseSeries(series, { calibRms, span, dims, halfBreak, track });
    out.perPlayer[pl.id] = { ...res, id: pl.id, label: pl.label ?? pl.id, team: pl.team ?? null };
  }

  // team aggregates
  const byTeam = {};
  for (const pl of players) {
    const p = out.perPlayer[pl.id];
    if (!p) continue;
    const key = pl.team ?? 'unknown';
    (byTeam[key] ??= []).push(p);
  }
  for (const [team, list] of Object.entries(byTeam)) {
    const valid = list.filter(p => p.distance > 0);
    out.team[team] = {
      players: list.length,
      distance: r2(mean(valid.map(p => p.distance)) || 0),
      lostSeconds: r2(mean(valid.map(p => p.lostSeconds ?? 0)) || 0),
      hsrDistance: r2(mean(valid.map(p => p.hsrDistance)) || 0),
      sprints: r2(mean(valid.map(p => p.sprints)) || 0),
      maxSpeed: r2(percentile(valid.map(p => p.maxSpeed).filter(v => v > 0), 90) || 0),
      margin: valid.length ? Math.round(mean(valid.map(p => p.marginPct))) : 0,
    };
  }
  out.coverage = r2(frames.length ? mean(players.map(pl => {
    const n = frames.filter(f => f.pos?.[pl.id] && f.pos[pl.id][2] > 0).length;
    return n / frames.length;
  })) : 0);
  return out;
}

function analyseSeries(series, { calibRms, span, dims, halfBreak, track }) {
  const res = {
    samples: series.length, coverage: 0,
    distance: 0, distanceByBand: { walk: 0, jog: 0, run: 0, hsr: 0, sprint: 0 },
    hsrDistance: 0, sprintDistance: 0, maxSpeed: 0, avgSpeed: 0,
    sprints: 0, accels: 0, decels: 0, peakAccel: 0, peakDecel: 0, glitches: 0, gaps: 0,
    lostSeconds: 0,
    halves: null, zones: null, marginPct: 0, confidence: 'low',
    minutes: 0, workRate: 0, topSpeeds: [], speeds: [],
  };
  const total = track.frames?.length ?? 0;
  res.coverage = total ? series.length / total : 0;
  if (series.length < 3) { res.marginPct = 100; return res; }

  const speeds = [], dists = [], dts = [];
  let sprintActive = false, sprintT = 0, sprintCount = 0;
  let accelActive = false, accelT = 0, accelCount = 0, decelActive = false, decelT = 0, decelCount = 0;
  const halves = { first: { distance: 0, hsr: 0, maxSpeed: 0 }, second: { distance: 0, hsr: 0, maxSpeed: 0 } };

  const frameDt = 1 / (track.fps || 12);
  const maxBridge = BRIDGE_FRAMES * frameDt;
  // First pass: this player's own typical speed, so the swap cap below is set by
  // his movement and not by a number that would be wrong for every other player.
  const raw = [];
  for (let i = 1; i < series.length; i++) {
    const a0 = series[i - 1], b0 = series[i];
    const dt0 = b0.t - a0.t;
    if (dt0 <= 0 || dt0 > maxBridge) continue;
    raw.push(Math.hypot(b0.x - a0.x, b0.y - a0.y) / dt0);
  }
  const medianRaw = raw.length ? median(raw) : 0;
  const speedCap = Math.min(MAX_PLAUSIBLE_SPEED, Math.max(SWAP_SPEED_FLOOR, medianRaw * SWAP_SPEED_FACTOR));
  res.speedCap = r2(speedCap);
  for (let i = 1; i < series.length; i++) {
    const a = series[i - 1], b = series[i];
    const dt = b.t - a.t;
    if (dt <= 0) continue;
    // #53: a hole longer than a single missing frame is not bridged. Its seconds are added
    // to lostSeconds so the report can say how much of the player's time was never seen.
    if (dt > maxBridge) { res.gaps++; res.lostSeconds += dt; continue; }
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    const v = d / dt;
    if (v > speedCap) { res.glitches++; continue; }   // reject tracking jump / identity swap
    dists.push(d); dts.push(dt); speeds.push(v);
    res.distance += d;
    const band = BANDS.find(bd => v >= bd.min && v < bd.max) ?? BANDS[0];
    res.distanceByBand[band.id] += d;
    if (band.id === 'hsr') res.hsrDistance += d;
    if (band.id === 'sprint') { res.sprintDistance += d; res.hsrDistance += d; }
    const half = halfBreak != null && b.t >= halfBreak ? 'second' : 'first';
    halves[half].distance += d;
    if (band.id === 'hsr' || band.id === 'sprint') halves[half].hsr += d;
    if (v > halves[half].maxSpeed) halves[half].maxSpeed = v;

    // sprint counting with hysteresis (>=0.5s above start threshold)
    if (!sprintActive && v >= SPRINT_START) { sprintActive = true; sprintT = dt; }
    else if (sprintActive) {
      if (v >= SPRINT_STOP) sprintT += dt;
      else { if (sprintT >= 0.5) sprintCount++; sprintActive = false; sprintT = 0; }
    }
    // acceleration / deceleration
    if (i > 1) {
      const dtp = series[i - 1].t - series[i - 2].t;
      if (dtp > 0 && dtp <= MAX_BRIDGE_GAP) {
        const vprev = Math.hypot(a.x - series[i - 2].x, a.y - series[i - 2].y) / dtp;
        const acc = (v - vprev) / ((dtp + dt) / 2);
        if (vprev <= MAX_PLAUSIBLE_SPEED) {
          if (acc > res.peakAccel) res.peakAccel = acc;
          if (acc < res.peakDecel) res.peakDecel = acc;
        }
        if (acc > 2.5) { accelActive = true; accelT += dt; }
        else if (accelActive) { if (accelT >= 0.3) accelCount++; accelActive = false; accelT = 0; }
        if (acc < -2.5) { decelActive = true; decelT += dt; }
        else if (decelActive) { if (decelT >= 0.3) decelCount++; decelActive = false; decelT = 0; }
      }
    }
  }
  if (sprintActive && sprintT >= 0.5) sprintCount++;
  if (accelActive && accelT >= 0.3) accelCount++;
  if (decelActive && decelT >= 0.3) decelCount++;

  res.sprints = sprintCount;
  res.accels = accelCount;
  res.decels = decelCount;
  // robust top speed: 99th percentile of a 3-sample median-smoothed speed series
  const sm = [];
  for (let i = 0; i < speeds.length; i++) {
    const w = speeds.slice(Math.max(0, i - 1), Math.min(speeds.length, i + 2));
    sm.push(median(w));
  }
  res.speeds = sm;
  // Top speed has to be a speed he actually held, not the best single frame. At 5 fps
  // a one-frame spike is 0.2 s of movement, which on a wide shot is a pixel of jitter
  // and on this pitch reads as 25 km/h. Sustained = mean over three consecutive frames
  // (0.6 s at 5 fps), which is the shortest window a real sprint would show up in.
  const sustained = [];
  for (let i = 1; i < sm.length - 1; i++) sustained.push((sm[i - 1] + sm[i] + sm[i + 1]) / 3);
  res.sustainedSpeeds = sustained;
  res.maxSpeed = sustained.length ? Math.max(...sustained) : (sm.length ? percentile(sm, 99) : 0);
  res.topSpeeds = [...sm].sort((a, b) => b - a).slice(0, 5).map(r2);
  const activeTime = dts.reduce((s, v) => s + v, 0);
  res.minutes = activeTime / 60;
  res.avgSpeed = activeTime > 0 ? res.distance / activeTime : 0;
  res.workRate = activeTime > 0 ? (res.distance / activeTime) * 60 : 0;

  res.halves = {
    first: { distance: r2(halves.first.distance), hsr: r2(halves.first.hsr), maxSpeed: r2(halves.first.maxSpeed * 3.6) },
    second: { distance: r2(halves.second.distance), hsr: r2(halves.second.hsr), maxSpeed: r2(halves.second.maxSpeed * 3.6) },
  };

  // confidence: propagate calibration error + sampling + coverage
  const calibTerm = calibRms == null ? 0.15 : clamp(calibRms / 8, 0.02, 0.30);
  const fps = track.fps || (series.length / Math.max(1e-6, span));
  const sampleTerm = clamp(0.6 / Math.max(1, fps), 0.02, 0.25);
  const coverTerm = clamp((1 - res.coverage) * 0.30, 0, 0.30);
  const jumpTerm = clamp(res.glitches / Math.max(10, series.length) * 0.5, 0, 0.15);
  const margin = clamp(calibTerm + sampleTerm + coverTerm + jumpTerm, 0, 1);
  res.marginPct = Math.round(margin * 100);
  res.confidence = margin <= 0.13 ? 'high' : margin <= 0.25 ? 'medium' : 'low';

  for (const k of ['distance', 'hsrDistance', 'sprintDistance', 'distanceByBand']) {
    if (k === 'distanceByBand') for (const b in res.distanceByBand) res.distanceByBand[b] = r2(res.distanceByBand[b]);
    else res[k] = r2(res[k]);
  }
  res.maxSpeed = r2(res.maxSpeed * 3.6);   // km/h
  res.avgSpeed = r2(res.avgSpeed * 3.6);
  res.workRate = r2(res.workRate);
  res.peakAccel = r2(res.peakAccel);
  res.peakDecel = r2(res.peakDecel);
  return res;
}

// Convert a raw per-frame position list into the compact track used above.
export function buildTrack({ frames, players, fps }) {
  return { fps, players, frames };
}

// Possession estimate: nearest tracked player to the ball within a radius.
export function possessionTimeline(track, opts = {}) {
  const radius = opts.radius ?? 3.0;
  const minConf = opts.minConf ?? 0.25;
  const out = [];
  for (const f of track.frames ?? []) {
    if (!f.ball || f.ball[2] < minConf) { out.push({ t: f.t, id: null, dist: null }); continue; }
    let best = null, bd = Infinity;
    for (const [id, p] of Object.entries(f.pos ?? {})) {
      if (!p || p[2] < minConf) continue;
      const d = Math.hypot(p[0] - f.ball[0], p[1] - f.ball[1]);
      if (d < bd) { bd = d; best = id; }
    }
    out.push({ t: f.t, id: bd <= radius ? best : null, dist: bd === Infinity ? null : Math.round(bd * 100) / 100 });
  }
  return out;
}

// Possession share per team over the analysed period.
export function possessionShare(track, timeline) {
  const teamOf = Object.fromEntries((track.players ?? []).map(p => [p.id, p.team]));
  const acc = {};
  let total = 0;
  for (const row of timeline) {
    if (!row.id) continue;
    const team = teamOf[row.id] ?? 'unknown';
    acc[team] = (acc[team] ?? 0) + 1;
    total++;
  }
  if (!total) return {};
  const out = {};
  for (const [team, n] of Object.entries(acc)) out[team] = Math.round((n / total) * 1000) / 10;
  return out;
}
