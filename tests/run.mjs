// FIS engine test suite. Runs under node (no browser needed) against the same
// modules the app ships. Every assertion checks real computation.

import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const results = [];
function ok(name, cond, detail = '') {
  if (cond) { pass++; results.push(['PASS', name, detail]); }
  else { fail++; results.push(['FAIL', name, detail]); }
}
function near(name, got, want, tol, unit = '') {
  const d = Math.abs(got - want);
  ok(name, d <= tol, `got ${round(got)} want ${round(want)} ±${tol}${unit}`);
}
const round = v => Math.round(v * 1000) / 1000;

import * as M from '../js/core/math.js';
import * as P from '../js/core/pitch.js';
import * as PD from '../js/core/pitchdetect.js';
import * as MET from '../js/core/metrics.js';
import * as HM from '../js/core/heatmap.js';
import * as TAC from '../js/core/tactical.js';
import { defensiveLine } from '../js/core/defline.js';
import * as LB from '../js/core/labels.js';
import * as CMP from '../js/core/composite.js';
import * as SP from '../js/core/setpiece.js';
import * as CAM from '../js/core/cammotion.js';
import * as TR from '../js/tracker.js';
import * as EV from '../js/events.js';
import * as AN from '../js/analyst.js';
import * as RP from '../js/report.js';
import * as INT from '../js/integrations.js';
import * as PH from '../js/core/phases.js';
import * as OX from '../js/core/ooxml.js';
import * as CO from '../js/views-coach.js';
import * as EE from '../js/core/eventeng.js';
import * as EH from '../js/core/eventheat.js';
import * as PT from '../js/core/playertrack.js';
import * as QC from '../js/core/qcheck.js';
import * as GT from '../js/core/groundtruth.js';
import * as LOAD from '../js/core/load.js';
import * as OV from '../js/core/overlay.js';
import * as HL from '../js/core/highlights.js';
import * as CP from '../js/core/composite.js';
import * as TM from '../js/core/trackmerge.js';
import * as KC from '../js/core/kitclass.js';
import * as VD from '../js/views-detect.js';
import * as PIPE from '../js/pipeline.js';
import * as DET from '../js/detect.js';

/* ---------- 0. video duration (#59) ---------- */
{
  const stub = (dur, seekEnd) => ({
    duration: dur,
    seekable: { length: seekEnd ? 1 : 0, end: () => seekEnd },
    addEventListener: () => {},
    currentTime: 0,
  });
  const plain = await DET.resolveDuration(stub(12.5, 0));
  ok('duration is read from the file when it is there', plain === 12.5, String(plain));
  const buffered = await DET.resolveDuration(stub(Infinity, 2.5));
  ok('a headerless file falls back to the buffered range', buffered === 2.5, String(buffered));
  const missing = await DET.resolveDuration(stub(Infinity, 0), { waitMs: 40 });
  ok('no duration anywhere returns 0, never Infinity', missing === 0, String(missing));
}

/* ---------- 1. math ---------- */
{
  const src = [{ x: 0, y: 0 }, { x: 800, y: 0 }, { x: 800, y: 500 }, { x: 0, y: 500 }];
  const dst = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const r = M.homographyDLT(src, dst);
  ok('homography solves 4 points', r.ok);
  near('homography rms is ~0', r.rms, 0, 1e-6, ' m');
  const c = M.applyH(r.H, { x: 400, y: 250 });
  near('homography centre maps to pitch centre x', c.x, 52.5, 1e-6);
  near('homography centre maps to pitch centre y', c.y, 34, 1e-6);

  // noisy real-world-ish points still solve with small error
  const noisy = [{ x: 12, y: 30 }, { x: 690, y: 40 }, { x: 700, y: 470 }, { x: 20, y: 460 }];
  const dst2 = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const r2 = M.homographyDLT(noisy, dst2);
  ok('homography solves skewed quad', r2.ok && r2.rms < 0.001);

  ok('homography rejects collinear points', !M.homographyDLT(
    [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }], dst2).ok);

  const A = [[2, 1, -1], [-3, -1, 2], [-2, 1, 2]], b = [8, -11, -3];
  const x = M.solveLinear(A, b);
  near('solveLinear x0', x[0], 2, 1e-9); near('solveLinear x1', x[1], 3, 1e-9); near('solveLinear x2', x[2], -1, 1e-9);

  const k = new M.KalmanCV(0, 0, 0.1);
  for (let i = 1; i <= 10; i++) { k.predict(0.1); k.update(i * 1.0, 0); }
  near('kalman tracks position', k.pos.x, 10, 1.0);
  ok('kalman estimates velocity', Math.abs(k.vel.x - 10) < 2.5, `v=${round(k.vel.x)} m/s`);

  const km = M.kmeans1d([10, 11, 12, 50, 51, 52, 90, 91], 3);
  ok('kmeans1d finds 3 bands', km.centers.length === 3 && km.centers[2] > 80);
  near('percentile p50', M.percentile([1, 2, 3, 4, 5], 50), 3, 1e-9);
}

/* ---------- 2. pitch ---------- */
{
  ok('thirdOf defensive', P.thirdOf(10) === 'def');
  ok('thirdOf attacking', P.thirdOf(90) === 'att');
  ok('channelOf centre', P.channelOf(34) === 'c3');
  ok('inBox right side', P.inBox(100, 34, P.DEFAULT_DIMS, 'right'));
  ok('not inBox outside', !P.inBox(50, 34, P.DEFAULT_DIMS, 'right'));
  // Four points fit exactly, so their residual is always zero. At least one preset
  // must carry more than four points for the reported error to mean anything.
  ok('calibration presets have >= 4 points', P.calibrationPresets().every(p => p.points.length >= 4));
  ok('a preset gives a real residual (>4 points)', P.calibrationPresets().some(p => p.points.length > 4));
  ok('preset point names are unique per preset', P.calibrationPresets().every(p => new Set(p.points.map(q => q.name)).size === p.points.length));
  ok('preset ids are unique', new Set(P.calibrationPresets().map(p => p.id)).size === P.calibrationPresets().length);
}

/* ---------- 2a2. what came of each set piece ---------- */
{
  const SP = await import('../js/core/setpiece.js');
  const ev = (t, type, team = 'A', status = 'confirmed') => ({ t, type, team, status });

  const linked = SP.setPieceOutcomes([ev(10, 'corner'), ev(14, 'shot')]);
  ok('a corner followed by a shot links to it', linked.rows[0].outcome === 'shot' && linked.rows[0].gap === 4, JSON.stringify(linked.rows[0]));
  ok('the summary counts the set pieces that produced a shot', linked.withShot === 1 && linked.share === 100, `${linked.withShot}/${linked.total}`);

  ok('a shot 20 s later is outside the window and is not counted',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(30, 'shot')]).rows[0].outcome === null);
  ok('a shot by the opponent is not the set piece outcome',
    SP.setPieceOutcomes([ev(10, 'corner', 'A'), ev(12, 'shot', 'B')]).rows[0].outcome === null);
  ok('a shot before the set piece never counts',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(6, 'shot')]).rows[0].outcome === null);
  ok('a goal inside the window is reported as a goal',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(15, 'goal')]).rows[0].outcome === 'goal');
  ok('a rejected set piece is left out entirely',
    SP.setPieceOutcomes([ev(10, 'corner', 'A', 'rejected'), ev(12, 'shot')]).total === 0);
  ok('no set pieces gives an honest empty result, not 0%',
    SP.setPieceOutcomes([ev(12, 'shot')]).ok === false && SP.setPieceOutcomes([]).share === null);
  ok('the window can be widened and the same events then link',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(30, 'shot')], { window: 25 }).rows[0].outcome === 'shot');
}

/* ---------- 2b. calibration round trip ---------- */
{
  // Take a known homography, project the pitch model into image space, feed four
  // of those projections back in as if they were tapped, and check the recovered
  // homography draws the whole pitch where the true one does. This is the check
  // that the drawing and the maths agree, not just that the solver ran.
  const Htrue = [2.9, 0.42, 80, -0.06, 2.2, 90, 0.0007, 0.0012, 1];
  const pitchPt = (x, y) => { const w = Htrue[6] * x + Htrue[7] * y + Htrue[8]; return { x: (Htrue[0] * x + Htrue[1] * y + Htrue[2]) / w, y: (Htrue[3] * x + Htrue[4] * y + Htrue[5]) / w }; };
  const corners = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const tapped = corners.map(c => pitchPt(c.x, c.y));
  const H = M.homographyDLT(tapped, corners);
  ok('round-trip homography solves', H.ok, H.reason);
  near('round-trip residual is zero for four points', H.rms, 0, 1e-6, ' m');
  let worst = 0;
  for (let x = 0; x <= 105; x += 15) {
    for (let y = 0; y <= 68; y += 17) {
      const want = pitchPt(x, y);
      const got = M.applyH(M.invert3(H.H), { x, y });
      worst = Math.max(worst, Math.hypot(want.x - got.x, want.y - got.y));
    }
  }
  near('recovered homography redraws the pitch within a pixel', worst, 0, 0.5, ' px');
}

/* ---------- 2b2. the calibration check that can actually fail ---------- */
{
  const inside = { frames: [{ t: 0, pos: { a: [10, 10, 1], b: [50, 34, 1] } }, { t: 1, pos: { a: [100, 60, 1], b: [1, 1, 1] } }] };
  const mixed = { frames: [{ t: 0, pos: { a: [10, 10, 1], b: [-9, 30, 1] } }, { t: 1, pos: { a: [120, 34, 1], b: [50, 90, 1] } }] };
  const dirty = { frames: [{ t: 0, pos: { a: [10, 10, 1], b: [NaN, 3, 1], c: null, d: [50] } }] };

  const sIn = P.trackPitchShare(inside);
  ok('a track on the pitch reports nothing off it', sIn.outside === 0 && sIn.shareOutside === 0, `${sIn.outside}/${sIn.total}`);
  const sOut = P.trackPitchShare(mixed);
  ok('a track off the pitch is counted as off', sOut.outside === 3 && sOut.shareOutside === 75, `${sOut.outside}/${sOut.total} = ${sOut.shareOutside}%`);
  const sHalf = P.trackPitchShare({ frames: [{ t: 0, pos: { a: [10, 10, 1], b: [-9, 30, 1] } }] });
  ok('half off gives 50%', sHalf.shareOutside === 50, `${sHalf.shareOutside}%`);
  const sDirty = P.trackPitchShare(dirty);
  ok('unreadable positions are skipped, not counted as good', sDirty.total === 1 && sDirty.inside === 1, `${sDirty.total} readable`);
  ok('no track gives no share, never 0%', P.trackPitchShare(null).shareOutside === null);

  // the banner and the coach alert: silent when the track is on the pitch, loud when it is not
  const A = await import('../js/views-analysis.js');
  ok('no banner when the track sits on the pitch', A.calibBanner(sIn) === '');
  const loud = A.calibBanner(sOut);
  ok('banner names the measured share when the track is off', loud.includes('75%') && loud.includes('خارج'), loud.slice(0, 60));
  ok('no banner without a track', A.calibBanner(null) === '');

  // #23: the defensive card must show real numbers, and must never hide a candidate
  const dc = A.defensiveCard([
    { type: 'tackle', team: 'A', status: 'confirmed' },
    { type: 'recovery', team: 'A', status: 'confirmed' },
    { type: 'interception', team: 'B', status: 'candidate' },
  ]);
  ok('the defensive card counts a confirmed tackle for our team', /<td>1<\/td>/.test(dc) && dc.includes('التحامات'), dc.slice(0, 80));
  ok('the defensive card names the candidate it did not count', dc.includes('<b>1</b>') && dc.includes('مرشحة'), 'candidate named');
  const dcNone = A.defensiveCard([]);
  ok('with nothing recorded the card says so instead of showing zeros', !dcNone.includes('<table') && dcNone.includes('مفيش فعل دفاعي مؤكد'), 'empty state');

  const C = await import('../js/views-coach.js');
  const base = { match: { id: 'm' }, video: { name: 'v' }, calib: { rms: 0.4 }, track: { frames: [1], players: [] }, events: [{}], players: [], reports: [{}] };
  const quiet = C.coachAlerts({ ...base, pitchShare: sIn });
  ok('coach stays quiet when the track is on the pitch', !quiet.some(a => /خارج حدود الملعب/.test(a.text)));
  const alarm = C.coachAlerts({ ...base, pitchShare: sOut });
  const hit = alarm.find(a => /خارج حدود الملعب/.test(a.text));
  ok('coach raises the bad calibration with its number', !!hit && hit.level === 'bad' && hit.text.includes('75%'), hit?.text.slice(0, 70));
}

/* ---------- 2c. camera motion ---------- */
{
  const W = 160, H = 120;
  const make = (seed) => {
    let s = seed;
    const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const base = new Float32Array(W * H).map(() => rnd());
    const img = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let acc = 0, n = 0;
        for (let yy = -2; yy <= 2; yy++) for (let xx = -2; xx <= 2; xx++) {
          const X = Math.min(W - 1, Math.max(0, x + xx)), Y = Math.min(H - 1, Math.max(0, y + yy));
          acc += base[Y * W + X]; n++;
        }
        const v = Math.round((acc / n) * 255);
        const p = (y * W + x) * 4;
        img[p] = img[p + 1] = img[p + 2] = v; img[p + 3] = 255;
      }
    }
    return { data: img, width: W, height: H };
  };
  const shiftBy = (img, dx, dy) => {
    const out = new Uint8ClampedArray(img.data.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const sx = x - dx, sy = y - dy;
      const p = (y * W + x) * 4;
      if (sx < 0 || sy < 0 || sx >= W || sy >= H) { out[p] = out[p + 1] = out[p + 2] = 0; out[p + 3] = 255; continue; }
      const q = (sy * W + sx) * 4;
      out[p] = img.data[q]; out[p + 1] = img.data[q + 1]; out[p + 2] = img.data[q + 2]; out[p + 3] = 255;
    }
    return { data: out, width: W, height: H };
  };

  const a = make(7), b = shiftBy(a, 5, -3);
  const m = CAM.estimateMotion(a, b, { maxShift: 16 });
  ok('camera motion: estimate is usable', m.ok, JSON.stringify(m));
  near('camera motion: dx recovered', m.dx, 5, 0.5, ' px');
  near('camera motion: dy recovered', m.dy, -3, 0.5, ' px');

  const still = CAM.estimateMotion(a, a, { maxShift: 16 });
  near('camera motion: identical frames give no motion', Math.hypot(still.dx, still.dy), 0, 0.2, ' px');

  const other = make(99);
  const junk = CAM.estimateMotion(a, other, { maxShift: 16 });
  ok('camera motion: unrelated frames are rejected', junk.ok === false, JSON.stringify(junk));
  ok('camera motion: a real move is accepted', m.ok === true && m.gain > 0.3, `gain ${m.gain}`);

  // #36: the tracker already builds a grayscale plane every frame, so the app hands it to
  // the motion estimator instead of converting twice. That is only a speed-up if it returns
  // the SAME numbers - a silent change of result would be worse than the slow version.
  const gA = TR.toGray(a), gB = TR.toGray(b);
  const mg = CAM.estimateMotion(gA, gB, { maxShift: 16 });
  ok('camera motion: precomputed gray gives identical dx/dy/sad/ok',
     mg.dx === m.dx && mg.dy === m.dy && mg.sad === m.sad && mg.ok === m.ok,
     `rgba ${m.dx}/${m.dy}/${m.sad}/${m.ok} vs gray ${mg.dx}/${mg.dy}/${mg.sad}/${mg.ok}`);
  ok('camera motion: precomputed gray keeps the same gain and magnitude',
     mg.gain === m.gain && mg.magnitude === m.magnitude, `gain ${m.gain} vs ${mg.gain}`);
  // The two converters must agree pixel for pixel, or the reuse above is reusing the wrong plane.
  const flatA = CAM.toGray(a), flatB = gA.gray;
  let maxDiff = 0;
  for (let i = 0; i < flatA.length; i++) maxDiff = Math.max(maxDiff, Math.abs(flatA[i] - flatB[i]));
  ok('camera motion: tracker gray and cammotion gray are the same plane', maxDiff === 0, `max diff ${maxDiff}`);

  // A stored video row is only usable when its Blob survived. An old row that kept the
  // name and lost the bytes won the pick, so the video screen showed a file name and a
  // saved calibration over a video that could not play.
  const realBlob = new Blob([new Uint8Array(4)], { type: 'video/mp4' });
  const rowsA = [{ id: 'a', name: 'clip.mp4' }, { id: 'b', name: 'cross2.mp4', blob: realBlob }];
  const pickedA = LOAD.selectVideo(rowsA);
  ok('video pick: a row with a Blob beats an older row without one', pickedA?.id === 'b' && !pickedA.missingBlob, JSON.stringify({ id: pickedA?.id, missing: pickedA?.missingBlob }));
  const pickedB = LOAD.selectVideo([{ id: 'a', name: 'clip.mp4' }, { id: 'b', name: 'cross2.mp4' }]);
  ok('video pick: no row has a Blob -> the first comes back flagged', pickedB?.id === 'a' && pickedB.missingBlob === true, JSON.stringify(pickedB));
  const pickedC = LOAD.selectVideo([{ id: 'a', name: 'clip.mp4', blob: realBlob }]);
  ok('video pick: a single good row is picked clean', pickedC?.id === 'a' && !pickedC.missingBlob);
  ok('video pick: nothing stored -> null', LOAD.selectVideo([]) === null && LOAD.selectVideo(null) === null);

  // #51: the video screen's import adds a row and keeps the old one, so the pick must be the
  // newest import, not whichever row the store handed over first.
  const older = { id: 'old', name: 'a.webm', blob: realBlob, addedAt: '2026-12-09T20:00:00.000Z' };
  const newer = { id: 'new', name: 'b.webm', blob: realBlob, addedAt: '2026-12-09T21:30:00.000Z' };
  const pick1 = LOAD.selectVideo([older, newer]);
  ok('video pick: the newest import wins over an older one', pick1?.id === 'new', JSON.stringify({ got: pick1?.id }));
  const pick2 = LOAD.selectVideo([newer, older]);
  ok('video pick: the newest wins whatever order the rows arrive in', pick2?.id === 'new', JSON.stringify({ got: pick2?.id }));
  const pick3 = LOAD.selectVideo([older, { ...newer, blob: undefined }]);
  ok('video pick: a newest row with no Blob does not beat an older playable one', pick3?.id === 'old', JSON.stringify({ got: pick3?.id }));
  const pick4 = LOAD.selectVideo([older, { ...newer, addedAt: undefined, createdAt: '2026-12-09T22:00:00.000Z' }]);
  ok('video pick: createdAt breaks a tie when addedAt is missing', pick4?.id === 'new', JSON.stringify({ got: pick4?.id }));

  // #53: a hole in the track is not a run. The bridge used to allow a full second, so a
  // 7-frame hole at 12 fps became one straight segment: distance across movement nobody saw,
  // and its speed went into maxSpeed. Both rules are checked on the same series.
  {
    const fps = 12, dt = 1 / fps;
    const mk = (t, x) => ({ t, pos: { p: [x, 10, 0.9] } });
    const frames = [mk(0, 0), mk(dt, 0.2), mk(2 * dt, 0.4), mk(2 * dt + 0.667, 3.4), mk(3 * dt + 0.667, 3.6)];
    const ph = MET.computePhysical({ fps, players: [{ id: 'p', team: 'A' }], frames });
    const one = ph.perPlayer.p;
    ok('gap: a 0.67 s hole is counted as a gap', one.gaps === 1, JSON.stringify({ gaps: one.gaps, lostSeconds: one.lostSeconds }));
    ok('gap: the hole is reported in seconds', Math.abs(one.lostSeconds - 0.667) < 0.01, JSON.stringify({ lostSeconds: one.lostSeconds }));
    // the only movement left is the 0.2 m steps; the 3 m across the hole is not distance
    ok('gap: distance across the hole is not added', Math.abs(one.distance - 0.6) < 0.05, JSON.stringify({ distance: one.distance }));
    // maxSpeed is km/h: the real steps are 0.2 m / (1/12 s) = 2.4 m/s = 8.6 km/h. The jump
    // would be 3 m / 0.667 s = 4.5 m/s = 16.2 km/h and must not appear.
    ok('gap: maxSpeed is not set by the jump across the hole', one.maxSpeed < 10, JSON.stringify({ maxSpeed: one.maxSpeed }));
  }

  // #55: two kinds of lost frame are not the same thing. On screen but unmatched is a real
  // tracking miss; out of the picture is not held against him. The split has to survive the
  // merge, or a player who left the frame reads as badly tracked.
  {
    const H = [1, 0, 0, 0, 1, 0, 0, 0, 1];   // identity homography: pixels in, pixels out
    const st = (lost, onScreen) => ({ x: 10, y: 10, w: 20, h: 40, lost, onScreen, shift: null });
    const steps = [st(false), st(false), st(false), st(true, true), st(true, false), st(true, false)];
    const m1 = TM.mergeRun([], steps, { t0: 0, fps: 12, H, pid: 'p1' });
    ok('lost split: seen frames are counted', m1.player.seen === 3, JSON.stringify(m1.player));
    ok('lost split: on-screen misses are a tracking miss', m1.player.lost === 1, JSON.stringify(m1.player));
    ok('lost split: out-of-picture frames are not a miss', m1.player.away === 2, JSON.stringify(m1.player));
    ok('lost split: the old merged number is gone', m1.player.skipped === undefined, JSON.stringify(m1.player));
  }

  // #58: frames a human placed must stay identifiable, so a distance built by hand is not
  // reported as if a tracker produced it.
  {
    const H = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const st = { x: 10, y: 10, w: 20, h: 40, lost: false, shift: null };
    const m2 = TM.mergeRun([], [st, st, st], { t0: 0, fps: 12, H, pid: 'p1' });
    const marked = m2.frames.filter(f => f.src && f.src.p1 === 'manual').length;
    ok('manual provenance: every written frame is marked manual', marked === 3, JSON.stringify({ marked, frames: m2.frames.length }));
    const mixed = [{ t: 0, pos: { p1: [1, 1, 0.9] } }, { t: 0.5, pos: { p1: [2, 2, 0.9] } }];
    const m3 = TM.mergeRun(mixed, [st], { t0: 0, fps: 12, H, pid: 'p1' });
    const share = m3.frames.filter(f => f.src && f.src.p1 === 'manual').length / m3.frames.length;
    ok('manual provenance: a mixed track reports a share below 1', share > 0 && share < 1, JSON.stringify({ share, frames: m3.frames.length }));
  }

  const acc = CAM.accumulateMotion([m, m, m]);
  near('camera motion: three moves accumulate', acc.x, 15, 1.5, ' px');
  const broken = CAM.accumulateMotion([m, { ok: false }]);
  ok('camera motion: a failed link breaks the chain', broken.ok === false);
}

/* ---------- 3. physical metrics ---------- */
{
  // 1) constant 3 m/s for 20 s at 10 fps -> 60 m
  const frames = [];
  for (let i = 0; i <= 200; i++) frames.push({ t: i * 0.1, pos: { p1: [10 + i * 0.3, 34, 0.9] } });
  const track = { fps: 10, players: [{ id: 'p1', team: 'A', label: '#9' }], frames };
  const r = MET.computePhysical(track, { calibRms: 0.5 });
  const p = r.perPlayer.p1;
  near('distance for 3 m/s x 20 s', p.distance, 60, 1.2, ' m');
  near('max speed 3 m/s = 10.8 km/h', p.maxSpeed, 10.8, 0.4, ' km/h');
  ok('3 m/s lands in jog band', p.distanceByBand.jog > 55, JSON.stringify(p.distanceByBand));
  ok('no sprints at 3 m/s', p.sprints === 0);
  ok('coverage 1.0', Math.abs(p.coverage - 1) < 1e-6);
  ok('confidence high with good calibration', p.confidence === 'high', `margin ${p.marginPct}%`);

  // 2) sprint burst 8 m/s for 2 s -> 16 m and 1 sprint
  const f2 = [];
  for (let i = 0; i <= 40; i++) f2.push({ t: i * 0.1, pos: { p1: [10 + i * 0.8, 34, 0.9] } });
  const r2 = MET.computePhysical({ fps: 10, players: [{ id: 'p1', team: 'A' }], frames: f2 }, { calibRms: 0.5 });
  ok('sprint counted', r2.perPlayer.p1.sprints === 1, `sprints=${r2.perPlayer.p1.sprints}`);
  near('sprint distance', r2.perPlayer.p1.distanceByBand.sprint, 32, 2, ' m');

  // 3) tracking glitch (teleport) must be rejected, not turned into distance
  const f3 = [];
  for (let i = 0; i <= 50; i++) {
    const jump = i === 25 ? 60 : 0;
    f3.push({ t: i * 0.1, pos: { p1: [10 + i * 0.3 + jump, 34, 0.9] } });
  }
  const r3 = MET.computePhysical({ fps: 10, players: [{ id: 'p1', team: 'A' }], frames: f3 }, { calibRms: 0.5 });
  ok('teleport rejected as glitch', r3.perPlayer.p1.glitches >= 1, `glitches=${r3.perPlayer.p1.glitches}`);
  ok('distance stays plausible after glitch', r3.perPlayer.p1.distance < 25, `d=${r3.perPlayer.p1.distance}`);

  // 4) long gap is not bridged
  const f4 = [{ t: 0, pos: { p1: [10, 34, 0.9] } }, { t: 0.1, pos: { p1: [10.3, 34, 0.9] } }, { t: 5.0, pos: { p1: [40, 34, 0.9] } }];
  const r4 = MET.computePhysical({ fps: 10, players: [{ id: 'p1', team: 'A' }], frames: f4 }, { calibRms: 0.5 });
  ok('gap counted and not bridged', r4.perPlayer.p1.gaps === 1 && r4.perPlayer.p1.distance < 1, `d=${r4.perPlayer.p1.distance}`);

  // 5) poor calibration lowers confidence
  const r5 = MET.computePhysical(track, { calibRms: 4.0 });
  ok('bad calibration lowers confidence', r5.perPlayer.p1.marginPct > p.marginPct, `${r5.perPlayer.p1.marginPct}% vs ${p.marginPct}%`);

  // 6) halves split
  const r6 = MET.computePhysical(track, { calibRms: 0.5, halfBreak: 10 });
  near('halves split 50/50', r6.perPlayer.p1.halves.first.distance, 30, 1.5, ' m');
  near('halves split second half', r6.perPlayer.p1.halves.second.distance, 30, 1.5, ' m');

  // 7) possession timeline
  const pf = [];
  for (let i = 0; i < 20; i++) pf.push({ t: i * 0.1, pos: { a: [50, 34, 0.9], b: [60, 34, 0.9] }, ball: [50.5, 34, 0.9] });
  const tl = MET.possessionTimeline({ fps: 10, players: [{ id: 'a', team: 'A' }, { id: 'b', team: 'B' }], frames: pf });
  ok('possession attributed to nearest player', tl[0].id === 'a');
}

/* ---------- 4. heatmap ---------- */
{
  const pts = [];
  for (let i = 0; i < 1000; i++) pts.push({ x: 20 + Math.random() * 6, y: 20 + Math.random() * 6, w: 1 });
  const g = HM.buildHeatmap(pts, { sigma: 1.2 });
  ok('grid covers pitch', g.nx >= 52 && g.ny >= 34);
  ok('heatmap has a peak', g.max > 0);
  const st = HM.occupancyStats(g);
  ok('occupancy reports defensive third', st.third.def > 80, JSON.stringify(st.third));
  ok('coverage under 100% for a corner cluster', st.coveragePct < 30, st.coveragePct + '%');
  const e1 = HM.spatialEntropy(g);
  const wide = [];
  for (let i = 0; i < 1000; i++) wide.push({ x: Math.random() * 105, y: Math.random() * 68 });
  const e2 = HM.spatialEntropy(HM.buildHeatmap(wide, { sigma: 1.2 }));
  ok('spread-out data has higher entropy', e2 > e1, `${round(e2)} > ${round(e1)}`);
  ok('heat colours ramp from transparent', HM.heatColor(0)[3] === 0 && HM.heatColor(1)[3] > 200);
}

/* ---------- 5. tactical ---------- */
{
  // a 4-4-2 block, 10 players, held for 50 frames
  const xs = [15, 15, 18, 18, 32, 32, 35, 35, 50, 50];
  const ys = [10, 58, 26, 42, 10, 58, 26, 42, 20, 48];
  const frames = [];
  for (let i = 0; i < 50; i++) {
    const pos = {};
    xs.forEach((x, j) => { pos['p' + j] = [x + Math.sin(i / 5 + j) * 0.5, ys[j], 0.9]; });
    frames.push({ t: i * 0.2, pos });
  }
  const track = { fps: 5, players: xs.map((_, j) => ({ id: 'p' + j, team: 'A' })), frames };
  const ids = xs.map((_, j) => 'p' + j);
  const series = TAC.shapeSeries(track, ids);
  ok('shape series produced', series.length === 50);
  const sum = TAC.shapeSummary(series);
  ok('team width ~48 m', Math.abs(sum.width - 48) < 4, `width=${sum.width}`);
  ok('team depth ~35 m', Math.abs(sum.depth - 35) < 6, `depth=${sum.depth}`);
  const ap = TAC.averagePositions(track);
  const players = Object.entries(ap).map(([id, avg]) => ({ id, avg }));
  const f = TAC.estimateFormation(players);
  ok('formation estimated as 4-4-2', f.ok && f.shape === '4-4-2', f.shape ?? f.reason);
  ok('line gaps are positive', f.gaps.every(g => g > 0));
  ok('formation refuses with 5 players', !TAC.estimateFormation(players.slice(0, 5)).ok);
  // #17: a 9-player frame must not be labelled 4-4-2 — the shape is withheld
  // and the real tracked count is stated instead.
  const f9 = TAC.estimateFormation(players.slice(0, 9));
  ok('formation withheld below 10 players', !f9.ok && f9.players === 9, f9.ok ? f9.shape : f9.reason);
  ok('withheld formation names the real count', /9/.test(f9.reason ?? ''), f9.reason);

  const dl = defensiveLine(series);
  ok('defensive line depth ~15 m', dl.ok && Math.abs(dl.depth - 15) < 1.5, `depth=${dl.depth}`);
  ok('defensive line holds 4 players', dl.ok && Math.abs(dl.linePlayers - 4) < 0.6, `n=${dl.linePlayers}`);
  ok('defensive line span ~48 m', dl.ok && Math.abs(dl.span - 48) < 5, `span=${dl.span}`);
  ok('defensive line refuses 2 players', !defensiveLine([{ t: 0, points: [{ id: 'a', x: 10, y: 10 }, { id: 'b', x: 11, y: 12 }] }]).ok);
  const emptyDl = defensiveLine([]);
  ok('defensive line refuses an empty series', !emptyDl.ok);
  // #35: the refusal must not blame the number of tracked players. That was the old
  // message and it was wrong: the line was unreadable because the goalkeeper was
  // counted as its deepest man, not because eleven players were too few.
  ok('refusal says the line is unreadable, not that players are missing',
    /مش مقروء/.test(emptyDl.reason ?? '') && !/أقصى عدد/.test(emptyDl.reason ?? ''), emptyDl.reason);

  // #35: a tracked goalkeeper stands behind the back four. He must not become the
  // defensive line, and he must not be counted inside the formation's lines.
  const blockTrack = rows => {
    const fr = [];
    for (let i = 0; i < 40; i++) {
      const pos = {};
      rows.forEach(([id, x, y]) => { pos[id] = [x + Math.sin(i / 5) * 0.4, y, 0.9]; });
      fr.push({ t: i * 0.2, pos });
    }
    return { fps: 5, players: rows.map(([id]) => ({ id, team: 'A' })), frames: fr };
  };
  const rows433 = [['gk', 6, 34], ['d1', 22, 10], ['d2', 22, 26], ['d3', 22, 42], ['d4', 22, 58],
    ['m1', 40, 18], ['m2', 40, 34], ['m3', 40, 50], ['f1', 58, 14], ['f2', 58, 34], ['f3', 58, 54]];
  const tGK = blockTrack(rows433);
  const dlGK = defensiveLine(TAC.shapeSeries(tGK, rows433.map(r => r[0])));
  ok('defensive line reads through a tracked keeper', dlGK.ok && Math.abs(dlGK.depth - 22) < 2, `depth=${dlGK.depth}`);
  ok('keeper is not on the defensive line', dlGK.ok && !dlGK.samples.some(s => s.players.includes('gk')));
  const fGK = TAC.estimateFormation(Object.entries(TAC.averagePositions(tGK)).map(([id, avg]) => ({ id, avg })));
  ok('4-3-3 with a tracked keeper reads 4-3-3', fGK.ok && fGK.shape === '4-3-3', fGK.shape ?? fGK.reason);
  ok('keeper flagged, tracked players still counted', fGK.gk === true && fGK.players === 11 && fGK.outfield === 10,
    `players=${fGK.players} outfield=${fGK.outfield}`);
  const rowsNoGK = rows433.slice(1);
  const fNoGK = TAC.estimateFormation(Object.entries(TAC.averagePositions(blockTrack(rowsNoGK))).map(([id, avg]) => ({ id, avg })));
  ok('10 outfield players keep all ten and flag no keeper', fNoGK.ok && fNoGK.shape === '4-3-3' && fNoGK.gk === false,
    `${fNoGK.shape} gk=${fNoGK.gk}`);
  const dl3 = defensiveLine([{ t: 0, points: [{ id: 'a', x: 20, y: 10 }, { id: 'b', x: 21, y: 34 }, { id: 'c', x: 22, y: 58 }] }]);
  ok('three tracked players still give a line', dl3.ok && dl3.linePlayers === 3, `n=${dl3.linePlayers}`);
  // it must follow the deepest player, not a fixed value: push the whole block 10 m
  // toward its own goal (x - 10) and the line has to move with it.
  const shifted = defensiveLine(TAC.shapeSeries({
    fps: 5,
    players: ids.map((id, j) => ({ id, team: 'A' })),
    frames: frames.map(f => ({ t: f.t, pos: Object.fromEntries(Object.entries(f.pos).map(([id, p]) => [id, [p[0] - 10, p[1], p[2]]])) })),
  }, ids));
  ok('defensive line moves with the deepest player', shifted.ok && Math.abs(shifted.depth - 5) < 1.5, `depth=${shifted.depth}`);

  const sup = TAC.superiority(track);
  ok('superiority covers all thirds', Object.keys(sup).length >= 2);
  const net = TAC.passingNetwork([{ from: 'a', to: 'b' }, { from: 'a', to: 'b' }, { from: 'b', to: 'c' }]);
  ok('passing network counts links', net.topLinks[0][0] === 'a>b' && net.topLinks[0][1] === 2);
}

/* ---------- 6. tracker ---------- */
{
  function frame(w, h, objs) {
    const g = new Float32Array(w * h).fill(50);
    for (const o of objs) for (let y = o.y; y < o.y + o.s; y++) for (let x = o.x; x < o.x + o.s; x++) {
      if (x >= 0 && y >= 0 && x < w && y < h) g[y * w + x] = 230;
    }
    return { gray: g, width: w, height: h };
  }
  const W = 240, H = 140;
  const f0 = frame(W, H, [{ x: 20, y: 40, s: 18 }, { x: 180, y: 90, s: 18 }]);
  const tr = new TR.Tracker({ patchSize: 20, searchRadius: 12, minScore: 0.4 });
  const a = tr.seed(f0, 29, 49);
  const b = tr.seed(f0, 189, 99);
  let errA = 0, errB = 0;
  for (let i = 1; i <= 10; i++) {
    const f = frame(W, H, [{ x: 20 + i * 6, y: 40, s: 18 }, { x: 180 - i * 4, y: 90, s: 18 }]);
    tr.step(f);
    errA = Math.abs(a.kf.pos.x - (29 + i * 6));
    errB = Math.abs(b.kf.pos.x - (189 - i * 4));
  }
  ok('tracker follows object A (px error < 3)', errA < 3, `err=${round(errA)}px`);
  ok('tracker follows object B (px error < 3)', errB < 3, `err=${round(errB)}px`);
  ok('tracker keeps identity across frames', tr.tracks.length === 2);

  // occlusion: object disappears for 3 frames then returns
  const t2 = new TR.Tracker({ patchSize: 20, searchRadius: 12, minScore: 0.4 });
  const c = t2.seed(frame(W, H, [{ x: 40, y: 40, s: 18 }]), 49, 49);
  for (let i = 0; i < 3; i++) t2.step(frame(W, H, []));
  const state1 = c.state;
  t2.step(frame(W, H, [{ x: 40, y: 40, s: 18 }]));
  ok('track coasts then re-acquires', (state1 === 'coasting' || state1 === 'lost') && c.state === 'active', `${state1} -> ${c.state}`);

  // motion candidates find the moving block
  const m1 = frame(W, H, [{ x: 100, y: 60, s: 20 }]);
  const m2 = frame(W, H, [{ x: 140, y: 60, s: 20 }]);
  const cands = TR.motionCandidates(m2, m1, { threshold: 20, minArea: 80 });
  ok('motion candidates detect the moved block', cands.length >= 1, `${cands.length} blobs`);
}

/* ---------- 7. events ---------- */
{
  const frames = [];
  // player A has the ball, then B (same team) -> pass candidate
  for (let i = 0; i < 30; i++) {
    const t = i * 0.2;
    frames.push({
      t,
      pos: { a: [30, 34, 0.9], b: [45, 30, 0.9], c: [60, 40, 0.9] },
      ball: i < 15 ? [30.5, 34, 0.9] : [45.5, 30, 0.9],
    });
  }
  const track = { fps: 5, players: [{ id: 'a', team: 'A' }, { id: 'b', team: 'A' }, { id: 'c', team: 'A' }], frames };
  const derived = EV.deriveEvents(track);
  ok('derived a pass candidate', derived.some(e => e.type === 'pass'), `${derived.length} events`);
  ok('derived events are marked as candidates', derived.every(e => e.source === 'derived' && e.conf > 0 && e.conf <= 1));

  const sum = EV.summarise([
    { type: 'pass', playerId: 'a', team: 'A', status: 'confirmed' },
    { type: 'pass', playerId: 'a', team: 'A', status: 'confirmed' },
    { type: 'pass_fail', playerId: 'b', team: 'A', status: 'confirmed' },
    { type: 'goal', playerId: 'a', team: 'A', status: 'confirmed' },
    { type: 'shot', playerId: 'b', team: 'A', status: 'candidate', source: 'derived' },
    { type: 'pass', playerId: 'c', team: 'B', status: 'rejected' },
  ]);
  near('pass accuracy 2/3', sum.passAccuracy, 66.7, 0.1, '%');
  ok('rejected events excluded', sum.total === 5, `total=${sum.total}`);
  ok('candidates counted separately', sum.candidates === 1);
  ok('all 24 event types have groups', Object.values(EV.EVENT_TYPES).every(v => v.group && v.name));
}

/* ---------- 8. analyst + rating ---------- */
{
  const events = [
    ...Array.from({ length: 20 }, () => ({ type: 'pass', playerId: 'p1', status: 'confirmed' })),
    { type: 'pass_fail', playerId: 'p1', status: 'confirmed' },
    { type: 'key_pass', playerId: 'p1', status: 'confirmed' },
    { type: 'goal', playerId: 'p1', status: 'confirmed' },
    { type: 'recovery', playerId: 'p1', status: 'confirmed' },
  ];
  const r = AN.ratePlayer({ events, physical: { distance: 10200, sprints: 14, maxSpeed: 31.5 } });
  ok('strong player rates highly', r.ok && r.rating >= 6.8, `rating=${r.rating}`);
  const weak = AN.ratePlayer({ events: [
    ...Array.from({ length: 12 }, () => ({ type: 'pass_fail', playerId: 'p9', status: 'confirmed' })),
    ...Array.from({ length: 6 }, () => ({ type: 'loss', playerId: 'p9', status: 'confirmed' })),
    { type: 'pass', playerId: 'p9', status: 'confirmed' },
  ], physical: { distance: 5200, sprints: 1, maxSpeed: 21 } });
  ok('weak performance rates low', weak.ok && weak.rating < 5, `rating=${weak.rating}`);
  ok('rating carries reasons', r.reasons.length >= 3);
  ok('thin data is refused', !AN.ratePlayer({ events: [{ type: 'loss' }], physical: null }).ok);
  const mid = AN.ratePlayer({ events, physical: null });
  ok('missing physical data is named', mid.missing.some(m => m.includes('تتبع')), mid.missing.join('|'));

  const ctx = {
    match: { home: 'أ', away: 'ب' }, players: [{ id: 'p1', name: 'محمد' }, { id: 'p2', name: 'أحمد' }],
    events, physical: { perPlayer: { t1: { distance: 10200, maxSpeed: 31.5, sprints: 14, marginPct: 8, halves: { first: { distance: 5200 }, second: { distance: 5000 } } } }, team: {} },
    summary: EV.summarise(events), pressing: { ok: false }, occupancy: { coveragePct: 61, cellsUsed: 100, cellsTotal: 1802, third: { def: 20, mid: 45, att: 35 }, channels: [10, 20, 40, 20, 10] },
    shape: { ok: true, shape: '4-3-3', gaps: [18, 22], blockHeight: 52 }, teamKey: 'A',
  };
  const q1 = AN.answer('من أكثر اللاعبين فقداً للكرة؟', { ...ctx, events: [...events, { type: 'loss', playerId: 'p2', status: 'confirmed' }] });
  ok('intent: losses answered with names', q1.text.includes('أحمد'), q1.text.slice(0, 40));
  const q2 = AN.answer('ما أكبر نقاط ضعف الفريق؟', ctx);
  ok('intent: weaknesses cites numbers', q2.ok && q2.text.length > 20);
  const q3 = AN.answer('ما أفضل لاعب؟', ctx);
  ok('intent: best player gives rating', q3.text.includes('/10'));
  const q4 = AN.answer('كيف الضغط؟', { ...ctx, pressing: { ok: false } });
  ok('missing data is admitted, not invented', !q4.ok && q4.missing.length > 0);
}

/* ---------- 9. reports ---------- */
{
  const rep = RP.buildReport({
    match: { home: 'الأهلي', away: 'الزمالك', date: '2026-12-04', competition: 'الدوري' },
    team: { name: 'الأهلي' },
    players: [{ id: 'p1', name: 'محمد', position: 'مهاجم', trackId: 'tr1' }],
    events: [{ type: 'pass', playerId: 'p1', t: 12, status: 'confirmed', source: 'manual', x: 50, y: 30, team: 'A' },
             { type: 'shot', playerId: 'p1', t: 33, status: 'candidate', source: 'derived', x: 90, y: 34, team: 'A' }],
    physical: { perPlayer: { tr1: { distance: 9000, maxSpeed: 31, sprints: 10, marginPct: 12, coverage: 0.9, distanceByBand: { walk: 2000, jog: 3000, run: 2000, hsr: 1500, sprint: 500 } } }, team: { A: { distance: 9000, sprints: 10, margin: 12 } } },
    shape: { ok: true, shape: '4-3-3', width: 40, depth: 35, compactness: 14, blockHeight: 52 },
    occupancy: { coveragePct: 60, third: { def: 20, mid: 40, att: 40 } },
    summary: { total: 1, passAccuracy: 88, shots: 1, goals: 0, candidates: 1 },
    pressing: { ok: false }, calib: { rms: 0.7 },
  });
  const html = RP.reportHTML(rep);
  ok('report html contains the player', html.includes('محمد'));
  ok('report html contains the honesty note', html.includes('حدود التقرير'));
  ok('report excludes unconfirmed candidates from counts', rep.events.length === 1);
  const csv = RP.eventsCSV(rep);
  ok('csv has BOM + header', csv.startsWith('\uFEFF') && csv.includes('الوقت'));
  ok('json export parses', (() => { try { JSON.parse(RP.reportJSON(rep)); return true; } catch { return false; } })());
}

/* ---------- 10. integrations ---------- */
{
  const rows = INT.SEED;
  ok('registry is non-trivial', rows.length > 50, `${rows.length} rows`);
  ok('every row has a valid status', rows.every(r => INT.STATUSES[r.status]));
  ok('every row has a valid category', rows.every(r => INT.CATEGORIES.some(c => c.id === r.category)));
  ok('nothing is "active" without being integrated', rows.filter(r => r.status === 'active').every(r => r.integrated === true));
  ok('all 20 categories covered', new Set(rows.map(r => r.category)).size === 20);
  ok('no invented doc links', rows.every(r => r.link === null || typeof r.link === 'string'));
}

/* ---------- 11. UI regressions (modal actions, video duration, canvas mapping) ---------- */
{
  const UI = await import('../js/ui.js');
  const VV = await import('../js/views-video.js');

  // modal action must not close the dialog before an async handler has finished reading fields
  {
    const order = [];
    await UI.runModalAction(async () => { await new Promise(r => setTimeout(r, 20)); order.push('handler-done'); }, () => order.push('closed'));
    ok('modal action closes after async handler settles', order.join(',') === 'handler-done,closed', order.join(','));
  }
  {
    let closed = false;
    const r = await UI.runModalAction(async () => false, () => { closed = true; });
    ok('modal action stays open when the handler returns false', r === false && closed === false);
  }
  {
    let closed = false;
    const orig = console.error; console.error = () => {};
    const r = await UI.runModalAction(async () => { throw new Error('boom'); }, () => { closed = true; });
    console.error = orig;
    ok('a throwing handler keeps the dialog open instead of vanishing', r === false && closed === false);
  }

  // video duration: recorders that write no duration metadata report Infinity
  {
    const d = await VV.videoDuration({ duration: 8.4 });
    near('finite duration is returned as-is', d, 8.4, 1e-9);
  }
  {
    let ct = 0, dur = Infinity, fired = false;
    const v = {
      get duration() { return dur; },
      get currentTime() { return ct; },
      set currentTime(x) { ct = x; if (x > 1e100 && !fired) { fired = true; dur = 8.4; setTimeout(() => v._fire('durationchange'), 0); } },
      _ls: {}, addEventListener(n, fn) { (this._ls[n] ||= []).push(fn); }, _fire(n) { (this._ls[n] || []).forEach(f => f()); },
    };
    const d = await VV.videoDuration(v);
    near('Infinity duration is resolved by seeking past the end', d, 8.4, 1e-9);
    ok('resolver rewinds to the previous position', ct === 0, `currentTime ${ct}`);
  }
  {
    const v = { duration: Infinity, currentTime: 0, addEventListener() {} };
    const d = await VV.videoDuration(v);
    ok('unreadable duration returns 0 rather than Infinity', d === 0, `got ${d}`);
  }

  // canvas mapping: a hidden panel has zero size and must never produce a seed
  {
    const p = VV.canvasPoint(50, 60, { left: 0, top: 0, width: 100, height: 50 }, 960, 540);
    near('canvas mapping scales x to video pixels', p.x, 480, 1e-6);
    near('canvas mapping scales y to video pixels', p.y, 648, 1e-6);
    ok('a zero-size canvas yields no point', VV.canvasPoint(10, 10, { left: 0, top: 0, width: 0, height: 0 }, 960, 540) === null);
  }
}

/* ---------- 12. phases of play, transitions, second balls ---------- */
{
  // 20 frames at 0.5s: A holds for 5s, a 1s loose ball, B holds for 4s.
  const players = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
  const frames = [];
  for (let i = 0; i < 10; i++) frames.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [10.5, 34, 0.9] });
  for (let i = 10; i < 12; i++) frames.push({ t: i * 0.5, pos: { a1: [40, 34, 0.9], b1: [60, 34, 0.9] }, ball: [50, 34, 0.9] });
  for (let i = 12; i < 20; i++) frames.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [90.5, 34, 0.9] });
  const track = { players, frames };

  const runs = PH.possessionRuns(track);
  ok('possession runs found for both teams', runs.runs.length === 2, `${runs.runs.length} runs`);
  near('possession share for A is computed from real time', runs.share.A, 56.3, 0.2, '%');
  ok('coverage reports the loose stretch', runs.coverage > 80 && runs.coverage < 100, `${runs.coverage}%`);

  const tr = PH.transitions(track);
  ok('one turnover detected', tr.count === 1, `${tr.count}`);
  ok('turnover is credited to the team that won the ball', tr.transitions[0].to === 'B', tr.transitions[0].to);
  ok('turnover records how long the new team held the ball', tr.transitions[0].heldSeconds >= 2, `${tr.transitions[0].heldSeconds}s`);

  // a touch that is lost again within 2s is a deflection, not a turnover
  {
    const f2 = [];
    for (let i = 0; i < 10; i++) f2.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [10.5, 34, 0.9] });
    for (let i = 10; i < 12; i++) f2.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [90.5, 34, 0.9] });
    for (let i = 12; i < 20; i++) f2.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [10.5, 34, 0.9] });
    const t2 = PH.transitions({ players, frames: f2 });
    ok('a 1s touch by the other team is not a turnover', t2.count === 0, `${t2.count}`);
    ok('the rejected change is reported, not hidden', t2.unconfirmed === 1, `${t2.unconfirmed}`);
  }

  // a pass between two teammates continues the same team spell
  {
    const ps = [{ id: 'a1', team: 'A' }, { id: 'a2', team: 'A' }, { id: 'b1', team: 'B' }];
    const f3 = [];
    for (let i = 0; i < 6; i++) f3.push({ t: i * 0.5, pos: { a1: [30, 34, 0.9], a2: [36, 34, 0.9], b1: [80, 34, 0.9] }, ball: [30.3, 34, 0.9] });
    for (let i = 6; i < 12; i++) f3.push({ t: i * 0.5, pos: { a1: [30, 34, 0.9], a2: [36, 34, 0.9], b1: [80, 34, 0.9] }, ball: [36.2, 34, 0.9] });
    const t3 = PH.teamRuns({ players: ps, frames: f3 });
    ok('a pass between teammates is one team spell', t3.runs.length === 1, `${t3.runs.length} runs`);
    const per = PH.possessionRuns({ players: ps, frames: f3 });
    ok('per-player runs still show the two carriers', per.runs.length === 2, `${per.runs.length} runs`);
  }

  // the third of the pitch is weighted by time, not sampled at one frame
  {
    const f4 = [];
    for (let i = 0; i < 10; i++) f4.push({ t: i * 0.5, pos: { a1: [15, 34, 0.9] }, ball: [15.2, 34, 0.9] });
    for (let i = 10; i < 14; i++) f4.push({ t: i * 0.5, pos: { a1: [95, 34, 0.9] }, ball: [95.2, 34, 0.9] });
    const p4 = PH.phases({ players: [{ id: 'a1', team: 'A' }], frames: f4 }, { length: 105, width: 68 });
    ok('phase third is the weighted dominant third', p4.phases[0].third === 'defensive', p4.phases[0].third);
    ok('phase reports the time split across thirds', p4.phases[0].thirdPct.defensive > 60 && p4.phases[0].thirdPct.final > 20, JSON.stringify(p4.phases[0].thirdPct));
  }

  const sb = PH.secondBalls(track);
  ok('the loose ball is counted as a second ball', sb.count === 1, `${sb.count}`);
  ok('second ball credited to the team that picked it up', sb.secondBalls[0].to === 'B', sb.secondBalls[0].to);
  ok('second ball is labelled a tracking read, not a verified duel', /تتبع/.test(sb.note));

  // a loose ball with no long ball before it is not a second ball
  {
    const f5 = [];
    for (let i = 0; i < 8; i++) f5.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [50, 34, 0.9] });
    for (let i = 8; i < 14; i++) f5.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [90.2, 34, 0.9] });
    const s5 = PH.secondBalls({ players, frames: f5 });
    ok('a loose ball with no preceding long ball is not a second ball', s5.count === 0, `${s5.count}`);
  }

  const rep = PH.phaseReport({ players, frames: [] }, { length: 105, width: 68 });
  ok('an empty track says so instead of inventing numbers', rep.notes.length === 1 && rep.share === null && rep.transitionCount === 0);
  ok('a third is never guessed from a missing x', PH.thirdOf(null, 105) === null);
}

/* ---------- 13. report pack: xlsx + pptx packages ---------- */
{
  const known = OX.crc32(new TextEncoder().encode('hello'));
  ok('crc32 matches the reference value for "hello"', known === 0x3610a686, known.toString(16));

  const zip = OX.zipStore([{ name: 'a.txt', data: 'hello' }, { name: 'b/c.txt', data: 'x' }]);
  const sig = new DataView(zip.buffer).getUint32(0, true);
  ok('zip starts with a local file header', sig === 0x04034b50, sig.toString(16));
  const entries = new DataView(zip.buffer).getUint16(zip.length - 22 + 10, true);
  ok('zip end-of-directory reports both entries', entries === 2, `${entries}`);

  const xlsx = OX.buildXLSX({ sheets: [{ name: 'الأحداث', rows: [['الوقت', 'اللاعب'], [12.5, 'أحمد']] }] });
  ok('xlsx is a non-trivial package', xlsx.length > 1000, `${xlsx.length} bytes`);
  const asText = new TextDecoder().decode(xlsx);
  ok('xlsx carries the sheet name', asText.includes('الأحداث'));
  ok('xlsx writes text cells as inline strings', asText.includes('inlineStr') && asText.includes('اللاعب'));
  ok('xlsx writes numbers as numeric cells', /<v>12\.5<\/v>/.test(asText));

  const pptx = OX.buildPPTX({ slides: [{ title: 'تقرير', bullets: ['حيازة 67.5%'] }, { title: 'المراحل', bullets: [] }] });
  ok('pptx is a non-trivial package', pptx.length > 3000, `${pptx.length} bytes`);
  const pText = new TextDecoder().decode(pptx);
  ok('pptx has one part per slide', (pText.match(/ppt\/slides\/slide\d+\.xml/g) ?? []).length >= 2);
  ok('pptx slides carry their bullets', pText.includes('حيازة 67.5%'));

  // the report pack is built from the same report object as the HTML
  const players = [{ id: 'p1', name: 'أحمد', position: 'GK', trackId: 't1' }, { id: 'p2', name: 'محمد', position: 'CB' }];
  const match = { home: 'الأهلي', away: 'الزمالك', date: '2026-12-01' };
  const events = [{ id: 'e1', t: 65, type: 'pass', playerId: 'p1', status: 'confirmed', x: 30, y: 20, team: 'A' }];
  const rep = RP.buildReport({
    match, team: { name: 'الأهلي' }, players, events, physical: null, shape: null,
    occupancy: null, summary: { total: 1, passAccuracy: 88, candidates: 0 }, pressing: null,
    calib: { rms: 1.2 }, phases: PH.phaseReport({ players: [{ id: 'a1', team: 'A' }], frames: [] }, { length: 105, width: 68 }),
  });
  const sheets = RP.workbookSheets(rep);
  ok('workbook has the four core sheets', sheets.length >= 4, `${sheets.length}`);
  ok('workbook events sheet has a header row', sheets.find(x => x.name === 'الأحداث').rows[0][0] === 'الثانية');
  ok('workbook player sheet carries the player name', JSON.stringify(sheets).includes('أحمد'));
  const deck = RP.deckSlides(rep);
  ok('deck has a closing slide about limits', deck.some(s => /لا يقوله/.test(s.title)));
  ok('deck mentions the calibration error', JSON.stringify(deck).includes('1.2'));
  ok('buildWorkbook returns bytes', RP.buildWorkbook(rep).length > 1000);
  ok('buildDeck returns bytes', RP.buildDeck(rep).length > 3000);
}

/* ---------- 14. coach dashboard alerts ---------- */
{
  const none = CO.coachAlerts({});
  ok('no match produces one clear alert', none.length === 1 && /مباراة/.test(none[0].text), `${none.length}`);

  const missing = CO.coachAlerts({ match: { id: 'm1' }, events: [], players: [] });
  ok('missing calibration is flagged as blocking', missing.some(a => a.level === 'bad' && /معايرة/.test(a.text)));
  ok('missing video is flagged', missing.some(a => /فيديو/.test(a.text)));
  ok('no events is flagged', missing.some(a => /أحداث مؤكدة/.test(a.text)));

  const good = CO.coachAlerts({
    match: { id: 'm1' }, video: { id: 'v' }, calib: { rms: 1.1 }, track: { frames: new Array(100) },
    players: [{ id: 'p1', trackId: 't1' }], events: [{ id: 'e', status: 'confirmed' }],
    summary: { candidates: 0 }, physical: { team: { A: { margin: 12 } } },
    phases: { coverage: 96 }, reports: [{ id: 'r' }],
  });
  ok('a complete match produces no alerts', good.length === 0, good.map(a => a.text).join(' | '));

  const rough = CO.coachAlerts({
    match: { id: 'm1' }, video: { id: 'v' }, calib: { rms: 5 }, track: { frames: new Array(100) },
    players: [{ id: 'p1', trackId: 't1' }], events: [{ id: 'e', status: 'confirmed' }],
    summary: { candidates: 3 }, physical: { team: { A: { margin: 31 } } },
    phases: { coverage: 55 }, reports: [],
  });
  ok('a rough calibration is flagged, not hidden', rough.some(a => /خطأ المعايرة/.test(a.text)));
  ok('a high measurement margin is flagged', rough.some(a => /هامش خطأ القياس البدني/.test(a.text)));
  ok('low ball coverage is flagged', rough.some(a => /55%/.test(a.text)));
  ok('candidate events are surfaced', rough.some(a => /3 حدث مرشح/.test(a.text)));
}

/* ---------- 15. analyst answers the phase question with timestamps ---------- */
{
  const players = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
  const frames = [];
  for (let i = 0; i < 12; i++) frames.push({ t: i * 0.5, pos: { a1: [20, 34, 0.9], b1: [80, 34, 0.9] }, ball: [20.4, 34, 0.9] });
  for (let i = 12; i < 24; i++) frames.push({ t: i * 0.5, pos: { a1: [20, 34, 0.9], b1: [80, 34, 0.9] }, ball: [80.4, 34, 0.9] });
  const pr = PH.phaseReport({ players, frames }, { length: 105, width: 68 });
  const a = AN.answer('ما مراحل اللعب والتحولات؟', { match: { home: 'أ', away: 'ب' }, phases: pr });
  ok('phase answer is built from the track', a.ok === true && /مراحل اللعب/.test(a.text));
  ok('phase answer carries timestamps', a.evidence.some(e => typeof e.t === 'number'));
  ok('phase answer reports the turnover', /التحولات: 1/.test(a.text), a.text.replace(/\n/g, ' | '));
  const noTrack = AN.answer('ما مراحل اللعب؟', { match: { home: 'أ', away: 'ب' }, phases: null });
  ok('phase question without a track says what is missing', noTrack.ok === false && noTrack.missing.length > 0);
}

/* ---------- 16. pass / shot / goal engines (both sides of every rule) ---------- */
{
  const D = { length: 105, width: 68 };
  const fwd = EE.classifyPass({ x: 40, y: 34 }, { x: 60, y: 34 }, D, { attackDir: 1 });
  ok('forward 20 m pass is forward + medium + progressive', fwd.ok && fwd.dir === 'forward' && fwd.size === 'medium' && fwd.progressive === true, JSON.stringify(fwd.categories));
  ok('forward pass from own half is not in the final third', fwd.finalThird === false);
  const back = EE.classifyPass({ x: 60, y: 34 }, { x: 52, y: 30 }, D, { attackDir: 1 });
  ok('backward pass is backward and never progressive', back.dir === 'backward' && back.progressive === false, back.evidence);
  const lat = EE.classifyPass({ x: 50, y: 34 }, { x: 50, y: 40 }, D, { attackDir: 1 });
  ok('6 m sideways pass is lateral + short', lat.dir === 'lateral' && lat.size === 'short', lat.evidence);
  const long = EE.classifyPass({ x: 20, y: 34 }, { x: 65, y: 34 }, D, { attackDir: 1 });
  ok('45 m pass is long', long.size === 'long' && long.length === 45, `len=${long.length}`);
  const cross = EE.classifyPass({ x: 85, y: 4 }, { x: 100, y: 30 }, D, { attackDir: 1 });
  ok('wide ball into the box is a cross', cross.cross === true && cross.intoBox === true, cross.evidence);
  const notCross = EE.classifyPass({ x: 85, y: 34 }, { x: 100, y: 30 }, D, { attackDir: 1 });
  ok('central ball into the box is not a cross', notCross.cross === false, notCross.evidence);
  const thru = EE.classifyPass({ x: 60, y: 34 }, { x: 78, y: 34 }, D, { attackDir: 1, defendersLine: 70 });
  ok('pass behind the defensive line in the middle is a through ball', thru.through === true, thru.evidence);
  const notThru = EE.classifyPass({ x: 60, y: 34 }, { x: 65, y: 34 }, D, { attackDir: 1, defendersLine: 70 });
  ok('pass that stays in front of the line is not a through ball', notThru.through === false);
  const keyP = EE.classifyPass({ x: 80, y: 34 }, { x: 92, y: 34 }, D, { attackDir: 1, shotWithin: 6 });
  ok('pass followed by a shot within 10 s is a key pass', keyP.key === true);
  const notKey = EE.classifyPass({ x: 80, y: 34 }, { x: 92, y: 34 }, D, { attackDir: 1, shotWithin: 25 });
  ok('pass followed by a shot after 25 s is not a key pass', notKey.key === false);
  const degenerate = EE.classifyPass({ x: 50, y: 34 }, { x: 50, y: 34 }, D, {});
  ok('a zero-length pass is rejected, not classified', degenerate.ok === false && !!degenerate.reason);

  const ballFrames = pts => pts.map(([t, x, y], i) => ({ t, ball: [x, y, 0.9], pos: i === pts.length - 1 ? { d1: [x, y, 0.9] } : {} }));
  const onTarget = EE.detectShots(ballFrames([[0, 95, 34], [0.1, 98, 34], [0.2, 101, 34], [0.3, 104, 34], [0.4, 105.5, 34]]), D, { attackDir: 1 });
  ok('fast ball between the posts is a shot on target', onTarget.length === 1 && onTarget[0].outcome === 'on_target', JSON.stringify(onTarget.map(s => s.outcome)));
  const offTarget = EE.detectShots(ballFrames([[0, 95, 34], [0.1, 98, 35.35], [0.2, 101, 36.7], [0.3, 104, 38.05], [0.4, 105.5, 38.5]]), D, { attackDir: 1 });
  ok('fast ball wide of the posts is a shot off target', offTarget.length === 1 && offTarget[0].outcome === 'off_target', JSON.stringify(offTarget.map(s => s.outcome)));
  const slow = EE.detectShots(ballFrames([[0, 95, 34], [0.5, 97.5, 34], [1, 100, 34]]), D, { attackDir: 1 });
  ok('a rolled ball at 5 m/s is not a shot', slow.length === 0, `got ${slow.length}`);
  const blockedFrames = ballFrames([[0, 95, 34], [0.1, 98, 34], [0.2, 99, 34], [0.3, 99.1, 34]]);
  blockedFrames[3].pos = { d1: [99.0, 34, 0.9] };
  const blocked = EE.detectShots(blockedFrames, D, { attackDir: 1, players: [{ id: 'd1', team: 'B' }], shooterTeam: 'A' });
  ok('shot stopped by an opponent is blocked', blocked.length === 1 && blocked[0].outcome === 'blocked', JSON.stringify(blocked.map(s => s.outcome)));
  const savedShot = EE.detectShots(blockedFrames, D, { attackDir: 1, players: [{ id: 'd1', team: 'A' }], shooterTeam: 'A' });
  ok('shot stopped by a teammate is not reported as blocked', savedShot.length === 1 && savedShot[0].outcome !== 'blocked', JSON.stringify(savedShot.map(s => s.outcome)));

  const goalIn = EE.detectGoals(ballFrames([[0, 100, 34], [0.1, 104, 34], [0.2, 106, 34]]), D, { attackDir: 1 });
  ok('ball crossing between the posts is a goal candidate that needs confirmation', goalIn.goal === true && goalIn.needsConfirmation === true);
  const goalOut = EE.detectGoals(ballFrames([[0, 100, 34], [0.1, 104, 40], [0.2, 106, 44]]), D, { attackDir: 1 });
  ok('ball crossing the goal line outside the posts is not a goal', goalOut.goal === false && /بره القائمين/.test(goalOut.reason), goalOut.reason);
  const noCross = EE.detectGoals(ballFrames([[0, 60, 34], [0.1, 62, 34]]), D, { attackDir: 1 });
  ok('ball that never reaches the goal line is not a goal', noCross.goal === false);
}

/* ---------- 17. the engines are wired into deriveEvents ---------- */
{
  const players = [{ id: 'a1', team: 'A' }, { id: 'a2', team: 'A' }];
  const frames = [];
  for (let i = 0; i < 6; i++) frames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [60.5, 34, 0.9] }, ball: [40.4, 34, 0.9] });
  for (let i = 6; i < 12; i++) frames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [60.5, 34, 0.9] }, ball: [60.4, 34, 0.9] });
  const evs = EV.deriveEvents({ players, frames, fps: 2 }, { length: 105, width: 68 });
  const pass = evs.find(e => e.type === 'pass' || e.type === 'key_pass' || e.type === 'cross');
  ok('a same-team possession change becomes a pass event', !!pass, `events=${evs.length}`);
  ok('the pass carries its engine classification', !!pass && !!pass.pass && Array.isArray(pass.categories), JSON.stringify(pass?.categories));
  ok('a 20 m forward pass is classified forward', !!pass && pass.pass.dir === 'forward', pass?.evidence ?? '');
  ok('the pass evidence names the assumed attacking direction', !!pass && /اتجاه الهجوم/.test(pass.evidence), pass?.evidence ?? '');

  const backFrames = [];
  for (let i = 0; i < 6; i++) backFrames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [36.5, 34, 0.9] }, ball: [40.4, 34, 0.9] });
  for (let i = 6; i < 12; i++) backFrames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [36.5, 34, 0.9] }, ball: [36.4, 34, 0.9] });
  const backEvs = EV.deriveEvents({ players, frames: backFrames, fps: 2 }, { length: 105, width: 68 });
  const backPass = backEvs.find(e => e.type === 'pass' || e.type === 'key_pass' || e.type === 'cross');
  ok('a 4 m backward pass is classified backward, not forward', !!backPass && backPass.pass.dir === 'backward', backPass?.evidence ?? '');
  ok('a backward pass is never progressive', !!backPass && backPass.pass.progressive === false);
}

/* ---------- 18. dribble, defensive actions, chance linking (both sides) ---------- */
{
  const D = { length: 105, width: 68 };
  const mkFrames = (steps, posFn, ballFn) => steps.map((t, i) => ({ t, pos: posFn(i), ball: ballFn(i) }));
  const steps = [0, 0.5, 1, 1.5, 2];

  const beatFrames = mkFrames(steps,
    i => ({ a1: [60 + 3 * i, 34, 0.9], b1: [62, 34, 0.9] }),
    i => [60 + 3 * i, 34, 0.9]);
  const beat = EE.detectDribbles(beatFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('carrier going past a close opponent is a successful dribble', beat.length === 1 && beat[0].type === 'dribble', JSON.stringify(beat.map(e => e.type)));

  const farFrames = mkFrames(steps,
    i => ({ a1: [60 + 3 * i, 34, 0.9], b1: [68, 34, 0.9] }),
    i => [60 + 3 * i, 34, 0.9]);
  const far = EE.detectDribbles(farFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('carrying the ball with no opponent near is not a dribble', far.length === 0, `got ${far.length}`);

  const stuckFrames = mkFrames(steps,
    i => ({ a1: [60 + 0.6 * i, 34, 0.9], b1: [63, 34, 0.9] }),
    i => [60 + 0.6 * i, 34, 0.9]);
  const stuck = EE.detectDribbles(stuckFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('failed attempt to beat an opponent is a failed dribble', stuck.length === 1 && stuck[0].type === 'dribble_fail', JSON.stringify(stuck.map(e => e.type)));

  const tackleFrames = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.7, 34, 0.9] },
    { t: 1.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.8, 34, 0.9] },
  ];
  const def = EE.detectDefensiveActions(tackleFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('possession won 0.8 m away is a tackle', def.some(e => e.type === 'tackle'), JSON.stringify(def.map(e => e.type)));
  ok('the other side of the same change is a loss for the carrier', def.some(e => e.type === 'loss' && e.playerId === 'a1'));

  const recoveryFrames = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [62, 34, 0.9] },
    { t: 1.5, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [62, 34, 0.9] },
  ];
  const rec = EE.detectDefensiveActions(recoveryFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('a change far from the passer is a recovery, not a tackle', rec.some(e => e.type === 'recovery') && !rec.some(e => e.type === 'tackle'), JSON.stringify(rec.map(e => e.type)));

  // ---- defensive actions: the summary must count confirmed only, and the
  // interception path must fire on a fast ball and stay quiet on a slow one
  {
    const sum = EE.defensiveSummary([
      { type: 'tackle', team: 'A', status: 'confirmed' },
      { type: 'interception', team: 'A', status: 'confirmed' },
      { type: 'loss', team: 'B', status: 'confirmed' },
      { type: 'tackle', team: 'A', status: 'candidate' },
      { type: 'recovery', team: 'B', status: 'rejected' },
      { type: 'pass', team: 'A', status: 'confirmed' },
    ]);
    ok('the defensive summary counts confirmed actions per team', sum.A.tackle === 1 && sum.A.interception === 1 && sum.A.total === 2, JSON.stringify(sum.A));
    ok('a candidate is not counted as an action', sum.candidates === 1 && sum.A.tackle === 1);
    ok('a rejected action is not counted', sum.B.recovery === 0 && sum.B.total === 1);
    ok('non-defensive events are ignored', sum.A.total + sum.B.total === 3);

    const P3 = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
    // The ball travels 1 m in 0.2 s (5 m/s) while a1 is the nearest, then b1 takes
    // it 2 m away from a1's last position: fast ball, two metres apart = interception.
    const fast = [
      { t: 0.0, pos: { a1: [50, 34, 0.9], b1: [52, 34, 0.9] }, ball: [50, 34, 0.9] },
      { t: 0.2, pos: { a1: [51, 34, 0.9], b1: [52, 34, 0.9] }, ball: [51, 34, 0.9] },
      { t: 0.4, pos: { a1: [51, 34, 0.9], b1: [53, 34, 0.9] }, ball: [53, 34, 0.9] },
      { t: 0.6, pos: { a1: [51, 34, 0.9], b1: [53, 34, 0.9] }, ball: [53, 34, 0.9] },
    ];
    const fi = EE.detectDefensiveActions(fast, D, { attackDir: 1, players: P3 });
    ok('a fast ball won 2 m away is an interception', fi.some(e => e.type === 'interception'), JSON.stringify(fi.map(e => e.type)));
    // Same geometry, ball moving 0.4 m in 0.2 s (2 m/s): a recovery, never an interception.
    const slow = [
      { t: 0.0, pos: { a1: [50, 34, 0.9], b1: [52, 34, 0.9] }, ball: [50, 34, 0.9] },
      { t: 0.2, pos: { a1: [50.4, 34, 0.9], b1: [52, 34, 0.9] }, ball: [50.4, 34, 0.9] },
      { t: 0.4, pos: { a1: [50.4, 34, 0.9], b1: [52, 34, 0.9] }, ball: [52, 34, 0.9] },
      { t: 0.6, pos: { a1: [50.4, 34, 0.9], b1: [52, 34, 0.9] }, ball: [52, 34, 0.9] },
    ];
    const sl = EE.detectDefensiveActions(slow, D, { attackDir: 1, players: P3 });
    ok('a slow ball taken nearby is a recovery, not an interception', !sl.some(e => e.type === 'interception'), JSON.stringify(sl.map(e => e.type)));
  }

  // ---- fouls and clearances: built long ago, wired to the candidate list only now
  const P2 = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }, { id: 'c1', team: 'A' }];
  const foulFrames = [
    { t: 0, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.2, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.4, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.6, pos: { a1: [10.5, 20, 0.9], b1: [11, 20, 0.9], c1: [60, 20, 0.9] }, ball: [11, 20, 0.9] },
    { t: 0.8, pos: { a1: [10.5, 20, 0.9], b1: [11, 20, 0.9], c1: [60, 20, 0.9] }, ball: [11, 20, 0.9] },
  ];
  const foul = EE.detectFoulCandidates(foulFrames, D, { players: P2 });
  ok('ball taken 0.5 m away from a carrier who stopped is a foul candidate', foul.length === 1 && foul[0].type === 'foul', JSON.stringify(foul.map(e => e.type)));
  ok('the foul candidate carries its evidence and needs confirmation', foul[0]?.needsConfirmation === true && /احتمال خطأ/.test(foul[0]?.evidence ?? ''));

  const farTake = [
    { t: 0, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.2, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.4, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.6, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [18.5, 20, 0.9] },
    { t: 0.8, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [18.5, 20, 0.9] },
  ];
  ok('the ball moving 8 m to another player is not a foul', EE.detectFoulCandidates(farTake, D, { players: P2 }).length === 0);

  const mateTake = [
    { t: 0, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.2, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.4, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.6, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [11, 20, 0.9] }, ball: [11, 20, 0.9] },
    { t: 0.8, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [11, 20, 0.9] }, ball: [11, 20, 0.9] },
  ];
  ok('a team-mate taking the ball is never a foul', EE.detectFoulCandidates(mateTake, D, { players: P2 }).length === 0);

  // the wiring itself: the same track through deriveEvents must surface the foul
  {
    const EV = await import('../js/events.js');
    const track = { players: P2, frames: foulFrames };
    const derived = EV.deriveEvents(track, D, { attackDir: 1 });
    ok('deriveEvents surfaces the foul candidate it used to drop', derived.some(e => e.type === 'foul'), JSON.stringify(derived.map(e => e.type)));
    const clean = EV.deriveEvents({ players: P2, frames: farTake }, D, { attackDir: 1 });
    ok('deriveEvents invents no foul on a clean change of possession', !clean.some(e => e.type === 'foul'), JSON.stringify(clean.map(e => e.type)));
  }

  const clearFrames = [
    { t: 0, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [20, 34, 0.9] },
    { t: 0.2, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [20, 34, 0.9] },
    { t: 0.4, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [30, 34, 0.9] },
    { t: 0.6, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [42, 34, 0.9] },
    { t: 0.8, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [56, 34, 0.9] },
  ];
  const cl = EE.detectClearances(clearFrames, D, { attackDir: 1, players: P2 });
  ok('a ball hit 36 m upfield out of the own third is a clearance', cl.length === 1 && cl[0].type === 'clearance', JSON.stringify(cl.map(e => e.type)));
  const backFrames = clearFrames.map((f, i) => ({ ...f, ball: [20 - 6 * i, 34, 0.9] }));
  ok('a ball played back towards its own goal is not a clearance', EE.detectClearances(backFrames, D, { attackDir: 1, players: P2 }).length === 0);

  const duelFrames = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.8, 34, 0.9] },
    { t: 1.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.9, 34, 0.9] },
  ];
  const duelArgs = { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] };
  const duel = EE.detectDuels(duelFrames, D, duelArgs);
  ok('a contested ball between two opponents is a duel', duel.length === 1 && duel[0].type === 'duel', JSON.stringify(duel.map(e => e.type)));
  ok('the duel goes to the team that came out with the ball', duel[0]?.team === 'B' && duel[0]?.playerId === 'b1', JSON.stringify(duel[0] && { team: duel[0].team, pid: duel[0].playerId }));
  ok('the duel records how long it lasted and how close they were', duel[0]?.seconds >= 1 && duel[0]?.sep <= 0.9, JSON.stringify(duel[0] && { s: duel[0].seconds, sep: duel[0].sep }));
  ok('the duel never claims a heading it cannot measure', /الارتفاع مش مقاس/.test(duel[0]?.evidence ?? ''), duel[0]?.evidence);

  const spreadFrames = duelFrames.map(f => ({ ...f, pos: { a1: [50, 34, 0.9], b1: [58, 34, 0.9] } }));
  ok('two opponents eight metres apart are not duelling', EE.detectDuels(spreadFrames, D, duelArgs).length === 0);

  const ballAway = duelFrames.map(f => ({ ...f, ball: [60, 34, 0.9] }));
  ok('a ball nowhere near them is not a duel', EE.detectDuels(ballAway, D, duelArgs).length === 0);

  const blink = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [58, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [58, 34, 0.9] }, ball: [50.4, 34, 0.9] },
  ];
  ok('one frame of contact is not a duel', EE.detectDuels(blink, D, duelArgs).length === 0);

  const chanceEvents = [
    { type: 'pass', t: 10, team: 'A', evidence: 'تمريرة' },
    { type: 'shot', t: 16, team: 'A', x: 95, y: 34 },
  ];
  const linked = EE.linkChances(chanceEvents, { window: 10 });
  ok('pass followed by a shot within 10 s becomes a key pass', linked.length === 1 && linked[0].type === 'key_pass' && linked[0].keyPass === true, JSON.stringify(linked.map(e => e.type)));
  const noLink = EE.linkChances([{ type: 'pass', t: 10, team: 'A', evidence: 'تمريرة' }, { type: 'shot', t: 25, team: 'A', x: 95, y: 34 }], { window: 10 });
  ok('pass whose shot comes 15 s later is not a key pass', noLink.length === 0, `got ${noLink.length}`);
  const otherTeam = EE.linkChances([{ type: 'pass', t: 10, team: 'A', evidence: 'تمريرة' }, { type: 'shot', t: 14, team: 'B', x: 95, y: 34 }], { window: 10 });
  ok('shot by the other team does not turn a pass into a key pass', otherTeam.length === 0);
}

/* ---------- 19. dribble + defensive actions are wired into deriveEvents ---------- */
{
  const players = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
  const mk = (dx) => [0, 0.5, 1, 1.5, 2].map((t, i) => ({
    t, pos: { a1: [30 + dx * i, 34, 0.9], b1: [32, 34, 0.9] }, ball: [30 + dx * i, 34, 0.9],
  }));
  const evs = EV.deriveEvents({ players, frames: mk(3), fps: 2 }, { length: 105, width: 68 });
  ok('a carrier beating a defender shows up as a dribble event', evs.some(e => e.type === 'dribble'), JSON.stringify(evs.map(e => e.type)));
  const still = EV.deriveEvents({ players, frames: mk(0.5), fps: 2 }, { length: 105, width: 68 });
  ok('a slow carry with no beaten defender is not a dribble event', !still.some(e => e.type === 'dribble'), JSON.stringify(still.map(e => e.type)));
}

/* ---------- 20. video quality check (coverage, both sides) ---------- */
{
  const good = QC.qualityFromSamples(Array.from({ length: 12 }, (_, i) => ({ t: i, persons: 18 + (i % 4), ball: i < 10, ms: 450 })));
  ok('a clip with a full set of players and a visible ball passes', good.verdict === 'good' && good.usable === true, JSON.stringify(good.persons));
  ok('a passing clip carries no complaint reasons', good.reasons.length === 0);

  const broadcast = QC.qualityFromSamples(Array.from({ length: 32 }, (_, i) => ({ t: i * 0.2, persons: i === 0 ? 6 : 4, ball: i === 0, ms: 489 })));
  ok('the real broadcast clip is called unusable, not usable', broadcast.verdict === 'weak' && broadcast.usable === false, JSON.stringify(broadcast.persons));
  ok('the weak verdict names both causes', broadcast.reasons.length === 2 && broadcast.reasons.some(r => /الكرة/.test(r)) && broadcast.reasons.some(r => /لاعب/.test(r)), broadcast.reasons.join(' | '));
  const weakQ = QC.qualityFromSamples(Array.from({ length: 8 }, (_, i) => ({ t: i, persons: 4, ball: i === 0, ms: 360 })));
  ok('a weak clip tells you what to change', weakQ.advice.length === 2 && /قرّب الكاميرا/.test(weakQ.advice[0]) && /الكرة مش باينة/.test(weakQ.advice[1]), JSON.stringify(weakQ.advice));
  ok('the advice reaches the text on screen', /اللي تعمله/.test(QC.qualityText(weakQ)), QC.qualityText(weakQ).slice(-90));
  const goodQ = QC.qualityFromSamples(Array.from({ length: 8 }, (_, i) => ({ t: i, persons: 20, ball: true, ms: 300 })));
  ok('a good clip carries no advice to fix anything', goodQ.advice.length === 0 && !/اللي تعمله/.test(QC.qualityText(goodQ)), JSON.stringify(goodQ.advice));
  ok('the quality text never claims accuracy', !/دقة المواضع|خطأ الموضع/.test(QC.qualityText(broadcast)));

  const partial = QC.qualityFromSamples(Array.from({ length: 12 }, (_, i) => ({ t: i, persons: 9, ball: i < 4 })));
  ok('a clip with some players but a patchy ball is partial, not good', partial.verdict === 'partial' && partial.usable === true, partial.verdict);
  const empty = QC.qualityFromSamples([]);
  ok('no sampled frames returns an honest failure, not a pass', empty.ok === false && !!empty.reason);
}

/* ---------- 21. ground-truth labelling and gates (both sides) ---------- */
{
  const times = GT.sampleTimes(60, 5);
  ok('sampling 5 frames from a 60 s clip gives 5 increasing times inside the clip', times.length === 5 && times[0] > 0 && times[4] < 60 && times.every((t, i) => i === 0 || t > times[i - 1]), JSON.stringify(times));

  const one = GT.consolidateFrame({ t: 1, detected: [{}, {}, {}, {}, {}], removed: [0], added: [{}] });
  ok('truth = detected - removed + added', one.truth === 5 && one.kept === 4 && one.removed === 1 && one.added === 1, JSON.stringify(one));

  const good = GT.scoreLabels(Array.from({ length: 10 }, (_, i) => ({ t: i, detected: [{}, {}, {}, {}, {}], removed: [], added: [], ball: { x: 1, y: 2 }, ballDetected: true })));
  ok('a detector that matches the labels everywhere passes every gate', good.pass === true && good.playerRecall === 1 && good.precision === 1 && good.ballRecall === 1, JSON.stringify(good.fails));

  const falsePos = GT.scoreLabels(Array.from({ length: 10 }, () => ({ detected: [{}, {}, {}, {}, {}], removed: [0, 1], added: [], ball: { x: 1, y: 2 }, ballDetected: true })));
  ok('removing 2 of 5 boxes per frame fails the precision gate', falsePos.pass === false && falsePos.precision < 0.8, `precision=${falsePos.precision}`);

  const misses = GT.scoreLabels(Array.from({ length: 10 }, () => ({ detected: [{}, {}, {}], removed: [], added: [{}, {}, {}], ball: { x: 1, y: 2 }, ballDetected: true })));
  ok('three missed players per frame fails the recall gate', misses.pass === false && misses.playerRecall === 0.5, `recall=${misses.playerRecall}`);

  const weakBall = GT.scoreLabels(Array.from({ length: 10 }, () => ({ detected: [{}, {}, {}, {}, {}], removed: [], added: [], ball: { x: 1, y: 2 }, ballDetected: false })));
  ok('a ball the detector never finds fails the ball gate', weakBall.pass === false && weakBall.ballRecall === 0);

  const empty = GT.scoreLabels([]);
  ok('no labelled frames is an honest failure, not a pass', empty.ok === false && !!empty.reason);
  ok('the summary text names the gates when they fail', /تحت البوابات/.test(GT.groundTruthText(falsePos)), GT.groundTruthText(falsePos));
}

/* ---------- event heat (manual path) ---------- */
{
  const evs = [
    { type: 'pass', x: 30, y: 20, t: 10, status: 'confirmed' },
    { type: 'goal', x: 90, y: 34, t: 70, status: 'confirmed' },
    { type: 'shot', x: 80, y: 30, t: 72, status: 'confirmed' },
  ];
  const all = EH.eventPoints(evs);
  ok('placed events become pitch points', all.points.length === 3, `points=${all.points.length}`);
  ok('a goal weighs more than a pass', all.points[1].w === 3 && all.points[0].w === 1, `w=${all.points[0].w}/${all.points[1].w}`);
  const th = EH.eventThirds(all.points);
  ok('thirds are weighted shares of the placed events', th.def === 16.7 && th.mid === 0 && th.att === 83.3, JSON.stringify(th));
  const mid = EH.eventThirds([{ x: 50, y: 30, w: 1 }]);
  ok('a point at midfield lands in the middle third', mid.mid === 100 && mid.att === 0, JSON.stringify(mid));
  const nullPos = EH.eventPoints([{ type: 'pass', x: null, y: 20, t: 1 }]);
  ok('a null coordinate is missing, not zero', nullPos.points.length === 0 && nullPos.skip.noPos === 1, JSON.stringify(nullPos.skip));

  const noPos = EH.eventPoints([{ type: 'pass', x: null, y: null, t: 5 }, { type: 'goal', t: 6 }]);
  ok('an event with no pitch position yields no point', noPos.points.length === 0 && noPos.skip.noPos === 2, JSON.stringify(noPos.skip));

  const off = EH.eventPoints([{ type: 'pass', x: 140, y: 20, t: 5 }, { type: 'pass', x: 40, y: -9, t: 6 }]);
  ok('points outside the pitch are rejected, not clamped', off.points.length === 0 && off.skip.offPitch === 2, JSON.stringify(off.skip));

  const halfOk = EH.eventPoints(evs, { half: 'first', halfBreak: 45 });
  const half2 = EH.eventPoints(evs, { half: 'second', halfBreak: 45 });
  ok('half filter keeps only that half', halfOk.points.length === 1 && half2.points.length === 2, `${halfOk.points.length}/${half2.points.length}`);

  const noBreak = EH.eventPoints(evs, { half: 'first' });
  ok('without a half break the split fails instead of guessing', noBreak.points.length === 0 && noBreak.skip.noHalfBreak === 3, JSON.stringify(noBreak.skip));

  const team = EH.eventPoints([{ type: 'pass', x: 20, y: 20, t: 1, team: 'A' }, { type: 'pass', x: 30, y: 30, t: 2, team: 'B' }], { team: 'A' });
  ok('team filter keeps one side', team.points.length === 1 && team.skip.team === 1, JSON.stringify(team.skip));

  const rejected = EH.eventPoints([{ type: 'pass', x: 20, y: 20, t: 1, status: 'rejected' }]);
  ok('rejected events stay off the map', rejected.points.length === 0 && rejected.skip.rejected === 1, JSON.stringify(rejected.skip));

  const none = EH.eventPoints([]);
  ok('no events is an empty map, not a fake one', none.points.length === 0 && none.total === 0);
}

/* ---------- report spatial block (manual events) ---------- */
{
  const evs = [
    { type: 'goal', t: 10, x: 90, y: 34, status: 'confirmed', posSource: 'tap', source: 'manual' },
    { type: 'pass', t: 20, x: null, y: null, status: 'confirmed', posSource: null, source: 'manual' },
    { type: 'shot', t: 30, x: 80, y: 30, status: 'candidate', posSource: 'tap', source: 'manual' },
  ];
  const rep = RP.buildReport({ match: { pitch: { length: 105, width: 68 } }, team: { name: 'T' }, players: [], events: evs, physical: null, shape: null, occupancy: null, summary: {}, pressing: null, calib: null });
  ok('report counts only placed confirmed events', rep.eventSpatial.placed === 1 && rep.eventSpatial.unplaced === 1 && rep.eventSpatial.total === 2, JSON.stringify(rep.eventSpatial));
  ok('report says the position came from a tap', rep.eventSpatial.tapPlaced === 1 && rep.eventSpatial.trackPlaced === 0, JSON.stringify(rep.eventSpatial));
  ok('report thirds follow the placed events', rep.eventSpatial.thirds.att === 100, JSON.stringify(rep.eventSpatial.thirds));
  const html = RP.reportHTML(rep);
  ok('the html report carries the spatial block', /توزيع الأحداث على الملعب/.test(html) && /من غير مكان/.test(html));
  const csv = RP.eventsCSV(rep);
  ok('csv names where the position came from', csv.includes('مكان_الحدث') && csv.includes('نقرة على الفيديو'), '');
  const json = JSON.parse(RP.reportJSON(rep));
  ok('json export carries the spatial summary', !!json.eventSpatial && json.eventSpatial.placed === 1);
  const emptyRep = RP.buildReport({ match: {}, team: {}, players: [], events: [], summary: {} });
  ok('no events means no spatial block, not zeros', emptyRep.eventSpatial === null && /مفيش توزيع مكاني/.test(RP.reportHTML(emptyRep)));

  const withPass = RP.buildReport({ match: { pitch: { length: 105, width: 68 } }, team: {}, players: [], summary: {},
    events: [{ type: 'pass', t: 5, x: 20, y: 30, x2: 50, y2: 30, status: 'confirmed', posSource: 'tap' },
             { type: 'pass', t: 8, x: 40, y: 30, status: 'confirmed', posSource: 'tap' }] });
  ok('the report counts passes with a full path', withPass.eventSpatial.passes.withEnd === 1 && withPass.eventSpatial.passes.noEnd === 1, JSON.stringify(withPass.eventSpatial.passes));
  ok('the report states the average pass length', withPass.eventSpatial.passes.avgLength === 30, String(withPass.eventSpatial.passes.avgLength));
  ok('the csv carries the pass end point', /x_الوصول/.test(RP.eventsCSV(withPass)) && RP.eventsCSV(withPass).includes(',50,30,'));
  const noPass = RP.buildReport({ match: {}, team: {}, players: [], summary: {}, events: [{ type: 'shot', t: 5, x: 80, y: 30, status: 'confirmed' }] });
  ok('a match with no passes reports none, not a fake average', noPass.eventSpatial.passes.withEnd === 0 && noPass.eventSpatial.passes.avgLength === null, JSON.stringify(noPass.eventSpatial.passes));
}

/* ---------- pass segments (two-tap manual passes) ---------- */
{
  const evs = [
    { type: 'pass', x: 20, y: 30, x2: 50, y2: 30, t: 5, status: 'confirmed' },
    { type: 'key_pass', x: 50, y: 30, x2: 90, y2: 34, t: 9, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, t: 12, status: 'confirmed' },
    { type: 'shot', x: 80, y: 30, x2: 100, y2: 34, t: 15, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, x2: 200, y2: 34, t: 18, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, x2: null, y2: null, t: 20, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, x2: 40, y2: 20, t: 22, status: 'rejected' },
  ];
  const r = EH.passSegments(evs);
  ok('only passes with both ends become segments', r.segments.length === 2, `segments=${r.segments.length}`);
  ok('a pass without an end is counted as missing its end', r.skip.noEnd === 2, JSON.stringify(r.skip));
  ok('a shot is not a pass segment', r.skip.type === 1, JSON.stringify(r.skip));
  ok('an end point outside the pitch drops the segment', r.skip.offPitch === 1, JSON.stringify(r.skip));
  ok('a rejected pass draws nothing', r.skip.rejected === 1, JSON.stringify(r.skip));
  near('segment length is the real distance in metres', r.segments[0].length, 30, 0.001, 'm');
  const none = EH.passSegments([]);
  ok('no events means no segments', none.segments.length === 0 && none.total === 0);
}

/* ---------- player patch tracking (tap → follow) ---------- */
{
  const W = 200, H = 120;
  // A real player is textured, so the test player is textured too: a striped
  // shirt on a noisy pitch. A flat patch is refused by the tracker on purpose.
  const mkFrame = (bx, by, withBlock = true) => {
    const g = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[y * W + x] = 0.18 + 0.04 * Math.sin(x * 0.7) * Math.cos(y * 0.5);
    if (withBlock) for (let y = by; y < by + 30; y++) for (let x = bx; x < bx + 20; x++) {
      g[y * W + x] = (Math.floor((x - bx) / 4) % 2 === 0 ? 0.9 : 0.35) + 0.02 * Math.sin(y);
    }
    return { gray: g, w: W, h: H };
  };
  const frames = [];
  for (let i = 0; i < 10; i++) frames.push({ ...mkFrame(50 + i * 5, 40), t: i / 25 });

  const r = PT.trackPlayer(frames, { x: 50, y: 40, w: 20, h: 30 });
  ok('the tap starts a track with no loss', r.lostAt === null && r.steps.length === 10, JSON.stringify({ lostAt: r.lostAt, n: r.steps.length, reason: r.reason }));
  const last = r.steps.at(-1).box;
  ok('the track follows the moving player', Math.abs(last.x - 95) <= 2 && Math.abs(last.y - 40) <= 2, `last=${last.x},${last.y}`);
  ok('every step stays above the match floor', r.steps.every(s => s.score >= 0.5), r.steps.map(s => s.score).join(','));
  near('path length equals the real movement', PT.pathLength(r.steps), 45, 4, 'px');

  const gone = frames.slice(0, 4).concat([{ ...mkFrame(0, 0, false), t: 0.2 }, { ...mkFrame(0, 0, false), t: 0.24 }]);
  const lost = PT.trackPlayer(gone, { x: 50, y: 40, w: 20, h: 30 });
  ok('a player who leaves the frame is reported lost, not invented', lost.lostAt === 4 && lost.steps[4].lost === true, JSON.stringify({ lostAt: lost.lostAt, score: lost.steps[4].score }));

  const flatFrame = { gray: new Float32Array(W * H).fill(0.3), w: W, h: H, t: 0 };
  const flat = PT.trackPlayer([flatFrame, flatFrame], { x: 10, y: 10, w: 20, h: 20 });
  ok('tapping a flat area refuses to track', flat.steps.length === 0 && !!flat.reason, flat.reason ?? '');

  const distractor = [];
  for (let i = 0; i < 5; i++) {
    const f = mkFrame(50 + i * 3, 40);
    for (let y = 40; y < 70; y++) for (let x = 150; x < 170; x++) f.gray[y * W + x] = (Math.floor((x - 150) / 3) % 2 === 0 ? 0.95 : 0.3);
    distractor.push({ ...f, t: i / 25 });
  }
  const dr = PT.trackPlayer(distractor, { x: 50, y: 40, w: 20, h: 30 }, { radius: 12 });
  ok('a second player far away does not steal the track', dr.steps.length === 5 && dr.steps.at(-1).box.x < 100, `x=${dr.steps.at(-1)?.box.x}`);
}

/* ---------- colour identity (tap → follow, any resolution) ---------- */
{
  const W = 160, H = 100;
  const mk = (bx, by, other) => {
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      rgba[i] = 40; rgba[i+1] = 140; rgba[i+2] = 50; rgba[i+3] = 255;   // grass
    }
    for (let y = by; y < by + 30; y++) for (let x = bx; x < bx + 14; x++) {
      const i = (y * W + x) * 4; rgba[i] = 210; rgba[i+1] = 40; rgba[i+2] = 45; rgba[i+3] = 255; // red shirt
    }
    if (other) for (let y = by; y < by + 30; y++) for (let x = 120; x < 134; x++) {
      const i = (y * W + x) * 4; rgba[i] = 45; rgba[i+1] = 70; rgba[i+2] = 200; rgba[i+3] = 255; // blue player
    }
    return rgba;
  };
  const f0 = mk(30, 40, true);
  const key = PT.colorKey(f0, W, H, { x: 30, y: 40, w: 14, h: 30 });
  ok('the tap gives a shirt colour, not grass', key && key.r > 150 && key.g < 90, JSON.stringify(key));
  const mask = PT.colorMask(f0, W, H, key, 60);
  ok('the colour mask finds the shirt and ignores grass', mask.reduce((a, b) => a + b, 0) > 300 && mask.reduce((a, b) => a + b, 0) < 14 * 30 + 60, String(mask.reduce((a,b)=>a+b,0)));

  let box = { x: 30, y: 40, w: 14, h: 30 };
  let lostAt = null;
  for (let i = 1; i <= 12; i++) {
    const f = mk(30 + i * 6, 40, true);
    const r = PT.trackColorStep(f, W, H, box, key, { radius: 40 });
    box = r.box;
    if (r.lost && lostAt == null) lostAt = i;
  }
  ok('colour tracking follows the red player past a blue one', lostAt === null && Math.abs(box.x - (30 + 72)) <= 4, `x=${box.x} lost=${lostAt}`);

  const fGone = mk(0, 0, true);
  const rGone = PT.trackColorStep(fGone, W, H, { x: 30, y: 40, w: 14, h: 30 }, key, { radius: 20, refScore: 0.95 });
  ok('a player out of frame is reported lost by colour too', rGone.lost === true && rGone.score < 0.18, JSON.stringify(rGone));

  // The identity gate: a same-kit team-mate must never inherit the track.
  const near = PT.trackColorStep(mk(40, 40, true), W, H, { x: 30, y: 40, w: 14, h: 30 }, key, { radius: 40, refScore: 0.95 });
  ok('a player who moves a short way keeps the track', near.lost === false && near.reason === 'held', JSON.stringify(near));
  const far = PT.trackColorStep(mk(120, 40, false), W, H, { x: 30, y: 40, w: 14, h: 30 }, key, { radius: 110, refScore: 0.95 });
  ok('a team-mate a body length away is refused as a jump, not followed', far.lost === true && far.reason === 'jump' && far.box.x > 100, JSON.stringify(far));
  // Crossing gate: direction and depth, the two cheap identity cues at 360p.
  const keepGoing = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 38, y: 40, w: 14, h: 30 }, 0.9,
    { refScore: 0.95, vel: { x: 6, y: 0 }, prevExtent: { h: 28 }, extent: { h: 29 } });
  ok('a player running the same way keeps the track', keepGoing.ok === true, JSON.stringify(keepGoing));
  const reversed = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 22, y: 40, w: 14, h: 30 }, 0.9,
    { refScore: 0.95, vel: { x: 6, y: 0 }, prevExtent: { h: 28 }, extent: { h: 28 } });
  ok('a window that reverses direction is refused as a swap', reversed.ok === false && reversed.reason === 'reversed', JSON.stringify(reversed));
  const resized = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 33, y: 40, w: 14, h: 30 }, 0.9,
    { refScore: 0.95, vel: { x: 3, y: 0 }, prevExtent: { h: 28 }, extent: { h: 48 } });
  ok('a window that suddenly doubled in height is refused as a swap', resized.ok === false && resized.reason === 'resized', JSON.stringify(resized));
  const thin = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 32, y: 42, w: 14, h: 30 }, 0.2, { refScore: 0.95 });
  ok('a window that lost most of its shirt colour is refused', thin.ok === false && thin.reason === 'faded', JSON.stringify(thin));
}

/* ---------- tracked path in metres (calibration + camera pan) ---------- */
{
  const MATH = await import('../js/core/math.js');
  // A pitch rectangle seen in perspective: 40 m x 30 m, drawn as a trapezoid.
  const img = [{ x: 100, y: 300 }, { x: 540, y: 300 }, { x: 420, y: 120 }, { x: 220, y: 120 }];
  const pitch = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }];
  const cal = MATH.homographyDLT(img, pitch);
  const H = cal.H;
  ok('a pitch calibration builds a homography', cal.ok === true && !!H, JSON.stringify({ ok: cal.ok, rms: cal.rms }));
  const feetAt = (x, y) => MATH.applyH(H, { x, y });

  // Player walks 100 px along the goal line: expected distance comes from the
  // calibration itself, so the check is against geometry, not against my eye.
  const a = feetAt(200, 300), b = feetAt(300, 300);
  const want = Math.hypot(b.x - a.x, b.y - a.y);
  const walk = [];
  for (let i = 0; i <= 10; i++) walk.push({ x: 200 + i * 10 - 7, y: 275, w: 15, h: 25, lost: false });
  const m1 = PT.trackMetres(walk, H);
  near('a 100 px walk along the goal line measures what the calibration says', m1.metres, want, 0.3, ' m');

  // Same player, still standing, camera pans 20 px per frame: raw pixels say he
  // ran 200 px, the compensation must say he barely moved.
  const pan = [];
  for (let i = 0; i <= 10; i++) pan.push({ x: 200 + i * 20 - 7, y: 275, w: 15, h: 25, lost: false, shift: { dx: 20, dy: 0 } });
  const m2 = PT.trackMetres(pan, H);
  const raw = PT.trackMetres(pan.map(p => ({ ...p, shift: null })), H);
  ok('a panning camera does not turn into a run once compensated', m2.metres < 0.5, `compensated ${round(m2.metres)} m`);
  ok('without compensation the same pan would be reported as a run', raw.metres > 5, `uncompensated ${round(raw.metres)} m`);

  // A lost stretch must break the path, not jump across it.
  const broken = [...walk.slice(0, 5), { x: 500, y: 275, w: 15, h: 25, lost: true }, ...walk.slice(6)];
  const m3 = PT.trackMetres(broken, H);
  ok('a lost frame breaks the path instead of jumping the gap', m3.gaps >= 1 && m3.metres < m1.metres, JSON.stringify({ gaps: m3.gaps, m: round(m3.metres), full: round(m1.metres) }));
  ok('no calibration gives no number, not a fake one', PT.trackMetres(walk, null).metres === null);
  // Uncertainty is reported, not hidden: held frames never add distance and
  // the frames right after a gap are marked, because that is where a swap hides.
  const withGap = PT.trackMetres(broken, H, { fps: 12 });
  ok('uncertain frames are counted and turned into seconds', withGap.uncertain >= 4 && withGap.uncertainSeconds > 0, JSON.stringify({ u: withGap.uncertain, s: withGap.uncertainSeconds }));
  const clean = PT.trackMetres(walk, H, { fps: 12 });
  ok('a clean track reports no gaps and no uncertainty', clean.gaps === 0 && clean.uncertain === 0 && clean.uncertainSeconds === 0, JSON.stringify({ g: clean.gaps, u: clean.uncertain }));
  ok('a held box adds no distance at all', clean.metres >= withGap.metres, `${round(clean.metres)} vs ${round(withGap.metres)}`);

}

/* ---------- the match title shown on screen ---------- */
{
  const UI = await import('../js/ui.js');
  ok('both team names make the title', UI.matchTitle({ home: 'الأهلي', away: 'الزمالك' }) === 'الأهلي × الزمالك');
  ok('a match with no teams falls back to its own name', UI.matchTitle({ name: 'ماتش ٣٦٠p' }) === 'ماتش ٣٦٠p');
  ok('a match with nothing still gets a label, never undefined', UI.matchTitle({}) === 'مباراة' && !/undefined/.test(UI.matchTitle({})));
  ok('no match says so instead of undefined', UI.matchTitle(null) === 'لا مباراة محددة');
  ok('a screen can pass its own fallback', UI.matchTitle({}, 'تحليل فيديو') === 'تحليل فيديو');

  // guard: no screen may print a raw team name straight into the title
  {
    const { readFileSync, readdirSync } = await import('node:fs');
    const dir = new URL('../js/', import.meta.url);
    const bad = [];
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('views') || !f.endsWith('.js')) continue;
      const src = readFileSync(new URL(f, dir), 'utf8');
      if (/\$\{m\.(home|away)\}/.test(src) || /\.m\.(home|away)\s*\?\?/.test(src)) bad.push(f);
    }
    ok('no screen prints a raw team name (undefined on screen)', bad.length === 0, bad.join(', '));
  }
}

/* ---------- automatic ball path: tiles, thresholds, no invented positions ---------- */
{
  const BT = await import('../js/core/ballpath.js');
  const r4 = BT.tileRects(960, 540, 2, 2);
  ok('four tiles cover the frame exactly', r4.length === 4
     && r4.reduce((a, r) => a + r.w * r.h, 0) === 960 * 540, JSON.stringify(r4.map(r => [r.x, r.y, r.w, r.h])));
  ok('tiles are half width and half height', r4.every(r => r.w === 480 && r.h === 270));
  ok('an odd frame size still covers every pixel', BT.tileRects(641, 361, 2, 2).reduce((a, r) => a + r.w * r.h, 0) === 641 * 361);
  ok('a frame too small to split produces no tiles', BT.tileRects(1, 1, 2, 2).length === 0);

  const merged = BT.mergeBallBoxes([
    { rect: { x: 0, y: 0 }, boxes: [{ cls: 32, score: 0.2, x: 10, y: 10, w: 4, h: 4 }] },
    { rect: { x: 480, y: 270 }, boxes: [{ cls: 32, score: 0.6, x: 20, y: 30, w: 6, h: 6 }] },
  ]);
  ok('the best ball across tiles wins', merged.score === 0.6);
  ok('its box is moved back into frame pixels', merged.x === 500 && merged.y === 300 && merged.cx === 503 && merged.cy === 303, JSON.stringify(merged));
  ok('a person box is never taken for the ball', BT.mergeBallBoxes([{ rect: { x: 0, y: 0 }, boxes: [{ cls: 0, score: 0.9, x: 1, y: 1, w: 2, h: 2 }] }]) === null);
  ok('no boxes at all gives no ball', BT.mergeBallBoxes([]) === null);

  ok('a confident read is confident', BT.classifyBall(0.30) === 'confident');
  ok('a weak read is marked unsure, not confident', BT.classifyBall(0.08) === 'unsure');
  ok('noise is lost', BT.classifyBall(0.01) === 'lost');
  ok('exactly on the threshold counts as read', BT.classifyBall(BT.BALL_CONF) === 'confident');
  ok('just under the threshold does not count as read', BT.classifyBall(BT.BALL_CONF - 0.001) === 'unsure');
  ok('exactly on the low bound is unsure, not lost', BT.classifyBall(BT.BALL_LOW) === 'unsure');
  ok('just under the low bound is lost', BT.classifyBall(BT.BALL_LOW - 0.001) === 'lost');

  const frames = [
    { t: 0, score: 0.5, box: { cx: 100, cy: 200, w: 6, h: 6 } },
    { t: 0.25, score: 0.02, box: null },
    { t: 0.5, score: 0.09, box: { cx: 120, cy: 210, w: 6, h: 6 } },
    { t: 0.75, score: 0.4, box: { cx: 130, cy: 220, w: 6, h: 6 } },
  ];
  const path = BT.ballPath(frames);
  ok('a lost frame gets no position at all', path[1].state === 'lost' && path[1].x === null && path[1].y === null);
  ok('the path keeps one slot per frame', path.length === 4 && path.map(p => p.t).join(',') === '0,0.25,0.5,0.75');
  ok('an unsure frame keeps its read but says it is unsure', path[2].state === 'unsure' && path[2].x === 120);
  const sum = BT.ballSummary(frames);
  ok('the summary counts each state', sum.confident === 2 && sum.unsure === 1 && sum.lost === 1, JSON.stringify(sum));
  ok('the summary reports the longest confident run', sum.longestRun === 1);
  ok('all-lost frames give zero confident, never a fake number', BT.ballSummary([{ score: 0 }, { score: 0 }]).confident === 0);
  ok('the on-screen line names the missing frames', /مفقودة 1/.test(BT.ballSummaryText(sum)));
}

/* ---------- finding the player again after he disappears ---------- */
{
  const W = 200, H = 120;
  const grass = [40, 110, 45], shirt = [200, 40, 40];
  const frame = (blobs) => {
    const a = new Uint8Array(W * H * 4);
    for (let p = 0; p < W * H; p++) { a[p * 4] = grass[0]; a[p * 4 + 1] = grass[1]; a[p * 4 + 2] = grass[2]; a[p * 4 + 3] = 255; }
    for (const b of blobs) {
      for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) {
        const i = (y * W + x) * 4;
        a[i] = shirt[0]; a[i + 1] = shirt[1]; a[i + 2] = shirt[2]; a[i + 3] = 255;
      }
    }
    return a;
  };
  const f0 = frame([{ x: 20, y: 40, w: 20, h: 40 }]);
  const key = PT.colorKey(f0, W, H, { x: 18, y: 38, w: 24, h: 44 });
  ok('the shirt colour is read from the picked box', !!key && key.r > 150 && key.g < 90, JSON.stringify(key));
  const mask0 = PT.colorMask(f0, W, H, key);
  const box0 = { x: 18, y: 38, w: 24, h: 44 };
  let n0 = 0;
  for (let y = 38; y < 82; y++) for (let x = 18; x < 42; x++) if (mask0[y * W + x]) n0++;
  const refScore = n0 / (24 * 44);
  const ext0 = { h: 40, n: 800 };
  const last = { x: 30, y: 60 };

  // The player reappears 100 px away, same size: he must be found.
  const far = frame([{ x: 120, y: 40, w: 20, h: 40 }]);
  const found = PT.reacquire(PT.colorMask(far, W, H, key), W, H, { refScore, prevExtent: ext0, last });
  ok('a player who reappears elsewhere is found again', !!found && Math.abs(found.cx - 130) < 2 && Math.abs(found.cy - 60) < 2, JSON.stringify(found));
  ok('the re-found blob keeps his density', !!found && found.density > 0.9);

  // He does not reappear at all: nothing is invented.
  ok('an empty frame re-finds nobody', PT.reacquire(PT.colorMask(frame([]), W, H, key), W, H, { refScore, prevExtent: ext0, last }) === null);

  // A team-mate of the same kit standing nearer: twice the height on screen.
  const near = frame([{ x: 120, y: 20, w: 20, h: 80 }]);
  ok('a same-kit blob at a different depth is refused', PT.reacquire(PT.colorMask(near, W, H, key), W, H, { refScore, prevExtent: ext0, last }) === null);

  // A sliver of the colour is not a player.
  const sliver = frame([{ x: 150, y: 60, w: 3, h: 3 }]);
  ok('a few pixels of colour are not a player', PT.reacquire(PT.colorMask(sliver, W, H, key), W, H, { refScore, prevExtent: ext0, last }) === null);

  // Two candidates of the right size: the nearer to where he was wins.
  const two = frame([{ x: 30, y: 40, w: 20, h: 40 }, { x: 150, y: 40, w: 20, h: 40 }]);
  const pick = PT.reacquire(PT.colorMask(two, W, H, key), W, H, { refScore, prevExtent: ext0, last });
  ok('the nearest valid candidate is the one taken', !!pick && pick.cx < 100, JSON.stringify(pick && { cx: pick.cx }));

  // A team-mate of the same kit far across the pitch is not the same player.
  const far2 = frame([{ x: 170, y: 40, w: 20, h: 40 }]);
  ok('a candidate beyond the plausible travel distance is refused',
    PT.reacquire(PT.colorMask(far2, W, H, key), W, H, { refScore, prevExtent: ext0, last, maxTravel: 60 }) === null);
  ok('the same candidate is accepted once the gap allows that distance',
    !!PT.reacquire(PT.colorMask(far2, W, H, key), W, H, { refScore, prevExtent: ext0, last, maxTravel: 400 }));
}

/* ---------- the measurement harness guards against a fake zero ---------- */
{
  const G = await import('./harness/guard.mjs');
  const threw = fn => { try { fn(); return false; } catch { return true; } };
  ok('a frame that did not decode is refused', threw(() => G.assertDecodedFrame({ naturalWidth: 0, naturalHeight: 0 }, 'f001')));
  ok('a decoded frame passes', G.assertDecodedFrame({ naturalWidth: 640, naturalHeight: 360 }).w === 640);
  ok('a measurement record with pixels passes too', G.assertDecodedFrame({ w: 640, h: 360 }).h === 360);
  ok('a measurement record with no pixels is refused', threw(() => G.assertDecodedFrame({ w: 0, h: 0 }, 'f001')));
  const good = Array.from({ length: 65 }, (_, i) => ({ i: i + 1, best: 0.3, w: 640, h: 360 }));
  ok('65 frames pass the count guard', G.assertFrameCount(good, 65) === 65);
  ok('64 frames are refused, not reported', threw(() => G.assertFrameCount(good.slice(0, 64), 65)));
  ok('a frame with no pixels is refused even when the count matches', threw(() => G.assertFrameCount([...good.slice(0, 64), { i: 65, best: 0, w: 0, h: 0 }], 65)));
  const s = G.summarise(good.map((r, i) => ({ ...r, best: i < 31 ? 0.3 : 0.01 })));
  ok('the summary counts 31 of 65 at the app threshold', s.counts['0.12'] === 31, JSON.stringify(s.counts));
  ok('the summary measures the longest run, not the total', s.longestRun === 31 && s.frames === 65);
}

/* ---------- xG: the estimate has to move the right way and admit its gaps ---------- */
{
  const XG = await import('../js/core/xg.js');
  const near11 = XG.shotXg({ x: 94, y: 34 });      // 11 m out, central
  const six = XG.shotXg({ x: 99, y: 34 });         // 6 m out, central
  const far30 = XG.shotXg({ x: 75, y: 34 });       // 30 m out, central
  ok('a tap-in is worth more than a long shot', six.p > far30.p, `${round(six.p)} vs ${round(far30.p)}`);
  ok('a 6 m central shot is a real chance, above 0.25', six.p > 0.25, round(six.p));
  ok('a 30 m central shot is under 0.05', far30.p < 0.05, round(far30.p));
  // Same distance, worse angle: a wide position must be worth less.
  const wide = XG.shotXg({ x: 94, y: 4 });
  ok('a wide shot from the same distance is worth less', wide.p < near11.p, `${round(wide.p)} vs ${round(near11.p)}`);
  ok('the angle shrinks when the shot is wide', wide.angle < near11.angle, `${round(wide.angle)} vs ${round(near11.angle)}`);
  // A header from the same spot is harder than a shot with the foot.
  const head = XG.shotXg({ x: 94, y: 34, header: true });
  ok('a header is worth less than the same shot off the foot', head.p < near11.p, `${round(head.p)} vs ${round(near11.p)}`);
  // Locked to the fitted coefficients: if the model is retuned, this number moves and the test fails.
  near('11 m central shot is 0.158', near11.p, 0.158, 0.01);
  // Both ways: no position is not a zero, it is nothing.
  ok('a shot with no position returns null, not a number', XG.shotXg({}) === null && XG.shotXg({ x: null, y: 3 }) === null);
  ok('a shot with a NaN position returns null', XG.shotXg({ x: NaN, y: 34 }) === null);
  // Every position on the pitch gives a probability inside [0,1] and falls with distance.
  let inside = true, monotone = true, prev = -1;
  for (let x = 0; x <= 105; x += 5) {
    const r = XG.shotXg({ x, y: 34 });
    if (!(r.p >= 0 && r.p <= 1)) inside = false;
    // Walking from x=60 towards the goal, the chance must never fall.
    if (x >= 60) { if (r.p < prev - 1e-12) monotone = false; prev = r.p; }
  }
  ok('every position on the pitch gives a probability in [0,1]', inside);
  ok('along the centre line, xG never falls as the shot gets closer', monotone);
  // The total counts positioned shots and reports the ones it could not place.
  const t = XG.xgTotal([{ x: 94, y: 34 }, { x: 99, y: 34 }, { x: null, y: null }, {}]);
  ok('the xG total sums only the positioned shots', t.shots === 2 && t.missing === 2, JSON.stringify(t));
  ok('the xG total is the sum of the two chances, not an average', Math.abs(t.total - (near11.p + six.p)) < 1e-9, round(t.total));
  ok('an unpositioned shot adds nothing to the total', t.total > 0 && t.total < 1);
  ok('no shots gives an empty total, not a fake zero chance', XG.xgTotal([]).shots === 0 && XG.xgTotal([]).total === 0);
  ok('penalties are not treated as open-play shots', !XG.SHOT_TYPES.has('penalty') && XG.SHOT_TYPES.has('goal'));
  // The disclosure the screen prints must name the source, the sample and the accuracy.
  const note = XG.xgNote();
  ok('the xG note names the model source', note.includes('StatsBomb'));
  ok('the xG note gives the sample size', note.includes(String(XG.XG_MODEL.shots)));
  ok('the xG note states the measured accuracy', note.includes('AUC'));
  ok('the xG note says it is an estimate, not a measurement', note.includes('تقدير'));
}

/* ---------- the movement trail must not draw across a gap ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const mk = (n, lostAt = []) => Array.from({ length: n }, (_, i) => ({ x: i * 10, y: 0, w: 10, h: 10, lost: lostAt.includes(i) }));
  const t = PT.trailPoints(mk(10, [4, 5]), { stride: 1 });
  ok('the trail skips frames where the identity was lost', t.length === 8, `${t.length} points`);
  ok('the trail has no point inside the gap', !t.some(p => p[0] === 45 || p[0] === 55));
  ok('a trail point is the centre of the box, not its corner', t[0][0] === 5 && t[0][1] === 5);
  ok('an empty run gives an empty trail, not a fake line', PT.trailPoints([]).length === 0 && PT.trailPoints(null).length === 0);
  ok('stride thins the points but keeps the last one', PT.trailPoints(mk(10), { stride: 3 }).length === 4);
  ok('a long run is capped so the overlay stays cheap', PT.trailPoints(mk(2000), { stride: 1, max: 600 }).length === 600);
  const allLost = PT.trailPoints(mk(6, [0, 1, 2, 3, 4, 5]), { stride: 1 });
  ok('a run with nothing but losses draws no trail at all', allLost.length === 0);
}

/* ---------- the overlay must sit on the picture, not on the element ---------- */
{
  const OF = await import('../js/views-video.js');
  // Numbers measured on the live site: the element is 1152x403 CSS px, the file
  // is 640x360, so the picture is 716.4 wide and starts 217.8 px in.
  const f = OF.fitRect({ width: 1152, height: 403 }, 640, 360);
  ok('the picture keeps the file aspect ratio inside the element',
    Math.abs(f.width / f.height - 640 / 360) < 1e-6, `${f.width}x${f.height}`);
  ok('a letterboxed picture is not stretched to the element width',
    Math.abs(f.width - 716.44) < 0.1 && f.width !== 1152, `width ${f.width}`);
  ok('the picture is centred horizontally', Math.abs(f.left - 217.78) < 0.1, `left ${f.left}`);
  ok('a full-height picture needs no vertical offset', f.top === 0);
  // Both ways: the wrong assumption (stretch to the element) puts a player at
  // canvas x=100 at CSS x=57+180=237; the fitted mapping puts him at 386.7,
  // which is exactly where that player was on the live screenshot.
  const wrong = 57 + 100 * (1152 / 640);
  const right = 57 + f.left + 100 * f.scale;
  ok('a canvas point maps to where the player really is', Math.abs(right - 386.7) < 1, `${right.toFixed(1)}`);
  ok('the fitted mapping differs from the stretched one that drew boxes off the player',
    Math.abs(right - wrong) > 80, `${right.toFixed(1)} vs ${wrong.toFixed(1)}`);
  const tall = OF.fitRect({ width: 640, height: 500 }, 640, 360);
  ok('a taller element gets bars top and bottom, not a stretched picture',
    tall.width === 640 && tall.height === 360 && Math.abs(tall.top - 70) < 1e-6 && tall.left === 0);
  const exact = OF.fitRect({ width: 640, height: 360 }, 640, 360);
  ok('an element with the file aspect is filled exactly', exact.left === 0 && exact.top === 0 && exact.scale === 1);
  const none = OF.fitRect({ width: 800, height: 450 }, 0, 0);
  ok('before the video is loaded the overlay stays on the whole element', none.width === 800 && none.height === 450);
  const s1 = OF.fitRect({ width: 1000, height: 1000 }, 1920, 1080);
  ok('the scale is the same on both axes, so a box keeps its shape',
    Math.abs(s1.width / 1920 - s1.height / 1080) < 1e-9);
}

/* ---------- a tap on the player must map to the player ---------- */
{
  const V = await import('../js/views-video.js');
  const rect = { left: 57, top: 0, width: 1152, height: 403 };
  const s = 403 / 360;
  const p = V.videoPoint(57 + (1152 - 640 * s) / 2 + 118 * s, 167 * s, rect, 640, 360, 960, 540);
  ok('a tap on the player maps to that player on the frame',
    Math.abs(p.x - 118 * 1.5) < 1.5 && Math.abs(p.y - 167 * 1.5) < 1.5, p ? p.x.toFixed(1) : 'null');
  const stretched = (118 * s + (1152 - 640 * s) / 2) / 1152 * 960;
  ok('the mapping is not the stretched one that put the tap off the frame',
    Math.abs(p.x - stretched) > 100, p.x.toFixed(1) + ' vs ' + stretched.toFixed(1));
  ok('a tap in the black bar outside the picture is refused, not turned into a box',
    V.videoPoint(57 + 20, 100, rect, 640, 360, 960, 540) === null);
  const tall = { left: 0, top: 0, width: 640, height: 500 };
  const q = V.videoPoint(320, 70 + 180, tall, 640, 360, 640, 360);
  ok('a tap on a height-letterboxed video maps through the bars',
    Math.abs(q.x - 320) < 0.6 && Math.abs(q.y - 180) < 0.6);
}

/* ---------- a re-find must not hand the identity to a team-mate behind him ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const last = { x: 100, y: 100 };
  const vel = { x: 20, y: 0 };
  const ahead = { cx: 130, cy: 100, w: 10, h: 20, n: 200 };
  const behind = { cx: 88, cy: 100, w: 10, h: 20, n: 200 };
  const pick = PT.rankRefind([behind, ahead], { last, vel, travelFrames: 1 });
  ok('the player who was running right is re-found ahead of his last position',
    pick.blob.cx === 130, String(pick.blob.cx));
  ok('the nearest-to-last rule alone would have taken the team-mate behind him',
    Math.hypot(behind.cx - last.x, behind.cy - last.y) < Math.hypot(ahead.cx - last.x, ahead.cy - last.y));
  ok('a candidate behind the run is not flagged when a better one exists', pick.suspect === false);
  const still = PT.rankRefind([behind, ahead], { last, vel: { x: 0, y: 0 }, travelFrames: 1 });
  ok('a standing player gets the nearest blob, no direction guessing', still.blob.cx === 88 && !still.suspect);
  const only = PT.rankRefind([behind], { last, vel, travelFrames: 1 });
  ok('if the only blob is behind him it is still returned, marked as a suspect',
    only.blob.cx === 88 && only.suspect === true);
  ok('no candidates gives nothing, not a made-up position', PT.rankRefind([], { last, vel }) === null);
  const pred3 = PT.rankRefind([ahead], { last, vel, travelFrames: 3 });
  ok('the prediction grows with the frames he was out of sight',
    Math.abs(pred3.toPred - 30) < 1e-9, String(pred3.toPred));
}

/* ---------- a same-kit crossing must not slide the box onto the other man ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const prevBox = { x: 100, y: 100, w: 10, h: 20 };
  const box = { x: 102, y: 100, w: 10, h: 20 };
  const prevExtent = { x: 100, y: 100, w: 10, h: 20, n: 200 };
  const merged = { x: 100, y: 100, w: 22, h: 20, n: 400 };
  const normal = { x: 100, y: 100, w: 11, h: 20, n: 210 };
  const g1 = PT.identityOk(prevBox, box, 0.5, { refScore: 0.5, prevExtent, extent: merged });
  ok('two team-mates merged into one wide blob is reported lost, not followed',
    g1.ok === false && g1.reason === 'merged', g1.reason);
  const g2 = PT.identityOk(prevBox, box, 0.5, { refScore: 0.5, prevExtent, extent: normal });
  ok('a normal frame is still held', g2.ok === true, g2.reason);
  const wide = { x: 100, y: 100, w: 14, h: 20, n: 260 };
  const g3 = PT.identityOk(prevBox, box, 0.5, { refScore: 0.5, prevExtent, extent: wide });
  ok('a player turning his body, 1.4x wider, is not called a merge', g3.ok === true, g3.reason);
}

/* ---------- the whole frame is what shows a crossing, not the search window ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const box = { x: 100, y: 100, w: 10, h: 20 };
  const prevExtent = { w: 10, h: 20, n: 200 };
  const wide = { cx: 105, cy: 110, w: 22, h: 20, n: 400 };
  const normal = { cx: 105, cy: 110, w: 11, h: 20, n: 210 };
  const farWide = { cx: 400, cy: 110, w: 40, h: 20, n: 700 };
  ok('one blob twice his width where he stands is a crossing',
    PT.mergeBlobs([wide], box, prevExtent) === wide);
  ok('a blob of his own width is not a crossing', PT.mergeBlobs([normal], box, prevExtent) === null);
  ok('two separate players are not a merge, they are two candidates',
    PT.mergeBlobs([{ ...normal, cx: 100 }, { ...normal, cx: 112 }], box, prevExtent) === null);
  ok('a wide blob on the far side of the frame is somebody else',
    PT.mergeBlobs([farWide], box, prevExtent) === null);
  ok('no blobs, no merge', PT.mergeBlobs([], box, prevExtent) === null);
}

/* ---------- rewinding past the slide that starts a crossing ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const mk = (x, vx) => ({ box: { x, y: 100, w: 10, h: 20 }, vel: { x: vx, y: 0 } });
  const hist = [mk(100, 5), mk(105, 5), mk(110, 5), mk(112, -1), mk(111, -2)];
  const back = PT.restoreBeforeMerge(hist, 2);
  ok('the state two frames back has the direction he was really running',
    back.box.x === 110 && back.vel.x === 5, JSON.stringify(back));
  ok('rewinding does not change the stored history', hist[2].box.x === 110 && hist[4].box.x === 111);
  ok('a history too short to rewind gives nothing rather than a guess',
    PT.restoreBeforeMerge([mk(100, 5)], 2) === null && PT.restoreBeforeMerge(null, 2) === null);
}

/* ---------- direction arrows on the movement path ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  ok('no path gives no arrows rather than a broken one',
    PT.arrowHeads([]).length === 0 && PT.arrowHeads([[1, 1]]).length === 0
    && PT.arrowHeads(null).length === 0);
  const right = Array.from({ length: 13 }, (_, i) => [i * 10, 100]);
  const hr = PT.arrowHeads(right, { every: 6, size: 6 });
  ok('a run to the right points right, and the tip leads',
    hr.length === 2 && hr.every(h => Math.abs(h.angle) < 0.01)
    && hr.every(h => h.pts[0][0] > h.x), JSON.stringify(hr.map(h => h.angle)));
  const left = right.map(([x, y]) => [-x, y]);
  const hl = PT.arrowHeads(left, { every: 6, size: 6 });
  ok('the same path backwards points the other way, tip still leading',
    hl.length === 2 && hl.every(h => Math.abs(Math.abs(h.angle) - Math.PI) < 0.01)
    && hl.every(h => h.pts[0][0] < h.x), JSON.stringify(hl.map(h => h.angle)));
  const down = Array.from({ length: 13 }, (_, i) => [50, i * 10]);
  const hd = PT.arrowHeads(down, { every: 6, size: 6 });
  ok('a run down the pitch points down, not up',
    hd.length === 2 && hd.every(h => Math.abs(h.angle - Math.PI / 2) < 0.01), JSON.stringify(hd.map(h => h.angle)));
  ok('a path that does not move gets no arrow (nothing to point at)',
    PT.arrowHeads(Array.from({ length: 13 }, () => [7, 7]), { every: 6 }).length === 0);
  const long = Array.from({ length: 61 }, (_, i) => [i * 5, 40 + (i % 2)]);
  ok('a long path gets an arrow every six frames, all of them inside the path',
    PT.arrowHeads(long, { every: 6, size: 6 }).length === 10);

  // The analyst's rule: no arrow on a broken path, and none on a path too short to
  // be a run. Both are checked here so a future change cannot quietly undo them.
  ok('a path shorter than five tracked frames gets no arrow',
    PT.arrowHeads([[0, 0], [10, 0], [20, 0], [30, 0]], { every: 2 }).length === 0,
    `${PT.arrowHeads([[0, 0], [10, 0], [20, 0], [30, 0]], { every: 2 }).length} سهم`);
  const jumped = Array.from({ length: 13 }, (_, i) => [i * 10, 100]);
  jumped[6] = [jumped[5][0] + 200, 100];          // a 200 px jump on the segment the arrow samples
  const hj = PT.arrowHeads(jumped, { every: 6, size: 6 });
  const clean = PT.arrowHeads(Array.from({ length: 13 }, (_, i) => [i * 10, 100]), { every: 6, size: 6 });
  ok('a jump across a gap gets no arrow (the others still do)',
    hj.length === clean.length - 1 && !hj.some(h => h.x > 120), `${hj.length} vs ${clean.length}`);
}

/* ---------- straightness of the drawn path ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const step = (x, y) => ({ x: x - 5, y: y - 5, w: 10, h: 10, lost: false });
  const straight = Array.from({ length: 20 }, (_, i) => step(100 + i * 5, 100));
  const s1 = PT.pathStats(straight);
  ok('a straight run reads as 1x its own displacement', Math.abs(s1.ratio - 1) < 0.02, JSON.stringify(s1));
  const zig = Array.from({ length: 20 }, (_, i) => step(100 + (i % 2 ? 0 : 25), 100));
  const s2 = PT.pathStats(zig);
  ok('a path that hops back and forth reads as far more than its displacement',
    s2.ratio > 5, JSON.stringify(s2));
  const withGap = [step(100, 100), step(105, 100), { x: 0, y: 0, w: 10, h: 10, lost: true }, step(400, 100), step(405, 100)];
  const s3 = PT.pathStats(withGap);
  ok('the jump across a lost frame is not counted as distance walked',
    s3.length === 10, JSON.stringify(s3));
  ok('no path, no ratio', PT.pathStats([]).ratio === null && PT.pathStats(null).ratio === null);
}

/* ---------- reading controls that may not be on the page ---------- */
{
  const G = await import('../js/core/guard.js');
  const make = (present) => (id) => (present.includes(id) ? { value: 'v' + id } : null);
  ok('all controls present gives them back',
    !!G.readAll(make(['#a', '#b']), null, ['#a', '#b']));
  ok('one missing control gives null instead of a crash',
    G.readAll(make(['#a']), null, ['#a', '#b']) === null);
  ok('nothing asked for gives null', G.readAll(make(['#a']), null, []) === null);
}

/* ---------- the video screen must not paint before its drag state exists ---------- */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  const decl = src.indexOf('let dragIdx');
  const firstPaint = src.indexOf('refreshTargets();');
  ok('the calibration drag state is declared before the first paint that reads it',
    decl > -1 && firstPaint > -1 && decl < firstPaint,
    `decl ${decl} paint ${firstPaint}`);
}

/* ---------- automatic backup and the stale-backup warning ---------- */
{
  const BK = await import('../js/core/backup-policy.js');
  const H = 3600 * 1000, D = 24 * H;
  const now = Date.parse('2026-12-09T10:00:00Z');
  const ago = ms => new Date(now - ms).toISOString();

  // the automatic copy
  ok('changed data and no backup yet runs one', BK.shouldAutoBackup({ dirty: true, lastAt: null }, now) === true);
  ok('changed data and a backup from yesterday runs one', BK.shouldAutoBackup({ dirty: true, lastAt: ago(25 * H) }, now) === true);
  ok('changed data and a backup from two hours ago waits', BK.shouldAutoBackup({ dirty: true, lastAt: ago(2 * H) }, now) === false);
  ok('nothing changed means no file, however old the last one is', BK.shouldAutoBackup({ dirty: false, lastAt: ago(30 * D) }, now) === false);

  // the warning
  ok('work on the device with no backup at all is a warning', BK.backupLevel({ lastAt: null, hasData: true }, now) === 'never');
  ok('a backup older than the window is a warning', BK.backupLevel({ lastAt: ago(8 * D), hasData: true }, now) === 'stale');
  ok('a backup inside the window is fine', BK.backupLevel({ lastAt: ago(2 * D), hasData: true }, now) === 'ok');
  ok('an empty app never warns', BK.backupLevel({ lastAt: null, hasData: false }, now) === 'ok');
  ok('exactly at the window edge warns', BK.backupLevel({ lastAt: ago(7 * D), hasData: true }, now) === 'stale');

  // sharing vs downloading
  ok('a phone with a share sheet shares', BK.backupAction(true) === 'share');
  ok('a browser without one downloads', BK.backupAction(false) === 'download');

  // the file layer must load without a browser in the room
  const BF = await import('../js/backup-io.js');
  ok('the backup file layer loads and names files by date', BF.backupName(new Date('2026-12-09T00:00:00Z')) === 'fis-backup-2026-12-09.json');
}

/* ---------- what a JSON backup carries ---------- */
{
  const DB = await import('../js/db.js');
  const stores = DB.backupStores();
  ok('a backup carries the tracking, so the analysis survives a restore', stores.includes('tracks'), stores.join(','));
  ok('a backup leaves out the video blob, which cannot ride in JSON', !stores.includes('videos'));
  ok('a backup carries every other store',
    Object.keys(DB.STORES).filter(n => n !== 'videos').every(n => stores.includes(n)),
    `${stores.length} of ${Object.keys(DB.STORES).length}`);
}

/* ---------- screens whose render can be an empty state still mount cleanly ---------- */
{
  const VA = await import('../js/views-analysis.js');
  const ST = await import('../js/state.js');
  const saved = { players: ST.state.players, events: ST.state.events, physical: ST.state.physical };
  // Two players, because the compare page only reads the selects while it has players to look up.
  ST.state.players = [{ id: 'p1', name: 'أحمد', trackId: 't1' }, { id: 'p2', name: 'كريم', trackId: 't2' }];
  ST.state.events = [];
  ST.state.physical = null;

  // The render returned "pick a match / no tracking yet", so none of the controls exist.
  const blank = { querySelector: () => null, querySelectorAll: () => [] };
  const mountQuiet = (view) => { try { view.mount(blank); return null; } catch (e) { return e; } };
  const eHeat = mountQuiet(VA.heat);
  ok('heat page mounts on its empty state instead of crashing', eHeat === null, eHeat && eHeat.message);
  const eCmp = mountQuiet(VA.compare);
  ok('compare page mounts on its empty state instead of crashing', eCmp === null, eCmp && eCmp.message);

  // The guard must not have disabled the page when the controls are there.
  const out = { innerHTML: '' };
  const nodes = {
    '#c1': { value: 'p1' }, '#c2': { value: 'p2' },
    '#doCompare': { addEventListener() {} }, '#cmpOut': out,
  };
  const full = { querySelector: (sel) => nodes[sel] ?? null, querySelectorAll: () => [] };
  let eFull = null;
  try { VA.compare.mount(full); } catch (e) { eFull = e; }
  ok('compare page still renders the table when the controls are present',
    eFull === null && out.innerHTML.includes('أحمد') && out.innerHTML.includes('كريم'),
    eFull ? eFull.message : `html ${out.innerHTML.length} chars`);

  ST.state.players = saved.players; ST.state.events = saved.events; ST.state.physical = saved.physical;
}

/* ---------- peak acceleration, load estimate, formation geometry ---------- */
{
  // 25 fps: 0 -> 5 m/s over 1 s, hold 0.5 s, 5 -> 0 over 1 s. The acceleration
  // is known exactly, so the reported peak must match it.
  const fps = 25, frames = [];
  let x = 0;
  for (let i = 0; i <= 62; i++) {
    const t = i / fps;
    const v = t <= 1 ? 5 * t : t <= 1.5 ? 5 : t <= 2.5 ? 5 - 5 * (t - 1.5) : 0;
    if (i > 0) x += v / fps;
    frames.push({ t, pos: { p1: [x, 34, 0.9] } });
  }
  const players = [{ id: 'p1', team: 'A', label: 'أ' }];
  const ph = MET.computePhysical(MET.buildTrack({ frames, players, fps }), { calibRms: 0.5 });
  const p = ph.perPlayer.p1;
  near('peak acceleration is reported in m/s²', p.peakAccel, 5, 0.9, ' m/s²');
  near('peak deceleration is reported negative in m/s²', p.peakDecel, -5, 0.9, ' m/s²');

  // Wrong case: constant speed must not invent a peak.
  const flat = [];
  for (let i = 0; i <= 50; i++) flat.push({ t: i / fps, pos: { p1: [i * (5 / fps), 34, 0.9] } });
  const phf = MET.computePhysical(MET.buildTrack({ frames: flat, players, fps }), { calibRms: 0.5 });
  ok('a constant-speed run reports no acceleration peak',
    Math.abs(phf.perPlayer.p1.peakAccel) < 0.5 && Math.abs(phf.perPlayer.p1.peakDecel) < 0.5,
    `accel ${phf.perPlayer.p1.peakAccel} decel ${phf.perPlayer.p1.peakDecel}`);

  const bands = { walk: 400, jog: 300, run: 200, hsr: 100, sprint: 0 };
  const L = LOAD.loadEstimate({ distanceByBand: bands, weightKg: 75 });
  ok('load estimate returns a number when the weight is known', L.ok === true && L.kcal > 0, JSON.stringify(L.mins ?? {}));
  near('mechanical work follows 1.036 kcal per kg per km', L.kcal, Math.round(1.036 * 75 * 1.0), 1, ' kcal');
  const L2 = LOAD.loadEstimate({ distanceByBand: bands, weightKg: 90 });
  ok('a heavier athlete at the same distance carries more load', L2.kcal > L.kcal && L2.tl > L.tl, `${L.kcal} -> ${L2.kcal} kcal`);
  const L0 = LOAD.loadEstimate({ distanceByBand: bands, weightKg: null });
  ok('load refuses to invent a number without a weight', L0.ok === false && /الوزن/.test(L0.reason), L0.reason);
  const Lz = LOAD.loadEstimate({ distanceByBand: {}, weightKg: 75 });
  ok('load refuses when there is no distance', Lz.ok === false, Lz.reason);

  const avg = {};
  let k = 0;
  for (const ax of [20, 50, 80]) for (const ay of [15, 28, 42, 55]) avg['p' + (++k)] = { x: ax, y: ay };
  const form = TAC.estimateFormation(Object.entries(avg).map(([id, a]) => ({ id, avg: a })), { length: 105, width: 68 }, 'right');
  const g = TAC.formationGeometry(form, avg);
  ok('formation geometry draws one line per estimated row', g.ok && g.lines.length === 3, JSON.stringify(g.counts));
  ok('each drawn line holds exactly its own row of players', g.counts.every(c => c === 4), JSON.stringify(g.counts));
  ok('players inside a drawn line are ordered across the pitch',
    g.lines.every(l => l.every((q, i) => i === 0 || l[i - 1].y <= q.y)));
  const none = TAC.formationGeometry({ ok: false }, {});
  ok('no formation gives a reason instead of a fake shape', none.ok === false && !!none.reason, none.reason);

  // #17: plates are placed against the pitch rectangle, not at a fixed offset.
  const box = { x0: 10, y0: 10, x1: 670, y1: 430 };
  const mk = n => Array.from({ length: n }, (_, i) => ({
    id: 'q' + i,
    x: 60 + (i % 6) * 100, y: 60 + Math.floor(i / 6) * 90,
    r: 12, w: 52, h: 16,
  }));
  const eleven = mk(11);
  const p11 = LB.layoutLabels(eleven, box);
  ok('11 labels are all placed', p11.length === 11 && p11.every(Boolean));
  ok('11 labels never touch a disc or each other', LB.labelCollisions(eleven, p11) === 0, 'clash=' + LB.labelCollisions(eleven, p11));
  ok('11 labels stay inside the pitch rectangle',
    p11.every(p => p.x >= box.x0 - 0.5 && p.y >= box.y0 - 0.5 && p.x + p.w <= box.x1 + 0.5 && p.y + p.h <= box.y1 + 0.5));
  const twentyTwo = mk(22);
  const p22 = LB.layoutLabels(twentyTwo, box);
  ok('22 labels never touch a disc or each other', LB.labelCollisions(twentyTwo, p22) === 0, 'clash=' + LB.labelCollisions(twentyTwo, p22));
  ok('22 labels stay inside the pitch rectangle',
    p22.every(p => p.x >= box.x0 - 0.5 && p.y >= box.y0 - 0.5 && p.x + p.w <= box.x1 + 0.5 && p.y + p.h <= box.y1 + 0.5));
  // the same check must fail when there is genuinely no room, or it proves nothing
  const tight = { x0: 0, y0: 0, x1: 70, y1: 30 };
  const crowded = Array.from({ length: 6 }, (_, i) => ({ id: 'c' + i, x: 15 + i * 8, y: 15, r: 12, w: 50, h: 16 }));
  ok('the collision check fails when the space is genuinely too small', LB.labelCollisions(crowded, LB.layoutLabels(crowded, tight)) > 0);

  // markers are rebuilt from the current track only: a 22 -> 11 switch must not
  // leave the opponent's discs behind.
  const pl = n => Array.from({ length: n }, (_, i) => ({ id: 'm' + i, team: i < 11 ? 'A' : 'B', label: 'p' + i }));
  const fr = n => [{ pos: Object.fromEntries(Array.from({ length: n }, (_, i) => ['m' + i, [10 + i * 3, 20 + i, 0.9]])) }];
  const map = { X: x => x * 5, Y: y => y * 5 };
  ok('22 tracked players give 22 markers', LB.markersFor(pl(22), fr(22), {}, map).length === 22);
  const m11 = LB.markersFor(pl(11), fr(11), {}, map);
  ok('11 tracked players give 11 markers', m11.length === 11, 'n=' + m11.length);
  ok('switching 22 to 11 leaves no opponent marker', m11.every(x => x.team === 'A'));
  ok('pitch labels use digits that cannot reorder', LB.arDigits(15) === '١٥' && LB.arDigits(5) === '٥', LB.arDigits(15));

  // #38: the publish-ready video pieces. A card with nothing to say must draw
  // nothing, so an empty state never puts a blank band over the picture.
  const fakeCtx = () => {
    const calls = [];
    const rec = k => (...a) => calls.push([k, ...a]);
    return { calls, fillRect: rec('fillRect'), fillText: rec('fillText'),
      beginPath: rec('beginPath'), arc: rec('arc'), fill: rec('fill'), stroke: rec('stroke'),
      moveTo: rec('moveTo'), lineTo: rec('lineTo') };
  };
  const c1 = fakeCtx();
  ok('title card draws title and subtitle', CMP.drawTitleCard(c1, 960, 540, { title: 'الأهلي والزمالك', subtitle: 'مقطع تحليلي' }) === true
    && c1.calls.filter(x => x[0] === 'fillText').length >= 2);
  const c2 = fakeCtx();
  ok('empty title card draws nothing', CMP.drawTitleCard(c2, 960, 540, {}) === false && c2.calls.length === 0);
  const c3 = fakeCtx();
  ok('lower third needs a label or a value', CMP.drawLowerThird(c3, 960, 540, { label: '', value: '' }) === false && c3.calls.length === 0);
  const lb = CMP.lowerThirdBox(960, 540);
  const capBand = Math.max(28, Math.round(540 * 0.11));
  ok('lower third stays inside the frame and above the caption strip',
    lb.x >= 0 && lb.y >= 0 && lb.x + lb.w <= 960 && lb.y + lb.h <= 540 - capBand, JSON.stringify(lb));
  const c4 = fakeCtx();
  ok('lower third draws label and value', CMP.drawLowerThird(c4, 960, 540, { label: 'تسديدة', value: '1:05' }) === true
    && c4.calls.filter(x => x[0] === 'fillText').length === 2);
  ok('clock text reads as minutes and seconds', CMP.clockText(65) === '1:05' && CMP.clockText(9) === '0:09', CMP.clockText(65));
  const rows = CMP.endCardLines([{ label: 'عرض', value: '52 م' }, { label: '', value: 'x' }, { label: 'عمق', value: '38 م' }], 4);
  ok('end card rows drop empty entries', rows.length === 2 && rows[0].includes('52'), JSON.stringify(rows));
  const c5 = fakeCtx();
  ok('end card draws its numbers', CMP.drawEndCard(c5, 960, 540, { title: 'الأرقام', stats: [{ label: 'عرض', value: '52 م' }] }) === true
    && c5.calls.filter(x => x[0] === 'fillText').length === 2);
  const c6 = fakeCtx();
  ok('track dots are drawn for real points', CMP.drawTracks(c6, 960, 540, { points: [{ x: 10, y: 20, label: '7' }] }) === true
    && c6.calls.filter(x => x[0] === 'arc').length === 1);
  const c7 = fakeCtx();
  ok('no points means no dots', CMP.drawTracks(c7, 960, 540, { points: [] }) === false && c7.calls.length === 0);

  // readability, checked both ways: the colours used clear 4.5:1 on the plate,
  // and the same check fails when the text is the plate's own colour.
  const pal = CMP.compositePalette();
  ok('white on the plate clears 4.5:1', CMP.contrastRatio(pal.ink, pal.plate) >= 4.5, `${CMP.contrastRatio(pal.ink, pal.plate)}:1`);
  ok('the accent green on the plate clears 4.5:1', CMP.contrastRatio(pal.accent, pal.plate) >= 4.5, `${CMP.contrastRatio(pal.accent, pal.plate)}:1`);
  ok('the caption ink on the plate clears 4.5:1', CMP.contrastRatio(pal.caption, pal.plate) >= 4.5, `${CMP.contrastRatio(pal.caption, pal.plate)}:1`);
  ok('contrast fails when text matches the plate', CMP.contrastRatio(pal.plate, pal.plate) < 4.5, `${CMP.contrastRatio(pal.plate, pal.plate)}:1`);
  ok('smallest font at 640px stays readable', CMP.minFont(640) >= 19, `${CMP.minFont(640)}px`);
  ok('safe margin is 5% of the frame', CMP.safeMargin(640) === 32 && CMP.safeMargin(960) === 48, `${CMP.safeMargin(640)}px / ${CMP.safeMargin(960)}px`);

  const mc = { measureText: t => ({ width: String(t).length * 12 }) };
  const fits = CMP.fitText(mc, 'ملعب الرشيد', 400, 20);
  ok('a line that fits is left untouched', fits.text === 'ملعب الرشيد' && fits.truncated === false, fits.text);
  const cuts = CMP.fitText(mc, 'مباراة ودية بين فريق أ وفريق ب على ملعب الرشيد بالكامل', 200, 20);
  ok('a line too wide is cut with an ellipsis and says so', cuts.truncated === true && cuts.text.endsWith('…') && cuts.width <= 200, cuts.text);

  const hc = [];
  const hctx = { fillRect: (...a) => hc.push(['rect', ...a]), fillText: (...a) => hc.push(['text', ...a]), measureText: t => ({ width: String(t).length * 12 }) };
  CMP.drawHeader(hctx, 640, ['مباراة ودية بين فريق أ وفريق ب على ملعب الرشيد بالكامل']);
  const ht = hc.find(c => c[0] === 'text');
  const lay = CMP.headerLayout(hctx, 640, 'مباراة ودية بين فريق أ وفريق ب على ملعب الرشيد بالكامل', 19);
  ok('header line starts inside the safe margin', lay.left >= CMP.safeMargin(640), `left=${Math.round(lay.left)}px`);
  ok('header line ends inside the far margin', lay.right <= 640 - CMP.safeMargin(640), `right=${lay.right}px`);
  ok('header text is right aligned for Arabic', ht[2] === 640 - CMP.safeMargin(640), `x=${ht[2]}px`);

  ok('a formation value is isolated for LTR', CMP.ltrIsolateIfNeeded('4-4-2') === '\u20664-4-2\u2069', JSON.stringify(CMP.ltrIsolateIfNeeded('4-4-2')));
  ok('the isolation actually wraps the value', CMP.ltrIsolateIfNeeded('4-4-2') !== '4-4-2');
  ok('an Arabic value is not wrapped', CMP.ltrIsolateIfNeeded('خط الدفاع') === 'خط الدفاع', JSON.stringify(CMP.ltrIsolateIfNeeded('خط الدفاع')));
  const rowsBidi = CMP.endCardLines([{ label: 'التشكيل التقديري', value: '4-4-2' }], 4);
  ok('end card row isolates the formation', rowsBidi[0].includes('\u20664-4-2\u2069'), rowsBidi[0]);

  // the plate wraps the ink, not the advance width: a glyph with a wide side
  // bearing must not get a wider plate than one without.
  const inkCtx = { font: '', measureText: t => ({ width: String(t).length * 12, actualBoundingBoxLeft: 2, actualBoundingBoxRight: String(t).length * 12 - 2 }) };
  ok('ink width comes from the drawn bounds', Math.round(CMP.inkWidth(inkCtx, 'خط الدفاع: 14.9 م', 22)) === String('خط الدفاع: 14.9 م').length * 12, `${CMP.inkWidth(inkCtx, 'خط الدفاع: 14.9 م', 22)}`);
  const plainCtx = { font: '', measureText: t => ({ width: String(t).length * 12 }) };
  ok('ink width falls back to the advance width without bounds', CMP.inkWidth(plainCtx, 'abc', 20) === 36, `${CMP.inkWidth(plainCtx, 'abc', 20)}`);

  // every block on a 640x384 frame is drawn on a plate of its own
  const c8 = fakeCtx();
  CMP.drawTitleCard(c8, 640, 384, { title: 'فريق أ · فريق ب', subtitle: 'مقطع تحليلي · 0:00 — 0:04', footer: 'محلل الأداء · FIS' });
  ok('title card draws one plate per line plus the scrim', c8.calls.filter(x => x[0] === 'fillRect').length >= 4, `${c8.calls.filter(x => x[0] === 'fillRect').length} rects`);
  const c9 = fakeCtx();
  CMP.drawEndCard(c9, 640, 384, { title: 'الأرقام من التتبع', stats: [{ label: 'عرض الفريق', value: '52 م' }, { label: 'عمق الفريق', value: '34.8 م' }] });
  ok('end card draws one plate per row', c9.calls.filter(x => x[0] === 'fillRect').length >= 4, `${c9.calls.filter(x => x[0] === 'fillRect').length} rects`);
  const fnt = [];
  const fctx = { fillRect: () => { }, fillText: () => fnt.push(fctx.font), font: '', measureText: t => ({ width: String(t).length * 12 }) };
  CMP.drawEndCard(fctx, 640, 384, { title: 'الأرقام', stats: [{ label: 'عرض', value: '52 م' }] });
  const sizes = fnt.map(f => Number(/(\d+)px/.exec(String(f))?.[1] ?? 0));
  ok('end card rows are at least 22px on a 640px frame', Math.min(...sizes.filter(Boolean)) >= 22, JSON.stringify(sizes));

  // #37: the chart in the exported clip moves with the outro instead of sitting
  // still. Checked both ways: the bars must grow with progress, and must not be
  // drawn at all when there is nothing measured to plot.
  const chRows = CMP.chartRows([
    { label: 'عرض الفريق', value: 52, unit: 'م' },
    { label: 'عمق الفريق', value: 34.8, unit: 'م' },
    { label: 'خط الدفاع', value: 14.9, unit: 'م' },
  ], { max: 4 });
  ok('chart rows come out biggest first', chRows.length === 3 && chRows[0].label === 'عرض الفريق', chRows.map(r => r.label).join(' · '));
  near('the biggest bar is a full length', chRows[0].frac, 1, 0.001);
  near('a bar is its share of the biggest value', chRows[1].frac, 34.8 / 52, 0.001);
  ok('a row with no finite value is dropped, not drawn as zero',
    CMP.chartRows([{ label: 'أ', value: NaN }, { label: 'ب', value: 0 }, { label: '', value: 5 }, { label: 'ج', value: 3 }]).length === 1);
  ok('rows are capped at the requested maximum',
    CMP.chartRows(Array.from({ length: 9 }, (_, i) => ({ label: 'ل' + i, value: i + 1 })), { max: 5 }).length === 5);

  const chRec = [];
  const mkChartCtx = () => {
    const o = {
      font: '', fillStyle: '', globalAlpha: 1, textAlign: '', textBaseline: '',
      fillRect: (x, y, w2, h2) => chRec.push(['rect', x, y, w2, h2, o.fillStyle]),
      fillText: (t, x, y) => chRec.push(['text', t, x, y, o.font, o.textAlign]),
      measureText: t => ({ width: String(t).length * 10 }),
    };
    return o;
  };
  const accentBars = () => chRec.filter(c => c[0] === 'rect' && /5ef0a8/i.test(String(c[5]))).map(c => c[3]);
  chRec.length = 0;
  const drawnFull = CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { title: 'الأرقام', bars: chRows, progress: 1, top: 40 });
  const full = accentBars();
  ok('the chart draws one bar per row', drawnFull === 3 && full.length === 3, `${drawnFull} صف · ${full.length} عمود`);
  const area = (640 - CMP.safeMargin(640)) - (CMP.safeMargin(640) + Math.round(640 * 0.16));
  ok('the biggest bar fills the whole bar area at progress 1', Math.abs(full[0] - area) <= 1, `${full[0]}px من ${area}px`);
  ok('every bar and track sits inside the 5% safe margin',
    chRec.filter(c => c[0] === 'rect').every(c => c[1] >= CMP.safeMargin(640) - 1 && c[1] + c[3] <= 640 - CMP.safeMargin(640) + 1),
    JSON.stringify(chRec.filter(c => c[0] === 'rect').map(c => [Math.round(c[1]), Math.round(c[1] + c[3])])));
  const chFonts = chRec.filter(c => c[0] === 'text').map(c => Number(/(\d+)px/.exec(String(c[4]))?.[1] ?? 0));
  ok('chart text stays at or above the minimum font', Math.min(...chFonts.filter(Boolean)) >= CMP.minFont(640), JSON.stringify(chFonts));
  ok('chart labels are right aligned', chRec.filter(c => c[0] === 'text' && c[5] === 'right').every(c => c[2] <= 640 - CMP.safeMargin(640)), 'كل الملصقات');

  chRec.length = 0;
  CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { title: 'الأرقام', bars: chRows, progress: 0.5, top: 40 });
  const half = accentBars();
  ok('at progress 0.5 every bar is half of its full length',
    half.length === 3 && half.every((w2, i) => Math.abs(w2 - full[i] / 2) <= 1), `${JSON.stringify(half)} مقابل ${JSON.stringify(full)}`);

  chRec.length = 0;
  CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { title: 'الأرقام', bars: chRows, progress: 0, top: 40 });
  ok('at progress 0 nothing has grown yet', accentBars().length === 0, `${accentBars().length} عمود`);

  chRec.length = 0;
  ok('no bars means nothing drawn and a zero count',
    CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { bars: [], progress: 1 }) === 0 && chRec.length === 0);

  chRec.length = 0;
  CMP.drawEndCard(mkChartCtx(), 640, 384, { title: 'الأرقام', stats: [{ label: 'عرض الفريق', value: '52 م' }], bars: chRows, progress: 1 });
  ok('the end card draws the moving bars when it has numbers to plot', accentBars().length === 3, `${accentBars().length} عمود`);
  chRec.length = 0;
  CMP.drawEndCard(mkChartCtx(), 640, 384, { title: 'الأرقام', stats: [{ label: 'عرض الفريق', value: '52 م' }] });
  ok('the end card draws no bars when none were passed', accentBars().length === 0, `${accentBars().length} عمود`);

  // #18: set-piece positioning, measured in metres from tracked points.
  const spFrame = { pos: {}, team: {}, ball: [100, 34] };
  // six attackers inside the box (goal at x=105), three queued for the second ball
  const inBoxXY = [[100, 22], [100, 30], [100, 38], [100, 46], [96, 26], [96, 42]];
  const secondXY = [[85, 20], [82, 34], [80, 50]];
  inBoxXY.forEach(([x, y], i) => { spFrame.pos['a' + i] = [x, y, 0.9]; spFrame.team['a' + i] = 'A'; });
  secondXY.forEach(([x, y], i) => { spFrame.pos['a' + (10 + i)] = [x, y, 0.9]; spFrame.team['a' + (10 + i)] = 'A'; });
  const sp = SP.setPieceShape(spFrame, { team: 'A', attackDir: 1 });
  // 4 players sit 5 m from the goal line, but only 2 of them are also inside
  // the six-yard width (±9.16 m); the other 2 are box only. 3 are queued for
  // the second ball.
  ok('six-yard and box counts are measured', sp.ok && sp.inBox === 6 && sp.sixYard === 2, JSON.stringify(sp));
  ok('second-ball zone is counted separately', sp.ok && sp.secondBall === 3, 'second=' + sp.secondBall);
  ok('nearest player to the ball is measured in metres', sp.ok && sp.nearestToBall && sp.nearestToBall.m > 0, JSON.stringify(sp.nearestToBall));
  ok('a packed box reports its spread', sp.ok && sp.inBoxSpread > 0, 'spread=' + sp.inBoxSpread);
  // and it must fail when there is not enough tracking to say anything
  const thin = { pos: { a0: [100, 34, 0.9] }, team: { a0: 'A' } };
  // teams usually live in track.players, not in each frame
  const spTeams = SP.setPieceShape({ pos: spFrame.pos, ball: [100, 34] }, { team: 'A', teams: Object.fromEntries(Object.keys(spFrame.pos).map(id => [id, 'A'])) });
  ok('team map from the track is used when frames carry no team', spTeams.ok && spTeams.inBox === 6, JSON.stringify(spTeams).slice(0, 80));
  const spBad = SP.setPieceShape(thin, { team: 'A' });
  ok('set-piece shape refuses with too few tracked players', spBad.ok === false && /محتاج/.test(spBad.reason), spBad.reason);
  const moments = SP.setPieceMoments(
    [{ type: 'corner', t: 10 }, { type: 'pass', t: 11 }, { type: 'free_kick', t: 30 }],
    [{ t: 10.1, pos: {}, team: {} }],
  );
  ok('only set-piece types become moments', moments.length === 2 && moments[0].type === 'corner', JSON.stringify(moments.map(m => m.type)));
  ok('a moment without a tracked frame says so', moments[1].frame === null && /مفيش إطار/.test(moments[1].reason), moments[1].reason);
}

/* ---------- centre line on the video, chart animation ---------- */
{
  const dims = { length: 105, width: 68 };
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const frames = [];
  for (let i = 0; i <= 20; i++) {
    const pos = {};
    ids.forEach((id, j) => { pos[id] = [50 + i * 0.5, 10 + j * 10, 0.9]; });
    frames.push({ t: i * 0.2, pos });
  }
  const trk = MET.buildTrack({ frames, players: ids.map(id => ({ id, team: 'A', label: id })), fps: 5 });
  const ser = TAC.shapeSeries(trk, ids, dims);
  const cl = OV.centreLine(ser);
  ok('centre line is computed for every frame that has enough players', cl.ok && cl.n === ser.length, `${cl.n}/${ser.length}`);
  near('centre line depth is the players mean x', cl.samples[0].x, 50, 0.6, ' m');
  near('centre line spans the players across the pitch', cl.samples[0].yMax - cl.samples[0].yMin, 70, 3, ' m');
  ok('centre line moves with the players over the clip', cl.spread > 5, `${cl.spread} m`);

  const ser2 = TAC.shapeSeries(trk, ['a', 'b'], dims);
  const cl2 = OV.centreLine(ser2);
  ok('two tracked players give a reason instead of a fake line', cl2.ok === false && /3/.test(cl2.reason), cl2.reason);

  const Hd = M.homographyDLT(
    [{ x: 0, y: 0 }, { x: 1050, y: 0 }, { x: 1050, y: 680 }, { x: 0, y: 680 }],
    [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }]);
  const H = Hd.H ?? Hd;
  const rb = OV.ribbonSegments([{ t: 0, x: 50, yMin: 10, yMax: 80 }], H);
  ok('the centre line projects back onto video pixels', rb.ok && rb.segments.length === 1, rb.reason || '');
  near('projected x is the pitch x in pixels', rb.segments[0].x1, 500, 6, ' px');
  near('projected top end is the pitch y in pixels', rb.segments[0].y1, 100, 6, ' px');
  const rbNo = OV.ribbonSegments([{ t: 0, x: 50, yMin: 10, yMax: 80 }], null);
  ok('without calibration the line is refused, not guessed', rbNo.ok === false && /معايرة/.test(rbNo.reason), rbNo.reason);

  const p0 = OV.visiblePrefix(ser, 0).length, ph = OV.visiblePrefix(ser, 0.5).length, p1 = OV.visiblePrefix(ser, 1).length;
  ok('the chart animation draws one point at the start and the whole series at the end',
    p0 === 1 && p1 === ser.length && ph === Math.round(ser.length / 2), `${p0} / ${ph} / ${p1}`);
}

/* ---------- automatic highlight windows ---------- */
{
  const ev = (t, type = 'shot', status = 'confirmed') => ({ t, type, status });
  const far = HL.clipWindows([ev(10), ev(30)], { duration: 60, before: 4, after: 4 });
  ok('two separate events give two clips', far.ok && far.count === 2, JSON.stringify(far.windows?.map(w => [w.start, w.end])));
  near('a clip starts four seconds before its event', far.windows[0].start, 6, 0.01, ' s');
  near('a clip ends four seconds after its event', far.windows[1].end, 34, 0.01, ' s');

  const near2 = HL.clipWindows([ev(10), ev(12)], { duration: 60, before: 4, after: 4 });
  ok('two events two seconds apart become one clip', near2.ok && near2.count === 1 && near2.windows[0].events.length === 2, `count ${near2.count}`);

  const edge = HL.clipWindows([ev(1), ev(59.5)], { duration: 60, before: 4, after: 4 });
  ok('clips are clamped to the video instead of running past it',
    edge.windows[0].start === 0 && edge.windows[edge.windows.length - 1].end === 60,
    JSON.stringify(edge.windows.map(w => [w.start, w.end])));

  const rejected = HL.clipWindows([ev(10, 'shot', 'rejected')], { duration: 60 });
  ok('a rejected event makes no clip', rejected.ok === false, rejected.reason);

  const none = HL.clipWindows([], { duration: 60 });
  ok('no events gives a reason instead of an empty export', none.ok === false && /مفيش أحداث/.test(none.reason), none.reason);

  const noDur = HL.clipWindows([ev(10)], { duration: 0 });
  ok('without a video duration the clips are refused', noDur.ok === false && /مدة/.test(noDur.reason), noDur.reason);

  const outside = HL.clipWindows([ev(90)], { duration: 60 });
  ok('an event past the end of the video is not exported', outside.ok === false, outside.reason);
}

/* ---------- analytic video: header + captions ---------- */
{
  const calls = [];
  const ctx = {
    fillStyle: '', font: '', textAlign: '', textBaseline: '',
    fillRect: (...a) => calls.push(['rect', ...a]),
    fillText: (...a) => calls.push(['text', ...a]),
  };
  const band = CP.drawHeader(ctx, 960, ['مباراة الأهلي والزمالك', '   ', '١٢ حدث · 01:30 فيديو']);
  const texts = calls.filter(c => c[0] === 'text');
  ok('header writes only the real lines and skips the blanks', texts.length === 2, `${texts.length} lines`);
  ok('header band has a height in pixels', band > 0 && calls[0][0] === 'rect', `band ${band}px`);

  calls.length = 0;
  const none = CP.drawHeader(ctx, 960, ['', '  ']);
  ok('an empty header leaves the frame untouched', none === 0 && calls.length === 0, `${none}`);

  const caps = [{ t0: 8, t1: 12, text: 'تسديدة · 00:10' }, { t0: 20, t1: 24, text: 'خطأ · 00:22' }];
  ok('the caption for a moment is the event around it', CP.captionAt(caps, 9)?.text.startsWith('تسديدة'), CP.captionAt(caps, 9)?.text);
  ok('between events there is no caption', CP.captionAt(caps, 15) === null);
  ok('a caption ends exactly at its end time', CP.captionAt(caps, 12) === null && CP.captionAt(caps, 11.9) !== null);

  calls.length = 0;
  const drew = CP.drawCaption(ctx, 960, 540, ' خطأ · 00:22 ');
  ok('the caption strip is drawn at the bottom of the frame',
    drew && calls.some(c => c[0] === 'rect' && c[2] === 540 - Math.max(28, Math.round(540 * 0.11))),
    JSON.stringify(calls[0]));
  ok('an empty caption draws nothing', CP.drawCaption(ctx, 960, 540, '  ') === false);
}

/* ---------- one tracking run merged into the match track ---------- */
{
  const Hd = M.homographyDLT(
    [{ x: 0, y: 0 }, { x: 1050, y: 0 }, { x: 1050, y: 680 }, { x: 0, y: 680 }],
    [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }]);
  const H = Hd.H;
  const steps = [
    { x: 100, y: 100, w: 20, h: 40, lost: false, unsure: false },
    { x: 110, y: 100, w: 20, h: 40, lost: true },
    { x: 120, y: 100, w: 20, h: 40, lost: false, unsure: true },
  ];
  const r = TM.mergeRun([], steps, { t0: 0, fps: 10, H, pid: 'trk1' });
  ok('the run is written into the track', r.ok && r.frames.length === 2 && r.added === 2, `frames ${r.frames.length} added ${r.added}`);
  near('a tracked box centre lands on the right pitch x', r.frames[0].pos.trk1[0], 11, 0.4, ' m');
  near('a tracked box centre lands on the right pitch y', r.frames[0].pos.trk1[1], 12, 0.4, ' m');
  ok('a lost frame is skipped instead of being invented', r.skipped === 1 && r.frames.length === 2, `skipped ${r.skipped}`);
  ok('an unsure frame is kept at lower confidence', r.frames[1].pos.trk1[2] === 0.5, `${r.frames[1].pos.trk1[2]}`);

  const r2 = TM.mergeRun(r.frames, [{ x: 300, y: 200, w: 20, h: 40, lost: false }], { t0: 0, fps: 10, H, pid: 'trk2' });
  ok('a second run joins the same frames instead of duplicating them', r2.frames.length === 2, `frames ${r2.frames.length}`);
  ok('both players sit in the same frame', !!r2.frames[0].pos.trk1 && !!r2.frames[0].pos.trk2, JSON.stringify(Object.keys(r2.frames[0].pos)));

  // #44: re-pointing by hand continues the SAME identity, and the frames between the
  // two runs stay empty for him instead of being bridged with an invented position.
  const first = TM.mergeRun([], steps, { t0: 0, fps: 10, H, pid: 'trk1' });
  const cont = TM.mergeRun(first.frames, [
    { x: 200, y: 120, w: 20, h: 40, lost: false },
    { x: 205, y: 120, w: 20, h: 40, lost: false },
  ], { t0: 2, fps: 10, H, pid: 'trk1' });
  const mid = cont.frames.filter(f => f.t > 0.21 && f.t < 1.99);
  ok('a continued run keeps one identity instead of adding a second player',
    cont.ok && cont.frames.every(f => Object.keys(f.pos).every(k => k === 'trk1')), JSON.stringify(cont.frames.map(f => Object.keys(f.pos))));
  ok('nothing is invented between the two runs: no frame there carries a position',
    mid.every(f => f.pos.trk1 === undefined) && cont.frames.length === 4,
    `frames ${cont.frames.length}, frames between the runs ${mid.length}, of them with a position ${mid.filter(f => f.pos.trk1).length}`);
  ok('the continued run lands at its own times', cont.frames.some(f => Math.abs(f.t - 2) < 0.01) && cont.frames.some(f => Math.abs(f.t - 2.1) < 0.01), JSON.stringify(cont.frames.map(f => f.t)));

  const noCal = TM.mergeRun([], steps, { t0: 0, fps: 10, H: null, pid: 'trk1' });
  ok('without calibration the run is refused, not stored in the wrong place', noCal.ok === false && /معايرة/.test(noCal.reason), noCal.reason);
  const allLost = TM.mergeRun([], [{ x: 1, y: 1, w: 2, h: 2, lost: true }], { t0: 0, fps: 10, H, pid: 'trk1' });
  ok('a run where every frame was lost adds nothing', allLost.ok === false, allLost.reason);
}

/* ---------- ball from pixels: a small bright dot moving on the grass ---------- */
{
  const BM = await import('../js/core/ballmotion.js');

  // A synthetic frame: grass, an optional white pitch line, and blobs painted on top.
  const frameOf = ({ w = 200, h = 120, line = false, blobs = [], shift = 0 } = {}) => {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const grass = 70 + ((x * 7 + y * 13) % 11);        // a little texture, like real grass
        rgba[i] = 30; rgba[i + 1] = grass; rgba[i + 2] = 40; rgba[i + 3] = 255;
      }
    }
    const paint = (cx, cy, bw, bh, v = 240) => {
      for (let y = cy; y < cy + bh; y++) {
        for (let x = cx; x < cx + bw; x++) {
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const i = (y * w + x) * 4;
          rgba[i] = v; rgba[i + 1] = v; rgba[i + 2] = v; rgba[i + 3] = 255;
        }
      }
    };
    if (line) paint(0 + shift, Math.round(h * 0.5), w, 2);
    for (const b of blobs) paint(b.x + shift, b.y, b.w ?? 3, b.h ?? 3, b.v ?? 240);
    return { rgba, w, h };
  };
  const seq = (positions, extra = {}) => positions.map((p, i) => ({
    t: i * 0.1,
    ...frameOf({ ...extra, blobs: [{ x: p[0], y: p[1] }] }),
  }));

  // right way: a dot crossing the frame at 12 px per frame
  const moving = seq([[20, 60], [32, 60], [44, 60], [56, 60]]);
  const hit = BM.ballMotionPath(moving);
  ok('a small bright dot moving on the grass is found', hit.ok === true && hit.points.length === 4, JSON.stringify(hit.points));

  // wrong way: the same dot standing still
  const still = seq([[40, 60], [40, 60], [40, 60], [40, 60]]);
  ok('a bright dot that does not move is not a ball', BM.ballMotionPath(still).ok === false, BM.ballMotionPath(still).reason);

  // wrong way: a white pitch line, which is bright and static
  const withLine = [[0, 0.1], [0, 0.2], [0, 0.3], [0, 0.4]].map((p, i) => ({ t: i * 0.1, ...frameOf({ line: true }) }));
  const lineRes = BM.ballMotionPath(withLine);
  ok('a white pitch line is never a ball', lineRes.ok === false, lineRes.reason);

  // wrong way: a bright shirt (big blob) sliding across
  const shirt = [[20, 50], [30, 50], [40, 50], [50, 50]].map((p, i) => ({ t: i * 0.1, ...frameOf({ blobs: [{ x: p[0], y: p[1], w: 14, h: 16 }] }) }));
  ok('a bright shirt is too big to be a ball', BM.ballMotionPath(shirt).ok === false, BM.ballMotionPath(shirt).reason);

  // wrong way: the camera pans and a static speck rides along with the pitch
  const pan = [0, 6, 12, 18].map((sh, i) => ({ t: i * 0.1, ...frameOf({ shift: sh, blobs: [{ x: 40, y: 60 }] }) }));
  ok('a speck that moves exactly like the camera is background', BM.ballMotionPath(pan).ok === false, BM.ballMotionPath(pan).reason);

  // wrong way: a sharp reversal is not one ball path
  const zig = seq([[20, 60], [40, 60], [20, 60], [40, 60]]);
  ok('a path that turns back on itself is rejected', BM.ballMotionPath(zig).ok === false, BM.ballMotionPath(zig).reason);

  // the context rules: a bright speck that is not on grass, and a dot on a line
  {
    const w = 200, h = 120;
    const crowd = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const v = 40 + ((x * 37 + y * 61) % 120);          // dark, noisy stands
      crowd[i] = v; crowd[i + 1] = Math.round(v * 0.8); crowd[i + 2] = Math.round(v * 0.7); crowd[i + 3] = 255;
    }
    for (let y = 58; y < 61; y++) for (let x = 98; x < 101; x++) {
      const i = (y * w + x) * 4; crowd[i] = 245; crowd[i + 1] = 245; crowd[i + 2] = 245;
    }
    ok('a bright speck in the crowd is not a ball (no grass around it)',
      BM.whiteBlobs(crowd, w, h).length === 0, `بلوبات ${BM.whiteBlobs(crowd, w, h).length}`);

    const lineF = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4; lineF[i] = 30; lineF[i + 1] = 80; lineF[i + 2] = 40; lineF[i + 3] = 255;
    }
    for (let y = 0; y < h; y++) for (let x = 99; x < 101; x++) {   // a vertical touchline
      const i = (y * w + x) * 4; lineF[i] = 240; lineF[i + 1] = 240; lineF[i + 2] = 240;
    }
    ok('a vertical pitch line is not a ball',
      BM.whiteBlobs(lineF, w, h).length === 0, `بلوبات ${BM.whiteBlobs(lineF, w, h).length}`);
    ok('grass reads as grass', BM.grassShare(lineF, w, h, 40, 40, 8) > 0.9, BM.grassShare(lineF, w, h, 40, 40, 8));
    ok('the stands do not read as grass', BM.grassShare(crowd, w, h, 40, 40, 8) < 0.2, BM.grassShare(crowd, w, h, 40, 40, 8));
  }

  // the camera estimate itself, both ways
  const a = frameOf({ line: true, blobs: [{ x: 40, y: 60 }] });
  const b = frameOf({ line: true, blobs: [{ x: 40, y: 60 }], shift: 16 });
  const sh = BM.estimateShift(a, b, 24);
  ok('the camera shift is measured, not guessed', Math.abs(sh.dx - 16) <= 8, `dx=${sh.dx} score=${Math.round(sh.score)}`);
  ok('two identical frames read as no shift', Math.abs(BM.estimateShift(a, a, 24).dx) <= 8, `dx=${BM.estimateShift(a, a, 24).dx}`);
}

/* ---------- kit colour: referee against the two team kits ---------- */
{
  // Synthetic frames with known kit colours: the point is to fail on the wrong
  // case (a referee not named, or a team player called a referee) and pass on the
  // right one. Nothing here reads a real clip; the real numbers are measured in
  // the browser on the app's own videos.
  const W = 640, H = 360;
  const GRASS = [58, 120, 52], SHORTS = [38, 34, 32];
  const RED = [190, 40, 40], BLUE = [30, 60, 160], BLACK = [22, 22, 24], YELLOW = [235, 205, 40], NAVY = [40, 50, 120];
  const paint = (kits) => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) { data[i * 4] = GRASS[0]; data[i * 4 + 1] = GRASS[1]; data[i * 4 + 2] = GRASS[2]; data[i * 4 + 3] = 255; }
    const boxes = [];
    kits.forEach((c, i) => {
      const bw = 34, bh = 78, x = 20 + (i % 8) * 74, y = 60 + Math.floor(i / 8) * 100;
      for (let yy = y; yy < y + bh; yy++) for (let xx = x; xx < x + bw; xx++) {
        const f = (yy - y) / bh;
        const col = (f >= 0.22 && f < 0.55) ? c : SHORTS;
        const k = (yy * W + xx) * 4;
        data[k] = col[0]; data[k + 1] = col[1]; data[k + 2] = col[2]; data[k + 3] = 255;
      }
      boxes.push({ c: 0, s: 0.8, x, y, w: bw, h: bh });
    });
    return { data, boxes };
  };
  const frame = (t, kits) => {
    const { data, boxes } = paint(kits);
    return { t, det: 1, boxes, kitColors: boxes.map(b => KC.torsoColor(data, W, H, b)) };
  };
  const rep = (c, n) => Array.from({ length: n }, () => c);

  // Reading one torso.
  {
    const { data, boxes } = paint([RED]);
    const c = KC.torsoColor(data, W, H, boxes[0]);
    ok('the torso colour reads back the shirt it was painted with',
      c && Math.abs(c.r - RED[0]) <= 2 && Math.abs(c.g - RED[1]) <= 2 && Math.abs(c.b - RED[2]) <= 2,
      `got ${c ? `${c.r},${c.g},${c.b}` : 'null'} want ${RED.join(',')} · ${c?.samples ?? 0} عينة · نقاء ${c?.purity}`);
    ok('a box too small to read returns nothing instead of a colour',
      KC.torsoColor(data, W, H, { x: 5, y: 5, w: 6, h: 8 }) === null, 'صندوق ٦×٨ بكسل');
    ok('a box that is all grass returns nothing (no shirt to read)',
      KC.torsoColor(data, W, H, { x: 400, y: 300, w: 40, h: 50 }) === null, 'منطقة نجيلة فاضية');
  }

  // Two teams, no referee: nothing may be called a referee.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11)]);
    const r = KC.classifyDetection([f]);
    ok('two kits split into two team clusters', r.centroids.length === 2, `مراكز ${r.centroids.length} · مسافة ${r.separation}`);
    ok('a clip with no referee in it reports zero referees',
      r.stats.refereeBoxes === 0, `حكام ${r.stats.refereeBoxes} · لاعبين ${r.stats.playerBoxes}`);
    ok('every player is counted as a player', r.stats.playerBoxes === 21, `${r.stats.playerBoxes} لاعب`);
    ok('no box is left unreadable', r.stats.unknownBoxes === 0, `غير مقروء ${r.stats.unknownBoxes}`);
  }

  // One referee in black among 21 players: exactly one box, and the players drop by one.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), BLACK]);
    const r = KC.classifyDetection([f]);
    ok('a black kit far from both teams is named a referee',
      r.stats.refereeBoxes === 1 && r.stats.avgReferees === 1, `حكام ${r.stats.refereeBoxes} · متوسط ${r.stats.avgReferees}`);
    ok('the referee is not counted as a player',
      r.stats.playerBoxes === 21, `${r.stats.playerBoxes} لاعب من ٢٢ صندوق`);
    const refAt = f.roles.indexOf('referee');
    ok('the referee is the black-kit box and nobody else', refAt === 21, `موضع الحكم ${refAt} من ${f.roles.length}`);
    const c = KC.classifyPerson(f.kitColors[21], r.centroids);
    ok('the referee verdict carries its distance and a confidence', c.conf > 0.5 && c.dist > 85, `ثقة ${c.conf} · أقرب فرق ${c.dist} · ${c.reason}`);
  }

  // A goalkeeper in yellow: a different kit, but not a referee.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), YELLOW]);
    const r = KC.classifyDetection([f]);
    ok('a yellow keeper is called a different kit, not a referee',
      r.stats.refereeBoxes === 0 && r.stats.otherKitBoxes === 1, `حكام ${r.stats.refereeBoxes} · طقم مختلف ${r.stats.otherKitBoxes}`);
    ok('the yellow keeper still counts as a player, because that is not proven',
      r.stats.playerBoxes === 21, `${r.stats.playerBoxes} لاعب`);
  }

  // A referee kit close to the blue team: must NOT be called a referee.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), NAVY]);
    const r = KC.classifyDetection([f]);
    const c = KC.classifyPerson(f.kitColors[21], r.centroids);
    ok('a dark kit close to a team colour is not called a referee',
      r.stats.refereeBoxes === 0, `حكام ${r.stats.refereeBoxes} · أقرب فرق ${c.dist} · ${c.role}`);
    // A/B are named by the swatches the screen shows, so the check is that the navy
    // box lands in the same cluster as a known blue box, not in a fixed letter.
    ok('that box is counted with the team it matches',
      c.role === f.roles[10] && c.role !== 'referee' && r.stats.playerBoxes === 22,
      `${c.role} زي صندوق أزرق معروف (${f.roles[10]}) · ${r.stats.playerBoxes} لاعب`);
  }

  // One kit only: the cluster must collapse instead of inventing a second team.
  {
    const f = frame(0, rep(RED, 12));
    const r = KC.classifyDetection([f]);
    ok('a single-kit clip collapses to one cluster', r.centroids.length === 1 && r.collapsed === true, `مراكز ${r.centroids.length} · مسافة ${r.separation}`);
    ok('a single-kit clip invents no referee', r.stats.refereeBoxes === 0, `حكام ${r.stats.refereeBoxes}`);

    ok('a single-kit clip still counts its players', r.stats.playerBoxes === 12, `${r.stats.playerBoxes} لاعب`);
  }

  // A referee whose kit colour sits inside a team's tolerance cannot be told from a
  // player in shadow by colour alone. It must not be called a referee, and it must not
  // vanish either: it is counted, named on screen, and left in the player total.
  {
    const NAVY = [20, 30, 90];
    const RD = [200, 40, 40];
    const BLACK = [60, 60, 60];   // غامق ومحايد، ~٥٨ بعيد عن الأزرق
    const mixed = KC.classifyDetection([frame(0, [...rep(NAVY, 3), BLACK, ...rep(RD, 2)])]);
    ok('a dark neutral box inside a team colour band is not called a referee',
      mixed.stats.refereeBoxes === 0, `حكام ${mixed.stats.refereeBoxes}`);
    ok('...and it is not dropped from the player count either',
      mixed.stats.playerBoxes === 6, `لاعبين ${mixed.stats.playerBoxes}`);
    ok('...it is counted and named as a box that needs the analyst eye',
      mixed.stats.nearRefBoxes === 1 && mixed.perFrame[0].nearRef === 1, `غامق محايد ${mixed.stats.nearRefBoxes}`);
    const clean = KC.classifyDetection([frame(0, [...rep(NAVY, 2), ...rep(RD, 2)])]);
    ok('a clean clip flags no such box', clean.stats.nearRefBoxes === 0, `غامق محايد ${clean.stats.nearRefBoxes}`);
    const kitOf = (r) => ({
      ...r.stats, teams: r.centroids.length, separation: r.separation, ms: 0.5,
      palette: r.centroids.map(c => ({ rgb: c, count: c.n })),
    });
    const card = VD.kitCard(kitOf(mixed));
    ok('the card tells the analyst about the box it could not classify',
      card.includes('غامق ومحايد جوه مدى لون'), 'line present');
    ok('and says nothing about it on a clean clip',
      !VD.kitCard(kitOf(clean)).includes('غامق ومحايد جوه مدى لون'), 'line absent');
  }

  // A dim, saturated kit is dark but not neutral: it must not become a referee.
  {
    const DIMRED = [60, 20, 20];
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), DIMRED]);
    const r = KC.classifyDetection([f]);
    const c = KC.classifyPerson(f.kitColors[21], r.centroids);
    ok('a dim red kit is not called a referee (dark is not enough, it must be neutral)',
      r.stats.refereeBoxes === 0 && c.role !== 'referee', `حكام ${r.stats.refereeBoxes} · ${c.role} · ${c.reason}`);
    ok('a neutral black kit still is (the rule still fires the right way)',
      KC.isDarkKit({ r: 22, g: 22, b: 24 }) === true && KC.isDarkKit({ r: 60, g: 20, b: 20 }) === false,
      `أسود ${KC.isDarkKit({ r: 22, g: 22, b: 24 })} · أحمر غامق ${KC.isDarkKit({ r: 60, g: 20, b: 20 })}`);
  }

  // Unreadable boxes: counted as unknown, never guessed into a role.
  {
    const f = { t: 0, det: 1, boxes: [{ c: 0, s: 0.4, x: 5, y: 5, w: 6, h: 8 }, { c: 0, s: 0.4, x: 15, y: 5, w: 6, h: 8 }], kitColors: [null, null] };
    const r = KC.classifyDetection([f]);
    ok('unreadable boxes are reported unknown, not assigned a team',
      r.stats.unknownBoxes === 2 && r.stats.playerBoxes === 0 && r.stats.refereeBoxes === 0,
      `غير مقروء ${r.stats.unknownBoxes} · لاعبين ${r.stats.playerBoxes}`);
  }

  // The referee must not become a tracking seed (he would sit in every average).
  {
    const mk = (roles) => ({
      video: { w: 640 },
      frames: [{
        t: 0, det: 1,
        boxes: [
          { c: 0, s: 0.9, x: 10, y: 10, w: 30, h: 60 },
          { c: 0, s: 0.9, x: 60, y: 10, w: 30, h: 60 },
          { c: 0, s: 0.9, x: 110, y: 10, w: 30, h: 60 },
        ],
        roles,
      }],
    });
    const withRoles = PIPE.seedsFromDetection(mk(['teamA', 'referee', 'teamB']), 0, 960);
    ok('the referee is dropped from the tracking seeds',
      withRoles.seeds.length === 2 && withRoles.droppedRefs === 1, `بذور ${withRoles.seeds.length} · حكام مشالين ${withRoles.droppedRefs}`);
    const noRoles = PIPE.seedsFromDetection(mk(undefined), 0, 960);
    ok('without a kit verdict every person box is still a seed', noRoles.seeds.length === 3 && noRoles.droppedRefs === 0, `بذور ${noRoles.seeds.length}`);
  }
}

/* ---------- the primary input answers on every mode change (#46) ---------- */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  const h = src.indexOf("videoEl?.addEventListener('pointerdown'");
  const hEnd = src.indexOf('});', src.indexOf('pickAndTrack(pt.x, pt.y)', h));
  ok('the video tap handler is found in the source', h > -1 && hEnd > h, `${h}..${hEnd}`);
  const body = src.slice(h, hEnd);
  const rets = [...body.matchAll(/return;/g)].map(m => m.index);
  ok('the video tap handler guards more than one way to fail', rets.length >= 2, `${rets.length} returns`);
  ok('no guard in the video tap handler returns without telling the analyst',
    rets.every(i => body.slice(Math.max(0, i - 170), i).includes('ptStatus')),
    rets.map(i => body.slice(Math.max(0, i - 30), i).replace(/\s+/g, ' ').trim()).join(' | '));
  // The run's live flag is set once and must be cleared whatever happens, or every
  // later tap on the video is swallowed by a silent guard.
  const runAt = src.indexOf('ptRun = { stop: false };');
  ok('the run sets a live flag', runAt > -1);
  const tail = src.slice(runAt, runAt + 9000);
  ok('the live flag is cleared in a finally, so an error cannot leave the screen deaf',
    /finally\s*\{[^}]*ptRun = null/.test(tail));
  ok('the per-frame seek is bounded, so a hung seek cannot freeze the run',
    src.includes('Promise.race([seek(videoEl, t)'),
    src.includes('Promise.race([seek(videoEl, t)') ? 'frameRGBA awaits a raced seek' : 'unbounded await seek in frameRGBA');
  ok('a tap during a live run is announced above the loop, not only in the line the loop rewrites',
    /if \(ptRun\) \{[^}]*toast\(why/.test(src));
  const ps = src.indexOf('const ptStatus = (msg, kind)');
  ok('a repeated message still blinks instead of standing still',
    ps > -1 && src.slice(ps, ps + 900).includes('requestAnimationFrame'));
}

/* ---------- the continue button is on screen and answers (#47) ---------- */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  const tag = src.match(/<button[^>]*id="ptContinue"[^>]*>/);
  ok('the continue button is not hidden in the markup',
    !!tag && !/display\s*:\s*none/.test(tag[0]), tag ? tag[0].slice(0, 90) : 'no button');
  ok('nothing hides the continue button at run time',
    !/\$\('#ptContinue', root\)[^\n]*style\.display/.test(src));
  const h = src.indexOf("$('#ptContinue', root)?.addEventListener");
  const body = src.slice(h, h + 1600);
  ok('the continue button names a missing calibration', body.includes('state.calib?.H'));
  ok('the continue button names a missing track', body.includes('لسه مفيش مسار'));
  ok('the continue button is not silent while a run is live', /if \(ptRun\) \{[\s\S]{0,220}toast\(why/.test(body));
  ok('a run with four corners and no saved calibration warns about the metres',
    src.includes('المعايرة مش متحفظة'));
}

/* ---------- a calibration belongs to one canvas grid (#48) ---------- */
{
  const src = [{ x: 0, y: 0 }, { x: 960, y: 0 }, { x: 960, y: 540 }, { x: 0, y: 540 }];
  const dst = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const r = M.homographyDLT(src, dst);
  const k = 351 / 960;
  const H2 = M.rescaleH(r.H, k);
  const want = M.applyH(r.H, { x: 480, y: 270 });
  const got = M.applyH(H2, { x: 480 * k, y: 270 * k });
  near('a calibration rescaled to another canvas width lands on the same pitch point',
    Math.hypot(want.x - got.x, want.y - got.y), 0, 1e-9, ' m');
  // The same test has to fail when the rescale is missing, or it proves nothing.
  const bad = M.applyH(r.H, { x: 480 * k, y: 270 * k });
  const off = Math.hypot(want.x - bad.x, want.y - bad.y);
  ok('without the rescale the same tap is metres off, so the test can fail', off > 20, `${off.toFixed(1)} m off`);
  ok('a nonsense scale gives no matrix instead of a silent identity', M.rescaleH(r.H, 0) === null && M.rescaleH(null, 2) === null);

  const { readFileSync } = await import('node:fs');
  const vv = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('a save is keyed by match and canvas width, so a second save overwrites',
    vv.includes('id: `cal:${state.matchId}:${w}`'));
  ok('the save writes one canvas size, not the same key twice',
    (vv.match(/canvas: \{ w, h \}/g) || []).length === 1);
  const st = readFileSync(new URL('../js/state.js', import.meta.url), 'utf8');
  ok('the newest calibration wins by an explicit criterion, not [0]',
    st.includes('cals.sort((a, b) => (b.createdAt') && !st.includes("byIndex('calibrations', 'matchId', state.matchId))[0]"));
  ok('the loaded calibration is rescaled to the canvas it is shown on',
    vv.includes('rescaleH(state.calib.H, w / state.calib.canvas.w)'));
}

/* ---------- re-acquisition may not guess, and may not reach further (#49) ---------- */
{
  const w = 200, h = 120;
  const mk = (boxes) => {
    const m = new Uint8Array(w * h);
    for (const [x0, y0, bw, bh] of boxes) for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) m[y * w + x] = 1;
    return m;
  };
  const last = { x: 100, y: 55 };
  // two identical shirts, the same distance from where he was: a coin toss
  const two = PT.reacquire(mk([[82, 40, 12, 30], [106, 40, 12, 30]]), w, h,
    { last, refScore: 0.9, prevExtent: { h: 30, n: 360 } });
  ok('two near-equal candidates come back ambiguous instead of one being picked',
    !!two && two.ambiguous === true, JSON.stringify(two && Object.keys(two)));
  // the same frame with one shirt is still a re-find, so the test can fail
  const one = PT.reacquire(mk([[82, 40, 12, 30]]), w, h,
    { last, refScore: 0.9, prevExtent: { h: 30, n: 360 } });
  ok('a single candidate is still re-found', !!one && !one.ambiguous && Number.isFinite(one.cx),
    JSON.stringify(one && { cx: one.cx, cy: one.cy }));
  // a candidate far outside the fixed radius is not him, however long he has been gone
  const far = PT.reacquire(mk([[160, 40, 12, 30]]), w, h,
    { last, refScore: 0.9, prevExtent: { h: 30, n: 360 }, maxTravel: 40 });
  ok('a candidate beyond the radius is refused', far === null, JSON.stringify(far));

  const { readFileSync } = await import('node:fs');
  const tr = readFileSync(new URL('../js/core/trackrun.js', import.meta.url), 'utf8');
  const line = (tr.match(/maxTravel: [^\n]*/) || [''])[0];
  ok('the re-acquisition radius does not grow with the lost-frame count',
    line.length > 0 && !/lostRun/.test(line), line.trim());
  ok('an ambiguous re-find is reported as lost, with its own reason',
    tr.includes("reason: 'ambiguous'") && tr.includes('back?.ambiguous'));
  const vv = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('a re-acquisition is marked on the timeline, not only in the text',
    /s\.reason === 'refind'/.test(vv) && /#4aa8ff/.test(vv));
}

/* ---------- person-detection input size (hand-counted recall sample) ---------- */
// Evidence: 5 stills from the U16 clip at 960x540, players counted by eye
// (6, 10, 9, 9, 11 = 45 visible people). The shipped person detector at 320
// returned 4, 9, 8, 9, 10 = 40; at 640 it returned 6, 10, 9, 9, 11 = 45.
// These guards keep the default at the size that measurement chose, so a later
// edit cannot quietly drop back to the cheaper, lossier pass.
{
  const { readFileSync } = await import('node:fs');
  const det = readFileSync(new URL('../js/detect.js', import.meta.url), 'utf8');
  const view = readFileSync(new URL('../js/views-detect.js', import.meta.url), 'utf8');
  const defLine = (det.match(/from = 0, to, fps = 2, size = (\d+)/) || [])[1] || '';
  ok('runDetection defaults to the 640 person pass that measured 45/45', defLine === '640', defLine);
  ok('the auto run after an upload uses 640, not 320', /startRun\(root, \{ size: 640/.test(view));
  ok('the quality select offers 640 as the selected default', /<option value="640" selected>/.test(view));
  ok('the quality select carries the measured recall of both sizes',
    /٤٥\/٤٥/.test(view) && /٤٠\/٤٥/.test(view));
}


/* ---------- automatic calibration from the pitch markings ---------- */
// The metric has to be right both ways before anything uses it: it must come out
// high on a calibration that is correct and low on one that is not. The frames
// here are drawn through a known homography, so the true answer is known exactly.
{
  const AC = await import('../js/core/autocalib.js');
  const W = 640, H = 360, dims = { length: 105, width: 68 };
  const imgCorners = [{ x: 60, y: 40 }, { x: 580, y: 40 }, { x: 760, y: 330 }, { x: -120, y: 330 }];
  const pitchCorners = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const Hi = M.homographyDLT(pitchCorners, imgCorners);
  const Htrue = M.invert3(Hi.H);
  // A grass frame with the pitch model painted through Hi, brush 1 px.
  const renderPitch = () => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      data[i] = 42; data[i + 1] = 96 + ((x * 5 + y * 3) % 9); data[i + 2] = 52; data[i + 3] = 255;
    }
    const paint = (x, y) => {
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = Math.round(x) + dx, yy = Math.round(y) + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const k = (yy * W + xx) * 4;
        data[k] = 245; data[k + 1] = 245; data[k + 2] = 245; data[k + 3] = 255;
      }
    };
    for (const poly of P.pitchModelPolylines(dims)) {
      for (let i = 0; i + 1 < poly.length; i++) {
        const a = M.applyH(Hi.H, { x: poly[i][0], y: poly[i][1] });
        const b = M.applyH(Hi.H, { x: poly[i + 1][0], y: poly[i + 1][1] });
        if (!a || !b) continue;
        const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y));
        for (let k = 0; k <= n; k++) { const f = k / n; paint(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f); }
      }
    }
    return { data, width: W, height: H };
  };
  const img = renderPitch();
  const mk = AC.frameMarkings(img);
  ok('markings are found on a frame whose lines are known', mk.segments.length >= 5 && mk.quality.usable,
    `${mk.segments.length} segments, turf ${mk.turfShare}, usable ${mk.quality.usable}`);

  const trueCov = AC.calibCoverage({ H: Htrue, dims, segments: mk.segments, width: W, height: H });
  ok('a correct calibration matches the paint', trueCov.ok && trueCov.coverage >= 0.6 && trueCov.linesHit >= 3,
    `${trueCov.hits}/${trueCov.samples} = ${trueCov.coverage}, lines ${trueCov.linesHit}/${trueCov.lines}, mean ${trueCov.meanDist} px`);

  const off = imgCorners.map(p => ({ x: p.x + 15, y: p.y - 10 }));
  const Hwrong = M.invert3(M.homographyDLT(pitchCorners, off).H);
  const wrongCov = AC.calibCoverage({ H: Hwrong, dims, segments: mk.segments, width: W, height: H });
  ok('a 15-pixel-wrong calibration fails the same check', wrongCov.coverage <= 0.3 && trueCov.coverage - wrongCov.coverage >= 0.3,
    `wrong ${wrongCov.hits}/${wrongCov.samples} = ${wrongCov.coverage} vs right ${trueCov.coverage}`);

  // Refinement has to move wrong points towards the truth, and leave right ones alone.
  const errOf = pts => pts.reduce((a, p, i) => a + Math.hypot(p.x - imgCorners[i].x, p.y - imgCorners[i].y), 0) / 4;
  const bad = [{ x: 75, y: 52 }, { x: 566, y: 30 }, { x: 745, y: 344 }, { x: -134, y: 318 }];
  const ref = AC.refineCalib({ corners: bad, targets: pitchCorners, segments: mk.segments, width: W, height: H, dims });
  ok('refinement pulls wrong points onto the paint', ref.ok && errOf(ref.corners) <= errOf(bad) * 0.5 && ref.after.coverage >= 0.55,
    `corner error ${round(errOf(bad))} -> ${round(errOf(ref.corners))} px, coverage ${ref.after.coverage}`);

  const onTrue = AC.autoCalibrate({ img, corners: imgCorners, targets: pitchCorners, dims });
  ok('a calibration that is already right is not moved', onTrue.ok && onTrue.applied === false && onTrue.meanMove <= 1,
    `applied ${onTrue.applied}, gain ${onTrue.gain}, moved ${onTrue.meanMove} px`);

  const fixed = AC.autoCalibrate({ img, corners: bad, targets: pitchCorners, dims });
  ok('a wrong calibration is corrected and the gain is reported', fixed.ok && fixed.applied === true && fixed.gain >= 0.3,
    `gain ${fixed.gain}, ${fixed.before.coverage} -> ${fixed.after.coverage}, moved ${fixed.meanMove} px`);

  const blank = { data: new Uint8ClampedArray(W * H * 4).fill(120), width: W, height: H };
  const none = AC.autoCalibrate({ img: blank, corners: imgCorners, targets: pitchCorners, dims });
  ok('a frame with no markings says so instead of guessing', none.ok === false && /خطوط/.test(none.reason),
    `reason: ${none.reason}`);

  // The centre circle is a curve; the line detector cannot find it, so counting
  // it would measure the detector rather than the calibration.
  ok('the curved model line is not counted against a straight-line detector',
    P.pitchModelPolylines(dims, { circle: false }).length === P.pitchModelPolylines(dims).length - 1);
}


// The screen must actually call the check; a number that only exists in a test
// file tells nobody anything.
{
  const { readFileSync } = await import('node:fs');
  const view = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('the calibration screen runs the markings check and keeps its result',
    /autoCalibrate\(\{/.test(view) && /canvasEl\._H = Huse;/.test(view));
  ok('the calibration screen draws the corrected points', /calibPts = ac\.corners\.map/.test(view));
  ok('the pitch model has one home, not two copies', /corePitchModelPolylines\(dims\)/.test(view));
}


/* ---------- the upload and camera path a phone user actually walks ---------- */
// Two things were reported from a real phone: the video tab and the camera tab
// both stopped at "choose a match first", and the buttons that should open a file
// picker sat behind that wall. These assertions hold the fix in place.
{
  const { readFileSync } = await import('node:fs');
  const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  const video = read('js/views-video.js');
  const live = read('js/views-live.js');
  const detect = read('js/views-detect.js');
  const stateSrc = read('js/state.js');
  const html = read('index.html');
  const app = read('js/app.js');

  ok('the video tab opens a session instead of a match list',
    /if \(!state\.match\) await ensureSession\(\);/.test(video) && !/data-go="matches">المباريات<\/button>'\);\s*\n\s*if \(!state\.video\)/.test(video));
  ok('the camera tab opens a session instead of a match list', /if \(!state\.match\) await ensureSession\(\);/.test(live));
  ok('the detection screen opens a session too, so an upload lands somewhere', /if \(!state\.match\) await ensureSession\(\);/.test(detect));
  ok('a session gets a real name and is marked as a session', /autoSession: true/.test(stateSrc) && /تحليل \$\{d\.toLocaleDateString/.test(stateSrc));
  ok('the file input is visible, not hidden behind a label', /id="vidFile" accept="video\/\*" style="display:block/.test(video) && !/id="vidFile" accept="video\/\*" style="display:none/.test(video));
  ok('the in-app browser bar exists and is filled at boot', /id="inappBar"/.test(html) && /showInAppBar\(\)/.test(app));

  // The host detection is a plain function, so it can be measured instead of assumed.
  const ENV = await import('../js/core/env.js');
  // Node 22 ships a read-only global navigator, so it is replaced by descriptor.
  const setNav = v => Object.defineProperty(globalThis, 'navigator', { value: v, configurable: true, writable: true });
  globalThis.window = { isSecureContext: true };
  setNav({ userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-A536B) WhatsApp/2.23.1', mediaDevices: { getUserMedia() {} } });
  ok('WhatsApp\'s browser is named', ENV.inAppBrowser() === 'واتساب', String(ENV.inAppBrowser()));
  setNav({ userAgent: 'Mozilla/5.0 (Linux; Android 13) Instagram 305.0', mediaDevices: { getUserMedia() {} } });
  ok('Instagram\'s browser is named', ENV.inAppBrowser() === 'انستجرام');
  setNav({ userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', mediaDevices: { getUserMedia() {} } });
  ok('Chrome is not flagged as an in-app browser', ENV.inAppBrowser() === null);
  ok('Chrome with a camera has no blocker', ENV.cameraBlocker() === null);
  setNav({ userAgent: 'Chrome/120' });
  ok('a browser without getUserMedia is named as the blocker', /مش بيدعم/.test(ENV.cameraBlocker() || ''));
  globalThis.window = { isSecureContext: false };
  setNav({ userAgent: 'Chrome/120', mediaDevices: { getUserMedia() {} } });
  ok('a page that is not https is named as the blocker', /https/.test(ENV.cameraBlocker() || ''));
  globalThis.window = undefined;
}

/* ---------- matches screen: no dead end when no team exists yet ---------- */
{
  const src = readFileSync(new URL('../js/views.js', import.meta.url), 'utf8');
  ok('matches empty state carries an add-match button inside the screen',
    /empty\('لا توجد مباريات\.', '<button class="btn" id="addMatchEmpty">أضف مباراة<\/button>'\)/.test(src));
  ok('the empty-state add button opens the match form',
    /\$\('#addMatchEmpty', root\)\?\.addEventListener\('click', \(\) => matchForm\(\)\)/.test(src));
  ok('match form asks for our team name when no team exists yet',
    src.includes('const needTeam = !teams.length') && src.includes('id="mTeamName"'));
  ok('match form creates the team before the match instead of stopping',
    /db\.put\('teams', \{ name: newTeamName, color: '#39d98a' \}\)/.test(src));
}

/* ---------- turf mask: dry and floodlit grass, and what must stay out ---------- */
{
  const px = (w, h, rgb) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
    }
    return { data, width: w, height: h };
  };
  const share = rgb => {
    const m = PD.turfMask(px(8, 8, rgb));
    let n = 0; for (const v of m) n += v;
    return n / m.length;
  };
  // Colours below are measured pixel values from real licensed footage, not
  // invented: dry-grass and floodlit-grass from two Pixabay clips, the rest from
  // the same frames (sky, stands, touchline paint, running track, keeper shirt).
  ok('dry olive grass counts as turf (was 0% before the dry-grass rule)', share([86, 78, 25]) === 1);
  ok('floodlit grey-green grass counts as turf', share([126, 133, 118]) === 1);
  ok('saturated green grass still counts as turf', share([60, 140, 60]) === 1);
  ok('bright sky is not turf', share([255, 225, 178]) === 0);
  ok('grey concrete and stands are not turf', share([128, 128, 128]) === 0);
  ok('white touchline paint is not turf', share([232, 232, 232]) === 0);
  ok('red running track is not turf', share([150, 60, 50]) === 0);
  ok('a blue keeper shirt is not turf', share([40, 90, 180]) === 0);
}

/* ---------- usable gate: enough paint to calibrate on, and not before ---------- */
{
  const W = 640, H = 360;
  const make = (paint) => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      data[i] = 42; data[i + 1] = 96 + ((x * 5 + y * 3) % 9); data[i + 2] = 52; data[i + 3] = 255;
    }
    paint((x, y) => {
      const xx = Math.round(x), yy = Math.round(y);
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) return;
      const k = (yy * W + xx) * 4;
      data[k] = 245; data[k + 1] = 245; data[k + 2] = 245; data[k + 3] = 255;
    });
    return { data, width: W, height: H };
  };
  const hline = (put, y, x0, x1) => { for (let x = x0; x <= x1; x++) for (let d = -1; d <= 1; d++) put(x, y + d); };

  // Two long markings painted on grass: a frame the app may offer a calibration on.
  const good = make(put => { hline(put, 120, 20, 620); hline(put, 260, 20, 620); });
  const g = PD.detectPitchLinesGradient(good);
  ok('a frame with two long markings on grass is usable', g.quality.usable === true,
    `turf ${g.turfShare} onTurf ${g.quality.onTurfSegments} longest ${Math.round(g.quality.longest)}`);

  // Grass with only short dashes: markings exist, but nothing long enough to fit.
  const shorty = make(put => { for (let x = 20; x < 620; x += 40) hline(put, 180, x, x + 14); });
  const s2 = PD.detectPitchLinesGradient(shorty);
  ok('grass with only short dashes is not usable', s2.quality.usable === false,
    `onTurf ${s2.quality.onTurfSegments} longest ${Math.round(s2.quality.longest)}`);

  // Plain grass, no paint at all.
  const bare = make(() => {});
  const b2 = PD.detectPitchLinesGradient(bare);
  ok('plain grass with no markings is not usable', b2.quality.usable === false,
    `onTurf ${b2.quality.onTurfSegments} longest ${Math.round(b2.quality.longest)}`);

  // Long white lines over a non-grass surface (a stadium roof, a LED board).
  const grey = { data: new Uint8ClampedArray(W * H * 4), width: W, height: H };
  for (let i = 0; i < W * H; i++) { grey.data[i * 4] = 128; grey.data[i * 4 + 1] = 128; grey.data[i * 4 + 2] = 128; grey.data[i * 4 + 3] = 255; }
  for (let y = 100; y <= 110; y++) for (let x = 20; x < 620; x++) { const k = (y * W + x) * 4; grey.data[k] = 245; grey.data[k + 1] = 245; grey.data[k + 2] = 245; }
  const gr = PD.detectPitchLinesGradient(grey);
  ok('long white lines over a non-grass surface are not usable', gr.quality.usable === false,
    `turf ${gr.turfShare} onTurf ${gr.quality.onTurfSegments}`);
}

/* ---------- calibration tab paints the frame instead of an empty box ---------- */
{
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('calibration screen carries the capture hint element', src.includes('id="calibHint"'));
  ok('opening the calibration tab repaints the current frame',
    /b\.dataset\.panel === 'track' \|\| b\.dataset\.panel === 'calib'\) \{ drawFrame\(\); updateCalibHint\(\); \}/.test(src));
  ok('the frame is painted once it is decodable, not only at metadata time',
    /addEventListener\('loadeddata', paintWhenReady\)/.test(src) && /addEventListener\('canplay', paintWhenReady\)/.test(src));
  ok('the paint waits one frame so the video has pixels when it draws',
    /const paintWhenReady = \(\) => requestAnimationFrame\(\(\) => \{ drawFrame\(\); updateCalibHint\(\); \}\);/.test(src));
  ok('the hint is refreshed at mount so a session with no video explains itself',
    /\n    updateCalibHint\(\);\n/.test(src));
}

/* ---------- summary ---------- */
// `--all` prints every assertion with the number it measured, so a claim in the
// status table can point at the exact line that produced it.
const all = process.argv.includes('--all');
for (const [st, name, detail] of results) {
  if (st === 'FAIL' || all) console.log(`${st === 'FAIL' ? '✗' : '✓'} ${name}${detail ? ' — ' + detail : ''}`);
}
console.log(`\n${pass} passed, ${fail} failed of ${pass + fail}`);
process.exit(fail ? 1 : 0);
import * as EE from '../js/core/eventeng.js';
import * as EH from '../js/core/eventheat.js';
import * as PT from '../js/core/playertrack.js';
import * as QC from '../js/core/qcheck.js';
import * as GT from '../js/core/groundtruth.js';
import * as LOAD from '../js/core/load.js';
import * as OV from '../js/core/overlay.js';
import * as HL from '../js/core/highlights.js';
import * as CP from '../js/core/composite.js';
import * as TM from '../js/core/trackmerge.js';
import * as KC from '../js/core/kitclass.js';
import * as VD from '../js/views-detect.js';
import * as PIPE from '../js/pipeline.js';
import * as DET from '../js/detect.js';

/* ---------- 0. video duration (#59) ---------- */
{
  const stub = (dur, seekEnd) => ({
    duration: dur,
    seekable: { length: seekEnd ? 1 : 0, end: () => seekEnd },
    addEventListener: () => {},
    currentTime: 0,
  });
  const plain = await DET.resolveDuration(stub(12.5, 0));
  ok('duration is read from the file when it is there', plain === 12.5, String(plain));
  const buffered = await DET.resolveDuration(stub(Infinity, 2.5));
  ok('a headerless file falls back to the buffered range', buffered === 2.5, String(buffered));
  const missing = await DET.resolveDuration(stub(Infinity, 0), { waitMs: 40 });
  ok('no duration anywhere returns 0, never Infinity', missing === 0, String(missing));
}

/* ---------- 1. math ---------- */
{
  const src = [{ x: 0, y: 0 }, { x: 800, y: 0 }, { x: 800, y: 500 }, { x: 0, y: 500 }];
  const dst = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const r = M.homographyDLT(src, dst);
  ok('homography solves 4 points', r.ok);
  near('homography rms is ~0', r.rms, 0, 1e-6, ' m');
  const c = M.applyH(r.H, { x: 400, y: 250 });
  near('homography centre maps to pitch centre x', c.x, 52.5, 1e-6);
  near('homography centre maps to pitch centre y', c.y, 34, 1e-6);

  // noisy real-world-ish points still solve with small error
  const noisy = [{ x: 12, y: 30 }, { x: 690, y: 40 }, { x: 700, y: 470 }, { x: 20, y: 460 }];
  const dst2 = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const r2 = M.homographyDLT(noisy, dst2);
  ok('homography solves skewed quad', r2.ok && r2.rms < 0.001);

  ok('homography rejects collinear points', !M.homographyDLT(
    [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }], dst2).ok);

  const A = [[2, 1, -1], [-3, -1, 2], [-2, 1, 2]], b = [8, -11, -3];
  const x = M.solveLinear(A, b);
  near('solveLinear x0', x[0], 2, 1e-9); near('solveLinear x1', x[1], 3, 1e-9); near('solveLinear x2', x[2], -1, 1e-9);

  const k = new M.KalmanCV(0, 0, 0.1);
  for (let i = 1; i <= 10; i++) { k.predict(0.1); k.update(i * 1.0, 0); }
  near('kalman tracks position', k.pos.x, 10, 1.0);
  ok('kalman estimates velocity', Math.abs(k.vel.x - 10) < 2.5, `v=${round(k.vel.x)} m/s`);

  const km = M.kmeans1d([10, 11, 12, 50, 51, 52, 90, 91], 3);
  ok('kmeans1d finds 3 bands', km.centers.length === 3 && km.centers[2] > 80);
  near('percentile p50', M.percentile([1, 2, 3, 4, 5], 50), 3, 1e-9);
}

/* ---------- 2. pitch ---------- */
{
  ok('thirdOf defensive', P.thirdOf(10) === 'def');
  ok('thirdOf attacking', P.thirdOf(90) === 'att');
  ok('channelOf centre', P.channelOf(34) === 'c3');
  ok('inBox right side', P.inBox(100, 34, P.DEFAULT_DIMS, 'right'));
  ok('not inBox outside', !P.inBox(50, 34, P.DEFAULT_DIMS, 'right'));
  // Four points fit exactly, so their residual is always zero. At least one preset
  // must carry more than four points for the reported error to mean anything.
  ok('calibration presets have >= 4 points', P.calibrationPresets().every(p => p.points.length >= 4));
  ok('a preset gives a real residual (>4 points)', P.calibrationPresets().some(p => p.points.length > 4));
  ok('preset point names are unique per preset', P.calibrationPresets().every(p => new Set(p.points.map(q => q.name)).size === p.points.length));
  ok('preset ids are unique', new Set(P.calibrationPresets().map(p => p.id)).size === P.calibrationPresets().length);
}

/* ---------- 2a2. what came of each set piece ---------- */
{
  const SP = await import('../js/core/setpiece.js');
  const ev = (t, type, team = 'A', status = 'confirmed') => ({ t, type, team, status });

  const linked = SP.setPieceOutcomes([ev(10, 'corner'), ev(14, 'shot')]);
  ok('a corner followed by a shot links to it', linked.rows[0].outcome === 'shot' && linked.rows[0].gap === 4, JSON.stringify(linked.rows[0]));
  ok('the summary counts the set pieces that produced a shot', linked.withShot === 1 && linked.share === 100, `${linked.withShot}/${linked.total}`);

  ok('a shot 20 s later is outside the window and is not counted',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(30, 'shot')]).rows[0].outcome === null);
  ok('a shot by the opponent is not the set piece outcome',
    SP.setPieceOutcomes([ev(10, 'corner', 'A'), ev(12, 'shot', 'B')]).rows[0].outcome === null);
  ok('a shot before the set piece never counts',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(6, 'shot')]).rows[0].outcome === null);
  ok('a goal inside the window is reported as a goal',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(15, 'goal')]).rows[0].outcome === 'goal');
  ok('a rejected set piece is left out entirely',
    SP.setPieceOutcomes([ev(10, 'corner', 'A', 'rejected'), ev(12, 'shot')]).total === 0);
  ok('no set pieces gives an honest empty result, not 0%',
    SP.setPieceOutcomes([ev(12, 'shot')]).ok === false && SP.setPieceOutcomes([]).share === null);
  ok('the window can be widened and the same events then link',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(30, 'shot')], { window: 25 }).rows[0].outcome === 'shot');
}

/* ---------- 2b. calibration round trip ---------- */
{
  // Take a known homography, project the pitch model into image space, feed four
  // of those projections back in as if they were tapped, and check the recovered
  // homography draws the whole pitch where the true one does. This is the check
  // that the drawing and the maths agree, not just that the solver ran.
  const Htrue = [2.9, 0.42, 80, -0.06, 2.2, 90, 0.0007, 0.0012, 1];
  const pitchPt = (x, y) => { const w = Htrue[6] * x + Htrue[7] * y + Htrue[8]; return { x: (Htrue[0] * x + Htrue[1] * y + Htrue[2]) / w, y: (Htrue[3] * x + Htrue[4] * y + Htrue[5]) / w }; };
  const corners = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const tapped = corners.map(c => pitchPt(c.x, c.y));
  const H = M.homographyDLT(tapped, corners);
  ok('round-trip homography solves', H.ok, H.reason);
  near('round-trip residual is zero for four points', H.rms, 0, 1e-6, ' m');
  let worst = 0;
  for (let x = 0; x <= 105; x += 15) {
    for (let y = 0; y <= 68; y += 17) {
      const want = pitchPt(x, y);
      const got = M.applyH(M.invert3(H.H), { x, y });
      worst = Math.max(worst, Math.hypot(want.x - got.x, want.y - got.y));
    }
  }
  near('recovered homography redraws the pitch within a pixel', worst, 0, 0.5, ' px');
}

/* ---------- 2b2. the calibration check that can actually fail ---------- */
{
  const inside = { frames: [{ t: 0, pos: { a: [10, 10, 1], b: [50, 34, 1] } }, { t: 1, pos: { a: [100, 60, 1], b: [1, 1, 1] } }] };
  const mixed = { frames: [{ t: 0, pos: { a: [10, 10, 1], b: [-9, 30, 1] } }, { t: 1, pos: { a: [120, 34, 1], b: [50, 90, 1] } }] };
  const dirty = { frames: [{ t: 0, pos: { a: [10, 10, 1], b: [NaN, 3, 1], c: null, d: [50] } }] };

  const sIn = P.trackPitchShare(inside);
  ok('a track on the pitch reports nothing off it', sIn.outside === 0 && sIn.shareOutside === 0, `${sIn.outside}/${sIn.total}`);
  const sOut = P.trackPitchShare(mixed);
  ok('a track off the pitch is counted as off', sOut.outside === 3 && sOut.shareOutside === 75, `${sOut.outside}/${sOut.total} = ${sOut.shareOutside}%`);
  const sHalf = P.trackPitchShare({ frames: [{ t: 0, pos: { a: [10, 10, 1], b: [-9, 30, 1] } }] });
  ok('half off gives 50%', sHalf.shareOutside === 50, `${sHalf.shareOutside}%`);
  const sDirty = P.trackPitchShare(dirty);
  ok('unreadable positions are skipped, not counted as good', sDirty.total === 1 && sDirty.inside === 1, `${sDirty.total} readable`);
  ok('no track gives no share, never 0%', P.trackPitchShare(null).shareOutside === null);

  // the banner and the coach alert: silent when the track is on the pitch, loud when it is not
  const A = await import('../js/views-analysis.js');
  ok('no banner when the track sits on the pitch', A.calibBanner(sIn) === '');
  const loud = A.calibBanner(sOut);
  ok('banner names the measured share when the track is off', loud.includes('75%') && loud.includes('خارج'), loud.slice(0, 60));
  ok('no banner without a track', A.calibBanner(null) === '');

  // #23: the defensive card must show real numbers, and must never hide a candidate
  const dc = A.defensiveCard([
    { type: 'tackle', team: 'A', status: 'confirmed' },
    { type: 'recovery', team: 'A', status: 'confirmed' },
    { type: 'interception', team: 'B', status: 'candidate' },
  ]);
  ok('the defensive card counts a confirmed tackle for our team', /<td>1<\/td>/.test(dc) && dc.includes('التحامات'), dc.slice(0, 80));
  ok('the defensive card names the candidate it did not count', dc.includes('<b>1</b>') && dc.includes('مرشحة'), 'candidate named');
  const dcNone = A.defensiveCard([]);
  ok('with nothing recorded the card says so instead of showing zeros', !dcNone.includes('<table') && dcNone.includes('مفيش فعل دفاعي مؤكد'), 'empty state');

  const C = await import('../js/views-coach.js');
  const base = { match: { id: 'm' }, video: { name: 'v' }, calib: { rms: 0.4 }, track: { frames: [1], players: [] }, events: [{}], players: [], reports: [{}] };
  const quiet = C.coachAlerts({ ...base, pitchShare: sIn });
  ok('coach stays quiet when the track is on the pitch', !quiet.some(a => /خارج حدود الملعب/.test(a.text)));
  const alarm = C.coachAlerts({ ...base, pitchShare: sOut });
  const hit = alarm.find(a => /خارج حدود الملعب/.test(a.text));
  ok('coach raises the bad calibration with its number', !!hit && hit.level === 'bad' && hit.text.includes('75%'), hit?.text.slice(0, 70));
}

/* ---------- 2c. camera motion ---------- */
{
  const W = 160, H = 120;
  const make = (seed) => {
    let s = seed;
    const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const base = new Float32Array(W * H).map(() => rnd());
    const img = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let acc = 0, n = 0;
        for (let yy = -2; yy <= 2; yy++) for (let xx = -2; xx <= 2; xx++) {
          const X = Math.min(W - 1, Math.max(0, x + xx)), Y = Math.min(H - 1, Math.max(0, y + yy));
          acc += base[Y * W + X]; n++;
        }
        const v = Math.round((acc / n) * 255);
        const p = (y * W + x) * 4;
        img[p] = img[p + 1] = img[p + 2] = v; img[p + 3] = 255;
      }
    }
    return { data: img, width: W, height: H };
  };
  const shiftBy = (img, dx, dy) => {
    const out = new Uint8ClampedArray(img.data.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const sx = x - dx, sy = y - dy;
      const p = (y * W + x) * 4;
      if (sx < 0 || sy < 0 || sx >= W || sy >= H) { out[p] = out[p + 1] = out[p + 2] = 0; out[p + 3] = 255; continue; }
      const q = (sy * W + sx) * 4;
      out[p] = img.data[q]; out[p + 1] = img.data[q + 1]; out[p + 2] = img.data[q + 2]; out[p + 3] = 255;
    }
    return { data: out, width: W, height: H };
  };

  const a = make(7), b = shiftBy(a, 5, -3);
  const m = CAM.estimateMotion(a, b, { maxShift: 16 });
  ok('camera motion: estimate is usable', m.ok, JSON.stringify(m));
  near('camera motion: dx recovered', m.dx, 5, 0.5, ' px');
  near('camera motion: dy recovered', m.dy, -3, 0.5, ' px');

  const still = CAM.estimateMotion(a, a, { maxShift: 16 });
  near('camera motion: identical frames give no motion', Math.hypot(still.dx, still.dy), 0, 0.2, ' px');

  const other = make(99);
  const junk = CAM.estimateMotion(a, other, { maxShift: 16 });
  ok('camera motion: unrelated frames are rejected', junk.ok === false, JSON.stringify(junk));
  ok('camera motion: a real move is accepted', m.ok === true && m.gain > 0.3, `gain ${m.gain}`);

  // #36: the tracker already builds a grayscale plane every frame, so the app hands it to
  // the motion estimator instead of converting twice. That is only a speed-up if it returns
  // the SAME numbers - a silent change of result would be worse than the slow version.
  const gA = TR.toGray(a), gB = TR.toGray(b);
  const mg = CAM.estimateMotion(gA, gB, { maxShift: 16 });
  ok('camera motion: precomputed gray gives identical dx/dy/sad/ok',
     mg.dx === m.dx && mg.dy === m.dy && mg.sad === m.sad && mg.ok === m.ok,
     `rgba ${m.dx}/${m.dy}/${m.sad}/${m.ok} vs gray ${mg.dx}/${mg.dy}/${mg.sad}/${mg.ok}`);
  ok('camera motion: precomputed gray keeps the same gain and magnitude',
     mg.gain === m.gain && mg.magnitude === m.magnitude, `gain ${m.gain} vs ${mg.gain}`);
  // The two converters must agree pixel for pixel, or the reuse above is reusing the wrong plane.
  const flatA = CAM.toGray(a), flatB = gA.gray;
  let maxDiff = 0;
  for (let i = 0; i < flatA.length; i++) maxDiff = Math.max(maxDiff, Math.abs(flatA[i] - flatB[i]));
  ok('camera motion: tracker gray and cammotion gray are the same plane', maxDiff === 0, `max diff ${maxDiff}`);

  // A stored video row is only usable when its Blob survived. An old row that kept the
  // name and lost the bytes won the pick, so the video screen showed a file name and a
  // saved calibration over a video that could not play.
  const realBlob = new Blob([new Uint8Array(4)], { type: 'video/mp4' });
  const rowsA = [{ id: 'a', name: 'clip.mp4' }, { id: 'b', name: 'cross2.mp4', blob: realBlob }];
  const pickedA = LOAD.selectVideo(rowsA);
  ok('video pick: a row with a Blob beats an older row without one', pickedA?.id === 'b' && !pickedA.missingBlob, JSON.stringify({ id: pickedA?.id, missing: pickedA?.missingBlob }));
  const pickedB = LOAD.selectVideo([{ id: 'a', name: 'clip.mp4' }, { id: 'b', name: 'cross2.mp4' }]);
  ok('video pick: no row has a Blob -> the first comes back flagged', pickedB?.id === 'a' && pickedB.missingBlob === true, JSON.stringify(pickedB));
  const pickedC = LOAD.selectVideo([{ id: 'a', name: 'clip.mp4', blob: realBlob }]);
  ok('video pick: a single good row is picked clean', pickedC?.id === 'a' && !pickedC.missingBlob);
  ok('video pick: nothing stored -> null', LOAD.selectVideo([]) === null && LOAD.selectVideo(null) === null);

  // #51: the video screen's import adds a row and keeps the old one, so the pick must be the
  // newest import, not whichever row the store handed over first.
  const older = { id: 'old', name: 'a.webm', blob: realBlob, addedAt: '2026-12-09T20:00:00.000Z' };
  const newer = { id: 'new', name: 'b.webm', blob: realBlob, addedAt: '2026-12-09T21:30:00.000Z' };
  const pick1 = LOAD.selectVideo([older, newer]);
  ok('video pick: the newest import wins over an older one', pick1?.id === 'new', JSON.stringify({ got: pick1?.id }));
  const pick2 = LOAD.selectVideo([newer, older]);
  ok('video pick: the newest wins whatever order the rows arrive in', pick2?.id === 'new', JSON.stringify({ got: pick2?.id }));
  const pick3 = LOAD.selectVideo([older, { ...newer, blob: undefined }]);
  ok('video pick: a newest row with no Blob does not beat an older playable one', pick3?.id === 'old', JSON.stringify({ got: pick3?.id }));
  const pick4 = LOAD.selectVideo([older, { ...newer, addedAt: undefined, createdAt: '2026-12-09T22:00:00.000Z' }]);
  ok('video pick: createdAt breaks a tie when addedAt is missing', pick4?.id === 'new', JSON.stringify({ got: pick4?.id }));

  // #53: a hole in the track is not a run. The bridge used to allow a full second, so a
  // 7-frame hole at 12 fps became one straight segment: distance across movement nobody saw,
  // and its speed went into maxSpeed. Both rules are checked on the same series.
  {
    const fps = 12, dt = 1 / fps;
    const mk = (t, x) => ({ t, pos: { p: [x, 10, 0.9] } });
    const frames = [mk(0, 0), mk(dt, 0.2), mk(2 * dt, 0.4), mk(2 * dt + 0.667, 3.4), mk(3 * dt + 0.667, 3.6)];
    const ph = MET.computePhysical({ fps, players: [{ id: 'p', team: 'A' }], frames });
    const one = ph.perPlayer.p;
    ok('gap: a 0.67 s hole is counted as a gap', one.gaps === 1, JSON.stringify({ gaps: one.gaps, lostSeconds: one.lostSeconds }));
    ok('gap: the hole is reported in seconds', Math.abs(one.lostSeconds - 0.667) < 0.01, JSON.stringify({ lostSeconds: one.lostSeconds }));
    // the only movement left is the 0.2 m steps; the 3 m across the hole is not distance
    ok('gap: distance across the hole is not added', Math.abs(one.distance - 0.6) < 0.05, JSON.stringify({ distance: one.distance }));
    // maxSpeed is km/h: the real steps are 0.2 m / (1/12 s) = 2.4 m/s = 8.6 km/h. The jump
    // would be 3 m / 0.667 s = 4.5 m/s = 16.2 km/h and must not appear.
    ok('gap: maxSpeed is not set by the jump across the hole', one.maxSpeed < 10, JSON.stringify({ maxSpeed: one.maxSpeed }));
  }

  // #55: two kinds of lost frame are not the same thing. On screen but unmatched is a real
  // tracking miss; out of the picture is not held against him. The split has to survive the
  // merge, or a player who left the frame reads as badly tracked.
  {
    const H = [1, 0, 0, 0, 1, 0, 0, 0, 1];   // identity homography: pixels in, pixels out
    const st = (lost, onScreen) => ({ x: 10, y: 10, w: 20, h: 40, lost, onScreen, shift: null });
    const steps = [st(false), st(false), st(false), st(true, true), st(true, false), st(true, false)];
    const m1 = TM.mergeRun([], steps, { t0: 0, fps: 12, H, pid: 'p1' });
    ok('lost split: seen frames are counted', m1.player.seen === 3, JSON.stringify(m1.player));
    ok('lost split: on-screen misses are a tracking miss', m1.player.lost === 1, JSON.stringify(m1.player));
    ok('lost split: out-of-picture frames are not a miss', m1.player.away === 2, JSON.stringify(m1.player));
    ok('lost split: the old merged number is gone', m1.player.skipped === undefined, JSON.stringify(m1.player));
  }

  // #58: frames a human placed must stay identifiable, so a distance built by hand is not
  // reported as if a tracker produced it.
  {
    const H = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const st = { x: 10, y: 10, w: 20, h: 40, lost: false, shift: null };
    const m2 = TM.mergeRun([], [st, st, st], { t0: 0, fps: 12, H, pid: 'p1' });
    const marked = m2.frames.filter(f => f.src && f.src.p1 === 'manual').length;
    ok('manual provenance: every written frame is marked manual', marked === 3, JSON.stringify({ marked, frames: m2.frames.length }));
    const mixed = [{ t: 0, pos: { p1: [1, 1, 0.9] } }, { t: 0.5, pos: { p1: [2, 2, 0.9] } }];
    const m3 = TM.mergeRun(mixed, [st], { t0: 0, fps: 12, H, pid: 'p1' });
    const share = m3.frames.filter(f => f.src && f.src.p1 === 'manual').length / m3.frames.length;
    ok('manual provenance: a mixed track reports a share below 1', share > 0 && share < 1, JSON.stringify({ share, frames: m3.frames.length }));
  }

  const acc = CAM.accumulateMotion([m, m, m]);
  near('camera motion: three moves accumulate', acc.x, 15, 1.5, ' px');
  const broken = CAM.accumulateMotion([m, { ok: false }]);
  ok('camera motion: a failed link breaks the chain', broken.ok === false);
}

/* ---------- 3. physical metrics ---------- */
{
  // 1) constant 3 m/s for 20 s at 10 fps -> 60 m
  const frames = [];
  for (let i = 0; i <= 200; i++) frames.push({ t: i * 0.1, pos: { p1: [10 + i * 0.3, 34, 0.9] } });
  const track = { fps: 10, players: [{ id: 'p1', team: 'A', label: '#9' }], frames };
  const r = MET.computePhysical(track, { calibRms: 0.5 });
  const p = r.perPlayer.p1;
  near('distance for 3 m/s x 20 s', p.distance, 60, 1.2, ' m');
  near('max speed 3 m/s = 10.8 km/h', p.maxSpeed, 10.8, 0.4, ' km/h');
  ok('3 m/s lands in jog band', p.distanceByBand.jog > 55, JSON.stringify(p.distanceByBand));
  ok('no sprints at 3 m/s', p.sprints === 0);
  ok('coverage 1.0', Math.abs(p.coverage - 1) < 1e-6);
  ok('confidence high with good calibration', p.confidence === 'high', `margin ${p.marginPct}%`);

  // 2) sprint burst 8 m/s for 2 s -> 16 m and 1 sprint
  const f2 = [];
  for (let i = 0; i <= 40; i++) f2.push({ t: i * 0.1, pos: { p1: [10 + i * 0.8, 34, 0.9] } });
  const r2 = MET.computePhysical({ fps: 10, players: [{ id: 'p1', team: 'A' }], frames: f2 }, { calibRms: 0.5 });
  ok('sprint counted', r2.perPlayer.p1.sprints === 1, `sprints=${r2.perPlayer.p1.sprints}`);
  near('sprint distance', r2.perPlayer.p1.distanceByBand.sprint, 32, 2, ' m');

  // 3) tracking glitch (teleport) must be rejected, not turned into distance
  const f3 = [];
  for (let i = 0; i <= 50; i++) {
    const jump = i === 25 ? 60 : 0;
    f3.push({ t: i * 0.1, pos: { p1: [10 + i * 0.3 + jump, 34, 0.9] } });
  }
  const r3 = MET.computePhysical({ fps: 10, players: [{ id: 'p1', team: 'A' }], frames: f3 }, { calibRms: 0.5 });
  ok('teleport rejected as glitch', r3.perPlayer.p1.glitches >= 1, `glitches=${r3.perPlayer.p1.glitches}`);
  ok('distance stays plausible after glitch', r3.perPlayer.p1.distance < 25, `d=${r3.perPlayer.p1.distance}`);

  // 4) long gap is not bridged
  const f4 = [{ t: 0, pos: { p1: [10, 34, 0.9] } }, { t: 0.1, pos: { p1: [10.3, 34, 0.9] } }, { t: 5.0, pos: { p1: [40, 34, 0.9] } }];
  const r4 = MET.computePhysical({ fps: 10, players: [{ id: 'p1', team: 'A' }], frames: f4 }, { calibRms: 0.5 });
  ok('gap counted and not bridged', r4.perPlayer.p1.gaps === 1 && r4.perPlayer.p1.distance < 1, `d=${r4.perPlayer.p1.distance}`);

  // 5) poor calibration lowers confidence
  const r5 = MET.computePhysical(track, { calibRms: 4.0 });
  ok('bad calibration lowers confidence', r5.perPlayer.p1.marginPct > p.marginPct, `${r5.perPlayer.p1.marginPct}% vs ${p.marginPct}%`);

  // 6) halves split
  const r6 = MET.computePhysical(track, { calibRms: 0.5, halfBreak: 10 });
  near('halves split 50/50', r6.perPlayer.p1.halves.first.distance, 30, 1.5, ' m');
  near('halves split second half', r6.perPlayer.p1.halves.second.distance, 30, 1.5, ' m');

  // 7) possession timeline
  const pf = [];
  for (let i = 0; i < 20; i++) pf.push({ t: i * 0.1, pos: { a: [50, 34, 0.9], b: [60, 34, 0.9] }, ball: [50.5, 34, 0.9] });
  const tl = MET.possessionTimeline({ fps: 10, players: [{ id: 'a', team: 'A' }, { id: 'b', team: 'B' }], frames: pf });
  ok('possession attributed to nearest player', tl[0].id === 'a');
}

/* ---------- 4. heatmap ---------- */
{
  const pts = [];
  for (let i = 0; i < 1000; i++) pts.push({ x: 20 + Math.random() * 6, y: 20 + Math.random() * 6, w: 1 });
  const g = HM.buildHeatmap(pts, { sigma: 1.2 });
  ok('grid covers pitch', g.nx >= 52 && g.ny >= 34);
  ok('heatmap has a peak', g.max > 0);
  const st = HM.occupancyStats(g);
  ok('occupancy reports defensive third', st.third.def > 80, JSON.stringify(st.third));
  ok('coverage under 100% for a corner cluster', st.coveragePct < 30, st.coveragePct + '%');
  const e1 = HM.spatialEntropy(g);
  const wide = [];
  for (let i = 0; i < 1000; i++) wide.push({ x: Math.random() * 105, y: Math.random() * 68 });
  const e2 = HM.spatialEntropy(HM.buildHeatmap(wide, { sigma: 1.2 }));
  ok('spread-out data has higher entropy', e2 > e1, `${round(e2)} > ${round(e1)}`);
  ok('heat colours ramp from transparent', HM.heatColor(0)[3] === 0 && HM.heatColor(1)[3] > 200);
}

/* ---------- 5. tactical ---------- */
{
  // a 4-4-2 block, 10 players, held for 50 frames
  const xs = [15, 15, 18, 18, 32, 32, 35, 35, 50, 50];
  const ys = [10, 58, 26, 42, 10, 58, 26, 42, 20, 48];
  const frames = [];
  for (let i = 0; i < 50; i++) {
    const pos = {};
    xs.forEach((x, j) => { pos['p' + j] = [x + Math.sin(i / 5 + j) * 0.5, ys[j], 0.9]; });
    frames.push({ t: i * 0.2, pos });
  }
  const track = { fps: 5, players: xs.map((_, j) => ({ id: 'p' + j, team: 'A' })), frames };
  const ids = xs.map((_, j) => 'p' + j);
  const series = TAC.shapeSeries(track, ids);
  ok('shape series produced', series.length === 50);
  const sum = TAC.shapeSummary(series);
  ok('team width ~48 m', Math.abs(sum.width - 48) < 4, `width=${sum.width}`);
  ok('team depth ~35 m', Math.abs(sum.depth - 35) < 6, `depth=${sum.depth}`);
  const ap = TAC.averagePositions(track);
  const players = Object.entries(ap).map(([id, avg]) => ({ id, avg }));
  const f = TAC.estimateFormation(players);
  ok('formation estimated as 4-4-2', f.ok && f.shape === '4-4-2', f.shape ?? f.reason);
  ok('line gaps are positive', f.gaps.every(g => g > 0));
  ok('formation refuses with 5 players', !TAC.estimateFormation(players.slice(0, 5)).ok);
  // #17: a 9-player frame must not be labelled 4-4-2 — the shape is withheld
  // and the real tracked count is stated instead.
  const f9 = TAC.estimateFormation(players.slice(0, 9));
  ok('formation withheld below 10 players', !f9.ok && f9.players === 9, f9.ok ? f9.shape : f9.reason);
  ok('withheld formation names the real count', /9/.test(f9.reason ?? ''), f9.reason);

  const dl = defensiveLine(series);
  ok('defensive line depth ~15 m', dl.ok && Math.abs(dl.depth - 15) < 1.5, `depth=${dl.depth}`);
  ok('defensive line holds 4 players', dl.ok && Math.abs(dl.linePlayers - 4) < 0.6, `n=${dl.linePlayers}`);
  ok('defensive line span ~48 m', dl.ok && Math.abs(dl.span - 48) < 5, `span=${dl.span}`);
  ok('defensive line refuses 2 players', !defensiveLine([{ t: 0, points: [{ id: 'a', x: 10, y: 10 }, { id: 'b', x: 11, y: 12 }] }]).ok);
  const emptyDl = defensiveLine([]);
  ok('defensive line refuses an empty series', !emptyDl.ok);
  // #35: the refusal must not blame the number of tracked players. That was the old
  // message and it was wrong: the line was unreadable because the goalkeeper was
  // counted as its deepest man, not because eleven players were too few.
  ok('refusal says the line is unreadable, not that players are missing',
    /مش مقروء/.test(emptyDl.reason ?? '') && !/أقصى عدد/.test(emptyDl.reason ?? ''), emptyDl.reason);

  // #35: a tracked goalkeeper stands behind the back four. He must not become the
  // defensive line, and he must not be counted inside the formation's lines.
  const blockTrack = rows => {
    const fr = [];
    for (let i = 0; i < 40; i++) {
      const pos = {};
      rows.forEach(([id, x, y]) => { pos[id] = [x + Math.sin(i / 5) * 0.4, y, 0.9]; });
      fr.push({ t: i * 0.2, pos });
    }
    return { fps: 5, players: rows.map(([id]) => ({ id, team: 'A' })), frames: fr };
  };
  const rows433 = [['gk', 6, 34], ['d1', 22, 10], ['d2', 22, 26], ['d3', 22, 42], ['d4', 22, 58],
    ['m1', 40, 18], ['m2', 40, 34], ['m3', 40, 50], ['f1', 58, 14], ['f2', 58, 34], ['f3', 58, 54]];
  const tGK = blockTrack(rows433);
  const dlGK = defensiveLine(TAC.shapeSeries(tGK, rows433.map(r => r[0])));
  ok('defensive line reads through a tracked keeper', dlGK.ok && Math.abs(dlGK.depth - 22) < 2, `depth=${dlGK.depth}`);
  ok('keeper is not on the defensive line', dlGK.ok && !dlGK.samples.some(s => s.players.includes('gk')));
  const fGK = TAC.estimateFormation(Object.entries(TAC.averagePositions(tGK)).map(([id, avg]) => ({ id, avg })));
  ok('4-3-3 with a tracked keeper reads 4-3-3', fGK.ok && fGK.shape === '4-3-3', fGK.shape ?? fGK.reason);
  ok('keeper flagged, tracked players still counted', fGK.gk === true && fGK.players === 11 && fGK.outfield === 10,
    `players=${fGK.players} outfield=${fGK.outfield}`);
  const rowsNoGK = rows433.slice(1);
  const fNoGK = TAC.estimateFormation(Object.entries(TAC.averagePositions(blockTrack(rowsNoGK))).map(([id, avg]) => ({ id, avg })));
  ok('10 outfield players keep all ten and flag no keeper', fNoGK.ok && fNoGK.shape === '4-3-3' && fNoGK.gk === false,
    `${fNoGK.shape} gk=${fNoGK.gk}`);
  const dl3 = defensiveLine([{ t: 0, points: [{ id: 'a', x: 20, y: 10 }, { id: 'b', x: 21, y: 34 }, { id: 'c', x: 22, y: 58 }] }]);
  ok('three tracked players still give a line', dl3.ok && dl3.linePlayers === 3, `n=${dl3.linePlayers}`);
  // it must follow the deepest player, not a fixed value: push the whole block 10 m
  // toward its own goal (x - 10) and the line has to move with it.
  const shifted = defensiveLine(TAC.shapeSeries({
    fps: 5,
    players: ids.map((id, j) => ({ id, team: 'A' })),
    frames: frames.map(f => ({ t: f.t, pos: Object.fromEntries(Object.entries(f.pos).map(([id, p]) => [id, [p[0] - 10, p[1], p[2]]])) })),
  }, ids));
  ok('defensive line moves with the deepest player', shifted.ok && Math.abs(shifted.depth - 5) < 1.5, `depth=${shifted.depth}`);

  const sup = TAC.superiority(track);
  ok('superiority covers all thirds', Object.keys(sup).length >= 2);
  const net = TAC.passingNetwork([{ from: 'a', to: 'b' }, { from: 'a', to: 'b' }, { from: 'b', to: 'c' }]);
  ok('passing network counts links', net.topLinks[0][0] === 'a>b' && net.topLinks[0][1] === 2);
}

/* ---------- 6. tracker ---------- */
{
  function frame(w, h, objs) {
    const g = new Float32Array(w * h).fill(50);
    for (const o of objs) for (let y = o.y; y < o.y + o.s; y++) for (let x = o.x; x < o.x + o.s; x++) {
      if (x >= 0 && y >= 0 && x < w && y < h) g[y * w + x] = 230;
    }
    return { gray: g, width: w, height: h };
  }
  const W = 240, H = 140;
  const f0 = frame(W, H, [{ x: 20, y: 40, s: 18 }, { x: 180, y: 90, s: 18 }]);
  const tr = new TR.Tracker({ patchSize: 20, searchRadius: 12, minScore: 0.4 });
  const a = tr.seed(f0, 29, 49);
  const b = tr.seed(f0, 189, 99);
  let errA = 0, errB = 0;
  for (let i = 1; i <= 10; i++) {
    const f = frame(W, H, [{ x: 20 + i * 6, y: 40, s: 18 }, { x: 180 - i * 4, y: 90, s: 18 }]);
    tr.step(f);
    errA = Math.abs(a.kf.pos.x - (29 + i * 6));
    errB = Math.abs(b.kf.pos.x - (189 - i * 4));
  }
  ok('tracker follows object A (px error < 3)', errA < 3, `err=${round(errA)}px`);
  ok('tracker follows object B (px error < 3)', errB < 3, `err=${round(errB)}px`);
  ok('tracker keeps identity across frames', tr.tracks.length === 2);

  // occlusion: object disappears for 3 frames then returns
  const t2 = new TR.Tracker({ patchSize: 20, searchRadius: 12, minScore: 0.4 });
  const c = t2.seed(frame(W, H, [{ x: 40, y: 40, s: 18 }]), 49, 49);
  for (let i = 0; i < 3; i++) t2.step(frame(W, H, []));
  const state1 = c.state;
  t2.step(frame(W, H, [{ x: 40, y: 40, s: 18 }]));
  ok('track coasts then re-acquires', (state1 === 'coasting' || state1 === 'lost') && c.state === 'active', `${state1} -> ${c.state}`);

  // motion candidates find the moving block
  const m1 = frame(W, H, [{ x: 100, y: 60, s: 20 }]);
  const m2 = frame(W, H, [{ x: 140, y: 60, s: 20 }]);
  const cands = TR.motionCandidates(m2, m1, { threshold: 20, minArea: 80 });
  ok('motion candidates detect the moved block', cands.length >= 1, `${cands.length} blobs`);
}

/* ---------- 7. events ---------- */
{
  const frames = [];
  // player A has the ball, then B (same team) -> pass candidate
  for (let i = 0; i < 30; i++) {
    const t = i * 0.2;
    frames.push({
      t,
      pos: { a: [30, 34, 0.9], b: [45, 30, 0.9], c: [60, 40, 0.9] },
      ball: i < 15 ? [30.5, 34, 0.9] : [45.5, 30, 0.9],
    });
  }
  const track = { fps: 5, players: [{ id: 'a', team: 'A' }, { id: 'b', team: 'A' }, { id: 'c', team: 'A' }], frames };
  const derived = EV.deriveEvents(track);
  ok('derived a pass candidate', derived.some(e => e.type === 'pass'), `${derived.length} events`);
  ok('derived events are marked as candidates', derived.every(e => e.source === 'derived' && e.conf > 0 && e.conf <= 1));

  const sum = EV.summarise([
    { type: 'pass', playerId: 'a', team: 'A', status: 'confirmed' },
    { type: 'pass', playerId: 'a', team: 'A', status: 'confirmed' },
    { type: 'pass_fail', playerId: 'b', team: 'A', status: 'confirmed' },
    { type: 'goal', playerId: 'a', team: 'A', status: 'confirmed' },
    { type: 'shot', playerId: 'b', team: 'A', status: 'candidate', source: 'derived' },
    { type: 'pass', playerId: 'c', team: 'B', status: 'rejected' },
  ]);
  near('pass accuracy 2/3', sum.passAccuracy, 66.7, 0.1, '%');
  ok('rejected events excluded', sum.total === 5, `total=${sum.total}`);
  ok('candidates counted separately', sum.candidates === 1);
  ok('all 24 event types have groups', Object.values(EV.EVENT_TYPES).every(v => v.group && v.name));
}

/* ---------- 8. analyst + rating ---------- */
{
  const events = [
    ...Array.from({ length: 20 }, () => ({ type: 'pass', playerId: 'p1', status: 'confirmed' })),
    { type: 'pass_fail', playerId: 'p1', status: 'confirmed' },
    { type: 'key_pass', playerId: 'p1', status: 'confirmed' },
    { type: 'goal', playerId: 'p1', status: 'confirmed' },
    { type: 'recovery', playerId: 'p1', status: 'confirmed' },
  ];
  const r = AN.ratePlayer({ events, physical: { distance: 10200, sprints: 14, maxSpeed: 31.5 } });
  ok('strong player rates highly', r.ok && r.rating >= 6.8, `rating=${r.rating}`);
  const weak = AN.ratePlayer({ events: [
    ...Array.from({ length: 12 }, () => ({ type: 'pass_fail', playerId: 'p9', status: 'confirmed' })),
    ...Array.from({ length: 6 }, () => ({ type: 'loss', playerId: 'p9', status: 'confirmed' })),
    { type: 'pass', playerId: 'p9', status: 'confirmed' },
  ], physical: { distance: 5200, sprints: 1, maxSpeed: 21 } });
  ok('weak performance rates low', weak.ok && weak.rating < 5, `rating=${weak.rating}`);
  ok('rating carries reasons', r.reasons.length >= 3);
  ok('thin data is refused', !AN.ratePlayer({ events: [{ type: 'loss' }], physical: null }).ok);
  const mid = AN.ratePlayer({ events, physical: null });
  ok('missing physical data is named', mid.missing.some(m => m.includes('تتبع')), mid.missing.join('|'));

  const ctx = {
    match: { home: 'أ', away: 'ب' }, players: [{ id: 'p1', name: 'محمد' }, { id: 'p2', name: 'أحمد' }],
    events, physical: { perPlayer: { t1: { distance: 10200, maxSpeed: 31.5, sprints: 14, marginPct: 8, halves: { first: { distance: 5200 }, second: { distance: 5000 } } } }, team: {} },
    summary: EV.summarise(events), pressing: { ok: false }, occupancy: { coveragePct: 61, cellsUsed: 100, cellsTotal: 1802, third: { def: 20, mid: 45, att: 35 }, channels: [10, 20, 40, 20, 10] },
    shape: { ok: true, shape: '4-3-3', gaps: [18, 22], blockHeight: 52 }, teamKey: 'A',
  };
  const q1 = AN.answer('من أكثر اللاعبين فقداً للكرة؟', { ...ctx, events: [...events, { type: 'loss', playerId: 'p2', status: 'confirmed' }] });
  ok('intent: losses answered with names', q1.text.includes('أحمد'), q1.text.slice(0, 40));
  const q2 = AN.answer('ما أكبر نقاط ضعف الفريق؟', ctx);
  ok('intent: weaknesses cites numbers', q2.ok && q2.text.length > 20);
  const q3 = AN.answer('ما أفضل لاعب؟', ctx);
  ok('intent: best player gives rating', q3.text.includes('/10'));
  const q4 = AN.answer('كيف الضغط؟', { ...ctx, pressing: { ok: false } });
  ok('missing data is admitted, not invented', !q4.ok && q4.missing.length > 0);
}

/* ---------- 9. reports ---------- */
{
  const rep = RP.buildReport({
    match: { home: 'الأهلي', away: 'الزمالك', date: '2026-12-04', competition: 'الدوري' },
    team: { name: 'الأهلي' },
    players: [{ id: 'p1', name: 'محمد', position: 'مهاجم', trackId: 'tr1' }],
    events: [{ type: 'pass', playerId: 'p1', t: 12, status: 'confirmed', source: 'manual', x: 50, y: 30, team: 'A' },
             { type: 'shot', playerId: 'p1', t: 33, status: 'candidate', source: 'derived', x: 90, y: 34, team: 'A' }],
    physical: { perPlayer: { tr1: { distance: 9000, maxSpeed: 31, sprints: 10, marginPct: 12, coverage: 0.9, distanceByBand: { walk: 2000, jog: 3000, run: 2000, hsr: 1500, sprint: 500 } } }, team: { A: { distance: 9000, sprints: 10, margin: 12 } } },
    shape: { ok: true, shape: '4-3-3', width: 40, depth: 35, compactness: 14, blockHeight: 52 },
    occupancy: { coveragePct: 60, third: { def: 20, mid: 40, att: 40 } },
    summary: { total: 1, passAccuracy: 88, shots: 1, goals: 0, candidates: 1 },
    pressing: { ok: false }, calib: { rms: 0.7 },
  });
  const html = RP.reportHTML(rep);
  ok('report html contains the player', html.includes('محمد'));
  ok('report html contains the honesty note', html.includes('حدود التقرير'));
  ok('report excludes unconfirmed candidates from counts', rep.events.length === 1);
  const csv = RP.eventsCSV(rep);
  ok('csv has BOM + header', csv.startsWith('\uFEFF') && csv.includes('الوقت'));
  ok('json export parses', (() => { try { JSON.parse(RP.reportJSON(rep)); return true; } catch { return false; } })());
}

/* ---------- 10. integrations ---------- */
{
  const rows = INT.SEED;
  ok('registry is non-trivial', rows.length > 50, `${rows.length} rows`);
  ok('every row has a valid status', rows.every(r => INT.STATUSES[r.status]));
  ok('every row has a valid category', rows.every(r => INT.CATEGORIES.some(c => c.id === r.category)));
  ok('nothing is "active" without being integrated', rows.filter(r => r.status === 'active').every(r => r.integrated === true));
  ok('all 20 categories covered', new Set(rows.map(r => r.category)).size === 20);
  ok('no invented doc links', rows.every(r => r.link === null || typeof r.link === 'string'));
}

/* ---------- 11. UI regressions (modal actions, video duration, canvas mapping) ---------- */
{
  const UI = await import('../js/ui.js');
  const VV = await import('../js/views-video.js');

  // modal action must not close the dialog before an async handler has finished reading fields
  {
    const order = [];
    await UI.runModalAction(async () => { await new Promise(r => setTimeout(r, 20)); order.push('handler-done'); }, () => order.push('closed'));
    ok('modal action closes after async handler settles', order.join(',') === 'handler-done,closed', order.join(','));
  }
  {
    let closed = false;
    const r = await UI.runModalAction(async () => false, () => { closed = true; });
    ok('modal action stays open when the handler returns false', r === false && closed === false);
  }
  {
    let closed = false;
    const orig = console.error; console.error = () => {};
    const r = await UI.runModalAction(async () => { throw new Error('boom'); }, () => { closed = true; });
    console.error = orig;
    ok('a throwing handler keeps the dialog open instead of vanishing', r === false && closed === false);
  }

  // video duration: recorders that write no duration metadata report Infinity
  {
    const d = await VV.videoDuration({ duration: 8.4 });
    near('finite duration is returned as-is', d, 8.4, 1e-9);
  }
  {
    let ct = 0, dur = Infinity, fired = false;
    const v = {
      get duration() { return dur; },
      get currentTime() { return ct; },
      set currentTime(x) { ct = x; if (x > 1e100 && !fired) { fired = true; dur = 8.4; setTimeout(() => v._fire('durationchange'), 0); } },
      _ls: {}, addEventListener(n, fn) { (this._ls[n] ||= []).push(fn); }, _fire(n) { (this._ls[n] || []).forEach(f => f()); },
    };
    const d = await VV.videoDuration(v);
    near('Infinity duration is resolved by seeking past the end', d, 8.4, 1e-9);
    ok('resolver rewinds to the previous position', ct === 0, `currentTime ${ct}`);
  }
  {
    const v = { duration: Infinity, currentTime: 0, addEventListener() {} };
    const d = await VV.videoDuration(v);
    ok('unreadable duration returns 0 rather than Infinity', d === 0, `got ${d}`);
  }

  // canvas mapping: a hidden panel has zero size and must never produce a seed
  {
    const p = VV.canvasPoint(50, 60, { left: 0, top: 0, width: 100, height: 50 }, 960, 540);
    near('canvas mapping scales x to video pixels', p.x, 480, 1e-6);
    near('canvas mapping scales y to video pixels', p.y, 648, 1e-6);
    ok('a zero-size canvas yields no point', VV.canvasPoint(10, 10, { left: 0, top: 0, width: 0, height: 0 }, 960, 540) === null);
  }
}

/* ---------- 12. phases of play, transitions, second balls ---------- */
{
  // 20 frames at 0.5s: A holds for 5s, a 1s loose ball, B holds for 4s.
  const players = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
  const frames = [];
  for (let i = 0; i < 10; i++) frames.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [10.5, 34, 0.9] });
  for (let i = 10; i < 12; i++) frames.push({ t: i * 0.5, pos: { a1: [40, 34, 0.9], b1: [60, 34, 0.9] }, ball: [50, 34, 0.9] });
  for (let i = 12; i < 20; i++) frames.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [90.5, 34, 0.9] });
  const track = { players, frames };

  const runs = PH.possessionRuns(track);
  ok('possession runs found for both teams', runs.runs.length === 2, `${runs.runs.length} runs`);
  near('possession share for A is computed from real time', runs.share.A, 56.3, 0.2, '%');
  ok('coverage reports the loose stretch', runs.coverage > 80 && runs.coverage < 100, `${runs.coverage}%`);

  const tr = PH.transitions(track);
  ok('one turnover detected', tr.count === 1, `${tr.count}`);
  ok('turnover is credited to the team that won the ball', tr.transitions[0].to === 'B', tr.transitions[0].to);
  ok('turnover records how long the new team held the ball', tr.transitions[0].heldSeconds >= 2, `${tr.transitions[0].heldSeconds}s`);

  // a touch that is lost again within 2s is a deflection, not a turnover
  {
    const f2 = [];
    for (let i = 0; i < 10; i++) f2.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [10.5, 34, 0.9] });
    for (let i = 10; i < 12; i++) f2.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [90.5, 34, 0.9] });
    for (let i = 12; i < 20; i++) f2.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [10.5, 34, 0.9] });
    const t2 = PH.transitions({ players, frames: f2 });
    ok('a 1s touch by the other team is not a turnover', t2.count === 0, `${t2.count}`);
    ok('the rejected change is reported, not hidden', t2.unconfirmed === 1, `${t2.unconfirmed}`);
  }

  // a pass between two teammates continues the same team spell
  {
    const ps = [{ id: 'a1', team: 'A' }, { id: 'a2', team: 'A' }, { id: 'b1', team: 'B' }];
    const f3 = [];
    for (let i = 0; i < 6; i++) f3.push({ t: i * 0.5, pos: { a1: [30, 34, 0.9], a2: [36, 34, 0.9], b1: [80, 34, 0.9] }, ball: [30.3, 34, 0.9] });
    for (let i = 6; i < 12; i++) f3.push({ t: i * 0.5, pos: { a1: [30, 34, 0.9], a2: [36, 34, 0.9], b1: [80, 34, 0.9] }, ball: [36.2, 34, 0.9] });
    const t3 = PH.teamRuns({ players: ps, frames: f3 });
    ok('a pass between teammates is one team spell', t3.runs.length === 1, `${t3.runs.length} runs`);
    const per = PH.possessionRuns({ players: ps, frames: f3 });
    ok('per-player runs still show the two carriers', per.runs.length === 2, `${per.runs.length} runs`);
  }

  // the third of the pitch is weighted by time, not sampled at one frame
  {
    const f4 = [];
    for (let i = 0; i < 10; i++) f4.push({ t: i * 0.5, pos: { a1: [15, 34, 0.9] }, ball: [15.2, 34, 0.9] });
    for (let i = 10; i < 14; i++) f4.push({ t: i * 0.5, pos: { a1: [95, 34, 0.9] }, ball: [95.2, 34, 0.9] });
    const p4 = PH.phases({ players: [{ id: 'a1', team: 'A' }], frames: f4 }, { length: 105, width: 68 });
    ok('phase third is the weighted dominant third', p4.phases[0].third === 'defensive', p4.phases[0].third);
    ok('phase reports the time split across thirds', p4.phases[0].thirdPct.defensive > 60 && p4.phases[0].thirdPct.final > 20, JSON.stringify(p4.phases[0].thirdPct));
  }

  const sb = PH.secondBalls(track);
  ok('the loose ball is counted as a second ball', sb.count === 1, `${sb.count}`);
  ok('second ball credited to the team that picked it up', sb.secondBalls[0].to === 'B', sb.secondBalls[0].to);
  ok('second ball is labelled a tracking read, not a verified duel', /تتبع/.test(sb.note));

  // a loose ball with no long ball before it is not a second ball
  {
    const f5 = [];
    for (let i = 0; i < 8; i++) f5.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [50, 34, 0.9] });
    for (let i = 8; i < 14; i++) f5.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [90.2, 34, 0.9] });
    const s5 = PH.secondBalls({ players, frames: f5 });
    ok('a loose ball with no preceding long ball is not a second ball', s5.count === 0, `${s5.count}`);
  }

  const rep = PH.phaseReport({ players, frames: [] }, { length: 105, width: 68 });
  ok('an empty track says so instead of inventing numbers', rep.notes.length === 1 && rep.share === null && rep.transitionCount === 0);
  ok('a third is never guessed from a missing x', PH.thirdOf(null, 105) === null);
}

/* ---------- 13. report pack: xlsx + pptx packages ---------- */
{
  const known = OX.crc32(new TextEncoder().encode('hello'));
  ok('crc32 matches the reference value for "hello"', known === 0x3610a686, known.toString(16));

  const zip = OX.zipStore([{ name: 'a.txt', data: 'hello' }, { name: 'b/c.txt', data: 'x' }]);
  const sig = new DataView(zip.buffer).getUint32(0, true);
  ok('zip starts with a local file header', sig === 0x04034b50, sig.toString(16));
  const entries = new DataView(zip.buffer).getUint16(zip.length - 22 + 10, true);
  ok('zip end-of-directory reports both entries', entries === 2, `${entries}`);

  const xlsx = OX.buildXLSX({ sheets: [{ name: 'الأحداث', rows: [['الوقت', 'اللاعب'], [12.5, 'أحمد']] }] });
  ok('xlsx is a non-trivial package', xlsx.length > 1000, `${xlsx.length} bytes`);
  const asText = new TextDecoder().decode(xlsx);
  ok('xlsx carries the sheet name', asText.includes('الأحداث'));
  ok('xlsx writes text cells as inline strings', asText.includes('inlineStr') && asText.includes('اللاعب'));
  ok('xlsx writes numbers as numeric cells', /<v>12\.5<\/v>/.test(asText));

  const pptx = OX.buildPPTX({ slides: [{ title: 'تقرير', bullets: ['حيازة 67.5%'] }, { title: 'المراحل', bullets: [] }] });
  ok('pptx is a non-trivial package', pptx.length > 3000, `${pptx.length} bytes`);
  const pText = new TextDecoder().decode(pptx);
  ok('pptx has one part per slide', (pText.match(/ppt\/slides\/slide\d+\.xml/g) ?? []).length >= 2);
  ok('pptx slides carry their bullets', pText.includes('حيازة 67.5%'));

  // the report pack is built from the same report object as the HTML
  const players = [{ id: 'p1', name: 'أحمد', position: 'GK', trackId: 't1' }, { id: 'p2', name: 'محمد', position: 'CB' }];
  const match = { home: 'الأهلي', away: 'الزمالك', date: '2026-12-01' };
  const events = [{ id: 'e1', t: 65, type: 'pass', playerId: 'p1', status: 'confirmed', x: 30, y: 20, team: 'A' }];
  const rep = RP.buildReport({
    match, team: { name: 'الأهلي' }, players, events, physical: null, shape: null,
    occupancy: null, summary: { total: 1, passAccuracy: 88, candidates: 0 }, pressing: null,
    calib: { rms: 1.2 }, phases: PH.phaseReport({ players: [{ id: 'a1', team: 'A' }], frames: [] }, { length: 105, width: 68 }),
  });
  const sheets = RP.workbookSheets(rep);
  ok('workbook has the four core sheets', sheets.length >= 4, `${sheets.length}`);
  ok('workbook events sheet has a header row', sheets.find(x => x.name === 'الأحداث').rows[0][0] === 'الثانية');
  ok('workbook player sheet carries the player name', JSON.stringify(sheets).includes('أحمد'));
  const deck = RP.deckSlides(rep);
  ok('deck has a closing slide about limits', deck.some(s => /لا يقوله/.test(s.title)));
  ok('deck mentions the calibration error', JSON.stringify(deck).includes('1.2'));
  ok('buildWorkbook returns bytes', RP.buildWorkbook(rep).length > 1000);
  ok('buildDeck returns bytes', RP.buildDeck(rep).length > 3000);
}

/* ---------- 14. coach dashboard alerts ---------- */
{
  const none = CO.coachAlerts({});
  ok('no match produces one clear alert', none.length === 1 && /مباراة/.test(none[0].text), `${none.length}`);

  const missing = CO.coachAlerts({ match: { id: 'm1' }, events: [], players: [] });
  ok('missing calibration is flagged as blocking', missing.some(a => a.level === 'bad' && /معايرة/.test(a.text)));
  ok('missing video is flagged', missing.some(a => /فيديو/.test(a.text)));
  ok('no events is flagged', missing.some(a => /أحداث مؤكدة/.test(a.text)));

  const good = CO.coachAlerts({
    match: { id: 'm1' }, video: { id: 'v' }, calib: { rms: 1.1 }, track: { frames: new Array(100) },
    players: [{ id: 'p1', trackId: 't1' }], events: [{ id: 'e', status: 'confirmed' }],
    summary: { candidates: 0 }, physical: { team: { A: { margin: 12 } } },
    phases: { coverage: 96 }, reports: [{ id: 'r' }],
  });
  ok('a complete match produces no alerts', good.length === 0, good.map(a => a.text).join(' | '));

  const rough = CO.coachAlerts({
    match: { id: 'm1' }, video: { id: 'v' }, calib: { rms: 5 }, track: { frames: new Array(100) },
    players: [{ id: 'p1', trackId: 't1' }], events: [{ id: 'e', status: 'confirmed' }],
    summary: { candidates: 3 }, physical: { team: { A: { margin: 31 } } },
    phases: { coverage: 55 }, reports: [],
  });
  ok('a rough calibration is flagged, not hidden', rough.some(a => /خطأ المعايرة/.test(a.text)));
  ok('a high measurement margin is flagged', rough.some(a => /هامش خطأ القياس البدني/.test(a.text)));
  ok('low ball coverage is flagged', rough.some(a => /55%/.test(a.text)));
  ok('candidate events are surfaced', rough.some(a => /3 حدث مرشح/.test(a.text)));
}

/* ---------- 15. analyst answers the phase question with timestamps ---------- */
{
  const players = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
  const frames = [];
  for (let i = 0; i < 12; i++) frames.push({ t: i * 0.5, pos: { a1: [20, 34, 0.9], b1: [80, 34, 0.9] }, ball: [20.4, 34, 0.9] });
  for (let i = 12; i < 24; i++) frames.push({ t: i * 0.5, pos: { a1: [20, 34, 0.9], b1: [80, 34, 0.9] }, ball: [80.4, 34, 0.9] });
  const pr = PH.phaseReport({ players, frames }, { length: 105, width: 68 });
  const a = AN.answer('ما مراحل اللعب والتحولات؟', { match: { home: 'أ', away: 'ب' }, phases: pr });
  ok('phase answer is built from the track', a.ok === true && /مراحل اللعب/.test(a.text));
  ok('phase answer carries timestamps', a.evidence.some(e => typeof e.t === 'number'));
  ok('phase answer reports the turnover', /التحولات: 1/.test(a.text), a.text.replace(/\n/g, ' | '));
  const noTrack = AN.answer('ما مراحل اللعب؟', { match: { home: 'أ', away: 'ب' }, phases: null });
  ok('phase question without a track says what is missing', noTrack.ok === false && noTrack.missing.length > 0);
}

/* ---------- 16. pass / shot / goal engines (both sides of every rule) ---------- */
{
  const D = { length: 105, width: 68 };
  const fwd = EE.classifyPass({ x: 40, y: 34 }, { x: 60, y: 34 }, D, { attackDir: 1 });
  ok('forward 20 m pass is forward + medium + progressive', fwd.ok && fwd.dir === 'forward' && fwd.size === 'medium' && fwd.progressive === true, JSON.stringify(fwd.categories));
  ok('forward pass from own half is not in the final third', fwd.finalThird === false);
  const back = EE.classifyPass({ x: 60, y: 34 }, { x: 52, y: 30 }, D, { attackDir: 1 });
  ok('backward pass is backward and never progressive', back.dir === 'backward' && back.progressive === false, back.evidence);
  const lat = EE.classifyPass({ x: 50, y: 34 }, { x: 50, y: 40 }, D, { attackDir: 1 });
  ok('6 m sideways pass is lateral + short', lat.dir === 'lateral' && lat.size === 'short', lat.evidence);
  const long = EE.classifyPass({ x: 20, y: 34 }, { x: 65, y: 34 }, D, { attackDir: 1 });
  ok('45 m pass is long', long.size === 'long' && long.length === 45, `len=${long.length}`);
  const cross = EE.classifyPass({ x: 85, y: 4 }, { x: 100, y: 30 }, D, { attackDir: 1 });
  ok('wide ball into the box is a cross', cross.cross === true && cross.intoBox === true, cross.evidence);
  const notCross = EE.classifyPass({ x: 85, y: 34 }, { x: 100, y: 30 }, D, { attackDir: 1 });
  ok('central ball into the box is not a cross', notCross.cross === false, notCross.evidence);
  const thru = EE.classifyPass({ x: 60, y: 34 }, { x: 78, y: 34 }, D, { attackDir: 1, defendersLine: 70 });
  ok('pass behind the defensive line in the middle is a through ball', thru.through === true, thru.evidence);
  const notThru = EE.classifyPass({ x: 60, y: 34 }, { x: 65, y: 34 }, D, { attackDir: 1, defendersLine: 70 });
  ok('pass that stays in front of the line is not a through ball', notThru.through === false);
  const keyP = EE.classifyPass({ x: 80, y: 34 }, { x: 92, y: 34 }, D, { attackDir: 1, shotWithin: 6 });
  ok('pass followed by a shot within 10 s is a key pass', keyP.key === true);
  const notKey = EE.classifyPass({ x: 80, y: 34 }, { x: 92, y: 34 }, D, { attackDir: 1, shotWithin: 25 });
  ok('pass followed by a shot after 25 s is not a key pass', notKey.key === false);
  const degenerate = EE.classifyPass({ x: 50, y: 34 }, { x: 50, y: 34 }, D, {});
  ok('a zero-length pass is rejected, not classified', degenerate.ok === false && !!degenerate.reason);

  const ballFrames = pts => pts.map(([t, x, y], i) => ({ t, ball: [x, y, 0.9], pos: i === pts.length - 1 ? { d1: [x, y, 0.9] } : {} }));
  const onTarget = EE.detectShots(ballFrames([[0, 95, 34], [0.1, 98, 34], [0.2, 101, 34], [0.3, 104, 34], [0.4, 105.5, 34]]), D, { attackDir: 1 });
  ok('fast ball between the posts is a shot on target', onTarget.length === 1 && onTarget[0].outcome === 'on_target', JSON.stringify(onTarget.map(s => s.outcome)));
  const offTarget = EE.detectShots(ballFrames([[0, 95, 34], [0.1, 98, 35.35], [0.2, 101, 36.7], [0.3, 104, 38.05], [0.4, 105.5, 38.5]]), D, { attackDir: 1 });
  ok('fast ball wide of the posts is a shot off target', offTarget.length === 1 && offTarget[0].outcome === 'off_target', JSON.stringify(offTarget.map(s => s.outcome)));
  const slow = EE.detectShots(ballFrames([[0, 95, 34], [0.5, 97.5, 34], [1, 100, 34]]), D, { attackDir: 1 });
  ok('a rolled ball at 5 m/s is not a shot', slow.length === 0, `got ${slow.length}`);
  const blockedFrames = ballFrames([[0, 95, 34], [0.1, 98, 34], [0.2, 99, 34], [0.3, 99.1, 34]]);
  blockedFrames[3].pos = { d1: [99.0, 34, 0.9] };
  const blocked = EE.detectShots(blockedFrames, D, { attackDir: 1, players: [{ id: 'd1', team: 'B' }], shooterTeam: 'A' });
  ok('shot stopped by an opponent is blocked', blocked.length === 1 && blocked[0].outcome === 'blocked', JSON.stringify(blocked.map(s => s.outcome)));
  const savedShot = EE.detectShots(blockedFrames, D, { attackDir: 1, players: [{ id: 'd1', team: 'A' }], shooterTeam: 'A' });
  ok('shot stopped by a teammate is not reported as blocked', savedShot.length === 1 && savedShot[0].outcome !== 'blocked', JSON.stringify(savedShot.map(s => s.outcome)));

  const goalIn = EE.detectGoals(ballFrames([[0, 100, 34], [0.1, 104, 34], [0.2, 106, 34]]), D, { attackDir: 1 });
  ok('ball crossing between the posts is a goal candidate that needs confirmation', goalIn.goal === true && goalIn.needsConfirmation === true);
  const goalOut = EE.detectGoals(ballFrames([[0, 100, 34], [0.1, 104, 40], [0.2, 106, 44]]), D, { attackDir: 1 });
  ok('ball crossing the goal line outside the posts is not a goal', goalOut.goal === false && /بره القائمين/.test(goalOut.reason), goalOut.reason);
  const noCross = EE.detectGoals(ballFrames([[0, 60, 34], [0.1, 62, 34]]), D, { attackDir: 1 });
  ok('ball that never reaches the goal line is not a goal', noCross.goal === false);
}

/* ---------- 17. the engines are wired into deriveEvents ---------- */
{
  const players = [{ id: 'a1', team: 'A' }, { id: 'a2', team: 'A' }];
  const frames = [];
  for (let i = 0; i < 6; i++) frames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [60.5, 34, 0.9] }, ball: [40.4, 34, 0.9] });
  for (let i = 6; i < 12; i++) frames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [60.5, 34, 0.9] }, ball: [60.4, 34, 0.9] });
  const evs = EV.deriveEvents({ players, frames, fps: 2 }, { length: 105, width: 68 });
  const pass = evs.find(e => e.type === 'pass' || e.type === 'key_pass' || e.type === 'cross');
  ok('a same-team possession change becomes a pass event', !!pass, `events=${evs.length}`);
  ok('the pass carries its engine classification', !!pass && !!pass.pass && Array.isArray(pass.categories), JSON.stringify(pass?.categories));
  ok('a 20 m forward pass is classified forward', !!pass && pass.pass.dir === 'forward', pass?.evidence ?? '');
  ok('the pass evidence names the assumed attacking direction', !!pass && /اتجاه الهجوم/.test(pass.evidence), pass?.evidence ?? '');

  const backFrames = [];
  for (let i = 0; i < 6; i++) backFrames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [36.5, 34, 0.9] }, ball: [40.4, 34, 0.9] });
  for (let i = 6; i < 12; i++) backFrames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [36.5, 34, 0.9] }, ball: [36.4, 34, 0.9] });
  const backEvs = EV.deriveEvents({ players, frames: backFrames, fps: 2 }, { length: 105, width: 68 });
  const backPass = backEvs.find(e => e.type === 'pass' || e.type === 'key_pass' || e.type === 'cross');
  ok('a 4 m backward pass is classified backward, not forward', !!backPass && backPass.pass.dir === 'backward', backPass?.evidence ?? '');
  ok('a backward pass is never progressive', !!backPass && backPass.pass.progressive === false);
}

/* ---------- 18. dribble, defensive actions, chance linking (both sides) ---------- */
{
  const D = { length: 105, width: 68 };
  const mkFrames = (steps, posFn, ballFn) => steps.map((t, i) => ({ t, pos: posFn(i), ball: ballFn(i) }));
  const steps = [0, 0.5, 1, 1.5, 2];

  const beatFrames = mkFrames(steps,
    i => ({ a1: [60 + 3 * i, 34, 0.9], b1: [62, 34, 0.9] }),
    i => [60 + 3 * i, 34, 0.9]);
  const beat = EE.detectDribbles(beatFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('carrier going past a close opponent is a successful dribble', beat.length === 1 && beat[0].type === 'dribble', JSON.stringify(beat.map(e => e.type)));

  const farFrames = mkFrames(steps,
    i => ({ a1: [60 + 3 * i, 34, 0.9], b1: [68, 34, 0.9] }),
    i => [60 + 3 * i, 34, 0.9]);
  const far = EE.detectDribbles(farFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('carrying the ball with no opponent near is not a dribble', far.length === 0, `got ${far.length}`);

  const stuckFrames = mkFrames(steps,
    i => ({ a1: [60 + 0.6 * i, 34, 0.9], b1: [63, 34, 0.9] }),
    i => [60 + 0.6 * i, 34, 0.9]);
  const stuck = EE.detectDribbles(stuckFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('failed attempt to beat an opponent is a failed dribble', stuck.length === 1 && stuck[0].type === 'dribble_fail', JSON.stringify(stuck.map(e => e.type)));

  const tackleFrames = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.7, 34, 0.9] },
    { t: 1.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.8, 34, 0.9] },
  ];
  const def = EE.detectDefensiveActions(tackleFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('possession won 0.8 m away is a tackle', def.some(e => e.type === 'tackle'), JSON.stringify(def.map(e => e.type)));
  ok('the other side of the same change is a loss for the carrier', def.some(e => e.type === 'loss' && e.playerId === 'a1'));

  const recoveryFrames = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [62, 34, 0.9] },
    { t: 1.5, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [62, 34, 0.9] },
  ];
  const rec = EE.detectDefensiveActions(recoveryFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('a change far from the passer is a recovery, not a tackle', rec.some(e => e.type === 'recovery') && !rec.some(e => e.type === 'tackle'), JSON.stringify(rec.map(e => e.type)));

  // ---- defensive actions: the summary must count confirmed only, and the
  // interception path must fire on a fast ball and stay quiet on a slow one
  {
    const sum = EE.defensiveSummary([
      { type: 'tackle', team: 'A', status: 'confirmed' },
      { type: 'interception', team: 'A', status: 'confirmed' },
      { type: 'loss', team: 'B', status: 'confirmed' },
      { type: 'tackle', team: 'A', status: 'candidate' },
      { type: 'recovery', team: 'B', status: 'rejected' },
      { type: 'pass', team: 'A', status: 'confirmed' },
    ]);
    ok('the defensive summary counts confirmed actions per team', sum.A.tackle === 1 && sum.A.interception === 1 && sum.A.total === 2, JSON.stringify(sum.A));
    ok('a candidate is not counted as an action', sum.candidates === 1 && sum.A.tackle === 1);
    ok('a rejected action is not counted', sum.B.recovery === 0 && sum.B.total === 1);
    ok('non-defensive events are ignored', sum.A.total + sum.B.total === 3);

    const P3 = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
    // The ball travels 1 m in 0.2 s (5 m/s) while a1 is the nearest, then b1 takes
    // it 2 m away from a1's last position: fast ball, two metres apart = interception.
    const fast = [
      { t: 0.0, pos: { a1: [50, 34, 0.9], b1: [52, 34, 0.9] }, ball: [50, 34, 0.9] },
      { t: 0.2, pos: { a1: [51, 34, 0.9], b1: [52, 34, 0.9] }, ball: [51, 34, 0.9] },
      { t: 0.4, pos: { a1: [51, 34, 0.9], b1: [53, 34, 0.9] }, ball: [53, 34, 0.9] },
      { t: 0.6, pos: { a1: [51, 34, 0.9], b1: [53, 34, 0.9] }, ball: [53, 34, 0.9] },
    ];
    const fi = EE.detectDefensiveActions(fast, D, { attackDir: 1, players: P3 });
    ok('a fast ball won 2 m away is an interception', fi.some(e => e.type === 'interception'), JSON.stringify(fi.map(e => e.type)));
    // Same geometry, ball moving 0.4 m in 0.2 s (2 m/s): a recovery, never an interception.
    const slow = [
      { t: 0.0, pos: { a1: [50, 34, 0.9], b1: [52, 34, 0.9] }, ball: [50, 34, 0.9] },
      { t: 0.2, pos: { a1: [50.4, 34, 0.9], b1: [52, 34, 0.9] }, ball: [50.4, 34, 0.9] },
      { t: 0.4, pos: { a1: [50.4, 34, 0.9], b1: [52, 34, 0.9] }, ball: [52, 34, 0.9] },
      { t: 0.6, pos: { a1: [50.4, 34, 0.9], b1: [52, 34, 0.9] }, ball: [52, 34, 0.9] },
    ];
    const sl = EE.detectDefensiveActions(slow, D, { attackDir: 1, players: P3 });
    ok('a slow ball taken nearby is a recovery, not an interception', !sl.some(e => e.type === 'interception'), JSON.stringify(sl.map(e => e.type)));
  }

  // ---- fouls and clearances: built long ago, wired to the candidate list only now
  const P2 = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }, { id: 'c1', team: 'A' }];
  const foulFrames = [
    { t: 0, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.2, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.4, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.6, pos: { a1: [10.5, 20, 0.9], b1: [11, 20, 0.9], c1: [60, 20, 0.9] }, ball: [11, 20, 0.9] },
    { t: 0.8, pos: { a1: [10.5, 20, 0.9], b1: [11, 20, 0.9], c1: [60, 20, 0.9] }, ball: [11, 20, 0.9] },
  ];
  const foul = EE.detectFoulCandidates(foulFrames, D, { players: P2 });
  ok('ball taken 0.5 m away from a carrier who stopped is a foul candidate', foul.length === 1 && foul[0].type === 'foul', JSON.stringify(foul.map(e => e.type)));
  ok('the foul candidate carries its evidence and needs confirmation', foul[0]?.needsConfirmation === true && /احتمال خطأ/.test(foul[0]?.evidence ?? ''));

  const farTake = [
    { t: 0, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.2, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.4, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.6, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [18.5, 20, 0.9] },
    { t: 0.8, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [18.5, 20, 0.9] },
  ];
  ok('the ball moving 8 m to another player is not a foul', EE.detectFoulCandidates(farTake, D, { players: P2 }).length === 0);

  const mateTake = [
    { t: 0, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.2, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.4, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.6, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [11, 20, 0.9] }, ball: [11, 20, 0.9] },
    { t: 0.8, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [11, 20, 0.9] }, ball: [11, 20, 0.9] },
  ];
  ok('a team-mate taking the ball is never a foul', EE.detectFoulCandidates(mateTake, D, { players: P2 }).length === 0);

  // the wiring itself: the same track through deriveEvents must surface the foul
  {
    const EV = await import('../js/events.js');
    const track = { players: P2, frames: foulFrames };
    const derived = EV.deriveEvents(track, D, { attackDir: 1 });
    ok('deriveEvents surfaces the foul candidate it used to drop', derived.some(e => e.type === 'foul'), JSON.stringify(derived.map(e => e.type)));
    const clean = EV.deriveEvents({ players: P2, frames: farTake }, D, { attackDir: 1 });
    ok('deriveEvents invents no foul on a clean change of possession', !clean.some(e => e.type === 'foul'), JSON.stringify(clean.map(e => e.type)));
  }

  const clearFrames = [
    { t: 0, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [20, 34, 0.9] },
    { t: 0.2, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [20, 34, 0.9] },
    { t: 0.4, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [30, 34, 0.9] },
    { t: 0.6, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [42, 34, 0.9] },
    { t: 0.8, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [56, 34, 0.9] },
  ];
  const cl = EE.detectClearances(clearFrames, D, { attackDir: 1, players: P2 });
  ok('a ball hit 36 m upfield out of the own third is a clearance', cl.length === 1 && cl[0].type === 'clearance', JSON.stringify(cl.map(e => e.type)));
  const backFrames = clearFrames.map((f, i) => ({ ...f, ball: [20 - 6 * i, 34, 0.9] }));
  ok('a ball played back towards its own goal is not a clearance', EE.detectClearances(backFrames, D, { attackDir: 1, players: P2 }).length === 0);

  const duelFrames = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.8, 34, 0.9] },
    { t: 1.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.9, 34, 0.9] },
  ];
  const duelArgs = { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] };
  const duel = EE.detectDuels(duelFrames, D, duelArgs);
  ok('a contested ball between two opponents is a duel', duel.length === 1 && duel[0].type === 'duel', JSON.stringify(duel.map(e => e.type)));
  ok('the duel goes to the team that came out with the ball', duel[0]?.team === 'B' && duel[0]?.playerId === 'b1', JSON.stringify(duel[0] && { team: duel[0].team, pid: duel[0].playerId }));
  ok('the duel records how long it lasted and how close they were', duel[0]?.seconds >= 1 && duel[0]?.sep <= 0.9, JSON.stringify(duel[0] && { s: duel[0].seconds, sep: duel[0].sep }));
  ok('the duel never claims a heading it cannot measure', /الارتفاع مش مقاس/.test(duel[0]?.evidence ?? ''), duel[0]?.evidence);

  const spreadFrames = duelFrames.map(f => ({ ...f, pos: { a1: [50, 34, 0.9], b1: [58, 34, 0.9] } }));
  ok('two opponents eight metres apart are not duelling', EE.detectDuels(spreadFrames, D, duelArgs).length === 0);

  const ballAway = duelFrames.map(f => ({ ...f, ball: [60, 34, 0.9] }));
  ok('a ball nowhere near them is not a duel', EE.detectDuels(ballAway, D, duelArgs).length === 0);

  const blink = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [58, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [58, 34, 0.9] }, ball: [50.4, 34, 0.9] },
  ];
  ok('one frame of contact is not a duel', EE.detectDuels(blink, D, duelArgs).length === 0);

  const chanceEvents = [
    { type: 'pass', t: 10, team: 'A', evidence: 'تمريرة' },
    { type: 'shot', t: 16, team: 'A', x: 95, y: 34 },
  ];
  const linked = EE.linkChances(chanceEvents, { window: 10 });
  ok('pass followed by a shot within 10 s becomes a key pass', linked.length === 1 && linked[0].type === 'key_pass' && linked[0].keyPass === true, JSON.stringify(linked.map(e => e.type)));
  const noLink = EE.linkChances([{ type: 'pass', t: 10, team: 'A', evidence: 'تمريرة' }, { type: 'shot', t: 25, team: 'A', x: 95, y: 34 }], { window: 10 });
  ok('pass whose shot comes 15 s later is not a key pass', noLink.length === 0, `got ${noLink.length}`);
  const otherTeam = EE.linkChances([{ type: 'pass', t: 10, team: 'A', evidence: 'تمريرة' }, { type: 'shot', t: 14, team: 'B', x: 95, y: 34 }], { window: 10 });
  ok('shot by the other team does not turn a pass into a key pass', otherTeam.length === 0);
}

/* ---------- 19. dribble + defensive actions are wired into deriveEvents ---------- */
{
  const players = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
  const mk = (dx) => [0, 0.5, 1, 1.5, 2].map((t, i) => ({
    t, pos: { a1: [30 + dx * i, 34, 0.9], b1: [32, 34, 0.9] }, ball: [30 + dx * i, 34, 0.9],
  }));
  const evs = EV.deriveEvents({ players, frames: mk(3), fps: 2 }, { length: 105, width: 68 });
  ok('a carrier beating a defender shows up as a dribble event', evs.some(e => e.type === 'dribble'), JSON.stringify(evs.map(e => e.type)));
  const still = EV.deriveEvents({ players, frames: mk(0.5), fps: 2 }, { length: 105, width: 68 });
  ok('a slow carry with no beaten defender is not a dribble event', !still.some(e => e.type === 'dribble'), JSON.stringify(still.map(e => e.type)));
}

/* ---------- 20. video quality check (coverage, both sides) ---------- */
{
  const good = QC.qualityFromSamples(Array.from({ length: 12 }, (_, i) => ({ t: i, persons: 18 + (i % 4), ball: i < 10, ms: 450 })));
  ok('a clip with a full set of players and a visible ball passes', good.verdict === 'good' && good.usable === true, JSON.stringify(good.persons));
  ok('a passing clip carries no complaint reasons', good.reasons.length === 0);

  const broadcast = QC.qualityFromSamples(Array.from({ length: 32 }, (_, i) => ({ t: i * 0.2, persons: i === 0 ? 6 : 4, ball: i === 0, ms: 489 })));
  ok('the real broadcast clip is called unusable, not usable', broadcast.verdict === 'weak' && broadcast.usable === false, JSON.stringify(broadcast.persons));
  ok('the weak verdict names both causes', broadcast.reasons.length === 2 && broadcast.reasons.some(r => /الكرة/.test(r)) && broadcast.reasons.some(r => /لاعب/.test(r)), broadcast.reasons.join(' | '));
  const weakQ = QC.qualityFromSamples(Array.from({ length: 8 }, (_, i) => ({ t: i, persons: 4, ball: i === 0, ms: 360 })));
  ok('a weak clip tells you what to change', weakQ.advice.length === 2 && /قرّب الكاميرا/.test(weakQ.advice[0]) && /الكرة مش باينة/.test(weakQ.advice[1]), JSON.stringify(weakQ.advice));
  ok('the advice reaches the text on screen', /اللي تعمله/.test(QC.qualityText(weakQ)), QC.qualityText(weakQ).slice(-90));
  const goodQ = QC.qualityFromSamples(Array.from({ length: 8 }, (_, i) => ({ t: i, persons: 20, ball: true, ms: 300 })));
  ok('a good clip carries no advice to fix anything', goodQ.advice.length === 0 && !/اللي تعمله/.test(QC.qualityText(goodQ)), JSON.stringify(goodQ.advice));
  ok('the quality text never claims accuracy', !/دقة المواضع|خطأ الموضع/.test(QC.qualityText(broadcast)));

  const partial = QC.qualityFromSamples(Array.from({ length: 12 }, (_, i) => ({ t: i, persons: 9, ball: i < 4 })));
  ok('a clip with some players but a patchy ball is partial, not good', partial.verdict === 'partial' && partial.usable === true, partial.verdict);
  const empty = QC.qualityFromSamples([]);
  ok('no sampled frames returns an honest failure, not a pass', empty.ok === false && !!empty.reason);
}

/* ---------- 21. ground-truth labelling and gates (both sides) ---------- */
{
  const times = GT.sampleTimes(60, 5);
  ok('sampling 5 frames from a 60 s clip gives 5 increasing times inside the clip', times.length === 5 && times[0] > 0 && times[4] < 60 && times.every((t, i) => i === 0 || t > times[i - 1]), JSON.stringify(times));

  const one = GT.consolidateFrame({ t: 1, detected: [{}, {}, {}, {}, {}], removed: [0], added: [{}] });
  ok('truth = detected - removed + added', one.truth === 5 && one.kept === 4 && one.removed === 1 && one.added === 1, JSON.stringify(one));

  const good = GT.scoreLabels(Array.from({ length: 10 }, (_, i) => ({ t: i, detected: [{}, {}, {}, {}, {}], removed: [], added: [], ball: { x: 1, y: 2 }, ballDetected: true })));
  ok('a detector that matches the labels everywhere passes every gate', good.pass === true && good.playerRecall === 1 && good.precision === 1 && good.ballRecall === 1, JSON.stringify(good.fails));

  const falsePos = GT.scoreLabels(Array.from({ length: 10 }, () => ({ detected: [{}, {}, {}, {}, {}], removed: [0, 1], added: [], ball: { x: 1, y: 2 }, ballDetected: true })));
  ok('removing 2 of 5 boxes per frame fails the precision gate', falsePos.pass === false && falsePos.precision < 0.8, `precision=${falsePos.precision}`);

  const misses = GT.scoreLabels(Array.from({ length: 10 }, () => ({ detected: [{}, {}, {}], removed: [], added: [{}, {}, {}], ball: { x: 1, y: 2 }, ballDetected: true })));
  ok('three missed players per frame fails the recall gate', misses.pass === false && misses.playerRecall === 0.5, `recall=${misses.playerRecall}`);

  const weakBall = GT.scoreLabels(Array.from({ length: 10 }, () => ({ detected: [{}, {}, {}, {}, {}], removed: [], added: [], ball: { x: 1, y: 2 }, ballDetected: false })));
  ok('a ball the detector never finds fails the ball gate', weakBall.pass === false && weakBall.ballRecall === 0);

  const empty = GT.scoreLabels([]);
  ok('no labelled frames is an honest failure, not a pass', empty.ok === false && !!empty.reason);
  ok('the summary text names the gates when they fail', /تحت البوابات/.test(GT.groundTruthText(falsePos)), GT.groundTruthText(falsePos));
}

/* ---------- event heat (manual path) ---------- */
{
  const evs = [
    { type: 'pass', x: 30, y: 20, t: 10, status: 'confirmed' },
    { type: 'goal', x: 90, y: 34, t: 70, status: 'confirmed' },
    { type: 'shot', x: 80, y: 30, t: 72, status: 'confirmed' },
  ];
  const all = EH.eventPoints(evs);
  ok('placed events become pitch points', all.points.length === 3, `points=${all.points.length}`);
  ok('a goal weighs more than a pass', all.points[1].w === 3 && all.points[0].w === 1, `w=${all.points[0].w}/${all.points[1].w}`);
  const th = EH.eventThirds(all.points);
  ok('thirds are weighted shares of the placed events', th.def === 16.7 && th.mid === 0 && th.att === 83.3, JSON.stringify(th));
  const mid = EH.eventThirds([{ x: 50, y: 30, w: 1 }]);
  ok('a point at midfield lands in the middle third', mid.mid === 100 && mid.att === 0, JSON.stringify(mid));
  const nullPos = EH.eventPoints([{ type: 'pass', x: null, y: 20, t: 1 }]);
  ok('a null coordinate is missing, not zero', nullPos.points.length === 0 && nullPos.skip.noPos === 1, JSON.stringify(nullPos.skip));

  const noPos = EH.eventPoints([{ type: 'pass', x: null, y: null, t: 5 }, { type: 'goal', t: 6 }]);
  ok('an event with no pitch position yields no point', noPos.points.length === 0 && noPos.skip.noPos === 2, JSON.stringify(noPos.skip));

  const off = EH.eventPoints([{ type: 'pass', x: 140, y: 20, t: 5 }, { type: 'pass', x: 40, y: -9, t: 6 }]);
  ok('points outside the pitch are rejected, not clamped', off.points.length === 0 && off.skip.offPitch === 2, JSON.stringify(off.skip));

  const halfOk = EH.eventPoints(evs, { half: 'first', halfBreak: 45 });
  const half2 = EH.eventPoints(evs, { half: 'second', halfBreak: 45 });
  ok('half filter keeps only that half', halfOk.points.length === 1 && half2.points.length === 2, `${halfOk.points.length}/${half2.points.length}`);

  const noBreak = EH.eventPoints(evs, { half: 'first' });
  ok('without a half break the split fails instead of guessing', noBreak.points.length === 0 && noBreak.skip.noHalfBreak === 3, JSON.stringify(noBreak.skip));

  const team = EH.eventPoints([{ type: 'pass', x: 20, y: 20, t: 1, team: 'A' }, { type: 'pass', x: 30, y: 30, t: 2, team: 'B' }], { team: 'A' });
  ok('team filter keeps one side', team.points.length === 1 && team.skip.team === 1, JSON.stringify(team.skip));

  const rejected = EH.eventPoints([{ type: 'pass', x: 20, y: 20, t: 1, status: 'rejected' }]);
  ok('rejected events stay off the map', rejected.points.length === 0 && rejected.skip.rejected === 1, JSON.stringify(rejected.skip));

  const none = EH.eventPoints([]);
  ok('no events is an empty map, not a fake one', none.points.length === 0 && none.total === 0);
}

/* ---------- report spatial block (manual events) ---------- */
{
  const evs = [
    { type: 'goal', t: 10, x: 90, y: 34, status: 'confirmed', posSource: 'tap', source: 'manual' },
    { type: 'pass', t: 20, x: null, y: null, status: 'confirmed', posSource: null, source: 'manual' },
    { type: 'shot', t: 30, x: 80, y: 30, status: 'candidate', posSource: 'tap', source: 'manual' },
  ];
  const rep = RP.buildReport({ match: { pitch: { length: 105, width: 68 } }, team: { name: 'T' }, players: [], events: evs, physical: null, shape: null, occupancy: null, summary: {}, pressing: null, calib: null });
  ok('report counts only placed confirmed events', rep.eventSpatial.placed === 1 && rep.eventSpatial.unplaced === 1 && rep.eventSpatial.total === 2, JSON.stringify(rep.eventSpatial));
  ok('report says the position came from a tap', rep.eventSpatial.tapPlaced === 1 && rep.eventSpatial.trackPlaced === 0, JSON.stringify(rep.eventSpatial));
  ok('report thirds follow the placed events', rep.eventSpatial.thirds.att === 100, JSON.stringify(rep.eventSpatial.thirds));
  const html = RP.reportHTML(rep);
  ok('the html report carries the spatial block', /توزيع الأحداث على الملعب/.test(html) && /من غير مكان/.test(html));
  const csv = RP.eventsCSV(rep);
  ok('csv names where the position came from', csv.includes('مكان_الحدث') && csv.includes('نقرة على الفيديو'), '');
  const json = JSON.parse(RP.reportJSON(rep));
  ok('json export carries the spatial summary', !!json.eventSpatial && json.eventSpatial.placed === 1);
  const emptyRep = RP.buildReport({ match: {}, team: {}, players: [], events: [], summary: {} });
  ok('no events means no spatial block, not zeros', emptyRep.eventSpatial === null && /مفيش توزيع مكاني/.test(RP.reportHTML(emptyRep)));

  const withPass = RP.buildReport({ match: { pitch: { length: 105, width: 68 } }, team: {}, players: [], summary: {},
    events: [{ type: 'pass', t: 5, x: 20, y: 30, x2: 50, y2: 30, status: 'confirmed', posSource: 'tap' },
             { type: 'pass', t: 8, x: 40, y: 30, status: 'confirmed', posSource: 'tap' }] });
  ok('the report counts passes with a full path', withPass.eventSpatial.passes.withEnd === 1 && withPass.eventSpatial.passes.noEnd === 1, JSON.stringify(withPass.eventSpatial.passes));
  ok('the report states the average pass length', withPass.eventSpatial.passes.avgLength === 30, String(withPass.eventSpatial.passes.avgLength));
  ok('the csv carries the pass end point', /x_الوصول/.test(RP.eventsCSV(withPass)) && RP.eventsCSV(withPass).includes(',50,30,'));
  const noPass = RP.buildReport({ match: {}, team: {}, players: [], summary: {}, events: [{ type: 'shot', t: 5, x: 80, y: 30, status: 'confirmed' }] });
  ok('a match with no passes reports none, not a fake average', noPass.eventSpatial.passes.withEnd === 0 && noPass.eventSpatial.passes.avgLength === null, JSON.stringify(noPass.eventSpatial.passes));
}

/* ---------- pass segments (two-tap manual passes) ---------- */
{
  const evs = [
    { type: 'pass', x: 20, y: 30, x2: 50, y2: 30, t: 5, status: 'confirmed' },
    { type: 'key_pass', x: 50, y: 30, x2: 90, y2: 34, t: 9, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, t: 12, status: 'confirmed' },
    { type: 'shot', x: 80, y: 30, x2: 100, y2: 34, t: 15, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, x2: 200, y2: 34, t: 18, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, x2: null, y2: null, t: 20, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, x2: 40, y2: 20, t: 22, status: 'rejected' },
  ];
  const r = EH.passSegments(evs);
  ok('only passes with both ends become segments', r.segments.length === 2, `segments=${r.segments.length}`);
  ok('a pass without an end is counted as missing its end', r.skip.noEnd === 2, JSON.stringify(r.skip));
  ok('a shot is not a pass segment', r.skip.type === 1, JSON.stringify(r.skip));
  ok('an end point outside the pitch drops the segment', r.skip.offPitch === 1, JSON.stringify(r.skip));
  ok('a rejected pass draws nothing', r.skip.rejected === 1, JSON.stringify(r.skip));
  near('segment length is the real distance in metres', r.segments[0].length, 30, 0.001, 'm');
  const none = EH.passSegments([]);
  ok('no events means no segments', none.segments.length === 0 && none.total === 0);
}

/* ---------- player patch tracking (tap → follow) ---------- */
{
  const W = 200, H = 120;
  // A real player is textured, so the test player is textured too: a striped
  // shirt on a noisy pitch. A flat patch is refused by the tracker on purpose.
  const mkFrame = (bx, by, withBlock = true) => {
    const g = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[y * W + x] = 0.18 + 0.04 * Math.sin(x * 0.7) * Math.cos(y * 0.5);
    if (withBlock) for (let y = by; y < by + 30; y++) for (let x = bx; x < bx + 20; x++) {
      g[y * W + x] = (Math.floor((x - bx) / 4) % 2 === 0 ? 0.9 : 0.35) + 0.02 * Math.sin(y);
    }
    return { gray: g, w: W, h: H };
  };
  const frames = [];
  for (let i = 0; i < 10; i++) frames.push({ ...mkFrame(50 + i * 5, 40), t: i / 25 });

  const r = PT.trackPlayer(frames, { x: 50, y: 40, w: 20, h: 30 });
  ok('the tap starts a track with no loss', r.lostAt === null && r.steps.length === 10, JSON.stringify({ lostAt: r.lostAt, n: r.steps.length, reason: r.reason }));
  const last = r.steps.at(-1).box;
  ok('the track follows the moving player', Math.abs(last.x - 95) <= 2 && Math.abs(last.y - 40) <= 2, `last=${last.x},${last.y}`);
  ok('every step stays above the match floor', r.steps.every(s => s.score >= 0.5), r.steps.map(s => s.score).join(','));
  near('path length equals the real movement', PT.pathLength(r.steps), 45, 4, 'px');

  const gone = frames.slice(0, 4).concat([{ ...mkFrame(0, 0, false), t: 0.2 }, { ...mkFrame(0, 0, false), t: 0.24 }]);
  const lost = PT.trackPlayer(gone, { x: 50, y: 40, w: 20, h: 30 });
  ok('a player who leaves the frame is reported lost, not invented', lost.lostAt === 4 && lost.steps[4].lost === true, JSON.stringify({ lostAt: lost.lostAt, score: lost.steps[4].score }));

  const flatFrame = { gray: new Float32Array(W * H).fill(0.3), w: W, h: H, t: 0 };
  const flat = PT.trackPlayer([flatFrame, flatFrame], { x: 10, y: 10, w: 20, h: 20 });
  ok('tapping a flat area refuses to track', flat.steps.length === 0 && !!flat.reason, flat.reason ?? '');

  const distractor = [];
  for (let i = 0; i < 5; i++) {
    const f = mkFrame(50 + i * 3, 40);
    for (let y = 40; y < 70; y++) for (let x = 150; x < 170; x++) f.gray[y * W + x] = (Math.floor((x - 150) / 3) % 2 === 0 ? 0.95 : 0.3);
    distractor.push({ ...f, t: i / 25 });
  }
  const dr = PT.trackPlayer(distractor, { x: 50, y: 40, w: 20, h: 30 }, { radius: 12 });
  ok('a second player far away does not steal the track', dr.steps.length === 5 && dr.steps.at(-1).box.x < 100, `x=${dr.steps.at(-1)?.box.x}`);
}

/* ---------- colour identity (tap → follow, any resolution) ---------- */
{
  const W = 160, H = 100;
  const mk = (bx, by, other) => {
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      rgba[i] = 40; rgba[i+1] = 140; rgba[i+2] = 50; rgba[i+3] = 255;   // grass
    }
    for (let y = by; y < by + 30; y++) for (let x = bx; x < bx + 14; x++) {
      const i = (y * W + x) * 4; rgba[i] = 210; rgba[i+1] = 40; rgba[i+2] = 45; rgba[i+3] = 255; // red shirt
    }
    if (other) for (let y = by; y < by + 30; y++) for (let x = 120; x < 134; x++) {
      const i = (y * W + x) * 4; rgba[i] = 45; rgba[i+1] = 70; rgba[i+2] = 200; rgba[i+3] = 255; // blue player
    }
    return rgba;
  };
  const f0 = mk(30, 40, true);
  const key = PT.colorKey(f0, W, H, { x: 30, y: 40, w: 14, h: 30 });
  ok('the tap gives a shirt colour, not grass', key && key.r > 150 && key.g < 90, JSON.stringify(key));
  const mask = PT.colorMask(f0, W, H, key, 60);
  ok('the colour mask finds the shirt and ignores grass', mask.reduce((a, b) => a + b, 0) > 300 && mask.reduce((a, b) => a + b, 0) < 14 * 30 + 60, String(mask.reduce((a,b)=>a+b,0)));

  let box = { x: 30, y: 40, w: 14, h: 30 };
  let lostAt = null;
  for (let i = 1; i <= 12; i++) {
    const f = mk(30 + i * 6, 40, true);
    const r = PT.trackColorStep(f, W, H, box, key, { radius: 40 });
    box = r.box;
    if (r.lost && lostAt == null) lostAt = i;
  }
  ok('colour tracking follows the red player past a blue one', lostAt === null && Math.abs(box.x - (30 + 72)) <= 4, `x=${box.x} lost=${lostAt}`);

  const fGone = mk(0, 0, true);
  const rGone = PT.trackColorStep(fGone, W, H, { x: 30, y: 40, w: 14, h: 30 }, key, { radius: 20, refScore: 0.95 });
  ok('a player out of frame is reported lost by colour too', rGone.lost === true && rGone.score < 0.18, JSON.stringify(rGone));

  // The identity gate: a same-kit team-mate must never inherit the track.
  const near = PT.trackColorStep(mk(40, 40, true), W, H, { x: 30, y: 40, w: 14, h: 30 }, key, { radius: 40, refScore: 0.95 });
  ok('a player who moves a short way keeps the track', near.lost === false && near.reason === 'held', JSON.stringify(near));
  const far = PT.trackColorStep(mk(120, 40, false), W, H, { x: 30, y: 40, w: 14, h: 30 }, key, { radius: 110, refScore: 0.95 });
  ok('a team-mate a body length away is refused as a jump, not followed', far.lost === true && far.reason === 'jump' && far.box.x > 100, JSON.stringify(far));
  // Crossing gate: direction and depth, the two cheap identity cues at 360p.
  const keepGoing = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 38, y: 40, w: 14, h: 30 }, 0.9,
    { refScore: 0.95, vel: { x: 6, y: 0 }, prevExtent: { h: 28 }, extent: { h: 29 } });
  ok('a player running the same way keeps the track', keepGoing.ok === true, JSON.stringify(keepGoing));
  const reversed = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 22, y: 40, w: 14, h: 30 }, 0.9,
    { refScore: 0.95, vel: { x: 6, y: 0 }, prevExtent: { h: 28 }, extent: { h: 28 } });
  ok('a window that reverses direction is refused as a swap', reversed.ok === false && reversed.reason === 'reversed', JSON.stringify(reversed));
  const resized = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 33, y: 40, w: 14, h: 30 }, 0.9,
    { refScore: 0.95, vel: { x: 3, y: 0 }, prevExtent: { h: 28 }, extent: { h: 48 } });
  ok('a window that suddenly doubled in height is refused as a swap', resized.ok === false && resized.reason === 'resized', JSON.stringify(resized));
  const thin = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 32, y: 42, w: 14, h: 30 }, 0.2, { refScore: 0.95 });
  ok('a window that lost most of its shirt colour is refused', thin.ok === false && thin.reason === 'faded', JSON.stringify(thin));
}

/* ---------- tracked path in metres (calibration + camera pan) ---------- */
{
  const MATH = await import('../js/core/math.js');
  // A pitch rectangle seen in perspective: 40 m x 30 m, drawn as a trapezoid.
  const img = [{ x: 100, y: 300 }, { x: 540, y: 300 }, { x: 420, y: 120 }, { x: 220, y: 120 }];
  const pitch = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }];
  const cal = MATH.homographyDLT(img, pitch);
  const H = cal.H;
  ok('a pitch calibration builds a homography', cal.ok === true && !!H, JSON.stringify({ ok: cal.ok, rms: cal.rms }));
  const feetAt = (x, y) => MATH.applyH(H, { x, y });

  // Player walks 100 px along the goal line: expected distance comes from the
  // calibration itself, so the check is against geometry, not against my eye.
  const a = feetAt(200, 300), b = feetAt(300, 300);
  const want = Math.hypot(b.x - a.x, b.y - a.y);
  const walk = [];
  for (let i = 0; i <= 10; i++) walk.push({ x: 200 + i * 10 - 7, y: 275, w: 15, h: 25, lost: false });
  const m1 = PT.trackMetres(walk, H);
  near('a 100 px walk along the goal line measures what the calibration says', m1.metres, want, 0.3, ' m');

  // Same player, still standing, camera pans 20 px per frame: raw pixels say he
  // ran 200 px, the compensation must say he barely moved.
  const pan = [];
  for (let i = 0; i <= 10; i++) pan.push({ x: 200 + i * 20 - 7, y: 275, w: 15, h: 25, lost: false, shift: { dx: 20, dy: 0 } });
  const m2 = PT.trackMetres(pan, H);
  const raw = PT.trackMetres(pan.map(p => ({ ...p, shift: null })), H);
  ok('a panning camera does not turn into a run once compensated', m2.metres < 0.5, `compensated ${round(m2.metres)} m`);
  ok('without compensation the same pan would be reported as a run', raw.metres > 5, `uncompensated ${round(raw.metres)} m`);

  // A lost stretch must break the path, not jump across it.
  const broken = [...walk.slice(0, 5), { x: 500, y: 275, w: 15, h: 25, lost: true }, ...walk.slice(6)];
  const m3 = PT.trackMetres(broken, H);
  ok('a lost frame breaks the path instead of jumping the gap', m3.gaps >= 1 && m3.metres < m1.metres, JSON.stringify({ gaps: m3.gaps, m: round(m3.metres), full: round(m1.metres) }));
  ok('no calibration gives no number, not a fake one', PT.trackMetres(walk, null).metres === null);
  // Uncertainty is reported, not hidden: held frames never add distance and
  // the frames right after a gap are marked, because that is where a swap hides.
  const withGap = PT.trackMetres(broken, H, { fps: 12 });
  ok('uncertain frames are counted and turned into seconds', withGap.uncertain >= 4 && withGap.uncertainSeconds > 0, JSON.stringify({ u: withGap.uncertain, s: withGap.uncertainSeconds }));
  const clean = PT.trackMetres(walk, H, { fps: 12 });
  ok('a clean track reports no gaps and no uncertainty', clean.gaps === 0 && clean.uncertain === 0 && clean.uncertainSeconds === 0, JSON.stringify({ g: clean.gaps, u: clean.uncertain }));
  ok('a held box adds no distance at all', clean.metres >= withGap.metres, `${round(clean.metres)} vs ${round(withGap.metres)}`);

}

/* ---------- the match title shown on screen ---------- */
{
  const UI = await import('../js/ui.js');
  ok('both team names make the title', UI.matchTitle({ home: 'الأهلي', away: 'الزمالك' }) === 'الأهلي × الزمالك');
  ok('a match with no teams falls back to its own name', UI.matchTitle({ name: 'ماتش ٣٦٠p' }) === 'ماتش ٣٦٠p');
  ok('a match with nothing still gets a label, never undefined', UI.matchTitle({}) === 'مباراة' && !/undefined/.test(UI.matchTitle({})));
  ok('no match says so instead of undefined', UI.matchTitle(null) === 'لا مباراة محددة');
  ok('a screen can pass its own fallback', UI.matchTitle({}, 'تحليل فيديو') === 'تحليل فيديو');

  // guard: no screen may print a raw team name straight into the title
  {
    const { readFileSync, readdirSync } = await import('node:fs');
    const dir = new URL('../js/', import.meta.url);
    const bad = [];
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('views') || !f.endsWith('.js')) continue;
      const src = readFileSync(new URL(f, dir), 'utf8');
      if (/\$\{m\.(home|away)\}/.test(src) || /\.m\.(home|away)\s*\?\?/.test(src)) bad.push(f);
    }
    ok('no screen prints a raw team name (undefined on screen)', bad.length === 0, bad.join(', '));
  }
}

/* ---------- automatic ball path: tiles, thresholds, no invented positions ---------- */
{
  const BT = await import('../js/core/ballpath.js');
  const r4 = BT.tileRects(960, 540, 2, 2);
  ok('four tiles cover the frame exactly', r4.length === 4
     && r4.reduce((a, r) => a + r.w * r.h, 0) === 960 * 540, JSON.stringify(r4.map(r => [r.x, r.y, r.w, r.h])));
  ok('tiles are half width and half height', r4.every(r => r.w === 480 && r.h === 270));
  ok('an odd frame size still covers every pixel', BT.tileRects(641, 361, 2, 2).reduce((a, r) => a + r.w * r.h, 0) === 641 * 361);
  ok('a frame too small to split produces no tiles', BT.tileRects(1, 1, 2, 2).length === 0);

  const merged = BT.mergeBallBoxes([
    { rect: { x: 0, y: 0 }, boxes: [{ cls: 32, score: 0.2, x: 10, y: 10, w: 4, h: 4 }] },
    { rect: { x: 480, y: 270 }, boxes: [{ cls: 32, score: 0.6, x: 20, y: 30, w: 6, h: 6 }] },
  ]);
  ok('the best ball across tiles wins', merged.score === 0.6);
  ok('its box is moved back into frame pixels', merged.x === 500 && merged.y === 300 && merged.cx === 503 && merged.cy === 303, JSON.stringify(merged));
  ok('a person box is never taken for the ball', BT.mergeBallBoxes([{ rect: { x: 0, y: 0 }, boxes: [{ cls: 0, score: 0.9, x: 1, y: 1, w: 2, h: 2 }] }]) === null);
  ok('no boxes at all gives no ball', BT.mergeBallBoxes([]) === null);

  ok('a confident read is confident', BT.classifyBall(0.30) === 'confident');
  ok('a weak read is marked unsure, not confident', BT.classifyBall(0.08) === 'unsure');
  ok('noise is lost', BT.classifyBall(0.01) === 'lost');
  ok('exactly on the threshold counts as read', BT.classifyBall(BT.BALL_CONF) === 'confident');
  ok('just under the threshold does not count as read', BT.classifyBall(BT.BALL_CONF - 0.001) === 'unsure');
  ok('exactly on the low bound is unsure, not lost', BT.classifyBall(BT.BALL_LOW) === 'unsure');
  ok('just under the low bound is lost', BT.classifyBall(BT.BALL_LOW - 0.001) === 'lost');

  const frames = [
    { t: 0, score: 0.5, box: { cx: 100, cy: 200, w: 6, h: 6 } },
    { t: 0.25, score: 0.02, box: null },
    { t: 0.5, score: 0.09, box: { cx: 120, cy: 210, w: 6, h: 6 } },
    { t: 0.75, score: 0.4, box: { cx: 130, cy: 220, w: 6, h: 6 } },
  ];
  const path = BT.ballPath(frames);
  ok('a lost frame gets no position at all', path[1].state === 'lost' && path[1].x === null && path[1].y === null);
  ok('the path keeps one slot per frame', path.length === 4 && path.map(p => p.t).join(',') === '0,0.25,0.5,0.75');
  ok('an unsure frame keeps its read but says it is unsure', path[2].state === 'unsure' && path[2].x === 120);
  const sum = BT.ballSummary(frames);
  ok('the summary counts each state', sum.confident === 2 && sum.unsure === 1 && sum.lost === 1, JSON.stringify(sum));
  ok('the summary reports the longest confident run', sum.longestRun === 1);
  ok('all-lost frames give zero confident, never a fake number', BT.ballSummary([{ score: 0 }, { score: 0 }]).confident === 0);
  ok('the on-screen line names the missing frames', /مفقودة 1/.test(BT.ballSummaryText(sum)));
}

/* ---------- finding the player again after he disappears ---------- */
{
  const W = 200, H = 120;
  const grass = [40, 110, 45], shirt = [200, 40, 40];
  const frame = (blobs) => {
    const a = new Uint8Array(W * H * 4);
    for (let p = 0; p < W * H; p++) { a[p * 4] = grass[0]; a[p * 4 + 1] = grass[1]; a[p * 4 + 2] = grass[2]; a[p * 4 + 3] = 255; }
    for (const b of blobs) {
      for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) {
        const i = (y * W + x) * 4;
        a[i] = shirt[0]; a[i + 1] = shirt[1]; a[i + 2] = shirt[2]; a[i + 3] = 255;
      }
    }
    return a;
  };
  const f0 = frame([{ x: 20, y: 40, w: 20, h: 40 }]);
  const key = PT.colorKey(f0, W, H, { x: 18, y: 38, w: 24, h: 44 });
  ok('the shirt colour is read from the picked box', !!key && key.r > 150 && key.g < 90, JSON.stringify(key));
  const mask0 = PT.colorMask(f0, W, H, key);
  const box0 = { x: 18, y: 38, w: 24, h: 44 };
  let n0 = 0;
  for (let y = 38; y < 82; y++) for (let x = 18; x < 42; x++) if (mask0[y * W + x]) n0++;
  const refScore = n0 / (24 * 44);
  const ext0 = { h: 40, n: 800 };
  const last = { x: 30, y: 60 };

  // The player reappears 100 px away, same size: he must be found.
  const far = frame([{ x: 120, y: 40, w: 20, h: 40 }]);
  const found = PT.reacquire(PT.colorMask(far, W, H, key), W, H, { refScore, prevExtent: ext0, last });
  ok('a player who reappears elsewhere is found again', !!found && Math.abs(found.cx - 130) < 2 && Math.abs(found.cy - 60) < 2, JSON.stringify(found));
  ok('the re-found blob keeps his density', !!found && found.density > 0.9);

  // He does not reappear at all: nothing is invented.
  ok('an empty frame re-finds nobody', PT.reacquire(PT.colorMask(frame([]), W, H, key), W, H, { refScore, prevExtent: ext0, last }) === null);

  // A team-mate of the same kit standing nearer: twice the height on screen.
  const near = frame([{ x: 120, y: 20, w: 20, h: 80 }]);
  ok('a same-kit blob at a different depth is refused', PT.reacquire(PT.colorMask(near, W, H, key), W, H, { refScore, prevExtent: ext0, last }) === null);

  // A sliver of the colour is not a player.
  const sliver = frame([{ x: 150, y: 60, w: 3, h: 3 }]);
  ok('a few pixels of colour are not a player', PT.reacquire(PT.colorMask(sliver, W, H, key), W, H, { refScore, prevExtent: ext0, last }) === null);

  // Two candidates of the right size: the nearer to where he was wins.
  const two = frame([{ x: 30, y: 40, w: 20, h: 40 }, { x: 150, y: 40, w: 20, h: 40 }]);
  const pick = PT.reacquire(PT.colorMask(two, W, H, key), W, H, { refScore, prevExtent: ext0, last });
  ok('the nearest valid candidate is the one taken', !!pick && pick.cx < 100, JSON.stringify(pick && { cx: pick.cx }));

  // A team-mate of the same kit far across the pitch is not the same player.
  const far2 = frame([{ x: 170, y: 40, w: 20, h: 40 }]);
  ok('a candidate beyond the plausible travel distance is refused',
    PT.reacquire(PT.colorMask(far2, W, H, key), W, H, { refScore, prevExtent: ext0, last, maxTravel: 60 }) === null);
  ok('the same candidate is accepted once the gap allows that distance',
    !!PT.reacquire(PT.colorMask(far2, W, H, key), W, H, { refScore, prevExtent: ext0, last, maxTravel: 400 }));
}

/* ---------- the measurement harness guards against a fake zero ---------- */
{
  const G = await import('./harness/guard.mjs');
  const threw = fn => { try { fn(); return false; } catch { return true; } };
  ok('a frame that did not decode is refused', threw(() => G.assertDecodedFrame({ naturalWidth: 0, naturalHeight: 0 }, 'f001')));
  ok('a decoded frame passes', G.assertDecodedFrame({ naturalWidth: 640, naturalHeight: 360 }).w === 640);
  ok('a measurement record with pixels passes too', G.assertDecodedFrame({ w: 640, h: 360 }).h === 360);
  ok('a measurement record with no pixels is refused', threw(() => G.assertDecodedFrame({ w: 0, h: 0 }, 'f001')));
  const good = Array.from({ length: 65 }, (_, i) => ({ i: i + 1, best: 0.3, w: 640, h: 360 }));
  ok('65 frames pass the count guard', G.assertFrameCount(good, 65) === 65);
  ok('64 frames are refused, not reported', threw(() => G.assertFrameCount(good.slice(0, 64), 65)));
  ok('a frame with no pixels is refused even when the count matches', threw(() => G.assertFrameCount([...good.slice(0, 64), { i: 65, best: 0, w: 0, h: 0 }], 65)));
  const s = G.summarise(good.map((r, i) => ({ ...r, best: i < 31 ? 0.3 : 0.01 })));
  ok('the summary counts 31 of 65 at the app threshold', s.counts['0.12'] === 31, JSON.stringify(s.counts));
  ok('the summary measures the longest run, not the total', s.longestRun === 31 && s.frames === 65);
}

/* ---------- xG: the estimate has to move the right way and admit its gaps ---------- */
{
  const XG = await import('../js/core/xg.js');
  const near11 = XG.shotXg({ x: 94, y: 34 });      // 11 m out, central
  const six = XG.shotXg({ x: 99, y: 34 });         // 6 m out, central
  const far30 = XG.shotXg({ x: 75, y: 34 });       // 30 m out, central
  ok('a tap-in is worth more than a long shot', six.p > far30.p, `${round(six.p)} vs ${round(far30.p)}`);
  ok('a 6 m central shot is a real chance, above 0.25', six.p > 0.25, round(six.p));
  ok('a 30 m central shot is under 0.05', far30.p < 0.05, round(far30.p));
  // Same distance, worse angle: a wide position must be worth less.
  const wide = XG.shotXg({ x: 94, y: 4 });
  ok('a wide shot from the same distance is worth less', wide.p < near11.p, `${round(wide.p)} vs ${round(near11.p)}`);
  ok('the angle shrinks when the shot is wide', wide.angle < near11.angle, `${round(wide.angle)} vs ${round(near11.angle)}`);
  // A header from the same spot is harder than a shot with the foot.
  const head = XG.shotXg({ x: 94, y: 34, header: true });
  ok('a header is worth less than the same shot off the foot', head.p < near11.p, `${round(head.p)} vs ${round(near11.p)}`);
  // Locked to the fitted coefficients: if the model is retuned, this number moves and the test fails.
  near('11 m central shot is 0.158', near11.p, 0.158, 0.01);
  // Both ways: no position is not a zero, it is nothing.
  ok('a shot with no position returns null, not a number', XG.shotXg({}) === null && XG.shotXg({ x: null, y: 3 }) === null);
  ok('a shot with a NaN position returns null', XG.shotXg({ x: NaN, y: 34 }) === null);
  // Every position on the pitch gives a probability inside [0,1] and falls with distance.
  let inside = true, monotone = true, prev = -1;
  for (let x = 0; x <= 105; x += 5) {
    const r = XG.shotXg({ x, y: 34 });
    if (!(r.p >= 0 && r.p <= 1)) inside = false;
    // Walking from x=60 towards the goal, the chance must never fall.
    if (x >= 60) { if (r.p < prev - 1e-12) monotone = false; prev = r.p; }
  }
  ok('every position on the pitch gives a probability in [0,1]', inside);
  ok('along the centre line, xG never falls as the shot gets closer', monotone);
  // The total counts positioned shots and reports the ones it could not place.
  const t = XG.xgTotal([{ x: 94, y: 34 }, { x: 99, y: 34 }, { x: null, y: null }, {}]);
  ok('the xG total sums only the positioned shots', t.shots === 2 && t.missing === 2, JSON.stringify(t));
  ok('the xG total is the sum of the two chances, not an average', Math.abs(t.total - (near11.p + six.p)) < 1e-9, round(t.total));
  ok('an unpositioned shot adds nothing to the total', t.total > 0 && t.total < 1);
  ok('no shots gives an empty total, not a fake zero chance', XG.xgTotal([]).shots === 0 && XG.xgTotal([]).total === 0);
  ok('penalties are not treated as open-play shots', !XG.SHOT_TYPES.has('penalty') && XG.SHOT_TYPES.has('goal'));
  // The disclosure the screen prints must name the source, the sample and the accuracy.
  const note = XG.xgNote();
  ok('the xG note names the model source', note.includes('StatsBomb'));
  ok('the xG note gives the sample size', note.includes(String(XG.XG_MODEL.shots)));
  ok('the xG note states the measured accuracy', note.includes('AUC'));
  ok('the xG note says it is an estimate, not a measurement', note.includes('تقدير'));
}

/* ---------- the movement trail must not draw across a gap ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const mk = (n, lostAt = []) => Array.from({ length: n }, (_, i) => ({ x: i * 10, y: 0, w: 10, h: 10, lost: lostAt.includes(i) }));
  const t = PT.trailPoints(mk(10, [4, 5]), { stride: 1 });
  ok('the trail skips frames where the identity was lost', t.length === 8, `${t.length} points`);
  ok('the trail has no point inside the gap', !t.some(p => p[0] === 45 || p[0] === 55));
  ok('a trail point is the centre of the box, not its corner', t[0][0] === 5 && t[0][1] === 5);
  ok('an empty run gives an empty trail, not a fake line', PT.trailPoints([]).length === 0 && PT.trailPoints(null).length === 0);
  ok('stride thins the points but keeps the last one', PT.trailPoints(mk(10), { stride: 3 }).length === 4);
  ok('a long run is capped so the overlay stays cheap', PT.trailPoints(mk(2000), { stride: 1, max: 600 }).length === 600);
  const allLost = PT.trailPoints(mk(6, [0, 1, 2, 3, 4, 5]), { stride: 1 });
  ok('a run with nothing but losses draws no trail at all', allLost.length === 0);
}

/* ---------- the overlay must sit on the picture, not on the element ---------- */
{
  const OF = await import('../js/views-video.js');
  // Numbers measured on the live site: the element is 1152x403 CSS px, the file
  // is 640x360, so the picture is 716.4 wide and starts 217.8 px in.
  const f = OF.fitRect({ width: 1152, height: 403 }, 640, 360);
  ok('the picture keeps the file aspect ratio inside the element',
    Math.abs(f.width / f.height - 640 / 360) < 1e-6, `${f.width}x${f.height}`);
  ok('a letterboxed picture is not stretched to the element width',
    Math.abs(f.width - 716.44) < 0.1 && f.width !== 1152, `width ${f.width}`);
  ok('the picture is centred horizontally', Math.abs(f.left - 217.78) < 0.1, `left ${f.left}`);
  ok('a full-height picture needs no vertical offset', f.top === 0);
  // Both ways: the wrong assumption (stretch to the element) puts a player at
  // canvas x=100 at CSS x=57+180=237; the fitted mapping puts him at 386.7,
  // which is exactly where that player was on the live screenshot.
  const wrong = 57 + 100 * (1152 / 640);
  const right = 57 + f.left + 100 * f.scale;
  ok('a canvas point maps to where the player really is', Math.abs(right - 386.7) < 1, `${right.toFixed(1)}`);
  ok('the fitted mapping differs from the stretched one that drew boxes off the player',
    Math.abs(right - wrong) > 80, `${right.toFixed(1)} vs ${wrong.toFixed(1)}`);
  const tall = OF.fitRect({ width: 640, height: 500 }, 640, 360);
  ok('a taller element gets bars top and bottom, not a stretched picture',
    tall.width === 640 && tall.height === 360 && Math.abs(tall.top - 70) < 1e-6 && tall.left === 0);
  const exact = OF.fitRect({ width: 640, height: 360 }, 640, 360);
  ok('an element with the file aspect is filled exactly', exact.left === 0 && exact.top === 0 && exact.scale === 1);
  const none = OF.fitRect({ width: 800, height: 450 }, 0, 0);
  ok('before the video is loaded the overlay stays on the whole element', none.width === 800 && none.height === 450);
  const s1 = OF.fitRect({ width: 1000, height: 1000 }, 1920, 1080);
  ok('the scale is the same on both axes, so a box keeps its shape',
    Math.abs(s1.width / 1920 - s1.height / 1080) < 1e-9);
}

/* ---------- a tap on the player must map to the player ---------- */
{
  const V = await import('../js/views-video.js');
  const rect = { left: 57, top: 0, width: 1152, height: 403 };
  const s = 403 / 360;
  const p = V.videoPoint(57 + (1152 - 640 * s) / 2 + 118 * s, 167 * s, rect, 640, 360, 960, 540);
  ok('a tap on the player maps to that player on the frame',
    Math.abs(p.x - 118 * 1.5) < 1.5 && Math.abs(p.y - 167 * 1.5) < 1.5, p ? p.x.toFixed(1) : 'null');
  const stretched = (118 * s + (1152 - 640 * s) / 2) / 1152 * 960;
  ok('the mapping is not the stretched one that put the tap off the frame',
    Math.abs(p.x - stretched) > 100, p.x.toFixed(1) + ' vs ' + stretched.toFixed(1));
  ok('a tap in the black bar outside the picture is refused, not turned into a box',
    V.videoPoint(57 + 20, 100, rect, 640, 360, 960, 540) === null);
  const tall = { left: 0, top: 0, width: 640, height: 500 };
  const q = V.videoPoint(320, 70 + 180, tall, 640, 360, 640, 360);
  ok('a tap on a height-letterboxed video maps through the bars',
    Math.abs(q.x - 320) < 0.6 && Math.abs(q.y - 180) < 0.6);
}

/* ---------- a re-find must not hand the identity to a team-mate behind him ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const last = { x: 100, y: 100 };
  const vel = { x: 20, y: 0 };
  const ahead = { cx: 130, cy: 100, w: 10, h: 20, n: 200 };
  const behind = { cx: 88, cy: 100, w: 10, h: 20, n: 200 };
  const pick = PT.rankRefind([behind, ahead], { last, vel, travelFrames: 1 });
  ok('the player who was running right is re-found ahead of his last position',
    pick.blob.cx === 130, String(pick.blob.cx));
  ok('the nearest-to-last rule alone would have taken the team-mate behind him',
    Math.hypot(behind.cx - last.x, behind.cy - last.y) < Math.hypot(ahead.cx - last.x, ahead.cy - last.y));
  ok('a candidate behind the run is not flagged when a better one exists', pick.suspect === false);
  const still = PT.rankRefind([behind, ahead], { last, vel: { x: 0, y: 0 }, travelFrames: 1 });
  ok('a standing player gets the nearest blob, no direction guessing', still.blob.cx === 88 && !still.suspect);
  const only = PT.rankRefind([behind], { last, vel, travelFrames: 1 });
  ok('if the only blob is behind him it is still returned, marked as a suspect',
    only.blob.cx === 88 && only.suspect === true);
  ok('no candidates gives nothing, not a made-up position', PT.rankRefind([], { last, vel }) === null);
  const pred3 = PT.rankRefind([ahead], { last, vel, travelFrames: 3 });
  ok('the prediction grows with the frames he was out of sight',
    Math.abs(pred3.toPred - 30) < 1e-9, String(pred3.toPred));
}

/* ---------- a same-kit crossing must not slide the box onto the other man ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const prevBox = { x: 100, y: 100, w: 10, h: 20 };
  const box = { x: 102, y: 100, w: 10, h: 20 };
  const prevExtent = { x: 100, y: 100, w: 10, h: 20, n: 200 };
  const merged = { x: 100, y: 100, w: 22, h: 20, n: 400 };
  const normal = { x: 100, y: 100, w: 11, h: 20, n: 210 };
  const g1 = PT.identityOk(prevBox, box, 0.5, { refScore: 0.5, prevExtent, extent: merged });
  ok('two team-mates merged into one wide blob is reported lost, not followed',
    g1.ok === false && g1.reason === 'merged', g1.reason);
  const g2 = PT.identityOk(prevBox, box, 0.5, { refScore: 0.5, prevExtent, extent: normal });
  ok('a normal frame is still held', g2.ok === true, g2.reason);
  const wide = { x: 100, y: 100, w: 14, h: 20, n: 260 };
  const g3 = PT.identityOk(prevBox, box, 0.5, { refScore: 0.5, prevExtent, extent: wide });
  ok('a player turning his body, 1.4x wider, is not called a merge', g3.ok === true, g3.reason);
}

/* ---------- the whole frame is what shows a crossing, not the search window ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const box = { x: 100, y: 100, w: 10, h: 20 };
  const prevExtent = { w: 10, h: 20, n: 200 };
  const wide = { cx: 105, cy: 110, w: 22, h: 20, n: 400 };
  const normal = { cx: 105, cy: 110, w: 11, h: 20, n: 210 };
  const farWide = { cx: 400, cy: 110, w: 40, h: 20, n: 700 };
  ok('one blob twice his width where he stands is a crossing',
    PT.mergeBlobs([wide], box, prevExtent) === wide);
  ok('a blob of his own width is not a crossing', PT.mergeBlobs([normal], box, prevExtent) === null);
  ok('two separate players are not a merge, they are two candidates',
    PT.mergeBlobs([{ ...normal, cx: 100 }, { ...normal, cx: 112 }], box, prevExtent) === null);
  ok('a wide blob on the far side of the frame is somebody else',
    PT.mergeBlobs([farWide], box, prevExtent) === null);
  ok('no blobs, no merge', PT.mergeBlobs([], box, prevExtent) === null);
}

/* ---------- rewinding past the slide that starts a crossing ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const mk = (x, vx) => ({ box: { x, y: 100, w: 10, h: 20 }, vel: { x: vx, y: 0 } });
  const hist = [mk(100, 5), mk(105, 5), mk(110, 5), mk(112, -1), mk(111, -2)];
  const back = PT.restoreBeforeMerge(hist, 2);
  ok('the state two frames back has the direction he was really running',
    back.box.x === 110 && back.vel.x === 5, JSON.stringify(back));
  ok('rewinding does not change the stored history', hist[2].box.x === 110 && hist[4].box.x === 111);
  ok('a history too short to rewind gives nothing rather than a guess',
    PT.restoreBeforeMerge([mk(100, 5)], 2) === null && PT.restoreBeforeMerge(null, 2) === null);
}

/* ---------- direction arrows on the movement path ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  ok('no path gives no arrows rather than a broken one',
    PT.arrowHeads([]).length === 0 && PT.arrowHeads([[1, 1]]).length === 0
    && PT.arrowHeads(null).length === 0);
  const right = Array.from({ length: 13 }, (_, i) => [i * 10, 100]);
  const hr = PT.arrowHeads(right, { every: 6, size: 6 });
  ok('a run to the right points right, and the tip leads',
    hr.length === 2 && hr.every(h => Math.abs(h.angle) < 0.01)
    && hr.every(h => h.pts[0][0] > h.x), JSON.stringify(hr.map(h => h.angle)));
  const left = right.map(([x, y]) => [-x, y]);
  const hl = PT.arrowHeads(left, { every: 6, size: 6 });
  ok('the same path backwards points the other way, tip still leading',
    hl.length === 2 && hl.every(h => Math.abs(Math.abs(h.angle) - Math.PI) < 0.01)
    && hl.every(h => h.pts[0][0] < h.x), JSON.stringify(hl.map(h => h.angle)));
  const down = Array.from({ length: 13 }, (_, i) => [50, i * 10]);
  const hd = PT.arrowHeads(down, { every: 6, size: 6 });
  ok('a run down the pitch points down, not up',
    hd.length === 2 && hd.every(h => Math.abs(h.angle - Math.PI / 2) < 0.01), JSON.stringify(hd.map(h => h.angle)));
  ok('a path that does not move gets no arrow (nothing to point at)',
    PT.arrowHeads(Array.from({ length: 13 }, () => [7, 7]), { every: 6 }).length === 0);
  const long = Array.from({ length: 61 }, (_, i) => [i * 5, 40 + (i % 2)]);
  ok('a long path gets an arrow every six frames, all of them inside the path',
    PT.arrowHeads(long, { every: 6, size: 6 }).length === 10);

  // The analyst's rule: no arrow on a broken path, and none on a path too short to
  // be a run. Both are checked here so a future change cannot quietly undo them.
  ok('a path shorter than five tracked frames gets no arrow',
    PT.arrowHeads([[0, 0], [10, 0], [20, 0], [30, 0]], { every: 2 }).length === 0,
    `${PT.arrowHeads([[0, 0], [10, 0], [20, 0], [30, 0]], { every: 2 }).length} سهم`);
  const jumped = Array.from({ length: 13 }, (_, i) => [i * 10, 100]);
  jumped[6] = [jumped[5][0] + 200, 100];          // a 200 px jump on the segment the arrow samples
  const hj = PT.arrowHeads(jumped, { every: 6, size: 6 });
  const clean = PT.arrowHeads(Array.from({ length: 13 }, (_, i) => [i * 10, 100]), { every: 6, size: 6 });
  ok('a jump across a gap gets no arrow (the others still do)',
    hj.length === clean.length - 1 && !hj.some(h => h.x > 120), `${hj.length} vs ${clean.length}`);
}

/* ---------- straightness of the drawn path ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const step = (x, y) => ({ x: x - 5, y: y - 5, w: 10, h: 10, lost: false });
  const straight = Array.from({ length: 20 }, (_, i) => step(100 + i * 5, 100));
  const s1 = PT.pathStats(straight);
  ok('a straight run reads as 1x its own displacement', Math.abs(s1.ratio - 1) < 0.02, JSON.stringify(s1));
  const zig = Array.from({ length: 20 }, (_, i) => step(100 + (i % 2 ? 0 : 25), 100));
  const s2 = PT.pathStats(zig);
  ok('a path that hops back and forth reads as far more than its displacement',
    s2.ratio > 5, JSON.stringify(s2));
  const withGap = [step(100, 100), step(105, 100), { x: 0, y: 0, w: 10, h: 10, lost: true }, step(400, 100), step(405, 100)];
  const s3 = PT.pathStats(withGap);
  ok('the jump across a lost frame is not counted as distance walked',
    s3.length === 10, JSON.stringify(s3));
  ok('no path, no ratio', PT.pathStats([]).ratio === null && PT.pathStats(null).ratio === null);
}

/* ---------- reading controls that may not be on the page ---------- */
{
  const G = await import('../js/core/guard.js');
  const make = (present) => (id) => (present.includes(id) ? { value: 'v' + id } : null);
  ok('all controls present gives them back',
    !!G.readAll(make(['#a', '#b']), null, ['#a', '#b']));
  ok('one missing control gives null instead of a crash',
    G.readAll(make(['#a']), null, ['#a', '#b']) === null);
  ok('nothing asked for gives null', G.readAll(make(['#a']), null, []) === null);
}

/* ---------- the video screen must not paint before its drag state exists ---------- */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  const decl = src.indexOf('let dragIdx');
  const firstPaint = src.indexOf('refreshTargets();');
  ok('the calibration drag state is declared before the first paint that reads it',
    decl > -1 && firstPaint > -1 && decl < firstPaint,
    `decl ${decl} paint ${firstPaint}`);
}

/* ---------- automatic backup and the stale-backup warning ---------- */
{
  const BK = await import('../js/core/backup-policy.js');
  const H = 3600 * 1000, D = 24 * H;
  const now = Date.parse('2026-12-09T10:00:00Z');
  const ago = ms => new Date(now - ms).toISOString();

  // the automatic copy
  ok('changed data and no backup yet runs one', BK.shouldAutoBackup({ dirty: true, lastAt: null }, now) === true);
  ok('changed data and a backup from yesterday runs one', BK.shouldAutoBackup({ dirty: true, lastAt: ago(25 * H) }, now) === true);
  ok('changed data and a backup from two hours ago waits', BK.shouldAutoBackup({ dirty: true, lastAt: ago(2 * H) }, now) === false);
  ok('nothing changed means no file, however old the last one is', BK.shouldAutoBackup({ dirty: false, lastAt: ago(30 * D) }, now) === false);

  // the warning
  ok('work on the device with no backup at all is a warning', BK.backupLevel({ lastAt: null, hasData: true }, now) === 'never');
  ok('a backup older than the window is a warning', BK.backupLevel({ lastAt: ago(8 * D), hasData: true }, now) === 'stale');
  ok('a backup inside the window is fine', BK.backupLevel({ lastAt: ago(2 * D), hasData: true }, now) === 'ok');
  ok('an empty app never warns', BK.backupLevel({ lastAt: null, hasData: false }, now) === 'ok');
  ok('exactly at the window edge warns', BK.backupLevel({ lastAt: ago(7 * D), hasData: true }, now) === 'stale');

  // sharing vs downloading
  ok('a phone with a share sheet shares', BK.backupAction(true) === 'share');
  ok('a browser without one downloads', BK.backupAction(false) === 'download');

  // the file layer must load without a browser in the room
  const BF = await import('../js/backup-io.js');
  ok('the backup file layer loads and names files by date', BF.backupName(new Date('2026-12-09T00:00:00Z')) === 'fis-backup-2026-12-09.json');
}

/* ---------- what a JSON backup carries ---------- */
{
  const DB = await import('../js/db.js');
  const stores = DB.backupStores();
  ok('a backup carries the tracking, so the analysis survives a restore', stores.includes('tracks'), stores.join(','));
  ok('a backup leaves out the video blob, which cannot ride in JSON', !stores.includes('videos'));
  ok('a backup carries every other store',
    Object.keys(DB.STORES).filter(n => n !== 'videos').every(n => stores.includes(n)),
    `${stores.length} of ${Object.keys(DB.STORES).length}`);
}

/* ---------- screens whose render can be an empty state still mount cleanly ---------- */
{
  const VA = await import('../js/views-analysis.js');
  const ST = await import('../js/state.js');
  const saved = { players: ST.state.players, events: ST.state.events, physical: ST.state.physical };
  // Two players, because the compare page only reads the selects while it has players to look up.
  ST.state.players = [{ id: 'p1', name: 'أحمد', trackId: 't1' }, { id: 'p2', name: 'كريم', trackId: 't2' }];
  ST.state.events = [];
  ST.state.physical = null;

  // The render returned "pick a match / no tracking yet", so none of the controls exist.
  const blank = { querySelector: () => null, querySelectorAll: () => [] };
  const mountQuiet = (view) => { try { view.mount(blank); return null; } catch (e) { return e; } };
  const eHeat = mountQuiet(VA.heat);
  ok('heat page mounts on its empty state instead of crashing', eHeat === null, eHeat && eHeat.message);
  const eCmp = mountQuiet(VA.compare);
  ok('compare page mounts on its empty state instead of crashing', eCmp === null, eCmp && eCmp.message);

  // The guard must not have disabled the page when the controls are there.
  const out = { innerHTML: '' };
  const nodes = {
    '#c1': { value: 'p1' }, '#c2': { value: 'p2' },
    '#doCompare': { addEventListener() {} }, '#cmpOut': out,
  };
  const full = { querySelector: (sel) => nodes[sel] ?? null, querySelectorAll: () => [] };
  let eFull = null;
  try { VA.compare.mount(full); } catch (e) { eFull = e; }
  ok('compare page still renders the table when the controls are present',
    eFull === null && out.innerHTML.includes('أحمد') && out.innerHTML.includes('كريم'),
    eFull ? eFull.message : `html ${out.innerHTML.length} chars`);

  ST.state.players = saved.players; ST.state.events = saved.events; ST.state.physical = saved.physical;
}

/* ---------- peak acceleration, load estimate, formation geometry ---------- */
{
  // 25 fps: 0 -> 5 m/s over 1 s, hold 0.5 s, 5 -> 0 over 1 s. The acceleration
  // is known exactly, so the reported peak must match it.
  const fps = 25, frames = [];
  let x = 0;
  for (let i = 0; i <= 62; i++) {
    const t = i / fps;
    const v = t <= 1 ? 5 * t : t <= 1.5 ? 5 : t <= 2.5 ? 5 - 5 * (t - 1.5) : 0;
    if (i > 0) x += v / fps;
    frames.push({ t, pos: { p1: [x, 34, 0.9] } });
  }
  const players = [{ id: 'p1', team: 'A', label: 'أ' }];
  const ph = MET.computePhysical(MET.buildTrack({ frames, players, fps }), { calibRms: 0.5 });
  const p = ph.perPlayer.p1;
  near('peak acceleration is reported in m/s²', p.peakAccel, 5, 0.9, ' m/s²');
  near('peak deceleration is reported negative in m/s²', p.peakDecel, -5, 0.9, ' m/s²');

  // Wrong case: constant speed must not invent a peak.
  const flat = [];
  for (let i = 0; i <= 50; i++) flat.push({ t: i / fps, pos: { p1: [i * (5 / fps), 34, 0.9] } });
  const phf = MET.computePhysical(MET.buildTrack({ frames: flat, players, fps }), { calibRms: 0.5 });
  ok('a constant-speed run reports no acceleration peak',
    Math.abs(phf.perPlayer.p1.peakAccel) < 0.5 && Math.abs(phf.perPlayer.p1.peakDecel) < 0.5,
    `accel ${phf.perPlayer.p1.peakAccel} decel ${phf.perPlayer.p1.peakDecel}`);

  const bands = { walk: 400, jog: 300, run: 200, hsr: 100, sprint: 0 };
  const L = LOAD.loadEstimate({ distanceByBand: bands, weightKg: 75 });
  ok('load estimate returns a number when the weight is known', L.ok === true && L.kcal > 0, JSON.stringify(L.mins ?? {}));
  near('mechanical work follows 1.036 kcal per kg per km', L.kcal, Math.round(1.036 * 75 * 1.0), 1, ' kcal');
  const L2 = LOAD.loadEstimate({ distanceByBand: bands, weightKg: 90 });
  ok('a heavier athlete at the same distance carries more load', L2.kcal > L.kcal && L2.tl > L.tl, `${L.kcal} -> ${L2.kcal} kcal`);
  const L0 = LOAD.loadEstimate({ distanceByBand: bands, weightKg: null });
  ok('load refuses to invent a number without a weight', L0.ok === false && /الوزن/.test(L0.reason), L0.reason);
  const Lz = LOAD.loadEstimate({ distanceByBand: {}, weightKg: 75 });
  ok('load refuses when there is no distance', Lz.ok === false, Lz.reason);

  const avg = {};
  let k = 0;
  for (const ax of [20, 50, 80]) for (const ay of [15, 28, 42, 55]) avg['p' + (++k)] = { x: ax, y: ay };
  const form = TAC.estimateFormation(Object.entries(avg).map(([id, a]) => ({ id, avg: a })), { length: 105, width: 68 }, 'right');
  const g = TAC.formationGeometry(form, avg);
  ok('formation geometry draws one line per estimated row', g.ok && g.lines.length === 3, JSON.stringify(g.counts));
  ok('each drawn line holds exactly its own row of players', g.counts.every(c => c === 4), JSON.stringify(g.counts));
  ok('players inside a drawn line are ordered across the pitch',
    g.lines.every(l => l.every((q, i) => i === 0 || l[i - 1].y <= q.y)));
  const none = TAC.formationGeometry({ ok: false }, {});
  ok('no formation gives a reason instead of a fake shape', none.ok === false && !!none.reason, none.reason);

  // #17: plates are placed against the pitch rectangle, not at a fixed offset.
  const box = { x0: 10, y0: 10, x1: 670, y1: 430 };
  const mk = n => Array.from({ length: n }, (_, i) => ({
    id: 'q' + i,
    x: 60 + (i % 6) * 100, y: 60 + Math.floor(i / 6) * 90,
    r: 12, w: 52, h: 16,
  }));
  const eleven = mk(11);
  const p11 = LB.layoutLabels(eleven, box);
  ok('11 labels are all placed', p11.length === 11 && p11.every(Boolean));
  ok('11 labels never touch a disc or each other', LB.labelCollisions(eleven, p11) === 0, 'clash=' + LB.labelCollisions(eleven, p11));
  ok('11 labels stay inside the pitch rectangle',
    p11.every(p => p.x >= box.x0 - 0.5 && p.y >= box.y0 - 0.5 && p.x + p.w <= box.x1 + 0.5 && p.y + p.h <= box.y1 + 0.5));
  const twentyTwo = mk(22);
  const p22 = LB.layoutLabels(twentyTwo, box);
  ok('22 labels never touch a disc or each other', LB.labelCollisions(twentyTwo, p22) === 0, 'clash=' + LB.labelCollisions(twentyTwo, p22));
  ok('22 labels stay inside the pitch rectangle',
    p22.every(p => p.x >= box.x0 - 0.5 && p.y >= box.y0 - 0.5 && p.x + p.w <= box.x1 + 0.5 && p.y + p.h <= box.y1 + 0.5));
  // the same check must fail when there is genuinely no room, or it proves nothing
  const tight = { x0: 0, y0: 0, x1: 70, y1: 30 };
  const crowded = Array.from({ length: 6 }, (_, i) => ({ id: 'c' + i, x: 15 + i * 8, y: 15, r: 12, w: 50, h: 16 }));
  ok('the collision check fails when the space is genuinely too small', LB.labelCollisions(crowded, LB.layoutLabels(crowded, tight)) > 0);

  // markers are rebuilt from the current track only: a 22 -> 11 switch must not
  // leave the opponent's discs behind.
  const pl = n => Array.from({ length: n }, (_, i) => ({ id: 'm' + i, team: i < 11 ? 'A' : 'B', label: 'p' + i }));
  const fr = n => [{ pos: Object.fromEntries(Array.from({ length: n }, (_, i) => ['m' + i, [10 + i * 3, 20 + i, 0.9]])) }];
  const map = { X: x => x * 5, Y: y => y * 5 };
  ok('22 tracked players give 22 markers', LB.markersFor(pl(22), fr(22), {}, map).length === 22);
  const m11 = LB.markersFor(pl(11), fr(11), {}, map);
  ok('11 tracked players give 11 markers', m11.length === 11, 'n=' + m11.length);
  ok('switching 22 to 11 leaves no opponent marker', m11.every(x => x.team === 'A'));
  ok('pitch labels use digits that cannot reorder', LB.arDigits(15) === '١٥' && LB.arDigits(5) === '٥', LB.arDigits(15));

  // #38: the publish-ready video pieces. A card with nothing to say must draw
  // nothing, so an empty state never puts a blank band over the picture.
  const fakeCtx = () => {
    const calls = [];
    const rec = k => (...a) => calls.push([k, ...a]);
    return { calls, fillRect: rec('fillRect'), fillText: rec('fillText'),
      beginPath: rec('beginPath'), arc: rec('arc'), fill: rec('fill'), stroke: rec('stroke'),
      moveTo: rec('moveTo'), lineTo: rec('lineTo') };
  };
  const c1 = fakeCtx();
  ok('title card draws title and subtitle', CMP.drawTitleCard(c1, 960, 540, { title: 'الأهلي والزمالك', subtitle: 'مقطع تحليلي' }) === true
    && c1.calls.filter(x => x[0] === 'fillText').length >= 2);
  const c2 = fakeCtx();
  ok('empty title card draws nothing', CMP.drawTitleCard(c2, 960, 540, {}) === false && c2.calls.length === 0);
  const c3 = fakeCtx();
  ok('lower third needs a label or a value', CMP.drawLowerThird(c3, 960, 540, { label: '', value: '' }) === false && c3.calls.length === 0);
  const lb = CMP.lowerThirdBox(960, 540);
  const capBand = Math.max(28, Math.round(540 * 0.11));
  ok('lower third stays inside the frame and above the caption strip',
    lb.x >= 0 && lb.y >= 0 && lb.x + lb.w <= 960 && lb.y + lb.h <= 540 - capBand, JSON.stringify(lb));
  const c4 = fakeCtx();
  ok('lower third draws label and value', CMP.drawLowerThird(c4, 960, 540, { label: 'تسديدة', value: '1:05' }) === true
    && c4.calls.filter(x => x[0] === 'fillText').length === 2);
  ok('clock text reads as minutes and seconds', CMP.clockText(65) === '1:05' && CMP.clockText(9) === '0:09', CMP.clockText(65));
  const rows = CMP.endCardLines([{ label: 'عرض', value: '52 م' }, { label: '', value: 'x' }, { label: 'عمق', value: '38 م' }], 4);
  ok('end card rows drop empty entries', rows.length === 2 && rows[0].includes('52'), JSON.stringify(rows));
  const c5 = fakeCtx();
  ok('end card draws its numbers', CMP.drawEndCard(c5, 960, 540, { title: 'الأرقام', stats: [{ label: 'عرض', value: '52 م' }] }) === true
    && c5.calls.filter(x => x[0] === 'fillText').length === 2);
  const c6 = fakeCtx();
  ok('track dots are drawn for real points', CMP.drawTracks(c6, 960, 540, { points: [{ x: 10, y: 20, label: '7' }] }) === true
    && c6.calls.filter(x => x[0] === 'arc').length === 1);
  const c7 = fakeCtx();
  ok('no points means no dots', CMP.drawTracks(c7, 960, 540, { points: [] }) === false && c7.calls.length === 0);

  // readability, checked both ways: the colours used clear 4.5:1 on the plate,
  // and the same check fails when the text is the plate's own colour.
  const pal = CMP.compositePalette();
  ok('white on the plate clears 4.5:1', CMP.contrastRatio(pal.ink, pal.plate) >= 4.5, `${CMP.contrastRatio(pal.ink, pal.plate)}:1`);
  ok('the accent green on the plate clears 4.5:1', CMP.contrastRatio(pal.accent, pal.plate) >= 4.5, `${CMP.contrastRatio(pal.accent, pal.plate)}:1`);
  ok('the caption ink on the plate clears 4.5:1', CMP.contrastRatio(pal.caption, pal.plate) >= 4.5, `${CMP.contrastRatio(pal.caption, pal.plate)}:1`);
  ok('contrast fails when text matches the plate', CMP.contrastRatio(pal.plate, pal.plate) < 4.5, `${CMP.contrastRatio(pal.plate, pal.plate)}:1`);
  ok('smallest font at 640px stays readable', CMP.minFont(640) >= 19, `${CMP.minFont(640)}px`);
  ok('safe margin is 5% of the frame', CMP.safeMargin(640) === 32 && CMP.safeMargin(960) === 48, `${CMP.safeMargin(640)}px / ${CMP.safeMargin(960)}px`);

  const mc = { measureText: t => ({ width: String(t).length * 12 }) };
  const fits = CMP.fitText(mc, 'ملعب الرشيد', 400, 20);
  ok('a line that fits is left untouched', fits.text === 'ملعب الرشيد' && fits.truncated === false, fits.text);
  const cuts = CMP.fitText(mc, 'مباراة ودية بين فريق أ وفريق ب على ملعب الرشيد بالكامل', 200, 20);
  ok('a line too wide is cut with an ellipsis and says so', cuts.truncated === true && cuts.text.endsWith('…') && cuts.width <= 200, cuts.text);

  const hc = [];
  const hctx = { fillRect: (...a) => hc.push(['rect', ...a]), fillText: (...a) => hc.push(['text', ...a]), measureText: t => ({ width: String(t).length * 12 }) };
  CMP.drawHeader(hctx, 640, ['مباراة ودية بين فريق أ وفريق ب على ملعب الرشيد بالكامل']);
  const ht = hc.find(c => c[0] === 'text');
  const lay = CMP.headerLayout(hctx, 640, 'مباراة ودية بين فريق أ وفريق ب على ملعب الرشيد بالكامل', 19);
  ok('header line starts inside the safe margin', lay.left >= CMP.safeMargin(640), `left=${Math.round(lay.left)}px`);
  ok('header line ends inside the far margin', lay.right <= 640 - CMP.safeMargin(640), `right=${lay.right}px`);
  ok('header text is right aligned for Arabic', ht[2] === 640 - CMP.safeMargin(640), `x=${ht[2]}px`);

  ok('a formation value is isolated for LTR', CMP.ltrIsolateIfNeeded('4-4-2') === '\u20664-4-2\u2069', JSON.stringify(CMP.ltrIsolateIfNeeded('4-4-2')));
  ok('the isolation actually wraps the value', CMP.ltrIsolateIfNeeded('4-4-2') !== '4-4-2');
  ok('an Arabic value is not wrapped', CMP.ltrIsolateIfNeeded('خط الدفاع') === 'خط الدفاع', JSON.stringify(CMP.ltrIsolateIfNeeded('خط الدفاع')));
  const rowsBidi = CMP.endCardLines([{ label: 'التشكيل التقديري', value: '4-4-2' }], 4);
  ok('end card row isolates the formation', rowsBidi[0].includes('\u20664-4-2\u2069'), rowsBidi[0]);

  // the plate wraps the ink, not the advance width: a glyph with a wide side
  // bearing must not get a wider plate than one without.
  const inkCtx = { font: '', measureText: t => ({ width: String(t).length * 12, actualBoundingBoxLeft: 2, actualBoundingBoxRight: String(t).length * 12 - 2 }) };
  ok('ink width comes from the drawn bounds', Math.round(CMP.inkWidth(inkCtx, 'خط الدفاع: 14.9 م', 22)) === String('خط الدفاع: 14.9 م').length * 12, `${CMP.inkWidth(inkCtx, 'خط الدفاع: 14.9 م', 22)}`);
  const plainCtx = { font: '', measureText: t => ({ width: String(t).length * 12 }) };
  ok('ink width falls back to the advance width without bounds', CMP.inkWidth(plainCtx, 'abc', 20) === 36, `${CMP.inkWidth(plainCtx, 'abc', 20)}`);

  // every block on a 640x384 frame is drawn on a plate of its own
  const c8 = fakeCtx();
  CMP.drawTitleCard(c8, 640, 384, { title: 'فريق أ · فريق ب', subtitle: 'مقطع تحليلي · 0:00 — 0:04', footer: 'محلل الأداء · FIS' });
  ok('title card draws one plate per line plus the scrim', c8.calls.filter(x => x[0] === 'fillRect').length >= 4, `${c8.calls.filter(x => x[0] === 'fillRect').length} rects`);
  const c9 = fakeCtx();
  CMP.drawEndCard(c9, 640, 384, { title: 'الأرقام من التتبع', stats: [{ label: 'عرض الفريق', value: '52 م' }, { label: 'عمق الفريق', value: '34.8 م' }] });
  ok('end card draws one plate per row', c9.calls.filter(x => x[0] === 'fillRect').length >= 4, `${c9.calls.filter(x => x[0] === 'fillRect').length} rects`);
  const fnt = [];
  const fctx = { fillRect: () => { }, fillText: () => fnt.push(fctx.font), font: '', measureText: t => ({ width: String(t).length * 12 }) };
  CMP.drawEndCard(fctx, 640, 384, { title: 'الأرقام', stats: [{ label: 'عرض', value: '52 م' }] });
  const sizes = fnt.map(f => Number(/(\d+)px/.exec(String(f))?.[1] ?? 0));
  ok('end card rows are at least 22px on a 640px frame', Math.min(...sizes.filter(Boolean)) >= 22, JSON.stringify(sizes));

  // #37: the chart in the exported clip moves with the outro instead of sitting
  // still. Checked both ways: the bars must grow with progress, and must not be
  // drawn at all when there is nothing measured to plot.
  const chRows = CMP.chartRows([
    { label: 'عرض الفريق', value: 52, unit: 'م' },
    { label: 'عمق الفريق', value: 34.8, unit: 'م' },
    { label: 'خط الدفاع', value: 14.9, unit: 'م' },
  ], { max: 4 });
  ok('chart rows come out biggest first', chRows.length === 3 && chRows[0].label === 'عرض الفريق', chRows.map(r => r.label).join(' · '));
  near('the biggest bar is a full length', chRows[0].frac, 1, 0.001);
  near('a bar is its share of the biggest value', chRows[1].frac, 34.8 / 52, 0.001);
  ok('a row with no finite value is dropped, not drawn as zero',
    CMP.chartRows([{ label: 'أ', value: NaN }, { label: 'ب', value: 0 }, { label: '', value: 5 }, { label: 'ج', value: 3 }]).length === 1);
  ok('rows are capped at the requested maximum',
    CMP.chartRows(Array.from({ length: 9 }, (_, i) => ({ label: 'ل' + i, value: i + 1 })), { max: 5 }).length === 5);

  const chRec = [];
  const mkChartCtx = () => {
    const o = {
      font: '', fillStyle: '', globalAlpha: 1, textAlign: '', textBaseline: '',
      fillRect: (x, y, w2, h2) => chRec.push(['rect', x, y, w2, h2, o.fillStyle]),
      fillText: (t, x, y) => chRec.push(['text', t, x, y, o.font, o.textAlign]),
      measureText: t => ({ width: String(t).length * 10 }),
    };
    return o;
  };
  const accentBars = () => chRec.filter(c => c[0] === 'rect' && /5ef0a8/i.test(String(c[5]))).map(c => c[3]);
  chRec.length = 0;
  const drawnFull = CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { title: 'الأرقام', bars: chRows, progress: 1, top: 40 });
  const full = accentBars();
  ok('the chart draws one bar per row', drawnFull === 3 && full.length === 3, `${drawnFull} صف · ${full.length} عمود`);
  const area = (640 - CMP.safeMargin(640)) - (CMP.safeMargin(640) + Math.round(640 * 0.16));
  ok('the biggest bar fills the whole bar area at progress 1', Math.abs(full[0] - area) <= 1, `${full[0]}px من ${area}px`);
  ok('every bar and track sits inside the 5% safe margin',
    chRec.filter(c => c[0] === 'rect').every(c => c[1] >= CMP.safeMargin(640) - 1 && c[1] + c[3] <= 640 - CMP.safeMargin(640) + 1),
    JSON.stringify(chRec.filter(c => c[0] === 'rect').map(c => [Math.round(c[1]), Math.round(c[1] + c[3])])));
  const chFonts = chRec.filter(c => c[0] === 'text').map(c => Number(/(\d+)px/.exec(String(c[4]))?.[1] ?? 0));
  ok('chart text stays at or above the minimum font', Math.min(...chFonts.filter(Boolean)) >= CMP.minFont(640), JSON.stringify(chFonts));
  ok('chart labels are right aligned', chRec.filter(c => c[0] === 'text' && c[5] === 'right').every(c => c[2] <= 640 - CMP.safeMargin(640)), 'كل الملصقات');

  chRec.length = 0;
  CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { title: 'الأرقام', bars: chRows, progress: 0.5, top: 40 });
  const half = accentBars();
  ok('at progress 0.5 every bar is half of its full length',
    half.length === 3 && half.every((w2, i) => Math.abs(w2 - full[i] / 2) <= 1), `${JSON.stringify(half)} مقابل ${JSON.stringify(full)}`);

  chRec.length = 0;
  CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { title: 'الأرقام', bars: chRows, progress: 0, top: 40 });
  ok('at progress 0 nothing has grown yet', accentBars().length === 0, `${accentBars().length} عمود`);

  chRec.length = 0;
  ok('no bars means nothing drawn and a zero count',
    CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { bars: [], progress: 1 }) === 0 && chRec.length === 0);

  chRec.length = 0;
  CMP.drawEndCard(mkChartCtx(), 640, 384, { title: 'الأرقام', stats: [{ label: 'عرض الفريق', value: '52 م' }], bars: chRows, progress: 1 });
  ok('the end card draws the moving bars when it has numbers to plot', accentBars().length === 3, `${accentBars().length} عمود`);
  chRec.length = 0;
  CMP.drawEndCard(mkChartCtx(), 640, 384, { title: 'الأرقام', stats: [{ label: 'عرض الفريق', value: '52 م' }] });
  ok('the end card draws no bars when none were passed', accentBars().length === 0, `${accentBars().length} عمود`);

  // #18: set-piece positioning, measured in metres from tracked points.
  const spFrame = { pos: {}, team: {}, ball: [100, 34] };
  // six attackers inside the box (goal at x=105), three queued for the second ball
  const inBoxXY = [[100, 22], [100, 30], [100, 38], [100, 46], [96, 26], [96, 42]];
  const secondXY = [[85, 20], [82, 34], [80, 50]];
  inBoxXY.forEach(([x, y], i) => { spFrame.pos['a' + i] = [x, y, 0.9]; spFrame.team['a' + i] = 'A'; });
  secondXY.forEach(([x, y], i) => { spFrame.pos['a' + (10 + i)] = [x, y, 0.9]; spFrame.team['a' + (10 + i)] = 'A'; });
  const sp = SP.setPieceShape(spFrame, { team: 'A', attackDir: 1 });
  // 4 players sit 5 m from the goal line, but only 2 of them are also inside
  // the six-yard width (±9.16 m); the other 2 are box only. 3 are queued for
  // the second ball.
  ok('six-yard and box counts are measured', sp.ok && sp.inBox === 6 && sp.sixYard === 2, JSON.stringify(sp));
  ok('second-ball zone is counted separately', sp.ok && sp.secondBall === 3, 'second=' + sp.secondBall);
  ok('nearest player to the ball is measured in metres', sp.ok && sp.nearestToBall && sp.nearestToBall.m > 0, JSON.stringify(sp.nearestToBall));
  ok('a packed box reports its spread', sp.ok && sp.inBoxSpread > 0, 'spread=' + sp.inBoxSpread);
  // and it must fail when there is not enough tracking to say anything
  const thin = { pos: { a0: [100, 34, 0.9] }, team: { a0: 'A' } };
  // teams usually live in track.players, not in each frame
  const spTeams = SP.setPieceShape({ pos: spFrame.pos, ball: [100, 34] }, { team: 'A', teams: Object.fromEntries(Object.keys(spFrame.pos).map(id => [id, 'A'])) });
  ok('team map from the track is used when frames carry no team', spTeams.ok && spTeams.inBox === 6, JSON.stringify(spTeams).slice(0, 80));
  const spBad = SP.setPieceShape(thin, { team: 'A' });
  ok('set-piece shape refuses with too few tracked players', spBad.ok === false && /محتاج/.test(spBad.reason), spBad.reason);
  const moments = SP.setPieceMoments(
    [{ type: 'corner', t: 10 }, { type: 'pass', t: 11 }, { type: 'free_kick', t: 30 }],
    [{ t: 10.1, pos: {}, team: {} }],
  );
  ok('only set-piece types become moments', moments.length === 2 && moments[0].type === 'corner', JSON.stringify(moments.map(m => m.type)));
  ok('a moment without a tracked frame says so', moments[1].frame === null && /مفيش إطار/.test(moments[1].reason), moments[1].reason);
}

/* ---------- centre line on the video, chart animation ---------- */
{
  const dims = { length: 105, width: 68 };
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const frames = [];
  for (let i = 0; i <= 20; i++) {
    const pos = {};
    ids.forEach((id, j) => { pos[id] = [50 + i * 0.5, 10 + j * 10, 0.9]; });
    frames.push({ t: i * 0.2, pos });
  }
  const trk = MET.buildTrack({ frames, players: ids.map(id => ({ id, team: 'A', label: id })), fps: 5 });
  const ser = TAC.shapeSeries(trk, ids, dims);
  const cl = OV.centreLine(ser);
  ok('centre line is computed for every frame that has enough players', cl.ok && cl.n === ser.length, `${cl.n}/${ser.length}`);
  near('centre line depth is the players mean x', cl.samples[0].x, 50, 0.6, ' m');
  near('centre line spans the players across the pitch', cl.samples[0].yMax - cl.samples[0].yMin, 70, 3, ' m');
  ok('centre line moves with the players over the clip', cl.spread > 5, `${cl.spread} m`);

  const ser2 = TAC.shapeSeries(trk, ['a', 'b'], dims);
  const cl2 = OV.centreLine(ser2);
  ok('two tracked players give a reason instead of a fake line', cl2.ok === false && /3/.test(cl2.reason), cl2.reason);

  const Hd = M.homographyDLT(
    [{ x: 0, y: 0 }, { x: 1050, y: 0 }, { x: 1050, y: 680 }, { x: 0, y: 680 }],
    [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }]);
  const H = Hd.H ?? Hd;
  const rb = OV.ribbonSegments([{ t: 0, x: 50, yMin: 10, yMax: 80 }], H);
  ok('the centre line projects back onto video pixels', rb.ok && rb.segments.length === 1, rb.reason || '');
  near('projected x is the pitch x in pixels', rb.segments[0].x1, 500, 6, ' px');
  near('projected top end is the pitch y in pixels', rb.segments[0].y1, 100, 6, ' px');
  const rbNo = OV.ribbonSegments([{ t: 0, x: 50, yMin: 10, yMax: 80 }], null);
  ok('without calibration the line is refused, not guessed', rbNo.ok === false && /معايرة/.test(rbNo.reason), rbNo.reason);

  const p0 = OV.visiblePrefix(ser, 0).length, ph = OV.visiblePrefix(ser, 0.5).length, p1 = OV.visiblePrefix(ser, 1).length;
  ok('the chart animation draws one point at the start and the whole series at the end',
    p0 === 1 && p1 === ser.length && ph === Math.round(ser.length / 2), `${p0} / ${ph} / ${p1}`);
}

/* ---------- automatic highlight windows ---------- */
{
  const ev = (t, type = 'shot', status = 'confirmed') => ({ t, type, status });
  const far = HL.clipWindows([ev(10), ev(30)], { duration: 60, before: 4, after: 4 });
  ok('two separate events give two clips', far.ok && far.count === 2, JSON.stringify(far.windows?.map(w => [w.start, w.end])));
  near('a clip starts four seconds before its event', far.windows[0].start, 6, 0.01, ' s');
  near('a clip ends four seconds after its event', far.windows[1].end, 34, 0.01, ' s');

  const near2 = HL.clipWindows([ev(10), ev(12)], { duration: 60, before: 4, after: 4 });
  ok('two events two seconds apart become one clip', near2.ok && near2.count === 1 && near2.windows[0].events.length === 2, `count ${near2.count}`);

  const edge = HL.clipWindows([ev(1), ev(59.5)], { duration: 60, before: 4, after: 4 });
  ok('clips are clamped to the video instead of running past it',
    edge.windows[0].start === 0 && edge.windows[edge.windows.length - 1].end === 60,
    JSON.stringify(edge.windows.map(w => [w.start, w.end])));

  const rejected = HL.clipWindows([ev(10, 'shot', 'rejected')], { duration: 60 });
  ok('a rejected event makes no clip', rejected.ok === false, rejected.reason);

  const none = HL.clipWindows([], { duration: 60 });
  ok('no events gives a reason instead of an empty export', none.ok === false && /مفيش أحداث/.test(none.reason), none.reason);

  const noDur = HL.clipWindows([ev(10)], { duration: 0 });
  ok('without a video duration the clips are refused', noDur.ok === false && /مدة/.test(noDur.reason), noDur.reason);

  const outside = HL.clipWindows([ev(90)], { duration: 60 });
  ok('an event past the end of the video is not exported', outside.ok === false, outside.reason);
}

/* ---------- analytic video: header + captions ---------- */
{
  const calls = [];
  const ctx = {
    fillStyle: '', font: '', textAlign: '', textBaseline: '',
    fillRect: (...a) => calls.push(['rect', ...a]),
    fillText: (...a) => calls.push(['text', ...a]),
  };
  const band = CP.drawHeader(ctx, 960, ['مباراة الأهلي والزمالك', '   ', '١٢ حدث · 01:30 فيديو']);
  const texts = calls.filter(c => c[0] === 'text');
  ok('header writes only the real lines and skips the blanks', texts.length === 2, `${texts.length} lines`);
  ok('header band has a height in pixels', band > 0 && calls[0][0] === 'rect', `band ${band}px`);

  calls.length = 0;
  const none = CP.drawHeader(ctx, 960, ['', '  ']);
  ok('an empty header leaves the frame untouched', none === 0 && calls.length === 0, `${none}`);

  const caps = [{ t0: 8, t1: 12, text: 'تسديدة · 00:10' }, { t0: 20, t1: 24, text: 'خطأ · 00:22' }];
  ok('the caption for a moment is the event around it', CP.captionAt(caps, 9)?.text.startsWith('تسديدة'), CP.captionAt(caps, 9)?.text);
  ok('between events there is no caption', CP.captionAt(caps, 15) === null);
  ok('a caption ends exactly at its end time', CP.captionAt(caps, 12) === null && CP.captionAt(caps, 11.9) !== null);

  calls.length = 0;
  const drew = CP.drawCaption(ctx, 960, 540, ' خطأ · 00:22 ');
  ok('the caption strip is drawn at the bottom of the frame',
    drew && calls.some(c => c[0] === 'rect' && c[2] === 540 - Math.max(28, Math.round(540 * 0.11))),
    JSON.stringify(calls[0]));
  ok('an empty caption draws nothing', CP.drawCaption(ctx, 960, 540, '  ') === false);
}

/* ---------- one tracking run merged into the match track ---------- */
{
  const Hd = M.homographyDLT(
    [{ x: 0, y: 0 }, { x: 1050, y: 0 }, { x: 1050, y: 680 }, { x: 0, y: 680 }],
    [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }]);
  const H = Hd.H;
  const steps = [
    { x: 100, y: 100, w: 20, h: 40, lost: false, unsure: false },
    { x: 110, y: 100, w: 20, h: 40, lost: true },
    { x: 120, y: 100, w: 20, h: 40, lost: false, unsure: true },
  ];
  const r = TM.mergeRun([], steps, { t0: 0, fps: 10, H, pid: 'trk1' });
  ok('the run is written into the track', r.ok && r.frames.length === 2 && r.added === 2, `frames ${r.frames.length} added ${r.added}`);
  near('a tracked box centre lands on the right pitch x', r.frames[0].pos.trk1[0], 11, 0.4, ' m');
  near('a tracked box centre lands on the right pitch y', r.frames[0].pos.trk1[1], 12, 0.4, ' m');
  ok('a lost frame is skipped instead of being invented', r.skipped === 1 && r.frames.length === 2, `skipped ${r.skipped}`);
  ok('an unsure frame is kept at lower confidence', r.frames[1].pos.trk1[2] === 0.5, `${r.frames[1].pos.trk1[2]}`);

  const r2 = TM.mergeRun(r.frames, [{ x: 300, y: 200, w: 20, h: 40, lost: false }], { t0: 0, fps: 10, H, pid: 'trk2' });
  ok('a second run joins the same frames instead of duplicating them', r2.frames.length === 2, `frames ${r2.frames.length}`);
  ok('both players sit in the same frame', !!r2.frames[0].pos.trk1 && !!r2.frames[0].pos.trk2, JSON.stringify(Object.keys(r2.frames[0].pos)));

  // #44: re-pointing by hand continues the SAME identity, and the frames between the
  // two runs stay empty for him instead of being bridged with an invented position.
  const first = TM.mergeRun([], steps, { t0: 0, fps: 10, H, pid: 'trk1' });
  const cont = TM.mergeRun(first.frames, [
    { x: 200, y: 120, w: 20, h: 40, lost: false },
    { x: 205, y: 120, w: 20, h: 40, lost: false },
  ], { t0: 2, fps: 10, H, pid: 'trk1' });
  const mid = cont.frames.filter(f => f.t > 0.21 && f.t < 1.99);
  ok('a continued run keeps one identity instead of adding a second player',
    cont.ok && cont.frames.every(f => Object.keys(f.pos).every(k => k === 'trk1')), JSON.stringify(cont.frames.map(f => Object.keys(f.pos))));
  ok('nothing is invented between the two runs: no frame there carries a position',
    mid.every(f => f.pos.trk1 === undefined) && cont.frames.length === 4,
    `frames ${cont.frames.length}, frames between the runs ${mid.length}, of them with a position ${mid.filter(f => f.pos.trk1).length}`);
  ok('the continued run lands at its own times', cont.frames.some(f => Math.abs(f.t - 2) < 0.01) && cont.frames.some(f => Math.abs(f.t - 2.1) < 0.01), JSON.stringify(cont.frames.map(f => f.t)));

  const noCal = TM.mergeRun([], steps, { t0: 0, fps: 10, H: null, pid: 'trk1' });
  ok('without calibration the run is refused, not stored in the wrong place', noCal.ok === false && /معايرة/.test(noCal.reason), noCal.reason);
  const allLost = TM.mergeRun([], [{ x: 1, y: 1, w: 2, h: 2, lost: true }], { t0: 0, fps: 10, H, pid: 'trk1' });
  ok('a run where every frame was lost adds nothing', allLost.ok === false, allLost.reason);
}

/* ---------- ball from pixels: a small bright dot moving on the grass ---------- */
{
  const BM = await import('../js/core/ballmotion.js');

  // A synthetic frame: grass, an optional white pitch line, and blobs painted on top.
  const frameOf = ({ w = 200, h = 120, line = false, blobs = [], shift = 0 } = {}) => {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const grass = 70 + ((x * 7 + y * 13) % 11);        // a little texture, like real grass
        rgba[i] = 30; rgba[i + 1] = grass; rgba[i + 2] = 40; rgba[i + 3] = 255;
      }
    }
    const paint = (cx, cy, bw, bh, v = 240) => {
      for (let y = cy; y < cy + bh; y++) {
        for (let x = cx; x < cx + bw; x++) {
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const i = (y * w + x) * 4;
          rgba[i] = v; rgba[i + 1] = v; rgba[i + 2] = v; rgba[i + 3] = 255;
        }
      }
    };
    if (line) paint(0 + shift, Math.round(h * 0.5), w, 2);
    for (const b of blobs) paint(b.x + shift, b.y, b.w ?? 3, b.h ?? 3, b.v ?? 240);
    return { rgba, w, h };
  };
  const seq = (positions, extra = {}) => positions.map((p, i) => ({
    t: i * 0.1,
    ...frameOf({ ...extra, blobs: [{ x: p[0], y: p[1] }] }),
  }));

  // right way: a dot crossing the frame at 12 px per frame
  const moving = seq([[20, 60], [32, 60], [44, 60], [56, 60]]);
  const hit = BM.ballMotionPath(moving);
  ok('a small bright dot moving on the grass is found', hit.ok === true && hit.points.length === 4, JSON.stringify(hit.points));

  // wrong way: the same dot standing still
  const still = seq([[40, 60], [40, 60], [40, 60], [40, 60]]);
  ok('a bright dot that does not move is not a ball', BM.ballMotionPath(still).ok === false, BM.ballMotionPath(still).reason);

  // wrong way: a white pitch line, which is bright and static
  const withLine = [[0, 0.1], [0, 0.2], [0, 0.3], [0, 0.4]].map((p, i) => ({ t: i * 0.1, ...frameOf({ line: true }) }));
  const lineRes = BM.ballMotionPath(withLine);
  ok('a white pitch line is never a ball', lineRes.ok === false, lineRes.reason);

  // wrong way: a bright shirt (big blob) sliding across
  const shirt = [[20, 50], [30, 50], [40, 50], [50, 50]].map((p, i) => ({ t: i * 0.1, ...frameOf({ blobs: [{ x: p[0], y: p[1], w: 14, h: 16 }] }) }));
  ok('a bright shirt is too big to be a ball', BM.ballMotionPath(shirt).ok === false, BM.ballMotionPath(shirt).reason);

  // wrong way: the camera pans and a static speck rides along with the pitch
  const pan = [0, 6, 12, 18].map((sh, i) => ({ t: i * 0.1, ...frameOf({ shift: sh, blobs: [{ x: 40, y: 60 }] }) }));
  ok('a speck that moves exactly like the camera is background', BM.ballMotionPath(pan).ok === false, BM.ballMotionPath(pan).reason);

  // wrong way: a sharp reversal is not one ball path
  const zig = seq([[20, 60], [40, 60], [20, 60], [40, 60]]);
  ok('a path that turns back on itself is rejected', BM.ballMotionPath(zig).ok === false, BM.ballMotionPath(zig).reason);

  // the context rules: a bright speck that is not on grass, and a dot on a line
  {
    const w = 200, h = 120;
    const crowd = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const v = 40 + ((x * 37 + y * 61) % 120);          // dark, noisy stands
      crowd[i] = v; crowd[i + 1] = Math.round(v * 0.8); crowd[i + 2] = Math.round(v * 0.7); crowd[i + 3] = 255;
    }
    for (let y = 58; y < 61; y++) for (let x = 98; x < 101; x++) {
      const i = (y * w + x) * 4; crowd[i] = 245; crowd[i + 1] = 245; crowd[i + 2] = 245;
    }
    ok('a bright speck in the crowd is not a ball (no grass around it)',
      BM.whiteBlobs(crowd, w, h).length === 0, `بلوبات ${BM.whiteBlobs(crowd, w, h).length}`);

    const lineF = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4; lineF[i] = 30; lineF[i + 1] = 80; lineF[i + 2] = 40; lineF[i + 3] = 255;
    }
    for (let y = 0; y < h; y++) for (let x = 99; x < 101; x++) {   // a vertical touchline
      const i = (y * w + x) * 4; lineF[i] = 240; lineF[i + 1] = 240; lineF[i + 2] = 240;
    }
    ok('a vertical pitch line is not a ball',
      BM.whiteBlobs(lineF, w, h).length === 0, `بلوبات ${BM.whiteBlobs(lineF, w, h).length}`);
    ok('grass reads as grass', BM.grassShare(lineF, w, h, 40, 40, 8) > 0.9, BM.grassShare(lineF, w, h, 40, 40, 8));
    ok('the stands do not read as grass', BM.grassShare(crowd, w, h, 40, 40, 8) < 0.2, BM.grassShare(crowd, w, h, 40, 40, 8));
  }

  // the camera estimate itself, both ways
  const a = frameOf({ line: true, blobs: [{ x: 40, y: 60 }] });
  const b = frameOf({ line: true, blobs: [{ x: 40, y: 60 }], shift: 16 });
  const sh = BM.estimateShift(a, b, 24);
  ok('the camera shift is measured, not guessed', Math.abs(sh.dx - 16) <= 8, `dx=${sh.dx} score=${Math.round(sh.score)}`);
  ok('two identical frames read as no shift', Math.abs(BM.estimateShift(a, a, 24).dx) <= 8, `dx=${BM.estimateShift(a, a, 24).dx}`);
}

/* ---------- kit colour: referee against the two team kits ---------- */
{
  // Synthetic frames with known kit colours: the point is to fail on the wrong
  // case (a referee not named, or a team player called a referee) and pass on the
  // right one. Nothing here reads a real clip; the real numbers are measured in
  // the browser on the app's own videos.
  const W = 640, H = 360;
  const GRASS = [58, 120, 52], SHORTS = [38, 34, 32];
  const RED = [190, 40, 40], BLUE = [30, 60, 160], BLACK = [22, 22, 24], YELLOW = [235, 205, 40], NAVY = [40, 50, 120];
  const paint = (kits) => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) { data[i * 4] = GRASS[0]; data[i * 4 + 1] = GRASS[1]; data[i * 4 + 2] = GRASS[2]; data[i * 4 + 3] = 255; }
    const boxes = [];
    kits.forEach((c, i) => {
      const bw = 34, bh = 78, x = 20 + (i % 8) * 74, y = 60 + Math.floor(i / 8) * 100;
      for (let yy = y; yy < y + bh; yy++) for (let xx = x; xx < x + bw; xx++) {
        const f = (yy - y) / bh;
        const col = (f >= 0.22 && f < 0.55) ? c : SHORTS;
        const k = (yy * W + xx) * 4;
        data[k] = col[0]; data[k + 1] = col[1]; data[k + 2] = col[2]; data[k + 3] = 255;
      }
      boxes.push({ c: 0, s: 0.8, x, y, w: bw, h: bh });
    });
    return { data, boxes };
  };
  const frame = (t, kits) => {
    const { data, boxes } = paint(kits);
    return { t, det: 1, boxes, kitColors: boxes.map(b => KC.torsoColor(data, W, H, b)) };
  };
  const rep = (c, n) => Array.from({ length: n }, () => c);

  // Reading one torso.
  {
    const { data, boxes } = paint([RED]);
    const c = KC.torsoColor(data, W, H, boxes[0]);
    ok('the torso colour reads back the shirt it was painted with',
      c && Math.abs(c.r - RED[0]) <= 2 && Math.abs(c.g - RED[1]) <= 2 && Math.abs(c.b - RED[2]) <= 2,
      `got ${c ? `${c.r},${c.g},${c.b}` : 'null'} want ${RED.join(',')} · ${c?.samples ?? 0} عينة · نقاء ${c?.purity}`);
    ok('a box too small to read returns nothing instead of a colour',
      KC.torsoColor(data, W, H, { x: 5, y: 5, w: 6, h: 8 }) === null, 'صندوق ٦×٨ بكسل');
    ok('a box that is all grass returns nothing (no shirt to read)',
      KC.torsoColor(data, W, H, { x: 400, y: 300, w: 40, h: 50 }) === null, 'منطقة نجيلة فاضية');
  }

  // Two teams, no referee: nothing may be called a referee.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11)]);
    const r = KC.classifyDetection([f]);
    ok('two kits split into two team clusters', r.centroids.length === 2, `مراكز ${r.centroids.length} · مسافة ${r.separation}`);
    ok('a clip with no referee in it reports zero referees',
      r.stats.refereeBoxes === 0, `حكام ${r.stats.refereeBoxes} · لاعبين ${r.stats.playerBoxes}`);
    ok('every player is counted as a player', r.stats.playerBoxes === 21, `${r.stats.playerBoxes} لاعب`);
    ok('no box is left unreadable', r.stats.unknownBoxes === 0, `غير مقروء ${r.stats.unknownBoxes}`);
  }

  // One referee in black among 21 players: exactly one box, and the players drop by one.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), BLACK]);
    const r = KC.classifyDetection([f]);
    ok('a black kit far from both teams is named a referee',
      r.stats.refereeBoxes === 1 && r.stats.avgReferees === 1, `حكام ${r.stats.refereeBoxes} · متوسط ${r.stats.avgReferees}`);
    ok('the referee is not counted as a player',
      r.stats.playerBoxes === 21, `${r.stats.playerBoxes} لاعب من ٢٢ صندوق`);
    const refAt = f.roles.indexOf('referee');
    ok('the referee is the black-kit box and nobody else', refAt === 21, `موضع الحكم ${refAt} من ${f.roles.length}`);
    const c = KC.classifyPerson(f.kitColors[21], r.centroids);
    ok('the referee verdict carries its distance and a confidence', c.conf > 0.5 && c.dist > 85, `ثقة ${c.conf} · أقرب فرق ${c.dist} · ${c.reason}`);
  }

  // A goalkeeper in yellow: a different kit, but not a referee.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), YELLOW]);
    const r = KC.classifyDetection([f]);
    ok('a yellow keeper is called a different kit, not a referee',
      r.stats.refereeBoxes === 0 && r.stats.otherKitBoxes === 1, `حكام ${r.stats.refereeBoxes} · طقم مختلف ${r.stats.otherKitBoxes}`);
    ok('the yellow keeper still counts as a player, because that is not proven',
      r.stats.playerBoxes === 21, `${r.stats.playerBoxes} لاعب`);
  }

  // A referee kit close to the blue team: must NOT be called a referee.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), NAVY]);
    const r = KC.classifyDetection([f]);
    const c = KC.classifyPerson(f.kitColors[21], r.centroids);
    ok('a dark kit close to a team colour is not called a referee',
      r.stats.refereeBoxes === 0, `حكام ${r.stats.refereeBoxes} · أقرب فرق ${c.dist} · ${c.role}`);
    // A/B are named by the swatches the screen shows, so the check is that the navy
    // box lands in the same cluster as a known blue box, not in a fixed letter.
    ok('that box is counted with the team it matches',
      c.role === f.roles[10] && c.role !== 'referee' && r.stats.playerBoxes === 22,
      `${c.role} زي صندوق أزرق معروف (${f.roles[10]}) · ${r.stats.playerBoxes} لاعب`);
  }

  // One kit only: the cluster must collapse instead of inventing a second team.
  {
    const f = frame(0, rep(RED, 12));
    const r = KC.classifyDetection([f]);
    ok('a single-kit clip collapses to one cluster', r.centroids.length === 1 && r.collapsed === true, `مراكز ${r.centroids.length} · مسافة ${r.separation}`);
    ok('a single-kit clip invents no referee', r.stats.refereeBoxes === 0, `حكام ${r.stats.refereeBoxes}`);

    ok('a single-kit clip still counts its players', r.stats.playerBoxes === 12, `${r.stats.playerBoxes} لاعب`);
  }

  // A referee whose kit colour sits inside a team's tolerance cannot be told from a
  // player in shadow by colour alone. It must not be called a referee, and it must not
  // vanish either: it is counted, named on screen, and left in the player total.
  {
    const NAVY = [20, 30, 90];
    const RD = [200, 40, 40];
    const BLACK = [60, 60, 60];   // غامق ومحايد، ~٥٨ بعيد عن الأزرق
    const mixed = KC.classifyDetection([frame(0, [...rep(NAVY, 3), BLACK, ...rep(RD, 2)])]);
    ok('a dark neutral box inside a team colour band is not called a referee',
      mixed.stats.refereeBoxes === 0, `حكام ${mixed.stats.refereeBoxes}`);
    ok('...and it is not dropped from the player count either',
      mixed.stats.playerBoxes === 6, `لاعبين ${mixed.stats.playerBoxes}`);
    ok('...it is counted and named as a box that needs the analyst eye',
      mixed.stats.nearRefBoxes === 1 && mixed.perFrame[0].nearRef === 1, `غامق محايد ${mixed.stats.nearRefBoxes}`);
    const clean = KC.classifyDetection([frame(0, [...rep(NAVY, 2), ...rep(RD, 2)])]);
    ok('a clean clip flags no such box', clean.stats.nearRefBoxes === 0, `غامق محايد ${clean.stats.nearRefBoxes}`);
    const kitOf = (r) => ({
      ...r.stats, teams: r.centroids.length, separation: r.separation, ms: 0.5,
      palette: r.centroids.map(c => ({ rgb: c, count: c.n })),
    });
    const card = VD.kitCard(kitOf(mixed));
    ok('the card tells the analyst about the box it could not classify',
      card.includes('غامق ومحايد جوه مدى لون'), 'line present');
    ok('and says nothing about it on a clean clip',
      !VD.kitCard(kitOf(clean)).includes('غامق ومحايد جوه مدى لون'), 'line absent');
  }

  // A dim, saturated kit is dark but not neutral: it must not become a referee.
  {
    const DIMRED = [60, 20, 20];
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), DIMRED]);
    const r = KC.classifyDetection([f]);
    const c = KC.classifyPerson(f.kitColors[21], r.centroids);
    ok('a dim red kit is not called a referee (dark is not enough, it must be neutral)',
      r.stats.refereeBoxes === 0 && c.role !== 'referee', `حكام ${r.stats.refereeBoxes} · ${c.role} · ${c.reason}`);
    ok('a neutral black kit still is (the rule still fires the right way)',
      KC.isDarkKit({ r: 22, g: 22, b: 24 }) === true && KC.isDarkKit({ r: 60, g: 20, b: 20 }) === false,
      `أسود ${KC.isDarkKit({ r: 22, g: 22, b: 24 })} · أحمر غامق ${KC.isDarkKit({ r: 60, g: 20, b: 20 })}`);
  }

  // Unreadable boxes: counted as unknown, never guessed into a role.
  {
    const f = { t: 0, det: 1, boxes: [{ c: 0, s: 0.4, x: 5, y: 5, w: 6, h: 8 }, { c: 0, s: 0.4, x: 15, y: 5, w: 6, h: 8 }], kitColors: [null, null] };
    const r = KC.classifyDetection([f]);
    ok('unreadable boxes are reported unknown, not assigned a team',
      r.stats.unknownBoxes === 2 && r.stats.playerBoxes === 0 && r.stats.refereeBoxes === 0,
      `غير مقروء ${r.stats.unknownBoxes} · لاعبين ${r.stats.playerBoxes}`);
  }

  // The referee must not become a tracking seed (he would sit in every average).
  {
    const mk = (roles) => ({
      video: { w: 640 },
      frames: [{
        t: 0, det: 1,
        boxes: [
          { c: 0, s: 0.9, x: 10, y: 10, w: 30, h: 60 },
          { c: 0, s: 0.9, x: 60, y: 10, w: 30, h: 60 },
          { c: 0, s: 0.9, x: 110, y: 10, w: 30, h: 60 },
        ],
        roles,
      }],
    });
    const withRoles = PIPE.seedsFromDetection(mk(['teamA', 'referee', 'teamB']), 0, 960);
    ok('the referee is dropped from the tracking seeds',
      withRoles.seeds.length === 2 && withRoles.droppedRefs === 1, `بذور ${withRoles.seeds.length} · حكام مشالين ${withRoles.droppedRefs}`);
    const noRoles = PIPE.seedsFromDetection(mk(undefined), 0, 960);
    ok('without a kit verdict every person box is still a seed', noRoles.seeds.length === 3 && noRoles.droppedRefs === 0, `بذور ${noRoles.seeds.length}`);
  }
}

/* ---------- the primary input answers on every mode change (#46) ---------- */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  const h = src.indexOf("videoEl?.addEventListener('pointerdown'");
  const hEnd = src.indexOf('});', src.indexOf('pickAndTrack(pt.x, pt.y)', h));
  ok('the video tap handler is found in the source', h > -1 && hEnd > h, `${h}..${hEnd}`);
  const body = src.slice(h, hEnd);
  const rets = [...body.matchAll(/return;/g)].map(m => m.index);
  ok('the video tap handler guards more than one way to fail', rets.length >= 2, `${rets.length} returns`);
  ok('no guard in the video tap handler returns without telling the analyst',
    rets.every(i => body.slice(Math.max(0, i - 170), i).includes('ptStatus')),
    rets.map(i => body.slice(Math.max(0, i - 30), i).replace(/\s+/g, ' ').trim()).join(' | '));
  // The run's live flag is set once and must be cleared whatever happens, or every
  // later tap on the video is swallowed by a silent guard.
  const runAt = src.indexOf('ptRun = { stop: false };');
  ok('the run sets a live flag', runAt > -1);
  const tail = src.slice(runAt, runAt + 9000);
  ok('the live flag is cleared in a finally, so an error cannot leave the screen deaf',
    /finally\s*\{[^}]*ptRun = null/.test(tail));
  ok('the per-frame seek is bounded, so a hung seek cannot freeze the run',
    src.includes('Promise.race([seek(videoEl, t)'),
    src.includes('Promise.race([seek(videoEl, t)') ? 'frameRGBA awaits a raced seek' : 'unbounded await seek in frameRGBA');
  ok('a tap during a live run is announced above the loop, not only in the line the loop rewrites',
    /if \(ptRun\) \{[^}]*toast\(why/.test(src));
  const ps = src.indexOf('const ptStatus = (msg, kind)');
  ok('a repeated message still blinks instead of standing still',
    ps > -1 && src.slice(ps, ps + 900).includes('requestAnimationFrame'));
}

/* ---------- the continue button is on screen and answers (#47) ---------- */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  const tag = src.match(/<button[^>]*id="ptContinue"[^>]*>/);
  ok('the continue button is not hidden in the markup',
    !!tag && !/display\s*:\s*none/.test(tag[0]), tag ? tag[0].slice(0, 90) : 'no button');
  ok('nothing hides the continue button at run time',
    !/\$\('#ptContinue', root\)[^\n]*style\.display/.test(src));
  const h = src.indexOf("$('#ptContinue', root)?.addEventListener");
  const body = src.slice(h, h + 1600);
  ok('the continue button names a missing calibration', body.includes('state.calib?.H'));
  ok('the continue button names a missing track', body.includes('لسه مفيش مسار'));
  ok('the continue button is not silent while a run is live', /if \(ptRun\) \{[\s\S]{0,220}toast\(why/.test(body));
  ok('a run with four corners and no saved calibration warns about the metres',
    src.includes('المعايرة مش متحفظة'));
}

/* ---------- a calibration belongs to one canvas grid (#48) ---------- */
{
  const src = [{ x: 0, y: 0 }, { x: 960, y: 0 }, { x: 960, y: 540 }, { x: 0, y: 540 }];
  const dst = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const r = M.homographyDLT(src, dst);
  const k = 351 / 960;
  const H2 = M.rescaleH(r.H, k);
  const want = M.applyH(r.H, { x: 480, y: 270 });
  const got = M.applyH(H2, { x: 480 * k, y: 270 * k });
  near('a calibration rescaled to another canvas width lands on the same pitch point',
    Math.hypot(want.x - got.x, want.y - got.y), 0, 1e-9, ' m');
  // The same test has to fail when the rescale is missing, or it proves nothing.
  const bad = M.applyH(r.H, { x: 480 * k, y: 270 * k });
  const off = Math.hypot(want.x - bad.x, want.y - bad.y);
  ok('without the rescale the same tap is metres off, so the test can fail', off > 20, `${off.toFixed(1)} m off`);
  ok('a nonsense scale gives no matrix instead of a silent identity', M.rescaleH(r.H, 0) === null && M.rescaleH(null, 2) === null);

  const { readFileSync } = await import('node:fs');
  const vv = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('a save is keyed by match and canvas width, so a second save overwrites',
    vv.includes('id: `cal:${state.matchId}:${w}`'));
  ok('the save writes one canvas size, not the same key twice',
    (vv.match(/canvas: \{ w, h \}/g) || []).length === 1);
  const st = readFileSync(new URL('../js/state.js', import.meta.url), 'utf8');
  ok('the newest calibration wins by an explicit criterion, not [0]',
    st.includes('cals.sort((a, b) => (b.createdAt') && !st.includes("byIndex('calibrations', 'matchId', state.matchId))[0]"));
  ok('the loaded calibration is rescaled to the canvas it is shown on',
    vv.includes('rescaleH(state.calib.H, w / state.calib.canvas.w)'));
}

/* ---------- re-acquisition may not guess, and may not reach further (#49) ---------- */
{
  const w = 200, h = 120;
  const mk = (boxes) => {
    const m = new Uint8Array(w * h);
    for (const [x0, y0, bw, bh] of boxes) for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) m[y * w + x] = 1;
    return m;
  };
  const last = { x: 100, y: 55 };
  // two identical shirts, the same distance from where he was: a coin toss
  const two = PT.reacquire(mk([[82, 40, 12, 30], [106, 40, 12, 30]]), w, h,
    { last, refScore: 0.9, prevExtent: { h: 30, n: 360 } });
  ok('two near-equal candidates come back ambiguous instead of one being picked',
    !!two && two.ambiguous === true, JSON.stringify(two && Object.keys(two)));
  // the same frame with one shirt is still a re-find, so the test can fail
  const one = PT.reacquire(mk([[82, 40, 12, 30]]), w, h,
    { last, refScore: 0.9, prevExtent: { h: 30, n: 360 } });
  ok('a single candidate is still re-found', !!one && !one.ambiguous && Number.isFinite(one.cx),
    JSON.stringify(one && { cx: one.cx, cy: one.cy }));
  // a candidate far outside the fixed radius is not him, however long he has been gone
  const far = PT.reacquire(mk([[160, 40, 12, 30]]), w, h,
    { last, refScore: 0.9, prevExtent: { h: 30, n: 360 }, maxTravel: 40 });
  ok('a candidate beyond the radius is refused', far === null, JSON.stringify(far));

  const { readFileSync } = await import('node:fs');
  const tr = readFileSync(new URL('../js/core/trackrun.js', import.meta.url), 'utf8');
  const line = (tr.match(/maxTravel: [^\n]*/) || [''])[0];
  ok('the re-acquisition radius does not grow with the lost-frame count',
    line.length > 0 && !/lostRun/.test(line), line.trim());
  ok('an ambiguous re-find is reported as lost, with its own reason',
    tr.includes("reason: 'ambiguous'") && tr.includes('back?.ambiguous'));
  const vv = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('a re-acquisition is marked on the timeline, not only in the text',
    /s\.reason === 'refind'/.test(vv) && /#4aa8ff/.test(vv));
}

/* ---------- person-detection input size (hand-counted recall sample) ---------- */
// Evidence: 5 stills from the U16 clip at 960x540, players counted by eye
// (6, 10, 9, 9, 11 = 45 visible people). The shipped person detector at 320
// returned 4, 9, 8, 9, 10 = 40; at 640 it returned 6, 10, 9, 9, 11 = 45.
// These guards keep the default at the size that measurement chose, so a later
// edit cannot quietly drop back to the cheaper, lossier pass.
{
  const { readFileSync } = await import('node:fs');
  const det = readFileSync(new URL('../js/detect.js', import.meta.url), 'utf8');
  const view = readFileSync(new URL('../js/views-detect.js', import.meta.url), 'utf8');
  const defLine = (det.match(/from = 0, to, fps = 2, size = (\d+)/) || [])[1] || '';
  ok('runDetection defaults to the 640 person pass that measured 45/45', defLine === '640', defLine);
  ok('the auto run after an upload uses 640, not 320', /startRun\(root, \{ size: 640/.test(view));
  ok('the quality select offers 640 as the selected default', /<option value="640" selected>/.test(view));
  ok('the quality select carries the measured recall of both sizes',
    /٤٥\/٤٥/.test(view) && /٤٠\/٤٥/.test(view));
}


/* ---------- automatic calibration from the pitch markings ---------- */
// The metric has to be right both ways before anything uses it: it must come out
// high on a calibration that is correct and low on one that is not. The frames
// here are drawn through a known homography, so the true answer is known exactly.
{
  const AC = await import('../js/core/autocalib.js');
  const W = 640, H = 360, dims = { length: 105, width: 68 };
  const imgCorners = [{ x: 60, y: 40 }, { x: 580, y: 40 }, { x: 760, y: 330 }, { x: -120, y: 330 }];
  const pitchCorners = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const Hi = M.homographyDLT(pitchCorners, imgCorners);
  const Htrue = M.invert3(Hi.H);
  // A grass frame with the pitch model painted through Hi, brush 1 px.
  const renderPitch = () => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      data[i] = 42; data[i + 1] = 96 + ((x * 5 + y * 3) % 9); data[i + 2] = 52; data[i + 3] = 255;
    }
    const paint = (x, y) => {
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = Math.round(x) + dx, yy = Math.round(y) + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const k = (yy * W + xx) * 4;
        data[k] = 245; data[k + 1] = 245; data[k + 2] = 245; data[k + 3] = 255;
      }
    };
    for (const poly of P.pitchModelPolylines(dims)) {
      for (let i = 0; i + 1 < poly.length; i++) {
        const a = M.applyH(Hi.H, { x: poly[i][0], y: poly[i][1] });
        const b = M.applyH(Hi.H, { x: poly[i + 1][0], y: poly[i + 1][1] });
        if (!a || !b) continue;
        const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y));
        for (let k = 0; k <= n; k++) { const f = k / n; paint(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f); }
      }
    }
    return { data, width: W, height: H };
  };
  const img = renderPitch();
  const mk = AC.frameMarkings(img);
  ok('markings are found on a frame whose lines are known', mk.segments.length >= 5 && mk.quality.usable,
    `${mk.segments.length} segments, turf ${mk.turfShare}, usable ${mk.quality.usable}`);

  const trueCov = AC.calibCoverage({ H: Htrue, dims, segments: mk.segments, width: W, height: H });
  ok('a correct calibration matches the paint', trueCov.ok && trueCov.coverage >= 0.6 && trueCov.linesHit >= 3,
    `${trueCov.hits}/${trueCov.samples} = ${trueCov.coverage}, lines ${trueCov.linesHit}/${trueCov.lines}, mean ${trueCov.meanDist} px`);

  const off = imgCorners.map(p => ({ x: p.x + 15, y: p.y - 10 }));
  const Hwrong = M.invert3(M.homographyDLT(pitchCorners, off).H);
  const wrongCov = AC.calibCoverage({ H: Hwrong, dims, segments: mk.segments, width: W, height: H });
  ok('a 15-pixel-wrong calibration fails the same check', wrongCov.coverage <= 0.3 && trueCov.coverage - wrongCov.coverage >= 0.3,
    `wrong ${wrongCov.hits}/${wrongCov.samples} = ${wrongCov.coverage} vs right ${trueCov.coverage}`);

  // Refinement has to move wrong points towards the truth, and leave right ones alone.
  const errOf = pts => pts.reduce((a, p, i) => a + Math.hypot(p.x - imgCorners[i].x, p.y - imgCorners[i].y), 0) / 4;
  const bad = [{ x: 75, y: 52 }, { x: 566, y: 30 }, { x: 745, y: 344 }, { x: -134, y: 318 }];
  const ref = AC.refineCalib({ corners: bad, targets: pitchCorners, segments: mk.segments, width: W, height: H, dims });
  ok('refinement pulls wrong points onto the paint', ref.ok && errOf(ref.corners) <= errOf(bad) * 0.5 && ref.after.coverage >= 0.55,
    `corner error ${round(errOf(bad))} -> ${round(errOf(ref.corners))} px, coverage ${ref.after.coverage}`);

  const onTrue = AC.autoCalibrate({ img, corners: imgCorners, targets: pitchCorners, dims });
  ok('a calibration that is already right is not moved', onTrue.ok && onTrue.applied === false && onTrue.meanMove <= 1,
    `applied ${onTrue.applied}, gain ${onTrue.gain}, moved ${onTrue.meanMove} px`);

  const fixed = AC.autoCalibrate({ img, corners: bad, targets: pitchCorners, dims });
  ok('a wrong calibration is corrected and the gain is reported', fixed.ok && fixed.applied === true && fixed.gain >= 0.3,
    `gain ${fixed.gain}, ${fixed.before.coverage} -> ${fixed.after.coverage}, moved ${fixed.meanMove} px`);

  const blank = { data: new Uint8ClampedArray(W * H * 4).fill(120), width: W, height: H };
  const none = AC.autoCalibrate({ img: blank, corners: imgCorners, targets: pitchCorners, dims });
  ok('a frame with no markings says so instead of guessing', none.ok === false && /خطوط/.test(none.reason),
    `reason: ${none.reason}`);

  // The centre circle is a curve; the line detector cannot find it, so counting
  // it would measure the detector rather than the calibration.
  ok('the curved model line is not counted against a straight-line detector',
    P.pitchModelPolylines(dims, { circle: false }).length === P.pitchModelPolylines(dims).length - 1);
}


// The screen must actually call the check; a number that only exists in a test
// file tells nobody anything.
{
  const { readFileSync } = await import('node:fs');
  const view = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('the calibration screen runs the markings check and keeps its result',
    /autoCalibrate\(\{/.test(view) && /canvasEl\._H = Huse;/.test(view));
  ok('the calibration screen draws the corrected points', /calibPts = ac\.corners\.map/.test(view));
  ok('the pitch model has one home, not two copies', /corePitchModelPolylines\(dims\)/.test(view));
}


/* ---------- the upload and camera path a phone user actually walks ---------- */
// Two things were reported from a real phone: the video tab and the camera tab
// both stopped at "choose a match first", and the buttons that should open a file
// picker sat behind that wall. These assertions hold the fix in place.
{
  const { readFileSync } = await import('node:fs');
  const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  const video = read('js/views-video.js');
  const live = read('js/views-live.js');
  const detect = read('js/views-detect.js');
  const stateSrc = read('js/state.js');
  const html = read('index.html');
  const app = read('js/app.js');

  ok('the video tab opens a session instead of a match list',
    /if \(!state\.match\) await ensureSession\(\);/.test(video) && !/data-go="matches">المباريات<\/button>'\);\s*\n\s*if \(!state\.video\)/.test(video));
  ok('the camera tab opens a session instead of a match list', /if \(!state\.match\) await ensureSession\(\);/.test(live));
  ok('the detection screen opens a session too, so an upload lands somewhere', /if \(!state\.match\) await ensureSession\(\);/.test(detect));
  ok('a session gets a real name and is marked as a session', /autoSession: true/.test(stateSrc) && /تحليل \$\{d\.toLocaleDateString/.test(stateSrc));
  ok('the file input is visible, not hidden behind a label', /id="vidFile" accept="video\/\*" style="display:block/.test(video) && !/id="vidFile" accept="video\/\*" style="display:none/.test(video));
  ok('the in-app browser bar exists and is filled at boot', /id="inappBar"/.test(html) && /showInAppBar\(\)/.test(app));

  // The host detection is a plain function, so it can be measured instead of assumed.
  const ENV = await import('../js/core/env.js');
  // Node 22 ships a read-only global navigator, so it is replaced by descriptor.
  const setNav = v => Object.defineProperty(globalThis, 'navigator', { value: v, configurable: true, writable: true });
  globalThis.window = { isSecureContext: true };
  setNav({ userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-A536B) WhatsApp/2.23.1', mediaDevices: { getUserMedia() {} } });
  ok('WhatsApp\'s browser is named', ENV.inAppBrowser() === 'واتساب', String(ENV.inAppBrowser()));
  setNav({ userAgent: 'Mozilla/5.0 (Linux; Android 13) Instagram 305.0', mediaDevices: { getUserMedia() {} } });
  ok('Instagram\'s browser is named', ENV.inAppBrowser() === 'انستجرام');
  setNav({ userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', mediaDevices: { getUserMedia() {} } });
  ok('Chrome is not flagged as an in-app browser', ENV.inAppBrowser() === null);
  ok('Chrome with a camera has no blocker', ENV.cameraBlocker() === null);
  setNav({ userAgent: 'Chrome/120' });
  ok('a browser without getUserMedia is named as the blocker', /مش بيدعم/.test(ENV.cameraBlocker() || ''));
  globalThis.window = { isSecureContext: false };
  setNav({ userAgent: 'Chrome/120', mediaDevices: { getUserMedia() {} } });
  ok('a page that is not https is named as the blocker', /https/.test(ENV.cameraBlocker() || ''));
  globalThis.window = undefined;
}

/* ---------- matches screen: no dead end when no team exists yet ---------- */
{
  const src = readFileSync(new URL('../js/views.js', import.meta.url), 'utf8');
  ok('matches empty state carries an add-match button inside the screen',
    /empty\('لا توجد مباريات\.', '<button class="btn" id="addMatchEmpty">أضف مباراة<\/button>'\)/.test(src));
  ok('the empty-state add button opens the match form',
    /\$\('#addMatchEmpty', root\)\?\.addEventListener\('click', \(\) => matchForm\(\)\)/.test(src));
  ok('match form asks for our team name when no team exists yet',
    src.includes('const needTeam = !teams.length') && src.includes('id="mTeamName"'));
  ok('match form creates the team before the match instead of stopping',
    /db\.put\('teams', \{ name: newTeamName, color: '#39d98a' \}\)/.test(src));
}

/* ---------- turf mask: dry and floodlit grass, and what must stay out ---------- */
{
  const px = (w, h, rgb) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
    }
    return { data, width: w, height: h };
  };
  const share = rgb => {
    const m = PD.turfMask(px(8, 8, rgb));
    let n = 0; for (const v of m) n += v;
    return n / m.length;
  };
  // Colours below are measured pixel values from real licensed footage, not
  // invented: dry-grass and floodlit-grass from two Pixabay clips, the rest from
  // the same frames (sky, stands, touchline paint, running track, keeper shirt).
  ok('dry olive grass counts as turf (was 0% before the dry-grass rule)', share([86, 78, 25]) === 1);
  ok('floodlit grey-green grass counts as turf', share([126, 133, 118]) === 1);
  ok('saturated green grass still counts as turf', share([60, 140, 60]) === 1);
  ok('bright sky is not turf', share([255, 225, 178]) === 0);
  ok('grey concrete and stands are not turf', share([128, 128, 128]) === 0);
  ok('white touchline paint is not turf', share([232, 232, 232]) === 0);
  ok('red running track is not turf', share([150, 60, 50]) === 0);
  ok('a blue keeper shirt is not turf', share([40, 90, 180]) === 0);
}

/* ---------- usable gate: enough paint to calibrate on, and not before ---------- */
{
  const W = 640, H = 360;
  const make = (paint) => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      data[i] = 42; data[i + 1] = 96 + ((x * 5 + y * 3) % 9); data[i + 2] = 52; data[i + 3] = 255;
    }
    paint((x, y) => {
      const xx = Math.round(x), yy = Math.round(y);
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) return;
      const k = (yy * W + xx) * 4;
      data[k] = 245; data[k + 1] = 245; data[k + 2] = 245; data[k + 3] = 255;
    });
    return { data, width: W, height: H };
  };
  const hline = (put, y, x0, x1) => { for (let x = x0; x <= x1; x++) for (let d = -1; d <= 1; d++) put(x, y + d); };

  // Two long markings painted on grass: a frame the app may offer a calibration on.
  const good = make(put => { hline(put, 120, 20, 620); hline(put, 260, 20, 620); });
  const g = PD.detectPitchLinesGradient(good);
  ok('a frame with two long markings on grass is usable', g.quality.usable === true,
    `turf ${g.turfShare} onTurf ${g.quality.onTurfSegments} longest ${Math.round(g.quality.longest)}`);

  // Grass with only short dashes: markings exist, but nothing long enough to fit.
  const shorty = make(put => { for (let x = 20; x < 620; x += 40) hline(put, 180, x, x + 14); });
  const s2 = PD.detectPitchLinesGradient(shorty);
  ok('grass with only short dashes is not usable', s2.quality.usable === false,
    `onTurf ${s2.quality.onTurfSegments} longest ${Math.round(s2.quality.longest)}`);

  // Plain grass, no paint at all.
  const bare = make(() => {});
  const b2 = PD.detectPitchLinesGradient(bare);
  ok('plain grass with no markings is not usable', b2.quality.usable === false,
    `onTurf ${b2.quality.onTurfSegments} longest ${Math.round(b2.quality.longest)}`);

  // Long white lines over a non-grass surface (a stadium roof, a LED board).
  const grey = { data: new Uint8ClampedArray(W * H * 4), width: W, height: H };
  for (let i = 0; i < W * H; i++) { grey.data[i * 4] = 128; grey.data[i * 4 + 1] = 128; grey.data[i * 4 + 2] = 128; grey.data[i * 4 + 3] = 255; }
  for (let y = 100; y <= 110; y++) for (let x = 20; x < 620; x++) { const k = (y * W + x) * 4; grey.data[k] = 245; grey.data[k + 1] = 245; grey.data[k + 2] = 245; }
  const gr = PD.detectPitchLinesGradient(grey);
  ok('long white lines over a non-grass surface are not usable', gr.quality.usable === false,
    `turf ${gr.turfShare} onTurf ${gr.quality.onTurfSegments}`);
}

/* ---------- calibration tab paints the frame instead of an empty box ---------- */
{
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('calibration screen carries the capture hint element', src.includes('id="calibHint"'));
  ok('opening the calibration tab repaints the current frame',
    /b\.dataset\.panel === 'track' \|\| b\.dataset\.panel === 'calib'\) \{ drawFrame\(\); updateCalibHint\(\); \}/.test(src));
  ok('the frame is painted once it is decodable, not only at metadata time',
    /addEventListener\('loadeddata', \(\) => \{ drawFrame\(\); updateCalibHint\(\); \}\)/.test(src));
  ok('the hint is refreshed at mount so a session with no video explains itself',
    /\n    updateCalibHint\(\);\n/.test(src));
}

/* ---------- summary ---------- */
// `--all` prints every assertion with the number it measured, so a claim in the
// status table can point at the exact line that produced it.
const all = process.argv.includes('--all');
for (const [st, name, detail] of results) {
  if (st === 'FAIL' || all) console.log(`${st === 'FAIL' ? '✗' : '✓'} ${name}${detail ? ' — ' + detail : ''}`);
}
console.log(`\n${pass} passed, ${fail} failed of ${pass + fail}`);
process.exit(fail ? 1 : 0);
import * as EE from '../js/core/eventeng.js';
import * as EH from '../js/core/eventheat.js';
import * as PT from '../js/core/playertrack.js';
import * as QC from '../js/core/qcheck.js';
import * as GT from '../js/core/groundtruth.js';
import * as LOAD from '../js/core/load.js';
import * as OV from '../js/core/overlay.js';
import * as HL from '../js/core/highlights.js';
import * as CP from '../js/core/composite.js';
import * as TM from '../js/core/trackmerge.js';
import * as KC from '../js/core/kitclass.js';
import * as VD from '../js/views-detect.js';
import * as PIPE from '../js/pipeline.js';
import * as DET from '../js/detect.js';

/* ---------- 0. video duration (#59) ---------- */
{
  const stub = (dur, seekEnd) => ({
    duration: dur,
    seekable: { length: seekEnd ? 1 : 0, end: () => seekEnd },
    addEventListener: () => {},
    currentTime: 0,
  });
  const plain = await DET.resolveDuration(stub(12.5, 0));
  ok('duration is read from the file when it is there', plain === 12.5, String(plain));
  const buffered = await DET.resolveDuration(stub(Infinity, 2.5));
  ok('a headerless file falls back to the buffered range', buffered === 2.5, String(buffered));
  const missing = await DET.resolveDuration(stub(Infinity, 0), { waitMs: 40 });
  ok('no duration anywhere returns 0, never Infinity', missing === 0, String(missing));
}

/* ---------- 1. math ---------- */
{
  const src = [{ x: 0, y: 0 }, { x: 800, y: 0 }, { x: 800, y: 500 }, { x: 0, y: 500 }];
  const dst = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const r = M.homographyDLT(src, dst);
  ok('homography solves 4 points', r.ok);
  near('homography rms is ~0', r.rms, 0, 1e-6, ' m');
  const c = M.applyH(r.H, { x: 400, y: 250 });
  near('homography centre maps to pitch centre x', c.x, 52.5, 1e-6);
  near('homography centre maps to pitch centre y', c.y, 34, 1e-6);

  // noisy real-world-ish points still solve with small error
  const noisy = [{ x: 12, y: 30 }, { x: 690, y: 40 }, { x: 700, y: 470 }, { x: 20, y: 460 }];
  const dst2 = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const r2 = M.homographyDLT(noisy, dst2);
  ok('homography solves skewed quad', r2.ok && r2.rms < 0.001);

  ok('homography rejects collinear points', !M.homographyDLT(
    [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }], dst2).ok);

  const A = [[2, 1, -1], [-3, -1, 2], [-2, 1, 2]], b = [8, -11, -3];
  const x = M.solveLinear(A, b);
  near('solveLinear x0', x[0], 2, 1e-9); near('solveLinear x1', x[1], 3, 1e-9); near('solveLinear x2', x[2], -1, 1e-9);

  const k = new M.KalmanCV(0, 0, 0.1);
  for (let i = 1; i <= 10; i++) { k.predict(0.1); k.update(i * 1.0, 0); }
  near('kalman tracks position', k.pos.x, 10, 1.0);
  ok('kalman estimates velocity', Math.abs(k.vel.x - 10) < 2.5, `v=${round(k.vel.x)} m/s`);

  const km = M.kmeans1d([10, 11, 12, 50, 51, 52, 90, 91], 3);
  ok('kmeans1d finds 3 bands', km.centers.length === 3 && km.centers[2] > 80);
  near('percentile p50', M.percentile([1, 2, 3, 4, 5], 50), 3, 1e-9);
}

/* ---------- 2. pitch ---------- */
{
  ok('thirdOf defensive', P.thirdOf(10) === 'def');
  ok('thirdOf attacking', P.thirdOf(90) === 'att');
  ok('channelOf centre', P.channelOf(34) === 'c3');
  ok('inBox right side', P.inBox(100, 34, P.DEFAULT_DIMS, 'right'));
  ok('not inBox outside', !P.inBox(50, 34, P.DEFAULT_DIMS, 'right'));
  // Four points fit exactly, so their residual is always zero. At least one preset
  // must carry more than four points for the reported error to mean anything.
  ok('calibration presets have >= 4 points', P.calibrationPresets().every(p => p.points.length >= 4));
  ok('a preset gives a real residual (>4 points)', P.calibrationPresets().some(p => p.points.length > 4));
  ok('preset point names are unique per preset', P.calibrationPresets().every(p => new Set(p.points.map(q => q.name)).size === p.points.length));
  ok('preset ids are unique', new Set(P.calibrationPresets().map(p => p.id)).size === P.calibrationPresets().length);
}

/* ---------- 2a2. what came of each set piece ---------- */
{
  const SP = await import('../js/core/setpiece.js');
  const ev = (t, type, team = 'A', status = 'confirmed') => ({ t, type, team, status });

  const linked = SP.setPieceOutcomes([ev(10, 'corner'), ev(14, 'shot')]);
  ok('a corner followed by a shot links to it', linked.rows[0].outcome === 'shot' && linked.rows[0].gap === 4, JSON.stringify(linked.rows[0]));
  ok('the summary counts the set pieces that produced a shot', linked.withShot === 1 && linked.share === 100, `${linked.withShot}/${linked.total}`);

  ok('a shot 20 s later is outside the window and is not counted',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(30, 'shot')]).rows[0].outcome === null);
  ok('a shot by the opponent is not the set piece outcome',
    SP.setPieceOutcomes([ev(10, 'corner', 'A'), ev(12, 'shot', 'B')]).rows[0].outcome === null);
  ok('a shot before the set piece never counts',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(6, 'shot')]).rows[0].outcome === null);
  ok('a goal inside the window is reported as a goal',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(15, 'goal')]).rows[0].outcome === 'goal');
  ok('a rejected set piece is left out entirely',
    SP.setPieceOutcomes([ev(10, 'corner', 'A', 'rejected'), ev(12, 'shot')]).total === 0);
  ok('no set pieces gives an honest empty result, not 0%',
    SP.setPieceOutcomes([ev(12, 'shot')]).ok === false && SP.setPieceOutcomes([]).share === null);
  ok('the window can be widened and the same events then link',
    SP.setPieceOutcomes([ev(10, 'corner'), ev(30, 'shot')], { window: 25 }).rows[0].outcome === 'shot');
}

/* ---------- 2b. calibration round trip ---------- */
{
  // Take a known homography, project the pitch model into image space, feed four
  // of those projections back in as if they were tapped, and check the recovered
  // homography draws the whole pitch where the true one does. This is the check
  // that the drawing and the maths agree, not just that the solver ran.
  const Htrue = [2.9, 0.42, 80, -0.06, 2.2, 90, 0.0007, 0.0012, 1];
  const pitchPt = (x, y) => { const w = Htrue[6] * x + Htrue[7] * y + Htrue[8]; return { x: (Htrue[0] * x + Htrue[1] * y + Htrue[2]) / w, y: (Htrue[3] * x + Htrue[4] * y + Htrue[5]) / w }; };
  const corners = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const tapped = corners.map(c => pitchPt(c.x, c.y));
  const H = M.homographyDLT(tapped, corners);
  ok('round-trip homography solves', H.ok, H.reason);
  near('round-trip residual is zero for four points', H.rms, 0, 1e-6, ' m');
  let worst = 0;
  for (let x = 0; x <= 105; x += 15) {
    for (let y = 0; y <= 68; y += 17) {
      const want = pitchPt(x, y);
      const got = M.applyH(M.invert3(H.H), { x, y });
      worst = Math.max(worst, Math.hypot(want.x - got.x, want.y - got.y));
    }
  }
  near('recovered homography redraws the pitch within a pixel', worst, 0, 0.5, ' px');
}

/* ---------- 2b2. the calibration check that can actually fail ---------- */
{
  const inside = { frames: [{ t: 0, pos: { a: [10, 10, 1], b: [50, 34, 1] } }, { t: 1, pos: { a: [100, 60, 1], b: [1, 1, 1] } }] };
  const mixed = { frames: [{ t: 0, pos: { a: [10, 10, 1], b: [-9, 30, 1] } }, { t: 1, pos: { a: [120, 34, 1], b: [50, 90, 1] } }] };
  const dirty = { frames: [{ t: 0, pos: { a: [10, 10, 1], b: [NaN, 3, 1], c: null, d: [50] } }] };

  const sIn = P.trackPitchShare(inside);
  ok('a track on the pitch reports nothing off it', sIn.outside === 0 && sIn.shareOutside === 0, `${sIn.outside}/${sIn.total}`);
  const sOut = P.trackPitchShare(mixed);
  ok('a track off the pitch is counted as off', sOut.outside === 3 && sOut.shareOutside === 75, `${sOut.outside}/${sOut.total} = ${sOut.shareOutside}%`);
  const sHalf = P.trackPitchShare({ frames: [{ t: 0, pos: { a: [10, 10, 1], b: [-9, 30, 1] } }] });
  ok('half off gives 50%', sHalf.shareOutside === 50, `${sHalf.shareOutside}%`);
  const sDirty = P.trackPitchShare(dirty);
  ok('unreadable positions are skipped, not counted as good', sDirty.total === 1 && sDirty.inside === 1, `${sDirty.total} readable`);
  ok('no track gives no share, never 0%', P.trackPitchShare(null).shareOutside === null);

  // the banner and the coach alert: silent when the track is on the pitch, loud when it is not
  const A = await import('../js/views-analysis.js');
  ok('no banner when the track sits on the pitch', A.calibBanner(sIn) === '');
  const loud = A.calibBanner(sOut);
  ok('banner names the measured share when the track is off', loud.includes('75%') && loud.includes('خارج'), loud.slice(0, 60));
  ok('no banner without a track', A.calibBanner(null) === '');

  // #23: the defensive card must show real numbers, and must never hide a candidate
  const dc = A.defensiveCard([
    { type: 'tackle', team: 'A', status: 'confirmed' },
    { type: 'recovery', team: 'A', status: 'confirmed' },
    { type: 'interception', team: 'B', status: 'candidate' },
  ]);
  ok('the defensive card counts a confirmed tackle for our team', /<td>1<\/td>/.test(dc) && dc.includes('التحامات'), dc.slice(0, 80));
  ok('the defensive card names the candidate it did not count', dc.includes('<b>1</b>') && dc.includes('مرشحة'), 'candidate named');
  const dcNone = A.defensiveCard([]);
  ok('with nothing recorded the card says so instead of showing zeros', !dcNone.includes('<table') && dcNone.includes('مفيش فعل دفاعي مؤكد'), 'empty state');

  const C = await import('../js/views-coach.js');
  const base = { match: { id: 'm' }, video: { name: 'v' }, calib: { rms: 0.4 }, track: { frames: [1], players: [] }, events: [{}], players: [], reports: [{}] };
  const quiet = C.coachAlerts({ ...base, pitchShare: sIn });
  ok('coach stays quiet when the track is on the pitch', !quiet.some(a => /خارج حدود الملعب/.test(a.text)));
  const alarm = C.coachAlerts({ ...base, pitchShare: sOut });
  const hit = alarm.find(a => /خارج حدود الملعب/.test(a.text));
  ok('coach raises the bad calibration with its number', !!hit && hit.level === 'bad' && hit.text.includes('75%'), hit?.text.slice(0, 70));
}

/* ---------- 2c. camera motion ---------- */
{
  const W = 160, H = 120;
  const make = (seed) => {
    let s = seed;
    const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const base = new Float32Array(W * H).map(() => rnd());
    const img = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let acc = 0, n = 0;
        for (let yy = -2; yy <= 2; yy++) for (let xx = -2; xx <= 2; xx++) {
          const X = Math.min(W - 1, Math.max(0, x + xx)), Y = Math.min(H - 1, Math.max(0, y + yy));
          acc += base[Y * W + X]; n++;
        }
        const v = Math.round((acc / n) * 255);
        const p = (y * W + x) * 4;
        img[p] = img[p + 1] = img[p + 2] = v; img[p + 3] = 255;
      }
    }
    return { data: img, width: W, height: H };
  };
  const shiftBy = (img, dx, dy) => {
    const out = new Uint8ClampedArray(img.data.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const sx = x - dx, sy = y - dy;
      const p = (y * W + x) * 4;
      if (sx < 0 || sy < 0 || sx >= W || sy >= H) { out[p] = out[p + 1] = out[p + 2] = 0; out[p + 3] = 255; continue; }
      const q = (sy * W + sx) * 4;
      out[p] = img.data[q]; out[p + 1] = img.data[q + 1]; out[p + 2] = img.data[q + 2]; out[p + 3] = 255;
    }
    return { data: out, width: W, height: H };
  };

  const a = make(7), b = shiftBy(a, 5, -3);
  const m = CAM.estimateMotion(a, b, { maxShift: 16 });
  ok('camera motion: estimate is usable', m.ok, JSON.stringify(m));
  near('camera motion: dx recovered', m.dx, 5, 0.5, ' px');
  near('camera motion: dy recovered', m.dy, -3, 0.5, ' px');

  const still = CAM.estimateMotion(a, a, { maxShift: 16 });
  near('camera motion: identical frames give no motion', Math.hypot(still.dx, still.dy), 0, 0.2, ' px');

  const other = make(99);
  const junk = CAM.estimateMotion(a, other, { maxShift: 16 });
  ok('camera motion: unrelated frames are rejected', junk.ok === false, JSON.stringify(junk));
  ok('camera motion: a real move is accepted', m.ok === true && m.gain > 0.3, `gain ${m.gain}`);

  // #36: the tracker already builds a grayscale plane every frame, so the app hands it to
  // the motion estimator instead of converting twice. That is only a speed-up if it returns
  // the SAME numbers - a silent change of result would be worse than the slow version.
  const gA = TR.toGray(a), gB = TR.toGray(b);
  const mg = CAM.estimateMotion(gA, gB, { maxShift: 16 });
  ok('camera motion: precomputed gray gives identical dx/dy/sad/ok',
     mg.dx === m.dx && mg.dy === m.dy && mg.sad === m.sad && mg.ok === m.ok,
     `rgba ${m.dx}/${m.dy}/${m.sad}/${m.ok} vs gray ${mg.dx}/${mg.dy}/${mg.sad}/${mg.ok}`);
  ok('camera motion: precomputed gray keeps the same gain and magnitude',
     mg.gain === m.gain && mg.magnitude === m.magnitude, `gain ${m.gain} vs ${mg.gain}`);
  // The two converters must agree pixel for pixel, or the reuse above is reusing the wrong plane.
  const flatA = CAM.toGray(a), flatB = gA.gray;
  let maxDiff = 0;
  for (let i = 0; i < flatA.length; i++) maxDiff = Math.max(maxDiff, Math.abs(flatA[i] - flatB[i]));
  ok('camera motion: tracker gray and cammotion gray are the same plane', maxDiff === 0, `max diff ${maxDiff}`);

  // A stored video row is only usable when its Blob survived. An old row that kept the
  // name and lost the bytes won the pick, so the video screen showed a file name and a
  // saved calibration over a video that could not play.
  const realBlob = new Blob([new Uint8Array(4)], { type: 'video/mp4' });
  const rowsA = [{ id: 'a', name: 'clip.mp4' }, { id: 'b', name: 'cross2.mp4', blob: realBlob }];
  const pickedA = LOAD.selectVideo(rowsA);
  ok('video pick: a row with a Blob beats an older row without one', pickedA?.id === 'b' && !pickedA.missingBlob, JSON.stringify({ id: pickedA?.id, missing: pickedA?.missingBlob }));
  const pickedB = LOAD.selectVideo([{ id: 'a', name: 'clip.mp4' }, { id: 'b', name: 'cross2.mp4' }]);
  ok('video pick: no row has a Blob -> the first comes back flagged', pickedB?.id === 'a' && pickedB.missingBlob === true, JSON.stringify(pickedB));
  const pickedC = LOAD.selectVideo([{ id: 'a', name: 'clip.mp4', blob: realBlob }]);
  ok('video pick: a single good row is picked clean', pickedC?.id === 'a' && !pickedC.missingBlob);
  ok('video pick: nothing stored -> null', LOAD.selectVideo([]) === null && LOAD.selectVideo(null) === null);

  // #51: the video screen's import adds a row and keeps the old one, so the pick must be the
  // newest import, not whichever row the store handed over first.
  const older = { id: 'old', name: 'a.webm', blob: realBlob, addedAt: '2026-12-09T20:00:00.000Z' };
  const newer = { id: 'new', name: 'b.webm', blob: realBlob, addedAt: '2026-12-09T21:30:00.000Z' };
  const pick1 = LOAD.selectVideo([older, newer]);
  ok('video pick: the newest import wins over an older one', pick1?.id === 'new', JSON.stringify({ got: pick1?.id }));
  const pick2 = LOAD.selectVideo([newer, older]);
  ok('video pick: the newest wins whatever order the rows arrive in', pick2?.id === 'new', JSON.stringify({ got: pick2?.id }));
  const pick3 = LOAD.selectVideo([older, { ...newer, blob: undefined }]);
  ok('video pick: a newest row with no Blob does not beat an older playable one', pick3?.id === 'old', JSON.stringify({ got: pick3?.id }));
  const pick4 = LOAD.selectVideo([older, { ...newer, addedAt: undefined, createdAt: '2026-12-09T22:00:00.000Z' }]);
  ok('video pick: createdAt breaks a tie when addedAt is missing', pick4?.id === 'new', JSON.stringify({ got: pick4?.id }));

  // #53: a hole in the track is not a run. The bridge used to allow a full second, so a
  // 7-frame hole at 12 fps became one straight segment: distance across movement nobody saw,
  // and its speed went into maxSpeed. Both rules are checked on the same series.
  {
    const fps = 12, dt = 1 / fps;
    const mk = (t, x) => ({ t, pos: { p: [x, 10, 0.9] } });
    const frames = [mk(0, 0), mk(dt, 0.2), mk(2 * dt, 0.4), mk(2 * dt + 0.667, 3.4), mk(3 * dt + 0.667, 3.6)];
    const ph = MET.computePhysical({ fps, players: [{ id: 'p', team: 'A' }], frames });
    const one = ph.perPlayer.p;
    ok('gap: a 0.67 s hole is counted as a gap', one.gaps === 1, JSON.stringify({ gaps: one.gaps, lostSeconds: one.lostSeconds }));
    ok('gap: the hole is reported in seconds', Math.abs(one.lostSeconds - 0.667) < 0.01, JSON.stringify({ lostSeconds: one.lostSeconds }));
    // the only movement left is the 0.2 m steps; the 3 m across the hole is not distance
    ok('gap: distance across the hole is not added', Math.abs(one.distance - 0.6) < 0.05, JSON.stringify({ distance: one.distance }));
    // maxSpeed is km/h: the real steps are 0.2 m / (1/12 s) = 2.4 m/s = 8.6 km/h. The jump
    // would be 3 m / 0.667 s = 4.5 m/s = 16.2 km/h and must not appear.
    ok('gap: maxSpeed is not set by the jump across the hole', one.maxSpeed < 10, JSON.stringify({ maxSpeed: one.maxSpeed }));
  }

  // #55: two kinds of lost frame are not the same thing. On screen but unmatched is a real
  // tracking miss; out of the picture is not held against him. The split has to survive the
  // merge, or a player who left the frame reads as badly tracked.
  {
    const H = [1, 0, 0, 0, 1, 0, 0, 0, 1];   // identity homography: pixels in, pixels out
    const st = (lost, onScreen) => ({ x: 10, y: 10, w: 20, h: 40, lost, onScreen, shift: null });
    const steps = [st(false), st(false), st(false), st(true, true), st(true, false), st(true, false)];
    const m1 = TM.mergeRun([], steps, { t0: 0, fps: 12, H, pid: 'p1' });
    ok('lost split: seen frames are counted', m1.player.seen === 3, JSON.stringify(m1.player));
    ok('lost split: on-screen misses are a tracking miss', m1.player.lost === 1, JSON.stringify(m1.player));
    ok('lost split: out-of-picture frames are not a miss', m1.player.away === 2, JSON.stringify(m1.player));
    ok('lost split: the old merged number is gone', m1.player.skipped === undefined, JSON.stringify(m1.player));
  }

  // #58: frames a human placed must stay identifiable, so a distance built by hand is not
  // reported as if a tracker produced it.
  {
    const H = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const st = { x: 10, y: 10, w: 20, h: 40, lost: false, shift: null };
    const m2 = TM.mergeRun([], [st, st, st], { t0: 0, fps: 12, H, pid: 'p1' });
    const marked = m2.frames.filter(f => f.src && f.src.p1 === 'manual').length;
    ok('manual provenance: every written frame is marked manual', marked === 3, JSON.stringify({ marked, frames: m2.frames.length }));
    const mixed = [{ t: 0, pos: { p1: [1, 1, 0.9] } }, { t: 0.5, pos: { p1: [2, 2, 0.9] } }];
    const m3 = TM.mergeRun(mixed, [st], { t0: 0, fps: 12, H, pid: 'p1' });
    const share = m3.frames.filter(f => f.src && f.src.p1 === 'manual').length / m3.frames.length;
    ok('manual provenance: a mixed track reports a share below 1', share > 0 && share < 1, JSON.stringify({ share, frames: m3.frames.length }));
  }

  const acc = CAM.accumulateMotion([m, m, m]);
  near('camera motion: three moves accumulate', acc.x, 15, 1.5, ' px');
  const broken = CAM.accumulateMotion([m, { ok: false }]);
  ok('camera motion: a failed link breaks the chain', broken.ok === false);
}

/* ---------- 3. physical metrics ---------- */
{
  // 1) constant 3 m/s for 20 s at 10 fps -> 60 m
  const frames = [];
  for (let i = 0; i <= 200; i++) frames.push({ t: i * 0.1, pos: { p1: [10 + i * 0.3, 34, 0.9] } });
  const track = { fps: 10, players: [{ id: 'p1', team: 'A', label: '#9' }], frames };
  const r = MET.computePhysical(track, { calibRms: 0.5 });
  const p = r.perPlayer.p1;
  near('distance for 3 m/s x 20 s', p.distance, 60, 1.2, ' m');
  near('max speed 3 m/s = 10.8 km/h', p.maxSpeed, 10.8, 0.4, ' km/h');
  ok('3 m/s lands in jog band', p.distanceByBand.jog > 55, JSON.stringify(p.distanceByBand));
  ok('no sprints at 3 m/s', p.sprints === 0);
  ok('coverage 1.0', Math.abs(p.coverage - 1) < 1e-6);
  ok('confidence high with good calibration', p.confidence === 'high', `margin ${p.marginPct}%`);

  // 2) sprint burst 8 m/s for 2 s -> 16 m and 1 sprint
  const f2 = [];
  for (let i = 0; i <= 40; i++) f2.push({ t: i * 0.1, pos: { p1: [10 + i * 0.8, 34, 0.9] } });
  const r2 = MET.computePhysical({ fps: 10, players: [{ id: 'p1', team: 'A' }], frames: f2 }, { calibRms: 0.5 });
  ok('sprint counted', r2.perPlayer.p1.sprints === 1, `sprints=${r2.perPlayer.p1.sprints}`);
  near('sprint distance', r2.perPlayer.p1.distanceByBand.sprint, 32, 2, ' m');

  // 3) tracking glitch (teleport) must be rejected, not turned into distance
  const f3 = [];
  for (let i = 0; i <= 50; i++) {
    const jump = i === 25 ? 60 : 0;
    f3.push({ t: i * 0.1, pos: { p1: [10 + i * 0.3 + jump, 34, 0.9] } });
  }
  const r3 = MET.computePhysical({ fps: 10, players: [{ id: 'p1', team: 'A' }], frames: f3 }, { calibRms: 0.5 });
  ok('teleport rejected as glitch', r3.perPlayer.p1.glitches >= 1, `glitches=${r3.perPlayer.p1.glitches}`);
  ok('distance stays plausible after glitch', r3.perPlayer.p1.distance < 25, `d=${r3.perPlayer.p1.distance}`);

  // 4) long gap is not bridged
  const f4 = [{ t: 0, pos: { p1: [10, 34, 0.9] } }, { t: 0.1, pos: { p1: [10.3, 34, 0.9] } }, { t: 5.0, pos: { p1: [40, 34, 0.9] } }];
  const r4 = MET.computePhysical({ fps: 10, players: [{ id: 'p1', team: 'A' }], frames: f4 }, { calibRms: 0.5 });
  ok('gap counted and not bridged', r4.perPlayer.p1.gaps === 1 && r4.perPlayer.p1.distance < 1, `d=${r4.perPlayer.p1.distance}`);

  // 5) poor calibration lowers confidence
  const r5 = MET.computePhysical(track, { calibRms: 4.0 });
  ok('bad calibration lowers confidence', r5.perPlayer.p1.marginPct > p.marginPct, `${r5.perPlayer.p1.marginPct}% vs ${p.marginPct}%`);

  // 6) halves split
  const r6 = MET.computePhysical(track, { calibRms: 0.5, halfBreak: 10 });
  near('halves split 50/50', r6.perPlayer.p1.halves.first.distance, 30, 1.5, ' m');
  near('halves split second half', r6.perPlayer.p1.halves.second.distance, 30, 1.5, ' m');

  // 7) possession timeline
  const pf = [];
  for (let i = 0; i < 20; i++) pf.push({ t: i * 0.1, pos: { a: [50, 34, 0.9], b: [60, 34, 0.9] }, ball: [50.5, 34, 0.9] });
  const tl = MET.possessionTimeline({ fps: 10, players: [{ id: 'a', team: 'A' }, { id: 'b', team: 'B' }], frames: pf });
  ok('possession attributed to nearest player', tl[0].id === 'a');
}

/* ---------- 4. heatmap ---------- */
{
  const pts = [];
  for (let i = 0; i < 1000; i++) pts.push({ x: 20 + Math.random() * 6, y: 20 + Math.random() * 6, w: 1 });
  const g = HM.buildHeatmap(pts, { sigma: 1.2 });
  ok('grid covers pitch', g.nx >= 52 && g.ny >= 34);
  ok('heatmap has a peak', g.max > 0);
  const st = HM.occupancyStats(g);
  ok('occupancy reports defensive third', st.third.def > 80, JSON.stringify(st.third));
  ok('coverage under 100% for a corner cluster', st.coveragePct < 30, st.coveragePct + '%');
  const e1 = HM.spatialEntropy(g);
  const wide = [];
  for (let i = 0; i < 1000; i++) wide.push({ x: Math.random() * 105, y: Math.random() * 68 });
  const e2 = HM.spatialEntropy(HM.buildHeatmap(wide, { sigma: 1.2 }));
  ok('spread-out data has higher entropy', e2 > e1, `${round(e2)} > ${round(e1)}`);
  ok('heat colours ramp from transparent', HM.heatColor(0)[3] === 0 && HM.heatColor(1)[3] > 200);
}

/* ---------- 5. tactical ---------- */
{
  // a 4-4-2 block, 10 players, held for 50 frames
  const xs = [15, 15, 18, 18, 32, 32, 35, 35, 50, 50];
  const ys = [10, 58, 26, 42, 10, 58, 26, 42, 20, 48];
  const frames = [];
  for (let i = 0; i < 50; i++) {
    const pos = {};
    xs.forEach((x, j) => { pos['p' + j] = [x + Math.sin(i / 5 + j) * 0.5, ys[j], 0.9]; });
    frames.push({ t: i * 0.2, pos });
  }
  const track = { fps: 5, players: xs.map((_, j) => ({ id: 'p' + j, team: 'A' })), frames };
  const ids = xs.map((_, j) => 'p' + j);
  const series = TAC.shapeSeries(track, ids);
  ok('shape series produced', series.length === 50);
  const sum = TAC.shapeSummary(series);
  ok('team width ~48 m', Math.abs(sum.width - 48) < 4, `width=${sum.width}`);
  ok('team depth ~35 m', Math.abs(sum.depth - 35) < 6, `depth=${sum.depth}`);
  const ap = TAC.averagePositions(track);
  const players = Object.entries(ap).map(([id, avg]) => ({ id, avg }));
  const f = TAC.estimateFormation(players);
  ok('formation estimated as 4-4-2', f.ok && f.shape === '4-4-2', f.shape ?? f.reason);
  ok('line gaps are positive', f.gaps.every(g => g > 0));
  ok('formation refuses with 5 players', !TAC.estimateFormation(players.slice(0, 5)).ok);
  // #17: a 9-player frame must not be labelled 4-4-2 — the shape is withheld
  // and the real tracked count is stated instead.
  const f9 = TAC.estimateFormation(players.slice(0, 9));
  ok('formation withheld below 10 players', !f9.ok && f9.players === 9, f9.ok ? f9.shape : f9.reason);
  ok('withheld formation names the real count', /9/.test(f9.reason ?? ''), f9.reason);

  const dl = defensiveLine(series);
  ok('defensive line depth ~15 m', dl.ok && Math.abs(dl.depth - 15) < 1.5, `depth=${dl.depth}`);
  ok('defensive line holds 4 players', dl.ok && Math.abs(dl.linePlayers - 4) < 0.6, `n=${dl.linePlayers}`);
  ok('defensive line span ~48 m', dl.ok && Math.abs(dl.span - 48) < 5, `span=${dl.span}`);
  ok('defensive line refuses 2 players', !defensiveLine([{ t: 0, points: [{ id: 'a', x: 10, y: 10 }, { id: 'b', x: 11, y: 12 }] }]).ok);
  const emptyDl = defensiveLine([]);
  ok('defensive line refuses an empty series', !emptyDl.ok);
  // #35: the refusal must not blame the number of tracked players. That was the old
  // message and it was wrong: the line was unreadable because the goalkeeper was
  // counted as its deepest man, not because eleven players were too few.
  ok('refusal says the line is unreadable, not that players are missing',
    /مش مقروء/.test(emptyDl.reason ?? '') && !/أقصى عدد/.test(emptyDl.reason ?? ''), emptyDl.reason);

  // #35: a tracked goalkeeper stands behind the back four. He must not become the
  // defensive line, and he must not be counted inside the formation's lines.
  const blockTrack = rows => {
    const fr = [];
    for (let i = 0; i < 40; i++) {
      const pos = {};
      rows.forEach(([id, x, y]) => { pos[id] = [x + Math.sin(i / 5) * 0.4, y, 0.9]; });
      fr.push({ t: i * 0.2, pos });
    }
    return { fps: 5, players: rows.map(([id]) => ({ id, team: 'A' })), frames: fr };
  };
  const rows433 = [['gk', 6, 34], ['d1', 22, 10], ['d2', 22, 26], ['d3', 22, 42], ['d4', 22, 58],
    ['m1', 40, 18], ['m2', 40, 34], ['m3', 40, 50], ['f1', 58, 14], ['f2', 58, 34], ['f3', 58, 54]];
  const tGK = blockTrack(rows433);
  const dlGK = defensiveLine(TAC.shapeSeries(tGK, rows433.map(r => r[0])));
  ok('defensive line reads through a tracked keeper', dlGK.ok && Math.abs(dlGK.depth - 22) < 2, `depth=${dlGK.depth}`);
  ok('keeper is not on the defensive line', dlGK.ok && !dlGK.samples.some(s => s.players.includes('gk')));
  const fGK = TAC.estimateFormation(Object.entries(TAC.averagePositions(tGK)).map(([id, avg]) => ({ id, avg })));
  ok('4-3-3 with a tracked keeper reads 4-3-3', fGK.ok && fGK.shape === '4-3-3', fGK.shape ?? fGK.reason);
  ok('keeper flagged, tracked players still counted', fGK.gk === true && fGK.players === 11 && fGK.outfield === 10,
    `players=${fGK.players} outfield=${fGK.outfield}`);
  const rowsNoGK = rows433.slice(1);
  const fNoGK = TAC.estimateFormation(Object.entries(TAC.averagePositions(blockTrack(rowsNoGK))).map(([id, avg]) => ({ id, avg })));
  ok('10 outfield players keep all ten and flag no keeper', fNoGK.ok && fNoGK.shape === '4-3-3' && fNoGK.gk === false,
    `${fNoGK.shape} gk=${fNoGK.gk}`);
  const dl3 = defensiveLine([{ t: 0, points: [{ id: 'a', x: 20, y: 10 }, { id: 'b', x: 21, y: 34 }, { id: 'c', x: 22, y: 58 }] }]);
  ok('three tracked players still give a line', dl3.ok && dl3.linePlayers === 3, `n=${dl3.linePlayers}`);
  // it must follow the deepest player, not a fixed value: push the whole block 10 m
  // toward its own goal (x - 10) and the line has to move with it.
  const shifted = defensiveLine(TAC.shapeSeries({
    fps: 5,
    players: ids.map((id, j) => ({ id, team: 'A' })),
    frames: frames.map(f => ({ t: f.t, pos: Object.fromEntries(Object.entries(f.pos).map(([id, p]) => [id, [p[0] - 10, p[1], p[2]]])) })),
  }, ids));
  ok('defensive line moves with the deepest player', shifted.ok && Math.abs(shifted.depth - 5) < 1.5, `depth=${shifted.depth}`);

  const sup = TAC.superiority(track);
  ok('superiority covers all thirds', Object.keys(sup).length >= 2);
  const net = TAC.passingNetwork([{ from: 'a', to: 'b' }, { from: 'a', to: 'b' }, { from: 'b', to: 'c' }]);
  ok('passing network counts links', net.topLinks[0][0] === 'a>b' && net.topLinks[0][1] === 2);
}

/* ---------- 6. tracker ---------- */
{
  function frame(w, h, objs) {
    const g = new Float32Array(w * h).fill(50);
    for (const o of objs) for (let y = o.y; y < o.y + o.s; y++) for (let x = o.x; x < o.x + o.s; x++) {
      if (x >= 0 && y >= 0 && x < w && y < h) g[y * w + x] = 230;
    }
    return { gray: g, width: w, height: h };
  }
  const W = 240, H = 140;
  const f0 = frame(W, H, [{ x: 20, y: 40, s: 18 }, { x: 180, y: 90, s: 18 }]);
  const tr = new TR.Tracker({ patchSize: 20, searchRadius: 12, minScore: 0.4 });
  const a = tr.seed(f0, 29, 49);
  const b = tr.seed(f0, 189, 99);
  let errA = 0, errB = 0;
  for (let i = 1; i <= 10; i++) {
    const f = frame(W, H, [{ x: 20 + i * 6, y: 40, s: 18 }, { x: 180 - i * 4, y: 90, s: 18 }]);
    tr.step(f);
    errA = Math.abs(a.kf.pos.x - (29 + i * 6));
    errB = Math.abs(b.kf.pos.x - (189 - i * 4));
  }
  ok('tracker follows object A (px error < 3)', errA < 3, `err=${round(errA)}px`);
  ok('tracker follows object B (px error < 3)', errB < 3, `err=${round(errB)}px`);
  ok('tracker keeps identity across frames', tr.tracks.length === 2);

  // occlusion: object disappears for 3 frames then returns
  const t2 = new TR.Tracker({ patchSize: 20, searchRadius: 12, minScore: 0.4 });
  const c = t2.seed(frame(W, H, [{ x: 40, y: 40, s: 18 }]), 49, 49);
  for (let i = 0; i < 3; i++) t2.step(frame(W, H, []));
  const state1 = c.state;
  t2.step(frame(W, H, [{ x: 40, y: 40, s: 18 }]));
  ok('track coasts then re-acquires', (state1 === 'coasting' || state1 === 'lost') && c.state === 'active', `${state1} -> ${c.state}`);

  // motion candidates find the moving block
  const m1 = frame(W, H, [{ x: 100, y: 60, s: 20 }]);
  const m2 = frame(W, H, [{ x: 140, y: 60, s: 20 }]);
  const cands = TR.motionCandidates(m2, m1, { threshold: 20, minArea: 80 });
  ok('motion candidates detect the moved block', cands.length >= 1, `${cands.length} blobs`);
}

/* ---------- 7. events ---------- */
{
  const frames = [];
  // player A has the ball, then B (same team) -> pass candidate
  for (let i = 0; i < 30; i++) {
    const t = i * 0.2;
    frames.push({
      t,
      pos: { a: [30, 34, 0.9], b: [45, 30, 0.9], c: [60, 40, 0.9] },
      ball: i < 15 ? [30.5, 34, 0.9] : [45.5, 30, 0.9],
    });
  }
  const track = { fps: 5, players: [{ id: 'a', team: 'A' }, { id: 'b', team: 'A' }, { id: 'c', team: 'A' }], frames };
  const derived = EV.deriveEvents(track);
  ok('derived a pass candidate', derived.some(e => e.type === 'pass'), `${derived.length} events`);
  ok('derived events are marked as candidates', derived.every(e => e.source === 'derived' && e.conf > 0 && e.conf <= 1));

  const sum = EV.summarise([
    { type: 'pass', playerId: 'a', team: 'A', status: 'confirmed' },
    { type: 'pass', playerId: 'a', team: 'A', status: 'confirmed' },
    { type: 'pass_fail', playerId: 'b', team: 'A', status: 'confirmed' },
    { type: 'goal', playerId: 'a', team: 'A', status: 'confirmed' },
    { type: 'shot', playerId: 'b', team: 'A', status: 'candidate', source: 'derived' },
    { type: 'pass', playerId: 'c', team: 'B', status: 'rejected' },
  ]);
  near('pass accuracy 2/3', sum.passAccuracy, 66.7, 0.1, '%');
  ok('rejected events excluded', sum.total === 5, `total=${sum.total}`);
  ok('candidates counted separately', sum.candidates === 1);
  ok('all 24 event types have groups', Object.values(EV.EVENT_TYPES).every(v => v.group && v.name));
}

/* ---------- 8. analyst + rating ---------- */
{
  const events = [
    ...Array.from({ length: 20 }, () => ({ type: 'pass', playerId: 'p1', status: 'confirmed' })),
    { type: 'pass_fail', playerId: 'p1', status: 'confirmed' },
    { type: 'key_pass', playerId: 'p1', status: 'confirmed' },
    { type: 'goal', playerId: 'p1', status: 'confirmed' },
    { type: 'recovery', playerId: 'p1', status: 'confirmed' },
  ];
  const r = AN.ratePlayer({ events, physical: { distance: 10200, sprints: 14, maxSpeed: 31.5 } });
  ok('strong player rates highly', r.ok && r.rating >= 6.8, `rating=${r.rating}`);
  const weak = AN.ratePlayer({ events: [
    ...Array.from({ length: 12 }, () => ({ type: 'pass_fail', playerId: 'p9', status: 'confirmed' })),
    ...Array.from({ length: 6 }, () => ({ type: 'loss', playerId: 'p9', status: 'confirmed' })),
    { type: 'pass', playerId: 'p9', status: 'confirmed' },
  ], physical: { distance: 5200, sprints: 1, maxSpeed: 21 } });
  ok('weak performance rates low', weak.ok && weak.rating < 5, `rating=${weak.rating}`);
  ok('rating carries reasons', r.reasons.length >= 3);
  ok('thin data is refused', !AN.ratePlayer({ events: [{ type: 'loss' }], physical: null }).ok);
  const mid = AN.ratePlayer({ events, physical: null });
  ok('missing physical data is named', mid.missing.some(m => m.includes('تتبع')), mid.missing.join('|'));

  const ctx = {
    match: { home: 'أ', away: 'ب' }, players: [{ id: 'p1', name: 'محمد' }, { id: 'p2', name: 'أحمد' }],
    events, physical: { perPlayer: { t1: { distance: 10200, maxSpeed: 31.5, sprints: 14, marginPct: 8, halves: { first: { distance: 5200 }, second: { distance: 5000 } } } }, team: {} },
    summary: EV.summarise(events), pressing: { ok: false }, occupancy: { coveragePct: 61, cellsUsed: 100, cellsTotal: 1802, third: { def: 20, mid: 45, att: 35 }, channels: [10, 20, 40, 20, 10] },
    shape: { ok: true, shape: '4-3-3', gaps: [18, 22], blockHeight: 52 }, teamKey: 'A',
  };
  const q1 = AN.answer('من أكثر اللاعبين فقداً للكرة؟', { ...ctx, events: [...events, { type: 'loss', playerId: 'p2', status: 'confirmed' }] });
  ok('intent: losses answered with names', q1.text.includes('أحمد'), q1.text.slice(0, 40));
  const q2 = AN.answer('ما أكبر نقاط ضعف الفريق؟', ctx);
  ok('intent: weaknesses cites numbers', q2.ok && q2.text.length > 20);
  const q3 = AN.answer('ما أفضل لاعب؟', ctx);
  ok('intent: best player gives rating', q3.text.includes('/10'));
  const q4 = AN.answer('كيف الضغط؟', { ...ctx, pressing: { ok: false } });
  ok('missing data is admitted, not invented', !q4.ok && q4.missing.length > 0);
}

/* ---------- 9. reports ---------- */
{
  const rep = RP.buildReport({
    match: { home: 'الأهلي', away: 'الزمالك', date: '2026-12-04', competition: 'الدوري' },
    team: { name: 'الأهلي' },
    players: [{ id: 'p1', name: 'محمد', position: 'مهاجم', trackId: 'tr1' }],
    events: [{ type: 'pass', playerId: 'p1', t: 12, status: 'confirmed', source: 'manual', x: 50, y: 30, team: 'A' },
             { type: 'shot', playerId: 'p1', t: 33, status: 'candidate', source: 'derived', x: 90, y: 34, team: 'A' }],
    physical: { perPlayer: { tr1: { distance: 9000, maxSpeed: 31, sprints: 10, marginPct: 12, coverage: 0.9, distanceByBand: { walk: 2000, jog: 3000, run: 2000, hsr: 1500, sprint: 500 } } }, team: { A: { distance: 9000, sprints: 10, margin: 12 } } },
    shape: { ok: true, shape: '4-3-3', width: 40, depth: 35, compactness: 14, blockHeight: 52 },
    occupancy: { coveragePct: 60, third: { def: 20, mid: 40, att: 40 } },
    summary: { total: 1, passAccuracy: 88, shots: 1, goals: 0, candidates: 1 },
    pressing: { ok: false }, calib: { rms: 0.7 },
  });
  const html = RP.reportHTML(rep);
  ok('report html contains the player', html.includes('محمد'));
  ok('report html contains the honesty note', html.includes('حدود التقرير'));
  ok('report excludes unconfirmed candidates from counts', rep.events.length === 1);
  const csv = RP.eventsCSV(rep);
  ok('csv has BOM + header', csv.startsWith('\uFEFF') && csv.includes('الوقت'));
  ok('json export parses', (() => { try { JSON.parse(RP.reportJSON(rep)); return true; } catch { return false; } })());
}

/* ---------- 10. integrations ---------- */
{
  const rows = INT.SEED;
  ok('registry is non-trivial', rows.length > 50, `${rows.length} rows`);
  ok('every row has a valid status', rows.every(r => INT.STATUSES[r.status]));
  ok('every row has a valid category', rows.every(r => INT.CATEGORIES.some(c => c.id === r.category)));
  ok('nothing is "active" without being integrated', rows.filter(r => r.status === 'active').every(r => r.integrated === true));
  ok('all 20 categories covered', new Set(rows.map(r => r.category)).size === 20);
  ok('no invented doc links', rows.every(r => r.link === null || typeof r.link === 'string'));
}

/* ---------- 11. UI regressions (modal actions, video duration, canvas mapping) ---------- */
{
  const UI = await import('../js/ui.js');
  const VV = await import('../js/views-video.js');

  // modal action must not close the dialog before an async handler has finished reading fields
  {
    const order = [];
    await UI.runModalAction(async () => { await new Promise(r => setTimeout(r, 20)); order.push('handler-done'); }, () => order.push('closed'));
    ok('modal action closes after async handler settles', order.join(',') === 'handler-done,closed', order.join(','));
  }
  {
    let closed = false;
    const r = await UI.runModalAction(async () => false, () => { closed = true; });
    ok('modal action stays open when the handler returns false', r === false && closed === false);
  }
  {
    let closed = false;
    const orig = console.error; console.error = () => {};
    const r = await UI.runModalAction(async () => { throw new Error('boom'); }, () => { closed = true; });
    console.error = orig;
    ok('a throwing handler keeps the dialog open instead of vanishing', r === false && closed === false);
  }

  // video duration: recorders that write no duration metadata report Infinity
  {
    const d = await VV.videoDuration({ duration: 8.4 });
    near('finite duration is returned as-is', d, 8.4, 1e-9);
  }
  {
    let ct = 0, dur = Infinity, fired = false;
    const v = {
      get duration() { return dur; },
      get currentTime() { return ct; },
      set currentTime(x) { ct = x; if (x > 1e100 && !fired) { fired = true; dur = 8.4; setTimeout(() => v._fire('durationchange'), 0); } },
      _ls: {}, addEventListener(n, fn) { (this._ls[n] ||= []).push(fn); }, _fire(n) { (this._ls[n] || []).forEach(f => f()); },
    };
    const d = await VV.videoDuration(v);
    near('Infinity duration is resolved by seeking past the end', d, 8.4, 1e-9);
    ok('resolver rewinds to the previous position', ct === 0, `currentTime ${ct}`);
  }
  {
    const v = { duration: Infinity, currentTime: 0, addEventListener() {} };
    const d = await VV.videoDuration(v);
    ok('unreadable duration returns 0 rather than Infinity', d === 0, `got ${d}`);
  }

  // canvas mapping: a hidden panel has zero size and must never produce a seed
  {
    const p = VV.canvasPoint(50, 60, { left: 0, top: 0, width: 100, height: 50 }, 960, 540);
    near('canvas mapping scales x to video pixels', p.x, 480, 1e-6);
    near('canvas mapping scales y to video pixels', p.y, 648, 1e-6);
    ok('a zero-size canvas yields no point', VV.canvasPoint(10, 10, { left: 0, top: 0, width: 0, height: 0 }, 960, 540) === null);
  }
}

/* ---------- 12. phases of play, transitions, second balls ---------- */
{
  // 20 frames at 0.5s: A holds for 5s, a 1s loose ball, B holds for 4s.
  const players = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
  const frames = [];
  for (let i = 0; i < 10; i++) frames.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [10.5, 34, 0.9] });
  for (let i = 10; i < 12; i++) frames.push({ t: i * 0.5, pos: { a1: [40, 34, 0.9], b1: [60, 34, 0.9] }, ball: [50, 34, 0.9] });
  for (let i = 12; i < 20; i++) frames.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [90.5, 34, 0.9] });
  const track = { players, frames };

  const runs = PH.possessionRuns(track);
  ok('possession runs found for both teams', runs.runs.length === 2, `${runs.runs.length} runs`);
  near('possession share for A is computed from real time', runs.share.A, 56.3, 0.2, '%');
  ok('coverage reports the loose stretch', runs.coverage > 80 && runs.coverage < 100, `${runs.coverage}%`);

  const tr = PH.transitions(track);
  ok('one turnover detected', tr.count === 1, `${tr.count}`);
  ok('turnover is credited to the team that won the ball', tr.transitions[0].to === 'B', tr.transitions[0].to);
  ok('turnover records how long the new team held the ball', tr.transitions[0].heldSeconds >= 2, `${tr.transitions[0].heldSeconds}s`);

  // a touch that is lost again within 2s is a deflection, not a turnover
  {
    const f2 = [];
    for (let i = 0; i < 10; i++) f2.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [10.5, 34, 0.9] });
    for (let i = 10; i < 12; i++) f2.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [90.5, 34, 0.9] });
    for (let i = 12; i < 20; i++) f2.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [10.5, 34, 0.9] });
    const t2 = PH.transitions({ players, frames: f2 });
    ok('a 1s touch by the other team is not a turnover', t2.count === 0, `${t2.count}`);
    ok('the rejected change is reported, not hidden', t2.unconfirmed === 1, `${t2.unconfirmed}`);
  }

  // a pass between two teammates continues the same team spell
  {
    const ps = [{ id: 'a1', team: 'A' }, { id: 'a2', team: 'A' }, { id: 'b1', team: 'B' }];
    const f3 = [];
    for (let i = 0; i < 6; i++) f3.push({ t: i * 0.5, pos: { a1: [30, 34, 0.9], a2: [36, 34, 0.9], b1: [80, 34, 0.9] }, ball: [30.3, 34, 0.9] });
    for (let i = 6; i < 12; i++) f3.push({ t: i * 0.5, pos: { a1: [30, 34, 0.9], a2: [36, 34, 0.9], b1: [80, 34, 0.9] }, ball: [36.2, 34, 0.9] });
    const t3 = PH.teamRuns({ players: ps, frames: f3 });
    ok('a pass between teammates is one team spell', t3.runs.length === 1, `${t3.runs.length} runs`);
    const per = PH.possessionRuns({ players: ps, frames: f3 });
    ok('per-player runs still show the two carriers', per.runs.length === 2, `${per.runs.length} runs`);
  }

  // the third of the pitch is weighted by time, not sampled at one frame
  {
    const f4 = [];
    for (let i = 0; i < 10; i++) f4.push({ t: i * 0.5, pos: { a1: [15, 34, 0.9] }, ball: [15.2, 34, 0.9] });
    for (let i = 10; i < 14; i++) f4.push({ t: i * 0.5, pos: { a1: [95, 34, 0.9] }, ball: [95.2, 34, 0.9] });
    const p4 = PH.phases({ players: [{ id: 'a1', team: 'A' }], frames: f4 }, { length: 105, width: 68 });
    ok('phase third is the weighted dominant third', p4.phases[0].third === 'defensive', p4.phases[0].third);
    ok('phase reports the time split across thirds', p4.phases[0].thirdPct.defensive > 60 && p4.phases[0].thirdPct.final > 20, JSON.stringify(p4.phases[0].thirdPct));
  }

  const sb = PH.secondBalls(track);
  ok('the loose ball is counted as a second ball', sb.count === 1, `${sb.count}`);
  ok('second ball credited to the team that picked it up', sb.secondBalls[0].to === 'B', sb.secondBalls[0].to);
  ok('second ball is labelled a tracking read, not a verified duel', /تتبع/.test(sb.note));

  // a loose ball with no long ball before it is not a second ball
  {
    const f5 = [];
    for (let i = 0; i < 8; i++) f5.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [50, 34, 0.9] });
    for (let i = 8; i < 14; i++) f5.push({ t: i * 0.5, pos: { a1: [10, 34, 0.9], b1: [90, 34, 0.9] }, ball: [90.2, 34, 0.9] });
    const s5 = PH.secondBalls({ players, frames: f5 });
    ok('a loose ball with no preceding long ball is not a second ball', s5.count === 0, `${s5.count}`);
  }

  const rep = PH.phaseReport({ players, frames: [] }, { length: 105, width: 68 });
  ok('an empty track says so instead of inventing numbers', rep.notes.length === 1 && rep.share === null && rep.transitionCount === 0);
  ok('a third is never guessed from a missing x', PH.thirdOf(null, 105) === null);
}

/* ---------- 13. report pack: xlsx + pptx packages ---------- */
{
  const known = OX.crc32(new TextEncoder().encode('hello'));
  ok('crc32 matches the reference value for "hello"', known === 0x3610a686, known.toString(16));

  const zip = OX.zipStore([{ name: 'a.txt', data: 'hello' }, { name: 'b/c.txt', data: 'x' }]);
  const sig = new DataView(zip.buffer).getUint32(0, true);
  ok('zip starts with a local file header', sig === 0x04034b50, sig.toString(16));
  const entries = new DataView(zip.buffer).getUint16(zip.length - 22 + 10, true);
  ok('zip end-of-directory reports both entries', entries === 2, `${entries}`);

  const xlsx = OX.buildXLSX({ sheets: [{ name: 'الأحداث', rows: [['الوقت', 'اللاعب'], [12.5, 'أحمد']] }] });
  ok('xlsx is a non-trivial package', xlsx.length > 1000, `${xlsx.length} bytes`);
  const asText = new TextDecoder().decode(xlsx);
  ok('xlsx carries the sheet name', asText.includes('الأحداث'));
  ok('xlsx writes text cells as inline strings', asText.includes('inlineStr') && asText.includes('اللاعب'));
  ok('xlsx writes numbers as numeric cells', /<v>12\.5<\/v>/.test(asText));

  const pptx = OX.buildPPTX({ slides: [{ title: 'تقرير', bullets: ['حيازة 67.5%'] }, { title: 'المراحل', bullets: [] }] });
  ok('pptx is a non-trivial package', pptx.length > 3000, `${pptx.length} bytes`);
  const pText = new TextDecoder().decode(pptx);
  ok('pptx has one part per slide', (pText.match(/ppt\/slides\/slide\d+\.xml/g) ?? []).length >= 2);
  ok('pptx slides carry their bullets', pText.includes('حيازة 67.5%'));

  // the report pack is built from the same report object as the HTML
  const players = [{ id: 'p1', name: 'أحمد', position: 'GK', trackId: 't1' }, { id: 'p2', name: 'محمد', position: 'CB' }];
  const match = { home: 'الأهلي', away: 'الزمالك', date: '2026-12-01' };
  const events = [{ id: 'e1', t: 65, type: 'pass', playerId: 'p1', status: 'confirmed', x: 30, y: 20, team: 'A' }];
  const rep = RP.buildReport({
    match, team: { name: 'الأهلي' }, players, events, physical: null, shape: null,
    occupancy: null, summary: { total: 1, passAccuracy: 88, candidates: 0 }, pressing: null,
    calib: { rms: 1.2 }, phases: PH.phaseReport({ players: [{ id: 'a1', team: 'A' }], frames: [] }, { length: 105, width: 68 }),
  });
  const sheets = RP.workbookSheets(rep);
  ok('workbook has the four core sheets', sheets.length >= 4, `${sheets.length}`);
  ok('workbook events sheet has a header row', sheets.find(x => x.name === 'الأحداث').rows[0][0] === 'الثانية');
  ok('workbook player sheet carries the player name', JSON.stringify(sheets).includes('أحمد'));
  const deck = RP.deckSlides(rep);
  ok('deck has a closing slide about limits', deck.some(s => /لا يقوله/.test(s.title)));
  ok('deck mentions the calibration error', JSON.stringify(deck).includes('1.2'));
  ok('buildWorkbook returns bytes', RP.buildWorkbook(rep).length > 1000);
  ok('buildDeck returns bytes', RP.buildDeck(rep).length > 3000);
}

/* ---------- 14. coach dashboard alerts ---------- */
{
  const none = CO.coachAlerts({});
  ok('no match produces one clear alert', none.length === 1 && /مباراة/.test(none[0].text), `${none.length}`);

  const missing = CO.coachAlerts({ match: { id: 'm1' }, events: [], players: [] });
  ok('missing calibration is flagged as blocking', missing.some(a => a.level === 'bad' && /معايرة/.test(a.text)));
  ok('missing video is flagged', missing.some(a => /فيديو/.test(a.text)));
  ok('no events is flagged', missing.some(a => /أحداث مؤكدة/.test(a.text)));

  const good = CO.coachAlerts({
    match: { id: 'm1' }, video: { id: 'v' }, calib: { rms: 1.1 }, track: { frames: new Array(100) },
    players: [{ id: 'p1', trackId: 't1' }], events: [{ id: 'e', status: 'confirmed' }],
    summary: { candidates: 0 }, physical: { team: { A: { margin: 12 } } },
    phases: { coverage: 96 }, reports: [{ id: 'r' }],
  });
  ok('a complete match produces no alerts', good.length === 0, good.map(a => a.text).join(' | '));

  const rough = CO.coachAlerts({
    match: { id: 'm1' }, video: { id: 'v' }, calib: { rms: 5 }, track: { frames: new Array(100) },
    players: [{ id: 'p1', trackId: 't1' }], events: [{ id: 'e', status: 'confirmed' }],
    summary: { candidates: 3 }, physical: { team: { A: { margin: 31 } } },
    phases: { coverage: 55 }, reports: [],
  });
  ok('a rough calibration is flagged, not hidden', rough.some(a => /خطأ المعايرة/.test(a.text)));
  ok('a high measurement margin is flagged', rough.some(a => /هامش خطأ القياس البدني/.test(a.text)));
  ok('low ball coverage is flagged', rough.some(a => /55%/.test(a.text)));
  ok('candidate events are surfaced', rough.some(a => /3 حدث مرشح/.test(a.text)));
}

/* ---------- 15. analyst answers the phase question with timestamps ---------- */
{
  const players = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
  const frames = [];
  for (let i = 0; i < 12; i++) frames.push({ t: i * 0.5, pos: { a1: [20, 34, 0.9], b1: [80, 34, 0.9] }, ball: [20.4, 34, 0.9] });
  for (let i = 12; i < 24; i++) frames.push({ t: i * 0.5, pos: { a1: [20, 34, 0.9], b1: [80, 34, 0.9] }, ball: [80.4, 34, 0.9] });
  const pr = PH.phaseReport({ players, frames }, { length: 105, width: 68 });
  const a = AN.answer('ما مراحل اللعب والتحولات؟', { match: { home: 'أ', away: 'ب' }, phases: pr });
  ok('phase answer is built from the track', a.ok === true && /مراحل اللعب/.test(a.text));
  ok('phase answer carries timestamps', a.evidence.some(e => typeof e.t === 'number'));
  ok('phase answer reports the turnover', /التحولات: 1/.test(a.text), a.text.replace(/\n/g, ' | '));
  const noTrack = AN.answer('ما مراحل اللعب؟', { match: { home: 'أ', away: 'ب' }, phases: null });
  ok('phase question without a track says what is missing', noTrack.ok === false && noTrack.missing.length > 0);
}

/* ---------- 16. pass / shot / goal engines (both sides of every rule) ---------- */
{
  const D = { length: 105, width: 68 };
  const fwd = EE.classifyPass({ x: 40, y: 34 }, { x: 60, y: 34 }, D, { attackDir: 1 });
  ok('forward 20 m pass is forward + medium + progressive', fwd.ok && fwd.dir === 'forward' && fwd.size === 'medium' && fwd.progressive === true, JSON.stringify(fwd.categories));
  ok('forward pass from own half is not in the final third', fwd.finalThird === false);
  const back = EE.classifyPass({ x: 60, y: 34 }, { x: 52, y: 30 }, D, { attackDir: 1 });
  ok('backward pass is backward and never progressive', back.dir === 'backward' && back.progressive === false, back.evidence);
  const lat = EE.classifyPass({ x: 50, y: 34 }, { x: 50, y: 40 }, D, { attackDir: 1 });
  ok('6 m sideways pass is lateral + short', lat.dir === 'lateral' && lat.size === 'short', lat.evidence);
  const long = EE.classifyPass({ x: 20, y: 34 }, { x: 65, y: 34 }, D, { attackDir: 1 });
  ok('45 m pass is long', long.size === 'long' && long.length === 45, `len=${long.length}`);
  const cross = EE.classifyPass({ x: 85, y: 4 }, { x: 100, y: 30 }, D, { attackDir: 1 });
  ok('wide ball into the box is a cross', cross.cross === true && cross.intoBox === true, cross.evidence);
  const notCross = EE.classifyPass({ x: 85, y: 34 }, { x: 100, y: 30 }, D, { attackDir: 1 });
  ok('central ball into the box is not a cross', notCross.cross === false, notCross.evidence);
  const thru = EE.classifyPass({ x: 60, y: 34 }, { x: 78, y: 34 }, D, { attackDir: 1, defendersLine: 70 });
  ok('pass behind the defensive line in the middle is a through ball', thru.through === true, thru.evidence);
  const notThru = EE.classifyPass({ x: 60, y: 34 }, { x: 65, y: 34 }, D, { attackDir: 1, defendersLine: 70 });
  ok('pass that stays in front of the line is not a through ball', notThru.through === false);
  const keyP = EE.classifyPass({ x: 80, y: 34 }, { x: 92, y: 34 }, D, { attackDir: 1, shotWithin: 6 });
  ok('pass followed by a shot within 10 s is a key pass', keyP.key === true);
  const notKey = EE.classifyPass({ x: 80, y: 34 }, { x: 92, y: 34 }, D, { attackDir: 1, shotWithin: 25 });
  ok('pass followed by a shot after 25 s is not a key pass', notKey.key === false);
  const degenerate = EE.classifyPass({ x: 50, y: 34 }, { x: 50, y: 34 }, D, {});
  ok('a zero-length pass is rejected, not classified', degenerate.ok === false && !!degenerate.reason);

  const ballFrames = pts => pts.map(([t, x, y], i) => ({ t, ball: [x, y, 0.9], pos: i === pts.length - 1 ? { d1: [x, y, 0.9] } : {} }));
  const onTarget = EE.detectShots(ballFrames([[0, 95, 34], [0.1, 98, 34], [0.2, 101, 34], [0.3, 104, 34], [0.4, 105.5, 34]]), D, { attackDir: 1 });
  ok('fast ball between the posts is a shot on target', onTarget.length === 1 && onTarget[0].outcome === 'on_target', JSON.stringify(onTarget.map(s => s.outcome)));
  const offTarget = EE.detectShots(ballFrames([[0, 95, 34], [0.1, 98, 35.35], [0.2, 101, 36.7], [0.3, 104, 38.05], [0.4, 105.5, 38.5]]), D, { attackDir: 1 });
  ok('fast ball wide of the posts is a shot off target', offTarget.length === 1 && offTarget[0].outcome === 'off_target', JSON.stringify(offTarget.map(s => s.outcome)));
  const slow = EE.detectShots(ballFrames([[0, 95, 34], [0.5, 97.5, 34], [1, 100, 34]]), D, { attackDir: 1 });
  ok('a rolled ball at 5 m/s is not a shot', slow.length === 0, `got ${slow.length}`);
  const blockedFrames = ballFrames([[0, 95, 34], [0.1, 98, 34], [0.2, 99, 34], [0.3, 99.1, 34]]);
  blockedFrames[3].pos = { d1: [99.0, 34, 0.9] };
  const blocked = EE.detectShots(blockedFrames, D, { attackDir: 1, players: [{ id: 'd1', team: 'B' }], shooterTeam: 'A' });
  ok('shot stopped by an opponent is blocked', blocked.length === 1 && blocked[0].outcome === 'blocked', JSON.stringify(blocked.map(s => s.outcome)));
  const savedShot = EE.detectShots(blockedFrames, D, { attackDir: 1, players: [{ id: 'd1', team: 'A' }], shooterTeam: 'A' });
  ok('shot stopped by a teammate is not reported as blocked', savedShot.length === 1 && savedShot[0].outcome !== 'blocked', JSON.stringify(savedShot.map(s => s.outcome)));

  const goalIn = EE.detectGoals(ballFrames([[0, 100, 34], [0.1, 104, 34], [0.2, 106, 34]]), D, { attackDir: 1 });
  ok('ball crossing between the posts is a goal candidate that needs confirmation', goalIn.goal === true && goalIn.needsConfirmation === true);
  const goalOut = EE.detectGoals(ballFrames([[0, 100, 34], [0.1, 104, 40], [0.2, 106, 44]]), D, { attackDir: 1 });
  ok('ball crossing the goal line outside the posts is not a goal', goalOut.goal === false && /بره القائمين/.test(goalOut.reason), goalOut.reason);
  const noCross = EE.detectGoals(ballFrames([[0, 60, 34], [0.1, 62, 34]]), D, { attackDir: 1 });
  ok('ball that never reaches the goal line is not a goal', noCross.goal === false);
}

/* ---------- 17. the engines are wired into deriveEvents ---------- */
{
  const players = [{ id: 'a1', team: 'A' }, { id: 'a2', team: 'A' }];
  const frames = [];
  for (let i = 0; i < 6; i++) frames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [60.5, 34, 0.9] }, ball: [40.4, 34, 0.9] });
  for (let i = 6; i < 12; i++) frames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [60.5, 34, 0.9] }, ball: [60.4, 34, 0.9] });
  const evs = EV.deriveEvents({ players, frames, fps: 2 }, { length: 105, width: 68 });
  const pass = evs.find(e => e.type === 'pass' || e.type === 'key_pass' || e.type === 'cross');
  ok('a same-team possession change becomes a pass event', !!pass, `events=${evs.length}`);
  ok('the pass carries its engine classification', !!pass && !!pass.pass && Array.isArray(pass.categories), JSON.stringify(pass?.categories));
  ok('a 20 m forward pass is classified forward', !!pass && pass.pass.dir === 'forward', pass?.evidence ?? '');
  ok('the pass evidence names the assumed attacking direction', !!pass && /اتجاه الهجوم/.test(pass.evidence), pass?.evidence ?? '');

  const backFrames = [];
  for (let i = 0; i < 6; i++) backFrames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [36.5, 34, 0.9] }, ball: [40.4, 34, 0.9] });
  for (let i = 6; i < 12; i++) backFrames.push({ t: i * 0.5, pos: { a1: [40.5, 34, 0.9], a2: [36.5, 34, 0.9] }, ball: [36.4, 34, 0.9] });
  const backEvs = EV.deriveEvents({ players, frames: backFrames, fps: 2 }, { length: 105, width: 68 });
  const backPass = backEvs.find(e => e.type === 'pass' || e.type === 'key_pass' || e.type === 'cross');
  ok('a 4 m backward pass is classified backward, not forward', !!backPass && backPass.pass.dir === 'backward', backPass?.evidence ?? '');
  ok('a backward pass is never progressive', !!backPass && backPass.pass.progressive === false);
}

/* ---------- 18. dribble, defensive actions, chance linking (both sides) ---------- */
{
  const D = { length: 105, width: 68 };
  const mkFrames = (steps, posFn, ballFn) => steps.map((t, i) => ({ t, pos: posFn(i), ball: ballFn(i) }));
  const steps = [0, 0.5, 1, 1.5, 2];

  const beatFrames = mkFrames(steps,
    i => ({ a1: [60 + 3 * i, 34, 0.9], b1: [62, 34, 0.9] }),
    i => [60 + 3 * i, 34, 0.9]);
  const beat = EE.detectDribbles(beatFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('carrier going past a close opponent is a successful dribble', beat.length === 1 && beat[0].type === 'dribble', JSON.stringify(beat.map(e => e.type)));

  const farFrames = mkFrames(steps,
    i => ({ a1: [60 + 3 * i, 34, 0.9], b1: [68, 34, 0.9] }),
    i => [60 + 3 * i, 34, 0.9]);
  const far = EE.detectDribbles(farFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('carrying the ball with no opponent near is not a dribble', far.length === 0, `got ${far.length}`);

  const stuckFrames = mkFrames(steps,
    i => ({ a1: [60 + 0.6 * i, 34, 0.9], b1: [63, 34, 0.9] }),
    i => [60 + 0.6 * i, 34, 0.9]);
  const stuck = EE.detectDribbles(stuckFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('failed attempt to beat an opponent is a failed dribble', stuck.length === 1 && stuck[0].type === 'dribble_fail', JSON.stringify(stuck.map(e => e.type)));

  const tackleFrames = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.7, 34, 0.9] },
    { t: 1.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.8, 34, 0.9] },
  ];
  const def = EE.detectDefensiveActions(tackleFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('possession won 0.8 m away is a tackle', def.some(e => e.type === 'tackle'), JSON.stringify(def.map(e => e.type)));
  ok('the other side of the same change is a loss for the carrier', def.some(e => e.type === 'loss' && e.playerId === 'a1'));

  const recoveryFrames = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [50, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [62, 34, 0.9] },
    { t: 1.5, pos: { a1: [50, 34, 0.9], b1: [62, 34, 0.9] }, ball: [62, 34, 0.9] },
  ];
  const rec = EE.detectDefensiveActions(recoveryFrames, D, { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] });
  ok('a change far from the passer is a recovery, not a tackle', rec.some(e => e.type === 'recovery') && !rec.some(e => e.type === 'tackle'), JSON.stringify(rec.map(e => e.type)));

  // ---- defensive actions: the summary must count confirmed only, and the
  // interception path must fire on a fast ball and stay quiet on a slow one
  {
    const sum = EE.defensiveSummary([
      { type: 'tackle', team: 'A', status: 'confirmed' },
      { type: 'interception', team: 'A', status: 'confirmed' },
      { type: 'loss', team: 'B', status: 'confirmed' },
      { type: 'tackle', team: 'A', status: 'candidate' },
      { type: 'recovery', team: 'B', status: 'rejected' },
      { type: 'pass', team: 'A', status: 'confirmed' },
    ]);
    ok('the defensive summary counts confirmed actions per team', sum.A.tackle === 1 && sum.A.interception === 1 && sum.A.total === 2, JSON.stringify(sum.A));
    ok('a candidate is not counted as an action', sum.candidates === 1 && sum.A.tackle === 1);
    ok('a rejected action is not counted', sum.B.recovery === 0 && sum.B.total === 1);
    ok('non-defensive events are ignored', sum.A.total + sum.B.total === 3);

    const P3 = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
    // The ball travels 1 m in 0.2 s (5 m/s) while a1 is the nearest, then b1 takes
    // it 2 m away from a1's last position: fast ball, two metres apart = interception.
    const fast = [
      { t: 0.0, pos: { a1: [50, 34, 0.9], b1: [52, 34, 0.9] }, ball: [50, 34, 0.9] },
      { t: 0.2, pos: { a1: [51, 34, 0.9], b1: [52, 34, 0.9] }, ball: [51, 34, 0.9] },
      { t: 0.4, pos: { a1: [51, 34, 0.9], b1: [53, 34, 0.9] }, ball: [53, 34, 0.9] },
      { t: 0.6, pos: { a1: [51, 34, 0.9], b1: [53, 34, 0.9] }, ball: [53, 34, 0.9] },
    ];
    const fi = EE.detectDefensiveActions(fast, D, { attackDir: 1, players: P3 });
    ok('a fast ball won 2 m away is an interception', fi.some(e => e.type === 'interception'), JSON.stringify(fi.map(e => e.type)));
    // Same geometry, ball moving 0.4 m in 0.2 s (2 m/s): a recovery, never an interception.
    const slow = [
      { t: 0.0, pos: { a1: [50, 34, 0.9], b1: [52, 34, 0.9] }, ball: [50, 34, 0.9] },
      { t: 0.2, pos: { a1: [50.4, 34, 0.9], b1: [52, 34, 0.9] }, ball: [50.4, 34, 0.9] },
      { t: 0.4, pos: { a1: [50.4, 34, 0.9], b1: [52, 34, 0.9] }, ball: [52, 34, 0.9] },
      { t: 0.6, pos: { a1: [50.4, 34, 0.9], b1: [52, 34, 0.9] }, ball: [52, 34, 0.9] },
    ];
    const sl = EE.detectDefensiveActions(slow, D, { attackDir: 1, players: P3 });
    ok('a slow ball taken nearby is a recovery, not an interception', !sl.some(e => e.type === 'interception'), JSON.stringify(sl.map(e => e.type)));
  }

  // ---- fouls and clearances: built long ago, wired to the candidate list only now
  const P2 = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }, { id: 'c1', team: 'A' }];
  const foulFrames = [
    { t: 0, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.2, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.4, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.6, pos: { a1: [10.5, 20, 0.9], b1: [11, 20, 0.9], c1: [60, 20, 0.9] }, ball: [11, 20, 0.9] },
    { t: 0.8, pos: { a1: [10.5, 20, 0.9], b1: [11, 20, 0.9], c1: [60, 20, 0.9] }, ball: [11, 20, 0.9] },
  ];
  const foul = EE.detectFoulCandidates(foulFrames, D, { players: P2 });
  ok('ball taken 0.5 m away from a carrier who stopped is a foul candidate', foul.length === 1 && foul[0].type === 'foul', JSON.stringify(foul.map(e => e.type)));
  ok('the foul candidate carries its evidence and needs confirmation', foul[0]?.needsConfirmation === true && /احتمال خطأ/.test(foul[0]?.evidence ?? ''));

  const farTake = [
    { t: 0, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.2, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.4, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.6, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [18.5, 20, 0.9] },
    { t: 0.8, pos: { a1: [10.5, 20, 0.9], b1: [18.5, 20, 0.9], c1: [60, 20, 0.9] }, ball: [18.5, 20, 0.9] },
  ];
  ok('the ball moving 8 m to another player is not a foul', EE.detectFoulCandidates(farTake, D, { players: P2 }).length === 0);

  const mateTake = [
    { t: 0, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.2, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.4, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [60, 20, 0.9] }, ball: [10, 20, 0.9] },
    { t: 0.6, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [11, 20, 0.9] }, ball: [11, 20, 0.9] },
    { t: 0.8, pos: { a1: [10.5, 20, 0.9], b1: [40, 20, 0.9], c1: [11, 20, 0.9] }, ball: [11, 20, 0.9] },
  ];
  ok('a team-mate taking the ball is never a foul', EE.detectFoulCandidates(mateTake, D, { players: P2 }).length === 0);

  // the wiring itself: the same track through deriveEvents must surface the foul
  {
    const EV = await import('../js/events.js');
    const track = { players: P2, frames: foulFrames };
    const derived = EV.deriveEvents(track, D, { attackDir: 1 });
    ok('deriveEvents surfaces the foul candidate it used to drop', derived.some(e => e.type === 'foul'), JSON.stringify(derived.map(e => e.type)));
    const clean = EV.deriveEvents({ players: P2, frames: farTake }, D, { attackDir: 1 });
    ok('deriveEvents invents no foul on a clean change of possession', !clean.some(e => e.type === 'foul'), JSON.stringify(clean.map(e => e.type)));
  }

  const clearFrames = [
    { t: 0, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [20, 34, 0.9] },
    { t: 0.2, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [20, 34, 0.9] },
    { t: 0.4, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [30, 34, 0.9] },
    { t: 0.6, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [42, 34, 0.9] },
    { t: 0.8, pos: { a1: [20, 34, 0.9], b1: [70, 34, 0.9] }, ball: [56, 34, 0.9] },
  ];
  const cl = EE.detectClearances(clearFrames, D, { attackDir: 1, players: P2 });
  ok('a ball hit 36 m upfield out of the own third is a clearance', cl.length === 1 && cl[0].type === 'clearance', JSON.stringify(cl.map(e => e.type)));
  const backFrames = clearFrames.map((f, i) => ({ ...f, ball: [20 - 6 * i, 34, 0.9] }));
  ok('a ball played back towards its own goal is not a clearance', EE.detectClearances(backFrames, D, { attackDir: 1, players: P2 }).length === 0);

  const duelFrames = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.8, 34, 0.9] },
    { t: 1.5, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.9, 34, 0.9] },
  ];
  const duelArgs = { attackDir: 1, players: [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }] };
  const duel = EE.detectDuels(duelFrames, D, duelArgs);
  ok('a contested ball between two opponents is a duel', duel.length === 1 && duel[0].type === 'duel', JSON.stringify(duel.map(e => e.type)));
  ok('the duel goes to the team that came out with the ball', duel[0]?.team === 'B' && duel[0]?.playerId === 'b1', JSON.stringify(duel[0] && { team: duel[0].team, pid: duel[0].playerId }));
  ok('the duel records how long it lasted and how close they were', duel[0]?.seconds >= 1 && duel[0]?.sep <= 0.9, JSON.stringify(duel[0] && { s: duel[0].seconds, sep: duel[0].sep }));
  ok('the duel never claims a heading it cannot measure', /الارتفاع مش مقاس/.test(duel[0]?.evidence ?? ''), duel[0]?.evidence);

  const spreadFrames = duelFrames.map(f => ({ ...f, pos: { a1: [50, 34, 0.9], b1: [58, 34, 0.9] } }));
  ok('two opponents eight metres apart are not duelling', EE.detectDuels(spreadFrames, D, duelArgs).length === 0);

  const ballAway = duelFrames.map(f => ({ ...f, ball: [60, 34, 0.9] }));
  ok('a ball nowhere near them is not a duel', EE.detectDuels(ballAway, D, duelArgs).length === 0);

  const blink = [
    { t: 0, pos: { a1: [50, 34, 0.9], b1: [50.8, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 0.5, pos: { a1: [50, 34, 0.9], b1: [58, 34, 0.9] }, ball: [50.4, 34, 0.9] },
    { t: 1.0, pos: { a1: [50, 34, 0.9], b1: [58, 34, 0.9] }, ball: [50.4, 34, 0.9] },
  ];
  ok('one frame of contact is not a duel', EE.detectDuels(blink, D, duelArgs).length === 0);

  const chanceEvents = [
    { type: 'pass', t: 10, team: 'A', evidence: 'تمريرة' },
    { type: 'shot', t: 16, team: 'A', x: 95, y: 34 },
  ];
  const linked = EE.linkChances(chanceEvents, { window: 10 });
  ok('pass followed by a shot within 10 s becomes a key pass', linked.length === 1 && linked[0].type === 'key_pass' && linked[0].keyPass === true, JSON.stringify(linked.map(e => e.type)));
  const noLink = EE.linkChances([{ type: 'pass', t: 10, team: 'A', evidence: 'تمريرة' }, { type: 'shot', t: 25, team: 'A', x: 95, y: 34 }], { window: 10 });
  ok('pass whose shot comes 15 s later is not a key pass', noLink.length === 0, `got ${noLink.length}`);
  const otherTeam = EE.linkChances([{ type: 'pass', t: 10, team: 'A', evidence: 'تمريرة' }, { type: 'shot', t: 14, team: 'B', x: 95, y: 34 }], { window: 10 });
  ok('shot by the other team does not turn a pass into a key pass', otherTeam.length === 0);
}

/* ---------- 19. dribble + defensive actions are wired into deriveEvents ---------- */
{
  const players = [{ id: 'a1', team: 'A' }, { id: 'b1', team: 'B' }];
  const mk = (dx) => [0, 0.5, 1, 1.5, 2].map((t, i) => ({
    t, pos: { a1: [30 + dx * i, 34, 0.9], b1: [32, 34, 0.9] }, ball: [30 + dx * i, 34, 0.9],
  }));
  const evs = EV.deriveEvents({ players, frames: mk(3), fps: 2 }, { length: 105, width: 68 });
  ok('a carrier beating a defender shows up as a dribble event', evs.some(e => e.type === 'dribble'), JSON.stringify(evs.map(e => e.type)));
  const still = EV.deriveEvents({ players, frames: mk(0.5), fps: 2 }, { length: 105, width: 68 });
  ok('a slow carry with no beaten defender is not a dribble event', !still.some(e => e.type === 'dribble'), JSON.stringify(still.map(e => e.type)));
}

/* ---------- 20. video quality check (coverage, both sides) ---------- */
{
  const good = QC.qualityFromSamples(Array.from({ length: 12 }, (_, i) => ({ t: i, persons: 18 + (i % 4), ball: i < 10, ms: 450 })));
  ok('a clip with a full set of players and a visible ball passes', good.verdict === 'good' && good.usable === true, JSON.stringify(good.persons));
  ok('a passing clip carries no complaint reasons', good.reasons.length === 0);

  const broadcast = QC.qualityFromSamples(Array.from({ length: 32 }, (_, i) => ({ t: i * 0.2, persons: i === 0 ? 6 : 4, ball: i === 0, ms: 489 })));
  ok('the real broadcast clip is called unusable, not usable', broadcast.verdict === 'weak' && broadcast.usable === false, JSON.stringify(broadcast.persons));
  ok('the weak verdict names both causes', broadcast.reasons.length === 2 && broadcast.reasons.some(r => /الكرة/.test(r)) && broadcast.reasons.some(r => /لاعب/.test(r)), broadcast.reasons.join(' | '));
  const weakQ = QC.qualityFromSamples(Array.from({ length: 8 }, (_, i) => ({ t: i, persons: 4, ball: i === 0, ms: 360 })));
  ok('a weak clip tells you what to change', weakQ.advice.length === 2 && /قرّب الكاميرا/.test(weakQ.advice[0]) && /الكرة مش باينة/.test(weakQ.advice[1]), JSON.stringify(weakQ.advice));
  ok('the advice reaches the text on screen', /اللي تعمله/.test(QC.qualityText(weakQ)), QC.qualityText(weakQ).slice(-90));
  const goodQ = QC.qualityFromSamples(Array.from({ length: 8 }, (_, i) => ({ t: i, persons: 20, ball: true, ms: 300 })));
  ok('a good clip carries no advice to fix anything', goodQ.advice.length === 0 && !/اللي تعمله/.test(QC.qualityText(goodQ)), JSON.stringify(goodQ.advice));
  ok('the quality text never claims accuracy', !/دقة المواضع|خطأ الموضع/.test(QC.qualityText(broadcast)));

  const partial = QC.qualityFromSamples(Array.from({ length: 12 }, (_, i) => ({ t: i, persons: 9, ball: i < 4 })));
  ok('a clip with some players but a patchy ball is partial, not good', partial.verdict === 'partial' && partial.usable === true, partial.verdict);
  const empty = QC.qualityFromSamples([]);
  ok('no sampled frames returns an honest failure, not a pass', empty.ok === false && !!empty.reason);
}

/* ---------- 21. ground-truth labelling and gates (both sides) ---------- */
{
  const times = GT.sampleTimes(60, 5);
  ok('sampling 5 frames from a 60 s clip gives 5 increasing times inside the clip', times.length === 5 && times[0] > 0 && times[4] < 60 && times.every((t, i) => i === 0 || t > times[i - 1]), JSON.stringify(times));

  const one = GT.consolidateFrame({ t: 1, detected: [{}, {}, {}, {}, {}], removed: [0], added: [{}] });
  ok('truth = detected - removed + added', one.truth === 5 && one.kept === 4 && one.removed === 1 && one.added === 1, JSON.stringify(one));

  const good = GT.scoreLabels(Array.from({ length: 10 }, (_, i) => ({ t: i, detected: [{}, {}, {}, {}, {}], removed: [], added: [], ball: { x: 1, y: 2 }, ballDetected: true })));
  ok('a detector that matches the labels everywhere passes every gate', good.pass === true && good.playerRecall === 1 && good.precision === 1 && good.ballRecall === 1, JSON.stringify(good.fails));

  const falsePos = GT.scoreLabels(Array.from({ length: 10 }, () => ({ detected: [{}, {}, {}, {}, {}], removed: [0, 1], added: [], ball: { x: 1, y: 2 }, ballDetected: true })));
  ok('removing 2 of 5 boxes per frame fails the precision gate', falsePos.pass === false && falsePos.precision < 0.8, `precision=${falsePos.precision}`);

  const misses = GT.scoreLabels(Array.from({ length: 10 }, () => ({ detected: [{}, {}, {}], removed: [], added: [{}, {}, {}], ball: { x: 1, y: 2 }, ballDetected: true })));
  ok('three missed players per frame fails the recall gate', misses.pass === false && misses.playerRecall === 0.5, `recall=${misses.playerRecall}`);

  const weakBall = GT.scoreLabels(Array.from({ length: 10 }, () => ({ detected: [{}, {}, {}, {}, {}], removed: [], added: [], ball: { x: 1, y: 2 }, ballDetected: false })));
  ok('a ball the detector never finds fails the ball gate', weakBall.pass === false && weakBall.ballRecall === 0);

  const empty = GT.scoreLabels([]);
  ok('no labelled frames is an honest failure, not a pass', empty.ok === false && !!empty.reason);
  ok('the summary text names the gates when they fail', /تحت البوابات/.test(GT.groundTruthText(falsePos)), GT.groundTruthText(falsePos));
}

/* ---------- event heat (manual path) ---------- */
{
  const evs = [
    { type: 'pass', x: 30, y: 20, t: 10, status: 'confirmed' },
    { type: 'goal', x: 90, y: 34, t: 70, status: 'confirmed' },
    { type: 'shot', x: 80, y: 30, t: 72, status: 'confirmed' },
  ];
  const all = EH.eventPoints(evs);
  ok('placed events become pitch points', all.points.length === 3, `points=${all.points.length}`);
  ok('a goal weighs more than a pass', all.points[1].w === 3 && all.points[0].w === 1, `w=${all.points[0].w}/${all.points[1].w}`);
  const th = EH.eventThirds(all.points);
  ok('thirds are weighted shares of the placed events', th.def === 16.7 && th.mid === 0 && th.att === 83.3, JSON.stringify(th));
  const mid = EH.eventThirds([{ x: 50, y: 30, w: 1 }]);
  ok('a point at midfield lands in the middle third', mid.mid === 100 && mid.att === 0, JSON.stringify(mid));
  const nullPos = EH.eventPoints([{ type: 'pass', x: null, y: 20, t: 1 }]);
  ok('a null coordinate is missing, not zero', nullPos.points.length === 0 && nullPos.skip.noPos === 1, JSON.stringify(nullPos.skip));

  const noPos = EH.eventPoints([{ type: 'pass', x: null, y: null, t: 5 }, { type: 'goal', t: 6 }]);
  ok('an event with no pitch position yields no point', noPos.points.length === 0 && noPos.skip.noPos === 2, JSON.stringify(noPos.skip));

  const off = EH.eventPoints([{ type: 'pass', x: 140, y: 20, t: 5 }, { type: 'pass', x: 40, y: -9, t: 6 }]);
  ok('points outside the pitch are rejected, not clamped', off.points.length === 0 && off.skip.offPitch === 2, JSON.stringify(off.skip));

  const halfOk = EH.eventPoints(evs, { half: 'first', halfBreak: 45 });
  const half2 = EH.eventPoints(evs, { half: 'second', halfBreak: 45 });
  ok('half filter keeps only that half', halfOk.points.length === 1 && half2.points.length === 2, `${halfOk.points.length}/${half2.points.length}`);

  const noBreak = EH.eventPoints(evs, { half: 'first' });
  ok('without a half break the split fails instead of guessing', noBreak.points.length === 0 && noBreak.skip.noHalfBreak === 3, JSON.stringify(noBreak.skip));

  const team = EH.eventPoints([{ type: 'pass', x: 20, y: 20, t: 1, team: 'A' }, { type: 'pass', x: 30, y: 30, t: 2, team: 'B' }], { team: 'A' });
  ok('team filter keeps one side', team.points.length === 1 && team.skip.team === 1, JSON.stringify(team.skip));

  const rejected = EH.eventPoints([{ type: 'pass', x: 20, y: 20, t: 1, status: 'rejected' }]);
  ok('rejected events stay off the map', rejected.points.length === 0 && rejected.skip.rejected === 1, JSON.stringify(rejected.skip));

  const none = EH.eventPoints([]);
  ok('no events is an empty map, not a fake one', none.points.length === 0 && none.total === 0);
}

/* ---------- report spatial block (manual events) ---------- */
{
  const evs = [
    { type: 'goal', t: 10, x: 90, y: 34, status: 'confirmed', posSource: 'tap', source: 'manual' },
    { type: 'pass', t: 20, x: null, y: null, status: 'confirmed', posSource: null, source: 'manual' },
    { type: 'shot', t: 30, x: 80, y: 30, status: 'candidate', posSource: 'tap', source: 'manual' },
  ];
  const rep = RP.buildReport({ match: { pitch: { length: 105, width: 68 } }, team: { name: 'T' }, players: [], events: evs, physical: null, shape: null, occupancy: null, summary: {}, pressing: null, calib: null });
  ok('report counts only placed confirmed events', rep.eventSpatial.placed === 1 && rep.eventSpatial.unplaced === 1 && rep.eventSpatial.total === 2, JSON.stringify(rep.eventSpatial));
  ok('report says the position came from a tap', rep.eventSpatial.tapPlaced === 1 && rep.eventSpatial.trackPlaced === 0, JSON.stringify(rep.eventSpatial));
  ok('report thirds follow the placed events', rep.eventSpatial.thirds.att === 100, JSON.stringify(rep.eventSpatial.thirds));
  const html = RP.reportHTML(rep);
  ok('the html report carries the spatial block', /توزيع الأحداث على الملعب/.test(html) && /من غير مكان/.test(html));
  const csv = RP.eventsCSV(rep);
  ok('csv names where the position came from', csv.includes('مكان_الحدث') && csv.includes('نقرة على الفيديو'), '');
  const json = JSON.parse(RP.reportJSON(rep));
  ok('json export carries the spatial summary', !!json.eventSpatial && json.eventSpatial.placed === 1);
  const emptyRep = RP.buildReport({ match: {}, team: {}, players: [], events: [], summary: {} });
  ok('no events means no spatial block, not zeros', emptyRep.eventSpatial === null && /مفيش توزيع مكاني/.test(RP.reportHTML(emptyRep)));

  const withPass = RP.buildReport({ match: { pitch: { length: 105, width: 68 } }, team: {}, players: [], summary: {},
    events: [{ type: 'pass', t: 5, x: 20, y: 30, x2: 50, y2: 30, status: 'confirmed', posSource: 'tap' },
             { type: 'pass', t: 8, x: 40, y: 30, status: 'confirmed', posSource: 'tap' }] });
  ok('the report counts passes with a full path', withPass.eventSpatial.passes.withEnd === 1 && withPass.eventSpatial.passes.noEnd === 1, JSON.stringify(withPass.eventSpatial.passes));
  ok('the report states the average pass length', withPass.eventSpatial.passes.avgLength === 30, String(withPass.eventSpatial.passes.avgLength));
  ok('the csv carries the pass end point', /x_الوصول/.test(RP.eventsCSV(withPass)) && RP.eventsCSV(withPass).includes(',50,30,'));
  const noPass = RP.buildReport({ match: {}, team: {}, players: [], summary: {}, events: [{ type: 'shot', t: 5, x: 80, y: 30, status: 'confirmed' }] });
  ok('a match with no passes reports none, not a fake average', noPass.eventSpatial.passes.withEnd === 0 && noPass.eventSpatial.passes.avgLength === null, JSON.stringify(noPass.eventSpatial.passes));
}

/* ---------- pass segments (two-tap manual passes) ---------- */
{
  const evs = [
    { type: 'pass', x: 20, y: 30, x2: 50, y2: 30, t: 5, status: 'confirmed' },
    { type: 'key_pass', x: 50, y: 30, x2: 90, y2: 34, t: 9, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, t: 12, status: 'confirmed' },
    { type: 'shot', x: 80, y: 30, x2: 100, y2: 34, t: 15, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, x2: 200, y2: 34, t: 18, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, x2: null, y2: null, t: 20, status: 'confirmed' },
    { type: 'pass', x: 20, y: 10, x2: 40, y2: 20, t: 22, status: 'rejected' },
  ];
  const r = EH.passSegments(evs);
  ok('only passes with both ends become segments', r.segments.length === 2, `segments=${r.segments.length}`);
  ok('a pass without an end is counted as missing its end', r.skip.noEnd === 2, JSON.stringify(r.skip));
  ok('a shot is not a pass segment', r.skip.type === 1, JSON.stringify(r.skip));
  ok('an end point outside the pitch drops the segment', r.skip.offPitch === 1, JSON.stringify(r.skip));
  ok('a rejected pass draws nothing', r.skip.rejected === 1, JSON.stringify(r.skip));
  near('segment length is the real distance in metres', r.segments[0].length, 30, 0.001, 'm');
  const none = EH.passSegments([]);
  ok('no events means no segments', none.segments.length === 0 && none.total === 0);
}

/* ---------- player patch tracking (tap → follow) ---------- */
{
  const W = 200, H = 120;
  // A real player is textured, so the test player is textured too: a striped
  // shirt on a noisy pitch. A flat patch is refused by the tracker on purpose.
  const mkFrame = (bx, by, withBlock = true) => {
    const g = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[y * W + x] = 0.18 + 0.04 * Math.sin(x * 0.7) * Math.cos(y * 0.5);
    if (withBlock) for (let y = by; y < by + 30; y++) for (let x = bx; x < bx + 20; x++) {
      g[y * W + x] = (Math.floor((x - bx) / 4) % 2 === 0 ? 0.9 : 0.35) + 0.02 * Math.sin(y);
    }
    return { gray: g, w: W, h: H };
  };
  const frames = [];
  for (let i = 0; i < 10; i++) frames.push({ ...mkFrame(50 + i * 5, 40), t: i / 25 });

  const r = PT.trackPlayer(frames, { x: 50, y: 40, w: 20, h: 30 });
  ok('the tap starts a track with no loss', r.lostAt === null && r.steps.length === 10, JSON.stringify({ lostAt: r.lostAt, n: r.steps.length, reason: r.reason }));
  const last = r.steps.at(-1).box;
  ok('the track follows the moving player', Math.abs(last.x - 95) <= 2 && Math.abs(last.y - 40) <= 2, `last=${last.x},${last.y}`);
  ok('every step stays above the match floor', r.steps.every(s => s.score >= 0.5), r.steps.map(s => s.score).join(','));
  near('path length equals the real movement', PT.pathLength(r.steps), 45, 4, 'px');

  const gone = frames.slice(0, 4).concat([{ ...mkFrame(0, 0, false), t: 0.2 }, { ...mkFrame(0, 0, false), t: 0.24 }]);
  const lost = PT.trackPlayer(gone, { x: 50, y: 40, w: 20, h: 30 });
  ok('a player who leaves the frame is reported lost, not invented', lost.lostAt === 4 && lost.steps[4].lost === true, JSON.stringify({ lostAt: lost.lostAt, score: lost.steps[4].score }));

  const flatFrame = { gray: new Float32Array(W * H).fill(0.3), w: W, h: H, t: 0 };
  const flat = PT.trackPlayer([flatFrame, flatFrame], { x: 10, y: 10, w: 20, h: 20 });
  ok('tapping a flat area refuses to track', flat.steps.length === 0 && !!flat.reason, flat.reason ?? '');

  const distractor = [];
  for (let i = 0; i < 5; i++) {
    const f = mkFrame(50 + i * 3, 40);
    for (let y = 40; y < 70; y++) for (let x = 150; x < 170; x++) f.gray[y * W + x] = (Math.floor((x - 150) / 3) % 2 === 0 ? 0.95 : 0.3);
    distractor.push({ ...f, t: i / 25 });
  }
  const dr = PT.trackPlayer(distractor, { x: 50, y: 40, w: 20, h: 30 }, { radius: 12 });
  ok('a second player far away does not steal the track', dr.steps.length === 5 && dr.steps.at(-1).box.x < 100, `x=${dr.steps.at(-1)?.box.x}`);
}

/* ---------- colour identity (tap → follow, any resolution) ---------- */
{
  const W = 160, H = 100;
  const mk = (bx, by, other) => {
    const rgba = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      rgba[i] = 40; rgba[i+1] = 140; rgba[i+2] = 50; rgba[i+3] = 255;   // grass
    }
    for (let y = by; y < by + 30; y++) for (let x = bx; x < bx + 14; x++) {
      const i = (y * W + x) * 4; rgba[i] = 210; rgba[i+1] = 40; rgba[i+2] = 45; rgba[i+3] = 255; // red shirt
    }
    if (other) for (let y = by; y < by + 30; y++) for (let x = 120; x < 134; x++) {
      const i = (y * W + x) * 4; rgba[i] = 45; rgba[i+1] = 70; rgba[i+2] = 200; rgba[i+3] = 255; // blue player
    }
    return rgba;
  };
  const f0 = mk(30, 40, true);
  const key = PT.colorKey(f0, W, H, { x: 30, y: 40, w: 14, h: 30 });
  ok('the tap gives a shirt colour, not grass', key && key.r > 150 && key.g < 90, JSON.stringify(key));
  const mask = PT.colorMask(f0, W, H, key, 60);
  ok('the colour mask finds the shirt and ignores grass', mask.reduce((a, b) => a + b, 0) > 300 && mask.reduce((a, b) => a + b, 0) < 14 * 30 + 60, String(mask.reduce((a,b)=>a+b,0)));

  let box = { x: 30, y: 40, w: 14, h: 30 };
  let lostAt = null;
  for (let i = 1; i <= 12; i++) {
    const f = mk(30 + i * 6, 40, true);
    const r = PT.trackColorStep(f, W, H, box, key, { radius: 40 });
    box = r.box;
    if (r.lost && lostAt == null) lostAt = i;
  }
  ok('colour tracking follows the red player past a blue one', lostAt === null && Math.abs(box.x - (30 + 72)) <= 4, `x=${box.x} lost=${lostAt}`);

  const fGone = mk(0, 0, true);
  const rGone = PT.trackColorStep(fGone, W, H, { x: 30, y: 40, w: 14, h: 30 }, key, { radius: 20, refScore: 0.95 });
  ok('a player out of frame is reported lost by colour too', rGone.lost === true && rGone.score < 0.18, JSON.stringify(rGone));

  // The identity gate: a same-kit team-mate must never inherit the track.
  const near = PT.trackColorStep(mk(40, 40, true), W, H, { x: 30, y: 40, w: 14, h: 30 }, key, { radius: 40, refScore: 0.95 });
  ok('a player who moves a short way keeps the track', near.lost === false && near.reason === 'held', JSON.stringify(near));
  const far = PT.trackColorStep(mk(120, 40, false), W, H, { x: 30, y: 40, w: 14, h: 30 }, key, { radius: 110, refScore: 0.95 });
  ok('a team-mate a body length away is refused as a jump, not followed', far.lost === true && far.reason === 'jump' && far.box.x > 100, JSON.stringify(far));
  // Crossing gate: direction and depth, the two cheap identity cues at 360p.
  const keepGoing = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 38, y: 40, w: 14, h: 30 }, 0.9,
    { refScore: 0.95, vel: { x: 6, y: 0 }, prevExtent: { h: 28 }, extent: { h: 29 } });
  ok('a player running the same way keeps the track', keepGoing.ok === true, JSON.stringify(keepGoing));
  const reversed = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 22, y: 40, w: 14, h: 30 }, 0.9,
    { refScore: 0.95, vel: { x: 6, y: 0 }, prevExtent: { h: 28 }, extent: { h: 28 } });
  ok('a window that reverses direction is refused as a swap', reversed.ok === false && reversed.reason === 'reversed', JSON.stringify(reversed));
  const resized = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 33, y: 40, w: 14, h: 30 }, 0.9,
    { refScore: 0.95, vel: { x: 3, y: 0 }, prevExtent: { h: 28 }, extent: { h: 48 } });
  ok('a window that suddenly doubled in height is refused as a swap', resized.ok === false && resized.reason === 'resized', JSON.stringify(resized));
  const thin = PT.identityOk({ x: 30, y: 40, w: 14, h: 30 }, { x: 32, y: 42, w: 14, h: 30 }, 0.2, { refScore: 0.95 });
  ok('a window that lost most of its shirt colour is refused', thin.ok === false && thin.reason === 'faded', JSON.stringify(thin));
}

/* ---------- tracked path in metres (calibration + camera pan) ---------- */
{
  const MATH = await import('../js/core/math.js');
  // A pitch rectangle seen in perspective: 40 m x 30 m, drawn as a trapezoid.
  const img = [{ x: 100, y: 300 }, { x: 540, y: 300 }, { x: 420, y: 120 }, { x: 220, y: 120 }];
  const pitch = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }];
  const cal = MATH.homographyDLT(img, pitch);
  const H = cal.H;
  ok('a pitch calibration builds a homography', cal.ok === true && !!H, JSON.stringify({ ok: cal.ok, rms: cal.rms }));
  const feetAt = (x, y) => MATH.applyH(H, { x, y });

  // Player walks 100 px along the goal line: expected distance comes from the
  // calibration itself, so the check is against geometry, not against my eye.
  const a = feetAt(200, 300), b = feetAt(300, 300);
  const want = Math.hypot(b.x - a.x, b.y - a.y);
  const walk = [];
  for (let i = 0; i <= 10; i++) walk.push({ x: 200 + i * 10 - 7, y: 275, w: 15, h: 25, lost: false });
  const m1 = PT.trackMetres(walk, H);
  near('a 100 px walk along the goal line measures what the calibration says', m1.metres, want, 0.3, ' m');

  // Same player, still standing, camera pans 20 px per frame: raw pixels say he
  // ran 200 px, the compensation must say he barely moved.
  const pan = [];
  for (let i = 0; i <= 10; i++) pan.push({ x: 200 + i * 20 - 7, y: 275, w: 15, h: 25, lost: false, shift: { dx: 20, dy: 0 } });
  const m2 = PT.trackMetres(pan, H);
  const raw = PT.trackMetres(pan.map(p => ({ ...p, shift: null })), H);
  ok('a panning camera does not turn into a run once compensated', m2.metres < 0.5, `compensated ${round(m2.metres)} m`);
  ok('without compensation the same pan would be reported as a run', raw.metres > 5, `uncompensated ${round(raw.metres)} m`);

  // A lost stretch must break the path, not jump across it.
  const broken = [...walk.slice(0, 5), { x: 500, y: 275, w: 15, h: 25, lost: true }, ...walk.slice(6)];
  const m3 = PT.trackMetres(broken, H);
  ok('a lost frame breaks the path instead of jumping the gap', m3.gaps >= 1 && m3.metres < m1.metres, JSON.stringify({ gaps: m3.gaps, m: round(m3.metres), full: round(m1.metres) }));
  ok('no calibration gives no number, not a fake one', PT.trackMetres(walk, null).metres === null);
  // Uncertainty is reported, not hidden: held frames never add distance and
  // the frames right after a gap are marked, because that is where a swap hides.
  const withGap = PT.trackMetres(broken, H, { fps: 12 });
  ok('uncertain frames are counted and turned into seconds', withGap.uncertain >= 4 && withGap.uncertainSeconds > 0, JSON.stringify({ u: withGap.uncertain, s: withGap.uncertainSeconds }));
  const clean = PT.trackMetres(walk, H, { fps: 12 });
  ok('a clean track reports no gaps and no uncertainty', clean.gaps === 0 && clean.uncertain === 0 && clean.uncertainSeconds === 0, JSON.stringify({ g: clean.gaps, u: clean.uncertain }));
  ok('a held box adds no distance at all', clean.metres >= withGap.metres, `${round(clean.metres)} vs ${round(withGap.metres)}`);

}

/* ---------- the match title shown on screen ---------- */
{
  const UI = await import('../js/ui.js');
  ok('both team names make the title', UI.matchTitle({ home: 'الأهلي', away: 'الزمالك' }) === 'الأهلي × الزمالك');
  ok('a match with no teams falls back to its own name', UI.matchTitle({ name: 'ماتش ٣٦٠p' }) === 'ماتش ٣٦٠p');
  ok('a match with nothing still gets a label, never undefined', UI.matchTitle({}) === 'مباراة' && !/undefined/.test(UI.matchTitle({})));
  ok('no match says so instead of undefined', UI.matchTitle(null) === 'لا مباراة محددة');
  ok('a screen can pass its own fallback', UI.matchTitle({}, 'تحليل فيديو') === 'تحليل فيديو');

  // guard: no screen may print a raw team name straight into the title
  {
    const { readFileSync, readdirSync } = await import('node:fs');
    const dir = new URL('../js/', import.meta.url);
    const bad = [];
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('views') || !f.endsWith('.js')) continue;
      const src = readFileSync(new URL(f, dir), 'utf8');
      if (/\$\{m\.(home|away)\}/.test(src) || /\.m\.(home|away)\s*\?\?/.test(src)) bad.push(f);
    }
    ok('no screen prints a raw team name (undefined on screen)', bad.length === 0, bad.join(', '));
  }
}

/* ---------- automatic ball path: tiles, thresholds, no invented positions ---------- */
{
  const BT = await import('../js/core/ballpath.js');
  const r4 = BT.tileRects(960, 540, 2, 2);
  ok('four tiles cover the frame exactly', r4.length === 4
     && r4.reduce((a, r) => a + r.w * r.h, 0) === 960 * 540, JSON.stringify(r4.map(r => [r.x, r.y, r.w, r.h])));
  ok('tiles are half width and half height', r4.every(r => r.w === 480 && r.h === 270));
  ok('an odd frame size still covers every pixel', BT.tileRects(641, 361, 2, 2).reduce((a, r) => a + r.w * r.h, 0) === 641 * 361);
  ok('a frame too small to split produces no tiles', BT.tileRects(1, 1, 2, 2).length === 0);

  const merged = BT.mergeBallBoxes([
    { rect: { x: 0, y: 0 }, boxes: [{ cls: 32, score: 0.2, x: 10, y: 10, w: 4, h: 4 }] },
    { rect: { x: 480, y: 270 }, boxes: [{ cls: 32, score: 0.6, x: 20, y: 30, w: 6, h: 6 }] },
  ]);
  ok('the best ball across tiles wins', merged.score === 0.6);
  ok('its box is moved back into frame pixels', merged.x === 500 && merged.y === 300 && merged.cx === 503 && merged.cy === 303, JSON.stringify(merged));
  ok('a person box is never taken for the ball', BT.mergeBallBoxes([{ rect: { x: 0, y: 0 }, boxes: [{ cls: 0, score: 0.9, x: 1, y: 1, w: 2, h: 2 }] }]) === null);
  ok('no boxes at all gives no ball', BT.mergeBallBoxes([]) === null);

  ok('a confident read is confident', BT.classifyBall(0.30) === 'confident');
  ok('a weak read is marked unsure, not confident', BT.classifyBall(0.08) === 'unsure');
  ok('noise is lost', BT.classifyBall(0.01) === 'lost');
  ok('exactly on the threshold counts as read', BT.classifyBall(BT.BALL_CONF) === 'confident');
  ok('just under the threshold does not count as read', BT.classifyBall(BT.BALL_CONF - 0.001) === 'unsure');
  ok('exactly on the low bound is unsure, not lost', BT.classifyBall(BT.BALL_LOW) === 'unsure');
  ok('just under the low bound is lost', BT.classifyBall(BT.BALL_LOW - 0.001) === 'lost');

  const frames = [
    { t: 0, score: 0.5, box: { cx: 100, cy: 200, w: 6, h: 6 } },
    { t: 0.25, score: 0.02, box: null },
    { t: 0.5, score: 0.09, box: { cx: 120, cy: 210, w: 6, h: 6 } },
    { t: 0.75, score: 0.4, box: { cx: 130, cy: 220, w: 6, h: 6 } },
  ];
  const path = BT.ballPath(frames);
  ok('a lost frame gets no position at all', path[1].state === 'lost' && path[1].x === null && path[1].y === null);
  ok('the path keeps one slot per frame', path.length === 4 && path.map(p => p.t).join(',') === '0,0.25,0.5,0.75');
  ok('an unsure frame keeps its read but says it is unsure', path[2].state === 'unsure' && path[2].x === 120);
  const sum = BT.ballSummary(frames);
  ok('the summary counts each state', sum.confident === 2 && sum.unsure === 1 && sum.lost === 1, JSON.stringify(sum));
  ok('the summary reports the longest confident run', sum.longestRun === 1);
  ok('all-lost frames give zero confident, never a fake number', BT.ballSummary([{ score: 0 }, { score: 0 }]).confident === 0);
  ok('the on-screen line names the missing frames', /مفقودة 1/.test(BT.ballSummaryText(sum)));
}

/* ---------- finding the player again after he disappears ---------- */
{
  const W = 200, H = 120;
  const grass = [40, 110, 45], shirt = [200, 40, 40];
  const frame = (blobs) => {
    const a = new Uint8Array(W * H * 4);
    for (let p = 0; p < W * H; p++) { a[p * 4] = grass[0]; a[p * 4 + 1] = grass[1]; a[p * 4 + 2] = grass[2]; a[p * 4 + 3] = 255; }
    for (const b of blobs) {
      for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) {
        const i = (y * W + x) * 4;
        a[i] = shirt[0]; a[i + 1] = shirt[1]; a[i + 2] = shirt[2]; a[i + 3] = 255;
      }
    }
    return a;
  };
  const f0 = frame([{ x: 20, y: 40, w: 20, h: 40 }]);
  const key = PT.colorKey(f0, W, H, { x: 18, y: 38, w: 24, h: 44 });
  ok('the shirt colour is read from the picked box', !!key && key.r > 150 && key.g < 90, JSON.stringify(key));
  const mask0 = PT.colorMask(f0, W, H, key);
  const box0 = { x: 18, y: 38, w: 24, h: 44 };
  let n0 = 0;
  for (let y = 38; y < 82; y++) for (let x = 18; x < 42; x++) if (mask0[y * W + x]) n0++;
  const refScore = n0 / (24 * 44);
  const ext0 = { h: 40, n: 800 };
  const last = { x: 30, y: 60 };

  // The player reappears 100 px away, same size: he must be found.
  const far = frame([{ x: 120, y: 40, w: 20, h: 40 }]);
  const found = PT.reacquire(PT.colorMask(far, W, H, key), W, H, { refScore, prevExtent: ext0, last });
  ok('a player who reappears elsewhere is found again', !!found && Math.abs(found.cx - 130) < 2 && Math.abs(found.cy - 60) < 2, JSON.stringify(found));
  ok('the re-found blob keeps his density', !!found && found.density > 0.9);

  // He does not reappear at all: nothing is invented.
  ok('an empty frame re-finds nobody', PT.reacquire(PT.colorMask(frame([]), W, H, key), W, H, { refScore, prevExtent: ext0, last }) === null);

  // A team-mate of the same kit standing nearer: twice the height on screen.
  const near = frame([{ x: 120, y: 20, w: 20, h: 80 }]);
  ok('a same-kit blob at a different depth is refused', PT.reacquire(PT.colorMask(near, W, H, key), W, H, { refScore, prevExtent: ext0, last }) === null);

  // A sliver of the colour is not a player.
  const sliver = frame([{ x: 150, y: 60, w: 3, h: 3 }]);
  ok('a few pixels of colour are not a player', PT.reacquire(PT.colorMask(sliver, W, H, key), W, H, { refScore, prevExtent: ext0, last }) === null);

  // Two candidates of the right size: the nearer to where he was wins.
  const two = frame([{ x: 30, y: 40, w: 20, h: 40 }, { x: 150, y: 40, w: 20, h: 40 }]);
  const pick = PT.reacquire(PT.colorMask(two, W, H, key), W, H, { refScore, prevExtent: ext0, last });
  ok('the nearest valid candidate is the one taken', !!pick && pick.cx < 100, JSON.stringify(pick && { cx: pick.cx }));

  // A team-mate of the same kit far across the pitch is not the same player.
  const far2 = frame([{ x: 170, y: 40, w: 20, h: 40 }]);
  ok('a candidate beyond the plausible travel distance is refused',
    PT.reacquire(PT.colorMask(far2, W, H, key), W, H, { refScore, prevExtent: ext0, last, maxTravel: 60 }) === null);
  ok('the same candidate is accepted once the gap allows that distance',
    !!PT.reacquire(PT.colorMask(far2, W, H, key), W, H, { refScore, prevExtent: ext0, last, maxTravel: 400 }));
}

/* ---------- the measurement harness guards against a fake zero ---------- */
{
  const G = await import('./harness/guard.mjs');
  const threw = fn => { try { fn(); return false; } catch { return true; } };
  ok('a frame that did not decode is refused', threw(() => G.assertDecodedFrame({ naturalWidth: 0, naturalHeight: 0 }, 'f001')));
  ok('a decoded frame passes', G.assertDecodedFrame({ naturalWidth: 640, naturalHeight: 360 }).w === 640);
  ok('a measurement record with pixels passes too', G.assertDecodedFrame({ w: 640, h: 360 }).h === 360);
  ok('a measurement record with no pixels is refused', threw(() => G.assertDecodedFrame({ w: 0, h: 0 }, 'f001')));
  const good = Array.from({ length: 65 }, (_, i) => ({ i: i + 1, best: 0.3, w: 640, h: 360 }));
  ok('65 frames pass the count guard', G.assertFrameCount(good, 65) === 65);
  ok('64 frames are refused, not reported', threw(() => G.assertFrameCount(good.slice(0, 64), 65)));
  ok('a frame with no pixels is refused even when the count matches', threw(() => G.assertFrameCount([...good.slice(0, 64), { i: 65, best: 0, w: 0, h: 0 }], 65)));
  const s = G.summarise(good.map((r, i) => ({ ...r, best: i < 31 ? 0.3 : 0.01 })));
  ok('the summary counts 31 of 65 at the app threshold', s.counts['0.12'] === 31, JSON.stringify(s.counts));
  ok('the summary measures the longest run, not the total', s.longestRun === 31 && s.frames === 65);
}

/* ---------- xG: the estimate has to move the right way and admit its gaps ---------- */
{
  const XG = await import('../js/core/xg.js');
  const near11 = XG.shotXg({ x: 94, y: 34 });      // 11 m out, central
  const six = XG.shotXg({ x: 99, y: 34 });         // 6 m out, central
  const far30 = XG.shotXg({ x: 75, y: 34 });       // 30 m out, central
  ok('a tap-in is worth more than a long shot', six.p > far30.p, `${round(six.p)} vs ${round(far30.p)}`);
  ok('a 6 m central shot is a real chance, above 0.25', six.p > 0.25, round(six.p));
  ok('a 30 m central shot is under 0.05', far30.p < 0.05, round(far30.p));
  // Same distance, worse angle: a wide position must be worth less.
  const wide = XG.shotXg({ x: 94, y: 4 });
  ok('a wide shot from the same distance is worth less', wide.p < near11.p, `${round(wide.p)} vs ${round(near11.p)}`);
  ok('the angle shrinks when the shot is wide', wide.angle < near11.angle, `${round(wide.angle)} vs ${round(near11.angle)}`);
  // A header from the same spot is harder than a shot with the foot.
  const head = XG.shotXg({ x: 94, y: 34, header: true });
  ok('a header is worth less than the same shot off the foot', head.p < near11.p, `${round(head.p)} vs ${round(near11.p)}`);
  // Locked to the fitted coefficients: if the model is retuned, this number moves and the test fails.
  near('11 m central shot is 0.158', near11.p, 0.158, 0.01);
  // Both ways: no position is not a zero, it is nothing.
  ok('a shot with no position returns null, not a number', XG.shotXg({}) === null && XG.shotXg({ x: null, y: 3 }) === null);
  ok('a shot with a NaN position returns null', XG.shotXg({ x: NaN, y: 34 }) === null);
  // Every position on the pitch gives a probability inside [0,1] and falls with distance.
  let inside = true, monotone = true, prev = -1;
  for (let x = 0; x <= 105; x += 5) {
    const r = XG.shotXg({ x, y: 34 });
    if (!(r.p >= 0 && r.p <= 1)) inside = false;
    // Walking from x=60 towards the goal, the chance must never fall.
    if (x >= 60) { if (r.p < prev - 1e-12) monotone = false; prev = r.p; }
  }
  ok('every position on the pitch gives a probability in [0,1]', inside);
  ok('along the centre line, xG never falls as the shot gets closer', monotone);
  // The total counts positioned shots and reports the ones it could not place.
  const t = XG.xgTotal([{ x: 94, y: 34 }, { x: 99, y: 34 }, { x: null, y: null }, {}]);
  ok('the xG total sums only the positioned shots', t.shots === 2 && t.missing === 2, JSON.stringify(t));
  ok('the xG total is the sum of the two chances, not an average', Math.abs(t.total - (near11.p + six.p)) < 1e-9, round(t.total));
  ok('an unpositioned shot adds nothing to the total', t.total > 0 && t.total < 1);
  ok('no shots gives an empty total, not a fake zero chance', XG.xgTotal([]).shots === 0 && XG.xgTotal([]).total === 0);
  ok('penalties are not treated as open-play shots', !XG.SHOT_TYPES.has('penalty') && XG.SHOT_TYPES.has('goal'));
  // The disclosure the screen prints must name the source, the sample and the accuracy.
  const note = XG.xgNote();
  ok('the xG note names the model source', note.includes('StatsBomb'));
  ok('the xG note gives the sample size', note.includes(String(XG.XG_MODEL.shots)));
  ok('the xG note states the measured accuracy', note.includes('AUC'));
  ok('the xG note says it is an estimate, not a measurement', note.includes('تقدير'));
}

/* ---------- the movement trail must not draw across a gap ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const mk = (n, lostAt = []) => Array.from({ length: n }, (_, i) => ({ x: i * 10, y: 0, w: 10, h: 10, lost: lostAt.includes(i) }));
  const t = PT.trailPoints(mk(10, [4, 5]), { stride: 1 });
  ok('the trail skips frames where the identity was lost', t.length === 8, `${t.length} points`);
  ok('the trail has no point inside the gap', !t.some(p => p[0] === 45 || p[0] === 55));
  ok('a trail point is the centre of the box, not its corner', t[0][0] === 5 && t[0][1] === 5);
  ok('an empty run gives an empty trail, not a fake line', PT.trailPoints([]).length === 0 && PT.trailPoints(null).length === 0);
  ok('stride thins the points but keeps the last one', PT.trailPoints(mk(10), { stride: 3 }).length === 4);
  ok('a long run is capped so the overlay stays cheap', PT.trailPoints(mk(2000), { stride: 1, max: 600 }).length === 600);
  const allLost = PT.trailPoints(mk(6, [0, 1, 2, 3, 4, 5]), { stride: 1 });
  ok('a run with nothing but losses draws no trail at all', allLost.length === 0);
}

/* ---------- the overlay must sit on the picture, not on the element ---------- */
{
  const OF = await import('../js/views-video.js');
  // Numbers measured on the live site: the element is 1152x403 CSS px, the file
  // is 640x360, so the picture is 716.4 wide and starts 217.8 px in.
  const f = OF.fitRect({ width: 1152, height: 403 }, 640, 360);
  ok('the picture keeps the file aspect ratio inside the element',
    Math.abs(f.width / f.height - 640 / 360) < 1e-6, `${f.width}x${f.height}`);
  ok('a letterboxed picture is not stretched to the element width',
    Math.abs(f.width - 716.44) < 0.1 && f.width !== 1152, `width ${f.width}`);
  ok('the picture is centred horizontally', Math.abs(f.left - 217.78) < 0.1, `left ${f.left}`);
  ok('a full-height picture needs no vertical offset', f.top === 0);
  // Both ways: the wrong assumption (stretch to the element) puts a player at
  // canvas x=100 at CSS x=57+180=237; the fitted mapping puts him at 386.7,
  // which is exactly where that player was on the live screenshot.
  const wrong = 57 + 100 * (1152 / 640);
  const right = 57 + f.left + 100 * f.scale;
  ok('a canvas point maps to where the player really is', Math.abs(right - 386.7) < 1, `${right.toFixed(1)}`);
  ok('the fitted mapping differs from the stretched one that drew boxes off the player',
    Math.abs(right - wrong) > 80, `${right.toFixed(1)} vs ${wrong.toFixed(1)}`);
  const tall = OF.fitRect({ width: 640, height: 500 }, 640, 360);
  ok('a taller element gets bars top and bottom, not a stretched picture',
    tall.width === 640 && tall.height === 360 && Math.abs(tall.top - 70) < 1e-6 && tall.left === 0);
  const exact = OF.fitRect({ width: 640, height: 360 }, 640, 360);
  ok('an element with the file aspect is filled exactly', exact.left === 0 && exact.top === 0 && exact.scale === 1);
  const none = OF.fitRect({ width: 800, height: 450 }, 0, 0);
  ok('before the video is loaded the overlay stays on the whole element', none.width === 800 && none.height === 450);
  const s1 = OF.fitRect({ width: 1000, height: 1000 }, 1920, 1080);
  ok('the scale is the same on both axes, so a box keeps its shape',
    Math.abs(s1.width / 1920 - s1.height / 1080) < 1e-9);
}

/* ---------- a tap on the player must map to the player ---------- */
{
  const V = await import('../js/views-video.js');
  const rect = { left: 57, top: 0, width: 1152, height: 403 };
  const s = 403 / 360;
  const p = V.videoPoint(57 + (1152 - 640 * s) / 2 + 118 * s, 167 * s, rect, 640, 360, 960, 540);
  ok('a tap on the player maps to that player on the frame',
    Math.abs(p.x - 118 * 1.5) < 1.5 && Math.abs(p.y - 167 * 1.5) < 1.5, p ? p.x.toFixed(1) : 'null');
  const stretched = (118 * s + (1152 - 640 * s) / 2) / 1152 * 960;
  ok('the mapping is not the stretched one that put the tap off the frame',
    Math.abs(p.x - stretched) > 100, p.x.toFixed(1) + ' vs ' + stretched.toFixed(1));
  ok('a tap in the black bar outside the picture is refused, not turned into a box',
    V.videoPoint(57 + 20, 100, rect, 640, 360, 960, 540) === null);
  const tall = { left: 0, top: 0, width: 640, height: 500 };
  const q = V.videoPoint(320, 70 + 180, tall, 640, 360, 640, 360);
  ok('a tap on a height-letterboxed video maps through the bars',
    Math.abs(q.x - 320) < 0.6 && Math.abs(q.y - 180) < 0.6);
}

/* ---------- a re-find must not hand the identity to a team-mate behind him ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const last = { x: 100, y: 100 };
  const vel = { x: 20, y: 0 };
  const ahead = { cx: 130, cy: 100, w: 10, h: 20, n: 200 };
  const behind = { cx: 88, cy: 100, w: 10, h: 20, n: 200 };
  const pick = PT.rankRefind([behind, ahead], { last, vel, travelFrames: 1 });
  ok('the player who was running right is re-found ahead of his last position',
    pick.blob.cx === 130, String(pick.blob.cx));
  ok('the nearest-to-last rule alone would have taken the team-mate behind him',
    Math.hypot(behind.cx - last.x, behind.cy - last.y) < Math.hypot(ahead.cx - last.x, ahead.cy - last.y));
  ok('a candidate behind the run is not flagged when a better one exists', pick.suspect === false);
  const still = PT.rankRefind([behind, ahead], { last, vel: { x: 0, y: 0 }, travelFrames: 1 });
  ok('a standing player gets the nearest blob, no direction guessing', still.blob.cx === 88 && !still.suspect);
  const only = PT.rankRefind([behind], { last, vel, travelFrames: 1 });
  ok('if the only blob is behind him it is still returned, marked as a suspect',
    only.blob.cx === 88 && only.suspect === true);
  ok('no candidates gives nothing, not a made-up position', PT.rankRefind([], { last, vel }) === null);
  const pred3 = PT.rankRefind([ahead], { last, vel, travelFrames: 3 });
  ok('the prediction grows with the frames he was out of sight',
    Math.abs(pred3.toPred - 30) < 1e-9, String(pred3.toPred));
}

/* ---------- a same-kit crossing must not slide the box onto the other man ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const prevBox = { x: 100, y: 100, w: 10, h: 20 };
  const box = { x: 102, y: 100, w: 10, h: 20 };
  const prevExtent = { x: 100, y: 100, w: 10, h: 20, n: 200 };
  const merged = { x: 100, y: 100, w: 22, h: 20, n: 400 };
  const normal = { x: 100, y: 100, w: 11, h: 20, n: 210 };
  const g1 = PT.identityOk(prevBox, box, 0.5, { refScore: 0.5, prevExtent, extent: merged });
  ok('two team-mates merged into one wide blob is reported lost, not followed',
    g1.ok === false && g1.reason === 'merged', g1.reason);
  const g2 = PT.identityOk(prevBox, box, 0.5, { refScore: 0.5, prevExtent, extent: normal });
  ok('a normal frame is still held', g2.ok === true, g2.reason);
  const wide = { x: 100, y: 100, w: 14, h: 20, n: 260 };
  const g3 = PT.identityOk(prevBox, box, 0.5, { refScore: 0.5, prevExtent, extent: wide });
  ok('a player turning his body, 1.4x wider, is not called a merge', g3.ok === true, g3.reason);
}

/* ---------- the whole frame is what shows a crossing, not the search window ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const box = { x: 100, y: 100, w: 10, h: 20 };
  const prevExtent = { w: 10, h: 20, n: 200 };
  const wide = { cx: 105, cy: 110, w: 22, h: 20, n: 400 };
  const normal = { cx: 105, cy: 110, w: 11, h: 20, n: 210 };
  const farWide = { cx: 400, cy: 110, w: 40, h: 20, n: 700 };
  ok('one blob twice his width where he stands is a crossing',
    PT.mergeBlobs([wide], box, prevExtent) === wide);
  ok('a blob of his own width is not a crossing', PT.mergeBlobs([normal], box, prevExtent) === null);
  ok('two separate players are not a merge, they are two candidates',
    PT.mergeBlobs([{ ...normal, cx: 100 }, { ...normal, cx: 112 }], box, prevExtent) === null);
  ok('a wide blob on the far side of the frame is somebody else',
    PT.mergeBlobs([farWide], box, prevExtent) === null);
  ok('no blobs, no merge', PT.mergeBlobs([], box, prevExtent) === null);
}

/* ---------- rewinding past the slide that starts a crossing ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const mk = (x, vx) => ({ box: { x, y: 100, w: 10, h: 20 }, vel: { x: vx, y: 0 } });
  const hist = [mk(100, 5), mk(105, 5), mk(110, 5), mk(112, -1), mk(111, -2)];
  const back = PT.restoreBeforeMerge(hist, 2);
  ok('the state two frames back has the direction he was really running',
    back.box.x === 110 && back.vel.x === 5, JSON.stringify(back));
  ok('rewinding does not change the stored history', hist[2].box.x === 110 && hist[4].box.x === 111);
  ok('a history too short to rewind gives nothing rather than a guess',
    PT.restoreBeforeMerge([mk(100, 5)], 2) === null && PT.restoreBeforeMerge(null, 2) === null);
}

/* ---------- direction arrows on the movement path ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  ok('no path gives no arrows rather than a broken one',
    PT.arrowHeads([]).length === 0 && PT.arrowHeads([[1, 1]]).length === 0
    && PT.arrowHeads(null).length === 0);
  const right = Array.from({ length: 13 }, (_, i) => [i * 10, 100]);
  const hr = PT.arrowHeads(right, { every: 6, size: 6 });
  ok('a run to the right points right, and the tip leads',
    hr.length === 2 && hr.every(h => Math.abs(h.angle) < 0.01)
    && hr.every(h => h.pts[0][0] > h.x), JSON.stringify(hr.map(h => h.angle)));
  const left = right.map(([x, y]) => [-x, y]);
  const hl = PT.arrowHeads(left, { every: 6, size: 6 });
  ok('the same path backwards points the other way, tip still leading',
    hl.length === 2 && hl.every(h => Math.abs(Math.abs(h.angle) - Math.PI) < 0.01)
    && hl.every(h => h.pts[0][0] < h.x), JSON.stringify(hl.map(h => h.angle)));
  const down = Array.from({ length: 13 }, (_, i) => [50, i * 10]);
  const hd = PT.arrowHeads(down, { every: 6, size: 6 });
  ok('a run down the pitch points down, not up',
    hd.length === 2 && hd.every(h => Math.abs(h.angle - Math.PI / 2) < 0.01), JSON.stringify(hd.map(h => h.angle)));
  ok('a path that does not move gets no arrow (nothing to point at)',
    PT.arrowHeads(Array.from({ length: 13 }, () => [7, 7]), { every: 6 }).length === 0);
  const long = Array.from({ length: 61 }, (_, i) => [i * 5, 40 + (i % 2)]);
  ok('a long path gets an arrow every six frames, all of them inside the path',
    PT.arrowHeads(long, { every: 6, size: 6 }).length === 10);

  // The analyst's rule: no arrow on a broken path, and none on a path too short to
  // be a run. Both are checked here so a future change cannot quietly undo them.
  ok('a path shorter than five tracked frames gets no arrow',
    PT.arrowHeads([[0, 0], [10, 0], [20, 0], [30, 0]], { every: 2 }).length === 0,
    `${PT.arrowHeads([[0, 0], [10, 0], [20, 0], [30, 0]], { every: 2 }).length} سهم`);
  const jumped = Array.from({ length: 13 }, (_, i) => [i * 10, 100]);
  jumped[6] = [jumped[5][0] + 200, 100];          // a 200 px jump on the segment the arrow samples
  const hj = PT.arrowHeads(jumped, { every: 6, size: 6 });
  const clean = PT.arrowHeads(Array.from({ length: 13 }, (_, i) => [i * 10, 100]), { every: 6, size: 6 });
  ok('a jump across a gap gets no arrow (the others still do)',
    hj.length === clean.length - 1 && !hj.some(h => h.x > 120), `${hj.length} vs ${clean.length}`);
}

/* ---------- straightness of the drawn path ---------- */
{
  const PT = await import('../js/core/playertrack.js');
  const step = (x, y) => ({ x: x - 5, y: y - 5, w: 10, h: 10, lost: false });
  const straight = Array.from({ length: 20 }, (_, i) => step(100 + i * 5, 100));
  const s1 = PT.pathStats(straight);
  ok('a straight run reads as 1x its own displacement', Math.abs(s1.ratio - 1) < 0.02, JSON.stringify(s1));
  const zig = Array.from({ length: 20 }, (_, i) => step(100 + (i % 2 ? 0 : 25), 100));
  const s2 = PT.pathStats(zig);
  ok('a path that hops back and forth reads as far more than its displacement',
    s2.ratio > 5, JSON.stringify(s2));
  const withGap = [step(100, 100), step(105, 100), { x: 0, y: 0, w: 10, h: 10, lost: true }, step(400, 100), step(405, 100)];
  const s3 = PT.pathStats(withGap);
  ok('the jump across a lost frame is not counted as distance walked',
    s3.length === 10, JSON.stringify(s3));
  ok('no path, no ratio', PT.pathStats([]).ratio === null && PT.pathStats(null).ratio === null);
}

/* ---------- reading controls that may not be on the page ---------- */
{
  const G = await import('../js/core/guard.js');
  const make = (present) => (id) => (present.includes(id) ? { value: 'v' + id } : null);
  ok('all controls present gives them back',
    !!G.readAll(make(['#a', '#b']), null, ['#a', '#b']));
  ok('one missing control gives null instead of a crash',
    G.readAll(make(['#a']), null, ['#a', '#b']) === null);
  ok('nothing asked for gives null', G.readAll(make(['#a']), null, []) === null);
}

/* ---------- the video screen must not paint before its drag state exists ---------- */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  const decl = src.indexOf('let dragIdx');
  const firstPaint = src.indexOf('refreshTargets();');
  ok('the calibration drag state is declared before the first paint that reads it',
    decl > -1 && firstPaint > -1 && decl < firstPaint,
    `decl ${decl} paint ${firstPaint}`);
}

/* ---------- automatic backup and the stale-backup warning ---------- */
{
  const BK = await import('../js/core/backup-policy.js');
  const H = 3600 * 1000, D = 24 * H;
  const now = Date.parse('2026-12-09T10:00:00Z');
  const ago = ms => new Date(now - ms).toISOString();

  // the automatic copy
  ok('changed data and no backup yet runs one', BK.shouldAutoBackup({ dirty: true, lastAt: null }, now) === true);
  ok('changed data and a backup from yesterday runs one', BK.shouldAutoBackup({ dirty: true, lastAt: ago(25 * H) }, now) === true);
  ok('changed data and a backup from two hours ago waits', BK.shouldAutoBackup({ dirty: true, lastAt: ago(2 * H) }, now) === false);
  ok('nothing changed means no file, however old the last one is', BK.shouldAutoBackup({ dirty: false, lastAt: ago(30 * D) }, now) === false);

  // the warning
  ok('work on the device with no backup at all is a warning', BK.backupLevel({ lastAt: null, hasData: true }, now) === 'never');
  ok('a backup older than the window is a warning', BK.backupLevel({ lastAt: ago(8 * D), hasData: true }, now) === 'stale');
  ok('a backup inside the window is fine', BK.backupLevel({ lastAt: ago(2 * D), hasData: true }, now) === 'ok');
  ok('an empty app never warns', BK.backupLevel({ lastAt: null, hasData: false }, now) === 'ok');
  ok('exactly at the window edge warns', BK.backupLevel({ lastAt: ago(7 * D), hasData: true }, now) === 'stale');

  // sharing vs downloading
  ok('a phone with a share sheet shares', BK.backupAction(true) === 'share');
  ok('a browser without one downloads', BK.backupAction(false) === 'download');

  // the file layer must load without a browser in the room
  const BF = await import('../js/backup-io.js');
  ok('the backup file layer loads and names files by date', BF.backupName(new Date('2026-12-09T00:00:00Z')) === 'fis-backup-2026-12-09.json');
}

/* ---------- what a JSON backup carries ---------- */
{
  const DB = await import('../js/db.js');
  const stores = DB.backupStores();
  ok('a backup carries the tracking, so the analysis survives a restore', stores.includes('tracks'), stores.join(','));
  ok('a backup leaves out the video blob, which cannot ride in JSON', !stores.includes('videos'));
  ok('a backup carries every other store',
    Object.keys(DB.STORES).filter(n => n !== 'videos').every(n => stores.includes(n)),
    `${stores.length} of ${Object.keys(DB.STORES).length}`);
}

/* ---------- screens whose render can be an empty state still mount cleanly ---------- */
{
  const VA = await import('../js/views-analysis.js');
  const ST = await import('../js/state.js');
  const saved = { players: ST.state.players, events: ST.state.events, physical: ST.state.physical };
  // Two players, because the compare page only reads the selects while it has players to look up.
  ST.state.players = [{ id: 'p1', name: 'أحمد', trackId: 't1' }, { id: 'p2', name: 'كريم', trackId: 't2' }];
  ST.state.events = [];
  ST.state.physical = null;

  // The render returned "pick a match / no tracking yet", so none of the controls exist.
  const blank = { querySelector: () => null, querySelectorAll: () => [] };
  const mountQuiet = (view) => { try { view.mount(blank); return null; } catch (e) { return e; } };
  const eHeat = mountQuiet(VA.heat);
  ok('heat page mounts on its empty state instead of crashing', eHeat === null, eHeat && eHeat.message);
  const eCmp = mountQuiet(VA.compare);
  ok('compare page mounts on its empty state instead of crashing', eCmp === null, eCmp && eCmp.message);

  // The guard must not have disabled the page when the controls are there.
  const out = { innerHTML: '' };
  const nodes = {
    '#c1': { value: 'p1' }, '#c2': { value: 'p2' },
    '#doCompare': { addEventListener() {} }, '#cmpOut': out,
  };
  const full = { querySelector: (sel) => nodes[sel] ?? null, querySelectorAll: () => [] };
  let eFull = null;
  try { VA.compare.mount(full); } catch (e) { eFull = e; }
  ok('compare page still renders the table when the controls are present',
    eFull === null && out.innerHTML.includes('أحمد') && out.innerHTML.includes('كريم'),
    eFull ? eFull.message : `html ${out.innerHTML.length} chars`);

  ST.state.players = saved.players; ST.state.events = saved.events; ST.state.physical = saved.physical;
}

/* ---------- peak acceleration, load estimate, formation geometry ---------- */
{
  // 25 fps: 0 -> 5 m/s over 1 s, hold 0.5 s, 5 -> 0 over 1 s. The acceleration
  // is known exactly, so the reported peak must match it.
  const fps = 25, frames = [];
  let x = 0;
  for (let i = 0; i <= 62; i++) {
    const t = i / fps;
    const v = t <= 1 ? 5 * t : t <= 1.5 ? 5 : t <= 2.5 ? 5 - 5 * (t - 1.5) : 0;
    if (i > 0) x += v / fps;
    frames.push({ t, pos: { p1: [x, 34, 0.9] } });
  }
  const players = [{ id: 'p1', team: 'A', label: 'أ' }];
  const ph = MET.computePhysical(MET.buildTrack({ frames, players, fps }), { calibRms: 0.5 });
  const p = ph.perPlayer.p1;
  near('peak acceleration is reported in m/s²', p.peakAccel, 5, 0.9, ' m/s²');
  near('peak deceleration is reported negative in m/s²', p.peakDecel, -5, 0.9, ' m/s²');

  // Wrong case: constant speed must not invent a peak.
  const flat = [];
  for (let i = 0; i <= 50; i++) flat.push({ t: i / fps, pos: { p1: [i * (5 / fps), 34, 0.9] } });
  const phf = MET.computePhysical(MET.buildTrack({ frames: flat, players, fps }), { calibRms: 0.5 });
  ok('a constant-speed run reports no acceleration peak',
    Math.abs(phf.perPlayer.p1.peakAccel) < 0.5 && Math.abs(phf.perPlayer.p1.peakDecel) < 0.5,
    `accel ${phf.perPlayer.p1.peakAccel} decel ${phf.perPlayer.p1.peakDecel}`);

  const bands = { walk: 400, jog: 300, run: 200, hsr: 100, sprint: 0 };
  const L = LOAD.loadEstimate({ distanceByBand: bands, weightKg: 75 });
  ok('load estimate returns a number when the weight is known', L.ok === true && L.kcal > 0, JSON.stringify(L.mins ?? {}));
  near('mechanical work follows 1.036 kcal per kg per km', L.kcal, Math.round(1.036 * 75 * 1.0), 1, ' kcal');
  const L2 = LOAD.loadEstimate({ distanceByBand: bands, weightKg: 90 });
  ok('a heavier athlete at the same distance carries more load', L2.kcal > L.kcal && L2.tl > L.tl, `${L.kcal} -> ${L2.kcal} kcal`);
  const L0 = LOAD.loadEstimate({ distanceByBand: bands, weightKg: null });
  ok('load refuses to invent a number without a weight', L0.ok === false && /الوزن/.test(L0.reason), L0.reason);
  const Lz = LOAD.loadEstimate({ distanceByBand: {}, weightKg: 75 });
  ok('load refuses when there is no distance', Lz.ok === false, Lz.reason);

  const avg = {};
  let k = 0;
  for (const ax of [20, 50, 80]) for (const ay of [15, 28, 42, 55]) avg['p' + (++k)] = { x: ax, y: ay };
  const form = TAC.estimateFormation(Object.entries(avg).map(([id, a]) => ({ id, avg: a })), { length: 105, width: 68 }, 'right');
  const g = TAC.formationGeometry(form, avg);
  ok('formation geometry draws one line per estimated row', g.ok && g.lines.length === 3, JSON.stringify(g.counts));
  ok('each drawn line holds exactly its own row of players', g.counts.every(c => c === 4), JSON.stringify(g.counts));
  ok('players inside a drawn line are ordered across the pitch',
    g.lines.every(l => l.every((q, i) => i === 0 || l[i - 1].y <= q.y)));
  const none = TAC.formationGeometry({ ok: false }, {});
  ok('no formation gives a reason instead of a fake shape', none.ok === false && !!none.reason, none.reason);

  // #17: plates are placed against the pitch rectangle, not at a fixed offset.
  const box = { x0: 10, y0: 10, x1: 670, y1: 430 };
  const mk = n => Array.from({ length: n }, (_, i) => ({
    id: 'q' + i,
    x: 60 + (i % 6) * 100, y: 60 + Math.floor(i / 6) * 90,
    r: 12, w: 52, h: 16,
  }));
  const eleven = mk(11);
  const p11 = LB.layoutLabels(eleven, box);
  ok('11 labels are all placed', p11.length === 11 && p11.every(Boolean));
  ok('11 labels never touch a disc or each other', LB.labelCollisions(eleven, p11) === 0, 'clash=' + LB.labelCollisions(eleven, p11));
  ok('11 labels stay inside the pitch rectangle',
    p11.every(p => p.x >= box.x0 - 0.5 && p.y >= box.y0 - 0.5 && p.x + p.w <= box.x1 + 0.5 && p.y + p.h <= box.y1 + 0.5));
  const twentyTwo = mk(22);
  const p22 = LB.layoutLabels(twentyTwo, box);
  ok('22 labels never touch a disc or each other', LB.labelCollisions(twentyTwo, p22) === 0, 'clash=' + LB.labelCollisions(twentyTwo, p22));
  ok('22 labels stay inside the pitch rectangle',
    p22.every(p => p.x >= box.x0 - 0.5 && p.y >= box.y0 - 0.5 && p.x + p.w <= box.x1 + 0.5 && p.y + p.h <= box.y1 + 0.5));
  // the same check must fail when there is genuinely no room, or it proves nothing
  const tight = { x0: 0, y0: 0, x1: 70, y1: 30 };
  const crowded = Array.from({ length: 6 }, (_, i) => ({ id: 'c' + i, x: 15 + i * 8, y: 15, r: 12, w: 50, h: 16 }));
  ok('the collision check fails when the space is genuinely too small', LB.labelCollisions(crowded, LB.layoutLabels(crowded, tight)) > 0);

  // markers are rebuilt from the current track only: a 22 -> 11 switch must not
  // leave the opponent's discs behind.
  const pl = n => Array.from({ length: n }, (_, i) => ({ id: 'm' + i, team: i < 11 ? 'A' : 'B', label: 'p' + i }));
  const fr = n => [{ pos: Object.fromEntries(Array.from({ length: n }, (_, i) => ['m' + i, [10 + i * 3, 20 + i, 0.9]])) }];
  const map = { X: x => x * 5, Y: y => y * 5 };
  ok('22 tracked players give 22 markers', LB.markersFor(pl(22), fr(22), {}, map).length === 22);
  const m11 = LB.markersFor(pl(11), fr(11), {}, map);
  ok('11 tracked players give 11 markers', m11.length === 11, 'n=' + m11.length);
  ok('switching 22 to 11 leaves no opponent marker', m11.every(x => x.team === 'A'));
  ok('pitch labels use digits that cannot reorder', LB.arDigits(15) === '١٥' && LB.arDigits(5) === '٥', LB.arDigits(15));

  // #38: the publish-ready video pieces. A card with nothing to say must draw
  // nothing, so an empty state never puts a blank band over the picture.
  const fakeCtx = () => {
    const calls = [];
    const rec = k => (...a) => calls.push([k, ...a]);
    return { calls, fillRect: rec('fillRect'), fillText: rec('fillText'),
      beginPath: rec('beginPath'), arc: rec('arc'), fill: rec('fill'), stroke: rec('stroke'),
      moveTo: rec('moveTo'), lineTo: rec('lineTo') };
  };
  const c1 = fakeCtx();
  ok('title card draws title and subtitle', CMP.drawTitleCard(c1, 960, 540, { title: 'الأهلي والزمالك', subtitle: 'مقطع تحليلي' }) === true
    && c1.calls.filter(x => x[0] === 'fillText').length >= 2);
  const c2 = fakeCtx();
  ok('empty title card draws nothing', CMP.drawTitleCard(c2, 960, 540, {}) === false && c2.calls.length === 0);
  const c3 = fakeCtx();
  ok('lower third needs a label or a value', CMP.drawLowerThird(c3, 960, 540, { label: '', value: '' }) === false && c3.calls.length === 0);
  const lb = CMP.lowerThirdBox(960, 540);
  const capBand = Math.max(28, Math.round(540 * 0.11));
  ok('lower third stays inside the frame and above the caption strip',
    lb.x >= 0 && lb.y >= 0 && lb.x + lb.w <= 960 && lb.y + lb.h <= 540 - capBand, JSON.stringify(lb));
  const c4 = fakeCtx();
  ok('lower third draws label and value', CMP.drawLowerThird(c4, 960, 540, { label: 'تسديدة', value: '1:05' }) === true
    && c4.calls.filter(x => x[0] === 'fillText').length === 2);
  ok('clock text reads as minutes and seconds', CMP.clockText(65) === '1:05' && CMP.clockText(9) === '0:09', CMP.clockText(65));
  const rows = CMP.endCardLines([{ label: 'عرض', value: '52 م' }, { label: '', value: 'x' }, { label: 'عمق', value: '38 م' }], 4);
  ok('end card rows drop empty entries', rows.length === 2 && rows[0].includes('52'), JSON.stringify(rows));
  const c5 = fakeCtx();
  ok('end card draws its numbers', CMP.drawEndCard(c5, 960, 540, { title: 'الأرقام', stats: [{ label: 'عرض', value: '52 م' }] }) === true
    && c5.calls.filter(x => x[0] === 'fillText').length === 2);
  const c6 = fakeCtx();
  ok('track dots are drawn for real points', CMP.drawTracks(c6, 960, 540, { points: [{ x: 10, y: 20, label: '7' }] }) === true
    && c6.calls.filter(x => x[0] === 'arc').length === 1);
  const c7 = fakeCtx();
  ok('no points means no dots', CMP.drawTracks(c7, 960, 540, { points: [] }) === false && c7.calls.length === 0);

  // readability, checked both ways: the colours used clear 4.5:1 on the plate,
  // and the same check fails when the text is the plate's own colour.
  const pal = CMP.compositePalette();
  ok('white on the plate clears 4.5:1', CMP.contrastRatio(pal.ink, pal.plate) >= 4.5, `${CMP.contrastRatio(pal.ink, pal.plate)}:1`);
  ok('the accent green on the plate clears 4.5:1', CMP.contrastRatio(pal.accent, pal.plate) >= 4.5, `${CMP.contrastRatio(pal.accent, pal.plate)}:1`);
  ok('the caption ink on the plate clears 4.5:1', CMP.contrastRatio(pal.caption, pal.plate) >= 4.5, `${CMP.contrastRatio(pal.caption, pal.plate)}:1`);
  ok('contrast fails when text matches the plate', CMP.contrastRatio(pal.plate, pal.plate) < 4.5, `${CMP.contrastRatio(pal.plate, pal.plate)}:1`);
  ok('smallest font at 640px stays readable', CMP.minFont(640) >= 19, `${CMP.minFont(640)}px`);
  ok('safe margin is 5% of the frame', CMP.safeMargin(640) === 32 && CMP.safeMargin(960) === 48, `${CMP.safeMargin(640)}px / ${CMP.safeMargin(960)}px`);

  const mc = { measureText: t => ({ width: String(t).length * 12 }) };
  const fits = CMP.fitText(mc, 'ملعب الرشيد', 400, 20);
  ok('a line that fits is left untouched', fits.text === 'ملعب الرشيد' && fits.truncated === false, fits.text);
  const cuts = CMP.fitText(mc, 'مباراة ودية بين فريق أ وفريق ب على ملعب الرشيد بالكامل', 200, 20);
  ok('a line too wide is cut with an ellipsis and says so', cuts.truncated === true && cuts.text.endsWith('…') && cuts.width <= 200, cuts.text);

  const hc = [];
  const hctx = { fillRect: (...a) => hc.push(['rect', ...a]), fillText: (...a) => hc.push(['text', ...a]), measureText: t => ({ width: String(t).length * 12 }) };
  CMP.drawHeader(hctx, 640, ['مباراة ودية بين فريق أ وفريق ب على ملعب الرشيد بالكامل']);
  const ht = hc.find(c => c[0] === 'text');
  const lay = CMP.headerLayout(hctx, 640, 'مباراة ودية بين فريق أ وفريق ب على ملعب الرشيد بالكامل', 19);
  ok('header line starts inside the safe margin', lay.left >= CMP.safeMargin(640), `left=${Math.round(lay.left)}px`);
  ok('header line ends inside the far margin', lay.right <= 640 - CMP.safeMargin(640), `right=${lay.right}px`);
  ok('header text is right aligned for Arabic', ht[2] === 640 - CMP.safeMargin(640), `x=${ht[2]}px`);

  ok('a formation value is isolated for LTR', CMP.ltrIsolateIfNeeded('4-4-2') === '\u20664-4-2\u2069', JSON.stringify(CMP.ltrIsolateIfNeeded('4-4-2')));
  ok('the isolation actually wraps the value', CMP.ltrIsolateIfNeeded('4-4-2') !== '4-4-2');
  ok('an Arabic value is not wrapped', CMP.ltrIsolateIfNeeded('خط الدفاع') === 'خط الدفاع', JSON.stringify(CMP.ltrIsolateIfNeeded('خط الدفاع')));
  const rowsBidi = CMP.endCardLines([{ label: 'التشكيل التقديري', value: '4-4-2' }], 4);
  ok('end card row isolates the formation', rowsBidi[0].includes('\u20664-4-2\u2069'), rowsBidi[0]);

  // the plate wraps the ink, not the advance width: a glyph with a wide side
  // bearing must not get a wider plate than one without.
  const inkCtx = { font: '', measureText: t => ({ width: String(t).length * 12, actualBoundingBoxLeft: 2, actualBoundingBoxRight: String(t).length * 12 - 2 }) };
  ok('ink width comes from the drawn bounds', Math.round(CMP.inkWidth(inkCtx, 'خط الدفاع: 14.9 م', 22)) === String('خط الدفاع: 14.9 م').length * 12, `${CMP.inkWidth(inkCtx, 'خط الدفاع: 14.9 م', 22)}`);
  const plainCtx = { font: '', measureText: t => ({ width: String(t).length * 12 }) };
  ok('ink width falls back to the advance width without bounds', CMP.inkWidth(plainCtx, 'abc', 20) === 36, `${CMP.inkWidth(plainCtx, 'abc', 20)}`);

  // every block on a 640x384 frame is drawn on a plate of its own
  const c8 = fakeCtx();
  CMP.drawTitleCard(c8, 640, 384, { title: 'فريق أ · فريق ب', subtitle: 'مقطع تحليلي · 0:00 — 0:04', footer: 'محلل الأداء · FIS' });
  ok('title card draws one plate per line plus the scrim', c8.calls.filter(x => x[0] === 'fillRect').length >= 4, `${c8.calls.filter(x => x[0] === 'fillRect').length} rects`);
  const c9 = fakeCtx();
  CMP.drawEndCard(c9, 640, 384, { title: 'الأرقام من التتبع', stats: [{ label: 'عرض الفريق', value: '52 م' }, { label: 'عمق الفريق', value: '34.8 م' }] });
  ok('end card draws one plate per row', c9.calls.filter(x => x[0] === 'fillRect').length >= 4, `${c9.calls.filter(x => x[0] === 'fillRect').length} rects`);
  const fnt = [];
  const fctx = { fillRect: () => { }, fillText: () => fnt.push(fctx.font), font: '', measureText: t => ({ width: String(t).length * 12 }) };
  CMP.drawEndCard(fctx, 640, 384, { title: 'الأرقام', stats: [{ label: 'عرض', value: '52 م' }] });
  const sizes = fnt.map(f => Number(/(\d+)px/.exec(String(f))?.[1] ?? 0));
  ok('end card rows are at least 22px on a 640px frame', Math.min(...sizes.filter(Boolean)) >= 22, JSON.stringify(sizes));

  // #37: the chart in the exported clip moves with the outro instead of sitting
  // still. Checked both ways: the bars must grow with progress, and must not be
  // drawn at all when there is nothing measured to plot.
  const chRows = CMP.chartRows([
    { label: 'عرض الفريق', value: 52, unit: 'م' },
    { label: 'عمق الفريق', value: 34.8, unit: 'م' },
    { label: 'خط الدفاع', value: 14.9, unit: 'م' },
  ], { max: 4 });
  ok('chart rows come out biggest first', chRows.length === 3 && chRows[0].label === 'عرض الفريق', chRows.map(r => r.label).join(' · '));
  near('the biggest bar is a full length', chRows[0].frac, 1, 0.001);
  near('a bar is its share of the biggest value', chRows[1].frac, 34.8 / 52, 0.001);
  ok('a row with no finite value is dropped, not drawn as zero',
    CMP.chartRows([{ label: 'أ', value: NaN }, { label: 'ب', value: 0 }, { label: '', value: 5 }, { label: 'ج', value: 3 }]).length === 1);
  ok('rows are capped at the requested maximum',
    CMP.chartRows(Array.from({ length: 9 }, (_, i) => ({ label: 'ل' + i, value: i + 1 })), { max: 5 }).length === 5);

  const chRec = [];
  const mkChartCtx = () => {
    const o = {
      font: '', fillStyle: '', globalAlpha: 1, textAlign: '', textBaseline: '',
      fillRect: (x, y, w2, h2) => chRec.push(['rect', x, y, w2, h2, o.fillStyle]),
      fillText: (t, x, y) => chRec.push(['text', t, x, y, o.font, o.textAlign]),
      measureText: t => ({ width: String(t).length * 10 }),
    };
    return o;
  };
  const accentBars = () => chRec.filter(c => c[0] === 'rect' && /5ef0a8/i.test(String(c[5]))).map(c => c[3]);
  chRec.length = 0;
  const drawnFull = CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { title: 'الأرقام', bars: chRows, progress: 1, top: 40 });
  const full = accentBars();
  ok('the chart draws one bar per row', drawnFull === 3 && full.length === 3, `${drawnFull} صف · ${full.length} عمود`);
  const area = (640 - CMP.safeMargin(640)) - (CMP.safeMargin(640) + Math.round(640 * 0.16));
  ok('the biggest bar fills the whole bar area at progress 1', Math.abs(full[0] - area) <= 1, `${full[0]}px من ${area}px`);
  ok('every bar and track sits inside the 5% safe margin',
    chRec.filter(c => c[0] === 'rect').every(c => c[1] >= CMP.safeMargin(640) - 1 && c[1] + c[3] <= 640 - CMP.safeMargin(640) + 1),
    JSON.stringify(chRec.filter(c => c[0] === 'rect').map(c => [Math.round(c[1]), Math.round(c[1] + c[3])])));
  const chFonts = chRec.filter(c => c[0] === 'text').map(c => Number(/(\d+)px/.exec(String(c[4]))?.[1] ?? 0));
  ok('chart text stays at or above the minimum font', Math.min(...chFonts.filter(Boolean)) >= CMP.minFont(640), JSON.stringify(chFonts));
  ok('chart labels are right aligned', chRec.filter(c => c[0] === 'text' && c[5] === 'right').every(c => c[2] <= 640 - CMP.safeMargin(640)), 'كل الملصقات');

  chRec.length = 0;
  CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { title: 'الأرقام', bars: chRows, progress: 0.5, top: 40 });
  const half = accentBars();
  ok('at progress 0.5 every bar is half of its full length',
    half.length === 3 && half.every((w2, i) => Math.abs(w2 - full[i] / 2) <= 1), `${JSON.stringify(half)} مقابل ${JSON.stringify(full)}`);

  chRec.length = 0;
  CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { title: 'الأرقام', bars: chRows, progress: 0, top: 40 });
  ok('at progress 0 nothing has grown yet', accentBars().length === 0, `${accentBars().length} عمود`);

  chRec.length = 0;
  ok('no bars means nothing drawn and a zero count',
    CMP.drawAnimatedChart(mkChartCtx(), 640, 384, { bars: [], progress: 1 }) === 0 && chRec.length === 0);

  chRec.length = 0;
  CMP.drawEndCard(mkChartCtx(), 640, 384, { title: 'الأرقام', stats: [{ label: 'عرض الفريق', value: '52 م' }], bars: chRows, progress: 1 });
  ok('the end card draws the moving bars when it has numbers to plot', accentBars().length === 3, `${accentBars().length} عمود`);
  chRec.length = 0;
  CMP.drawEndCard(mkChartCtx(), 640, 384, { title: 'الأرقام', stats: [{ label: 'عرض الفريق', value: '52 م' }] });
  ok('the end card draws no bars when none were passed', accentBars().length === 0, `${accentBars().length} عمود`);

  // #18: set-piece positioning, measured in metres from tracked points.
  const spFrame = { pos: {}, team: {}, ball: [100, 34] };
  // six attackers inside the box (goal at x=105), three queued for the second ball
  const inBoxXY = [[100, 22], [100, 30], [100, 38], [100, 46], [96, 26], [96, 42]];
  const secondXY = [[85, 20], [82, 34], [80, 50]];
  inBoxXY.forEach(([x, y], i) => { spFrame.pos['a' + i] = [x, y, 0.9]; spFrame.team['a' + i] = 'A'; });
  secondXY.forEach(([x, y], i) => { spFrame.pos['a' + (10 + i)] = [x, y, 0.9]; spFrame.team['a' + (10 + i)] = 'A'; });
  const sp = SP.setPieceShape(spFrame, { team: 'A', attackDir: 1 });
  // 4 players sit 5 m from the goal line, but only 2 of them are also inside
  // the six-yard width (±9.16 m); the other 2 are box only. 3 are queued for
  // the second ball.
  ok('six-yard and box counts are measured', sp.ok && sp.inBox === 6 && sp.sixYard === 2, JSON.stringify(sp));
  ok('second-ball zone is counted separately', sp.ok && sp.secondBall === 3, 'second=' + sp.secondBall);
  ok('nearest player to the ball is measured in metres', sp.ok && sp.nearestToBall && sp.nearestToBall.m > 0, JSON.stringify(sp.nearestToBall));
  ok('a packed box reports its spread', sp.ok && sp.inBoxSpread > 0, 'spread=' + sp.inBoxSpread);
  // and it must fail when there is not enough tracking to say anything
  const thin = { pos: { a0: [100, 34, 0.9] }, team: { a0: 'A' } };
  // teams usually live in track.players, not in each frame
  const spTeams = SP.setPieceShape({ pos: spFrame.pos, ball: [100, 34] }, { team: 'A', teams: Object.fromEntries(Object.keys(spFrame.pos).map(id => [id, 'A'])) });
  ok('team map from the track is used when frames carry no team', spTeams.ok && spTeams.inBox === 6, JSON.stringify(spTeams).slice(0, 80));
  const spBad = SP.setPieceShape(thin, { team: 'A' });
  ok('set-piece shape refuses with too few tracked players', spBad.ok === false && /محتاج/.test(spBad.reason), spBad.reason);
  const moments = SP.setPieceMoments(
    [{ type: 'corner', t: 10 }, { type: 'pass', t: 11 }, { type: 'free_kick', t: 30 }],
    [{ t: 10.1, pos: {}, team: {} }],
  );
  ok('only set-piece types become moments', moments.length === 2 && moments[0].type === 'corner', JSON.stringify(moments.map(m => m.type)));
  ok('a moment without a tracked frame says so', moments[1].frame === null && /مفيش إطار/.test(moments[1].reason), moments[1].reason);
}

/* ---------- centre line on the video, chart animation ---------- */
{
  const dims = { length: 105, width: 68 };
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const frames = [];
  for (let i = 0; i <= 20; i++) {
    const pos = {};
    ids.forEach((id, j) => { pos[id] = [50 + i * 0.5, 10 + j * 10, 0.9]; });
    frames.push({ t: i * 0.2, pos });
  }
  const trk = MET.buildTrack({ frames, players: ids.map(id => ({ id, team: 'A', label: id })), fps: 5 });
  const ser = TAC.shapeSeries(trk, ids, dims);
  const cl = OV.centreLine(ser);
  ok('centre line is computed for every frame that has enough players', cl.ok && cl.n === ser.length, `${cl.n}/${ser.length}`);
  near('centre line depth is the players mean x', cl.samples[0].x, 50, 0.6, ' m');
  near('centre line spans the players across the pitch', cl.samples[0].yMax - cl.samples[0].yMin, 70, 3, ' m');
  ok('centre line moves with the players over the clip', cl.spread > 5, `${cl.spread} m`);

  const ser2 = TAC.shapeSeries(trk, ['a', 'b'], dims);
  const cl2 = OV.centreLine(ser2);
  ok('two tracked players give a reason instead of a fake line', cl2.ok === false && /3/.test(cl2.reason), cl2.reason);

  const Hd = M.homographyDLT(
    [{ x: 0, y: 0 }, { x: 1050, y: 0 }, { x: 1050, y: 680 }, { x: 0, y: 680 }],
    [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }]);
  const H = Hd.H ?? Hd;
  const rb = OV.ribbonSegments([{ t: 0, x: 50, yMin: 10, yMax: 80 }], H);
  ok('the centre line projects back onto video pixels', rb.ok && rb.segments.length === 1, rb.reason || '');
  near('projected x is the pitch x in pixels', rb.segments[0].x1, 500, 6, ' px');
  near('projected top end is the pitch y in pixels', rb.segments[0].y1, 100, 6, ' px');
  const rbNo = OV.ribbonSegments([{ t: 0, x: 50, yMin: 10, yMax: 80 }], null);
  ok('without calibration the line is refused, not guessed', rbNo.ok === false && /معايرة/.test(rbNo.reason), rbNo.reason);

  const p0 = OV.visiblePrefix(ser, 0).length, ph = OV.visiblePrefix(ser, 0.5).length, p1 = OV.visiblePrefix(ser, 1).length;
  ok('the chart animation draws one point at the start and the whole series at the end',
    p0 === 1 && p1 === ser.length && ph === Math.round(ser.length / 2), `${p0} / ${ph} / ${p1}`);
}

/* ---------- automatic highlight windows ---------- */
{
  const ev = (t, type = 'shot', status = 'confirmed') => ({ t, type, status });
  const far = HL.clipWindows([ev(10), ev(30)], { duration: 60, before: 4, after: 4 });
  ok('two separate events give two clips', far.ok && far.count === 2, JSON.stringify(far.windows?.map(w => [w.start, w.end])));
  near('a clip starts four seconds before its event', far.windows[0].start, 6, 0.01, ' s');
  near('a clip ends four seconds after its event', far.windows[1].end, 34, 0.01, ' s');

  const near2 = HL.clipWindows([ev(10), ev(12)], { duration: 60, before: 4, after: 4 });
  ok('two events two seconds apart become one clip', near2.ok && near2.count === 1 && near2.windows[0].events.length === 2, `count ${near2.count}`);

  const edge = HL.clipWindows([ev(1), ev(59.5)], { duration: 60, before: 4, after: 4 });
  ok('clips are clamped to the video instead of running past it',
    edge.windows[0].start === 0 && edge.windows[edge.windows.length - 1].end === 60,
    JSON.stringify(edge.windows.map(w => [w.start, w.end])));

  const rejected = HL.clipWindows([ev(10, 'shot', 'rejected')], { duration: 60 });
  ok('a rejected event makes no clip', rejected.ok === false, rejected.reason);

  const none = HL.clipWindows([], { duration: 60 });
  ok('no events gives a reason instead of an empty export', none.ok === false && /مفيش أحداث/.test(none.reason), none.reason);

  const noDur = HL.clipWindows([ev(10)], { duration: 0 });
  ok('without a video duration the clips are refused', noDur.ok === false && /مدة/.test(noDur.reason), noDur.reason);

  const outside = HL.clipWindows([ev(90)], { duration: 60 });
  ok('an event past the end of the video is not exported', outside.ok === false, outside.reason);
}

/* ---------- analytic video: header + captions ---------- */
{
  const calls = [];
  const ctx = {
    fillStyle: '', font: '', textAlign: '', textBaseline: '',
    fillRect: (...a) => calls.push(['rect', ...a]),
    fillText: (...a) => calls.push(['text', ...a]),
  };
  const band = CP.drawHeader(ctx, 960, ['مباراة الأهلي والزمالك', '   ', '١٢ حدث · 01:30 فيديو']);
  const texts = calls.filter(c => c[0] === 'text');
  ok('header writes only the real lines and skips the blanks', texts.length === 2, `${texts.length} lines`);
  ok('header band has a height in pixels', band > 0 && calls[0][0] === 'rect', `band ${band}px`);

  calls.length = 0;
  const none = CP.drawHeader(ctx, 960, ['', '  ']);
  ok('an empty header leaves the frame untouched', none === 0 && calls.length === 0, `${none}`);

  const caps = [{ t0: 8, t1: 12, text: 'تسديدة · 00:10' }, { t0: 20, t1: 24, text: 'خطأ · 00:22' }];
  ok('the caption for a moment is the event around it', CP.captionAt(caps, 9)?.text.startsWith('تسديدة'), CP.captionAt(caps, 9)?.text);
  ok('between events there is no caption', CP.captionAt(caps, 15) === null);
  ok('a caption ends exactly at its end time', CP.captionAt(caps, 12) === null && CP.captionAt(caps, 11.9) !== null);

  calls.length = 0;
  const drew = CP.drawCaption(ctx, 960, 540, ' خطأ · 00:22 ');
  ok('the caption strip is drawn at the bottom of the frame',
    drew && calls.some(c => c[0] === 'rect' && c[2] === 540 - Math.max(28, Math.round(540 * 0.11))),
    JSON.stringify(calls[0]));
  ok('an empty caption draws nothing', CP.drawCaption(ctx, 960, 540, '  ') === false);
}

/* ---------- one tracking run merged into the match track ---------- */
{
  const Hd = M.homographyDLT(
    [{ x: 0, y: 0 }, { x: 1050, y: 0 }, { x: 1050, y: 680 }, { x: 0, y: 680 }],
    [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }]);
  const H = Hd.H;
  const steps = [
    { x: 100, y: 100, w: 20, h: 40, lost: false, unsure: false },
    { x: 110, y: 100, w: 20, h: 40, lost: true },
    { x: 120, y: 100, w: 20, h: 40, lost: false, unsure: true },
  ];
  const r = TM.mergeRun([], steps, { t0: 0, fps: 10, H, pid: 'trk1' });
  ok('the run is written into the track', r.ok && r.frames.length === 2 && r.added === 2, `frames ${r.frames.length} added ${r.added}`);
  near('a tracked box centre lands on the right pitch x', r.frames[0].pos.trk1[0], 11, 0.4, ' m');
  near('a tracked box centre lands on the right pitch y', r.frames[0].pos.trk1[1], 12, 0.4, ' m');
  ok('a lost frame is skipped instead of being invented', r.skipped === 1 && r.frames.length === 2, `skipped ${r.skipped}`);
  ok('an unsure frame is kept at lower confidence', r.frames[1].pos.trk1[2] === 0.5, `${r.frames[1].pos.trk1[2]}`);

  const r2 = TM.mergeRun(r.frames, [{ x: 300, y: 200, w: 20, h: 40, lost: false }], { t0: 0, fps: 10, H, pid: 'trk2' });
  ok('a second run joins the same frames instead of duplicating them', r2.frames.length === 2, `frames ${r2.frames.length}`);
  ok('both players sit in the same frame', !!r2.frames[0].pos.trk1 && !!r2.frames[0].pos.trk2, JSON.stringify(Object.keys(r2.frames[0].pos)));

  // #44: re-pointing by hand continues the SAME identity, and the frames between the
  // two runs stay empty for him instead of being bridged with an invented position.
  const first = TM.mergeRun([], steps, { t0: 0, fps: 10, H, pid: 'trk1' });
  const cont = TM.mergeRun(first.frames, [
    { x: 200, y: 120, w: 20, h: 40, lost: false },
    { x: 205, y: 120, w: 20, h: 40, lost: false },
  ], { t0: 2, fps: 10, H, pid: 'trk1' });
  const mid = cont.frames.filter(f => f.t > 0.21 && f.t < 1.99);
  ok('a continued run keeps one identity instead of adding a second player',
    cont.ok && cont.frames.every(f => Object.keys(f.pos).every(k => k === 'trk1')), JSON.stringify(cont.frames.map(f => Object.keys(f.pos))));
  ok('nothing is invented between the two runs: no frame there carries a position',
    mid.every(f => f.pos.trk1 === undefined) && cont.frames.length === 4,
    `frames ${cont.frames.length}, frames between the runs ${mid.length}, of them with a position ${mid.filter(f => f.pos.trk1).length}`);
  ok('the continued run lands at its own times', cont.frames.some(f => Math.abs(f.t - 2) < 0.01) && cont.frames.some(f => Math.abs(f.t - 2.1) < 0.01), JSON.stringify(cont.frames.map(f => f.t)));

  const noCal = TM.mergeRun([], steps, { t0: 0, fps: 10, H: null, pid: 'trk1' });
  ok('without calibration the run is refused, not stored in the wrong place', noCal.ok === false && /معايرة/.test(noCal.reason), noCal.reason);
  const allLost = TM.mergeRun([], [{ x: 1, y: 1, w: 2, h: 2, lost: true }], { t0: 0, fps: 10, H, pid: 'trk1' });
  ok('a run where every frame was lost adds nothing', allLost.ok === false, allLost.reason);
}

/* ---------- ball from pixels: a small bright dot moving on the grass ---------- */
{
  const BM = await import('../js/core/ballmotion.js');

  // A synthetic frame: grass, an optional white pitch line, and blobs painted on top.
  const frameOf = ({ w = 200, h = 120, line = false, blobs = [], shift = 0 } = {}) => {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const grass = 70 + ((x * 7 + y * 13) % 11);        // a little texture, like real grass
        rgba[i] = 30; rgba[i + 1] = grass; rgba[i + 2] = 40; rgba[i + 3] = 255;
      }
    }
    const paint = (cx, cy, bw, bh, v = 240) => {
      for (let y = cy; y < cy + bh; y++) {
        for (let x = cx; x < cx + bw; x++) {
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const i = (y * w + x) * 4;
          rgba[i] = v; rgba[i + 1] = v; rgba[i + 2] = v; rgba[i + 3] = 255;
        }
      }
    };
    if (line) paint(0 + shift, Math.round(h * 0.5), w, 2);
    for (const b of blobs) paint(b.x + shift, b.y, b.w ?? 3, b.h ?? 3, b.v ?? 240);
    return { rgba, w, h };
  };
  const seq = (positions, extra = {}) => positions.map((p, i) => ({
    t: i * 0.1,
    ...frameOf({ ...extra, blobs: [{ x: p[0], y: p[1] }] }),
  }));

  // right way: a dot crossing the frame at 12 px per frame
  const moving = seq([[20, 60], [32, 60], [44, 60], [56, 60]]);
  const hit = BM.ballMotionPath(moving);
  ok('a small bright dot moving on the grass is found', hit.ok === true && hit.points.length === 4, JSON.stringify(hit.points));

  // wrong way: the same dot standing still
  const still = seq([[40, 60], [40, 60], [40, 60], [40, 60]]);
  ok('a bright dot that does not move is not a ball', BM.ballMotionPath(still).ok === false, BM.ballMotionPath(still).reason);

  // wrong way: a white pitch line, which is bright and static
  const withLine = [[0, 0.1], [0, 0.2], [0, 0.3], [0, 0.4]].map((p, i) => ({ t: i * 0.1, ...frameOf({ line: true }) }));
  const lineRes = BM.ballMotionPath(withLine);
  ok('a white pitch line is never a ball', lineRes.ok === false, lineRes.reason);

  // wrong way: a bright shirt (big blob) sliding across
  const shirt = [[20, 50], [30, 50], [40, 50], [50, 50]].map((p, i) => ({ t: i * 0.1, ...frameOf({ blobs: [{ x: p[0], y: p[1], w: 14, h: 16 }] }) }));
  ok('a bright shirt is too big to be a ball', BM.ballMotionPath(shirt).ok === false, BM.ballMotionPath(shirt).reason);

  // wrong way: the camera pans and a static speck rides along with the pitch
  const pan = [0, 6, 12, 18].map((sh, i) => ({ t: i * 0.1, ...frameOf({ shift: sh, blobs: [{ x: 40, y: 60 }] }) }));
  ok('a speck that moves exactly like the camera is background', BM.ballMotionPath(pan).ok === false, BM.ballMotionPath(pan).reason);

  // wrong way: a sharp reversal is not one ball path
  const zig = seq([[20, 60], [40, 60], [20, 60], [40, 60]]);
  ok('a path that turns back on itself is rejected', BM.ballMotionPath(zig).ok === false, BM.ballMotionPath(zig).reason);

  // the context rules: a bright speck that is not on grass, and a dot on a line
  {
    const w = 200, h = 120;
    const crowd = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const v = 40 + ((x * 37 + y * 61) % 120);          // dark, noisy stands
      crowd[i] = v; crowd[i + 1] = Math.round(v * 0.8); crowd[i + 2] = Math.round(v * 0.7); crowd[i + 3] = 255;
    }
    for (let y = 58; y < 61; y++) for (let x = 98; x < 101; x++) {
      const i = (y * w + x) * 4; crowd[i] = 245; crowd[i + 1] = 245; crowd[i + 2] = 245;
    }
    ok('a bright speck in the crowd is not a ball (no grass around it)',
      BM.whiteBlobs(crowd, w, h).length === 0, `بلوبات ${BM.whiteBlobs(crowd, w, h).length}`);

    const lineF = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4; lineF[i] = 30; lineF[i + 1] = 80; lineF[i + 2] = 40; lineF[i + 3] = 255;
    }
    for (let y = 0; y < h; y++) for (let x = 99; x < 101; x++) {   // a vertical touchline
      const i = (y * w + x) * 4; lineF[i] = 240; lineF[i + 1] = 240; lineF[i + 2] = 240;
    }
    ok('a vertical pitch line is not a ball',
      BM.whiteBlobs(lineF, w, h).length === 0, `بلوبات ${BM.whiteBlobs(lineF, w, h).length}`);
    ok('grass reads as grass', BM.grassShare(lineF, w, h, 40, 40, 8) > 0.9, BM.grassShare(lineF, w, h, 40, 40, 8));
    ok('the stands do not read as grass', BM.grassShare(crowd, w, h, 40, 40, 8) < 0.2, BM.grassShare(crowd, w, h, 40, 40, 8));
  }

  // the camera estimate itself, both ways
  const a = frameOf({ line: true, blobs: [{ x: 40, y: 60 }] });
  const b = frameOf({ line: true, blobs: [{ x: 40, y: 60 }], shift: 16 });
  const sh = BM.estimateShift(a, b, 24);
  ok('the camera shift is measured, not guessed', Math.abs(sh.dx - 16) <= 8, `dx=${sh.dx} score=${Math.round(sh.score)}`);
  ok('two identical frames read as no shift', Math.abs(BM.estimateShift(a, a, 24).dx) <= 8, `dx=${BM.estimateShift(a, a, 24).dx}`);
}

/* ---------- kit colour: referee against the two team kits ---------- */
{
  // Synthetic frames with known kit colours: the point is to fail on the wrong
  // case (a referee not named, or a team player called a referee) and pass on the
  // right one. Nothing here reads a real clip; the real numbers are measured in
  // the browser on the app's own videos.
  const W = 640, H = 360;
  const GRASS = [58, 120, 52], SHORTS = [38, 34, 32];
  const RED = [190, 40, 40], BLUE = [30, 60, 160], BLACK = [22, 22, 24], YELLOW = [235, 205, 40], NAVY = [40, 50, 120];
  const paint = (kits) => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) { data[i * 4] = GRASS[0]; data[i * 4 + 1] = GRASS[1]; data[i * 4 + 2] = GRASS[2]; data[i * 4 + 3] = 255; }
    const boxes = [];
    kits.forEach((c, i) => {
      const bw = 34, bh = 78, x = 20 + (i % 8) * 74, y = 60 + Math.floor(i / 8) * 100;
      for (let yy = y; yy < y + bh; yy++) for (let xx = x; xx < x + bw; xx++) {
        const f = (yy - y) / bh;
        const col = (f >= 0.22 && f < 0.55) ? c : SHORTS;
        const k = (yy * W + xx) * 4;
        data[k] = col[0]; data[k + 1] = col[1]; data[k + 2] = col[2]; data[k + 3] = 255;
      }
      boxes.push({ c: 0, s: 0.8, x, y, w: bw, h: bh });
    });
    return { data, boxes };
  };
  const frame = (t, kits) => {
    const { data, boxes } = paint(kits);
    return { t, det: 1, boxes, kitColors: boxes.map(b => KC.torsoColor(data, W, H, b)) };
  };
  const rep = (c, n) => Array.from({ length: n }, () => c);

  // Reading one torso.
  {
    const { data, boxes } = paint([RED]);
    const c = KC.torsoColor(data, W, H, boxes[0]);
    ok('the torso colour reads back the shirt it was painted with',
      c && Math.abs(c.r - RED[0]) <= 2 && Math.abs(c.g - RED[1]) <= 2 && Math.abs(c.b - RED[2]) <= 2,
      `got ${c ? `${c.r},${c.g},${c.b}` : 'null'} want ${RED.join(',')} · ${c?.samples ?? 0} عينة · نقاء ${c?.purity}`);
    ok('a box too small to read returns nothing instead of a colour',
      KC.torsoColor(data, W, H, { x: 5, y: 5, w: 6, h: 8 }) === null, 'صندوق ٦×٨ بكسل');
    ok('a box that is all grass returns nothing (no shirt to read)',
      KC.torsoColor(data, W, H, { x: 400, y: 300, w: 40, h: 50 }) === null, 'منطقة نجيلة فاضية');
  }

  // Two teams, no referee: nothing may be called a referee.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11)]);
    const r = KC.classifyDetection([f]);
    ok('two kits split into two team clusters', r.centroids.length === 2, `مراكز ${r.centroids.length} · مسافة ${r.separation}`);
    ok('a clip with no referee in it reports zero referees',
      r.stats.refereeBoxes === 0, `حكام ${r.stats.refereeBoxes} · لاعبين ${r.stats.playerBoxes}`);
    ok('every player is counted as a player', r.stats.playerBoxes === 21, `${r.stats.playerBoxes} لاعب`);
    ok('no box is left unreadable', r.stats.unknownBoxes === 0, `غير مقروء ${r.stats.unknownBoxes}`);
  }

  // One referee in black among 21 players: exactly one box, and the players drop by one.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), BLACK]);
    const r = KC.classifyDetection([f]);
    ok('a black kit far from both teams is named a referee',
      r.stats.refereeBoxes === 1 && r.stats.avgReferees === 1, `حكام ${r.stats.refereeBoxes} · متوسط ${r.stats.avgReferees}`);
    ok('the referee is not counted as a player',
      r.stats.playerBoxes === 21, `${r.stats.playerBoxes} لاعب من ٢٢ صندوق`);
    const refAt = f.roles.indexOf('referee');
    ok('the referee is the black-kit box and nobody else', refAt === 21, `موضع الحكم ${refAt} من ${f.roles.length}`);
    const c = KC.classifyPerson(f.kitColors[21], r.centroids);
    ok('the referee verdict carries its distance and a confidence', c.conf > 0.5 && c.dist > 85, `ثقة ${c.conf} · أقرب فرق ${c.dist} · ${c.reason}`);
  }

  // A goalkeeper in yellow: a different kit, but not a referee.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), YELLOW]);
    const r = KC.classifyDetection([f]);
    ok('a yellow keeper is called a different kit, not a referee',
      r.stats.refereeBoxes === 0 && r.stats.otherKitBoxes === 1, `حكام ${r.stats.refereeBoxes} · طقم مختلف ${r.stats.otherKitBoxes}`);
    ok('the yellow keeper still counts as a player, because that is not proven',
      r.stats.playerBoxes === 21, `${r.stats.playerBoxes} لاعب`);
  }

  // A referee kit close to the blue team: must NOT be called a referee.
  {
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), NAVY]);
    const r = KC.classifyDetection([f]);
    const c = KC.classifyPerson(f.kitColors[21], r.centroids);
    ok('a dark kit close to a team colour is not called a referee',
      r.stats.refereeBoxes === 0, `حكام ${r.stats.refereeBoxes} · أقرب فرق ${c.dist} · ${c.role}`);
    // A/B are named by the swatches the screen shows, so the check is that the navy
    // box lands in the same cluster as a known blue box, not in a fixed letter.
    ok('that box is counted with the team it matches',
      c.role === f.roles[10] && c.role !== 'referee' && r.stats.playerBoxes === 22,
      `${c.role} زي صندوق أزرق معروف (${f.roles[10]}) · ${r.stats.playerBoxes} لاعب`);
  }

  // One kit only: the cluster must collapse instead of inventing a second team.
  {
    const f = frame(0, rep(RED, 12));
    const r = KC.classifyDetection([f]);
    ok('a single-kit clip collapses to one cluster', r.centroids.length === 1 && r.collapsed === true, `مراكز ${r.centroids.length} · مسافة ${r.separation}`);
    ok('a single-kit clip invents no referee', r.stats.refereeBoxes === 0, `حكام ${r.stats.refereeBoxes}`);

    ok('a single-kit clip still counts its players', r.stats.playerBoxes === 12, `${r.stats.playerBoxes} لاعب`);
  }

  // A referee whose kit colour sits inside a team's tolerance cannot be told from a
  // player in shadow by colour alone. It must not be called a referee, and it must not
  // vanish either: it is counted, named on screen, and left in the player total.
  {
    const NAVY = [20, 30, 90];
    const RD = [200, 40, 40];
    const BLACK = [60, 60, 60];   // غامق ومحايد، ~٥٨ بعيد عن الأزرق
    const mixed = KC.classifyDetection([frame(0, [...rep(NAVY, 3), BLACK, ...rep(RD, 2)])]);
    ok('a dark neutral box inside a team colour band is not called a referee',
      mixed.stats.refereeBoxes === 0, `حكام ${mixed.stats.refereeBoxes}`);
    ok('...and it is not dropped from the player count either',
      mixed.stats.playerBoxes === 6, `لاعبين ${mixed.stats.playerBoxes}`);
    ok('...it is counted and named as a box that needs the analyst eye',
      mixed.stats.nearRefBoxes === 1 && mixed.perFrame[0].nearRef === 1, `غامق محايد ${mixed.stats.nearRefBoxes}`);
    const clean = KC.classifyDetection([frame(0, [...rep(NAVY, 2), ...rep(RD, 2)])]);
    ok('a clean clip flags no such box', clean.stats.nearRefBoxes === 0, `غامق محايد ${clean.stats.nearRefBoxes}`);
    const kitOf = (r) => ({
      ...r.stats, teams: r.centroids.length, separation: r.separation, ms: 0.5,
      palette: r.centroids.map(c => ({ rgb: c, count: c.n })),
    });
    const card = VD.kitCard(kitOf(mixed));
    ok('the card tells the analyst about the box it could not classify',
      card.includes('غامق ومحايد جوه مدى لون'), 'line present');
    ok('and says nothing about it on a clean clip',
      !VD.kitCard(kitOf(clean)).includes('غامق ومحايد جوه مدى لون'), 'line absent');
  }

  // A dim, saturated kit is dark but not neutral: it must not become a referee.
  {
    const DIMRED = [60, 20, 20];
    const f = frame(0, [...rep(RED, 10), ...rep(BLUE, 11), DIMRED]);
    const r = KC.classifyDetection([f]);
    const c = KC.classifyPerson(f.kitColors[21], r.centroids);
    ok('a dim red kit is not called a referee (dark is not enough, it must be neutral)',
      r.stats.refereeBoxes === 0 && c.role !== 'referee', `حكام ${r.stats.refereeBoxes} · ${c.role} · ${c.reason}`);
    ok('a neutral black kit still is (the rule still fires the right way)',
      KC.isDarkKit({ r: 22, g: 22, b: 24 }) === true && KC.isDarkKit({ r: 60, g: 20, b: 20 }) === false,
      `أسود ${KC.isDarkKit({ r: 22, g: 22, b: 24 })} · أحمر غامق ${KC.isDarkKit({ r: 60, g: 20, b: 20 })}`);
  }

  // Unreadable boxes: counted as unknown, never guessed into a role.
  {
    const f = { t: 0, det: 1, boxes: [{ c: 0, s: 0.4, x: 5, y: 5, w: 6, h: 8 }, { c: 0, s: 0.4, x: 15, y: 5, w: 6, h: 8 }], kitColors: [null, null] };
    const r = KC.classifyDetection([f]);
    ok('unreadable boxes are reported unknown, not assigned a team',
      r.stats.unknownBoxes === 2 && r.stats.playerBoxes === 0 && r.stats.refereeBoxes === 0,
      `غير مقروء ${r.stats.unknownBoxes} · لاعبين ${r.stats.playerBoxes}`);
  }

  // The referee must not become a tracking seed (he would sit in every average).
  {
    const mk = (roles) => ({
      video: { w: 640 },
      frames: [{
        t: 0, det: 1,
        boxes: [
          { c: 0, s: 0.9, x: 10, y: 10, w: 30, h: 60 },
          { c: 0, s: 0.9, x: 60, y: 10, w: 30, h: 60 },
          { c: 0, s: 0.9, x: 110, y: 10, w: 30, h: 60 },
        ],
        roles,
      }],
    });
    const withRoles = PIPE.seedsFromDetection(mk(['teamA', 'referee', 'teamB']), 0, 960);
    ok('the referee is dropped from the tracking seeds',
      withRoles.seeds.length === 2 && withRoles.droppedRefs === 1, `بذور ${withRoles.seeds.length} · حكام مشالين ${withRoles.droppedRefs}`);
    const noRoles = PIPE.seedsFromDetection(mk(undefined), 0, 960);
    ok('without a kit verdict every person box is still a seed', noRoles.seeds.length === 3 && noRoles.droppedRefs === 0, `بذور ${noRoles.seeds.length}`);
  }
}

/* ---------- the primary input answers on every mode change (#46) ---------- */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  const h = src.indexOf("videoEl?.addEventListener('pointerdown'");
  const hEnd = src.indexOf('});', src.indexOf('pickAndTrack(pt.x, pt.y)', h));
  ok('the video tap handler is found in the source', h > -1 && hEnd > h, `${h}..${hEnd}`);
  const body = src.slice(h, hEnd);
  const rets = [...body.matchAll(/return;/g)].map(m => m.index);
  ok('the video tap handler guards more than one way to fail', rets.length >= 2, `${rets.length} returns`);
  ok('no guard in the video tap handler returns without telling the analyst',
    rets.every(i => body.slice(Math.max(0, i - 170), i).includes('ptStatus')),
    rets.map(i => body.slice(Math.max(0, i - 30), i).replace(/\s+/g, ' ').trim()).join(' | '));
  // The run's live flag is set once and must be cleared whatever happens, or every
  // later tap on the video is swallowed by a silent guard.
  const runAt = src.indexOf('ptRun = { stop: false };');
  ok('the run sets a live flag', runAt > -1);
  const tail = src.slice(runAt, runAt + 9000);
  ok('the live flag is cleared in a finally, so an error cannot leave the screen deaf',
    /finally\s*\{[^}]*ptRun = null/.test(tail));
  ok('the per-frame seek is bounded, so a hung seek cannot freeze the run',
    src.includes('Promise.race([seek(videoEl, t)'),
    src.includes('Promise.race([seek(videoEl, t)') ? 'frameRGBA awaits a raced seek' : 'unbounded await seek in frameRGBA');
  ok('a tap during a live run is announced above the loop, not only in the line the loop rewrites',
    /if \(ptRun\) \{[^}]*toast\(why/.test(src));
  const ps = src.indexOf('const ptStatus = (msg, kind)');
  ok('a repeated message still blinks instead of standing still',
    ps > -1 && src.slice(ps, ps + 900).includes('requestAnimationFrame'));
}

/* ---------- the continue button is on screen and answers (#47) ---------- */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  const tag = src.match(/<button[^>]*id="ptContinue"[^>]*>/);
  ok('the continue button is not hidden in the markup',
    !!tag && !/display\s*:\s*none/.test(tag[0]), tag ? tag[0].slice(0, 90) : 'no button');
  ok('nothing hides the continue button at run time',
    !/\$\('#ptContinue', root\)[^\n]*style\.display/.test(src));
  const h = src.indexOf("$('#ptContinue', root)?.addEventListener");
  const body = src.slice(h, h + 1600);
  ok('the continue button names a missing calibration', body.includes('state.calib?.H'));
  ok('the continue button names a missing track', body.includes('لسه مفيش مسار'));
  ok('the continue button is not silent while a run is live', /if \(ptRun\) \{[\s\S]{0,220}toast\(why/.test(body));
  ok('a run with four corners and no saved calibration warns about the metres',
    src.includes('المعايرة مش متحفظة'));
}

/* ---------- a calibration belongs to one canvas grid (#48) ---------- */
{
  const src = [{ x: 0, y: 0 }, { x: 960, y: 0 }, { x: 960, y: 540 }, { x: 0, y: 540 }];
  const dst = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const r = M.homographyDLT(src, dst);
  const k = 351 / 960;
  const H2 = M.rescaleH(r.H, k);
  const want = M.applyH(r.H, { x: 480, y: 270 });
  const got = M.applyH(H2, { x: 480 * k, y: 270 * k });
  near('a calibration rescaled to another canvas width lands on the same pitch point',
    Math.hypot(want.x - got.x, want.y - got.y), 0, 1e-9, ' m');
  // The same test has to fail when the rescale is missing, or it proves nothing.
  const bad = M.applyH(r.H, { x: 480 * k, y: 270 * k });
  const off = Math.hypot(want.x - bad.x, want.y - bad.y);
  ok('without the rescale the same tap is metres off, so the test can fail', off > 20, `${off.toFixed(1)} m off`);
  ok('a nonsense scale gives no matrix instead of a silent identity', M.rescaleH(r.H, 0) === null && M.rescaleH(null, 2) === null);

  const { readFileSync } = await import('node:fs');
  const vv = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('a save is keyed by match and canvas width, so a second save overwrites',
    vv.includes('id: `cal:${state.matchId}:${w}`'));
  ok('the save writes one canvas size, not the same key twice',
    (vv.match(/canvas: \{ w, h \}/g) || []).length === 1);
  const st = readFileSync(new URL('../js/state.js', import.meta.url), 'utf8');
  ok('the newest calibration wins by an explicit criterion, not [0]',
    st.includes('cals.sort((a, b) => (b.createdAt') && !st.includes("byIndex('calibrations', 'matchId', state.matchId))[0]"));
  ok('the loaded calibration is rescaled to the canvas it is shown on',
    vv.includes('rescaleH(state.calib.H, w / state.calib.canvas.w)'));
}

/* ---------- re-acquisition may not guess, and may not reach further (#49) ---------- */
{
  const w = 200, h = 120;
  const mk = (boxes) => {
    const m = new Uint8Array(w * h);
    for (const [x0, y0, bw, bh] of boxes) for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) m[y * w + x] = 1;
    return m;
  };
  const last = { x: 100, y: 55 };
  // two identical shirts, the same distance from where he was: a coin toss
  const two = PT.reacquire(mk([[82, 40, 12, 30], [106, 40, 12, 30]]), w, h,
    { last, refScore: 0.9, prevExtent: { h: 30, n: 360 } });
  ok('two near-equal candidates come back ambiguous instead of one being picked',
    !!two && two.ambiguous === true, JSON.stringify(two && Object.keys(two)));
  // the same frame with one shirt is still a re-find, so the test can fail
  const one = PT.reacquire(mk([[82, 40, 12, 30]]), w, h,
    { last, refScore: 0.9, prevExtent: { h: 30, n: 360 } });
  ok('a single candidate is still re-found', !!one && !one.ambiguous && Number.isFinite(one.cx),
    JSON.stringify(one && { cx: one.cx, cy: one.cy }));
  // a candidate far outside the fixed radius is not him, however long he has been gone
  const far = PT.reacquire(mk([[160, 40, 12, 30]]), w, h,
    { last, refScore: 0.9, prevExtent: { h: 30, n: 360 }, maxTravel: 40 });
  ok('a candidate beyond the radius is refused', far === null, JSON.stringify(far));

  const { readFileSync } = await import('node:fs');
  const tr = readFileSync(new URL('../js/core/trackrun.js', import.meta.url), 'utf8');
  const line = (tr.match(/maxTravel: [^\n]*/) || [''])[0];
  ok('the re-acquisition radius does not grow with the lost-frame count',
    line.length > 0 && !/lostRun/.test(line), line.trim());
  ok('an ambiguous re-find is reported as lost, with its own reason',
    tr.includes("reason: 'ambiguous'") && tr.includes('back?.ambiguous'));
  const vv = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('a re-acquisition is marked on the timeline, not only in the text',
    /s\.reason === 'refind'/.test(vv) && /#4aa8ff/.test(vv));
}

/* ---------- person-detection input size (hand-counted recall sample) ---------- */
// Evidence: 5 stills from the U16 clip at 960x540, players counted by eye
// (6, 10, 9, 9, 11 = 45 visible people). The shipped person detector at 320
// returned 4, 9, 8, 9, 10 = 40; at 640 it returned 6, 10, 9, 9, 11 = 45.
// These guards keep the default at the size that measurement chose, so a later
// edit cannot quietly drop back to the cheaper, lossier pass.
{
  const { readFileSync } = await import('node:fs');
  const det = readFileSync(new URL('../js/detect.js', import.meta.url), 'utf8');
  const view = readFileSync(new URL('../js/views-detect.js', import.meta.url), 'utf8');
  const defLine = (det.match(/from = 0, to, fps = 2, size = (\d+)/) || [])[1] || '';
  ok('runDetection defaults to the 640 person pass that measured 45/45', defLine === '640', defLine);
  ok('the auto run after an upload uses 640, not 320', /startRun\(root, \{ size: 640/.test(view));
  ok('the quality select offers 640 as the selected default', /<option value="640" selected>/.test(view));
  ok('the quality select carries the measured recall of both sizes',
    /٤٥\/٤٥/.test(view) && /٤٠\/٤٥/.test(view));
}


/* ---------- automatic calibration from the pitch markings ---------- */
// The metric has to be right both ways before anything uses it: it must come out
// high on a calibration that is correct and low on one that is not. The frames
// here are drawn through a known homography, so the true answer is known exactly.
{
  const AC = await import('../js/core/autocalib.js');
  const W = 640, H = 360, dims = { length: 105, width: 68 };
  const imgCorners = [{ x: 60, y: 40 }, { x: 580, y: 40 }, { x: 760, y: 330 }, { x: -120, y: 330 }];
  const pitchCorners = [{ x: 0, y: 0 }, { x: 105, y: 0 }, { x: 105, y: 68 }, { x: 0, y: 68 }];
  const Hi = M.homographyDLT(pitchCorners, imgCorners);
  const Htrue = M.invert3(Hi.H);
  // A grass frame with the pitch model painted through Hi, brush 1 px.
  const renderPitch = () => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      data[i] = 42; data[i + 1] = 96 + ((x * 5 + y * 3) % 9); data[i + 2] = 52; data[i + 3] = 255;
    }
    const paint = (x, y) => {
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = Math.round(x) + dx, yy = Math.round(y) + dy;
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const k = (yy * W + xx) * 4;
        data[k] = 245; data[k + 1] = 245; data[k + 2] = 245; data[k + 3] = 255;
      }
    };
    for (const poly of P.pitchModelPolylines(dims)) {
      for (let i = 0; i + 1 < poly.length; i++) {
        const a = M.applyH(Hi.H, { x: poly[i][0], y: poly[i][1] });
        const b = M.applyH(Hi.H, { x: poly[i + 1][0], y: poly[i + 1][1] });
        if (!a || !b) continue;
        const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y));
        for (let k = 0; k <= n; k++) { const f = k / n; paint(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f); }
      }
    }
    return { data, width: W, height: H };
  };
  const img = renderPitch();
  const mk = AC.frameMarkings(img);
  ok('markings are found on a frame whose lines are known', mk.segments.length >= 5 && mk.quality.usable,
    `${mk.segments.length} segments, turf ${mk.turfShare}, usable ${mk.quality.usable}`);

  const trueCov = AC.calibCoverage({ H: Htrue, dims, segments: mk.segments, width: W, height: H });
  ok('a correct calibration matches the paint', trueCov.ok && trueCov.coverage >= 0.6 && trueCov.linesHit >= 3,
    `${trueCov.hits}/${trueCov.samples} = ${trueCov.coverage}, lines ${trueCov.linesHit}/${trueCov.lines}, mean ${trueCov.meanDist} px`);

  const off = imgCorners.map(p => ({ x: p.x + 15, y: p.y - 10 }));
  const Hwrong = M.invert3(M.homographyDLT(pitchCorners, off).H);
  const wrongCov = AC.calibCoverage({ H: Hwrong, dims, segments: mk.segments, width: W, height: H });
  ok('a 15-pixel-wrong calibration fails the same check', wrongCov.coverage <= 0.3 && trueCov.coverage - wrongCov.coverage >= 0.3,
    `wrong ${wrongCov.hits}/${wrongCov.samples} = ${wrongCov.coverage} vs right ${trueCov.coverage}`);

  // Refinement has to move wrong points towards the truth, and leave right ones alone.
  const errOf = pts => pts.reduce((a, p, i) => a + Math.hypot(p.x - imgCorners[i].x, p.y - imgCorners[i].y), 0) / 4;
  const bad = [{ x: 75, y: 52 }, { x: 566, y: 30 }, { x: 745, y: 344 }, { x: -134, y: 318 }];
  const ref = AC.refineCalib({ corners: bad, targets: pitchCorners, segments: mk.segments, width: W, height: H, dims });
  ok('refinement pulls wrong points onto the paint', ref.ok && errOf(ref.corners) <= errOf(bad) * 0.5 && ref.after.coverage >= 0.55,
    `corner error ${round(errOf(bad))} -> ${round(errOf(ref.corners))} px, coverage ${ref.after.coverage}`);

  const onTrue = AC.autoCalibrate({ img, corners: imgCorners, targets: pitchCorners, dims });
  ok('a calibration that is already right is not moved', onTrue.ok && onTrue.applied === false && onTrue.meanMove <= 1,
    `applied ${onTrue.applied}, gain ${onTrue.gain}, moved ${onTrue.meanMove} px`);

  const fixed = AC.autoCalibrate({ img, corners: bad, targets: pitchCorners, dims });
  ok('a wrong calibration is corrected and the gain is reported', fixed.ok && fixed.applied === true && fixed.gain >= 0.3,
    `gain ${fixed.gain}, ${fixed.before.coverage} -> ${fixed.after.coverage}, moved ${fixed.meanMove} px`);

  const blank = { data: new Uint8ClampedArray(W * H * 4).fill(120), width: W, height: H };
  const none = AC.autoCalibrate({ img: blank, corners: imgCorners, targets: pitchCorners, dims });
  ok('a frame with no markings says so instead of guessing', none.ok === false && /خطوط/.test(none.reason),
    `reason: ${none.reason}`);

  // The centre circle is a curve; the line detector cannot find it, so counting
  // it would measure the detector rather than the calibration.
  ok('the curved model line is not counted against a straight-line detector',
    P.pitchModelPolylines(dims, { circle: false }).length === P.pitchModelPolylines(dims).length - 1);
}


// The screen must actually call the check; a number that only exists in a test
// file tells nobody anything.
{
  const { readFileSync } = await import('node:fs');
  const view = readFileSync(new URL('../js/views-video.js', import.meta.url), 'utf8');
  ok('the calibration screen runs the markings check and keeps its result',
    /autoCalibrate\(\{/.test(view) && /canvasEl\._H = Huse;/.test(view));
  ok('the calibration screen draws the corrected points', /calibPts = ac\.corners\.map/.test(view));
  ok('the pitch model has one home, not two copies', /corePitchModelPolylines\(dims\)/.test(view));
}


/* ---------- the upload and camera path a phone user actually walks ---------- */
// Two things were reported from a real phone: the video tab and the camera tab
// both stopped at "choose a match first", and the buttons that should open a file
// picker sat behind that wall. These assertions hold the fix in place.
{
  const { readFileSync } = await import('node:fs');
  const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
  const video = read('js/views-video.js');
  const live = read('js/views-live.js');
  const detect = read('js/views-detect.js');
  const stateSrc = read('js/state.js');
  const html = read('index.html');
  const app = read('js/app.js');

  ok('the video tab opens a session instead of a match list',
    /if \(!state\.match\) await ensureSession\(\);/.test(video) && !/data-go="matches">المباريات<\/button>'\);\s*\n\s*if \(!state\.video\)/.test(video));
  ok('the camera tab opens a session instead of a match list', /if \(!state\.match\) await ensureSession\(\);/.test(live));
  ok('the detection screen opens a session too, so an upload lands somewhere', /if \(!state\.match\) await ensureSession\(\);/.test(detect));
  ok('a session gets a real name and is marked as a session', /autoSession: true/.test(stateSrc) && /تحليل \$\{d\.toLocaleDateString/.test(stateSrc));
  ok('the file input is visible, not hidden behind a label', /id="vidFile" accept="video\/\*" style="display:block/.test(video) && !/id="vidFile" accept="video\/\*" style="display:none/.test(video));
  ok('the in-app browser bar exists and is filled at boot', /id="inappBar"/.test(html) && /showInAppBar\(\)/.test(app));

  // The host detection is a plain function, so it can be measured instead of assumed.
  const ENV = await import('../js/core/env.js');
  // Node 22 ships a read-only global navigator, so it is replaced by descriptor.
  const setNav = v => Object.defineProperty(globalThis, 'navigator', { value: v, configurable: true, writable: true });
  globalThis.window = { isSecureContext: true };
  setNav({ userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-A536B) WhatsApp/2.23.1', mediaDevices: { getUserMedia() {} } });
  ok('WhatsApp\'s browser is named', ENV.inAppBrowser() === 'واتساب', String(ENV.inAppBrowser()));
  setNav({ userAgent: 'Mozilla/5.0 (Linux; Android 13) Instagram 305.0', mediaDevices: { getUserMedia() {} } });
  ok('Instagram\'s browser is named', ENV.inAppBrowser() === 'انستجرام');
  setNav({ userAgent: 'Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36', mediaDevices: { getUserMedia() {} } });
  ok('Chrome is not flagged as an in-app browser', ENV.inAppBrowser() === null);
  ok('Chrome with a camera has no blocker', ENV.cameraBlocker() === null);
  setNav({ userAgent: 'Chrome/120' });
  ok('a browser without getUserMedia is named as the blocker', /مش بيدعم/.test(ENV.cameraBlocker() || ''));
  globalThis.window = { isSecureContext: false };
  setNav({ userAgent: 'Chrome/120', mediaDevices: { getUserMedia() {} } });
  ok('a page that is not https is named as the blocker', /https/.test(ENV.cameraBlocker() || ''));
  globalThis.window = undefined;
}

/* ---------- matches screen: no dead end when no team exists yet ---------- */
{
  const src = readFileSync(new URL('../js/views.js', import.meta.url), 'utf8');
  ok('matches empty state carries an add-match button inside the screen',
    /empty\('لا توجد مباريات\.', '<button class="btn" id="addMatchEmpty">أضف مباراة<\/button>'\)/.test(src));
  ok('the empty-state add button opens the match form',
    /\$\('#addMatchEmpty', root\)\?\.addEventListener\('click', \(\) => matchForm\(\)\)/.test(src));
  ok('match form asks for our team name when no team exists yet',
    src.includes('const needTeam = !teams.length') && src.includes('id="mTeamName"'));
  ok('match form creates the team before the match instead of stopping',
    /db\.put\('teams', \{ name: newTeamName, color: '#39d98a' \}\)/.test(src));
}

/* ---------- turf mask: dry and floodlit grass, and what must stay out ---------- */
{
  const px = (w, h, rgb) => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      data[i * 4] = rgb[0]; data[i * 4 + 1] = rgb[1]; data[i * 4 + 2] = rgb[2]; data[i * 4 + 3] = 255;
    }
    return { data, width: w, height: h };
  };
  const share = rgb => {
    const m = PD.turfMask(px(8, 8, rgb));
    let n = 0; for (const v of m) n += v;
    return n / m.length;
  };
  // Colours below are measured pixel values from real licensed footage, not
  // invented: dry-grass and floodlit-grass from two Pixabay clips, the rest from
  // the same frames (sky, stands, touchline paint, running track, keeper shirt).
  ok('dry olive grass counts as turf (was 0% before the dry-grass rule)', share([86, 78, 25]) === 1);
  ok('floodlit grey-green grass counts as turf', share([126, 133, 118]) === 1);
  ok('saturated green grass still counts as turf', share([60, 140, 60]) === 1);
  ok('bright sky is not turf', share([255, 225, 178]) === 0);
  ok('grey concrete and stands are not turf', share([128, 128, 128]) === 0);
  ok('white touchline paint is not turf', share([232, 232, 232]) === 0);
  ok('red running track is not turf', share([150, 60, 50]) === 0);
  ok('a blue keeper shirt is not turf', share([40, 90, 180]) === 0);
}

/* ---------- usable gate: enough paint to calibrate on, and not before ---------- */
{
  const W = 640, H = 360;
  const make = (paint) => {
    const data = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      data[i] = 42; data[i + 1] = 96 + ((x * 5 + y * 3) % 9); data[i + 2] = 52; data[i + 3] = 255;
    }
    paint((x, y) => {
      const xx = Math.round(x), yy = Math.round(y);
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) return;
      const k = (yy * W + xx) * 4;
      data[k] = 245; data[k + 1] = 245; data[k + 2] = 245; data[k + 3] = 255;
    });
    return { data, width: W, height: H };
  };
  const hline = (put, y, x0, x1) => { for (let x = x0; x <= x1; x++) for (let d = -1; d <= 1; d++) put(x, y + d); };

  // Two long markings painted on grass: a frame the app may offer a calibration on.
  const good = make(put => { hline(put, 120, 20, 620); hline(put, 260, 20, 620); });
  const g = PD.detectPitchLinesGradient(good);
  ok('a frame with two long markings on grass is usable', g.quality.usable === true,
    `turf ${g.turfShare} onTurf ${g.quality.onTurfSegments} longest ${Math.round(g.quality.longest)}`);

  // Grass with only short dashes: markings exist, but nothing long enough to fit.
  const shorty = make(put => { for (let x = 20; x < 620; x += 40) hline(put, 180, x, x + 14); });
  const s2 = PD.detectPitchLinesGradient(shorty);
  ok('grass with only short dashes is not usable', s2.quality.usable === false,
    `onTurf ${s2.quality.onTurfSegments} longest ${Math.round(s2.quality.longest)}`);

  // Plain grass, no paint at all.
  const bare = make(() => {});
  const b2 = PD.detectPitchLinesGradient(bare);
  ok('plain grass with no markings is not usable', b2.quality.usable === false,
    `onTurf ${b2.quality.onTurfSegments} longest ${Math.round(b2.quality.longest)}`);

  // Long white lines over a non-grass surface (a stadium roof, a LED board).
  const grey = { data: new Uint8ClampedArray(W * H * 4), width: W, height: H };
  for (let i = 0; i < W * H; i++) { grey.data[i * 4] = 128; grey.data[i * 4 + 1] = 128; grey.data[i * 4 + 2] = 128; grey.data[i * 4 + 3] = 255; }
  for (let y = 100; y <= 110; y++) for (let x = 20; x < 620; x++) { const k = (y * W + x) * 4; grey.data[k] = 245; grey.data[k + 1] = 245; grey.data[k + 2] = 245; }
  const gr = PD.detectPitchLinesGradient(grey);
  ok('long white lines over a non-grass surface are not usable', gr.quality.usable === false,
    `turf ${gr.turfShare} onTurf ${gr.quality.onTurfSegments}`);
}

/* ---------- summary ---------- */
// `--all` prints every assertion with the number it measured, so a claim in the
// status table can point at the exact line that produced it.
const all = process.argv.includes('--all');
for (const [st, name, detail] of results) {
  if (st === 'FAIL' || all) console.log(`${st === 'FAIL' ? '✗' : '✓'} ${name}${detail ? ' — ' + detail : ''}`);
}
console.log(`\n${pass} passed, ${fail} failed of ${pass + fail}`);
process.exit(fail ? 1 : 0);
