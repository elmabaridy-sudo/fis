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
    return { ok: true, goal: false, reason: `الكرة عدّت خط المرمى عند ${r2(crossing.y)} م عرضًا، برة القائمين` };
  }
  return {
    ok: true, goal: true, t: r2(crossing.t), y: r2(crossing.y),
    conf: 0.65, source: 'derived', needsConfirmation: true,
    evidence: `الكرة عبرت خط المرمى بين القائمين عند ${r2(crossing.y)} م من العرض — هدف مرشح يحتاج تأكيد المحلل`,
  };
}
