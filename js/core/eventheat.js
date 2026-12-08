// Heat and spatial stats from manually recorded events.
// The manual path records a pitch position on every tap, so maps can work with
// no automatic tracking at all. Positions come from state.calib.H (metres).

// A goal counts more than a throw-in: the density should reflect importance,
// and the weight is stated on screen so nobody reads it as time spent.
export const EVENT_WEIGHT = {
  goal: 3, shot_on: 2, shot: 2, key_pass: 2, penalty: 2, save: 2,
  corner: 1.5, cross: 1.5, free_kick: 1.5,
  pass: 1, pass_fail: 1, dribble: 1, dribble_fail: 1, loss: 1, recovery: 1,
  interception: 1, tackle: 1, aerial: 1, clearance: 1, block: 1, foul: 1,
  throw_in: 1, offside: 1, sub: 1,
};

export const weightOf = type => EVENT_WEIGHT[type] ?? 1;

const inPitch = (x, y, dims) => x >= -1 && y >= -1 && x <= dims.length + 1 && y <= dims.width + 1;

/**
 * Pitch points from stored events.
 * Returns { points, skip, total } where skip counts every reason a stored event
 * produced no point, so the screen can state what is missing instead of
 * silently drawing a thinner map.
 */
export function eventPoints(events, opts = {}) {
  const { half = 'all', halfBreak = null, types = null, team = null, dims = { length: 105, width: 68 } } = opts;
  const points = [];
  const skip = { noPos: 0, offPitch: 0, rejected: 0, type: 0, team: 0, half: 0, noHalfBreak: 0 };
  const list = events ?? [];
  // null must not pass as 0: Number(null) is 0, which would split at kickoff.
  const canSplit = halfBreak != null && Number.isFinite(Number(halfBreak));
  for (const e of list) {
    if (!e || typeof e !== 'object') { skip.noPos++; continue; }
    if (e.status === 'rejected') { skip.rejected++; continue; }
    if (types && !types.includes(e.type)) { skip.type++; continue; }
    if (team && e.team && e.team !== team) { skip.team++; continue; }
    if (e.x == null || e.y == null) { skip.noPos++; continue; }
    const x = Number(e.x), y = Number(e.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) { skip.noPos++; continue; }
    if (!inPitch(x, y, dims)) { skip.offPitch++; continue; }
    const t = Number(e.t);
    if (half !== 'all') {
      if (!canSplit) { skip.noHalfBreak++; continue; }
      const hb = Number(halfBreak);
      if (half === 'first' ? !(t < hb) : !(t >= hb)) { skip.half++; continue; }
    }
    points.push({ x, y, w: weightOf(e.type), t: Number.isFinite(t) ? t : 0, type: e.type, playerId: e.playerId ?? null, posSource: e.posSource ?? null });
  }
  return { points, skip, total: list.length };
}

/** Share of events per third of the pitch, weighted like the map. */
export function eventThirds(points, dims = { length: 105, width: 68 }) {
  const w = { def: 0, mid: 0, att: 0 };
  for (const p of points) {
    const k = p.w ?? 1;
    if (p.x < dims.length / 3) w.def += k; else if (p.x < (2 * dims.length) / 3) w.mid += k; else w.att += k;
  }
  const s = w.def + w.mid + w.att;
  const share = v => (s ? Math.round((v / s) * 1000) / 10 : 0);
  return { def: share(w.def), mid: share(w.mid), att: share(w.att), total: Math.round(s * 10) / 10 };
}
