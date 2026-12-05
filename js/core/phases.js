// Phases of play, transitions and second balls, computed from the track the app already
// stores. No model, no guessing: every number below comes from player and ball positions
// that were tracked, and every function reports how much of the clip it could actually read.
//
// Definitions were reviewed against analyst practice (Gemini, 5 Dec): possession is judged on
// a tight control radius, spells are counted per TEAM (a pass between teammates is not a new
// spell), the third of the pitch is weighted by time rather than sampled at one frame, a
// turnover needs sustained control by the new team, and a second ball needs a preceding
// contested/long-ball event. Positions alone cannot prove an aerial duel, so the output is
// labelled a recovery from tracking, not a verified duel.

const CONTROL_RADIUS = 2.0;   // metres: a player this close to the ball is in control
const CONTEST_RADIUS = 3.0;   // metres: close enough to contest, not enough to award possession
const MIN_CONF = 0.35;        // below this the detector is guessing
const MIN_SPELL = 0.8;        // seconds; shorter team spells are noise
const SETTLE_SECONDS = 2.0;   // sustained control needed to confirm a turnover
const LONG_BALL_SPEED = 12;   // m/s; a ball this fast before a loose period is a clearance/long ball

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Who has the ball at one frame: the nearest player inside the control radius.
export function possessionAt(frame, players, opts = {}) {
  const radius = opts.radius ?? CONTROL_RADIUS;
  const minConf = opts.minConf ?? MIN_CONF;
  const ball = frame?.ball;
  if (!ball || !Number.isFinite(ball[0]) || !Number.isFinite(ball[1])) return null;
  if ((ball[2] ?? 1) < (opts.minBallConf ?? 0.2)) return null;
  let best = null;
  for (const [id, pos] of Object.entries(frame.pos ?? {})) {
    if (!pos || !Number.isFinite(pos[0])) continue;
    if ((pos[2] ?? 1) < minConf) continue;
    const d = dist(pos, ball);
    if (d <= radius && (!best || d < best.d)) {
      const p = players.find(x => x.id === id);
      best = { id, team: p?.team ?? null, d };
    }
  }
  return best;
}

// Nearest player to the ball regardless of radius: used to tell "loose" from "contested".
export function nearestToBall(frame, players, opts = {}) {
  const ball = frame?.ball;
  if (!ball) return null;
  let best = null;
  for (const [id, pos] of Object.entries(frame.pos ?? {})) {
    if (!pos || !Number.isFinite(pos[0])) continue;
    if ((pos[2] ?? 1) < (opts.minConf ?? MIN_CONF)) continue;
    const d = dist(pos, ball);
    if (!best || d < best.d) best = { id, team: players.find(x => x.id === id)?.team ?? null, d };
  }
  return best;
}

// Consecutive frames with the same team in control. A pass between teammates continues the
// spell; only a change of team (or a loose ball) ends it.
export function teamRuns(track, opts = {}) {
  const frames = track?.frames ?? [];
  const players = track?.players ?? [];
  const runs = [];
  let unknown = 0;
  for (const f of frames) {
    const p = possessionAt(f, players, opts);
    if (!p) { unknown++; continue; }
    const last = runs[runs.length - 1];
    if (last && last.team === p.team) { last.end = f.t; last.frames++; }
    else runs.push({ team: p.team, start: f.t, end: f.t, frames: 1 });
  }
  return { runs, unknown, frames: frames.length };
}

// Same, per individual player, for the screens that want to know who carried the ball.
export function possessionRuns(track, opts = {}) {
  const frames = track?.frames ?? [];
  const players = track?.players ?? [];
  const runs = [];
  let loose = 0;
  for (const f of frames) {
    const p = possessionAt(f, players, opts);
    if (!p) { loose++; continue; }
    const last = runs[runs.length - 1];
    if (last && last.team === p.team && last.playerId === p.id) { last.end = f.t; last.frames++; }
    else runs.push({ team: p.team, playerId: p.id, start: f.t, end: f.t, frames: 1 });
  }
  const kept = runs.filter(r => (r.end - r.start) >= (opts.minRunSeconds ?? MIN_SPELL));
  const total = frames.length || 1;
  const byTeam = { A: 0, B: 0 };
  for (const r of kept) if (r.team) byTeam[r.team] += (r.end - r.start);
  const held = byTeam.A + byTeam.B;
  return {
    runs: kept,
    share: held > 0 ? { A: Math.round((byTeam.A / held) * 1000) / 10, B: Math.round((byTeam.B / held) * 1000) / 10 } : null,
    coverage: Math.round(((total - loose) / total) * 1000) / 10,
    looseFrames: loose,
    frames: total,
  };
}

export function thirdOf(x, pitchLength) {
  if (!Number.isFinite(x) || !Number.isFinite(pitchLength) || pitchLength <= 0) return null;
  if (x < pitchLength / 3) return 'defensive';
  if (x < (pitchLength * 2) / 3) return 'middle';
  return 'final';
}

