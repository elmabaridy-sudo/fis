// The shirt-colour tracking loop, on its own so it can be measured without a browser.
//
// The video view used to own this loop, which meant the only way to know whether
// identity survived a crossing was to drive the page by hand and look at the box.
// The loop is pure arithmetic over frames: it takes one RGBA frame at a time and
// returns what to draw. The view feeds it frames from the <video> element; the
// offline harness (tests/track-cross.mjs) feeds it frames decoded from the same
// clip, so both run identical code and the numbers mean the same thing.

import { colorMask, trackColorStep, mergeBlobs, shirtBlobs, restoreBeforeMerge, reacquire } from './playertrack.js';
import { estimateMotion } from './cammotion.js';

// One run: the tap's colour key, the box it starts from, and the cadence.
// frame0 is the frame the tap was measured on; it seeds the camera-motion check.
export function createRun({ key, box, refScore, extent, frame0, fps, dur, calibH = null, velFromPositions = true }) {
  const total = Math.round(dur * fps);
  return {
    key, box: { ...box }, refScore, prevExt: extent, fps, dur, total, calibH, velFromPositions,
    vel: { x: 0, y: 0 }, lostRun: 0, lost: 0, firstLost: null, conf: 0,
    mergedHold: false, mergeRewound: false, hist: [], steps: [], trail: [],
    unsure: 0, sinceGap: null, lastWasLost: false, reacq: 0, pendingRefind: null, postMerge: 0,
    prevFrame: { data: frame0.rgba, width: frame0.w, height: frame0.h },
    i: 0, done: false,
  };
}

