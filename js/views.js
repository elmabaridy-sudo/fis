// Screens: home, teams, players, matches, analyst, integrations, settings.
import * as db from './db.js';
import { require as requirePerm } from './access.js';
import { state, loadMatch, setMatch, analystContext } from './state.js';
import { $, $$, el, toast, modal, fmt, km, dateFmt, bytes, kpi, empty, download, matchTitle } from './ui.js';
import { answer, SAMPLE_QUESTIONS } from './analyst.js';
import { CATEGORIES, STATUSES, seedIntegrations, stats as intStats } from './integrations.js';
import { EVENT_TYPES } from './events.js';
import { backupLevel, backupAgeDays } from './core/backup-policy.js';
import { backupDownload, backupShare, canShareFile } from './backup-io.js';

const POSITIONS = ['حارس مرمى', 'ظهير أيمن', 'ظهير أيسر', 'قلب دفاع', 'وسط مدافع', 'وسط', 'صانع ألعاب', 'جناح أيمن', 'جناح أيسر', 'مهاجم'];

/* ---------------- HOME ---------------- */
export const home = {
  title: 'الرئيسية',
  async render() {
    const [teams, players, matches, events, reports, integ] = await Promise.all([
      db.all('teams'), db.all('players'), db.all('matches'), db.all('events'), db.all('reports'), db.all('integrations'),
    ]);
    const est = await db.storageEstimate();
    const m = state.match;
    const confirmed = events.filter(e => e.status === 'confirmed').length;
    const candidates = events.filter(e => e.status === 'candidate').length;

    return `
      <div class="grid g4">
        ${kpi('الفرق', teams.length)}
        ${kpi('اللاعبون', players.length)}
        ${kpi('المباريات', matches.length)}
        ${kpi('أحداث مؤكدة', confirmed, candidates ? `${candidates} مرشح بانتظار التأكيد` : '')}
      </div>

      <div class="card" style="margin-top:12px">
        <div class="between">
          <h2>المباراة النشطة</h2>
          <button class="btn small ghost" id="goMatches">كل المباريات</button>
        </div>
        ${m ? `
          <div class="item" id="activeMatch" style="margin-top:8px">
            <div>
              <strong>${matchTitle(m)}</strong>
              <div class="muted small">${dateFmt(m.date)} · ${m.competition ?? ''} · ${state.team?.name ?? ''}</div>
            </div>
            <div class="row">
              <span class="badge ${state.video ? 'ok' : ''}">${state.video ? 'فيديو ✓' : 'بلا فيديو'}</span>
              <span class="badge ${state.calib ? 'ok' : ''}">${state.calib ? 'معايرة ✓' : 'بلا معايرة'}</span>
              <span class="badge ${state.track ? 'ok' : ''}">${state.track ? 'تتبع ✓' : 'بلا تتبع'}</span>
            </div>
          </div>
          <div class="row" style="margin-top:10px">
            <button class="btn small" data-go="video">تحليل الفيديو</button>
            <button class="btn small ghost" data-go="events">تسجيل الأحداث</button>
            <button class="btn small ghost" data-go="physical">الأداء البدني</button>
            <button class="btn small ghost" data-go="reports">التقارير</button>
          </div>` : empty('لا توجد مباراة محددة بعد.', '<button class="btn" data-go="matches">أنشئ مباراة</button>')}
      </div>

      <div class="grid g2" style="margin-top:12px">
        <div class="card">
          <h3>ما يعمل فعلاً الآن</h3>
          <ul class="muted small" style="line-height:2;padding-right:16px;margin:0">
            <li>قاعدة بيانات محلية دائمة (IndexedDB) — تعمل بدون إنترنت.</li>
            <li>استيراد فيديو، معايرة الملعب بالهوموغرافي، تتبع اللاعبين والكرة.</li>
            <li>مسافات وسرعات وانطلاقات محسوبة من الإحداثيات مع هامش خطأ.</li>
            <li>خرائط حرارية واحتلال مساحات، شكل تكتيكي وتشكيل تقديري.</li>
            <li>تسجيل أحداث بدقة الإطار + استخراج مرشحين من التتبع.</li>
            <li>تقارير HTML/PDF/CSV/JSON من بيانات المباراة نفسها.</li>
          </ul>
        </div>
        <div class="card">
          <h3>حدود حقيقية (لا نخفيها)</h3>
          <ul class="muted small" style="line-height:2;padding-right:16px;margin:0">
            <li>التتبع الحالي يحتاج أن تبدأه أنت بالنقر على اللاعبين، ثم يحافظ عليه.</li>
            <li>لا يوجد تعرف تلقائي على أرقام القمصان.</li>
            <li>الكاميرا الواحدة تعطي هامش خطأ في المسافات، ويُعرض مع كل رقم.</li>
            <li>التحليل التلقائي الكامل من فيديو خام يحتاج سيرفر GPU — التفاصيل في صفحة الإعدادات.</li>
            <li>بث المنصات الخارجية (HLS) يعمل فقط من مصدر يسمح بالوصول (CORS) وبدون DRM.</li>
          </ul>
        </div>
      </div>

      <div class="card" style="margin-top:12px">
        <div class="between"><h3>التخزين على الجهاز</h3><span class="muted small">${est ? `${bytes(est.usage)} من ${bytes(est.quota)}` : 'غير متاح'}</span></div>
        ${est ? `<div class="bar" style="margin-top:8px"><span style="width:${Math.min(100, est.pct)}%"></span></div>` : ''}
        <p class="muted small" style="margin-top:8px">الفيديوهات هي أكبر مستهلك. احذف فيديو مباراة قديمة من صفحة المباريات إذا امتلأ الجهاز.</p>
      </div>
    `;
  },
  mount(root) {
    $('#goMatches', root)?.addEventListener('click', () => location.hash = '#/matches');
    $('#activeMatch', root)?.addEventListener('click', () => location.hash = '#/video');
    $$('[data-go]', root).forEach(b => b.addEventListener('click', () => location.hash = '#/' + b.dataset.go));
  },
};

