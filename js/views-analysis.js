// Analysis screens: heatmaps, physical, tactical, set pieces, comparison, reports.
import { readAll } from './core/guard.js';
import * as db from './db.js';
import { state, heatFor, passingNet, superiorityMap, recompute } from './state.js';
import { $, $$, el, toast, fmt, km, timeFmt, empty, confBadge, kpi, download, bar } from './ui.js';
import { drawPitch, pitchMapper, zones, thirdOf, channelOf } from './core/pitch.js';
import { drawHeatmap, buildHeatmap, occupancyStats, spatialEntropy } from './core/heatmap.js';
import { eventPoints, eventThirds, passSegments } from './core/eventheat.js';
import { BANDS } from './core/metrics.js';
import { EVENT_TYPES } from './events.js';
import { ratePlayer } from './analyst.js';
import { phaseReport } from './core/phases.js';
import { defensiveSummary } from './core/eventeng.js';
import { formationGeometry } from './core/tactical.js';
import { layoutLabels, labelCollisions, markersFor, arDigits } from './core/labels.js';
import { setPieceShape, setPieceMoments, setPieceOutcomes } from './core/setpiece.js';
import { loadEstimate } from './core/load.js';
import { visiblePrefix } from './core/overlay.js';
import { buildReport, reportHTML, eventsCSV, metricsCSV, reportJSON, buildWorkbook, buildDeck } from './report.js';

const dims = () => state.match?.pitch ?? { length: 105, width: 68 };
const trackPlayers = () => state.track?.players ?? [];
const nameOf = tid => state.players.find(p => p.trackId === tid)?.name ?? trackPlayers().find(p => p.id === tid)?.label ?? tid;

function requireTrack(msg = 'لا يوجد تتبع لهذه المباراة.') {
  return empty(`${msg} ابدأ من صفحة تحليل الفيديو: استورد الفيديو، اعاير الملعب، ثم تتبّع اللاعبين.`,
    '<button class="btn" data-go="video">تحليل الفيديو</button>');
}

// A calibration that fits its own four points cannot report an error, so the only
// number that can expose a wrong one is how much of the track lands off the pitch.
export function calibBanner(share) {
  const s = share ?? null;
  if (!s || s.shareOutside == null || s.shareOutside <= 15) return '';
  return `<p class="warnbox" style="margin-top:8px">المعايرة تبدو غلط: <b>${s.shareOutside}%</b> من مواضع التتبع خارج حدود الملعب (${s.outside} من ${s.total}) — الأرقام المكانية في الشاشة دي غير موثوقة. أعد رسم الأركان الأربعة من <a href="#/video">تحليل الفيديو</a>.</p>`;
}

/* ---------------- HEATMAPS ---------------- */
const passWord = n => (n >= 3 && n <= 10 ? 'تمريرات' : 'تمريرة');

