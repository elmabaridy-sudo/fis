// FIS AI Football Analyst.
//
// What this is: a deterministic analysis engine over the club's own stored
// match data. Every sentence it produces is computed from the match record and
// every answer carries the numbers (and event ids) behind it. What it is NOT:
// a language model. It does not invent a fact it cannot compute - when the data
// is missing it says so and names the missing input.

import { percentile, mean } from './core/math.js';
import { EVENT_TYPES } from './events.js';

const r1 = v => Math.round(v * 10) / 10;
const mmss = t => { const m = Math.floor((t ?? 0) / 60), sec = Math.floor((t ?? 0) % 60); return `${m}:${String(sec).padStart(2, '0')}`; };

// ---------- player rating ----------
// Weights are explicit so a coach can see why a number came out where it did.
export const RATING_WEIGHTS = {
  passing: 0.22, attacking: 0.22, defending: 0.18, retention: 0.13, physical: 0.15, discipline: 0.10,
};

export function ratePlayer({ events, physical, minutes = 90 }) {
  const reasons = [];
  const missing = [];
  const by = {};
  for (const e of events) by[e.type] = (by[e.type] ?? 0) + 1;
  const passes = (by.pass ?? 0) + (by.pass_fail ?? 0);
  const parts = {};

  if (passes >= 5) {
    const acc = (by.pass ?? 0) / passes;
    parts.passing = Math.min(10, acc * 10) * 0.7 + Math.min(1, passes / 40) * 3;
    reasons.push(`دقة التمرير ${Math.round(acc * 100)}% من ${passes} تمريرة`);
  } else { missing.push('عدد تمريرات كافٍ (5 على الأقل)'); }

  const attActions = (by.goal ?? 0) * 6 + (by.shot_on ?? 0) * 2 + (by.shot ?? 0) * 1 + (by.key_pass ?? 0) * 1.5 + (by.cross ?? 0) * 0.5 + (by.dribble ?? 0) * 0.6;
  if (attActions > 0) { parts.attacking = Math.min(10, attActions); reasons.push(`مساهمة هجومية: ${by.goal ?? 0} هدف، ${by.shot_on ?? 0} على المرمى، ${by.key_pass ?? 0} تمريرة مفتاحية`); }
  else missing.push('أحداث هجومية مسجلة (تسديد/مفتاحية/هدف)');

  const defActions = (by.recovery ?? 0) * 0.7 + (by.interception ?? 0) * 1.2 + (by.tackle ?? 0) * 1.0 + (by.aerial ?? 0) * 0.8 + (by.clearance ?? 0) * 0.5 + (by.block ?? 0) * 1.2;
  if (defActions > 0) { parts.defending = Math.min(10, defActions); reasons.push(`عمل دفاعي: ${by.recovery ?? 0} استعادة، ${by.interception ?? 0} اعتراض، ${by.tackle ?? 0} التحام`); }
  else missing.push('أحداث دفاعية مسجلة');

  const losses = by.loss ?? 0;
  if (passes >= 5 || losses > 0) {
    parts.retention = Math.max(0, 10 - losses * 0.8);
    if (losses) reasons.push(`فقدان الكرة ${losses} مرة`);
  }

  if (physical && physical.distance > 0) {
    const km = physical.distance / 1000;
    const norm = Math.min(10, (km / 10) * 6 + Math.min(4, physical.sprints / 4));
    parts.physical = norm;
    reasons.push(`مسافة ${r1(km)} كم، ${physical.sprints} انطلاق، أقصى سرعة ${r1(physical.maxSpeed)} كم/س`);
  } else missing.push('بيانات تتبع بدني لهذا اللاعب');

  const cards = (by.foul ?? 0);
  const duels = (by.tackle ?? 0) + (by.aerial ?? 0) + (by.foul ?? 0);
  if (duels > 0) { parts.discipline = Math.max(0, 10 - cards * 1.5); if (cards) reasons.push(`أخطاء مرتكبة ${cards}`); }

  const avail = Object.entries(parts).filter(([, v]) => Number.isFinite(v));
  const substantive = avail.filter(([k]) => ['passing', 'attacking', 'defending', 'physical'].includes(k));
  if (!avail.length || substantive.length === 0) {
    return { ok: false, rating: null, reasons, missing, note: 'لا توجد بيانات كافية للتقييم: يحتاج اللاعب تمريرات أو أفعالًا هجومية/دفاعية أو بيانات تتبع' };
  }

  const wsum = avail.reduce((s, [k]) => s + RATING_WEIGHTS[k], 0);
  const raw = avail.reduce((s, [k, v]) => s + v * RATING_WEIGHTS[k], 0) / wsum;
  const completeness = Math.round((avail.length / Object.keys(RATING_WEIGHTS).length) * 100);
  // Shrink toward neutral 5 when few indicator groups exist, so two numbers
  // cannot produce a 9/10.
  const score = 5 + (raw - 5) * Math.min(1, completeness / 60);
  return {
    ok: true, rating: Math.round(score * 10) / 10, reasons, missing,
    completeness,
    note: completeness < 60 ? 'التقييم مبني على جزء من المؤشرات فقط' : null,
  };
}

