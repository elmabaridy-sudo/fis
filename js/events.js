// Match event engine. Two honest sources:
//  1. manual  - the analyst tags an event at a frame-accurate video time (always exact)
//  2. derived - inferred from the ball/player tracks. Always stored as a
//               *candidate* with a confidence and must be confirmed by the analyst.
// Nothing inferred is ever presented as fact.

import { inPitch, thirdOf, inBox } from './core/pitch.js';
import { possessionTimeline } from './core/metrics.js';

export const EVENT_TYPES = {
  pass: { name: 'تمريرة', group: 'off' },
  pass_fail: { name: 'تمريرة خاطئة', group: 'off' },
  key_pass: { name: 'تمريرة مفتاحية', group: 'off' },
  shot: { name: 'تسديدة', group: 'off' },
  shot_on: { name: 'تسديدة على المرمى', group: 'off' },
  goal: { name: 'هدف', group: 'off' },
  cross: { name: 'عرضية', group: 'off' },
  dribble: { name: 'مراوغة ناجحة', group: 'off' },
  dribble_fail: { name: 'مراوغة فاشلة', group: 'off' },
  loss: { name: 'فقدان الكرة', group: 'off' },
  recovery: { name: 'استعادة الكرة', group: 'def' },
  interception: { name: 'اعتراض', group: 'def' },
  tackle: { name: 'التحام أرضي', group: 'def' },
  aerial: { name: 'التحام هوائي', group: 'def' },
  clearance: { name: 'تشتيت', group: 'def' },
  block: { name: 'إعاقة تسديدة', group: 'def' },
  foul: { name: 'خطأ', group: 'def' },
  corner: { name: 'ركنية', group: 'set' },
  free_kick: { name: 'ركلة حرة', group: 'set' },
  penalty: { name: 'ركلة جزاء', group: 'set' },
  throw_in: { name: 'رمية تماس', group: 'set' },
  offside: { name: 'تسلل', group: 'other' },
  save: { name: 'تصدٍّ', group: 'other' },
  sub: { name: 'تبديل', group: 'other' },
};

export const SET_PIECES = ['corner', 'free_kick', 'penalty', 'throw_in'];

// Derive candidate events from a track. Returns [{type, t, playerId, team, x, y, conf, source:'derived', evidence}]
export function deriveEvents(track, dims = { length: 105, width: 68 }, opts = {}) {
  const teamOf = Object.fromEntries((track.players ?? []).map(p => [p.id, p.team]));
  const timeline = possessionTimeline(track, { radius: opts.radius ?? 3.0 });
  const out = [];
  let prev = null;
  for (let i = 1; i < timeline.length; i++) {
    const cur = timeline[i];
    if (!cur.id) { prev = cur.id ? prev : prev; continue; }
    if (prev && cur.id !== prev) {
      const f = track.frames[i];
      const fromTeam = teamOf[prev], toTeam = teamOf[cur.id];
      const p = f.pos?.[cur.id];
      const from = f.pos?.[prev];
      const dist = p && from ? Math.hypot(p[0] - from[0], p[1] - from[1]) : null;
      const sameTeam = fromTeam === toTeam;
      if (sameTeam) {
        out.push({
          type: 'pass', t: cur.t, playerId: prev, team: fromTeam,
          x: from ? from[0] : null, y: from ? from[1] : null,
          conf: clamp01(0.45 + (cur.dist != null ? (3 - Math.min(3, cur.dist)) / 6 : 0)),
          source: 'derived', evidence: `انتقال الاستحواذ من ${prev} إلى ${cur.id} على مسافة ${dist ? dist.toFixed(1) : '?'} م`,
        });
      } else {
        out.push({
          type: 'recovery', t: cur.t, playerId: cur.id, team: toTeam,
          x: p ? p[0] : null, y: p ? p[1] : null,
          conf: 0.5, source: 'derived', evidence: `تغيير استحواذ بين فريقين عند ${cur.t.toFixed(1)} ثانية`,
        });
      }
      prev = cur.id;
    } else if (!prev) prev = cur.id;
  }

  // shot / goal candidates from ball kinematics in the attacking third
  const ballFrames = (track.frames ?? []).filter(f => f.ball && f.ball[2] > 0.3);
  for (let i = 1; i < ballFrames.length; i++) {
    const a = ballFrames[i - 1], b = ballFrames[i];
    const dt = b.t - a.t;
    if (dt <= 0 || dt > 1.0) continue;
    const v = Math.hypot(b.ball[0] - a.ball[0], b.ball[1] - a.ball[1]) / dt;
    const intoAttThird = b.ball[0] > (2 * dims.length) / 3 || b.ball[0] < dims.length / 3;
    if (v > 18 && intoAttThird) {
      const near = nearestPlayer(track, b);
      out.push({
        type: 'shot', t: b.t, playerId: near?.id ?? null, team: near ? teamOf[near.id] : null,
        x: b.ball[0], y: b.ball[1], conf: 0.45, source: 'derived',
        evidence: `كرة بسرعة ${v.toFixed(1)} م/ث داخل الثلث الهجومي`,
      });
    }
    if (v > 14 && (inBox(b.ball[0], b.ball[1], dims, 'right') || inBox(b.ball[0], b.ball[1], dims, 'left')) && !inPitch(b.ball[0], b.ball[1], dims, 0.5)) {
      out.push({
        type: 'goal', t: b.t, playerId: null, team: null, x: b.ball[0], y: b.ball[1], conf: 0.3, source: 'derived',
        evidence: 'كرة عبرت خط المرمى داخل منطقة الجزاء — يحتاج تأكيد',
      });
    }
  }
  return out.filter(e => e.x == null || Number.isFinite(e.x));
}

function nearestPlayer(track, frame) {
  let best = null, bd = Infinity;
  for (const [id, p] of Object.entries(frame.pos ?? {})) {
    if (!p || p[2] < 0.2) continue;
    const d = Math.hypot(p[0] - frame.ball[0], p[1] - frame.ball[1]);
    if (d < bd) { bd = d; best = { id, d }; }
  }
  return best;
}

const clamp01 = v => Math.max(0, Math.min(1, v));

// Aggregate confirmed events into the counts used by reports and the analyst.
export function summarise(events, dims = { length: 105, width: 68 }) {
  const byType = {}, byPlayer = {}, byTeam = {};
  for (const e of events) {
    if (e.status === 'rejected') continue;
    const t = e.type;
    byType[t] = (byType[t] ?? 0) + 1;
    if (e.playerId) {
      byPlayer[e.playerId] ??= { total: 0, byType: {} };
      byPlayer[e.playerId].total++;
      byPlayer[e.playerId].byType[t] = (byPlayer[e.playerId].byType[t] ?? 0) + 1;
    }
    if (e.team) byTeam[e.team] = (byTeam[e.team] ?? 0) + 1;
  }
  const passes = (byType.pass ?? 0) + (byType.pass_fail ?? 0);
  return {
    byType, byPlayer, byTeam,
    passAccuracy: passes ? Math.round(((byType.pass ?? 0) / passes) * 1000) / 10 : null,
    shots: (byType.shot ?? 0) + (byType.shot_on ?? 0),
    goals: byType.goal ?? 0,
    total: events.filter(e => e.status !== 'rejected').length,
    candidates: events.filter(e => e.source === 'derived' && e.status === 'candidate').length,
  };
}

// Zone breakdown for a set of events.
export function zonesOf(events, dims = { length: 105, width: 68 }) {
  const out = { def: 0, mid: 0, att: 0 };
  for (const e of events) if (Number.isFinite(e.x)) out[thirdOf(e.x, dims)]++;
  return out;
}
