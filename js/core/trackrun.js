// The shirt-colour tracking loop, on its own so it can be measured without a browser.
//
// The video view used to own this loop, which meant the only way to know whether
// identity survived a crossing was to drive the page by hand and look at the box.
// The loop is pure arithmetic over frames: it takes one RGBA frame at a time and
// returns what to draw. The view feeds it frames from the <video> element; the
// offline harness (tests/track-cross.mjs) feeds it frames decoded from the same
// clip, so both run identical code and the numbers mean the same thing.

import { colorKey, colorMask, maskGrid, trackColorStep, mergeBlobs, shirtBlobs, restoreBeforeMerge, reacquire } from './playertrack.js';
import { estimateMotion } from './cammotion.js';
import { applyH } from './math.js';

// Fastest a human runs, m/s. With a calibration this is the real limit on how far
// a tracked box may move in one frame; the box-height gate below is only a proxy
// and it is far too generous on small players in a wide shot.
export const MAX_HUMAN_SPEED = 9.5;

// One run: the tap's colour key, the box it starts from, and the cadence.
// frame0 is the frame the tap was measured on; it seeds the camera-motion check.
export function createRun({ key, box, refScore, extent, frame0, fps, dur, calibH = null, velFromPositions = true, jumpGate = 1.2, distancePenalty = 0.5, keyRefresh = 4, clamp = 4, camComp = true, velAlpha = 0.6, smoothPath = true, adaptiveRef = true, legacyRadius = false, shapeWeight = 0, sizeWeight = 0 }) {
  const total = Math.round(dur * fps);
  return {
    key, box: { ...box }, refScore, refScore0: refScore, prevExt: extent, fps, dur, total, calibH, velFromPositions, jumpGate,
    distancePenalty, keyRefresh, clamp, camComp, velAlpha, smoothPath, adaptiveRef, legacyRadius,
    // Shape (8x8 mask grid, IoU with a self-updating template) and blob fill
    // weight were both built and measured on the Commons clip: shape alone
    // reached ratio 0.98 only by losing the player (19 lost frames), and every
    // setting that kept him was 2.5 or worse. They ship off; turning them on is
    // a deferred experiment, not a fix.
    shapeWeight, sizeWeight,
    // The shirt's own shape, sampled once from the tapped frame, is the second
    // signal after colour: two men in the same kit differ in pose and build.
    template: (() => {
      const m = colorMask(frame0.rgba, frame0.w, frame0.h, key);
      return maskGrid(m, frame0.w, frame0.h, box);
    })(),
    vel: { x: 0, y: 0 }, lostRun: 0, lost: 0, firstLost: null, conf: 0, lostOnScreen: 0, lostOff: 0,
    mergedHold: false, mergeRewound: false, hist: [], steps: [], trail: [], cons: [], conf4: 0,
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

  // The camera moves the whole picture, so it moves him too. Predicting without
  // it puts the search window behind a panning player: on this clip the camera
  // shifts 7.6 px a frame, more than he runs, and the window then offers the
  // tracker whichever team-mate happens to sit inside it.
  const sx = st.camComp && shift ? shift.dx : 0, sy = st.camComp && shift ? shift.dy : 0;
  const pred = { x: st.box.x + st.box.w / 2 + st.vel.x + sx, y: st.box.y + st.box.h / 2 + st.vel.y + sy };
  // The window is the area worth looking in: a man at walking pace cannot be
  // further than a few pixels away, so a fixed wide window only offers the
  // tracker more team-mates to pick from. It grows with measured speed.
  const speed = Math.hypot(st.vel.x, st.vel.y);
  const radius = Math.max(8, Math.round(st.box.h * 0.45 + speed * 1.2));
  const r = trackColorStep(f.rgba, f.w, f.h, st.box, key, {
    pred, radius: st.legacyRadius ? undefined : radius, distancePenalty: st.distancePenalty,
    template: st.template, shapeWeight: st.shapeWeight, sizeWeight: st.sizeWeight,
    refScore: st.refScore, vel: st.vel, prevExtent: st.prevExt,
    shift: st.camComp && shift ? { dx: sx, dy: sy } : null,
  });
  if (st.mergedHold) { r.lost = true; r.reason = 'merged'; }
  // A player does not teleport. Right around a crossing the search window holds
  // both men in the same kit, and a step that lands a whole box-width away from
  // where the velocity says he should be is the other man, not him. Refusing the
  // step (and reporting lost) is honest; sliding onto the team-mate is a silent
  // identity swap, which is the one thing this must never do.
  if (!r.lost) {
    const jump = Math.hypot(r.cx - pred.x, r.cy - pred.y);
    const gate = Math.max(st.jumpGate * Math.max(st.box.w, st.box.h), 12);
    if (jump > gate) { r.lost = true; r.reason = 'jump'; }
    // With a calibration the pitch scale is known, so the step can be judged in
    // metres per second instead of box widths. A 14 px player allows a 17 px step
    // under the gate above; on this pitch that step is ~1.4 m in one frame interval,
    // which reads as 25 km/h of pure jitter. Refuse it as a jump, honestly.
    if (!r.lost && st.calibH) {
      try {
        const p0 = applyH(st.calibH, { x: pred.x, y: pred.y });
        const p1 = applyH(st.calibH, { x: r.cx, y: r.cy });
        const dt = 1 / (st.fps || 12);
        const vms = Math.hypot(p1.x - p0.x, p1.y - p0.y) / dt;
        if (vms > MAX_HUMAN_SPEED) { r.lost = true; r.reason = 'jump'; }
      } catch { /* no usable projection: the box gate stands */ }
    }
  }

  if (!r.lost) {
    // Identity is a decision over several frames, not one. A box that disagrees
    // with the last three accepted centres by more than a box width is not a
    // step, it is a different man: hold the old position and say unsure.
    const med = st.cons.length >= 2 ? medianCentre(st.cons) : null;
    if (med && Math.hypot(r.cx - med.x, r.cy - med.y) > Math.max(st.box.w, st.box.h) * 1.0) {
      r.lost = true; r.reason = 'consensus';
    }
    // A second, tighter vote: the accepted centre has to agree with where the
    // last frames say he is going. A few pixels of wobble around a stationary
    // player is the mask finding a slightly different part of the same shirt,
    // and left alone it doubles the drawn path without any of it being movement.
    if (!r.lost && st.clamp) {
      const allow = Math.max(st.clamp, 1.5 * speed + 2);
      const d = Math.hypot(r.cx - pred.x, r.cy - pred.y);
      if (d > allow) {
        const k = allow / d;
        r.box = { ...r.box, x: Math.round(pred.x + (r.cx - pred.x) * k - r.box.w / 2), y: Math.round(pred.y + (r.cy - pred.y) * k - r.box.h / 2) };
        r.cx = r.box.x + r.box.w / 2; r.cy = r.box.y + r.box.h / 2;
        r.clamped = true;
      }
    }
  }
  if (!r.lost) {
    // Velocity in the camera's frame, not the screen's, or a pan reads as him running.
    const dx = r.cx - (st.box.x + st.box.w / 2) - sx, dy = r.cy - (st.box.y + st.box.h / 2) - sy;
    const va = st.velAlpha ?? 0.6;
    st.vel = { x: va * st.vel.x + (1 - va) * dx, y: va * st.vel.y + (1 - va) * dy };
    st.box = { ...r.box }; if (r.extent) st.prevExt = r.extent;
    st.cons.push({ x: r.cx, y: r.cy }); if (st.cons.length > 3) st.cons.shift();
    // The shirt colour drifts: he turns, the light changes, the camera adjusts.
    // A key frozen at the tap goes stale and every stale frame reads as "faded",
    // which is what kept firing the fade -> re-find loop.
    if (st.keyRefresh && ++st.conf4 >= st.keyRefresh) {
      st.conf4 = 0;
      const nk = colorKey(f.rgba, f.w, f.h, st.box);
      if (nk && nk.samples >= 20) {
        st.key = { ...st.key, r: Math.round(0.7 * st.key.r + 0.3 * nk.r), g: Math.round(0.7 * st.key.g + 0.3 * nk.g), b: Math.round(0.7 * st.key.b + 0.3 * nk.b) };
      }
      // ...and the shape reference moves with him too, slowly: a stale template
      // punishes the player for turning.
      const mg = maskGrid(colorMask(f.rgba, f.w, f.h, st.key), f.w, f.h, st.box);
      st.template = st.template.map((v, i) => (mg[i] ? v : 0));
    }
    // ...and the bar for "this is still him" moves with what he actually scores,
    // floored so it cannot drift down to accepting anything.
    if (st.adaptiveRef !== false) st.refScore = Math.max(0.5 * st.refScore0, 0.75 * st.refScore + 0.25 * r.score);
    // #52: a lost run that ends is a recovery, and on real footage it happens through the
    // ordinary step (the shirt comes back inside the search window), not through reacquire.
    // It used to be written as a plain confident frame, so the strip showed red then green
    // and said nothing about the player coming back. The frame that ends a lost run carries
    // `reason: 'recover'`; a re-find keeps its own `reason: 'refind'`.
    const hadLostRun = st.lostRun;
    st.lostRun = 0; st.conf++;
    // A re-find only counts once the player stays found: one lucky frame around
    // a team-mate in the same kit is not the identity coming back.
    if (st.pendingRefind != null) { st.pendingRefind--; if (st.pendingRefind <= 0) { st.reacq++; st.pendingRefind = null; } }
    if (st.sinceGap == null && st.lostRun === 0 && st.lastWasLost) { st.sinceGap = 3; st.lastWasLost = false; }
    let thisUnsure = false;
    if (st.sinceGap != null && st.sinceGap > 0) { st.unsure++; thisUnsure = true; st.sinceGap--; if (st.sinceGap === 0) st.sinceGap = null; }
    // The position that gets drawn and measured is the middle of the last three
    // accepted centres, not the newest one: a single frame that lands two pixels
    // off the shirt is not movement, and the path should not zig-zag for it.
    let px2 = st.box.x, py2 = st.box.y;
    if (st.smoothPath && st.cons.length >= 3) {
      const m = medianCentre(st.cons);
      // #57: the middle of the last three accepted centres is one frame behind a player who
      // is moving, so every reported position trailed him (measured: -2.4 px on a target
      // moving 3 px/frame). Adding one frame of the tracked velocity removes the lag and adds
      // no jitter, because a stationary player has velocity ~0.
      const lagX = st.vel?.x ?? 0, lagY = st.vel?.y ?? 0;
      px2 = Math.round(m.x + lagX - st.box.w / 2); py2 = Math.round(m.y + lagY - st.box.h / 2);
    }
    st.steps.push({ x: px2, y: py2, w: st.box.w, h: st.box.h, lost: false, unsure: thisUnsure, shift, merged: st.mergedHold, reason: hadLostRun > 0 ? 'recover' : null, gapFrames: hadLostRun });
    st.hist.push({ box: { ...st.box }, vel: { ...st.vel } });
    if (st.hist.length > 12) st.hist.shift();
    st.trail.push([px2 + st.box.w / 2, py2 + st.box.h / 2]);
    out.draw = { box: st.box, state: thisUnsure ? 'unsure' : 'ok' };
    out.trail = [px2 + st.box.w / 2, py2 + st.box.h / 2];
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
    // #55: a lost frame is one of two different things, and the report must not merge them.
    // If a shirt of his kit is somewhere in the frame, he was on screen and the tracker missed
    // him; if there is none at all, he was out of the picture. Only the first is a tracking miss.
    const kitArea = Math.max(20, st.refScore * st.box.w * st.box.h * 0.25);
    const onScreen = shirtBlobs(mask, f.w, f.h).some(b => b.n >= kitArea);
    if (onScreen) st.lostOnScreen++; else st.lostOff++;
    const back = st.mergedHold ? null : reacquire(mask, f.w, f.h, {
      refScore: st.refScore, prevExtent: st.prevExt,
      last: { x: st.box.x + st.box.w / 2, y: st.box.y + st.box.h / 2 },
      // #49: this allowance used to grow with the lost-frame count (x1 ... x3), and that
      // is how a same-kit team-mate further away got picked up as him. It is a fixed share
      // of his own box now: a longer absence reports lost frames instead of reaching
      // further, and the analyst re-points by hand when he wants the path continued.
      maxTravel: Math.max(st.box.w, st.box.h) * 1.2,
      vel: velBefore,
      travelFrames: Math.max(1, Math.min(3, st.lostRun)),
    });
    // A blob behind the direction he was running is a team-mate, not him. Taking
    // it would hand the identity over silently; reporting lost is the honest
    // answer, and the analyst can see it on the frame.
    if (back?.ambiguous) {
      // #49: two candidates close enough that choosing one is a guess. Lost is the only
      // honest answer, and it is a different word from a plain loss.
      st.pendingRefind = null; st.unsure++; st.lastWasLost = true;
      st.steps.push({ x: st.box.x, y: st.box.y, w: st.box.w, h: st.box.h, lost: true, shift, merged: st.mergedHold, reason: 'ambiguous', onScreen });
      out.draw = { box: st.box, state: 'lost' };
      out.notice = 'ambiguous';
    } else if (back && back.suspect) {
      st.pendingRefind = null; st.unsure++; st.lastWasLost = true;
      st.steps.push({ x: st.box.x, y: st.box.y, w: st.box.w, h: st.box.h, lost: true, shift, merged: st.mergedHold, reason: 'suspect', onScreen });
      out.draw = { box: st.box, state: 'lost' };
      out.notice = 'suspect';
    } else if (back) {
      st.pendingRefind = 3;
      const nb = { x: Math.round(back.cx - st.box.w / 2), y: Math.round(back.cy - st.box.h / 2), w: st.box.w, h: st.box.h };
      st.box = nb; st.prevExt = { h: back.h, n: back.n };
      st.lostRun = 0; st.sinceGap = back.suspect ? 6 : 3; st.lastWasLost = false; st.unsure++;
      st.steps.push({ x: st.box.x, y: st.box.y, w: st.box.w, h: st.box.h, lost: false, unsure: true, shift, reason: 'refind' });
      st.trail.push([st.box.x + st.box.w / 2, st.box.y + st.box.h / 2]);
      out.draw = { box: st.box, state: 'unsure' };
      out.trail = [st.box.x + st.box.w / 2, st.box.y + st.box.h / 2];
    } else {
      st.pendingRefind = null; st.unsure++; st.lastWasLost = true;
      st.steps.push({ x: st.box.x, y: st.box.y, w: st.box.w, h: st.box.h, lost: true, shift, merged: st.mergedHold, reason: r.reason || 'lost', onScreen });
      out.draw = { box: st.box, state: 'lost' };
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
    lostOnScreen: st.lostOnScreen, lostOff: st.lostOff,
    reacq: st.reacq, firstLost: st.firstLost, total: st.total, fps: st.fps,
    box: { ...st.box },
  };
}

// The box of the last frame that was held (not lost), or null. The crossing test
// asks where the box ended up, which is the last frame with a real position.
// unused — kept for future integration, see docs/DEAD-CODE-AUDIT.md
export function lastHeld(st) {
  for (let i = st.steps.length - 1; i >= 0; i--) if (!st.steps[i].lost && st.steps[i].w > 0) return st.steps[i];
  return null;
}

// Middle of the last few accepted positions, so one bad frame cannot move the
// identity on its own.
function medianCentre(list) {
  const xs = list.map(p => p.x).sort((a, b) => a - b);
  const ys = list.map(p => p.y).sort((a, b) => a - b);
  const m = arr => arr[Math.floor(arr.length / 2)];
  return { x: m(xs), y: m(ys) };
}
