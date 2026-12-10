// Shared application state + the single place where derived analysis is computed
// from stored data. Views read from here; nothing is cached across reloads.

import * as db from './db.js';
import { computePhysical, possessionTimeline, possessionShare } from './core/metrics.js';
import { selectVideo } from './core/load.js';
import { defensiveLine } from './core/defline.js';
import { shapeSeries, shapeSummary, averagePositions, estimateFormation, pressingMetrics, passingNetwork, superiority } from './core/tactical.js';
import { buildHeatmap, occupancyStats, spatialEntropy } from './core/heatmap.js';
import { summarise } from './events.js';
import { trackPitchShare } from './core/pitch.js';
import { phaseReport } from './core/phases.js';

export const state = {
  user: null,
  matchId: null,
  match: null,
  team: null,
  players: [],      // squad players of the match's team
  allPlayers: [],
  events: [],
  track: null,
  calib: null,
  video: null,
  physical: null,
  shape: null,
  occupancy: null,
  summary: null,
  pressing: null,
  possession: null,
  formation: null,
  averagePositions: null,
  heatCache: {},
  derived: null,
  lastError: null,
};

export async function boot() {
  await db.openDB();
  state.user = (await db.all('users'))[0] ?? null;
  const meta = await db.get('meta', 'lastMatch');
  if (meta?.value) state.matchId = meta.value;
  await loadMatch();
}

export async function loadMatch() {
  state.derived = null;
  state.heatCache = {};
  if (!state.matchId) {
    Object.assign(state, { match: null, team: null, players: [], events: [], track: null, calib: null, video: null,
      physical: null, shape: null, occupancy: null, summary: null, pressing: null, possession: null, formation: null,
      pitchShare: null });
    return;
  }
  state.match = await db.get('matches', state.matchId);
  if (!state.match) { state.matchId = null; return; }
  state.team = state.match.teamId ? await db.get('teams', state.match.teamId) : null;
  state.allPlayers = await db.all('players');
  state.players = state.allPlayers.filter(p => p.teamId === state.match.teamId);
  state.events = (await db.byIndex('events', 'matchId', state.matchId)).sort((a, b) => a.t - b.t);
  // #48: the rows were taken as [0], and every save used to add a row, so which one
  // won was arbitrary and could be the oldest — a homography from another canvas's
  // pixel grid. The newest by createdAt wins, explicitly.
  const cals = await db.byIndex('calibrations', 'matchId', state.matchId);
  state.calib = cals.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0] ?? null;
  state.video = selectVideo(await db.byIndex('videos', 'matchId', state.matchId));
  // #56: a match can now hold a manual track and a detector track at the same time. The
  // newest is shown, and which one it is stays on state so the screen can say it out loud
  // instead of picking in the dark.
  const tracks = await db.byIndex('tracks', 'matchId', state.matchId);
  const sorted = tracks.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  state.track = sorted[0] ?? null;
  state.tracks = sorted;
  state.trackKind = state.track ? (state.track.kind ?? 'auto') : null;
  state.trackKinds = sorted.map(t => t.kind ?? 'auto');
  // #58: the share of the shown track's frames that a human placed by hand.
  const tf = state.track?.frames ?? [];
  const manualFrames = tf.filter(f => f.src && Object.values(f.src).includes('manual')).length;
  state.trackManual = { frames: manualFrames, total: tf.length, share: tf.length ? manualFrames / tf.length : 0 };
  state.pitchShare = state.track ? trackPitchShare(state.track, state.match.pitch ?? { length: 105, width: 68 }) : null;
  recompute();
}

// A person who wants to analyse a clip should not have to build a match first.
// This creates a named session (with a default team, because a match record needs
// one) and makes it active, so the upload and camera screens open immediately.
// It is labelled as a session, never as a real match, and it can be edited later.
export async function ensureSession() {
  if (state.match) return state.match;
  let team = (await db.all('teams'))[0];
  if (!team) {
    team = await db.put('teams', { name: 'فريقي', color: '#39d98a', createdAt: new Date().toISOString() });
    await db.audit('محلل', 'إنشاء فريق افتراضي', 'أول جلسة تحليل');
  }
  const d = new Date();
  const label = `تحليل ${d.toLocaleDateString('ar-EG', { day: 'numeric', month: 'long' })} ${d.toLocaleTimeString('ar-EG', { hour: 'numeric', minute: '2-digit' })}`;
  const rec = await db.put('matches', {
    teamId: team.id, name: label, home: '', away: '', date: d.toISOString().slice(0, 10),
    competition: '', venue: '', pitch: { length: 105, width: 68 }, halfBreak: null,
    autoSession: true, createdAt: d.toISOString(),
  });
  await setMatch(rec.id);
  await loadMatch();
  await db.audit('محلل', 'جلسة تحليل تلقائية', label);
  return state.match;
}

