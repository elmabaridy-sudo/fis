// Reporting engine: builds a report object from stored match data, renders it
// as Arabic RTL HTML (printable to PDF from Chrome), and exports CSV / JSON.
// Every number in a report comes from the database - nothing is typed in.

import { EVENT_TYPES } from './events.js';
import { ratePlayer } from './analyst.js';
import { BANDS } from './core/metrics.js';
import { buildXLSX, buildPPTX } from './core/ooxml.js';
import { eventPoints, eventThirds, passSegments } from './core/eventheat.js';

const fmt = (v, d = 1) => (v == null || Number.isNaN(v) ? '—' : (Math.round(v * 10 ** d) / 10 ** d).toLocaleString('en-US'));
const passWord = n => (n >= 3 && n <= 10 ? 'تمريرات' : 'تمريرة');
const pct = v => (v == null ? '—' : fmt(v, 1) + '%');

export function buildReport({ match, team, players, events, physical, shape, occupancy, summary, pressing, calib, manualShare = null }) {
  const confirmed = events.filter(e => e.status === 'confirmed');
  const candidates = events.filter(e => e.status === 'candidate');
  const rows = players.map(p => {
    const evs = confirmed.filter(e => e.playerId === p.id);
    const ph = physical?.perPlayer?.[p.trackId] ?? null;
    return { player: p, events: evs.length, rating: ratePlayer({ events: evs, physical: ph }), physical: ph };
  }).sort((a, b) => (b.rating.rating ?? -1) - (a.rating.rating ?? -1));

  // Spatial summary of the manually placed events: the report has to say how
  // many events landed on the pitch and how many could not, not just show them.
  const pdims = match?.pitch ?? { length: 105, width: 68 };
  const ep = eventPoints(confirmed, { dims: pdims });
  const eventSpatial = confirmed.length ? {
    total: confirmed.length,
    placed: ep.points.length,
    unplaced: ep.skip.noPos,
    offPitch: ep.skip.offPitch,
    weight: Math.round(ep.points.reduce((a, p) => a + (p.w ?? 1), 0) * 10) / 10,
    thirds: eventThirds(ep.points, pdims),
    tapPlaced: ep.points.filter(p => p.posSource === 'tap').length,
    trackPlaced: ep.points.filter(p => p.posSource === 'track').length,
    passes: (() => {
      const ps = passSegments(confirmed, { dims: pdims });
      const lens = ps.segments.map(x => x.length);
      return {
        withEnd: ps.segments.length,
        noEnd: ps.skip.noEnd,
        avgLength: lens.length ? Math.round((lens.reduce((a, b) => a + b, 0) / lens.length) * 10) / 10 : null,
      };
    })(),
  } : null;

  return {
    generatedAt: new Date().toISOString(),
    match, team, players, rows, events: confirmed, candidates, physical, shape, occupancy, summary, pressing, calib, eventSpatial, manualShare,
    provenance: {
      eventsSource: 'أحداث مؤكدة يدويًا من المحلل على الفيديو',
      physicalSource: calib ? `إحداثيات ملعب بعد معايرة (خطأ ${fmt(calib.rms, 2)} م)` : 'لا توجد معايرة مسجلة',
      candidatesNote: candidates.length ? `${candidates.length} حدثًا مرشحًا من التتبع لم يُحتسب في الأرقام` : null,
    },
  };
}

