// Expected goals (xG): a shot's chance of being a goal, estimated from where it
// was taken. This is an estimate, never a measurement, and the screen says so.
//
// Model: logistic regression written here, fitted on open data.
//   Data: StatsBomb open data events, 167 matches, 4097 shots, 493 goals (12.03%).
//         World Cup 2022 + Euro 2020 + Women's World Cup 2019.
//   Features: distance to the goal centre and the angle the shot subtends at the
//         goal (both in StatsBomb's 120x80 pitch units), plus a header flag when
//         the caller knows it.
//   Fitting: IRLS (Newton) with a small L2 penalty, evaluated by 5-fold
//         cross-validation grouped by match so no match sits in train and test.
//
// Measured on those shots:
//   distance + angle          AUC 0.7567  log-loss 0.3237
//   distance + angle + header AUC 0.7914  log-loss 0.3098
//   distance only             AUC 0.7461  log-loss 0.3261
//   StatsBomb's own xG        AUC 0.8436  log-loss 0.2709
// So this model carries most of the signal but is not as sharp as StatsBomb's,
// which also uses the positions of the defenders and keeper. The gap is stated
// on screen instead of hidden.

export const XG_MODEL = {
  version: '1.0',
  source: 'StatsBomb open data (WC2022, Euro2020, WWC2019)',
  shots: 4097,
  goals: 493,
  rate: 0.1203,
  // [bias, distance (yards), angle (degrees)] and the header variant.
  base: [-1.26403, -0.08533, 0.01875],
  head: [-0.78715, -0.11084, 0.02514, -1.49814],
  aucBase: 0.7567,
  aucHead: 0.7914,
  aucStatsBomb: 0.8436,
};

// Event types that count as a shot. Penalties are excluded on purpose: a
// penalty's conversion is a different question from open-play shot quality.
export const SHOT_TYPES = new Set(['shot', 'shot_on', 'goal']);

const GOAL_X = 120, GOAL_Y = 40, POST_LO = 36, POST_HI = 44;

// Angle the shot subtends at the goal, in degrees, in StatsBomb units.
export function shotAngle(sx, sy) {
  const ax = GOAL_X - sx, ay = POST_LO - sy;
  const bx = GOAL_X - sx, by = POST_HI - sy;
  const na = Math.hypot(ax, ay), nb = Math.hypot(bx, by);
  if (na < 1e-6 || nb < 1e-6) return 180;
  const c = (ax * bx + ay * by) / (na * nb);
  return (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
}

/**
 * xG for a shot at pitch position (x, y) in metres on a 105x68 pitch, attacking
 * towards x = 105. Returns { p, dist, angle, header } with p in [0, 1].
 */
export function shotXg({ x, y, header = false, dims = { length: 105, width: 68 } } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const L = dims.length || 105, W = dims.width || 68;
  // Metres on the app's pitch -> StatsBomb's 120x80 yards.
  const sx = (x / L) * GOAL_X, sy = (y / W) * (POST_HI + POST_LO);
  const dist = Math.hypot(GOAL_X - sx, GOAL_Y - sy);
  const angle = shotAngle(sx, sy);
  const c = header ? XG_MODEL.head : XG_MODEL.base;
  const z = c[0] + c[1] * dist + c[2] * angle + (header ? c[3] : 0);
  const p = 1 / (1 + Math.exp(-z));
  return { p, dist, angle, header };
}

// The sentence that has to sit next to any xG number on screen.
export function xgNote() {
  return `xG تقدير من مكان التسديدة (مسافة وزاوية)، مش قياس. الموديل: انحدار لوجستي على ${XG_MODEL.shots} تسديدة `
    + `من بيانات StatsBomb المفتوحة (${XG_MODEL.goals} هدف). دقته AUC ${XG_MODEL.aucBase.toFixed(3)} `
    + `(${XG_MODEL.aucHead.toFixed(3)} لو عرفنا إنها رأسية)، مقابل ${XG_MODEL.aucStatsBomb.toFixed(3)} لموديل StatsBomb نفسه.`;
}

// Total xG for a set of positioned shots.
export function xgTotal(shots) {
  let total = 0, n = 0, missing = 0;
  for (const s of shots || []) {
    const r = shotXg({ x: s.x, y: s.y, header: !!s.header });
    if (!r) { missing++; continue; }
    total += r.p; n++;
  }
  return { total, shots: n, missing };
}
