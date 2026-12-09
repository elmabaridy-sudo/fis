// When a backup should happen by itself, and when the app should warn about it.
// Pure decisions only, so both cases can be tested without a browser.

export const AUTO_BACKUP_MIN_HOURS = 24;
export const STALE_AFTER_DAYS = 7;
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

// Age of the last backup in days, or null when there never was one.
export function backupAgeDays(lastAt, now = Date.now()) {
  const t = lastAt ? Date.parse(lastAt) : NaN;
  if (!Number.isFinite(t)) return null;
  return (now - t) / DAY;
}

// The app backs itself up only when something changed since the last backup and
// that backup is at least a day old. Otherwise it stays quiet: no file every time
// the app opens, and nothing to say when nothing changed.
export function shouldAutoBackup({ dirty, lastAt } = {}, now = Date.now()) {
  if (!dirty) return false;
  const age = backupAgeDays(lastAt, now);
  if (age === null) return true;
  return age * 24 >= AUTO_BACKUP_MIN_HOURS;
}

// 'never' = there is work on this device and no backup at all.
// 'stale' = older than the warning window. 'ok' = recent, or nothing to protect.
export function backupLevel({ lastAt, hasData } = {}, now = Date.now()) {
  if (!hasData) return 'ok';
  const age = backupAgeDays(lastAt, now);
  if (age === null) return 'never';
  return age >= STALE_AFTER_DAYS ? 'stale' : 'ok';
}

// Phone share sheet when the browser has it, plain download otherwise.
export function backupAction(canShare) {
  return canShare ? 'share' : 'download';
}
