// Match event engines: pass classification, shot detection, goal detection.
//
// Honest scope, stated the same way everywhere:
//  - A pass is classified from two pitch points the tracker actually produced.
//    Nothing here guesses a receiver the tracker did not have.
//  - A shot is a fast ball towards the goal. Its outcome (on target / off target
//    / blocked) is decided by where the ball path meets the goal line and by who
//    stopped it. Foot vs head is NOT inferred: with no ball-height data that
//    would be a guess, so it stays unknown.
//  - A goal is only reported when the ball itself crosses the line between the
//    posts. Celebrations and audio are never used as proof, and everything the
//    engines find is a candidate for the analyst to confirm.

import { DEFAULT_DIMS, inBox } from './pitch.js';

export const PASS_LENGTH = { short: 15, long: 30 };   // metres
export const GOAL_HALF_WIDTH = 3.66;                   // metres, posts at ±3.66 from the middle
export const SHOT_MIN_SPEED = 15;                      // m/s, a struck ball, not a roll

const r2 = v => Math.round(v * 100) / 100;
const clamp01 = v => Math.max(0, Math.min(1, v));

function goalPoint(dims, attackDir) {
  return { x: attackDir > 0 ? dims.length : 0, y: dims.width / 2 };
}

function boxSide(attackDir) {
  return attackDir > 0 ? 'right' : 'left';
}

// ---------------------------------------------------------------- passes

// from/to: {x, y} in pitch metres. ctx:
//   attackDir    +1 attacks the right goal (x = length), -1 the left one
//   defendersLine  x of the last defender at the moment of the pass, if known
//   shotWithin   seconds until the receiving team's next shot, if known
export function classifyPass(from, to, dims = DEFAULT_DIMS, ctx = {}) {
  if (!from || !to || !Number.isFinite(from.x) || !Number.isFinite(to.x)) {
    return { ok: false, reason: 'نقطة البداية أو النهاية مش معروفة' };
  }
  const a = ctx.attackDir ?? 1;
  const L = dims.length, W = dims.width;
  const dx = to.x - from.x, dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  if (!(length >= 0.5)) return { ok: false, reason: 'المسافة أقل من نص متر، مش تمريرة' };

  const progress = dx * a;
  const dir = progress >= 3 ? 'forward' : progress <= -3 ? 'backward' : 'lateral';

  const gp = goalPoint(dims, a);
  const gainToGoal = Math.hypot(from.x - gp.x, from.y - gp.y) - Math.hypot(to.x - gp.x, to.y - gp.y);
  const finalThird = a > 0 ? to.x >= (2 * L) / 3 : to.x <= L / 3;
  const side = boxSide(a);
  const boxTo = inBox(to.x, to.y, dims, side);
  const boxFrom = inBox(from.x, from.y, dims, side);
  const wide = Math.abs(from.y - W / 2) >= W / 2 - 13;
  const central = Math.abs(to.y - W / 2) <= W / 4;
  const defendersLine = Number.isFinite(ctx.defendersLine) ? ctx.defendersLine : null;
  const behindLine = defendersLine != null && (to.x - defendersLine) * a > 2;

  const cross = wide && boxTo && !boxFrom && length >= 15;
  const through = behindLine && central && length >= 12 && dir !== 'backward';
  const progressive = gainToGoal >= 10 || (boxTo && !boxFrom) || (finalThird && gainToGoal >= 5);
  const key = Number.isFinite(ctx.shotWithin) && ctx.shotWithin <= 10 && dir !== 'backward';
  const size = length < PASS_LENGTH.short ? 'short' : length > PASS_LENGTH.long ? 'long' : 'medium';

  const categories = [dir, size];
  if (progressive) categories.push('progressive');
  if (finalThird) categories.push('finalThird');
  if (cross) categories.push('cross');
  if (through) categories.push('through');
  if (key) categories.push('key');

  // Confidence is about the classification, not about the pass existing: a
  // short lateral pass needs nothing beyond the two points, while "through"
  // and "key" rest on a defender line / shot timing that may be missing.
  let conf = 0.6;
  if (defendersLine != null) conf += 0.1;
  if (Number.isFinite(ctx.shotWithin)) conf += 0.1;
  if (length > 60) conf -= 0.1;                      // very long: tracking error grows

  const sizeAr = size === 'short' ? 'قصيرة' : size === 'long' ? 'طويلة' : 'متوسطة';
  const dirAr = dir === 'forward' ? 'أمامية' : dir === 'backward' ? 'خلفية' : 'جانبية';
  return {
    ok: true,
    length: r2(length),
    dir, size, sizeAr, dirAr,
    progressive, finalThird, intoBox: boxTo, cross, through, key,
    gainToGoal: r2(gainToGoal),
    categories,
    conf: r2(clamp01(conf)),
    evidence: `تمريرة ${sizeAr} ${dirAr} بطول ${r2(length)} م` +
      (progressive ? `، تقدّمت ${r2(gainToGoal)} م نحو المرمى` : '') +
      (cross ? '، عرضية داخل منطقة الجزاء' : '') +
      (through ? '، بينت الخط الدفاعي' : ''),
  };
}

