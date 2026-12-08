// Ground truth: the only way to know whether tracking is accurate.
//
// The analyst never has to click 22 players in 200 frames. Each frame starts
// from what the detector found; the analyst only fixes it - taps the players it
// missed and removes the boxes that are not players - and marks where the ball
// is (or that it is not visible). Truth is then detected - removed + added.
//
// These functions only count and divide. Nothing here estimates accuracy from
// anything except the labels.

const r3 = v => Math.round(v * 1000) / 1000;

// Evenly spaced frame times across a clip, leaving out the very first and last
// moments where seeking is unreliable.
export function sampleTimes(duration, n, opts = {}) {
  if (!(duration > 0) || !(n > 0)) return [];
  const pad = opts.pad ?? Math.min(1, duration * 0.02);
  const start = opts.start ?? pad;
  const end = opts.end ?? Math.max(start, duration - pad);
  if (end <= start) return [start];
  const step = (end - start) / Math.max(1, n - 1);
  return Array.from({ length: n }, (_, i) => Math.round((start + i * step) * 100) / 100);
}

// detected: boxes the detector produced on this frame.
// removed: indices of detected boxes the analyst rejected.
// added: boxes the analyst added because the detector missed a player.
export function consolidateFrame(label) {
  const detected = label?.detected ?? [];
  const removed = new Set(label?.removed ?? []);
  const added = label?.added ?? [];
  const kept = detected.filter((_, i) => !removed.has(i));
  return {
    t: label?.t ?? null,
    truth: kept.length + added.length,
    kept: kept.length,
    detected: detected.length,
    removed: detected.length - kept.length,
    added: added.length,
    ballVisible: !!label?.ball,
    ballDetected: !!label?.ballDetected,
  };
}

// Aggregates per-frame labels into the numbers the acceptance gates use.
export function scoreLabels(labels, opts = {}) {
  const frames = (labels ?? []).map(consolidateFrame);
  if (!frames.length) return { ok: false, reason: 'مفيش إطارات معلَّمة' };

  let truthTotal = 0, matchedTotal = 0, detectedTotal = 0, keptTotal = 0;
  let ballFrames = 0, ballHit = 0, emptyTruth = 0;
  for (const f of frames) {
    truthTotal += f.truth;
    matchedTotal += f.kept;
    detectedTotal += f.detected;
    keptTotal += f.kept;
    if (f.truth === 0) emptyTruth++;
    if (f.ballVisible) { ballFrames++; if (f.ballDetected) ballHit++; }
  }
  if (!truthTotal) return { ok: false, reason: 'كل الإطارات فاضية من اللاعبين — التعليم مش مكتمل' };

  const playerRecall = matchedTotal / truthTotal;
  const precision = detectedTotal ? keptTotal / detectedTotal : null;
  const ballRecall = ballFrames ? ballHit / ballFrames : null;
  const gates = {
    playerRecall: opts.playerRecall ?? 0.8,
    precision: opts.precision ?? 0.8,
    ballRecall: opts.ballRecall ?? 0.6,
  };
  const fails = [];
  if (playerRecall < gates.playerRecall) fails.push(`استدعاء اللاعبين ${Math.round(playerRecall * 100)}% أقل من ${Math.round(gates.playerRecall * 100)}%`);
  if (precision != null && precision < gates.precision) fails.push(`دقة الكشف ${Math.round(precision * 100)}% أقل من ${Math.round(gates.precision * 100)}%`);
  if (ballRecall != null && ballRecall < gates.ballRecall) fails.push(`استدعاء الكرة ${Math.round(ballRecall * 100)}% أقل من ${Math.round(gates.ballRecall * 100)}%`);

  return {
    ok: true,
    frames: frames.length,
    framesWithoutPlayers: emptyTruth,
    truthPlayers: truthTotal,
    playerRecall: r3(playerRecall),
    precision: precision == null ? null : r3(precision),
    ballFrames,
    ballRecall: ballRecall == null ? null : r3(ballRecall),
    gates,
    pass: fails.length === 0,
    fails,
  };
}

export function groundTruthText(s) {
  if (!s || !s.ok) return `فحص الأرضية الحقيقة: ${s?.reason ?? 'مش متاح'}`;
  const pct = v => (v == null ? '—' : `${Math.round(v * 100)}%`);
  return `أرضية حقيقة على ${s.frames} إطار: استدعاء اللاعبين ${pct(s.playerRecall)}، دقة الكشف ${pct(s.precision)}، استدعاء الكرة ${pct(s.ballRecall)} — ${s.pass ? 'عدّت البوابات' : 'تحت البوابات: ' + s.fails.join('، ')}`;
}