// A phase is a team spell with the time it actually spent in each third, not one sampled frame.
export function phases(track, pitch, opts = {}) {
  const { runs, unknown, frames } = teamRuns(track, opts);
  const L = pitch?.length ?? 105;
  const byT = new Map((track?.frames ?? []).map(f => [f.t, f]));
  const kept = runs.filter(r => (r.end - r.start) >= (opts.minRunSeconds ?? MIN_SPELL));
  const out = kept.map(r => {
    const thirds = { defensive: 0, middle: 0, final: 0 };
    let seen = 0;
    for (const f of track.frames) {
      if (f.t < r.start || f.t > r.end) continue;
      const th = thirdOf(f.ball?.[0], L);
      if (!th) continue;
      thirds[th] += 1; seen += 1;
    }
    const dominant = seen
      ? Object.entries(thirds).sort((a, b) => b[1] - a[1])[0][0]
      : null;
    return {
      team: r.team, start: r.start, end: r.end,
      seconds: Math.round((r.end - r.start) * 10) / 10,
      third: dominant,
      thirdPct: seen
        ? { defensive: Math.round((thirds.defensive / seen) * 100), middle: Math.round((thirds.middle / seen) * 100), final: Math.round((thirds.final / seen) * 100) }
        : null,
    };
  });
  const coverage = frames ? Math.round(((frames - unknown) / frames) * 1000) / 10 : 0;
  return { phases: out, coverage, byT };
}

// Turnovers: the possession changes hands and the new team keeps it long enough to count.
// A touch lost again within the settle window is absorbed into the previous spell and
// reported as unconfirmed, so a deflection never becomes a turnover in either direction.
export function transitions(track, opts = {}) {
  const settle = opts.settleSeconds ?? SETTLE_SECONDS;
  const { runs, unknown, frames } = teamRuns(track, opts);
  const settled = [];
  let unconfirmed = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (i > 0 && (r.end - r.start) < settle) { unconfirmed++; continue; }
    settled.push(r);
  }
  const out = [];
  for (let i = 1; i < settled.length; i++) {
    const prev = settled[i - 1], cur = settled[i];
    if (!prev.team || !cur.team || prev.team === cur.team) continue;
    out.push({ t: Math.round(cur.start * 10) / 10, from: prev.team, to: cur.team, heldSeconds: Math.round((cur.end - cur.start) * 10) / 10 });
  }
  const won = out.filter(x => x.to === 'A').length;
  return {
    transitions: out,
    count: out.length,
    unconfirmed,
    wonByUs: won,
    wonByThem: out.length - won,
    coverage: frames ? Math.round(((frames - unknown) / frames) * 1000) / 10 : 0,
  };
}

// Second-ball recoveries: a loose ball that follows a clearance or long ball and is picked up by
// the other team. This is a recovery read from positions, not a verified aerial duel.
export function secondBalls(track, opts = {}) {
  const frames = track?.frames ?? [];
  const players = track?.players ?? [];
  const looseSeconds = opts.looseSeconds ?? 0.4;
  const longBall = opts.longBallSpeed ?? LONG_BALL_SPEED;
  const out = [];
  let looseFrames = 0, looseMaxSpeed = 0, prevOwner = null;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const prev = frames[i - 1];
    const dt = prev ? Math.max(1e-3, f.t - prev.t) : 0;
    const speed = prev && f.ball && prev.ball ? dist(f.ball, prev.ball) / dt : 0;
    const owner = possessionAt(f, players, opts);
    if (!owner) {
      looseFrames++;
      looseMaxSpeed = Math.max(looseMaxSpeed, speed);
      prevOwner = null;
      continue;
    }
    const longEnough = looseFrames * dt >= looseSeconds;
    const wasLongBall = looseMaxSpeed >= longBall;
    if (longEnough && wasLongBall && (!prevOwner || prevOwner.team !== owner.team)) {
      out.push({ t: Math.round(f.t * 10) / 10, to: owner.team, by: owner.id });
    }
    looseFrames = 0; looseMaxSpeed = 0;
    prevOwner = owner;
  }
  const us = out.filter(x => x.to === 'A').length;
  return {
    secondBalls: out,
    count: out.length,
    wonByUs: us,
    wonByThem: out.length - us,
    note: 'قراءة من التتبع: كرة سائبة بعد تمريرة طويلة أو إبعاد، وليست مبارزة هوائية مؤكدة.',
  };
}

// One call the screens use: everything above plus a plain statement of what is missing.
export function phaseReport(track, pitch, opts = {}) {
  const base = possessionRuns(track, opts);
  const ph = phases(track, pitch, opts);
  const tr = transitions(track, opts);
  const sb = secondBalls(track, opts);
  const notes = [];
  if (!(track?.frames?.length)) notes.push('لا توجد بيانات تتبع بعد — شغّل التتبع أولًا.');
  else if (base.coverage < 60) notes.push(`القراءة غير مكتملة: الكرة كانت معروفة في ${base.coverage}% فقط من الإطارات.`);
  if (tr.unconfirmed) notes.push(`${tr.unconfirmed} تغيّر ملكية لم يُحتسب تحولًا: لم يحتفظ الفريق الجديد بالكرة ${SETTLE_SECONDS} ثوانٍ.`);
  return {
    share: base.share,
    coverage: base.coverage,
    phases: ph.phases,
    transitions: tr.transitions,
    transitionCount: tr.count,
    wonByUs: tr.wonByUs,
    wonByThem: tr.wonByThem,
    unconfirmedChanges: tr.unconfirmed,
    secondBalls: sb.secondBalls,
    secondBallCount: sb.count,
    secondBallsWon: sb.wonByUs,
    notes,
  };
}
