// Set-piece positioning (#18).
//
// A set piece is not a "moment type" — it is a shape: how many players are
// inside the box, how many are queued for the second ball, how tightly the
// attackers are packed, and how far the nearest one is from the ball. All of it
// is measured from tracked positions in metres, and every number says how many
// players it was measured on. When there are too few tracked players the module
// refuses instead of inventing a shape.

export const SET_PIECE_TYPES = ['corner', 'free_kick', 'penalty', 'throw_in'];

function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }
function sd(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) * (v - m), 0) / a.length);
}

function pointsOf(frame, team, teams) {
  const out = [];
  for (const [id, p] of Object.entries(frame?.pos ?? {})) {
    if (!p || !(p[2] >= 0.3)) continue;
    // The track keeps each player's team in track.players, not in every frame;
    // both are accepted so the caller never has to copy teams into frames.
    const t = frame.team?.[id] ?? teams?.[id];
    if (team && t !== team) continue;
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    out.push({ id, x: p[0], y: p[1] });
  }
  return out;
}

/**
 * Shape of one team at a set piece.
 * @param {Object} frame {pos:{id:[x,y,conf]}, team?:{id:'A'|'B'}, ball?:[x,y]}
 * @param {Object} opts {dims, attackDir, team, boxDepth, boxWidth, secondDepth, minPlayers}
 */
export function setPieceShape(frame, opts = {}) {
  const dims = opts.dims ?? { length: 105, width: 68 };
  const attackDir = opts.attackDir ?? 1;
  const team = opts.team ?? 'A';
  const boxDepth = opts.boxDepth ?? 16.5;
  const boxWidth = opts.boxWidth ?? 40.3;
  const secondDepth = opts.secondDepth ?? 35;
  const minPlayers = opts.minPlayers ?? 4;

  const pts = pointsOf(frame, team, opts.teams);
  if (pts.length < minPlayers) {
    return {
      ok: false, team, players: pts.length,
      reason: `تحليل الكرة الثابتة محتاج ${minPlayers} لاعبين متتبعين على الأقل — عندك ${pts.length}`,
    };
  }
  const goalX = attackDir > 0 ? dims.length : 0;
  const distX = p => Math.abs(p.x - goalX);
  const distY = p => Math.abs(p.y - dims.width / 2);

  const inBox = pts.filter(p => distX(p) <= boxDepth && distY(p) <= boxWidth / 2);
  const six = inBox.filter(p => distX(p) <= 5.5 && distY(p) <= 9.16);
  const second = pts.filter(p => distX(p) > boxDepth && distX(p) <= secondDepth && distY(p) <= dims.width / 2);
  const ball = frame?.ball;
  let nearest = null;
  if (ball && Number.isFinite(ball[0])) {
    for (const p of pts) {
      const d = Math.hypot(p.x - ball[0], p.y - ball[1]);
      if (!nearest || d < nearest.m) nearest = { id: p.id, m: Math.round(d * 10) / 10 };
    }
  }
  return {
    ok: true, team, players: pts.length,
    inBox: inBox.length,
    sixYard: six.length,
    secondBall: second.length,
    inBoxSpread: Math.round(sd(inBox.map(p => p.y)) * 10) / 10,
    inBoxDepth: inBox.length ? Math.round(sd(inBox.map(p => distX(p))) * 10) / 10 : 0,
    nearestToBall: nearest,
    note: second.length ? `${second.length} لاعب في منطقة الكرة الثانية (${boxDepth}–${secondDepth} م من المرمى)` : 'مفيش لاعبين في منطقة الكرة الثانية',
  };
}

/**
 * The set-piece moments in the event list that have a tracked frame close to
 * them. A moment without a frame is listed as missing, not skipped silently.
 */
export function setPieceMoments(events, frames, opts = {}) {
  const tol = opts.tol ?? 0.6;
  const wanted = opts.types ?? SET_PIECE_TYPES;
  const out = [];
  for (const e of events ?? []) {
    if (!wanted.includes(e?.type) || !Number.isFinite(e.t)) continue;
    let best = null, bd = Infinity;
    for (const f of frames ?? []) {
      const d = Math.abs((f.t ?? -1e9) - e.t);
      if (d < bd) { bd = d; best = f; }
    }
    out.push({
      type: e.type, t: e.t,
      frame: bd <= tol ? best : null,
      reason: bd <= tol ? null : `مفيش إطار متتبع قريب من ${e.t} ث (أقرب فرق ${bd.toFixed(1)} ث)`,
    });
  }
  return out;
}

/**
 * What came of each set piece: the next shot or goal by the same team inside the
 * window. Nothing after the window means "no shot", written out — a set piece is
 * not counted as dangerous just because it happened.
 * @param {Array} events confirmed or candidate events with a time
 * @param {Object} opts {window, types}
 */
export function setPieceOutcomes(events, opts = {}) {
  const window = opts.window ?? 10;
  const types = opts.types ?? SET_PIECE_TYPES;
  const evs = (events ?? []).filter(e => e && Number.isFinite(e.t) && e.status !== 'rejected');
  const shots = evs.filter(e => (e.type === 'shot' || e.type === 'goal') && Number.isFinite(e.t));
  const out = [];
  for (const sp of evs.filter(e => types.includes(e.type))) {
    const after = shots
      .filter(s => s.t > sp.t && s.t - sp.t <= window)
      .filter(s => !sp.team || !s.team || s.team === sp.team)
      .sort((a, b) => a.t - b.t)[0] ?? null;
    out.push({
      t: sp.t, type: sp.type, team: sp.team ?? null,
      outcome: after ? after.type : null,
      outcomeT: after ? after.t : null,
      gap: after ? Math.round((after.t - sp.t) * 10) / 10 : null,
    });
  }
  const withShot = out.filter(o => o.outcome).length;
  return {
    ok: out.length > 0, rows: out, total: out.length, withShot,
    goals: out.filter(o => o.outcome === 'goal').length,
    window,
    share: out.length ? Math.round((withShot / out.length) * 100) : null,
  };
}
