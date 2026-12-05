// Reporting engine: builds a report object from stored match data, renders it
// as Arabic RTL HTML (printable to PDF from Chrome), and exports CSV / JSON.
// Every number in a report comes from the database - nothing is typed in.

import { EVENT_TYPES } from './events.js';
import { ratePlayer } from './analyst.js';
import { BANDS } from './core/metrics.js';

const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? '—' : (Math.round(v * 10 ** d) / 10 ** d).toLocaleString('en-US'));
const pct = v => (v == null ? '—' : fmt(v, 1) + '%');

export function buildReport({ match, team, players, events, physical, shape, occupancy, summary, pressing, calib }) {
  const confirmed = events.filter(e => e.status === 'confirmed');
  const candidates = events.filter(e => e.status === 'candidate');
  const rows = players.map(p => {
    const evs = confirmed.filter(e => e.playerId === p.id);
    const ph = physical?.perPlayer?.[p.trackId] ?? null;
    return { player: p, events: evs.length, rating: ratePlayer({ events: evs, physical: ph }), physical: ph };
  }).sort((a, b) => (b.rating.rating ?? -1) - (a.rating.rating ?? -1));

  return {
    generatedAt: new Date().toISOString(),
    match, team, players, rows, events: confirmed, candidates, physical, shape, occupancy, summary, pressing, calib,
    provenance: {
      eventsSource: 'أحداث مؤكدة يدويًا من المحلل على الفيديو',
      physicalSource: calib ? `إحداثيات ملعب بعد معايرة (خطأ ${fmt(calib.rms, 2)} م)` : 'لا توجد معايرة مسجلة',
      candidatesNote: candidates.length ? `${candidates.length} حدثًا مرشحًا من التتبع لم يُحتسب في الأرقام` : null,
    },
  };
}