function drawPassArrows(ctx, m, segments) {
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(255,255,255,0.8)';
  ctx.fillStyle = 'rgba(255,255,255,0.9)';
  for (const s of segments) {
    const x1 = m.X(s.x1), y1 = m.Y(s.y1), x2 = m.X(s.x2), y2 = m.Y(s.y2);
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    const ang = Math.atan2(y2 - y1, x2 - x1), h = 9;
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - h * Math.cos(ang - 0.4), y2 - h * Math.sin(ang - 0.4));
    ctx.lineTo(x2 - h * Math.cos(ang + 0.4), y2 - h * Math.sin(ang + 0.4));
    ctx.closePath(); ctx.fill();
    ctx.beginPath(); ctx.arc(x1, y1, 2.5, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}

function skipText(skip) {
  const bits = [];
  if (skip.noPos) bits.push(`${skip.noPos} حدث من غير مكان على الملعب`);
  if (skip.offPitch) bits.push(`${skip.offPitch} نقطة برّه حدود الملعب`);
  if (skip.rejected) bits.push(`${skip.rejected} حدث مرفوض`);
  if (skip.noHalfBreak) bits.push(`${skip.noHalfBreak} حدث مش هنقدر نحسبه لشوط معيّن (وقت نهاية الشوط الأول مش متسجّل)`);
  if (skip.half) bits.push(`${skip.half} حدث في الشوط التاني`);
  return bits.length ? 'اتساب برّه: ' + bits.join('، ') + '.' : '';
}

export const heat = {
  title: 'الخرائط الحرارية',
  async render() {
    const hasTrack = !!(state.track?.frames?.length);
    const placed = eventPoints(state.events, { dims: dims() }).points.length;
    if (!hasTrack && !placed) {
      return empty('لسه مفيش تتبع على المباراة دي — اعمل تتبع لاعب الأول. مفيش كمان أحداث مسجّلة بمكان على الملعب؛ سجّل حدث وانت بتضغط على مكانه في الفيديو والخريطة هتتكوّن منه.',
        '<button class="btn" data-go="video">تحليل الفيديو</button>');
    }
    let sel = state._heatSel ?? (hasTrack ? 'team' : 'events');
    if (sel !== 'events' && !hasTrack) sel = 'events';
    const half = state._heatHalf ?? 'all';
    const opts = [
      { id: 'events', label: `مواقع الأحداث المسجّلة (${placed})` },
      ...(hasTrack ? [{ id: 'team', label: 'الفريق (فريقنا)' }, ...trackPlayers().map(p => ({ id: p.id, label: `${p.label} — ${p.team === 'A' ? 'فريقنا' : 'الخصم'}` }))] : []),
    ];
    return `
      <div class="between"><h2>الخرائط الحرارية واحتلال المساحات</h2>
        <div class="row">
          <select id="heatSel">${opts.map(o => `<option value="${o.id}" ${sel === o.id ? 'selected' : ''}>${o.label}</option>`).join('')}</select>
          <select id="heatHalf">
            <option value="all" ${half === 'all' ? 'selected' : ''}>المباراة كاملة</option>
            <option value="first" ${half === 'first' ? 'selected' : ''}>الشوط الأول</option>
            <option value="second" ${half === 'second' ? 'selected' : ''}>الشوط الثاني</option>
          </select>
        </div></div>
      ${calibBanner(state.pitchShare)}
      <div class="card" style="margin-top:10px">
        <canvas id="heatCanvas" class="pitch" width="1050" height="680"></canvas>
        <div id="heatNote" class="muted" style="margin-top:8px;line-height:1.7"></div>
      </div>
      <div id="heatStats" class="grid g4" style="margin-top:10px"></div>
      <div class="card" style="margin-top:10px">
        <h3 id="zoneTitle">توزيع الوقت على مناطق الملعب</h3>
        <div id="zoneTable" class="table-wrap"></div>
      </div>`;
  },
  mount(root) {
    const paint = () => {
      // The empty state has no controls; reading them here used to throw and the
      // page showed a crash instead of the explanation.
      const els = readAll($, root, ['#heatSel', '#heatHalf', '#heatCanvas']);
      if (!els) return;
      const sel = els['#heatSel'].value;
      const half = els['#heatHalf'].value;
      const cv = els['#heatCanvas'];
      const c = cv.getContext('2d');
      drawPitch(c, cv.width, cv.height, dims(), { showGrid: true, gridCell: 10 });
      const m = pitchMapper(cv.width, cv.height, dims());
      const note = $('#heatNote', root);

      if (sel === 'events') {
        const { points, skip, total } = eventPoints(state.events, { half, halfBreak: state.match?.halfBreak, dims: dims() });
        $('#zoneTitle').textContent = 'توزيع الأحداث على مناطق الملعب';
        if (!points.length) {
          note.innerHTML = `مفيش أحداث بمكان على الملعب في الفترة دي (${total} حدث مسجّل). ${skipText(skip)}`;
          $('#heatStats', root).innerHTML = '';
          $('#zoneTable', root).innerHTML = '';
          return;
        }
        const g = buildHeatmap(points, { dims: dims(), cell: 2, sigma: 1.4 });
        drawHeatmap(c, g, m);
        const ps = passSegments(state.events, { dims: dims() });
        if (ps.segments.length) drawPassArrows(c, m, ps.segments);
        const th = eventThirds(points, dims());
        const missing = skip.noPos + skip.offPitch;
        $('#heatStats', root).innerHTML =
          kpi('أحداث على الملعب', points.length) +
          kpi('إجمالي الأوزان', Math.round((g.total ?? points.length) * 10) / 10) +
          kpi('الثلث الهجومي', th.att + '%') +
          kpi('أحداث من غير مكان', missing);
        note.innerHTML = `المصدر: مكان كل حدث سجّلته بنقرة على الفيديو (${points.length} من ${total} حدث). الأحداث لحظات، فالكثافة هنا معناها «فين بتحصل الأحداث»، مش زمن احتلال زي التتبع المستمر. الأوزان: هدف ×3، تسديدة/تسديدة على المرمى/تمريرة مفتاحية/ركلة جزاء/تصدٍّ ×2، ركنية/عرضية/ركلة حرة ×1.5، غير كده ×1.${ps.segments.length ? ` الأسهم البيضا = ${ps.segments.length} ${passWord(ps.segments.length)} ليها بداية ونهاية (متوسط ${Math.round((ps.segments.reduce((a, x) => a + x.length, 0) / ps.segments.length) * 10) / 10} م).` : ''}${ps.skip.noEnd ? ` ${ps.skip.noEnd} ${passWord(ps.skip.noEnd)} من غير مكان وصول فمش مرسوم ليها مسار.` : ''} ${skipText(skip)}`;
        $('#zoneTable', root).innerHTML = `<table><thead><tr><th>المنطقة</th><th>نسبة الأحداث</th></tr></thead><tbody>
          <tr><td>الثلث الدفاعي</td><td>${th.def}%</td></tr>
          <tr><td>الثلث الأوسط</td><td>${th.mid}%</td></tr>
          <tr><td>الثلث الهجومي</td><td>${th.att}%</td></tr>
        </tbody></table>`;
        return;
      }

      $('#zoneTitle').textContent = 'توزيع الوقت على مناطق الملعب';
      note.innerHTML = 'المصدر: التتبع الآلي للإطارات. الخريطة دي زمن احتلال فعلي.';
      const frames = (state.track.frames ?? []).filter(f => {
        if (half === 'all') return true;
        const hb = state.match?.halfBreak;
        if (!hb) return true;
        return half === 'first' ? f.t < hb : f.t >= hb;
      });
      const ids = sel === 'team' ? trackPlayers().filter(p => p.team === 'A').map(p => p.id) : [sel];
      // Only confident positions become heat. A held or lost position is not
      // evidence of where the player was, so it is dropped and counted.
      const pts = [];
      let seen = 0;
      for (const f of frames) for (const id of ids) {
        const p = f.pos?.[id];
        if (!p) continue;
        seen++;
        if (p[2] > 0.5) pts.push({ x: p[0], y: p[1], w: 1 });
      }
      if (!pts.length) { note.innerHTML = 'لا توجد نقاط في هذه الفترة.'; toast('لا توجد نقاط في هذه الفترة', 'warn'); return; }
      const grid = buildGridFrom(pts);
      drawHeatmap(c, grid, m);
      const st = occupancyStats(grid, dims());
      const ent = spatialEntropy(grid);
      const dropped = seen - pts.length;
      note.innerHTML = 'المصدر: التتبع الآلي للإطارات. الخريطة دي زمن احتلال فعلي، '
        + `وبتحسب النقاط الواثقة بس (ثقة ≥ 0.5): استُخدم ${pts.length} من ${seen} نقطة`
        + (dropped ? `؛ ${dropped} نقطة منخفضة الثقة (تتبع ضايع أو مثبَّت) مش محسوبة في الخريطة.` : '؛ مفيش نقطة منخفضة الثقة اتشالت.');
      $('#heatStats', root).innerHTML =
        kpi('نقاط متتبعة', pts.length) + kpi('تغطية المساحة', st.coveragePct + '%') +
        kpi('الثلث الهجومي', st.third.att + '%') + kpi('انتشار (Entropy)', ent);
      $('#zoneTable', root).innerHTML = `<table><thead><tr><th>المنطقة</th><th>النسبة</th></tr></thead><tbody>
        <tr><td>الثلث الدفاعي</td><td>${st.third.def}%</td></tr>
        <tr><td>الثلث الأوسط</td><td>${st.third.mid}%</td></tr>
        <tr><td>الثلث الهجومي</td><td>${st.third.att}%</td></tr>
        ${st.channels.map((v, i) => `<tr><td>القناة ${i + 1} ${['(يسار)', '(عمق أيسر)', '(وسط)', '(عمق أيمن)', '(يمين)'][i]}</td><td>${v}%</td></tr>`).join('')}
      </tbody></table>`;
    };
    $('#heatSel', root)?.addEventListener('change', e => { state._heatSel = e.target.value; paint(); });
    $('#heatHalf', root)?.addEventListener('change', e => { state._heatHalf = e.target.value; paint(); });
    paint();
  },
};

function buildGridFrom(points) {
  // local grid build (kept here so the view does not depend on cache state)
  const cell = 2, nx = Math.ceil(dims().length / cell), ny = Math.ceil(dims().width / cell);
  const grid = new Float32Array(nx * ny);
  for (const p of points) {
    const ix = Math.max(0, Math.min(nx - 1, Math.floor(p.x / cell)));
    const iy = Math.max(0, Math.min(ny - 1, Math.floor(p.y / cell)));
    grid[iy * nx + ix] += 1;
  }
  // light box blur
  const out = new Float32Array(grid.length);
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    let s = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = y + dy, xx = x + dx;
      if (yy < 0 || xx < 0 || yy >= ny || xx >= nx) continue;
      s += grid[yy * nx + xx]; n++;
    }
    out[y * nx + x] = s / n;
  }
  let max = 0; for (const v of out) if (v > max) max = v;
  return { nx, ny, cell, dims: dims(), grid: out, max, total: points.length };
}