// ---------- question answering ----------
// Arabic text normalisation so 'فقدًا' matches 'فقدان' and 'أفضل' matches 'افضل'.
export function normAr(s = '') {
  return s
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[ؤئ]/g, 'ء').replace(/\s+/g, ' ')
    .trim();
}

const INTENTS = [
  { id: 'best', words: ['أفضل لاعب', 'احسن لاعب', 'أحسن لاعب', 'best player', 'أفضل لاعبين'] },
  { id: 'losses', words: ['فقد', 'خساره الكره', 'خسارة الكرة', 'خسارة الكره', 'يفقد'] },
  { id: 'weakness', words: ['نقاط الضعف', 'ضعف', 'مشكلة', 'مشاكل'] },
  { id: 'physical', words: ['بدني', 'مسافة', 'أكثر نشاط', 'جري', 'سرعة', 'لياقة'] },
  { id: 'pressing', words: ['الضغط', 'ضغط'] },
  { id: 'halves', words: ['الشوط', 'شوطين', 'الشوطين'] },
  { id: 'spaces', words: ['المساحات', 'مساحة', 'مناطق', 'خرائط', 'خريطة'] },
  { id: 'compare', words: ['مقارنة', 'قارن', 'الفرق بين'] },
  { id: 'opponent', words: ['الخصم', 'المنافس', 'الخصوم'] },
  { id: 'improve', words: ['تحسين', 'تطوير', 'تغييرات', 'تعديل', 'كيف'] },
  { id: 'setpiece', words: ['ثابتة', 'ركنيات', 'ركنية', 'حرة', 'جزاء'] },
  { id: 'phases', words: ['مراحل', 'تحول', 'تحولات', 'حيازة', 'استحواذ', 'كرة ثانية', 'كرات ثانية'] },
  { id: 'summary', words: ['ملخص', 'تقرير', 'تقييم عام', 'المباراة'] },
];

export function answer(question, ctx) {
  const q = (question || '').trim();
  if (!q) return { text: 'اكتب سؤالك عن المباراة.', evidence: [], ok: false };
  const nq = normAr(q);
  const intent = INTENTS.find(i => i.words.some(w => nq.includes(normAr(w))))?.id ?? 'summary';
  const A = ANSWERS[intent] ?? ANSWERS.summary;
  return A(ctx, q);
}

const need = (msg, missing) => ({ text: msg, evidence: [], ok: false, missing });