export function reportHTML(r) {
  const { match, team, rows, summary, physical, shape, occupancy, pressing, calib, provenance } = r;
  const date = match?.date ? new Date(match.date).toLocaleDateString('ar-EG') : '—';
  const teamStats = physical?.team ? Object.entries(physical.team)[0] : null;

  const playerRows = rows.map(({ player, events, rating, physical: ph }) => `
    <tr>
      <td>${esc(player.name)}</td><td>${esc(player.position ?? '—')}</td>
      <td>${rating.ok ? fmt(rating.rating, 1) : '—'}</td>
      <td>${events}</td>
      <td>${ph ? fmt(ph.distance / 1000, 2) : '—'}</td>
      <td>${ph ? fmt(ph.maxSpeed, 1) : '—'}</td>
      <td>${ph ? ph.sprints : '—'}</td>
      <td>${ph ? '±' + ph.marginPct + '%' : '—'}</td>
      <td>${rating.ok ? esc(rating.reasons.slice(0, 2).join(' · ')) : esc(rating.note ?? 'بيانات غير كافية')}</td>
    </tr>`).join('');

  const eventRows = r.events.slice(0, 200).map(e => `
    <tr><td>${timeFmt(e.t)}</td><td>${esc(EVENT_TYPES[e.type]?.name ?? e.type)}</td>
    <td>${esc(r.players.find(p => p.id === e.playerId)?.name ?? '—')}</td>
    <td>${esc(e.team ?? '—')}</td><td>${e.x != null ? fmt(e.x) + ' م' : '—'}</td>
    <td>${e.source === 'derived' ? 'مستخرج' : 'يدوي'}</td></tr>`).join('');

  const bandRows = Object.entries(BANDS).map(([id, b]) => {
    const vals = Object.values(physical?.perPlayer ?? {}).map(p => p.distanceByBand?.[id] ?? 0);
    const avg = vals.length ? vals.reduce((a, c) => a + c, 0) / vals.length : 0;
    return `<tr><td>${b.name}</td><td>${fmt(avg)} م</td></tr>`;
  }).join('');

  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<title>تقرير FIS — ${esc(match?.home ?? '')} × ${esc(match?.away ?? '')}</title>
<style>
  body{font-family:"Segoe UI",Tahoma,sans-serif;background:#fff;color:#111;padding:24px;max-width:1000px;margin:auto;direction:rtl}
  h1{font-size:22px;margin:0 0 4px} h2{font-size:16px;margin:22px 0 8px;border-bottom:2px solid #0b6;padding-bottom:4px}
  .meta{color:#555;font-size:12px;margin-bottom:16px}
  table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:10px}
  th,td{border:1px solid #ddd;padding:6px;text-align:right} th{background:#f3f5f4}
  .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:8px 0}
  .kpi{border:1px solid #ddd;border-radius:8px;padding:8px} .kpi b{display:block;font-size:18px;color:#0a7a4a}
  .note{background:#fff8e1;border:1px solid #f0d48a;padding:10px;border-radius:8px;font-size:12px;margin-top:12px}
  .muted{color:#666;font-size:11px}
  @media print{body{padding:0} .noprint{display:none}}
</style></head><body>
<h1>FIS — تقرير تحليل المباراة</h1>
<div class="meta">${esc(match?.home ?? '—')} × ${esc(match?.away ?? '—')} · ${date} · ${esc(match?.competition ?? '')} · ${esc(team?.name ?? '')}</div>
<div class="grid">
  <div class="kpi"><span class="muted">أحداث مؤكدة</span><b>${summary?.total ?? 0}</b></div>
  <div class="kpi"><span class="muted">دقة التمرير</span><b>${pct(summary?.passAccuracy)}</b></div>
  <div class="kpi"><span class="muted">تسديدات</span><b>${summary?.shots ?? 0}</b></div>
  <div class="kpi"><span class="muted">أهداف</span><b>${summary?.goals ?? 0}</b></div>
</div>

<h2>الأداء الفردي</h2>
<table><thead><tr><th>اللاعب</th><th>المركز</th><th>التقييم</th><th>أحداث</th><th>مسافة (كم)</th><th>أقصى سرعة</th><th>انطلاقات</th><th>هامش</th><th>الأسباب</th></tr></thead>
<tbody>${playerRows || '<tr><td colspan="9">لا يوجد لاعبون مرتبطون بهذه المباراة</td></tr>'}</tbody></table>

<h2>الأداء البدني</h2>
${teamStats ? `<p>متوسط المسافة ${fmt(teamStats[1].distance / 1000, 2)} كم · متوسط الانطلاقات ${fmt(teamStats[1].sprints, 1)} · هامش الخطأ ±${teamStats[1].margin}%</p>` : '<p class="muted">لا توجد بيانات تتبع بدني.</p>'}
<table><thead><tr><th>نوع الجهد</th><th>المتوسط لكل لاعب</th></tr></thead><tbody>${bandRows}</tbody></table>

<h2>التحليل التكتيكي</h2>
${shape?.ok ? `<p>التشكيل التقديري: <b>${shape.shape}</b> · عرض ${shape.width} م · عمق ${shape.depth} م · تراص ${shape.compactness} م · ارتفاع الكتلة ${shape.blockHeight}% من الملعب</p>` : '<p class="muted">لا يوجد تتبع كافٍ لاستخراج الشكل التكتيكي.</p>'}
${occupancy ? `<p>تغطية المساحات ${occupancy.coveragePct}% · الثلث الدفاعي ${occupancy.third.def}% · الأوسط ${occupancy.third.mid}% · الهجومي ${occupancy.third.att}%</p>` : ''}
${pressing?.ok ? `<p>الضغط: ${pressing.label} · استعادة في الثلث الهجومي ${pressing.highPct}% · متوسط ارتفاع الاستعادة ${pressing.avgRecoveryX} م</p>` : ''}

<h2>سجل الأحداث (${r.events.length})</h2>
<table><thead><tr><th>الوقت</th><th>الحدث</th><th>اللاعب</th><th>الفريق</th><th>الموقع</th><th>المصدر</th></tr></thead>
<tbody>${eventRows || '<tr><td colspan="6">لا توجد أحداث مؤكدة</td></tr>'}</tbody></table>

<div class="note">
<b>حدود التقرير:</b> الأرقام البدنية محسوبة من كاميرا واحدة بعد معايرة الملعب، وهامش الخطأ مذكور لكل لاعب.
${provenance?.candidatesNote ? esc(provenance.candidatesNote) + '. ' : ''}
الأحداث المستخرجة آليًا لا تُحتسب قبل تأكيد المحلل.
</div>
<p class="muted">أُنشئ بواسطة FIS — ${new Date(r.generatedAt).toLocaleString('ar-EG')}</p>
</body></html>`;
}

export function eventsCSV(r) {
  const head = ['الوقت', 'الثانية', 'النوع', 'اللاعب', 'الفريق', 'x', 'y', 'المصدر', 'الحالة', 'ملاحظة'];
  const lines = [head.join(',')];
  for (const e of r.events) {
    lines.push([
      timeFmt(e.t), Math.round(e.t), EVENT_TYPES[e.type]?.name ?? e.type,
      r.players.find(p => p.id === e.playerId)?.name ?? '', e.team ?? '',
      e.x != null ? Math.round(e.x * 10) / 10 : '', e.y != null ? Math.round(e.y * 10) / 10 : '',
      e.source === 'derived' ? 'مستخرج' : 'يدوي', e.status ?? '', (e.note ?? '').replace(/,/g, '؛'),
    ].map(csvCell).join(','));
  }
  return '\uFEFF' + lines.join('\n');   // BOM so Excel reads Arabic correctly
}

export function metricsCSV(r) {
  const head = ['اللاعب', 'التقييم', 'أحداث', 'مسافة_م', 'مشي', 'هرولة', 'جري', 'جري_عالي', 'انطلاق', 'انطلاقات', 'أقصى_سرعة_كم_س', 'هامش_%', 'تغطية_%'];
  const lines = [head.join(',')];
  for (const row of r.rows) {
    const p = row.physical;
    lines.push([
      row.player.name, row.rating.rating ?? '', row.events,
      p?.distance ?? '', p?.distanceByBand?.walk ?? '', p?.distanceByBand?.jog ?? '',
      p?.distanceByBand?.run ?? '', p?.distanceByBand?.hsr ?? '', p?.distanceByBand?.sprint ?? '',
      p?.sprints ?? '', p?.maxSpeed ?? '', p?.marginPct ?? '', p?.coverage != null ? Math.round(p.coverage * 100) : '',
    ].map(csvCell).join(','));
  }
  return '\uFEFF' + lines.join('\n');
}

export function reportJSON(r) {
  return JSON.stringify({
    generatedAt: r.generatedAt, match: r.match, team: r.team,
    summary: r.summary, physical: r.physical, shape: r.shape?.series ? { ...r.shape, series: undefined } : r.shape,
    occupancy: r.occupancy, pressing: r.pressing, provenance: r.provenance,
    players: r.rows.map(({ player, events, rating, physical }) => ({
      id: player.id, name: player.name, position: player.position, events,
      rating: rating.rating, ratingReasons: rating.reasons, physical,
    })),
    events: r.events,
  }, null, 2);
}

export function timeFmt(t) {
  if (t == null || Number.isNaN(t)) return '—';
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const csvCell = v => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
