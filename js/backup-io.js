// Turning the database into a file: the automatic download, and the share sheet.
import * as db from './db.js';
import { download } from './ui.js';

export const backupName = (d = new Date()) => `fis-backup-${d.toISOString().slice(0, 10)}.json`;

export async function backupBlob() {
  const dump = await db.exportAll();
  return new Blob([JSON.stringify(dump, null, 2)], { type: 'application/json' });
}

export function shareFile(blob, name = backupName()) {
  return new File([blob], name, { type: 'application/json' });
}

export function canShareFile(blob) {
  try {
    if (typeof navigator === 'undefined' || !navigator.canShare) return false;
    return navigator.canShare({ files: [shareFile(blob)] });
  } catch { return false; }
}

// Save a copy into the phone's Downloads. This is the one that survives the
// browser's data being cleared, because the file lives outside the browser.
export async function backupDownload() {
  const blob = await backupBlob();
  download(backupName(), blob, 'application/json');
  await db.setBackupDone('download');
  return 'download';
}

// Hand the file to the phone's own share sheet (Drive, WhatsApp, mail). This is
// the one that survives losing the phone. Needs a tap, so it never runs by itself.
export async function backupShare() {
  const blob = await backupBlob();
  const file = shareFile(blob);
  if (typeof navigator === 'undefined' || !navigator.canShare || !navigator.canShare({ files: [file] })) {
    await backupDownload();
    return 'download';
  }
  await navigator.share({ files: [file], title: 'نسخة احتياطية — محلل الأداء' });
  await db.setBackupDone('share');
  return 'share';
}