/* ---------------- TEAMS ---------------- */
export const teams = {
  title: 'الفرق',
  async render() {
    const rows = await db.all('teams');
    const players = await db.all('players');
    return `
      <div class="between"><h2>الفرق والأندية</h2><button class="btn small" id="addTeam">+ فريق جديد</button></div>
      <div class="list" style="margin-top:10px">
        ${rows.length ? rows.map(t => `
          <div class="item" data-id="${t.id}">
            <div><strong>${t.name}</strong><div class="muted small">${t.category ?? ''} ${t.city ? '· ' + t.city : ''}</div></div>
            <div class="row"><span class="pill">${players.filter(p => p.teamId === t.id).length} لاعب</span>
            <span class="badge" style="background:${t.color ?? '#39d98a'}22;color:${t.color ?? '#39d98a'}">${t.color ?? ''}</span></div>
          </div>`).join('') : empty('لا توجد فرق بعد.')}
      </div>`;
  },
  mount(root) {
    $('#addTeam', root)?.addEventListener('click', () => teamForm());
    $$('.item', root).forEach(it => it.addEventListener('click', async () => {
      const t = await db.get('teams', it.dataset.id);
      teamForm(t);
    }));
  },
};

function teamForm(team = {}) {
  const m = modal({
    title: team.id ? 'تعديل فريق' : 'فريق جديد',
    body: `
      <label class="field">اسم الفريق<input id="tName" value="${team.name ?? ''}" placeholder="مثال: فريق الناشئين"></label>
      <label class="field">الفئة<select id="tCat">${['رجال', 'ناشئون', 'شباب', 'سيدات', 'أكاديمية'].map(c => `<option ${team.category === c ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
      <label class="field">المدينة<input id="tCity" value="${team.city ?? ''}"></label>
      <label class="field">لون الفريق<input id="tColor" type="color" value="${team.color ?? '#39d98a'}"></label>`,
    actions: [
      { label: 'حفظ', onClick: async () => {
        const name = $('#tName').value.trim();
        if (!name) { toast('اسم الفريق مطلوب', 'err'); return false; }
        await db.put('teams', { ...team, name, category: $('#tCat').value, city: $('#tCity').value.trim(), color: $('#tColor').value });
        await db.audit('مدرب', 'حفظ فريق', name);
        toast('تم حفظ الفريق', 'ok');
        location.reload();
      } },
      { label: 'إلغاء', kind: 'ghost' },
    ],
  });
  return m;
}

/* ---------------- PLAYERS ---------------- */
export const players = {
  title: 'اللاعبون',
  async render() {
    const [rows, teams] = await Promise.all([db.all('players'), db.all('teams')]);
    const teamName = id => teams.find(t => t.id === id)?.name ?? '—';
    const q = state._playerFilter ?? '';
    const list = rows.filter(p => !q || p.name.includes(q));
    return `
      <div class="between"><h2>اللاعبون (${rows.length})</h2><button class="btn small" id="addPlayer">+ لاعب جديد</button></div>
      <div class="row" style="margin:10px 0">
        <input id="search" placeholder="بحث بالاسم…" value="${q}" style="max-width:260px">
      </div>
      <div class="table-wrap card tight">
        <table><thead><tr><th>الاسم</th><th>الرقم</th><th>المركز</th><th>الفريق</th><th>مرتبط بتتبع</th><th></th></tr></thead>
        <tbody>${list.length ? list.map(p => `
          <tr><td>${p.name}</td><td>${p.number ?? '—'}</td><td>${p.position ?? '—'}</td><td>${teamName(p.teamId)}</td>
          <td>${p.trackId ? '<span class="badge ok">' + p.trackId + '</span>' : '<span class="badge">—</span>'}</td>
          <td><button class="link" data-edit="${p.id}">تعديل</button></td></tr>`).join('')
          : '<tr><td colspan="6" class="muted">لا يوجد لاعبون</td></tr>'}</tbody></table>
      </div>`;
  },
  mount(root) {
    $('#addPlayer', root)?.addEventListener('click', () => playerForm());
    $('#search', root)?.addEventListener('input', e => { state._playerFilter = e.target.value; });
    $('#search', root)?.addEventListener('change', () => location.reload());
    $$('[data-edit]', root).forEach(b => b.addEventListener('click', async () => {
      const p = await db.get('players', b.dataset.edit);
      playerForm(p);
    }));
  },
};

async function playerForm(player = {}) {
  const teams = await db.all('teams');
  if (!teams.length) { toast('أنشئ فريقًا أولًا', 'warn'); return; }
  const tracks = state.track?.players ?? [];
  modal({
    title: player.id ? 'تعديل لاعب' : 'لاعب جديد',
    body: `
      <label class="field">الاسم<input id="pName" value="${player.name ?? ''}"></label>
      <div class="row">
        <label class="field">الرقم<input id="pNum" type="number" value="${player.number ?? ''}"></label>
        <label class="field">المركز<select id="pPos">${POSITIONS.map(p => `<option ${player.position === p ? 'selected' : ''}>${p}</option>`).join('')}</select></label>
      </div>
      <label class="field">الفريق<select id="pTeam">${teams.map(t => `<option value="${t.id}" ${player.teamId === t.id ? 'selected' : ''}>${t.name}</option>`).join('')}</select></label>
      <label class="field">ربط بهوية تتبع (اختياري)<select id="pTrack">
        <option value="">بدون</option>
        ${tracks.map(t => `<option value="${t.id}" ${player.trackId === t.id ? 'selected' : ''}>${t.label ?? t.id} — ${t.team === 'A' ? 'فريقنا' : 'الخصم'}</option>`).join('')}
      </select></label>
      <p class="muted small">ربط اللاعب بهوية تتبع هو ما يجعل أرقامه البدنية والتقييم مرتبطة باسمه في التقارير.</p>`,
    actions: [
      { label: 'حفظ', onClick: async () => {
        const name = $('#pName').value.trim();
        if (!name) { toast('اسم اللاعب مطلوب', 'err'); return false; }
        await db.put('players', {
          ...player, name, number: $('#pNum').value ? Number($('#pNum').value) : null,
          position: $('#pPos').value, teamId: $('#pTeam').value, trackId: $('#pTrack').value || null,
        });
        await db.audit('مدرب', 'حفظ لاعب', name);
        toast('تم حفظ اللاعب', 'ok');
        location.reload();
      } },
      { label: 'إلغاء', kind: 'ghost' },
    ],
  });
}

/* ---------------- MATCHES ---------------- */
export const matches = {
  title: 'المباريات',
  async render() {
    const [rows, teams] = await Promise.all([db.all('matches'), db.all('teams')]);
    const teamName = id => teams.find(t => t.id === id)?.name ?? '—';
    rows.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    return `
      <div class="between"><h2>المباريات (${rows.length})</h2><button class="btn small" id="addMatch">+ مباراة جديدة</button></div>
      <div class="list" style="margin-top:10px">
        ${rows.length ? rows.map(m => `
          <div class="item" data-id="${m.id}">
            <div>
              <strong>${matchTitle(m)}</strong>
              <div class="muted small">${dateFmt(m.date)} · ${m.competition ?? ''} · ${teamName(m.teamId)}</div>
            </div>
            <div class="row">
              ${m.id === state.matchId ? '<span class="badge ok">النشطة</span>' : ''}
              <button class="link" data-del="${m.id}">حذف</button>
            </div>
          </div>`).join('') : empty('لا توجد مباريات.', '<button class="btn" id="addMatchEmpty">أضف مباراة</button>')}
      </div>`;
  },
  mount(root) {
    $('#addMatch', root)?.addEventListener('click', () => matchForm());
    $('#addMatchEmpty', root)?.addEventListener('click', () => matchForm());
    $$('.item', root).forEach(it => it.addEventListener('click', async e => {
      if (e.target.dataset.del) {
        e.stopPropagation();
        if (!confirm('حذف المباراة وكل بياناتها (فيديو/تتبع/أحداث)؟')) return;
        await deleteMatch(e.target.dataset.del);
        toast('تم حذف المباراة', 'ok');
        location.reload();
        return;
      }
      await setMatch(it.dataset.id);
      toast('تم اختيار المباراة', 'ok');
      location.hash = '#/video';
    }));
  },
};

const allow = async (perm, action) => {
  try { await requirePerm(perm, action); return true; }
  catch (e) { toast(e.message, 'warn', 6000); return false; }
};

async function deleteMatch(id) {
  if (!(await allow('events.delete', 'حذف مباراة'))) return;
  for (const store of ['videos', 'tracks', 'calibrations', 'events', 'metrics', 'reports', 'notes']) {
    const rows = await db.byIndex(store, 'matchId', id);
    for (const r of rows) await db.del(store, r.id);
  }
  await db.del('matches', id);
  if (state.matchId === id) { state.matchId = null; await db.del('meta', 'lastMatch'); await loadMatch(); }
}

async function matchForm() {
  const teams = await db.all('teams');
  const needTeam = !teams.length; // no team yet: ask for our team's name here and create it with the match
  const today = new Date().toISOString().slice(0, 10);
  modal({
    title: 'مباراة جديدة',
    body: `
      <div class="row">
        ${needTeam ? '<label class="field">اسم فريقك<input id="mTeamName" placeholder="اسم فريقك"></label>' : `<label class="field">فريقنا<select id="mTeam">${teams.map(t => `<option value="${t.id}">${t.name}</option>`).join('')}</select></label>`}
        <label class="field">الخصم<input id="mAway" placeholder="اسم الفريق المنافس"></label>
      </div>
      <div class="row">
        <label class="field">التاريخ<input id="mDate" type="date" value="${today}"></label>
        <label class="field">المسابقة<input id="mComp" placeholder="الدوري / كأس"></label>
      </div>
      <div class="row">
        <label class="field">الملعب<input id="mVenue" placeholder="اسم الملعب"></label>
        <label class="field">طول الملعب (م)<input id="mL" type="number" value="105"></label>
        <label class="field">عرض الملعب (م)<input id="mW" type="number" value="68"></label>
      </div>
      <label class="field">نهاية الشوط الأول (بالثانية من بداية الفيديو)<input id="mHalf" type="number" placeholder="مثال: 2700"></label>
      <p class="muted small">أبعاد الملعب مهمة لحساب المسافات والسرعات بدقة.</p>`,
    actions: [
      { label: 'إنشاء', onClick: async () => {
        // Snapshot every field synchronously: the modal may close before awaits resolve.
        const away = ($('#mAway')?.value ?? '').trim();
        if (!away) { toast('اسم الخصم مطلوب', 'err'); return false; }
        const newTeamName = needTeam ? ($('#mTeamName')?.value ?? '').trim() : '';
        if (needTeam && !newTeamName) { toast('اسم فريقك مطلوب', 'err'); return false; }
        let teamId = needTeam ? null : $('#mTeam').value;
        const f = {
          date: $('#mDate').value, competition: ($('#mComp')?.value ?? '').trim(),
          venue: ($('#mVenue')?.value ?? '').trim(),
          len: Number($('#mL')?.value) || 105, wid: Number($('#mW')?.value) || 68,
          half: $('#mHalf')?.value ? Number($('#mHalf').value) : null,
        };
        const team = needTeam
          ? await db.put('teams', { name: newTeamName, color: '#39d98a' })
          : await db.get('teams', teamId);
        if (!team) { toast('الفريق غير موجود', 'err'); return false; }
        teamId = team.id;
        const rec = await db.put('matches', {
          teamId, home: team.name, away, date: f.date, competition: f.competition,
          venue: f.venue,
          pitch: { length: f.len, width: f.wid },
          halfBreak: f.half,
          createdAt: new Date().toISOString(),
        });
        await setMatch(rec.id);
        await db.audit('مدرب', 'إنشاء مباراة', `${team.name} × ${away}`);
        toast('تم إنشاء المباراة', 'ok');
        location.hash = '#/video';
      } },
      { label: 'إلغاء', kind: 'ghost' },
    ],
  });
}

/* ---------------- ANALYST ---------------- */
export const analyst = {
  title: 'المساعد الذكي',
  async render() {
    if (!state.match) return empty('اختر مباراة أولًا لتسأل عن بياناتها.', '<button class="btn" data-go="matches">المباريات</button>');
    return `
      <h2>المساعد التحليلي</h2>
      <p class="muted small">يجيب من بيانات هذه المباراة فقط (أحداث + تتبع). لا يخترع أرقامًا؛ وإن نقصت البيانات يقول ما ينقص.</p>
      <div class="card" style="margin-top:10px">
        <div class="chat" id="chat">
          <div class="msg bot">اسألني عن المباراة. أمثلة: ${SAMPLE_QUESTIONS.slice(0, 3).join(' · ')}</div>
        </div>
        <div class="row" style="margin-top:10px">
          <input id="q" placeholder="اكتب سؤالك…" style="flex:1">
          <button class="btn" id="ask">اسأل</button>
        </div>
        <div class="row" style="margin-top:8px">
          ${SAMPLE_QUESTIONS.map(q => `<button class="pill" data-q="${q}" style="cursor:pointer">${q}</button>`).join('')}
        </div>
      </div>`;
  },
  mount(root) {
    const chat = $('#chat', root);
    const send = q => {
      if (!q.trim()) return;
      chat.append(el('div', { class: 'msg user' }, q));
      const ctx = analystContext();
      const r = answer(q, ctx);
      const bubble = el('div', { class: 'msg bot' });
      bubble.append(document.createTextNode(r.text));
      if (r.missing?.length) bubble.append(el('div', { class: 'evidence' }, ...r.missing.map(m => el('span', { class: 'badge bad' }, 'ناقص: ' + m))));
      if (r.caveat) bubble.append(el('div', { class: 'muted small', style: 'margin-top:6px' }, r.caveat));
      if (r.evidence?.length) {
        bubble.append(el('div', { class: 'evidence' }, ...r.evidence.map(e => {
          if (e.t != null) return el('a', { class: 'badge blue', href: `#/video?t=${e.t}`, title: 'شاهد هذه اللحظة' }, `${e.label}: ${e.value}`);
          return el('span', { class: 'badge blue' }, `${e.label}: ${e.value}`);
        })));
      }
      chat.append(bubble);
      chat.scrollTop = chat.scrollHeight;
      $('#q', root).value = '';
    };
    $('#ask', root)?.addEventListener('click', () => send($('#q', root).value));
    $('#q', root)?.addEventListener('keydown', e => { if (e.key === 'Enter') send(e.target.value); });
    $$('[data-q]', root).forEach(b => b.addEventListener('click', () => send(b.dataset.q)));
  },
};