// ---------------------------------------------------------------- ball paths

function ballSamples(frames, minConf = 0.3) {
  const out = [];
  for (const f of frames ?? []) {
    const b = f?.ball;
    if (!b || !Number.isFinite(b[0]) || (b[2] ?? 1) < minConf) continue;
    out.push({ t: f.t, x: b[0], y: b[1], conf: b[2] ?? 1 });
  }
  return out;
}

// Where does the ball path meet the goal line? Returns null when the path never
// reaches the line inside the tracked samples.
function goalLineCrossing(samples, dims, attackDir) {
  const lineX = attackDir > 0 ? dims.length : 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    const before = (a.x - lineX) * attackDir;
    const after = (b.x - lineX) * attackDir;
    if (before < 0 && after >= 0) {
      const f = after === before ? 0 : before / (before - after);
      const y = a.y + (b.y - a.y) * f;
      return { t: a.t + (b.t - a.t) * f, y, inside: Math.abs(y - dims.width / 2) <= GOAL_HALF_WIDTH + 0.25 };
    }
  }
  return null;
}

// ---------------------------------------------------------------- shots

// frames: [{t, ball:[x,y,conf], pos:{id:[x,y,conf]}}]
// players: [{id, team}] so a stopped ball can be attributed to a defender/keeper.
export function detectShots(frames, dims = DEFAULT_DIMS, opts = {}) {
  const attackDir = opts.attackDir ?? 1;
  const minSpeed = opts.minSpeed ?? SHOT_MIN_SPEED;
  const samples = ballSamples(frames, opts.minConf ?? 0.3);
  const teamOf = Object.fromEntries((opts.players ?? []).map(p => [p.id, p.team]));
  const out = [];
  let lastT = -Infinity;

  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    const dt = b.t - a.t;
    if (!(dt > 0) || dt > 0.6) continue;
    const vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt;
    const v = Math.hypot(vx, vy);
    if (v < minSpeed) continue;
    if (b.t - lastT < 1.0) continue;                 // one shot per second at most

    const gp = goalPoint(dims, attackDir);
    const toGoal = Math.atan2(gp.y - b.y, gp.x - b.x);
    const dir = Math.atan2(vy, vx);
    const offAngle = Math.abs(((dir - toGoal + Math.PI * 3) % (Math.PI * 2)) - Math.PI);
    const nearGoal = Math.hypot(b.x - gp.x, b.y - gp.y) <= 35;
    if (!nearGoal || offAngle > (40 * Math.PI) / 180) continue;

    // follow the ball forward to see where it ends
    const tail = samples.slice(i);
    const crossing = goalLineCrossing(tail, dims, attackDir);
    let outcome = 'unknown', conf = 0.45, stop = null;
    if (crossing) {
      outcome = crossing.inside ? 'on_target' : 'off_target';
      conf = crossing.inside ? 0.7 : 0.6;
    } else {
      // where did it stop, and who was there?
      for (let k = 1; k < tail.length; k++) {
        const p = tail[k - 1], q = tail[k];
        const dtk = q.t - p.t;
        if (!(dtk > 0)) continue;
        if (Math.hypot(q.x - p.x, q.y - p.y) / dtk < 5) { stop = q; break; }
      }
      if (stop) {
        const frame = (frames ?? []).find(f => Math.abs(f.t - stop.t) < 1e-6);
        let who = null, wd = Infinity;
        for (const [id, p] of Object.entries(frame?.pos ?? {})) {
          if (!p || p[2] < 0.2) continue;
          const d = Math.hypot(p[0] - stop.x, p[1] - stop.y);
          if (d < wd) { wd = d; who = id; }
        }
        const shooterTeam = opts.shooterTeam ?? null;
        if (who && wd <= 2.5 && teamOf[who] && shooterTeam && teamOf[who] !== shooterTeam) {
          outcome = 'blocked';
          conf = 0.5;
        } else if (who && wd <= 2.5) {
          outcome = 'saved';
          conf = 0.45;
        }
      }
    }

    const side = boxSide(attackDir);
    const inBoxShot = inBox(b.x, b.y, dims, side);
    const outcomeAr = { on_target: 'على المرمى', off_target: 'خارج المرمى', blocked: 'محجوبة', saved: 'تصدّى لها حارس', unknown: 'نتيجتها مش معروفة' }[outcome];
    out.push({
      type: 'shot', outcome, t: r2(b.t), x: r2(b.x), y: r2(b.y),
      speed: r2(v), inBox: inBoxShot, attackDir,
      playerId: null, team: opts.shooterTeam ?? null,
      conf: r2(conf), source: 'derived',
      evidence: `كرة بسرعة ${r2(v)} م/ث باتجاه المرمى، ${outcomeAr}` + (inBoxShot ? '، من داخل منطقة الجزاء' : '، من خارج منطقة الجزاء'),
    });
    lastT = b.t;
  }
  return out;
}

