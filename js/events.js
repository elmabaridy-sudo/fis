// Match event engine. Two honest sources:
//  1. manual  - the analyst tags an event at a frame-accurate video time (always exact)
//  2. derived - inferred from the ball/player tracks. Always stored as a
//               *candidate* with a confidence and must be confirmed by the analyst.
// Nothing inferred is ever presented as fact.

import { inPitch, thirdOf, inBox } from './core/pitch.js';
import { possessionTimeline } from './core/metrics.js';
import { classifyPass, detectShots, detectGoals, detectDribbles, detectDefensiveActions, detectDuels, detectClearances, detectFoulCandidates, linkChances } from './core/eventeng.js';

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
  duel: { name: 'التحام مشترك', group: 'def' },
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

// unused — kept for future integration, see docs/DEAD-CODE-AUDIT.md
export const SET_PIECES = ['corner', 'free_kick', 'penalty', 'throw_in'];

// Derive candidate events from a track. Returns [{type, t, playerId, team, x, y, conf, source:'derived', evidence}]
export function deriveEvents(track, dims = { length: 105, width: 68 }, opts = {}) {
  // Which way does the tracked team attack? Take the side its players spend
  // most of their time on; if the data is too balanced to tell, fall back to
  // attacking right and say so in the evidence.
  const attackDir = opts.attackDir ?? (() => {
    const xs = [];
    for (const f of track.frames ?? []) {
      for (const p of Object.values(f.pos ?? {})) if (p && p[2] >= 0.3) xs.push(p[0]);
    }
    if (xs.length < 10) return 1;
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
    return mean > dims.length / 2 ? -1 : 1;
  })();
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
        // The pass engine classifies the pass from the two pitch points the
        // tracker produced. Direction depends on which way the team attacks, so
        // that assumption is named in the evidence instead of being hidden.
        const cls = from && p
          ? classifyPass({ x: from[0], y: from[1] }, { x: p[0], y: p[1] }, dims, { attackDir })
          : { ok: false, reason: 'أحد طرفي التمريرة مش متتبَّع' };
        const type = cls.ok && cls.key ? 'key_pass' : cls.ok && cls.cross ? 'cross' : 'pass';
        out.push({
          type, t: cur.t, playerId: prev, team: fromTeam,
          x: from ? from[0] : null, y: from ? from[1] : null,
          conf: cls.ok ? cls.conf : clamp01(0.45 + (cur.dist != null ? (3 - Math.min(3, cur.dist)) / 6 : 0)),
          source: 'derived',
          pass: cls.ok ? cls : null,
          categories: cls.ok ? cls.categories : [],
          evidence: cls.ok
            ? `${cls.evidence} (من ${prev} إلى ${cur.id}، اتجاه الهجوم ${attackDir > 0 ? 'يمين' : 'شمال'})`
            : `انتقال الاستحواذ من ${prev} إلى ${cur.id} — ${cls.reason ?? 'التصنيف مش متاح'}`,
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

  // Shots and goals come from the ball path itself: a shot is a fast ball
  // towards the goal, a goal needs the ball to cross the line between the posts.
  // Neither is reported as fact - both arrive as candidates for the analyst.
  const ballFrames = (track.frames ?? []).filter(f => f.ball && f.ball[2] > 0.3);
  if (ballFrames.length > 1) {
    const teamOfPlayers = (track.players ?? []).map(pl => ({ id: pl.id, team: pl.team }));
    const shots = detectShots(track.frames ?? [], dims, { attackDir, players: teamOfPlayers });
    for (const sh of shots) {
      const near = nearestPlayer(track, { ball: [sh.x, sh.y] });
      out.push({ ...sh, playerId: near?.id ?? null, team: near ? teamOf[near.id] : null });
    }
    const g = detectGoals(track.frames ?? [], dims, { attackDir });
    if (g.ok && g.goal) {
      out.push({
        type: 'goal', t: g.t, playerId: null, team: null, x: null, y: g.y,
        conf: g.conf, source: 'derived', evidence: g.evidence,
      });
    }
  }
  // Dribbles and defensive actions are built on possession runs and on the
  // distance between the two players at the moment the ball changes hands.
  const teamPlayers = (track.players ?? []).map(pl => ({ id: pl.id, team: pl.team }));
  if (teamPlayers.length) {
    out.push(...detectDribbles(track.frames ?? [], dims, { attackDir, players: teamPlayers }));
    out.push(...detectDefensiveActions(track.frames ?? [], dims, { attackDir, players: teamPlayers }));
    out.push(...detectDuels(track.frames ?? [], dims, { attackDir, players: teamPlayers }));
    // Clearances and fouls were built but never called, so their candidates never
    // reached the review list. Both stay candidates: a 2D track cannot prove a foul.
    out.push(...detectClearances(track.frames ?? [], dims, { attackDir, players: teamPlayers }));
    out.push(...detectFoulCandidates(track.frames ?? [], dims, { attackDir, players: teamPlayers }));
  }

  // A pass only becomes a key pass when a shot by the same team follows it.
  const linked = linkChances(out, { window: 10 });
  if (linked.length) {
    const drop = new Set(linked.map(l => `${l.t}|${l.playerId}`));
    for (let i = out.length - 1; i >= 0; i--) {
      const e = out[i];
      if ((e.type === 'pass' || e.type === 'cross') && drop.has(`${e.t}|${e.playerId}`)) out.splice(i, 1);
    }
    out.push(...linked);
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
// unused — kept for future integration, see docs/DEAD-CODE-AUDIT.md
export function zonesOf(events, dims = { length: 105, width: 68 }) {
  const out = { def: 0, mid: 0, att: 0 };
  for (const e of events) if (Number.isFinite(e.x)) out[thirdOf(e.x, dims)]++;
  return out;
}
