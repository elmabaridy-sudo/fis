// Coach dashboard: one screen that answers "what do I have, what is missing, and what should
// I look at next" from the stored data. Every alert below is computed from what is actually in
// the database; when something has not been done yet the dashboard says so instead of showing a
// green tick. No sample numbers, no placeholder charts.

import * as db from './db.js';
import { state, setMatch } from './state.js';
import { $, $$, el, toast, fmt, km, dateFmt, timeFmt, kpi, empty } from './ui.js';
import { phaseReport } from './core/phases.js';

const dims = () => state.match?.pitch ?? { length: 105, width: 68 };

// Pure: takes everything it needs, returns the alert list. Tested without a DOM.
export function coachAlerts(d = {}) {
  const out = [];
  const push = (level, text, route) => out.push({ level, text, route });
  if (!d.match) { push('warn', 'لا توجد مباراة مختارة — اختر مباراة لتظهر بياناتها.', 'matches'); return out; }
  if (!d.video) push('warn', 'لا يوجد فيديو مرتبط بهذه المباراة. التحليل يبدأ باستيراد المقطع.', 'video');
  if (!d.calib) push('bad', 'لا توجد معايرة ملعب — أي رقم مكاني قبل المعايرة غير صالح.', 'video');
  else if (d.calib.rms != null && d.calib.rms > 3) push('warn', `خطأ المعايرة ${fmt(d.calib.rms, 2)} م — أعد رسم نقاط الملعب لتحسين الدقة.`, 'video');
  if (!d.track) push('warn', 'لا يوجد تتبع محفوظ. شغّل التتبع بعد المعايرة.', 'video');
  else if (d.pitchShare?.shareOutside != null && d.pitchShare.shareOutside > 15) {
    push('bad', `المعايرة تبدو غلط: ${d.pitchShare.shareOutside}% من مواضع التتبع (${d.pitchShare.outside} من ${d.pitchShare.total}) خارج حدود الملعب — الأرقام المكانية مش موثوقة، أعد رسم الأركان الأربعة.`, 'video');
  }
  else if (d.phases && d.phases.coverage != null && d.phases.coverage < 80) {
    push('warn', `الكرة كانت معروفة في ${d.phases.coverage}% فقط من الإطارات — الحيازة والتحولات قراءة جزئية.`, 'tactical');
  }
  const confirmed = (d.events ?? []).filter(e => e.status !== 'rejected');
  if (!confirmed.length) push('warn', 'لا توجد أحداث مؤكدة. سجّل الأحداث أو راجع المرشحين من التتبع.', 'events');
  const candidates = (d.summary?.candidates ?? 0);
  if (candidates > 0) push('info', `${candidates} حدث مرشح من التتبع ينتظر تأكيدك قبل احتسابه.`, 'events');
  const margin = d.physical?.team ? Math.max(...Object.values(d.physical.team).map(t => t.margin ?? 0)) : null;
  if (margin != null && margin > 25) push('warn', `هامش خطأ القياس البدني ${margin}% — الأرقام البدنية تقديرية ولا تُبنى عليها قرارات حمل.`, 'physical');
  const unlinked = (d.players ?? []).filter(p => !p.trackId).length;
  if (d.players?.length && unlinked === d.players.length) push('info', 'لا يوجد لاعب مرتبط بمسار تتبع — الأرقام الفردية لن تُنسب لأسماء.', 'players');
  if (!d.reports?.length) push('info', 'لم يُبنَ تقرير لهذه المباراة بعد.', 'reports');
  return out;
}