// ---------------------------------------------------------------- goals

// A goal needs the ball to cross the goal line between the posts. Anything else
// that leaves the pitch over the goal line is reported as wide, not as a goal.
export function detectGoals(frames, dims = DEFAULT_DIMS, opts = {}) {
  const attackDir = opts.attackDir ?? 1;
  const samples = ballSamples(frames, opts.minConf ?? 0.3);
  const crossing = goalLineCrossing(samples, dims, attackDir);
  if (!crossing) return { ok: true, goal: false, reason: 'الكرة ما وصلتش خط المرمى في التتبع' };
  if (!crossing.inside) {
    return { ok: true, goal: false, reason: `الكرة عدّت خط المرمى عند ${r2(crossing.y)} م عرضًا، بره القائمين` };
  }
  return {
    ok: true, goal: true, t: r2(crossing.t), y: r2(crossing.y),
    conf: 0.65, source: 'derived', needsConfirmation: true,
    evidence: `الكرة عبرت خط المرمى بين القائمين عند ${r2(crossing.y)} م من العرض — هدف مرشح يحتاج تأكيد المحلل`,
  };
}

// ---------------------------------------------------------------- possession runs

// Consecutive samples where one player is the closest to the ball and inside
// `radius`. A run is the only evidence these engines accept that a player "had"
// the ball: no run, no dribble, no carry, no loss.
export function possessionRuns(frames, opts = {}) {
  const radius = opts.radius ?? 3.0;
  const minSamples = opts.minSamples ?? 2;
  const runs = [];
  let cur = null;
  for (const f of frames ?? []) {
    const b = f?.ball;
    if (!b || !Number.isFinite(b[0]) || (b[2] ?? 1) < (opts.minConf ?? 0.3)) { cur = null; continue; }
    let best = null, bd = Infinity;
    for (const [id, p] of Object.entries(f.pos ?? {})) {
      if (!p || p[2] < (opts.minConf ?? 0.3)) continue;
      const d = Math.hypot(p[0] - b[0], p[1] - b[1]);
      if (d < bd) { bd = d; best = id; }
    }
    if (!best || bd > radius) { cur = null; continue; }
    if (!cur || cur.id !== best) {
      cur = { id: best, t0: f.t, t1: f.t, samples: [{ t: f.t, x: b[0], y: b[1], px: f.pos[best][0], py: f.pos[best][1] }] };
      runs.push(cur);
    } else {
      cur.t1 = f.t;
      cur.samples.push({ t: f.t, x: b[0], y: b[1], px: f.pos[best][0], py: f.pos[best][1] });
    }
  }
  return runs.filter(r => r.samples.length >= minSamples);
}