/* ---------------- PHYSICAL ---------------- */
export const physical = {
  title: 'الأداء البدني',
  async render() {
    if (!state.track) return requireTrack('لا توجد بيانات بدنية بدون تتبع.');
    if (!state.calib) return empty('المعايرة مطلوبة لحساب المسافات. اعاير الملعب أولًا.', '<button class="btn" data-go="video">المعايرة</button>');
    const prof = await db.getProfile();
    const pp = state.physical?.perPlayer ?? {};
    const plMeta = id => (state.track?.players ?? []).find(p => p.id === id) ?? null;
    const rows = Object.entries(pp).map(([tid, v]) => ({ tid, v, name: nameOf(tid), meta: plMeta(tid) }))
      .filter(r => r.v.distance > 0).sort((a, b) => b.v.distance - a.v.distance);
    if (!rows.length) return empty('لم يُحسب أي مسافة — تحقق من التتبع والمعايرة.');
    const maxD = Math.max(...rows.map(r => r.v.distance));
    const team = Object.values(state.physical.team)[0];

    return `
      <div class="between"><h2>الأداء البدني</h2><span class="muted small">من إحداثيات الملعب · هامش الخطأ مذكور لكل لاعب</span></div>
      ${calibBanner(state.pitchShare)}
      ${(() => {
        const kinds = state.trackKinds ?? [];
        const kind = state.trackKind === 'manual' ? 'تتبع يدوي (بنقرك على اللاعب)' : 'تتبع آلي (الكاشف)';
        const other = kinds.length > 1 ? ` · وفيه مسار ${state.trackKind === 'manual' ? 'آلي' : 'يدوي'} أقدم مخزّن للمباراة، والمعروض هو الأحدث` : '';
        const mm = state.trackManual;
        const mix = mm && mm.frames ? ` · <b>${Math.round(100 * mm.share)}٪ من المسار يدوي</b> (${mm.frames} من ${mm.total} إطار بالنقر)` : '';
        return `<p class="muted small" style="margin:2px 0 0">المسار المعروض: <b>${kind}</b>${mix}${other}</p>`;
      })()}
      ${state.calib && state.calib.preset === 'full-frame-test' ? '<p class="small" style="color:#f0b429;margin:2px 0 0">المعايرة دي يدوية/تجريبية — مش معايرة ملعب حقيقية، فالأمتار تقريبية.</p>' : ''}
      ${team ? `<div class="grid g4" style="margin-top:10px">
        ${kpi('متوسط المسافة', km(team.distance) + ' كم')}
        ${kpi('متوسط الانطلاقات', fmt(team.sprints))}
        ${kpi('جري عالي السرعة', fmt(team.hsrDistance) + ' م')}
        ${kpi('هامش الخطأ', '±' + team.margin + '%')}
        ${kpi('مش محسوب', fmt(team.lostSeconds ?? 0, 1) + ' ث تتبع مفقود')}
      </div>` : ''}
      <div class="card" style="margin-top:12px">
        <h3>ترتيب اللاعبين</h3>
        <div class="table-wrap"><table>
          <thead><tr><th>اللاعب</th><th>المسافة</th><th></th><th>جري عالي</th><th>انطلاقات</th><th>أقصى سرعة</th><th>ثقة أثناء ظهوره</th><th>ظهور</th><th>مش محسوب</th><th>الثقة</th></tr></thead>
          <tbody>${rows.map(r => `<tr>
            <td>${r.name}</td><td class="mono">${km(r.v.distance)} كم</td>
            <td style="width:120px">${bar(r.v.distance, maxD)}</td>
            <td class="mono">${fmt(r.v.hsrDistance)} م</td><td class="mono">${r.v.sprints}</td>
            <td class="mono">${fmt(r.v.maxSpeed)} كم/س</td>
            <td class="mono">${(() => { const seen = r.meta?.seen, lost = r.meta?.lost; if (seen == null || !(seen + lost)) return Math.round(r.v.coverage * 100) + '%'; return Math.round(100 * seen / (seen + lost)) + '%'; })()}</td>
            <td class="mono">${(() => { const seen = r.meta?.seen, lost = r.meta?.lost, away = r.meta?.away; if (seen == null || !(seen + lost + away)) return '—'; return Math.round(100 * (seen + lost) / (seen + lost + away)) + '%'; })()}</td>
            <td class="mono">${fmt(r.v.lostSeconds ?? 0, 1)} ث</td>
            <td>${confBadge(r.v.marginPct)}</td></tr>`).join('')}</tbody></table></div>
      </div>

      <div class="grid g2" style="margin-top:12px">
        ${rows.slice(0, 4).map(r => `
          <div class="card">
            <div class="between"><h3>${r.name}</h3>${confBadge(r.v.marginPct)}</div>
            <table><tbody>
              ${BANDS.map(b => `<tr><td>${b.name}</td><td class="mono">${fmt(r.v.distanceByBand[b.id])} م</td>
                <td style="width:110px">${bar(r.v.distanceByBand[b.id], r.v.distance)}</td></tr>`).join('')}
              <tr><td>تسارعات</td><td class="mono">${r.v.accels}</td><td></td></tr>
              <tr><td>تباطؤات</td><td class="mono">${r.v.decels}</td><td></td></tr>
              <tr><td>أقصى تسارع</td><td class="mono">${r.v.peakAccel ? '+' + fmt(r.v.peakAccel) + ' م/ث²' : '—'}</td><td></td></tr>
              <tr><td>أقصى تباطؤ</td><td class="mono">${r.v.peakDecel ? '−' + fmt(-r.v.peakDecel) + ' م/ث²' : '—'}</td><td></td></tr>
              <tr><td>معدل العمل</td><td class="mono">${fmt(r.v.workRate)} م/د</td><td></td></tr>
            </tbody></table>
            ${(() => {
              const L = loadEstimate({ distanceByBand: r.v.distanceByBand, weightKg: prof?.weightKg, age: prof?.age });
              return L.ok
                ? `<div class="okbox" style="margin-top:8px">الحمل: <b>${L.kcal} كالوري</b> · مؤشر الحمل <b>${L.tl}</b> · ${L.minutes} دقيقة نشاط<br><span class="muted small">${L.note}</span></div>`
                : `<div class="warnbox" style="margin-top:8px">${L.reason}${L.needs === 'weightKg' ? ' <a href="#settings" data-go="settings">افتح الإعدادات</a>' : ''}</div>`;
            })()}
            ${r.v.halves ? `<p class="muted small" style="margin-top:6px">الشوط الأول ${km(r.v.halves.first.distance)} كم · الثاني ${km(r.v.halves.second.distance)} كم</p>` : ''}
          </div>`).join('')}
      </div>

      <div class="warnbox" style="margin-top:12px">
        هذه الأرقام محسوبة بإسقاط ثنائي الأبعاد من كاميرا واحدة بعد المعايرة. الهامش المعروض يجمع خطأ المعايرة
        (${state.calib ? fmt(state.calib.rms, 2) + ' م' : '—'}) + معدل أخذ العينات + نسبة تغطية التتبع + قفزات التتبع المستبعدة.
        لا تُستخدم لقرارات حمل بدني حاسمة بدون تأكيد GPS.
      </div>`;
  },
  mount() {},
};

