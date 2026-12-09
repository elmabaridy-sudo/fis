// Load estimate from distance and body weight. Every number here is computed
// from the measured distance bands; without a weight there is no number, only
// a reason. Formulas are printed on screen next to the result.
const r2 = v => Math.round(v * 100) / 100;

export const ZONE_WEIGHT = { walk: 1, jog: 2, run: 3, hsr: 4, sprint: 5 };
// Mid speed of each band in m/s, used only to turn metres into minutes.
const BAND_MID = { walk: 1.0, jog: 2.5, run: 5.0, hsr: 7.5, sprint: 9.0 };
export const KCAL_PER_KG_KM = 1.036;

export function loadEstimate({ distanceByBand, weightKg, age = null } = {}) {
  const bands = distanceByBand ?? {};
  const dist = Object.values(bands).reduce((s, v) => s + (Number(v) || 0), 0);
  if (!(dist > 0)) return { ok: false, reason: 'مفيش مسافة محسوبة — لازم تتبع ومعايرة الأول.' };
  if (!(weightKg > 20 && weightKg < 250)) {
    return { ok: false, needs: 'weightKg', reason: 'ادخل الوزن في الإعدادات — من غير الوزن الحمل مجرد مسافة.' };
  }
  const mins = {};
  let tl = 0, totalMin = 0;
  for (const b of Object.keys(ZONE_WEIGHT)) {
    const m = (Number(bands[b]) || 0) / BAND_MID[b] / 60;
    mins[b] = r2(m);
    totalMin += m;
    tl += m * ZONE_WEIGHT[b];
  }
  const scale = weightKg / 75;
  const kcal = KCAL_PER_KG_KM * weightKg * (dist / 1000);
  return {
    ok: true,
    minutes: r2(totalMin),
    kcal: Math.round(kcal),
    tl: Math.round(tl * scale * 10) / 10,
    tlRaw: Math.round(tl * 10) / 10,
    perMin: totalMin > 0 ? Math.round((tl * scale / totalMin) * 100) / 100 : 0,
    weightKg, age: age ?? null, mins,
    note: 'تقدير: كالوري = 1.036 × الوزن × المسافة بالكيلومتر. مؤشر الحمل = مجموع (دقائق النطاق × وزنه من ١ لـ٥) × (الوزن/75).',
  };
}

// Which stored video record is the match's video?
// A row is only usable when its Blob survived storage. A record that kept the name and
// lost the bytes used to win the pick, so the video screen showed a file name and a saved
// calibration over a video that could not play, and the tracking button did nothing.
// The first row that still has a Blob wins; if none does, the caller gets the first row
// back with `missingBlob` set so it can say so instead of looking ready.
export function selectVideo(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const hasBlob = r => r && (typeof Blob === 'undefined' || r.blob instanceof Blob) && r.blob;
  const ok = rows.find(hasBlob);
  return ok ?? { ...rows[0], missingBlob: true };
}