// ---------------------------------------------------------------- dribbles

// A dribble needs a carrier moving at the ball, an opponent close enough to be
// beaten, and the ball ending up past that opponent. Anything less is a carry.
export function detectDribbles(frames, dims = DEFAULT_DIMS, opts = {}) {
  const attackDir = opts.attackDir ?? 1;
  const teamOf = Object.fromEntries((opts.players ?? []).map(p => [p.id, p.team]));
  const runs = possessionRuns(frames, opts);
  const out = [];
  for (const run of runs) {
    if (run.t1 - run.t0 < (opts.minDuration ?? 0.6)) continue;
    const first = run.samples[0], last = run.samples[run.samples.length - 1];
    const gain = (last.px - first.px) * attackDir;
    const carrierTeam = teamOf[run.id];
    if (!carrierTeam) continue;

    const startFrame = (frames ?? []).find(f => Math.abs(f.t - first.t) < 1e-6);
    let opp = null, od = Infinity;
    for (const [id, p] of Object.entries(startFrame?.pos ?? {})) {
      if (!p || p[2] < 0.2 || teamOf[id] === carrierTeam) continue;
      const d = Math.hypot(p[0] - first.px, p[1] - first.py);
      if (d < od) { od = d; opp = { id, x: p[0], y: p[1] }; }
    }
    if (!opp || od > (opts.duelRadius ?? 3.5)) continue;      // nobody to beat

    const endFrame = (frames ?? []).find(f => Math.abs(f.t - last.t) < 1e-6);
    const oppEnd = endFrame?.pos?.[opp.id];
    if (!oppEnd || oppEnd[2] < 0.2) continue;                  // opponent not tracked at the end
    const oppNowBehind = (oppEnd[0] - last.px) * attackDir < -0.5;
    const gapNow = Math.hypot(oppEnd[0] - last.px, oppEnd[1] - last.py);
    const success = gain >= (opts.minGain ?? 4) && oppNowBehind && gapNow >= 2;
    if (!success && gain < 2) continue;                        // no attempt worth recording
    out.push({
      type: success ? 'dribble' : 'dribble_fail',
      t: r2(last.t), playerId: run.id, team: carrierTeam,
      x: r2(last.px), y: r2(last.py),
      gain: r2(gain), opponentId: opp.id, conf: r2(success ? 0.55 : 0.4), source: 'derived',
      evidence: success
        ? `تجاوز ${opp.id}: تقدّم ${r2(gain)} م والخصم بقى وراه بفارق ${r2(gapNow)} م`
        : `محاولة مراوغة على ${opp.id} ما عدّتش: تقدّم ${r2(gain)} م بس`,
    });
  }
  return out;
}

// ---------------------------------------------------------------- defensive actions