const ANSWERS = {
  phases(ctx) {
    const { phases: pr, match } = ctx;
    if (!match) return need('اختر مباراة أولًا.', ['مباراة']);
    if (!pr) return need('لا يوجد تتبع محفوظ لهذه المباراة، ومراحل اللعب تُحسب من التتبع فقط.', ['تتبع محفوظ', 'معايرة ملعب']);
    if (!pr.phases.length) return need(`لم أستطع قراءة الحيازة من التتبع (تغطية ${pr.coverage}%). راجع معايرة الملعب وجودة تتبع الكرة.`, ['تتبع كرة أوضح']);
    const ev = [];
    let text = 'مراحل اللعب من التتبع:\n';
    for (const p of pr.phases.slice(0, 8)) {
      const team = p.team === 'A' ? 'فريقنا' : p.team === 'B' ? 'الخصم' : 'غير محدد';
      text += `• ${mmss(p.start)} — ${team}، ${p.seconds} ث، الثلث ${({ defensive: 'الدفاعي', middle: 'الأوسط', final: 'الهجومي' })[p.third] ?? '—'}\n`;
      ev.push({ label: team + ' من', value: mmss(p.start), t: p.start });
    }
    if (pr.transitionCount) {
      text += `التحولات: ${pr.transitionCount} (فريقنا ${pr.wonByUs} · الخصم ${pr.wonByThem}).\n`;
      for (const t of pr.transitions.slice(0, 6)) {
        ev.push({ label: `تحول إلى ${t.to === 'A' ? 'فريقنا' : 'الخصم'}`, value: mmss(t.t), t: t.t });
      }
    }
    if (pr.unconfirmedChanges) text += `${pr.unconfirmedChanges} تغيير ملكية لم يُحتسب تحولًا: الفريق لم يحتفظ بالكرة ثانيتين.\n`;
    if (pr.secondBallCount) text += `كرات ثانية: ${pr.secondBallCount} (فريقنا ${pr.secondBallsWon}) — قراءة من التتبع وليست مبارزة هوائية مؤكدة.\n`;
    return { text, evidence: ev, ok: true, caveat: `الحيازة محسوبة من الإطارات التي كانت فيها الكرة معروفة (${pr.coverage}%).` };
  },

  summary(ctx) {
    const { match, summary, physical, shape } = ctx;
    if (!match) return need('اختر مباراة أولًا.', ['مباراة']);
    if (!summary?.total && !physical?.perPlayer) return need('لا توجد بيانات كافية لهذه المباراة بعد. سجّل أحداثًا أو حلّل الفيديو أولًا.', ['أحداث مسجلة أو تتبع']);
    const ev = [];
    let text = `ملخص ${match.home} ضد ${match.away}:\n`;
    if (summary?.total) {
      text += `• ${summary.total} حدث مؤكد، منها ${summary.passes ?? (summary.byType?.pass ?? 0)} تمريرة ناجحة و${summary.shots ?? 0} تسديدة و${summary.goals ?? 0} هدف.\n`;
      ev.push({ label: 'إجمالي الأحداث', value: summary.total });
      if (summary.passAccuracy != null) { text += `• دقة التمرير ${summary.passAccuracy}%.\n`; ev.push({ label: 'دقة التمرير', value: summary.passAccuracy + '%' }); }
    }
    if (physical?.perPlayer && Object.keys(physical.perPlayer).length) {
      const ds = Object.values(physical.perPlayer).map(p => p.distance).filter(d => d > 0);
      if (ds.length) { text += `• متوسط المسافة للاعب المتتبع ${r1(mean(ds) / 1000)} كم (${ds.length} لاعب).\n`; ev.push({ label: 'متوسط المسافة', value: r1(mean(ds) / 1000) + ' كم' }); }
    }
    if (shape?.ok) { text += `• التشكيل التقديري ${shape.shape} بارتفاع كتلة ${shape.blockHeight}% من الملعب.\n`; ev.push({ label: 'التشكيل', value: shape.shape }); }
    if (summary?.candidates) text += `• ${summary.candidates} حدث مرشح من التتبع يحتاج تأكيدك قبل احتسابه.\n`;
    return { text, evidence: ev, ok: true };
  },

  best(ctx) {
    const { players, events, physical } = ctx;
    if (!players?.length) return need('لا يوجد لاعبون مسجلون.', ['لاعبون']);
    const scored = players.map(p => {
      const evs = events.filter(e => e.playerId === p.id && e.status !== 'rejected');
      const ph = physical?.perPlayer?.[p.trackId] ?? null;
      return { p, evs, r: ratePlayer({ events: evs, physical: ph }) };
    }).filter(x => x.r.ok);
    if (!scored.length) return need('لا توجد أحداث أو بيانات بدنية مرتبطة بلاعبين لتقييمهم. اربط اللاعبين بالتتبع وسجّل أحداثًا.', ['أحداث مرتبطة بلاعبين', 'تتبع مرتبط بالملفات']);
    scored.sort((a, b) => b.r.rating - a.r.rating);
    const top = scored.slice(0, 3);
    const text = 'الأعلى تقييمًا حسب البيانات المسجلة:\n' + top.map((x, i) =>
      `${i + 1}) ${x.p.name} — ${x.r.rating}/10 (${x.r.completeness}% من المؤشرات متوفرة): ${x.r.reasons.slice(0, 3).join('، ')}`).join('\n');
    return { text, evidence: top.map(x => ({ label: x.p.name, value: x.r.rating + '/10', ref: x.p.id })), ok: true, caveat: 'التقييم محسوب من الأحداث المؤكدة والبيانات البدنية فقط.' };
  },

  losses(ctx) {
    const { players, events } = ctx;
    const counts = players.map(p => ({ p, n: events.filter(e => e.playerId === p.id && e.type === 'loss' && e.status !== 'rejected').length }))
      .filter(x => x.n > 0).sort((a, b) => b.n - a.n);
    if (!counts.length) return need('لا توجد أحداث "فقدان كرة" مسجلة. سجّلها أثناء المراجعة أو فعّل استخراج المرشحين من التتبع.', ['أحداث فقدان الكرة']);
    const text = 'الأكثر فقدانًا للكرة:\n' + counts.slice(0, 5).map(x => `• ${x.p.name}: ${x.n} مرة`).join('\n');
    return { text, evidence: counts.slice(0, 5).map(x => ({ label: x.p.name, value: x.n, ref: x.p.id })), ok: true };
  },

  weakness(ctx) {
    const { summary, physical, occupancy, shape, events } = ctx;
    const out = [], ev = [];
    if (!summary?.total && !physical?.perPlayer) return need('لا توجد بيانات كافية لتحديد نقاط الضعف.', ['أحداث', 'تتبع']);
    if (summary?.passAccuracy != null && summary.passAccuracy < 75) { out.push(`دقة التمرير ${summary.passAccuracy}% — أقل من مستوى مقبول (75%).`); ev.push({ label: 'دقة التمرير', value: summary.passAccuracy + '%' }); }
    const fails = summary?.byType?.pass_fail ?? 0;
    if (fails >= 8) { out.push(`${fails} تمريرة خاطئة مسجلة — راجع مناطق الفقدان.`); ev.push({ label: 'تمريرات خاطئة', value: fails }); }
    const defThird = events.filter(e => e.type === 'loss' && e.x != null && e.x < 35).length;
    if (defThird >= 3) { out.push(`${defThird} فقدان للكرة في الثلث الدفاعي — خطر مباشر على المرمى.`); ev.push({ label: 'فقدان في الثلث الدفاعي', value: defThird }); }
    if (occupancy && occupancy.coveragePct < 45) { out.push(`تغطية المساحات ${occupancy.coveragePct}% فقط من خلايا الملعب — انتشار محدود.`); ev.push({ label: 'تغطية المساحات', value: occupancy.coveragePct + '%' }); }
    if (shape?.ok && shape.gaps && Math.max(...shape.gaps) > 20) { out.push(`المسافة بين الخطوط ${Math.max(...shape.gaps)} م — خطوط متباعدة تسهّل اللعب بينها.`); ev.push({ label: 'أكبر فراغ بين خطوط', value: Math.max(...shape.gaps) + ' م' }); }
    if (physical?.team) {
      const tm = Object.values(physical.team)[0];
      if (tm && tm.margin > 22) { out.push(`هامش خطأ القياس البدني ${tm.margin}% — الأرقام البدنية هنا تقديرية ولا تُبنى عليها قرارات حمل.`); ev.push({ label: 'هامش الخطأ البدني', value: tm.margin + '%' }); }
    }
    if (!out.length) return { text: 'لم أجد ضعفًا واضحًا في المؤشرات المتوفرة. البيانات لا تدعم استنتاجًا سلبيًا الآن.', evidence: ev, ok: true };
    return { text: 'نقاط الضعف المستخلصة من البيانات:\n' + out.map(s => '• ' + s).join('\n'), evidence: ev, ok: true };
  },

  physical(ctx) {
    const { players, physical } = ctx;
    const pp = physical?.perPlayer;
    if (!pp || !Object.keys(pp).length) return need('لا توجد بيانات تتبع بدني لهذه المباراة. حلّل فيديو واربط اللاعبين أولًا.', ['تتبع فيديو', 'معايرة ملعب']);
    const rows = Object.entries(pp).map(([tid, v]) => ({ tid, v, name: players.find(p => p.trackId === tid)?.name ?? v.label }))
      .filter(x => x.v.distance > 0).sort((a, b) => b.v.distance - a.v.distance);
    if (!rows.length) return need('لا توجد مسافات محسوبة.', ['تتبع صالح']);
    const text = 'الترتيب البدني (مسافة — انطلاقات — أقصى سرعة):\n' + rows.slice(0, 6).map(x =>
      `• ${x.name}: ${r1(x.v.distance / 1000)} كم — ${x.v.sprints} انطلاق — ${x.v.maxSpeed} كم/س (هامش خطأ ±${x.v.marginPct}%)`).join('\n');
    return { text, evidence: rows.slice(0, 6).map(x => ({ label: x.name, value: r1(x.v.distance / 1000) + ' كم', ref: x.tid })), ok: true, caveat: 'الأرقام من كاميرا واحدة بعد معايرة الملعب؛ هامش الخطأ مذكور لكل لاعب.' };
  },

  pressing(ctx) {
    const { pressing } = ctx;
    if (!pressing?.ok) return need('لا توجد تغييرات استحواذ كافية لحساب الضغط. تحتاج تتبع كرة + لاعبين.', ['تتبع الكرة', 'معايرة']);
    return {
      text: `الضغط: ${pressing.label}. متوسط مكان استعادة الكرة عند ${pressing.avgRecoveryX} م من خط المرمى.\n• ثلث هجومي ${pressing.highPct}% · أوسط ${pressing.midPct}% · دفاعي ${pressing.lowPct}% (من ${pressing.events} استعادة).`,
      evidence: [{ label: 'استعادات في الثلث الهجومي', value: pressing.highPct + '%' }, { label: 'متوسط ارتفاع الاستعادة', value: pressing.avgRecoveryX + ' م' }],
      ok: true,
    };
  },

  halves(ctx) {
    const { physical, match } = ctx;
    const pp = physical?.perPlayer;
    if (!pp || !Object.keys(pp).length) return need('لا توجد بيانات تتبع لمقارنة الشوطين.', ['تتبع فيديو']);
    const first = [], second = [];
    for (const v of Object.values(pp)) {
      if (!v.halves) continue;
      first.push(v.halves.first.distance); second.push(v.halves.second.distance);
    }
    if (!first.length) return need('لم يُحدَّد وقت نهاية الشوط الأول. اضبطه في إعدادات المباراة.', ['وقت نهاية الشوط الأول']);
    const f = mean(first), s = mean(second);
    const drop = f > 0 ? Math.round(((f - s) / f) * 1000) / 10 : 0;
    return {
      text: `مقارنة الشوطين (متوسط اللاعب المتتبع):\n• الشوط الأول: ${r1(f / 1000)} كم\n• الشوط الثاني: ${r1(s / 1000)} كم\n• التغير: ${drop > 0 ? 'انخفاض' : 'ارتفاع'} ${Math.abs(drop)}%`,
      evidence: [{ label: 'الشوط الأول', value: r1(f / 1000) + ' كم' }, { label: 'الشوط الثاني', value: r1(s / 1000) + ' كم' }],
      ok: true,
    };
  },

  spaces(ctx) {
    const { occupancy, heat } = ctx;
    if (!occupancy) return need('لا توجد خرائط محسوبة بعد. حلّل فيديو لبناء خريطة الاحتلال.', ['تتبع', 'خريطة']);
    return {
      text: `احتلال المساحات: ${occupancy.coveragePct}% من خلايا الملعب (${occupancy.cellsUsed} من ${occupancy.cellsTotal}).\n• التوزيع بين الثلث الدفاعي/الأوسط/الهجومي: ${occupancy.third.def}% / ${occupancy.third.mid}% / ${occupancy.third.att}%\n• القنوات (يسار→يمين): ${occupancy.channels.join('% / ')}%`,
      evidence: [{ label: 'تغطية المساحة', value: occupancy.coveragePct + '%' }, { label: 'الثلث الهجومي', value: occupancy.third.att + '%' }],
      ok: true,
    };
  },

  compare(ctx, q) {
    const { players } = ctx;
    if (!players || players.length < 2) return need('تحتاج لاعبين مسجلين للمقارنة.', ['لاعبان']);
    const named = players.filter(p => q.includes(p.name));
    if (named.length < 2) return need(`اذكر اسمي اللاعبين المطلوب مقارنتهما. المتاح: ${players.map(p => p.name).slice(0, 8).join('، ')}.`, ['اسما اللاعبين']);
    const [a, b] = named;
    const ra = ratePlayer({ events: ctx.events.filter(e => e.playerId === a.id), physical: ctx.physical?.perPlayer?.[a.trackId] });
    const rb = ratePlayer({ events: ctx.events.filter(e => e.playerId === b.id), physical: ctx.physical?.perPlayer?.[b.trackId] });
    if (!ra.ok || !rb.ok) return need('أحد اللاعبين لا يملك بيانات كافية للمقارنة.', ['بيانات اللاعبين']);
    return {
      text: `${a.name}: ${ra.rating}/10 — ${b.name}: ${rb.rating}/10.\n${a.name}: ${ra.reasons.join('، ')}\n${b.name}: ${rb.reasons.join('، ')}`,
      evidence: [{ label: a.name, value: ra.rating + '/10', ref: a.id }, { label: b.name, value: rb.rating + '/10', ref: b.id }],
      ok: true,
    };
  },

  opponent(ctx) {
    const { summary, events, teamKey } = ctx;
    if (!summary?.total) return need('لا توجد أحداث مسجلة لتحليل الخصم.', ['أحداث']);
    const other = Object.keys(summary.byTeam ?? {}).find(t => t !== teamKey);
    if (!other) return need('الأحداث غير موزعة على فريقين بعد. حدد فريق كل حدث.', ['توزيع الأحداث على الفريقين']);
    const opp = events.filter(e => e.team === other && e.status !== 'rejected');
    const by = {};
    for (const e of opp) by[e.type] = (by[e.type] ?? 0) + 1;
    const list = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 5);
    return {
      text: `أبرز أفعال الخصم (${opp.length} حدث):\n` + list.map(([t, n]) => `• ${EVENT_TYPES[t]?.name ?? t}: ${n}`).join('\n'),
      evidence: list.map(([t, n]) => ({ label: EVENT_TYPES[t]?.name ?? t, value: n })),
      ok: true,
    };
  },

  improve(ctx) {
    const { summary, occupancy, shape, pressing } = ctx;
    const tips = [], ev = [];
    if (summary?.passAccuracy != null && summary.passAccuracy < 75) { tips.push('ارفع دقة التمرير: تدريب على التمرير تحت الضغط في مساحات ضيقة، لأن الدقة الحالية ' + summary.passAccuracy + '%.'); }
    if (occupancy && occupancy.third.def > 55) { tips.push('الفريق يقضي وقتًا طويلًا في ثلثه الدفاعي — راجع بناء اللعب وتمركز الوسط لرفع الكتلة.'); }
    if (occupancy && occupancy.channels && Math.max(...occupancy.channels) > 35) { tips.push('اللعب متركز في قناة واحدة — درّب على تحويل اللعب للقناة البعيدة.'); }
    if (shape?.ok && shape.gaps && Math.max(...shape.gaps) > 20) { tips.push('قلّص المسافة بين الخطوط إلى أقل من 20 م لتقليل المساحة بين الدفاع والوسط.'); }
    if (pressing?.ok && pressing.lowPct > 50) { tips.push('الاستعادة تحدث في الثلث الدفاعي غالبًا — جرّب رفع خط الضغط 5-10 أمتار.'); }
    if (!tips.length) return need('البيانات الحالية لا تكفي لاقتراح تعديل محدد. سجّل أحداثًا أكثر أو حلّل فيديو كاملًا.', ['بيانات أوضح']);
    return { text: 'توصيات مبنية على البيانات:\n' + tips.map(t => '• ' + t).join('\n'), evidence: ev, ok: true };
  },

  setpiece(ctx) {
    const { events } = ctx;
    const sp = events.filter(e => ['corner', 'free_kick', 'penalty', 'throw_in'].includes(e.type) && e.status !== 'rejected');
    if (!sp.length) return need('لا توجد كرات ثابتة مسجلة في هذه المباراة.', ['أحداث كرات ثابتة']);
    const by = {};
    for (const e of sp) by[e.type] = (by[e.type] ?? 0) + 1;
    const goalsFromSp = events.filter(e => e.type === 'goal' && e.fromSetPiece).length;
    return {
      text: `الكرات الثابتة: ${sp.length} حالة.\n` + Object.entries(by).map(([t, n]) => `• ${EVENT_TYPES[t]?.name}: ${n}`).join('\n') + `\n• أهداف من كرات ثابتة: ${goalsFromSp}`,
      evidence: Object.entries(by).map(([t, n]) => ({ label: EVENT_TYPES[t]?.name, value: n })),
      ok: true,
    };
  },
};

export const SAMPLE_QUESTIONS = [
  'ما أكبر نقاط ضعف الفريق؟',
  'من أكثر اللاعبين فقدًا للكرة؟',
  'ما أفضل لاعب في المباراة؟',
  'ما المناطق التي لم يغطها الفريق؟',
  'ما جودة الضغط؟',
  'ما الفرق بين الشوطين؟',
  'من الأكثر نشاطًا بدنيًا؟',
  'كيف يمكن تحسين الخروج بالكرة؟',
  'ما مراحل اللعب والتحولات؟',
];