// #23: defensive actions are detected from possession changes and were never shown.
// The card counts confirmed events only and names the candidates it left out, so a
// number on this screen never includes something the analyst has not confirmed.
export function defensiveCard(events) {
  const dsum = defensiveSummary(events);
  const rows = [['A', 'فريقنا'], ['B', 'الخصم']];
  const any = dsum.A.total + dsum.B.total > 0;
  if (!any && !dsum.candidates) {
    return `<div class="card" style="margin-top:12px"><h3>الأفعال الدفاعية</h3>
      <p class="muted small">مفيش فعل دفاعي مؤكد في المقطع ده. الأفعال بتتولد من تغيّر حيازة متتبع: التحام لو المسافة ≤ ١.٥ م، قطع لو الكرة متحركة ≥ ٥ م/ث والمسافة ≤ ٣ م، وغير كده استعادة.</p></div>`;
  }
  return `<div class="card" style="margin-top:12px">
    <h3>الأفعال الدفاعية</h3>
    ${any ? `<table style="margin-top:8px"><thead><tr><th>الفريق</th><th>التحامات</th><th>قطع</th><th>استعادة</th><th>فقدان</th><th>الإجمالي</th></tr></thead><tbody>
      ${rows.map(([k, name]) => `<tr><td>${name}</td><td>${dsum[k].tackle}</td><td>${dsum[k].interception}</td><td>${dsum[k].recovery}</td><td>${dsum[k].loss}</td><td>${dsum[k].total}</td></tr>`).join('')}
    </tbody></table>` : '<p class="muted small">مفيش فعل دفاعي مؤكد بعد.</p>'}
    <p class="muted small" style="margin-top:6px">المصدر: تغيّر الحيازة في التتبع، والأرقام دي محسوبة من الأحداث المؤكدة بس.${
      dsum.candidates ? ` فيه <b>${dsum.candidates}</b> لمسة تغيير حيازة لسه مرشحة ومش داخلة في الجدول — <a href="#/events">راجعها في صفحة الأحداث</a>.` : ''
    }${dsum.unknownTeam ? ` و${dsum.unknownTeam} حدث من غير فريق معروف ما اتحسبش.` : ''}</p>
  </div>`;
}