// A change of possession is the only thing these actions are built on, and the
// type comes from how close the two players were and how fast the ball moved.
export function detectDefensiveActions(frames, dims = DEFAULT_DIMS, opts = {}) {
  const attackDir = opts.attackDir ?? 1;
  const teamOf = Object.fromEntries((opts.players ?? []).map(p => [p.id, p.team]));
  const runs = possessionRuns(frames, opts);
  const out = [];
  for (let i = 1; i < runs.length; i++) {
    const a = runs[i - 1], b = runs[i];
    const ta = teamOf[a.id], tb = teamOf[b.id];
    if (!ta || !tb || ta === tb) continue;
    const gap = b.t0 - a.t1;
    if (gap > (opts.maxGap ?? 3)) continue;

    const lastA = a.samples[a.samples.length - 1], firstB = b.samples[0];
    const sep = Math.hypot(lastA.px - firstB.px, lastA.py - firstB.py);
    const ballSpeed = (() => {
      const p0 = a.samples[Math.max(0, a.samples.length - 2)], p1 = a.samples[a.samples.length - 1];
      const dt = p1.t - p0.t;
      return dt > 0 ? Math.hypot(p1.x - p0.x, p1.y - p0.y) / dt : 0;
    })();

    let type = 'recovery', conf = 0.45, why = 'استعادة بعد فقدان';
    if (sep <= 1.5) { type = 'tackle'; conf = 0.55; why = `التحام مباشر على مسافة ${r2(sep)} م`; }
    else if (ballSpeed >= 5 && sep <= 3) { type = 'interception'; conf = 0.5; why = `قطع كرة متحركة بسرعة ${r2(ballSpeed)} م/ث`; }
    out.push({
      type, t: r2(firstB.t), playerId: b.id, team: tb,
      x: r2(firstB.px), y: r2(firstB.py),
      from: a.id, conf: r2(conf), source: 'derived',
      evidence: `${why}: الكرة من ${a.id} (${ta}) إلى ${b.id} (${tb})`,
    });

    // the other side of the same change: the carrier lost the ball
    out.push({
      type: 'loss', t: r2(firstB.t), playerId: a.id, team: ta,
      x: r2(lastA.px), y: r2(lastA.py),
      to: b.id, conf: r2(conf), source: 'derived',
      evidence: `فقدان الكرة من ${a.id} إلى ${b.id}`,
    });
  }
  return out;
}

// ---------------------------------------------------------------- chance creation

// A pass becomes a key pass only when a shot by the same team follows it inside
// the window; the link is stored so the report can show the pair.
export function linkChances(events, opts = {}) {
  const window = opts.window ?? 10;
  const shots = (events ?? []).filter(e => e.type === 'shot' || e.type === 'shot_on');
  const out = [];
  for (const e of events ?? []) {
    if (!(e.type === 'pass' || e.type === 'cross' || e.type === 'key_pass')) continue;
    const shot = shots.find(s => s.t > e.t && s.t - e.t <= window && (!e.team || !s.team || s.team === e.team));
    if (!shot) continue;
    const linked = { ...e, type: 'key_pass', keyPass: true, chanceFor: { t: shot.t, x: shot.x, y: shot.y } };
    if (linked.pass) linked.pass = { ...linked.pass, key: true };
    linked.evidence = `${e.evidence} — تبعتها تسديدة بعد ${r2(shot.t - e.t)} ث`;
    out.push(linked);
  }
  return out;
}

// ---------------------------------------------------------------- clearances