// One ranking rule for every format. The report page, the workbook and the deck
// must not disagree about who is first, so the order is computed once here.
export function rankTop(rows, n = 3) {
  return rows.map(row => {
    const ph = row.physical;
    const score = row.rating?.ok ? row.rating.rating : (ph ? ph.distance / 100 : 0);
    return { row, ph, score };
  }).filter(x => x.ph || x.row.rating?.ok).sort((a, b) => b.score - a.score).slice(0, n);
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
      <td>${ph ? fmt(ph.lostSeconds ?? 0, 1) : '—'}</td>
      <td>${rating.ok ? esc(rating.reasons.slice(0, 2).join(' · ')) : esc(rating.note ?? 'بيانات غير كافية')}</td>
    </tr>`).join('');

  // A ranking is a reading aid, not a verdict: it orders players by the metrics that
  // were actually measured (the rating where one exists, otherwise distance and
  // sprints) and carries each player's error margin beside it, so a 3% lead is not
  // read as real when the margin is ±6%.
  const ranked = rankTop(rows);
  const top3Rows = ranked.map((x, i) => `<tr><td>${i + 1}</td><td>${esc(x.row.player.name)}</td>
      <td>${x.row.rating?.ok ? fmt(x.row.rating.rating, 1) : '—'}</td>
      <td>${x.ph ? fmt(x.ph.distance / 1000, 2) : '—'}</td>
      <td>${x.ph ? fmt(x.ph.maxSpeed, 1) : '—'}</td>
      <td>${x.ph ? x.ph.sprints : '—'}</td>
      <td>${x.ph ? '±' + x.ph.marginPct + '%' : '—'}</td></tr>`).join('');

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
<title>تقرير محلل الأداء — ${esc(matchLabel(match))}</title>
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
<h1>محلل الأداء — تقرير تحليل المباراة</h1>
<div class="meta">${esc(matchLabel(match))} · ${date} · ${esc(match?.competition ?? '')} · ${esc(team?.name ?? '')}</div>
<div class="grid">
  <div class="kpi"><span class="muted">أحداث مؤكدة</span><b>${summary?.total ?? 0}</b></div>
  <div class="kpi"><span class="muted">دقة التمرير</span><b>${pct(summary?.passAccuracy)}</b></div>
  <div class="kpi"><span class="muted">تسديدات</span><b>${summary?.shots ?? 0}</b></div>
  <div class="kpi"><span class="muted">أهداف</span><b>${summary?.goals ?? 0}</b></div>
</div>

<h2>الأداء الفردي</h2>
<table><thead><tr><th>اللاعب</th><th>المركز</th><th>التقييم</th><th>أحداث</th><th>مسافة (كم)</th><th>أقصى سرعة</th><th>انطلاقات</th><th>هامش</th><th>مش محسوب (ث)</th><th>الأسباب</th></tr></thead>
<tbody>${playerRows || '<tr><td colspan="10">لا يوجد لاعبون مرتبطون بهذه المباراة</td></tr>'}</tbody></table>

<h2>أفضل ٣ بالقياس</h2>
${top3Rows ? `<table><thead><tr><th>#</th><th>اللاعب</th><th>التقييم</th><th>مسافة (كم)</th><th>أقصى سرعة</th><th>انطلاقات</th><th>هامش</th></tr></thead><tbody>${top3Rows}</tbody></table>
<p class="muted">الترتيب على المقاييس المقاسة بس (التقييم لو موجود، وإلا المسافة والانطلاقات) — مش حكم على اللاعب. الهامش جنب كل رقم: لو الفرق بين الأول والتاني أصغر من الهامش، الفرق مش حقيقي.</p>` : '<p class="muted">مفيش بيانات كافية لترتيب اللاعبين — لازم تتبع مربوط بلاعبين أول.</p>'}

<h2>الأداء البدني</h2>
${teamStats ? `<p>متوسط المسافة ${fmt(teamStats[1].distance / 1000, 2)} كم · متوسط الانطلاقات ${fmt(teamStats[1].sprints, 1)} · هامش الخطأ ±${teamStats[1].margin}%</p>
<p class="muted">مش محسوب: ${fmt(teamStats[1].lostSeconds ?? 0, 1)} ثانية تتبع مفقود لكل لاعب في المتوسط — المسافة والسرعة مبنيّة على الإطارات اللي اتشافت بس.</p>
${r.manualShare ? `<p class="muted">جزء من المسار اتعمل يدويًا: ${Math.round(100 * r.manualShare.share)}٪ من الإطارات (${r.manualShare.frames} من ${r.manualShare.total}) — الجزء ده بالنقر مش بالتتبع الآلي.</p>` : ''}` : '<p class="muted">لا توجد بيانات تتبع بدني.</p>'}
${teamStats ? `<table><thead><tr><th>نوع الجهد</th><th>المتوسط لكل لاعب</th></tr></thead><tbody>${bandRows}</tbody></table>` : ''}

<h2>التحليل التكتيكي</h2>
${shape?.ok ? `<p>التشكيل التقديري: <b>${shape.shape}</b> · عرض ${shape.width} م · عمق ${shape.depth} م · تراص ${shape.compactness} م · ارتفاع الكتلة ${shape.blockHeight}% من الملعب</p>` : '<p class="muted">لا يوجد تتبع كافٍ لاستخراج الشكل التكتيكي.</p>'}
${occupancy ? `<p>تغطية المساحات ${occupancy.coveragePct}% · الثلث الدفاعي ${occupancy.third.def}% · الأوسط ${occupancy.third.mid}% · الهجومي ${occupancy.third.att}%</p>` : ''}
${pressing?.ok ? `<p>الضغط: ${pressing.label} · استعادة في الثلث الهجومي ${pressing.highPct}% · متوسط ارتفاع الاستعادة ${pressing.avgRecoveryX} م</p>` : ''}

<h2>توزيع الأحداث على الملعب</h2>
${r.eventSpatial ? `<div class="grid">
  <div class="kpi"><span class="muted">أحداث على الملعب</span><b>${r.eventSpatial.placed}</b></div>
  <div class="kpi"><span class="muted">الثلث الدفاعي</span><b>${r.eventSpatial.thirds.def}%</b></div>
  <div class="kpi"><span class="muted">الثلث الأوسط</span><b>${r.eventSpatial.thirds.mid}%</b></div>
  <div class="kpi"><span class="muted">الثلث الهجومي</span><b>${r.eventSpatial.thirds.att}%</b></div>
</div>
<p class="muted">من ${r.eventSpatial.total} حدث مؤكد: ${r.eventSpatial.placed} بمكان على الملعب (${r.eventSpatial.tapPlaced} بنقرة على الفيديو، ${r.eventSpatial.trackPlaced} من التتبع)، ${r.eventSpatial.unplaced} من غير مكان${r.eventSpatial.offPitch ? `، ${r.eventSpatial.offPitch} برّه حدود الملعب` : ''}. الأوزان المستخدمة في خريطة الأحداث ${r.eventSpatial.weight}. دي كثافة أحداث مش زمن احتلال.${r.eventSpatial.passes.withEnd ? ` بمسار كامل: ${r.eventSpatial.passes.withEnd} ${passWord(r.eventSpatial.passes.withEnd)}${r.eventSpatial.passes.avgLength != null ? ` بمتوسط ${r.eventSpatial.passes.avgLength} م` : ''}.` : ''}${r.eventSpatial.passes.noEnd ? ` ${r.eventSpatial.passes.noEnd} ${passWord(r.eventSpatial.passes.noEnd)} من غير مكان وصول.` : ''}</p>`
  : '<p class="muted">لا توجد أحداث مؤكدة، فمفيش توزيع مكاني.</p>'}

<h2>سجل الأحداث (${r.events.length})</h2>
<table><thead><tr><th>الوقت</th><th>الحدث</th><th>اللاعب</th><th>الفريق</th><th>الموقع</th><th>المصدر</th></tr></thead>
<tbody>${eventRows || '<tr><td colspan="6">لا توجد أحداث مؤكدة</td></tr>'}</tbody></table>

<div class="note">
<b>حدود التقرير:</b> الأرقام البدنية محسوبة من كاميرا واحدة بعد معايرة الملعب، وهامش الخطأ مذكور لكل لاعب.
${provenance?.candidatesNote ? esc(provenance.candidatesNote) + '. ' : ''}
الأحداث المستخرجة آليًا لا تُحتسب قبل تأكيد المحلل.
</div>
<p class="muted">أُنشئ بواسطة محلل الأداء — ${new Date(r.generatedAt).toLocaleString('ar-EG')}</p>
</body></html>`;
}

