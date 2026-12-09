// Merge one tracking run into the match track.
//
// A run lives only on the video screen until it is written here. Without this
// the tactical screens and the centre line drawn on the video never see it.
import { applyH } from './math.js';

const rt = v => Math.round(v * 100) / 100;

export function mergeRun(frames, steps, { t0 = 0, fps = 12, H = null, pid, team = 'A', label = null } = {}) {
  if (!H) return { ok: false, reason: 'المعايرة مطلوبة قبل ما التتبع يتحفظ' };
  if (!steps?.length) return { ok: false, reason: 'مفيش إطارات متتبعة' };
  if (!pid) return { ok: false, reason: 'مفيش هوية للاعب' };
  const out = (frames ?? []).map(f => ({ t: f.t, pos: { ...(f.pos ?? {}) } }));
  const byT = new Map(out.map(f => [rt(f.t), f]));
  let added = 0, skipped = 0, skippedOnScreen = 0, skippedOff = 0;
  steps.forEach((s, i) => {
    if (!s || s.lost) { skipped++; if (s && s.onScreen) skippedOnScreen++; else if (s) skippedOff++; return; }
    const p = applyH(H, { x: s.x + s.w / 2, y: s.y + s.h / 2 });
    if (!p || !Number.isFinite(p.x)) { skipped++; return; }
    const t = rt(t0 + i / fps);
    let f = byT.get(t);
    if (!f) { f = { t, pos: {} }; byT.set(t, f); out.push(f); }
    f.pos[pid] = [rt(p.x), rt(p.y), s.unsure ? 0.5 : 0.9];
    // #58: which frames came from a human click and which from the detector. A distance built
    // half by hand must not read as if a tracker produced all of it.
    f.src = { ...(f.src ?? {}), [pid]: 'manual' };
    added++;
  });
  out.sort((a, b) => a.t - b.t);
  // #54: a player's confidence is how much of his own run was actually seen. `skipped` is the
  // lost frames of this run, so it is stored with him instead of being thrown away.
  // #55: the two kinds of lost frame stay apart. `lost` = on screen but not matched (a real
  // tracking miss); `away` = not in the picture at all (not a miss, and not held against him).
  return { ok: added > 0, frames: out, added, skipped, player: { id: pid, team, label: label ?? pid, seen: added, lost: skippedOnScreen, away: skippedOff }, reason: added ? null : 'كل الإطارات ضاعت' };
}