// A clearance is a struck ball (>= 15 m/s) played out of the team's own third
// away from its own goal, travelling at least 15 m. Slow clearances and balls
// knocked sideways do not qualify.
export function detectClearances(frames, dims = DEFAULT_DIMS, opts = {}) {
  const attackDir = opts.attackDir ?? 1;
  const teamOf = Object.fromEntries((opts.players ?? []).map(p => [p.id, p.team]));
  const runs = possessionRuns(frames, opts);
  const samples = ballSamples(frames, opts.minConf ?? 0.3);
  const out = [];
  const ownThird = attackDir > 0 ? dims.length / 3 : dims.length - dims.length / 3;
  for (const run of runs) {
    const last = run.samples[run.samples.length - 1];
    const team = teamOf[run.id];
    if (!team) continue;
    const inOwnThird = attackDir > 0 ? last.px <= ownThird : last.px >= ownThird;
    if (!inOwnThird) continue;
    const i0 = samples.findIndex(s => s.t >= last.t);
    if (i0 < 0) continue;
    const a = samples[i0], b = samples[i0 + 1];
    if (!b) continue;
    const dt = b.t - a.t;
    if (!(dt > 0) || dt > 0.6) continue;
    const vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt;
    const v = Math.hypot(vx, vy);
    if (v < (opts.minSpeed ?? 15) || vx * attackDir <= 0) continue;
    // does the ball travel far enough to be a clearance rather than a short poke?
    let travelled = 0;
    for (let k = i0 + 1; k < samples.length; k++) {
      travelled += Math.hypot(samples[k].x - samples[k - 1].x, samples[k].y - samples[k - 1].y);
      if (travelled >= (opts.minTravel ?? 15)) break;
    }
    if (travelled < (opts.minTravel ?? 15)) continue;
    out.push({
      type: 'clearance', t: r2(b.t), playerId: run.id, team,
      x: r2(a.x), y: r2(a.y), speed: r2(v), conf: 0.5, source: 'derived',
      evidence: `تشتيت من الثلث الدفاعي بسرعة ${r2(v)} م/ث لمسافة ${r2(travelled)} م`,
    });
  }
  return out;
}

// ---------------------------------------------------------------- duels

// A duel is a contested ball, not a heading: a 2D track carries no ball height,
// so the event says "contested" and never claims aerial or ground. The window is
// the stretch where two opponents stay within a body length of each other and
// both are near the ball; the winner is the team that comes out with possession.
export function detectDuels(frames, dims = DEFAULT_DIMS, opts = {}) {
  const teamOf = Object.fromEntries((opts.players ?? []).map(p => [p.id, p.team]));
  const maxSep = opts.maxSep ?? 1.5;
  const ballRadius = opts.ballRadius ?? 3;
  const minSeconds = opts.minSeconds ?? 0.4;
  const settle = opts.settle ?? 2;
  const windows = [];
  let win = null;
  for (const f of frames ?? []) {
    const b = f.ball;
    let best = null, bestScore = Infinity;
    const entries = Object.entries(f.pos ?? {}).filter(([id, p]) => p && p[2] >= 0.2 && teamOf[id] !== undefined);
    if (b && Number.isFinite(b[0]) && Number.isFinite(b[1])) {
      for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
          const [ia, pa] = entries[i], [ib, pb] = entries[j];
          if (teamOf[ia] === teamOf[ib]) continue;
          const da = Math.hypot(pa[0] - b[0], pa[1] - b[1]);
          const db = Math.hypot(pb[0] - b[0], pb[1] - b[1]);
          if (da > ballRadius || db > ballRadius) continue;
          const sep = Math.hypot(pa[0] - pb[0], pa[1] - pb[1]);
          if (sep > maxSep) continue;
          const score = sep + da + db;
          if (score < bestScore) { bestScore = score; best = { a: ia, b: ib, pa, pb, sep }; }
        }
      }
    }
    if (!best) { if (win) { windows.push(win); win = null; } continue; }
    if (win && win.a === best.a && win.b === best.b) {
      win.t1 = f.t; win.n++; win.sep = Math.min(win.sep, best.sep);
    } else {
      if (win) windows.push(win);
      win = { a: best.a, b: best.b, t0: f.t, t1: f.t, n: 1, sep: best.sep, px: best.pa[0], py: best.pa[1] };
    }
  }
  if (win) windows.push(win);

  const runs = possessionRuns(frames, opts);
  const out = [];
  for (const w of windows) {
    if (w.t1 - w.t0 < minSeconds) continue;
    // the winner is whoever holds the ball at the end of the contest, or the
    // next player to take it inside the settle window
    const after = runs.find(r => (r.t0 <= w.t1 + 1e-6 && r.t1 >= w.t1 - 1e-6)
      || (r.t0 > w.t1 && r.t0 <= w.t1 + settle));
    const winner = after ? after.id : null;
    const winnerTeam = winner ? teamOf[winner] : null;
    out.push({
      type: 'duel', t: r2(w.t1),
      playerId: winner ?? w.a,
      team: winnerTeam ?? teamOf[w.a],
      opponentId: winner === w.b ? w.a : w.b,
      x: r2(w.px), y: r2(w.py),
      seconds: r2(w.t1 - w.t0), sep: r2(w.sep),
      won: !!winner, conf: r2(winner ? 0.5 : 0.35), source: 'derived',
      needsConfirmation: !winner,
      evidence: winner
        ? `التحام مشترك ${r2(w.t1 - w.t0)} ث على ${r2(w.sep)} م، والكرة خلصت لـ${winner} (${winnerTeam}). الارتفاع مش مقاس من تتبع ثنائي الأبعاد، فالوصف «التحام» مش «هوائي»`
        : `التحام مشترك ${r2(w.t1 - w.t0)} ث على ${r2(w.sep)} م، ومفيش استحواذ واضح بعد ${settle} ث — محتاج تأكيد`,
    });
  }
  return out;
}