/* ---------------- TACTICAL ---------------- */
export const tactical = {
  title: 'التحليل التكتيكي',
  async render() {
    if (!state.track) return requireTrack();
    const f = state.formation;
    const shape = state.shape;
    const sup = superiorityMap();
    const pr = phaseReport(state.track, dims());
    return `
      <div class="between"><h2>التحليل التكتيكي</h2><span class="muted small">${state.track.frames.length} إطار متتبع</span></div>
      ${calibBanner(state.pitchShare)}

      <div class="grid g4" style="margin-top:10px">
        ${kpi('التشكيل التقديري', f?.ok ? f.shape : '—', f?.ok ? `${f.players ?? '—'} لاعب متتبع · ${f.note ?? ''}` : (f?.reason ?? ''))}
        ${kpi('عرض الفريق', shape ? fmt(shape.width) + ' م' : '—')}
        ${kpi('عمق الفريق', shape ? fmt(shape.depth) + ' م' : '—')}
        ${kpi('التراص', shape ? fmt(shape.compactness) + ' م' : '—')}
        ${kpi('خط الدفاع (آخر لاعب)', shape?.line?.ok ? fmt(shape.line.depth) + ' م' : '—',
          shape?.line?.ok
            ? `${shape.line.linePlayers} لاعب على الخط · عرض ${fmt(shape.line.span)} م · تذبذب ${fmt(shape.line.depthSd)} م`
            : (shape?.line?.reason ?? ''))}
      </div>

      <div class="grid g2" style="margin-top:12px">
        <div class="card">
          <h3>متوسط المواضع والخطوط</h3>
          <canvas id="avgPitch" class="pitch" width="820" height="530"></canvas>
          ${f?.ok ? `<p class="muted small" style="margin-top:6px">الخطوط: ${f.lines.join(' - ')} · المسافات بين الخطوط: ${f.gaps.join(' م / ')} م</p>
          ${(() => {
            // #35: the labels drawn inside the pitch cannot be read on a phone
            // (an 11 px plate inside an 820 px canvas shown at 345 px renders at
            // ~4.6 px). The same facts are written here, in HTML, at any width.
            const fg = formationGeometry(f, state.averagePositions ?? {});
            if (!fg.ok) return '';
            const parts = fg.lines.map((line, i) => {
              const mx = line.reduce((a, p) => a + p.x, 0) / line.length;
              // each line is one unbreakable chip: the row wraps between lines, never
              // in the middle of "عمق ٥٨٫٣ م" (#35).
              return `<span style="white-space:nowrap">خط ${arDigits(i + 1)}: ${arDigits(line.length)} لاعبين · عمق ${fmt(mx)} م</span>`;
            });
            return `<p class="small" style="margin-top:4px;display:flex;flex-wrap:wrap;gap:4px 10px;line-height:1.9">${parts.join('')}</p>`;
          })()}
          <p class="muted small" style="margin-top:4px">الخطوط المتقطعة المرسومة على الملعب هي خطوط التشكيل التقديري نفسه — مرسومة، مش مكتوبة بس.</p>
          ${(typeof window !== 'undefined' && window.innerWidth < 450) ? '<p class="muted small" style="margin-top:4px">على العرض ده تسميات اللاعبين وأرقام القمصان جوه الملعب اتشالت — بتتصغر تحت ٦ بكسل ومش بتتقري. الخطوط والأرقام كلها مكتوبة فوق.</p>' : ''}` : `<p class="muted small">${f?.reason ?? ''}</p>`}
        </div>
        <div class="card">
          <h3>عرض وعمق الفريق عبر الوقت</h3>
          <canvas id="shapeChart" width="820" height="300" style="width:100%"></canvas>
          <p class="muted small">الخط الأخضر: العرض · الأزرق: العمق · كل نقطة إطار متتبع.</p>
          ${state.pressing?.ok ? `<div class="okbox" style="margin-top:8px">الضغط: ${state.pressing.label} · استعادة في الثلث الهجومي ${state.pressing.highPct}% · متوسط ارتفاع ${state.pressing.avgRecoveryX} م</div>` : '<p class="muted small">الضغط يحتاج تتبع الكرة لحساب أماكن الاستعادة.</p>'}
        </div>
      </div>

      <div class="grid g2" style="margin-top:12px">
        <div class="card">
          <h3>التفوق العددي حسب الثلث</h3>
          ${sup ? `<table><thead><tr><th>الثلث</th><th>فريقنا</th><th>الخصم</th></tr></thead><tbody>
            ${Object.entries(sup).map(([z, t]) => `<tr><td>${({ def: 'دفاعي', mid: 'أوسط', att: 'هجومي' })[z] ?? z}</td>
              <td>${t.A ?? 0}%</td><td>${t.B ?? 0}%</td></tr>`).join('')}</tbody></table>` : '<p class="muted small">غير متاح</p>'}
        </div>
        <div class="card">
          <h3>شبكة التمريرات</h3>
          ${(() => {
            const net = passingNet();
            const links = net.topLinks.filter(([, n]) => n > 0);
            if (!links.length) return '<p class="muted small">لا توجد تمريرات مؤكدة بعد. سجّل التمريرات في صفحة الأحداث.</p>';
            return `<table><thead><tr><th>من</th><th>إلى</th><th>عدد</th></tr></thead><tbody>
              ${links.map(([k, n]) => { const [a, b] = k.split('>'); return `<tr><td>${state.players.find(p => p.id === a)?.name ?? a}</td><td>${state.players.find(p => p.id === b)?.name ?? b}</td><td>${n}</td></tr>`; }).join('')}
            </tbody></table>`;
          })()}
        </div>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>مراحل اللعب والتحولات والكرات الثانية</h3>
        <div class="grid g4" style="margin-top:8px">
          ${kpi('حيازة فريقنا', pr.share ? pr.share.A + '%' : '—', pr.share ? 'من ' + pr.coverage + '% من الإطارات' : 'الكرة لم تكن معروفة بما يكفي')}
          ${kpi('عدد التحولات', pr.transitionCount, pr.unconfirmedChanges ? pr.unconfirmedChanges + ' لمسة لم تُحتسب (أقل من 2 ثانية)' : 'كل تغيير مصحوب بسيطرة 2 ثانية أو أكثر')}
          ${kpi('استعادها فريقنا', pr.wonByUs)}
          ${kpi('الكرات الثانية', pr.secondBallCount, pr.secondBallCount ? 'فريقنا ' + pr.secondBallsWon + ' · الخصم ' + (pr.secondBallCount - pr.secondBallsWon) : '')}
        </div>
        ${pr.phases.length ? `<table style="margin-top:10px"><thead><tr><th>البداية</th><th>الفريق</th><th>المدة</th><th>الثلث</th></tr></thead><tbody>
          ${pr.phases.slice(0, 12).map(x => `<tr><td><a href="#/video?t=${x.start}" title="افتح المقطع عند هذه اللحظة">${timeFmt(x.start)}</a></td><td>${x.team === 'A' ? 'فريقنا' : x.team === 'B' ? 'الخصم' : '—'}</td><td>${x.seconds} ث</td><td>${({ defensive: 'دفاعي', middle: 'أوسط', final: 'هجومي' })[x.third] ?? '—'}${x.thirdPct ? ` <span class="muted small">(${x.thirdPct.defensive}/${x.thirdPct.middle}/${x.thirdPct.final}%)</span>` : ''}</td></tr>`).join('')}
        </tbody></table>` : ''}
        ${pr.transitions.length ? `<div style="margin-top:10px"><p class="muted small">التحولات (اضغط الوقت لتشاهد اللحظة):</p>
          <p class="small" style="line-height:2">${pr.transitions.slice(0, 12).map(x => `<a href="#/video?t=${x.t}" style="display:inline-block;margin:2px 4px;padding:2px 8px;border:1px solid var(--line);border-radius:12px;text-decoration:none">${timeFmt(x.t)} · ${x.from === 'A' ? 'فريقنا' : 'الخصم'} ← ${x.to === 'A' ? 'فريقنا' : 'الخصم'}</a>`).join('')}</p></div>` : ''}
        ${pr.notes.map(n => `<p class="muted small">${n}</p>`).join('')}
      </div>

      ${(() => {
        // #18: a set piece is a shape, not a label. Numbers come from the tracked
        // frame nearest the event, and a missing frame is written on screen.
        const moments = setPieceMoments(state.events ?? [], state.track?.frames ?? []);
        if (!moments.length) {
          return `<div class="card" style="margin-top:12px"><h3>تحليل الكرات الثابتة</h3>
            <p class="muted small">مفيش كرة ثابتة مسجلة في المقطع ده. الأنواع اللي بتتحسب: ركنية، ركلة حرة، ركلة جزاء، رمية تماس.</p></div>`;
        }
        const withFrame = moments.find(m => m.frame);
        if (!withFrame) {
          return `<div class="card" style="margin-top:12px"><h3>تحليل الكرات الثابتة</h3>
            <p class="muted small">${moments.length} كرة ثابتة مسجلة، ومفيش إطار متتبع قريب من أي منها — ${moments[0].reason}</p></div>`;
        }
        const attackDir = state.match?.attackDir ?? 1;
        const teams = Object.fromEntries(trackPlayers().map(p => [p.id, p.team]));
        const us = setPieceShape(withFrame.frame, { dims: dims(), attackDir, team: 'A', teams });
        const them = setPieceShape(withFrame.frame, { dims: dims(), attackDir, team: 'B', teams });
        return `<div class="card" style="margin-top:12px">
          <h3>تحليل الكرات الثابتة — ${EVENT_TYPES[withFrame.type]?.name ?? withFrame.type} عند ${timeFmt(withFrame.t)}</h3>
          <div class="grid g4" style="margin-top:8px">
            ${kpi('في منطقة الجزاء (فريقنا)', us.ok ? us.inBox : '—', us.ok ? `من ${us.players} متتبع · جوه الست ياردة ${us.sixYard}` : us.reason)}
            ${kpi('الكرة الثانية (فريقنا)', us.ok ? us.secondBall : '—', us.ok ? us.note : '')}
            ${kpi('أقرب لاعب للكرة', us.ok && us.nearestToBall ? `${us.nearestToBall.m} م` : '—', us.ok ? 'مسافة أفقية على أرض الملعب' : 'الكرة مش متتبعة في الإطار ده')}
            ${kpi('في منطقة الجزاء (الخصم)', them.ok ? them.inBox : '—', them.ok ? `من ${them.players} متتبع · انتشار ${them.inBoxSpread} م` : them.reason)}
          </div>
        </div>`;
      })()}

      ${defensiveCard(state.events ?? [])}

      <div class="card" style="margin-top:12px">
        <h3>قراءة تكتيكية من البيانات</h3>
        <ul class="small" style="line-height:2;padding-right:16px">
          ${shape ? `<li>كتلة الفريق تقع عند ${shape.blockHeight}% من طول الملعب (${shape.blockHeight > 55 ? 'مرتفعة' : shape.blockHeight > 40 ? 'متوسطة' : 'منخفضة'}).</li>` : ''}
          ${shape?.line?.ok ? `<li>خط الدفاع (آخر لاعب) عند ${fmt(shape.line.depth)} م من مرماه (تذبذب ${fmt(shape.line.depthSd)} م)، وعلى الخط ${shape.line.linePlayers} لاعب بعرض ${fmt(shape.line.span)} م.</li>` : (shape?.line?.reason ? `<li>${shape.line.reason}</li>` : '')}

          ${shape ? `<li>عرض ${fmt(shape.width)} م ± ${fmt(shape.widthSd)} — ${shape.width > 42 ? 'فريق يلعب بعرض كبير ويستغل الأطراف' : 'فريق يلعب بمساحة ضيقة ويميل للعمق'}.</li>` : ''}
          ${f?.ok ? `<li>تقدير التشكيل ${f.shape} من متوسط مواضع ${f.players ?? '—'} لاعبًا متتبعًا${f.gk ? ' (الحارس مش داخل في الخطوط)' : ''}.</li>` : ''}
          ${state.occupancy ? `<li>تغطية المساحات ${state.occupancy.coveragePct}% من خلايا الملعب، وثلث هجومي ${state.occupancy.third.att}%.</li>` : ''}
        </ul>
      </div>`;
  },
  mount(root) {
    const cv = $('#avgPitch', root);
    if (cv) {
      const c = cv.getContext('2d');
      // #35: on a 390 px phone the 820 px canvas is drawn 345 px wide (scale 0.42),
      // so an 11 px label plate lands at ~4.6 px and a 13 px shirt number at ~5.5 px.
      // Below 450 px the plates and the numbers inside the discs are dropped; the
      // same facts (lines, counts, depth per line) are printed under the drawing in
      // HTML, which does not scale with the canvas.
      const cw = cv.clientWidth || cv.width;
      const narrow = cw > 0 && cw < 450;
      drawPitch(c, cv.width, cv.height, dims(), { showGrid: false });
      const m = pitchMapper(cv.width, cv.height, dims());
      const ap = state.averagePositions ?? {};
      const roster = trackPlayers();
      const D = dims();
      // Every plate is measured and placed against the real pitch rectangle:
      // a fixed offset just moved the overlap around.
      const bounds = {
        x0: m.X(0) + 2, y0: m.Y(0) + 2,
        x1: m.X(D.length) - 2, y1: m.Y(D.width) - 2,
      };
      const discs = markersFor(roster, state.track?.frames ?? [], ap, m);
      c.font = 'bold 11px sans-serif';
      for (const d of discs) d.w = Math.ceil(c.measureText(d.label).width) + 6;
      const items = discs.map(d => ({ id: d.id, x: d.x, y: d.y, r: d.r, w: d.w, h: 16 }));

      // Formation line labels are anchored above the topmost player of their
      // line, so they sit outside the discs instead of beside one.
      const fg = formationGeometry(state.formation, ap);
      const lineTexts = [];
      if (fg.ok) {
        c.font = 'bold 12px sans-serif';
        fg.lines.forEach((line, i) => {
          if (!line.length) return;
          const top = line.reduce((a, b) => (m.Y(b.y) < m.Y(a.y) ? b : a), line[0]);
          const txt = `خط ${arDigits(i + 1)} · ${arDigits(line.length)} لاعبين`;
          lineTexts.push({ txt, x: m.X(top.x), y: m.Y(top.y) });
          items.push({ id: 'line' + i, x: m.X(top.x), y: m.Y(top.y), r: 12, w: Math.ceil(c.measureText(txt).width) + 8, h: 17 });
        });
      }

      const placed = layoutLabels(items, bounds, { pad: 4 });
      const at = id => placed.find(p => p.id === id);

      // formation lines first, so no plate sits on top of a line
      if (fg.ok) {
        const cols = ['rgba(57,217,138,.65)', 'rgba(90,169,255,.65)', 'rgba(255,196,61,.65)'];
        fg.lines.forEach((line, i) => {
          if (line.length > 1) {
            c.beginPath();
            line.forEach((p, j) => (j ? c.lineTo(m.X(p.x), m.Y(p.y)) : c.moveTo(m.X(p.x), m.Y(p.y))));
            c.strokeStyle = cols[i] ?? '#9aa4b2'; c.lineWidth = narrow ? 4 : 3; c.setLineDash([9, 7]); c.stroke(); c.setLineDash([]);
          }
        });
      }

      for (const d of discs) {
        const R = narrow ? 14 : d.r;
        c.beginPath(); c.arc(d.x, d.y, R, 0, Math.PI * 2);
        c.fillStyle = d.color; c.fill();
        if (!narrow) {
          c.font = 'bold 13px sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
          c.lineWidth = 3; c.strokeStyle = 'rgba(4,18,11,.9)';
          c.strokeText(d.num, d.x, d.y);
          c.fillStyle = '#ffffff'; c.fillText(d.num, d.x, d.y);
        }
      }
      const plate = (box, text, color) => {
        c.fillStyle = 'rgba(7,12,20,.88)';
        c.fillRect(box.x, box.y, box.w, box.h);
        c.strokeStyle = 'rgba(90,120,160,.5)'; c.lineWidth = 1;
        c.strokeRect(box.x + .5, box.y + .5, box.w - 1, box.h - 1);
        c.fillStyle = color; c.font = 'bold 11px sans-serif';
        c.textAlign = 'left'; c.textBaseline = 'middle';
        c.fillText(text, box.x + 3, box.y + box.h / 2 + 0.5);
      };
      if (!narrow) for (const d of discs) {
        const b = at(d.id);
        if (b) plate(b, d.label, d.team === 'A' ? '#cfe3ff' : '#bcd8ff');
      }
      if (fg.ok && !narrow) {
        const cols = ['#7ee2b8', '#8fc4ff', '#ffd166'];
        lineTexts.forEach((lt, i) => {
          const b = at('line' + i);
          if (b) plate(b, lt.txt, cols[i] ?? '#cfe3ff');
        });
      }
      const clash = narrow ? 0 : labelCollisions(items, placed);
      if (clash) {
        c.fillStyle = '#f0b429'; c.font = 'bold 11px sans-serif';
        c.textAlign = 'left'; c.textBaseline = 'bottom';
        c.fillText(`تعذر ترتيب ${clash} تسمية بدون تقاطع على المساحة الحالية`, bounds.x0 + 4, bounds.y1 - 4);
      }
    }
    const ch = $('#shapeChart', root);
    if (ch && state.shape?.series?.length) {
      const c = ch.getContext('2d');
      const s = state.shape.series;
      const w = ch.width, h = ch.height;
      const L = 62, R = 12, T = 22, B = 34;
      const vals = s.flatMap(p => [p.width, p.depth]).filter(Number.isFinite);
      const lo0 = Math.min(...vals), hi0 = Math.max(...vals);
      const niceStep = (raw) => {
        const p = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, raw))));
        const n = raw / p;
        return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
      };
      // #17 fix: the vertical scale comes from the data range, not from zero, so
      // a 2 m change is visible; the axis is labelled in metres with gridlines.
      const step = niceStep(Math.max(1, hi0 - lo0) / 4);
      const lo = Math.floor((lo0 - step * 0.4) / step) * step;
      const hi = Math.ceil((hi0 + step * 0.4) / step) * step;
      const X = i => L + (i / Math.max(1, s.length - 1)) * (w - L - R);
      const Y = v => h - B - ((v - lo) / (hi - lo)) * (h - T - B);
      const paint = (k) => {
        const vis = visiblePrefix(s, k);
        c.clearRect(0, 0, w, h);
        c.textAlign = 'right'; c.textBaseline = 'middle';
        for (let v = lo; v <= hi + 1e-9; v += step) {
          const y = Y(v);
          c.strokeStyle = 'rgba(34,49,74,.85)'; c.lineWidth = 1;
          c.beginPath(); c.moveTo(L, y); c.lineTo(w - R, y); c.stroke();
          c.fillStyle = '#8fa3bf'; c.font = '11px sans-serif';
          c.fillText(fmt(v, step < 1 ? 1 : 0), L - 8, y);
        }
        c.strokeStyle = '#22314a'; c.lineWidth = 1;
        c.beginPath(); c.moveTo(L, T); c.lineTo(L, h - B); c.lineTo(w - R, h - B); c.stroke();
        c.fillStyle = '#8fa3bf'; c.font = '11px sans-serif'; c.textAlign = 'left';
        c.fillText('متر', 4, T - 14);
        c.textAlign = 'center'; c.textBaseline = 'top';
        for (let q = 0; q <= 4; q++) {
          const i = Math.round((q / 4) * (s.length - 1));
          const t = s[i]?.t;
          c.fillText(t == null ? String(i + 1) : `${fmt(t, 0)}ث`, X(i), h - B + 7);
        }
        for (const [key, color] of [['width', '#39d98a'], ['depth', '#4aa8ff']]) {
          c.beginPath(); c.strokeStyle = color; c.lineWidth = 2;
          vis.forEach((p, i) => i ? c.lineTo(X(i), Y(p[key])) : c.moveTo(X(i), Y(p[key])));
          c.stroke();
        }
        if (k < 1) {
          c.fillStyle = '#f0b429'; c.textAlign = 'left'; c.textBaseline = 'top';
          c.fillText(`بيرسم… ${Math.round(k * 100)}%`, L + 8, T);
        }
      };
      // #37: the chart draws itself along the clip instead of appearing as a
      // finished picture, so the movement reads as movement.
      let t0 = null;
      const tick = (ts) => {
        if (t0 == null) t0 = ts;
        const k = Math.min(1, (ts - t0) / 900);
        paint(k);
        if (k < 1) requestAnimationFrame(tick);
      };
      paint(0);
      requestAnimationFrame(tick);
    }
  },
};