/* ---------------- INTEGRATIONS ---------------- */
export const integrations = {
  title: 'التكاملات',
  async render() {
    const rows = await db.all('integrations');
    const st = intStats(rows);
    const cat = state._intCat ?? 'all';
    const list = rows.filter(r => cat === 'all' || r.category === cat);
    return `
      <div class="between"><h2>منظومة الأدوات العالمية</h2><span class="muted small">${st.total} أداة مسجلة</span></div>
      <div class="grid g4" style="margin-top:10px">
        ${kpi('فعّالة داخل محلل الأداء', st.active)}
        ${kpi('متاحة للاستخدام', st.available)}
        ${kpi('تحتاج مفتاح/اشتراك', st.needsCredential)}
        ${kpi('غير متاحة', st.unavailable)}
      </div>
      <div class="warnbox" style="margin-top:12px">
        لا شيء هنا مُعلن كـ«متصل» إلا ما يعمل فعلاً داخل محلل الأداء (الوحدات الداخلية). بقية الأدوات مسجّلة بمصدرها وحالتها الحقيقية فقط.
        لا نضع روابط توثيق لم نتحقق منها، ولا نُدّعي وجود API عام لمزود لا ينشره.
      </div>
      <div class="row" style="margin-top:10px">
        <select id="catFilter"><option value="all">كل الفئات</option>
          ${CATEGORIES.map(c => `<option value="${c.id}" ${cat === c.id ? 'selected' : ''}>${c.id} — ${c.name}</option>`).join('')}
        </select>
      </div>
      <div class="table-wrap card tight" style="margin-top:10px">
        <table><thead><tr><th>الأداة</th><th>الفئة</th><th>البيانات</th><th>المصادقة</th><th>الحالة</th><th>ملاحظة</th></tr></thead>
        <tbody>${list.map(r => `<tr>
          <td><strong>${r.name}</strong><div class="muted small">${r.nameEn}</div></td>
          <td>${CATEGORIES.find(c => c.id === r.category)?.name ?? r.category}</td>
          <td class="muted small">${r.dataType}</td><td class="muted small">${r.auth}</td>
          <td><span class="badge ${r.status === 'active' ? 'ok' : r.status === 'available' ? 'blue' : r.status === 'unavailable' ? 'bad' : 'warn'}">${STATUSES[r.status]}</span></td>
          <td class="muted small">${r.note ?? ''}</td></tr>`).join('')}</tbody></table>
      </div>
      <p class="muted small" style="margin-top:10px">البنية تدعم آلاف السجلات: كل صف له مهايئ (adapter) مستقل، ولا يُعلن «متصل» قبل نجاح اختبار اتصال حقيقي بمفتاح يملكه النادي.</p>`;
  },
  mount(root) {
    $('#catFilter', root)?.addEventListener('change', e => { state._intCat = e.target.value; location.reload(); });
  },
};

