// FIS local database. IndexedDB, on the device, persists across sessions and
// works with no network. Every module reads and writes through this file.

const DB_NAME = 'fis-db';
const DB_VERSION = 2;

export const STORES = {
  meta: { keyPath: 'k' },
  users: { keyPath: 'id', indexes: [['role', 'role']] },
  teams: { keyPath: 'id' },
  players: { keyPath: 'id', indexes: [['teamId', 'teamId'], ['name', 'name']] },
  matches: { keyPath: 'id', indexes: [['teamId', 'teamId'], ['date', 'date']] },
  videos: { keyPath: 'id', indexes: [['matchId', 'matchId']] },
  calibrations: { keyPath: 'id', indexes: [['matchId', 'matchId']] },
  tracks: { keyPath: 'id', indexes: [['matchId', 'matchId']] },
  events: { keyPath: 'id', indexes: [['matchId', 'matchId'], ['playerId', 'playerId'], ['type', 'type']] },
  metrics: { keyPath: 'id', indexes: [['matchId', 'matchId']] },
  reports: { keyPath: 'id', indexes: [['matchId', 'matchId']] },
  integrations: { keyPath: 'id', indexes: [['category', 'category'], ['status', 'status']] },
  notes: { keyPath: 'id', indexes: [['matchId', 'matchId']] },
  audit: { keyPath: 'id', indexes: [['ts', 'ts']] },
  detections: { keyPath: 'id', indexes: [['matchId', 'matchId']] },
};

let _db = null;

export function openDB() {
  if (_db) return Promise.resolve(_db);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = e => {
      const db = req.result;
      for (const [name, spec] of Object.entries(STORES)) {
        let store;
        if (!db.objectStoreNames.contains(name)) {
          store = db.createObjectStore(name, { keyPath: spec.keyPath });
        } else {
          store = req.transaction.objectStore(name);
        }
        for (const [idx, keyPath] of spec.indexes ?? []) {
          if (!store.indexNames.contains(idx)) store.createIndex(idx, keyPath, { unique: false });
        }
      }
    };
    req.onsuccess = () => { _db = req.result; resolve(_db); };
    req.onerror = () => reject(req.error);
  });
}

function tx(store, mode = 'readonly') {
  return openDB().then(db => db.transaction(store, mode).objectStore(store));
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export const uid = (prefix = 'id') =>
  prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

export async function put(store, obj) {
  const s = await tx(store, 'readwrite');
  const rec = obj.id ? obj : { ...obj, id: uid(store.slice(0, 3)) };
  await wrap(s.put(rec));
  return rec;
}

export async function get(store, id) {
  const s = await tx(store);
  return wrap(s.get(id));
}

export async function all(store) {
  const s = await tx(store);
  return wrap(s.getAll());
}

export async function byIndex(store, index, value) {
  const s = await tx(store);
  return wrap(s.index(index).getAll(value));
}

export async function del(store, id) {
  const s = await tx(store, 'readwrite');
  await wrap(s.delete(id));
}

export async function count(store) {
  const s = await tx(store);
  return wrap(s.count());
}

export async function clear(store) {
  const s = await tx(store, 'readwrite');
  const r = await wrap(s.clear());
  if (store !== 'meta') await markBackupDirty();
  return r;
}

// Audit trail (who did what, when) - required by the spec's activity log.
export async function audit(actor, action, detail = '') {
  return put('audit', { ts: new Date().toISOString(), actor, action, detail });
}

// The backup record lives in `meta` under this key: when the last copy was made
// and whether anything changed since.
const BACKUP_META = 'backup';

async function rawMetaPut(row) {
  const s = await tx('meta', 'readwrite');
  return wrap(s.put(row));
}

const PROFILE_META = 'profile';

// Athlete body data used by the load estimate. Kept in `meta`; not match data,
// so it does not flag the backup as stale.
export async function getProfile() {
  try { return (await get('meta', PROFILE_META)) ?? null; } catch { return null; }
}

export async function setProfile(patch) {
  const cur = (await getProfile()) ?? { k: PROFILE_META };
  const next = { ...cur, ...patch, k: PROFILE_META };
  await rawMetaPut(next);
  return next;
}

export async function backupState() {
  try { return (await get('meta', BACKUP_META)) ?? null; } catch { return null; }
}

// Any real write means the last backup no longer matches the data.
async function markBackupDirty() {
  try {
    const cur = (await backupState()) ?? { k: BACKUP_META, lastAt: null };
    if (cur.dirty) return;
    await rawMetaPut({ ...cur, k: BACKUP_META, dirty: true });
  } catch { /* a backup flag must never break a save */ }
}

export async function setBackupDone(method) {
  await rawMetaPut({ k: BACKUP_META, dirty: false, lastAt: new Date().toISOString(), method });
}

// Is there any work on this device worth protecting?
export async function hasAnyData() {
  for (const name of ['matches', 'players', 'events', 'tracks']) {
    if ((await count(name)) > 0) return true;
  }
  return false;
}

// Which stores a JSON backup carries. Everything here is plain JSON. `videos`
// holds the video Blob itself, which can be gigabytes and cannot ride in a JSON
// file, so it is the one store left out — the video has to be imported again.
// `tracks` holds the tracking frames as plain JSON, so the analysis does survive
// a backup/restore; skipping it used to lose the tracking silently.
export function backupStores() {
  return Object.keys(STORES).filter(name => name !== 'videos');
}

export async function exportAll() {
  const dump = { version: DB_VERSION, exportedAt: new Date().toISOString(), data: {} };
  for (const name of backupStores()) {
    dump.data[name] = await all(name);
  }
  return dump;
}

export async function importAll(dump) {
  for (const [name, rows] of Object.entries(dump.data ?? {})) {
    if (!STORES[name]) continue;
    for (const row of rows) {
      const s = await tx(name, 'readwrite');
      await wrap(s.put(row));
    }
  }
  await markBackupDirty();
}

export async function storageEstimate() {
  if (!navigator.storage?.estimate) return null;
  const e = await navigator.storage.estimate();
  return { usage: e.usage, quota: e.quota, pct: Math.round((e.usage / e.quota) * 1000) / 10 };
}

// Ask the browser to keep this data (prevents eviction of a season's work).
export async function persist() {
  if (navigator.storage?.persist) return navigator.storage.persist();
  return false;
}