/* ---------------- SET PIECES ---------------- */
export const setpiece = {
  title: 'الكرات الثابتة',
  async render() {
    if (!state.match) return empty('اختر مباراة أولًا.');
    const sp = state.events.filter(e => ['corner', 'free_kick', 'penalty', 'throw_in'].includes(e.type) && e.status !== 'rejected');
    const goalsSP = state.events.filter(e => e.type === 'goal' && e.fromSetPiece);
    // What came of each set piece, computed from the events that follow it. The
    // window is printed next to the number so nobody has to guess what "produced
    // a shot" means.
    const so = setPieceOutcomes(state.events, { window: 10 });
    const soByT = new Map(so.rows.map(r => [String(r.t), r]));
    const outcomeCell = (e) => {
      if (e.outcome) return e.outcome;
      const r = soByT.get(String(e.t));
      if (!r) return '—';
      if (!r.outcome) return `<span class="muted">مفيش تسديدة خلال ${so.window} ث</span>`;
      return `${r.outcome === 'goal' ? 'هدف' : 'تسديدة'} بعد ${fmt(r.gap, 0)} ث`;
    };
    const by = {};
    for (const e of sp) by[e.type] = (by[e.type] ?? 0) + 1;
    return `
      <div class="between"><h2>تحليل الكرات الثابتة</h2><span class="muted small">${sp.length} حالة مسجلة</span></div>
      ${calibBanner(state.pitchShare)}
      <div class="grid g4" style="margin-top:10px">
        ${kpi('ركنيات', by.corner ?? 0)}${kpi('ركلات حرة', by.free_kick ?? 0)}
        ${kpi('رميات تماس', by.throw_in ?? 0)}${kpi('أهداف من ثابتة', goalsSP.length)}
      </div>
      <div class="card" style="margin-top:10px">
        <div class="between"><h3>اللي أنتجته الكرات الثابتة</h3>
          <span class="badge ${so.withShot ? 'ok' : ''}">${so.ok ? `${so.withShot} من ${so.total} أنتجت تسديدة` : 'مفيش كرات ثابتة'}</span></div>
        <p class="muted small" style="margin-top:6px">القياس: أول تسديدة أو هدف <b>لنفس الفريق</b> خلال <b>${so.window} ثواني</b> بعد التنفيذ. اللي ملوش تسديدة مكتوب عليها كده — الكرة الثابتة مش خطيرة لمجرد إنها حصلت.</p>
        ${so.ok ? `<div class="grid g4" style="margin-top:8px">
          ${kpi('نسبة الإنتاج', so.share + '%')}${kpi('أهداف من التسلسل', so.goals)}${kpi('من غير تسديدة', so.total - so.withShot)}${kpi('إجمالي الثابتة', so.total)}
        </div>` : ''}
      </div>
      <div class="card" style="margin-top:12px">
        <h3>خريطة أماكن التنفيذ</h3>
        <canvas id="spPitch" class="pitch" width="1050" height="680"></canvas>
        <p class="muted small" style="margin-top:6px">كل نقطة موضع تنفيذ كرة ثابتة (بالأمتار). اللون: أخضر فريقنا · أزرق الخصم.</p>
      </div>
      <div class="card" style="margin-top:12px">
        <h3>السجل</h3>
        <div class="table-wrap"><table><thead><tr><th>الوقت</th><th>النوع</th><th>الفريق</th><th>اللاعب</th><th>الموقع</th><th>النتيجة</th></tr></thead>
        <tbody>${sp.length ? sp.map(e => `<tr><td class="mono">${timeFmt(e.t)}</td><td>${EVENT_TYPES[e.type]?.name}</td>
          <td>${e.team === 'B' ? 'الخصم' : 'فريقنا'}</td><td>${state.players.find(p => p.id === e.playerId)?.name ?? '—'}</td>
          <td class="muted">${e.x != null ? fmt(e.x, 0) + '، ' + fmt(e.y, 0) : '—'}</td>
          <td>${outcomeCell(e)}</td></tr>`).join('')
          : '<tr><td colspan="6" class="muted">لا توجد كرات ثابتة مسجلة. سجّلها من صفحة الأحداث.</td></tr>'}</tbody></table></div>
        <p class="muted small" style="margin-top:8px">لتحليل التمركز والتحركات داخل الكرة الثابتة، سجّل الكرة الثابتة ثم استخدم صفحة الخرائط الحرارية على الفترة الزمنية الخاصة بها.</p>
      </div>`;
  },
  mount(root) {
    const cv = $('#spPitch', root);
    if (!cv) return;
    const c = cv.getContext('2d');
    drawPitch(c, cv.width, cv.height, dims());
    const m = pitchMapper(cv.width, cv.height, dims());
    for (const e of state.events.filter(x => ['corner', 'free_kick', 'penalty', 'throw_in'].includes(x.type) && x.x != null)) {
      c.beginPath(); c.arc(m.X(e.x), m.Y(e.y), 6, 0, Math.PI * 2);
      c.fillStyle = e.team === 'B' ? '#4aa8ff' : '#39d98a'; c.fill();
    }
  },
};