// ---------------------------------------------------------------- fouls

// A foul is never asserted from tracking. What the tracker can show is a
// collision-shaped event: two players close, one of them stopping dead while
// the ball changes hands. That is reported as a candidate for review only.
export function detectFoulCandidates(frames, dims = DEFAULT_DIMS, opts = {}) {
  const teamOf = Object.fromEntries((opts.players ?? []).map(p => [p.id, p.team]));
  const runs = possessionRuns(frames, opts);
  const out = [];
  for (let i = 1; i < runs.length; i++) {
    const a = runs[i - 1], b = runs[i];
    const ta = teamOf[a.id], tb = teamOf[b.id];
    if (!ta || !tb || ta === tb) continue;
    if (b.t0 - a.t1 > (opts.maxGap ?? 1.5)) continue;
    const lastA = a.samples[a.samples.length - 1];
    const firstB = b.samples[0];
    const sep = Math.hypot(lastA.px - firstB.px, lastA.py - firstB.py);
    if (sep > (opts.contactRadius ?? 1.5)) continue;
    // the carrier must have stopped dead: last two samples of the run barely move
    if (a.samples.length < 3) continue;
    const p1 = a.samples[a.samples.length - 2], p2 = a.samples[a.samples.length - 1];
    const dt = p2.t - p1.t;
    const stopSpeed = dt > 0 ? Math.hypot(p2.px - p1.px, p2.py - p1.py) / dt : 99;
    if (stopSpeed > (opts.stopSpeed ?? 0.8)) continue;
    out.push({
      type: 'foul', t: r2(firstB.t), playerId: a.id, team: ta, onPlayer: b.id,
      x: r2(lastA.px), y: r2(lastA.py), conf: 0.35, source: 'derived',
      needsConfirmation: true,
      evidence: `احتمال خطأ: ${b.id} خد الكرة على مسافة ${r2(sep)} م و${a.id} وقف فجأة — محتاج تأكيد من المحلل، مش مخالفة مؤكدة`,
    });
  }
  return out;
}

/**
 * Defensive actions as confirmed events, per team. Candidates are counted apart:
 * a tackle the analyst has not confirmed is not a tackle yet.
 */
export function defensiveSummary(events) {
  const DEF = ['tackle', 'interception', 'recovery', 'loss'];
  const mk = () => ({ tackle: 0, interception: 0, recovery: 0, loss: 0, total: 0 });
  const out = { A: mk(), B: mk(), candidates: 0, unknownTeam: 0 };
  for (const e of events ?? []) {
    if (!e || !DEF.includes(e.type)) continue;
    if (e.status === 'rejected') continue;
    if (e.status === 'candidate') { out.candidates++; continue; }
    const t = e.team === 'A' || e.team === 'B' ? e.team : null;
    if (!t) { out.unknownTeam++; continue; }
    out[t][e.type]++;
    out[t].total++;
  }
  return out;
}
