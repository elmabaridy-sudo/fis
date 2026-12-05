// Roles and permissions, stored on the device.
//
// Honest scope: this is a local, single-device permission layer. It stops the
// wrong person on this phone from deleting a match or wiping the database, and
// it records who did what in the audit log. It is NOT server authentication:
// anyone holding the unlocked phone can open the browser's storage. The screen
// says that in plain Arabic instead of pretending otherwise.
import * as db from './db.js';

export const PERMS = {
  'events.write': 'تسجيل وتعديل الأحداث',
  'events.delete': 'حذف الأحداث',
  'video.import': 'استيراد فيديو',
  'track.run': 'تشغيل التتبع والكشف',
  'reports.export': 'تصدير التقارير والكليب',
  'data.wipe': 'مسح كل البيانات',
  'users.manage': 'إدارة المستخدمين والأدوار',
};

export const ROLES = {
  owner: { name: 'مالك', perms: Object.keys(PERMS) },
  coach: { name: 'مدرب', perms: ['events.write', 'events.delete', 'video.import', 'track.run', 'reports.export'] },
  analyst: { name: 'محلل', perms: ['events.write', 'video.import', 'track.run', 'reports.export'] },
  viewer: { name: 'مشاهد', perms: ['reports.export'] },
};

let cache = { user: null, loaded: false };

export function roleName(role) { return ROLES[role]?.name ?? role; }

export async function listUsers() { return db.all('users'); }

export async function ensureUsers() {
  const users = await db.all('users');
  if (users.length) return users;
  const owner = await db.put('users', {
    id: 'user-owner', name: 'المدرب المسؤول', role: 'owner', createdAt: new Date().toISOString(),
  });
  await db.put('meta', { k: 'activeUser', value: owner.id });
  await db.audit(owner.name, 'إنشاء حساب المالك', 'أول تشغيل');
  return [owner];
}

export async function activeUser() {
  if (cache.loaded) return cache.user;
  await ensureUsers();
  const meta = await db.get('meta', 'activeUser');
  const users = await db.all('users');
  cache.user = users.find(u => u.id === meta?.value) ?? users[0] ?? null;
  cache.loaded = true;
  return cache.user;
}

export async function setActive(userId) {
  await db.put('meta', { k: 'activeUser', value: userId });
  cache.loaded = false;
  return activeUser();
}

export async function can(perm) {
  const u = await activeUser();
  if (!u) return false;
  return (ROLES[u.role]?.perms ?? []).includes(perm);
}

// Throws a readable error instead of silently doing nothing.
export async function require(perm, action = 'العملية دي') {
  const u = await activeUser();
  if (!u) throw new Error('لا يوجد مستخدم نشط');
  if (!(ROLES[u.role]?.perms ?? []).includes(perm)) {
    throw new Error(`الدور الحالي «${roleName(u.role)}» لا يسمح بـ${action}. غيّر المستخدم النشط من شاشة الصلاحيات.`);
  }
  return u;
}

export async function audit(action, detail = '') {
  const u = await activeUser().catch(() => null);
  return db.audit(u?.name ?? 'غير معروف', action, detail);
}