/* ---------------- COMPARE ---------------- */
export const compare = {
  title: 'المقارنات',
  async render() {
    if (!state.match) return empty('اختر مباراة أولًا.');
    if (state.players.length < 2) {
      return `<h2>مقارنة اللاعبين</h2>
        <div class="warnbox" style="margin-top:10px">مقارنة اللاعبين محتاجة لاعبين مسجلين في فريق المباراة دي — مسجّل حاليًا ${arDigits(state.players.length)} لاعب. سجّل لاعبين على الأقل اتنين عشان المقارنة تتحسب.</div>
        <button class="btn" style="margin-top:10px" data-go="players">اللاعبون</button>`;
    }
    const opts = state.players.map(p => `<option value="${p.id}">${p.name}</option>`).join('');
    return `
      <h2>مقارنة اللاعبين</h2>
      <div class="row" style="margin-top:10px">
        <label class="field">اللاعب الأول<select id="c1">${opts}</select></label>
        <label class="field">اللاعب الثاني<select id="c2">${opts}</select></label>
        <button class="btn small" id="doCompare">قارن</button>
      </div>
      <div id="cmpOut" style="margin-top:12px"></div>`;
  },
  mount(root) {
    const run = () => {
      // Same family as the heat page: the render can return the "pick a match"
      // empty state, and mount still runs. Without this the compare page shows a
      // crash instead of "اختر مباراة أولًا".
      const els = readAll($, root, ['#c1', '#c2']);
      if (!els) return;
      const v1 = els['#c1'].value, v2 = els['#c2'].value;
      if (!v1 || !v2 || v1 === v2) {
        // Both selects start on the same player. Saying why beats firing
        // "اختر لاعبين مختلفين" before the user has touched anything.
        const out = $('#cmpOut', root);
        if (out) out.innerHTML = '<p class="muted small">اختار لاعبين اتنين مختلفين واضغط «قارن».</p>';
        return;
      }
      const a = state.players.find(p => p.id === els['#c1'].value);
      const b = state.players.find(p => p.id === els['#c2'].value);
      if (!a || !b) return;
      if (a.id === b.id) { toast('اختر لاعبين مختلفين', 'warn'); return; }
      const out = $('#cmpOut', root); if (!out) return;
      const evA = state.events.filter(e => e.playerId === a.id && e.status !== 'rejected');
      const evB = state.events.filter(e => e.playerId === b.id && e.status !== 'rejected');
      const phA = state.physical?.perPlayer?.[a.trackId] ?? null;
      const phB = state.physical?.perPlayer?.[b.trackId] ?? null;
      const rA = ratePlayer({ events: evA, physical: phA });
      const rB = ratePlayer({ events: evB, physical: phB });
      const row = (label, va, vb) => `<tr><td>${label}</td><td class="mono">${va}</td><td class="mono">${vb}</td></tr>`;
      out.innerHTML = `
        <div class="card"><div class="table-wrap"><table>
          <thead><tr><th>المؤشر</th><th>${a.name}</th><th>${b.name}</th></tr></thead><tbody>
          ${row('التقييم', rA.ok ? rA.rating + '/10' : '—', rB.ok ? rB.rating + '/10' : '—')}
          ${row('أحداث مسجلة', evA.length, evB.length)}
          ${row('تمريرات ناجحة', evA.filter(e => e.type === 'pass').length, evB.filter(e => e.type === 'pass').length)}
          ${row('تمريرات خاطئة', evA.filter(e => e.type === 'pass_fail').length, evB.filter(e => e.type === 'pass_fail').length)}
          ${row('تسديدات', evA.filter(e => ['shot', 'shot_on'].includes(e.type)).length, evB.filter(e => ['shot', 'shot_on'].includes(e.type)).length)}
          ${row('استعادات', evA.filter(e => e.type === 'recovery').length, evB.filter(e => e.type === 'recovery').length)}
          ${row('فقدان الكرة', evA.filter(e => e.type === 'loss').length, evB.filter(e => e.type === 'loss').length)}
          ${row('المسافة (كم)', phA ? km(phA.distance) : '—', phB ? km(phB.distance) : '—')}
          ${row('أقصى سرعة', phA ? fmt(phA.maxSpeed) : '—', phB ? fmt(phB.maxSpeed) : '—')}
          ${row('انطلاقات', phA?.sprints ?? '—', phB?.sprints ?? '—')}
          ${row('هامش الخطأ', phA ? '±' + phA.marginPct + '%' : '—', phB ? '±' + phB.marginPct + '%' : '—')}
        </tbody></table></div></div>
        <div class="grid g2" style="margin-top:10px">
          <div class="card"><h3>${a.name}</h3><p class="small">${rA.ok ? rA.reasons.join('<br>') : rA.note}</p></div>
          <div class="card"><h3>${b.name}</h3><p class="small">${rB.ok ? rB.reasons.join('<br>') : rB.note}</p></div>
        </div>`;
    };
    $('#doCompare', root)?.addEventListener('click', run);
    run();
    $$('[data-go]', root).forEach(b => b.addEventListener('click', () => { location.hash = '#/' + b.dataset.go; }));
  },
};