// Advance one frame. Returns what happened, so the caller draws instead of deciding.
//   draw     box + state to paint ('ok' | 'unsure' | 'lost'), or null
//   trail    a point to add to the path, or null
//   notice   'suspect' when a re-find was refused for running the wrong way
//   progress counters for the status line
export function stepRun(st, frame) {
  if (st.done) return { draw: null, trail: null, notice: null, progress: progressOf(st), done: true };
  st.i += 1;
  const { key } = st;
  const f = { rgba: frame.rgba, w: frame.w, h: frame.h };
  const out = { draw: null, trail: null, notice: null, progress: null, done: false };

  // Camera pan moves every pixel, so it is measured and taken out before a
  // tracked position is allowed to become a distance in metres.
  const mv = estimateMotion(st.prevFrame, { data: f.rgba, width: f.w, height: f.h }, { maxShift: 48 });
  const shift = mv && mv.ok ? { dx: mv.dx, dy: mv.dy } : null;
  st.prevFrame = { data: f.rgba, width: f.w, height: f.h };

  // Two team-mates in the same kit crossing make one wide blob. The extent
  // measured inside the search window cannot see that, so the whole frame is
  // scanned: while he is inside such a blob the identity is unknown and the box
  // holds where he was instead of sliding onto the other man.
  const mergedBlob = mergeBlobs(shirtBlobs(colorMask(f.rgba, f.w, f.h, key), f.w, f.h), st.box, st.prevExt);
  st.mergedHold = !!mergedBlob;
  // The box has already slid a frame or two toward the middle of the two men by
  // the time the blob is wide enough to see, and the velocity slid with it.
  // Rewind both to before the crossing, otherwise the direction test judges the
  // wrong man to be the one ahead.
  if (st.mergedHold && !st.mergeRewound) {
    const bk = restoreBeforeMerge(st.hist, 2, { fromPositions: st.velFromPositions });
    if (bk) { st.box = bk.box; st.vel = bk.vel; }
    st.mergeRewound = true;
  } else if (!st.mergedHold) st.mergeRewound = false;
  if (st.mergedHold) st.postMerge = 6; else if (st.postMerge > 0) st.postMerge--;

  const pred = { x: st.box.x + st.box.w / 2 + st.vel.x, y: st.box.y + st.box.h / 2 + st.vel.y };
  const r = trackColorStep(f.rgba, f.w, f.h, st.box, key, { pred, refScore: st.refScore, vel: st.vel, prevExtent: st.prevExt });
  if (st.mergedHold) { r.lost = true; r.reason = 'merged'; }
  // A player does not teleport. Right around a crossing the search window holds
  // both men in the same kit, and a step that lands a whole box-width away from
  // where the velocity says he should be is the other man, not him. Refusing the
  // step (and reporting lost) is honest; sliding onto the team-mate is a silent
  // identity swap, which is the one thing this must never do.
  if (!r.lost) {
    const jump = Math.hypot(r.cx - pred.x, r.cy - pred.y);
    const gate = Math.max(1.2 * Math.max(st.box.w, st.box.h), 12);
    if (jump > gate) { r.lost = true; r.reason = 'jump'; }
  }

  if (!r.lost) {
    const dx = r.cx - (st.box.x + st.box.w / 2), dy = r.cy - (st.box.y + st.box.h / 2);
    st.vel = { x: 0.6 * st.vel.x + 0.4 * dx, y: 0.6 * st.vel.y + 0.4 * dy };
    st.box = { ...r.box }; if (r.extent) st.prevExt = r.extent;
    st.lostRun = 0; st.conf++;
    // A re-find only counts once the player stays found: one lucky frame around
    // a team-mate in the same kit is not the identity coming back.
    if (st.pendingRefind != null) { st.pendingRefind--; if (st.pendingRefind <= 0) { st.reacq++; st.pendingRefind = null; } }
    if (st.sinceGap == null && st.lostRun === 0 && st.lastWasLost) { st.sinceGap = 3; st.lastWasLost = false; }
    let thisUnsure = false;
    if (st.sinceGap != null && st.sinceGap > 0) { st.unsure++; thisUnsure = true; st.sinceGap--; if (st.sinceGap === 0) st.sinceGap = null; }
    st.steps.push({ x: st.box.x, y: st.box.y, w: st.box.w, h: st.box.h, lost: false, unsure: thisUnsure, shift, merged: st.mergedHold });
    st.hist.push({ box: { ...st.box }, vel: { ...st.vel } });
    if (st.hist.length > 12) st.hist.shift();
    st.trail.push([st.box.x + st.box.w / 2, st.box.y + st.box.h / 2]);
    out.draw = { box: st.box, state: thisUnsure ? 'unsure' : 'ok' };
    out.trail = [st.box.x + st.box.w / 2, st.box.y + st.box.h / 2];
  } else {
    st.lost++; if (st.firstLost == null) st.firstLost = st.i; st.lostRun++;
    // Keep the direction he was running: the re-find needs it to tell him from a
    // team-mate in the same kit who is nearer but behind him.
    const velBefore = { ...st.vel };
    if (!st.mergedHold) st.vel = { x: 0, y: 0 };
    // He is gone from the window around where he was. Before calling the identity
    // lost, look for the same shirt anywhere in the frame: the gate (density +
    // depth) decides, and the frames right after a re-find are marked uncertain
    // because a team-mate swap is possible.
    const mask = colorMask(f.rgba, f.w, f.h, key);
    const back = st.mergedHold ? null : reacquire(mask, f.w, f.h, {
      refScore: st.refScore, prevExtent: st.prevExt,
      last: { x: st.box.x + st.box.w / 2, y: st.box.y + st.box.h / 2 },
      // How far he could plausibly have moved while out of sight. The allowance
      // stops growing after a few frames: a long absence is not a licence to
      // reach a team-mate in the same kit across the frame.
      maxTravel: Math.max(st.box.w, st.box.h) * 1.2 * Math.max(1, Math.min(3, st.lostRun)),
      vel: velBefore,
      travelFrames: Math.max(1, Math.min(3, st.lostRun)),
    });
    // A blob behind the direction he was running is a team-mate, not him. Taking
    // it would hand the identity over silently; reporting lost is the honest
    // answer, and the analyst can see it on the frame.
    if (back && back.suspect) {
      st.pendingRefind = null; st.unsure++; st.lastWasLost = true;
      st.steps.push({ x: st.box.x, y: st.box.y, w: st.box.w, h: st.box.h, lost: true, shift, merged: st.mergedHold });
      out.draw = { box: st.box, state: 'lost' };
      out.notice = 'suspect';
      if (st.lostRun > 6) st.done = true;
    } else if (back) {
      st.pendingRefind = 3;
      const nb = { x: Math.round(back.cx - st.box.w / 2), y: Math.round(back.cy - st.box.h / 2), w: st.box.w, h: st.box.h };
      st.box = nb; st.prevExt = { h: back.h, n: back.n };
      st.lostRun = 0; st.sinceGap = back.suspect ? 6 : 3; st.lastWasLost = false; st.unsure++;
      st.steps.push({ x: st.box.x, y: st.box.y, w: st.box.w, h: st.box.h, lost: false, unsure: true, shift });
      st.trail.push([st.box.x + st.box.w / 2, st.box.y + st.box.h / 2]);
      out.draw = { box: st.box, state: 'unsure' };
      out.trail = [st.box.x + st.box.w / 2, st.box.y + st.box.h / 2];
    } else {
      st.pendingRefind = null; st.unsure++; st.lastWasLost = true;
      st.steps.push({ x: st.box.x, y: st.box.y, w: st.box.w, h: st.box.h, lost: true, shift, merged: st.mergedHold });
      out.draw = { box: st.box, state: 'lost' };
      if (st.lostRun > 6) st.done = true;
    }
  }
  if (st.i >= st.total) st.done = true;
  out.progress = progressOf(st);
  out.done = st.done;
  return out;
}

export function progressOf(st) {
  return { i: st.i, total: st.total, conf: st.conf, lost: st.lost, unsure: st.unsure, reacq: st.reacq };
}

// What the run is worth: the counters plus the box at its last confident frame.
export function finishRun(st) {
  return {
    steps: st.steps, trail: st.trail, conf: st.conf, lost: st.lost, unsure: st.unsure,
    reacq: st.reacq, firstLost: st.firstLost, total: st.total, fps: st.fps,
    box: { ...st.box },
  };
}

// The box of the last frame that was held (not lost), or null. The crossing test
// asks where the box ended up, which is the last frame with a real position.
export function lastHeld(st) {
  for (let i = st.steps.length - 1; i >= 0; i--) if (!st.steps[i].lost && st.steps[i].w > 0) return st.steps[i];
  return null;
}
