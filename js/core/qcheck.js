// Video quality check: can this clip be analysed at all?
//
// This is a coverage check, not an accuracy check. It runs the real detector on
// a handful of frames and reports what the model actually found: how many
// players per frame and in how many frames the ball appeared. Accuracy (how
// close the tracked metres are to the truth) can only come from labelled
// ground truth, so it is never claimed here.
//
// The thresholds are stated with the verdict so nobody has to guess why a clip
// was called weak.

export const QCHECK = {
  fullSquad: 20,        // a full outfield set on screen is 20+; 22 with keepers
  goodPersons: 12,      // enough players on screen to analyse a shape
  weakPersons: 6,       // below this the wide shot is simply too small
  goodBall: 0.6,        // the ball must be found in most sampled frames
  someBall: 0.25,
};

const r1 = v => Math.round(v * 10) / 10;

// samples: [{t, persons, ball}] from running the detector on spread frames.
export function qualityFromSamples(samples, opts = {}) {
  const list = (samples ?? []).filter(s => s && Number.isFinite(s.persons));
  if (!list.length) return { ok: false, reason: 'مفيش إطارات اتفحصت' };
  const counts = list.map(s => s.persons);
  const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
  const min = Math.min(...counts);
  const max = Math.max(...counts);
  const ballFrames = list.filter(s => s.ball).length;
  const ballRate = ballFrames / list.length;
  const ms = list.map(s => s.ms).filter(Number.isFinite);
  const msPerFrame = ms.length ? ms.reduce((a, b) => a + b, 0) / ms.length : null;

  const reasons = [];
  let verdict = 'good';
  if (mean < (opts.weakPersons ?? QCHECK.weakPersons)) {
    verdict = 'weak';
    reasons.push(`الكشف لقى ${r1(mean)} لاعب في الإطار في المتوسط (المطلوب ${opts.goodPersons ?? QCHECK.goodPersons} على الأقل) — اللقطة واسعة أو اللاعبين صغار في الكادر`);
  } else if (mean < (opts.goodPersons ?? QCHECK.goodPersons)) {
    verdict = 'partial';
    reasons.push(`الكشف لقى ${r1(mean)} لاعب في الإطار في المتوسط — أقل من ${opts.goodPersons ?? QCHECK.goodPersons}، التحليل هيكون ناقص`);
  }
  if (ballRate < (opts.someBall ?? QCHECK.someBall)) {
    verdict = 'weak';
    reasons.push(`الكرة ظهرت في ${ballFrames} من ${list.length} إطار (${Math.round(ballRate * 100)}%) — مش كفاية لتتبع الكرة`);
  } else if (ballRate < (opts.goodBall ?? QCHECK.goodBall) && verdict !== 'weak') {
    verdict = 'partial';
    reasons.push(`الكرة ظهرت في ${ballFrames} من ${list.length} إطار (${Math.round(ballRate * 100)}%) — تتبع الكرة هيكون متقطّع`);
  }

  // What the person holding the phone can actually change. A reason without a
  // fix is a complaint; these are the two levers that move the numbers.
  const advice = [];
  if (mean < (opts.goodPersons ?? QCHECK.goodPersons)) {
    advice.push('قرّب الكاميرا أو زوّم: اللاعبين لازم يبقوا أكبر في الكادر، وده بييجي من كاميرا ثابتة عالية أو زوم أقرب');
  }
  if (ballRate < (opts.someBall ?? QCHECK.someBall)) {
    advice.push('الكرة مش باينة: من غير كرة متتبعة مفيش تمريرات ولا تسديدات ولا كرات ثابتة — صوّر أقرب للكرة أو بكاميرا أقرب');
  }

  return {
    ok: true,
    verdict,
    usable: verdict !== 'weak',
    advice,
    persons: { mean: r1(mean), min, max },
    ball: { frames: ballFrames, total: list.length, rate: Math.round(ballRate * 100) / 100 },
    msPerFrame: msPerFrame == null ? null : Math.round(msPerFrame),
    reasons,
    note: 'ده فحص تغطية مش دقة: بيقول الكشف شاف إيه، مش إزاي المواضع قريبة من الحقيقة. الدقة محتاجة أرضية حقيقة معلَّمة بإيد.',
  };
}

// What the coach reads on screen.
export function qualityText(q) {
  if (!q || !q.ok) return 'فحص جودة الفيديو: مش اتعمل';
  const head = q.verdict === 'good' ? 'الفيديو مناسب للتحليل'
    : q.verdict === 'partial' ? 'الفيديو ينفع جزئيًا'
      : 'الفيديو مش مناسب للتحليل الآلي';
  const parts = [
    `لاعبين في الإطار: ${q.persons.mean} في المتوسط (أقل ${q.persons.min}، أقصى ${q.persons.max})`,
    `الكرة: ظهرت في ${q.ball.frames} من ${q.ball.total} إطار`,
  ];
  if (q.msPerFrame) parts.push(`${q.msPerFrame} مللي/إطار على الجهاز ده`);
  const fix = q.advice?.length ? ` اللي تعمله: ${q.advice.join(' · ')}.` : '';
  return `${head} — ${parts.join('، ')}.${q.reasons.length ? ' ' + q.reasons.join('. ') + '.' : ''}${fix} ${q.note}`;
}