export async function setMatch(id) {
  state.matchId = id;
  await db.put('meta', { k: 'lastMatch', value: id });
  await loadMatch();
}

export async function reloadEvents() {
  if (!state.matchId) return;
  state.events = (await db.byIndex('events', 'matchId', state.matchId)).sort((a, b) => a.t - b.t);
  recompute();
}

// Recompute every derived value from the stored track + confirmed events.
export function recompute() {
  const dims = state.match?.pitch ?? { length: 105, width: 68 };
  state.summary = summarise(state.events, dims);
  state.physical = null; state.shape = null; state.occupancy = null; state.pressing = null;
  state.possession = null; state.formation = null; state.averagePositions = null;
  state.heatCache = {};

  if (!state.track?.frames?.length) return;

  const calibRms = state.calib?.rms ?? null;
  state.physical = computePhysical(state.track, {
    dims, calibRms, halfBreak: state.match?.halfBreak ?? null,
  });

  const teamIds = state.track.players.filter(p => p.team === 'A').map(p => p.id);
  const otherIds = state.track.players.filter(p => p.team === 'B').map(p => p.id);
  if (teamIds.length >= 3) {
    const series = shapeSeries(state.track, teamIds, dims);
    state.shape = { ...shapeSummary(series, dims), team: 'A' };
    if (state.shape) state.shape.line = defensiveLine(series);
  }
  if (otherIds.length >= 3) {
    const series = shapeSeries(state.track, otherIds, dims);
    state.shapeOther = { ...shapeSummary(series, dims), team: 'B' };
  }

  // team occupancy heatmap (our team = A)
  const pts = [];
  for (const f of state.track.frames) {
    for (const id of teamIds) {
      const p = f.pos?.[id];
      // Same rule as the heat screen: only confident positions are evidence.
    if (p && p[2] > 0.5) pts.push({ x: p[0], y: p[1], w: 1 });
    }
  }
  if (pts.length) {
    const g = buildHeatmap(pts, { dims, cell: 2, sigma: 1.4 });
    state.occupancy = { ...occupancyStats(g, dims), entropy: spatialEntropy(g) };
    state.heatCache['team'] = g;
  }

  state.averagePositions = averagePositions(state.track, dims);
  const playerObjs = Object.entries(state.averagePositions).map(([id, avg]) => ({
    id, avg, label: state.track.players.find(p => p.id === id)?.label ?? id,
  }));
  state.formation = estimateFormation(playerObjs.filter(o => teamIds.includes(o.id)), dims, 'right');

  const timeline = possessionTimeline(state.track, { radius: 3.0 });
  state.possession = { timeline, share: possessionShare(state.track, timeline) };
  const changes = [];
  let prev = null;
  const teamOf = Object.fromEntries(state.track.players.map(p => [p.id, p.team]));
  for (let i = 1; i < timeline.length; i++) {
    const cur = timeline[i];
    if (!cur.id) continue;
    if (prev && cur.id !== prev && teamOf[prev] !== teamOf[cur.id]) {
      const f = state.track.frames[i];
      const p = f.pos?.[cur.id];
      if (p) changes.push({ x: p[0], y: p[1], t: cur.t, by: cur.id });
    }
    prev = cur.id;
  }
  state.pressing = pressingMetrics(changes, dims);
  state.derived = { changes, teamIds, otherIds };
}

// Heatmap for one track id (cached per render pass).
export function heatFor(trackId, dims) {
  if (state.heatCache[trackId]) return state.heatCache[trackId];
  const pts = [];
  for (const f of state.track?.frames ?? []) {
    const p = f.pos?.[trackId];
    // Same rule as the heat screen: only confident positions are evidence.
    if (p && p[2] > 0.5) pts.push({ x: p[0], y: p[1], w: 1 });
  }
  if (!pts.length) return null;
  const g = buildHeatmap(pts, { dims: dims ?? state.match?.pitch ?? { length: 105, width: 68 }, cell: 2, sigma: 1.4 });
  state.heatCache[trackId] = g;
  return g;
}

export function passingNet() {
  return passingNetwork(state.events.filter(e => e.type === 'pass' && e.status !== 'rejected'));
}

export function superiorityMap() {
  if (!state.track) return null;
  return superiority(state.track, state.match?.pitch ?? { length: 105, width: 68 });
}

export function analystContext() {
  return {
    match: state.match, team: state.team, players: state.players,
    events: state.events, physical: state.physical, shape: state.formation,
    occupancy: state.occupancy, summary: state.summary, pressing: state.pressing,
    phases: state.track ? phaseReport(state.track, state.match?.pitch ?? { length: 105, width: 68 }) : null,
    heat: state.heatCache['team'] ?? null, teamKey: 'A',
  };
}
