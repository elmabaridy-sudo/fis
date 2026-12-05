// شاشة الأدوار والصلاحيات: من يستخدم التطبيق على الجهاز، وماذا يُسمح له.
import * as db from './db.js';
import { state } from './state.js';
import { $, $$, toast, empty, dateFmt } from './ui.js';
import { ROLES, PERMS, roleName, listUsers, activeUser, setActive, ensureUsers } from './access.js';

export const access = {
  title: 'الصلاحيات',
  async render() {
    await ensureUsers();
    const users = await listUsers();
    const me = await activeUser();
    const logs = (await db.all('audit')).sort((a, b) => (b.ts ?? '').localeCompare(a.ts ?? '')).slice(0, 40);

    return `
      <div class="between"><h2>الأدوار والصلاحيات</h2>
        <span class="badge ok">المستخدم النشط: ${me?.name ?? '—'} · ${roleName(me?.role)}</span></div>

      <div class="warnbox" style="margin-top:10px">
        <b>حدود حقيقية:</b> الصلاحيات دي محفوظة على الجهاز وبتمنع الأخطاء بين المستخدمين اللي بيستخدموا نفس الموبايل/المتصفح،
        وبتسجّل كل عملية في سجل النشاط. لكنها <b>مش حماية سيرفر</b>: مفيش تسجيل دخول بكلمة سر، وأي حد ماسك الجهاز المفتوح
        يقدر يوصل لبيانات المتصفح. الحماية الحقيقية متعددة المستخدمين محتاجة سيرفر وقاعدة بيانات — مش موجودة في النسخة دي.
      </div>

      <div class="card" style="margin-top:12px">
        <h3>المستخدمون</h3>
        <div class="table-wrap" style="margin-top:8px">
          <table><thead><tr><th>الاسم</th><th>الدور</th><th>أُضيف</th><th></th></tr></thead>
          <tbody>${users.map(u => `<tr>
            <td>${u.name}${u.id === me?.id ? ' <span class="badge ok">نشط</span>' : ''}</td>
            <td><select data-role="${u.id}" style="width:auto">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${u.role === k ? 'selected' : ''}>${v.name}</option>`).join('')}</select></td>
            <td class="muted small">${dateFmt(u.createdAt)}</td>
            <td class="row">
              ${u.id === me?.id ? '' : `<button class="link" data-act="${u.id}">تبديل إليه</button>`}
              ${u.role !== 'owner' ? `<button class="link" data-del="${u.id}" style="color:var(--red)">حذف</button>` : ''}
            </td></tr>`).join('')}</tbody></table>
        </div>
        <div class="row" style="margin-top:10px">
          <label class="field">اسم المستخدم<input id="uName" placeholder="مثال: كابتن أحمد"></label>
          <label class="field">الدور<select id="uRole">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}">${v.name}</option>`).join('')}</select></label>
          <button class="btn small" id="uAdd">إضافة</button>
        </div>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>ماذا يسمح كل دور</h3>
        <div class="table-wrap" style="margin-top:8px">
          <table><thead><tr><th>الصلاحية</th>${Object.entries(ROLES).map(([, v]) => `<th>${v.name}</th>`).join('')}</tr></thead>
          <tbody>${Object.entries(PERMS).map(([p, label]) => `<tr><td>${label}</td>
            ${Object.entries(ROLES).map(([, v]) => `<td>${v.perms.includes(p) ? '<span class="badge ok">✓</span>' : '<span class="muted">—</span>'}</td>`).join('')}
          </tr>`).join('')}</tbody></table>
        </div>
        <p class="muted small" style="margin-top:8px">الصلاحيات دي مطبّقة فعليًا على تسجيل الأحداث وحذفها، واستيراد الفيديو، وتشغيل التتبع، ومسح البيانات.</p>
      </div>

      <div class="card" style="margin-top:12px">
        <h3>سجل النشاط (${logs.length})</h3>
        <div class="table-wrap" style="margin-top:8px">
          <table><thead><tr><th>الوقت</th><th>المستخدم</th><th>العملية</th><th>تفاصيل</th></tr></thead>
          <tbody>${logs.length ? logs.map(l => `<tr><td class="mono small">${new Date(l.ts).toLocaleString('ar-EG')}</td>
            <td>${l.actor}</td><td>${l.action}</td><td class="muted small">${l.detail ?? ''}</td></tr>`).join('')
            : '<tr><td colspan="4" class="muted">لا يوجد نشاط مسجل</td></tr>'}</tbody></table>
        </div>
      </div>`;
  },

  mount(root) {
    $$('[data-role]', root).forEach(sel => sel.addEventListener('change', async e => {
      const id = sel.dataset.role;
      const u = await db.get('users', id);
      if (!u) return;
      // never leave the app without an owner
      const users = await listUsers();
      if (u.role === 'owner' && e.target.value !== 'owner' && users.filter(x => x.role === 'owner').length <= 1) {
        toast('لازم يفضل مالك واحد على الأقل', 'warn');
        sel.value = 'owner';
        return;
      }
      await db.put('users', { ...u, role: e.target.value });
      await db.audit(u.name, 'تغيير الدور', `${roleName(u.role)} → ${roleName(e.target.value)}`);
      toast('تم تحديث الدور', 'ok');
      rerender();
    }));

    $$('[data-act]', root).forEach(b => b.addEventListener('click', async () => {
      await setActive(b.dataset.act);
      toast('تم تبديل المستخدم النشط', 'ok');
      rerender();
    }));

    $$('[data-del]', root).forEach(b => b.addEventListener('click', async () => {
      const u = await db.get('users', b.dataset.del);
      if (!u) return;
      if (!confirm(`حذف المستخدم «${u.name}»؟`)) return;
      await db.del('users', b.dataset.del);
      await db.audit(u.name, 'حذف مستخدم', roleName(u.role));
      toast('تم الحذف', 'ok');
      rerender();
    }));

    $('#uAdd', root)?.addEventListener('click', async () => {
      const name = $('#uName', root).value.trim();
      const role = $('#uRole', root).value;
      if (!name) { toast('اكتب اسم المستخدم', 'warn'); return; }
      const u = await db.put('users', { name, role, createdAt: new Date().toISOString() });
      await db.audit(name, 'إضافة مستخدم', roleName(role));
      toast('تمت الإضافة', 'ok');
      rerender();
    });

    async function rerender() {
      const r = await render.call(access);
      $('#view').innerHTML = r;
      access.mount($('#view'));
    }
  },
};