/* ---------------- REPORTS ---------------- */
export const reports = {
  title: 'التقارير',
  async render() {
    if (!state.match) return empty('اختر مباراة أولًا.');
    const saved = await db.byIndex('reports', 'matchId', state.matchId);
    return `
      <div class="between"><h2>التقارير</h2>
        <div class="row">
          <button class="btn small" id="build">بناء التقرير</button>
          <button class="btn small ghost" id="print" disabled>طباعة / PDF</button>
          <button class="btn small ghost" id="csv" disabled>أحداث CSV</button>
          <button class="btn small ghost" id="csv2" disabled>مؤشرات CSV</button>
          <button class="btn small ghost" id="json" disabled>JSON</button>
          <button class="btn small ghost" id="xlsx" disabled>Excel</button>
          <button class="btn small ghost" id="pptx" disabled>PowerPoint</button>
        </div></div>
      <p class="muted small" style="margin-top:6px">التقرير يُبنى من بيانات هذه المباراة فقط: الأحداث المؤكدة + المؤشرات المحسوبة من التتبع.</p>
      <div class="card" style="margin-top:10px;padding:0;overflow:hidden">
        <iframe id="preview" style="width:100%;height:70vh;border:0;background:#fff"></iframe>
      </div>
      ${saved.length ? `<p class="muted small" style="margin-top:8px">${saved.length} تقرير محفوظ سابقًا لهذه المباراة.</p>` : ''}`;
  },
  mount(root) {
    let current = null;
    const enable = on => ['print', 'csv', 'csv2', 'json', 'xlsx', 'pptx'].forEach(id => { const b = $('#' + id, root); if (b) b.disabled = !on; });
    $('#build', root)?.addEventListener('click', async () => {
      current = buildReport({
        match: state.match, team: state.team, players: state.players, events: state.events,
        physical: state.physical, shape: state.shape, occupancy: state.occupancy,
        summary: state.summary, pressing: state.pressing, calib: state.calib,
        phases: state.track ? phaseReport(state.track, state.match?.pitch ?? { length: 105, width: 68 }) : null,
        manualShare: state.trackManual ?? null,
      });
      const html = reportHTML(current);
      $('#preview', root).srcdoc = html;
      enable(true);
      await db.put('reports', {
        matchId: state.matchId, createdAt: current.generatedAt,
        summary: current.summary, players: current.rows.length, events: current.events.length,
      });
      toast('تم بناء التقرير', 'ok');
    });
    $('#print', root)?.addEventListener('click', () => {
      if (!current) return;
      const w = window.open('', '_blank');
      if (!w) { toast('المتصفح منع النافذة — استخدم تحميل HTML', 'warn'); return; }
      w.document.write(reportHTML(current));
      w.document.close();
      setTimeout(() => w.print(), 400);
    });
    $('#csv', root)?.addEventListener('click', () => current && download(`fis-events-${Date.now()}.csv`, eventsCSV(current), 'text/csv;charset=utf-8'));
    $('#csv2', root)?.addEventListener('click', () => current && download(`fis-metrics-${Date.now()}.csv`, metricsCSV(current), 'text/csv;charset=utf-8'));
    $('#json', root)?.addEventListener('click', () => current && download(`fis-report-${Date.now()}.json`, reportJSON(current), 'application/json'));
    $('#xlsx', root)?.addEventListener('click', () => {
      if (!current) return;
      const bytes = buildWorkbook(current);
      download(`fis-report-${Date.now()}.xlsx`, bytes, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      toast('ملف Excel جاهز (4-5 أوراق)', 'ok');
    });
    $('#pptx', root)?.addEventListener('click', () => {
      if (!current) return;
      const bytes = buildDeck(current);
      download(`fis-report-${Date.now()}.pptx`, bytes, 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
      toast('عرض PowerPoint جاهز', 'ok');
    });
  },
};