export const coach = {
  title: 'لوحة المدرب',
  async render() {
    const matches = (await db.all('matches')).sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
    const teams = await db.all('teams');
    const players = await db.all('players');
    const reports = state.matchId ? await db.byIndex('reports', 'matchId', state.matchId) : [];
    const notes = state.matchId ? await db.byIndex('notes', 'matchId', state.matchId) : [];
    const ph = state.track ? phaseReport(state.track, dims()) : null;
    const alerts = coachAlerts({
      match: state.match, video: state.video, calib: state.calib, track: state.track,
      players: state.players, events: state.events, summary: state.summary,
      physical: state.physical, phases: ph, reports, pitchShare: state.pitchShare,
    });

    // per-match counts, only for the matches shown (the local DB is small by design)
    const recent = matches.slice(0, 8);
    const rows = [];
    for (const m of recent) {
      const evs = await db.byIndex('events', 'matchId', m.id);
      const trs = await db.byIndex('tracks', 'matchId', m.id);
      rows.push({
        m,
        events: evs.filter(e => e.status !== 'rejected').length,
        track: trs.length > 0,
      });
    }

    const confirmed = state.events.filter(e => e.status !== 'rejected').length;
    const dist = state.physical?.team
      ? Math.max(0, ...Object.values(state.physical.team).map(t => t.distance ?? 0))
      : null;

    const badge = a => `<span class="badge ${a.level === 'bad' ? 'bad' : a.level === 'warn' ? 'warn' : 'blue'}">${a.level === 'bad' ? 'مانع' : a.level === 'warn' ? 'ناقص' : 'ملاحظة'}</span>`;

    return `
      <div class="between"><h2>لوحة المدرب</h2>
        <div class="row">
          <button class="btn small ghost" data-go="matches">المباريات</button>
          <button class="btn small ghost" data-go="video">تحليل الفيديو</button>
          <button class="btn small ghost" data-go="tactical">التكتيك</button>
          <button class="btn small ghost" data-go="reports">التقارير</button>
        </div></div>
      <p class="muted small" style="margin-top:6px">كل ما هنا محسوب من بيانات هذا الجهاز. التنبيهات بتقول إيه الناقص فعلًا، مش بتفترض إن الشغل خلص.</p>

      <div class="grid g4" style="margin-top:12px">
        ${kpi('المباريات', matches.length, `${teams.length} فريق · ${players.length} لاعب`)}
        ${kpi('أحداث مؤكدة', state.match ? confirmed : '—', state.match ? `${state.summary?.candidates ?? 0} مرشح بانتظار المراجعة` : 'اختر مباراة')}
        ${kpi('تغطية التتبع', ph ? ph.coverage + '%' : '—', state.track ? `${state.track.frames?.length ?? 0} إطار` : 'لا يوجد تتبع')}
        ${kpi('أطول مسافة لاعب', dist != null ? km(dist) + ' كم' : '—', state.physical ? 'هامش ' + (Object.values(state.physical.team)[0]?.margin ?? '—') + '%' : 'لا توجد بيانات بدنية')}
      </div>

      <div class="card" style="margin-top:12px">
        <h3>التنبيهات (${alerts.length})</h3>
        ${alerts.length ? `<ul class="small" style="line-height:2;padding-right:16px;margin-top:6px">
          ${alerts.map(a => `<li>${badge(a)} ${a.text} ${a.route ? `<a href="#/${a.route}" class="small">اذهب</a>` : ''}</li>`).join('')}
        </ul>` : '<p class="muted small" style="margin-top:6px">لا تنبيهات: المباراة مكتملة البيانات الأساسية.</p>'}
      </div>

      <div class="card" style="margin-top:12px">
        <h3>جلسات التحليل</h3>
        ${rows.length ? `<table style="margin-top:8px"><thead><tr><th>المباراة</th><th>التاريخ</th><th>أحداث</th><th>تتبع</th><th></th></tr></thead><tbody>
          ${rows.map(r => `<tr>
            <td>${r.m.home ?? '—'} × ${r.m.away ?? '—'}</td>
            <td>${dateFmt(r.m.date)}</td>
            <td>${r.events}</td>
            <td>${r.track ? 'محفوظ' : 'لا'}</td>
            <td>${r.m.id === state.matchId ? '<span class="badge blue">الحالية</span>' : `<button class="pill" data-open="${r.m.id}" style="cursor:pointer">افتح</button>`}</td>
          </tr>`).join('')}
        </tbody></table>` : empty('لا توجد مباريات بعد.', '<button class="btn" data-go="matches">أضف مباراة</button>')}
      </div>

      <div class="card" style="margin-top:12px">
        <h3>ملاحظات فنية</h3>
        ${state.match ? `
          <div class="row" style="margin-top:8px">
            <input id="noteText" placeholder="ملاحظة للمدرب على هذه المباراة…" style="flex:1">
            <input id="noteMin" type="number" min="0" step="0.1" placeholder="دقيقة" style="width:90px">
            <button class="btn small" id="noteAdd">أضف</button>
          </div>
          <div id="noteList" style="margin-top:8px">
            ${notes.length ? notes.sort((a, b) => (a.minute ?? 0) - (b.minute ?? 0)).map(n => `<div class="between" style="border-top:1px solid var(--line);padding:6px 0">
              <span class="small">${n.minute != null ? `<a href="#/video?t=${Math.round(n.minute * 60)}">${timeFmt(n.minute * 60)}</a> · ` : ''}${n.text}</span>
              <button class="pill" data-del="${n.id}" style="cursor:pointer">حذف</button>
            </div>`).join('') : '<p class="muted small">لا ملاحظات بعد.</p>'}
          </div>` : '<p class="muted small" style="margin-top:6px">اختر مباراة لإضافة ملاحظات.</p>'}
      </div>`;
  },

  mount(root) {
    $$('[data-go]', root).forEach(b => b.addEventListener('click', () => { location.hash = '#/' + b.dataset.go; }));
    $$('[data-open]', root).forEach(b => b.addEventListener('click', async () => {
      await setMatch(b.dataset.open);
      location.hash = '#/coach';
      location.reload();
    }));
    $('#noteAdd', root)?.addEventListener('click', async () => {
      const text = $('#noteText', root).value.trim();
      if (!text) { toast('اكتب نص الملاحظة', 'warn'); return; }
      const minute = Number($('#noteMin', root).value);
      await db.put('notes', {
        id: db.uid('note'),
        matchId: state.matchId,
        text,
        minute: Number.isFinite(minute) && minute > 0 ? minute : null,
        createdAt: new Date().toISOString(),
      });
      toast('أُضيفت الملاحظة', 'ok');
      location.reload();
    });
    $$('[data-del]', root).forEach(b => b.addEventListener('click', async () => {
      await db.del('notes', b.dataset.del);
      location.reload();
    }));
  },
};