/* ---------------- SETTINGS ---------------- */
export const settings = {
  title: 'الإعدادات',
  async render() {
    const est = await db.storageEstimate();
    const users = await db.all('users');
    const integ = await db.all('integrations');
    const persisted = await navigator.storage?.persisted?.() ?? false;
    const bs = await db.backupState();
    const prof = await db.getProfile();
    const hasData = await db.hasAnyData();
    const level = backupLevel({ lastAt: bs?.lastAt, hasData });
    const lastLine = bs?.lastAt
      ? `آخر نسخة احتياطية: ${dateFmt(bs.lastAt)}${bs.method === 'share' ? ' (مشاركة)' : ' (تنزيل)'}`
      : 'لسه ماعملتش نسخة احتياطية.';
    const ageDays = Math.floor(backupAgeDays(bs?.lastAt) ?? 0);
    const warn = level === 'ok' ? '' : `<div class="errbox" style="margin-top:10px;border-color:#e5484d">
        <b style="color:#ff6b6b">نسخة احتياطية مطلوبة</b>
        <p class="small" style="margin:6px 0 0">بياناتك (المباريات والتتبع والأحداث والتقارير) محفوظة على المتصفح ده بس. ${level === 'never'
          ? 'لو مسحت بيانات المتصفح أو التليفون ضاع، كل الشغل بيروح ومفيش نسخة ترجع منها.'
          : `آخر نسخة بقالها ${ageDays} يوم — لو مسحت بيانات المتصفح أو التليفون ضاع، كل الشغل اللي بعد النسخة الأخيرة بيروح.`}</p>
      </div>`;
    const shareOk = canShareFile(new Blob(['{}'], { type: 'application/json' }));
    return `
      <h2>الإعدادات والنظام</h2>
      <div class="grid g2" style="margin-top:10px">
        <div class="card">
          <h3>المستخدمون والصلاحيات</h3>
          <p class="muted small">الصلاحيات محلية على الجهاز (ليست مصادقة سيرفر). كل دور يرى الأقسام المناسبة له.</p>
          <div class="list" style="margin-top:8px">
            ${users.length ? users.map(u => `<div class="item"><span>${u.name}</span><span class="badge blue">${roleName(u.role)}</span></div>`).join('') : '<div class="muted small">لا يوجد مستخدمون بعد</div>'}
          </div>
          <button class="btn small ghost" id="addUser" style="margin-top:8px">+ مستخدم</button>
        </div>
        <div class="card">
          <h3>بيانات اللاعب (لحساب الحمل)</h3>
          <p class="muted small">الحمل البدني محتاج وزن. الحقل الفاضي معناه «مش معروف»، ومش بيتحسب صفر.</p>
          <div class="row" style="margin-top:8px;align-items:flex-end;gap:10px">
            <label class="small">الوزن (كجم)<br><input class="inp" id="profWeight" type="number" min="30" max="200" step="0.5" value="${prof?.weightKg ?? ''}" style="width:100px"></label>
            <label class="small">العمر<br><input class="inp" id="profAge" type="number" min="10" max="80" step="1" value="${prof?.age ?? ''}" style="width:80px"></label>
            <button class="btn small" id="saveProf">حفظ</button>
          </div>
        </div>
        <div class="card">
          <h3>البيانات والنسخ الاحتياطي</h3>
          <p class="muted small">${est ? `${bytes(est.usage)} مستخدمة من ${bytes(est.quota)}` : ''}</p>
          <div class="row" style="margin-top:8px">
            <button class="btn small" id="expJson">تصدير JSON</button>
            <button class="btn small ghost" id="shareJson">${shareOk ? 'مشاركة النسخة (Drive / واتساب)' : 'تنزيل النسخة (المشاركة مش مدعومة هنا)'}</button>
            <button class="btn small ghost" id="impJson">استيراد JSON</button>
            <button class="btn small ghost" id="persist">تثبيت البيانات</button>
          </div>
          <p class="muted small" id="backupLine" style="margin-top:8px">${lastLine}</p>
          ${warn}
          <p class="muted small" style="margin-top:8px">
            النسخة الاحتياطية بتشمل: الفرق واللاعبين والمباريات والمعايرة و<b>التتبع</b> والأحداث والمقاييس والتقارير.
            <b>مش بتشمل ملف الفيديو نفسه</b> (حجمه كبير ومش بيدخل في ملف JSON) — الفيديو بتستورده تاني، والتتبع والأرقام بترجع مع الاستيراد.
          </p>
          <p class="muted small" style="margin-top:8px">${persisted ? 'البيانات مثبتة: المتصفح لن يحذفها تلقائيًا.' : 'لم يُطلب تثبيت التخزين بعد — قد يحذف المتصفح البيانات عند امتلاء الجهاز.'}</p>
        </div>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>ما يحتاج سيرفرًا (بصراحة)</h3>
        <p class="small" style="line-height:1.9">
          كل ما في التطبيق يعمل على الجهاز. الشيء الوحيد الذي لا يمكن تنفيذه على الهاتف هو
          <b>الكشف والتتبع التلقائي الكامل</b> لكل لاعب وكرة في فيديو خام طويل بجودة عالية،
          بالدقة التي تحتاجها الأندية المحترفة (YOLO + ByteTrack + تعرف أرقام + إعادة تعريف اللاعبين).
        </p>
        <ul class="muted small" style="line-height:2;padding-right:16px">
          <li>GPU سحابي (مثل T4) ≈ 0.35–0.55 دولار/ساعة عند الطلب؛ مباراة 90 دقيقة بمعالجة أسرع من الزمن الحقيقي ≈ 1–2 ساعة ⇒ 0.5–1 دولار للمباراة.</li>
          <li>سيرفر دائم لـ«التحليل المباشر» يحتاج GPU مستأجرًا ≈ 150–250 دولار/شهر، أو سيرفر CPU ≈ 20–40 دولار/شهر بسرعة أقل بكثير.</li>
          <li>البديل المجاني الذي نستخدمه: أنت تبدأ التتبع بالنقر، والجهاز يحافظ على الهوية ويحسب كل المؤشرات — بدقة جيدة لكن بجهد بشري في البداية.</li>
        </ul>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>حالة المنظومة</h3>
        <div class="row"><span class="badge ok">التخزين المحلي</span><span class="badge ok">المعايرة</span><span class="badge ok">التتبع</span>
        <span class="badge ok">الأحداث</span><span class="badge ok">البدني</span><span class="badge ok">الخرائط</span>
        <span class="badge ok">التكتيكي</span><span class="badge ok">التقارير</span><span class="badge warn">البث الخارجي (CORS)</span>
        <span class="badge warn">CV تلقائي كامل (سيرفر)</span></div>
        <p class="muted small" style="margin-top:8px">${integ.length} أداة في سجل التكاملات — منها ${intStats(integ).active} تعمل داخل التطبيق.</p>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>عن التطبيق</h3>
        <p class="muted small">محلل الأداء — Performance Analyst. نسخة تعمل بالكامل على الجهاز، عربية RTL، بدون حسابات أو اشتراكات.
        الإصدار 1.0 · <span id="swState">—</span></p>
        <button class="btn small ghost" id="clearAll" style="color:var(--red)">مسح كل البيانات</button>
      </div>`;
  },
  mount(root) {
    $('#addUser', root)?.addEventListener('click', () => {
      modal({
        title: 'مستخدم جديد',
        body: `<label class="field">الاسم<input id="uName"></label>
               <label class="field">الدور<select id="uRole">
                 <option value="admin">مدير</option><option value="coach">مدرب</option>
                 <option value="analyst">محلل فني</option><option value="fitness">مدرب بدني</option>
                 <option value="medical">طبي</option><option value="player">لاعب</option></select></label>`,
        actions: [{ label: 'حفظ', onClick: async () => {
          const name = $('#uName').value.trim();
          if (!name) return false;
          await db.put('users', { name, role: $('#uRole').value, createdAt: new Date().toISOString() });
          location.reload();
        } }, { label: 'إلغاء', kind: 'ghost' }],
      });
    });
    const refreshBackupLine = async () => {
      const line = $('#backupLine', root); if (!line) return;
      const st = await db.backupState();
      if (st?.lastAt) line.textContent = `آخر نسخة احتياطية: ${dateFmt(st.lastAt)}${st.method === 'share' ? ' (مشاركة)' : ' (تنزيل)'}`;
    };
    $('#saveProf', root)?.addEventListener('click', async () => {
      const wRaw = $('#profWeight', root)?.value ?? '';
      const aRaw = $('#profAge', root)?.value ?? '';
      const w = parseFloat(wRaw), a = parseInt(aRaw, 10);
      if (wRaw && !(w >= 30 && w <= 200)) return toast('الوزن لازم يكون بين ٣٠ و٢٠٠ كجم', 'err');
      if (aRaw && !(a >= 10 && a <= 80)) return toast('العمر لازم يكون بين ١٠ و٨٠', 'err');
      await db.setProfile({ weightKg: Number.isFinite(w) ? w : null, age: Number.isFinite(a) ? a : null });
      toast('اتحفظت بيانات اللاعب');
    });
    $('#expJson', root)?.addEventListener('click', async () => {
      await backupDownload();
      await refreshBackupLine();
      toast('تم تصدير نسخة — من غير ملف الفيديو', 'ok');
    });
    // Always on screen: on a browser without file sharing it downloads the backup
    // instead of hiding, so the button is never a dead end or a missing promise.
    $('#shareJson', root)?.addEventListener('click', async () => {
      try {
        const how = await backupShare();
        toast(how === 'share' ? 'النسخة اتعملت واتفتح شيت المشاركة' : 'المتصفح مبيشاركش ملفات — النسخة اتحفظت في التنزيلات', how === 'share' ? 'ok' : 'warn');
      } catch (e) {
        toast(e?.name === 'AbortError' ? 'اتلغت المشاركة — مفيش نسخة اتعملت' : 'تعذر عمل النسخة: ' + e.message, e?.name === 'AbortError' ? 'warn' : 'err');
      }
      await refreshBackupLine();
    });
    $('#impJson', root)?.addEventListener('click', () => {
      const inp = el('input', { type: 'file', accept: '.json' });
      inp.addEventListener('change', async () => {
        const f = inp.files[0]; if (!f) return;
        try {
          const dump = JSON.parse(await f.text());
          await db.importAll(dump);
          toast('تم الاستيراد', 'ok');
          location.reload();
        } catch (e) { toast('ملف غير صالح: ' + e.message, 'err'); }
      });
      inp.click();
    });
    $('#persist', root)?.addEventListener('click', async () => {
      const ok = await db.persist();
      toast(ok ? 'تم تثبيت التخزين' : 'المتصفح لم يمنح التثبيت (قد يحتاج تثبيت التطبيق أولًا)', ok ? 'ok' : 'warn');
    });
    $('#clearAll', root)?.addEventListener('click', async () => {
      if (!(await allow('data.wipe', 'مسح كل البيانات'))) return;
      if (!confirm('سيتم مسح كل الفرق واللاعبين والمباريات والفيديوهات. متأكد؟')) return;
      for (const s of ['teams', 'players', 'matches', 'videos', 'tracks', 'calibrations', 'events', 'metrics', 'reports', 'notes']) await db.clear(s);
      toast('تم المسح', 'ok');
      setTimeout(() => location.reload(), 600);
    });
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistration().then(r => {
        const n = $('#swState', root);
        if (n) n.textContent = r ? 'التطبيق محفوظ للعمل بدون إنترنت ✓' : 'التخزين المؤقت غير مفعّل';
      });
    }
  },
};

const roleName = r => ({ admin: 'مدير', coach: 'مدرب', analyst: 'محلل فني', fitness: 'مدرب بدني', medical: 'طبي', player: 'لاعب' }[r] ?? r);