export function eventsCSV(r) {
  const head = ['الوقت', 'الثانية', 'النوع', 'اللاعب', 'الفريق', 'x', 'y', 'x_الوصول', 'y_الوصول', 'مكان_الحدث', 'المصدر', 'الحالة', 'ملاحظة'];
  const lines = [head.join(',')];
  for (const e of r.events) {
    lines.push([
      timeFmt(e.t), Math.round(e.t), EVENT_TYPES[e.type]?.name ?? e.type,
      r.players.find(p => p.id === e.playerId)?.name ?? '', e.team ?? '',
      e.x != null ? Math.round(e.x * 10) / 10 : '', e.y != null ? Math.round(e.y * 10) / 10 : '',
      e.x2 != null ? Math.round(e.x2 * 10) / 10 : '', e.y2 != null ? Math.round(e.y2 * 10) / 10 : '',
      e.posSource === 'tap' ? 'نقرة على الفيديو' : e.posSource === 'track' ? 'تتبع' : 'بدون',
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
    events: r.events, eventSpatial: r.eventSpatial,
  }, null, 2);
}

export function timeFmt(t) {
  if (t == null || Number.isNaN(t)) return '—';
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Same rule as the app screen: the two team names when both exist, otherwise
// the match's own name. Never the word "undefined" in a report header.
const matchLabel = m => {
  const h = (m?.home ?? '').trim(), a = (m?.away ?? '').trim();
  if (h && a) return `${h} × ${a}`;
  return (m?.name ?? '').trim() || 'مباراة';
};
const csvCell = v => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

/* ---------------- Excel / PowerPoint pack ----------------
   Same report object, two more formats. Both are real OOXML packages built in the browser
   with no libraries, so the coach can open them in Excel / PowerPoint (or LibreOffice). */


export function workbookSheets(r) {
  const { match, team, rows, events, summary, physical, shape, occupancy, pressing, calib, provenance, phases } = r;
  const info = [
    ['البند', 'القيمة'],
    ['المباراة', matchLabel(match)],
    ['الفريق', team?.name ?? '—'],
    ['التاريخ', match?.date ? new Date(match.date).toISOString().slice(0, 10) : '—'],
    ['بُني التقرير', new Date(r.generatedAt).toISOString()],
    ['مصدر الأحداث', provenance.eventsSource],
    ['مصدر الأرقام البدنية', provenance.physicalSource],
    ['خطأ المعايرة (م)', calib?.rms != null ? fmt(calib.rms, 2) : '—'],
    ['أحداث مؤكدة', r.events.length],
    ['أحداث مرشحة غير محتسبة', r.candidates.length],
  ];
  if (summary) {
    info.push(['دقة التمرير (%)', summary.passAccuracy ?? '—']);
    info.push(['إجمالي الأحداث', summary.total ?? 0]);
  }
  if (occupancy) info.push(['تغطية المساحات (%)', occupancy.coveragePct ?? '—']);
  if (shape?.ok) info.push(['التشكيل التقديري', shape.shape ?? '—']);
  if (pressing?.ok) info.push(['الضغط', pressing.label ?? '—']);

  const teamStats = physical?.team ? Object.entries(physical.team) : [];
  const physicalRows = [['المؤشر', 'القيمة']];
  for (const [tid, t] of teamStats) {
    physicalRows.push([`فريق ${tid} — مسافة`, t.distance ?? 0]);
    physicalRows.push([`فريق ${tid} — انطلاقات`, t.sprints ?? 0]);
    physicalRows.push([`فريق ${tid} — أقصى سرعة (كم/س)`, t.maxSpeed ?? 0]);
    physicalRows.push([`فريق ${tid} — هامش الخطأ (%)`, t.margin ?? 0]);
  }
  if (!teamStats.length) physicalRows.push(['لا توجد بيانات بدنية', '—']);

  const playerRows = [['اللاعب', 'المركز', 'التقييم', 'أحداث', 'مسافة (كم)', 'أقصى سرعة (كم/س)', 'انطلاقات', 'هامش الخطأ (%)', 'أسباب التقييم']];
  for (const { player, events: n, rating, physical: ph } of rows) {
    playerRows.push([
      player.name, player.position ?? '', rating.ok ? fmt(rating.rating, 1) : '',
      n, ph ? fmt(ph.distance / 1000, 2) : '', ph ? fmt(ph.maxSpeed, 1) : '',
      ph ? ph.sprints : '', ph ? ph.marginPct : '',
      rating.ok ? rating.reasons.slice(0, 2).join(' · ') : (rating.note ?? 'بيانات غير كافية'),
    ]);
  }

  const eventRows = [['الثانية', 'الدقيقة', 'النوع', 'اللاعب', 'الفريق', 'س', 'ص', 'المصدر']];
  for (const e of events.slice(0, 500)) {
    eventRows.push([
      fmt(e.t, 1), timeFmt(e.t), EVENT_TYPES[e.type]?.name ?? e.type,
      r.players.find(p => p.id === e.playerId)?.name ?? '', e.team ?? '',
      e.x != null ? fmt(e.x) : '', e.y != null ? fmt(e.y) : '', e.source === 'derived' ? 'مستخرج' : 'يدوي',
    ]);
  }

  const phaseRows = [['الثانية', 'الفريق', 'المدة (ث)', 'الثلث الغالب', 'دفاعي %', 'أوسط %', 'هجومي %']];
  for (const p of phases?.phases ?? []) {
    phaseRows.push([fmt(p.start, 1), p.team ?? '', p.seconds, p.third ?? '',
      p.thirdPct?.defensive ?? '', p.thirdPct?.middle ?? '', p.thirdPct?.final ?? '']);
  }

  const topRows = [['#', 'اللاعب', 'التقييم', 'مسافة (كم)', 'أقصى سرعة (كم/س)', 'انطلاقات', 'هامش الخطأ (%)']];
  for (const [i, x] of rankTop(rows).entries()) {
    topRows.push([i + 1, x.row.player.name,
      x.row.rating?.ok ? fmt(x.row.rating.rating, 1) : '',
      x.ph ? fmt(x.ph.distance / 1000, 2) : '', x.ph ? fmt(x.ph.maxSpeed, 1) : '',
      x.ph ? x.ph.sprints : '', x.ph ? x.ph.marginPct : '']);
  }
  if (topRows.length === 1) topRows.push(['—', 'مفيش بيانات كافية للترتيب', '', '', '', '', '']);

  const sheets = [
    { name: 'بيانات', rows: info },
    { name: 'أفضل ٣', rows: topRows },
    { name: 'اللاعبون', rows: playerRows },
    { name: 'الأحداث', rows: eventRows },
    { name: 'البدني', rows: physicalRows },
  ];
  if (phases) sheets.push({ name: 'المراحل', rows: phaseRows });
  return sheets;
}

export function deckSlides(r) {
  const { match, team, rows, events, summary, physical, shape, occupancy, calib, phases } = r;
  const slides = [];
  slides.push({
    title: `تقرير ${matchLabel(match)}`,
    bullets: [
      team?.name ? `الفريق: ${team.name}` : null,
      match?.date ? `التاريخ: ${new Date(match.date).toLocaleDateString('ar-EG')}` : null,
      `أحداث مؤكدة: ${events.length}`,
      calib?.rms != null ? `خطأ المعايرة: ${fmt(calib.rms, 2)} م` : 'لا توجد معايرة مسجلة',
    ].filter(Boolean),
  });
  {
    const top = rankTop(rows);
    slides.push({
      title: 'أفضل ٣ بالقياس',
      bullets: top.length
        ? top.map((x, i) => `${i + 1}. ${x.row.player.name}` +
            (x.ph ? ` — ${fmt(x.ph.distance / 1000, 2)} كم · أقصى سرعة ${fmt(x.ph.maxSpeed, 1)} كم/س · ±${x.ph.marginPct}%` : '') +
            (x.row.rating?.ok ? ` · تقييم ${fmt(x.row.rating.rating, 1)}` : ''))
        : ['مفيش بيانات كافية لترتيب اللاعبين'],
    });
  }
  if (summary) {
    slides.push({
      title: 'ملخص الأداء',
      bullets: [
        `دقة التمرير: ${pct(summary.passAccuracy)}`,
        `إجمالي الأحداث: ${summary.total ?? 0}`,
        r.candidates.length ? `${r.candidates.length} حدث مرشح لم يُحتسب` : null,
      ].filter(Boolean),
    });
  }
  if (physical?.team) {
    const [tid, t] = Object.entries(physical.team)[0];
    slides.push({
      title: 'الأداء البدني',
      bullets: [
        `متوسط المسافة: ${fmt(t.distance / 1000, 2)} كم`,
        `أقصى سرعة: ${fmt(t.maxSpeed, 1)} كم/س`,
        `انطلاقات: ${fmt(t.sprints, 0)}`,
        `هامش الخطأ: ${t.margin}% — تقديري من كاميرا واحدة`,
      ],
    });
  }
  if (phases?.share) {
    slides.push({
      title: 'الحيازة والتحولات',
      bullets: [
        `الحيازة: فريقنا ${phases.share.A}% · الخصم ${phases.share.B}%`,
        `التحولات: ${phases.transitionCount} (فريقنا ${phases.wonByUs} · الخصم ${phases.wonByThem})`,
        `تغطية قراءة الكرة: ${phases.coverage}%`,
        phases.secondBallCount ? `كرات ثانية: ${phases.secondBallCount}` : 'لا كرات ثانية مرصودة',
      ],
    });
  }
  const shapeOk = shape?.ok && Number.isFinite(shape.width) && Number.isFinite(shape.depth);
  if (shapeOk || occupancy?.coveragePct != null) {
    slides.push({
      title: 'الشكل والمساحات',
      bullets: [
        shapeOk ? `عرض الكتلة ${fmt(shape.width)} م · العمق ${fmt(shape.depth)} م` : null,
        shapeOk && Number.isFinite(shape.blockHeight) ? `ارتفاع الكتلة ${shape.blockHeight}% من الملعب` : null,
        occupancy?.coveragePct != null ? `تغطية المساحات ${occupancy.coveragePct}%` : null,
      ].filter(Boolean),
    });
  }
  const top = rows.filter(x => x.rating.ok).slice(0, 5);
  if (top.length) {
    slides.push({
      title: 'أفضل اللاعبين بالأرقام',
      bullets: top.map(x => `${x.player.name}: ${fmt(x.rating.rating, 1)}/10 (${x.rating.completeness}% من المؤشرات متوفرة)`),
    });
  }
  slides.push({
    title: 'ما لا يقوله هذا التقرير',
    bullets: [
      calib ? null : 'لا توجد معايرة ملعب: الأرقام المكانية غير صالحة.',
      physical ? 'الأرقام البدنية من كاميرا واحدة وبعد معايرة، وهامش الخطأ مذكور مع كل رقم.' : 'لا توجد بيانات تتبع بدني في هذا التقرير.',
      r.candidates.length ? `${r.candidates.length} حدثًا مرشحًا من التتبع لم تُحتسب في أي رقم أعلاه.` : 'كل الأحداث المستخدمة مؤكدة يدويًا من المحلل.',
      'الأحداث المستخرجة من التتبع تحتاج مراجعة بشرية قبل اعتمادها.',
    ].filter(Boolean),
  });
  return slides;
}

export const buildWorkbook = r => buildXLSX({ sheets: workbookSheets(r) });
export const buildDeck = r => buildPPTX({ slides: deckSlides(r) });
