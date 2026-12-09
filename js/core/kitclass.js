// طقم الفريق مقابل طقم الحكم: تصنيف كل صندوق «شخص» من لون الجزء العلوي من جسمه.
//
// الفكرة: موديل COCO بيعرف «شخص»، ومش بيعرف مين لاعب ومين حكم. الحكم بيلبس طقم
// مختلف عن الفريقين (أسود غالبًا)، فلونه هو الفرق اللي نقدر نقيسه من البكسل.
//
// الحدود الحقيقية:
//  • الطقم بيتقري من الجزء العلوي بس (٢٢٪–٥٥٪ من ارتفاع الصندوق)، لأن ده مكان القميص.
//  • الحارس بيلبس لون مختلف برضه، فمش بنقول عليه «حكم» — بنقول «طقم مختلف» ويسيبه
//    للمستخدم يأكده. اللي بنسميه «حكم» هو الطقم الغامق (أسود/رمادي غامق) اللي بعيد
//    عن لوني الفريقين، وده اللي بيميز الحكم فعليًا.
//  • مفيش حكم متعرَّف عليه ≠ مفيش حكم في الملعب: ممكن يكون بره الكادر أو لابس لون
//    قريب من فريق. الشاشة بتقول كده صريح.

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

const isGrass = (r, g, b) => g > 60 && g > r * 1.12 && g > b * 1.12;

const dist = (a, b) => Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);

/**
 * طقم غامق ومحايد: أسود أو رمادي غامق جدًا — ده اللي بيلبسه الحكم في أغلب الماتشات.
 * الشرط التاني (فرق القنوات ≤ ٣٤) مهم: قميص أحمر غامق تحت إضاءة ضعيفة بيبقى «غامق»
 * كمان، بس مش محايد. من غيره كان أي لاعب في لقطة ليلية ممكن يتقال عليه حكم.
 */
export function isDarkKit(c) {
  if (!c) return false;
  const mx = Math.max(c.r, c.g, c.b), mn = Math.min(c.r, c.g, c.b);
  return mx <= 85 && mx - mn <= 34;
}

/**
 * لون الطقم من صندوق شخص في إطار RGBA.
 * بترجع وسيط القنوات على بكسل الجزء العلوي (بدون النجيلة)، لأن الوسيط بيقاوم
 * الأكمام والجلد والظل أكتر من المتوسط. `purity` = نسبة البكسل القريب من الوسيط.
 */
export function torsoColor(rgba, w, h, box, opts = {}) {
  const { top = 0.22, bottom = 0.55, left = 0.28, right = 0.72, minSamples = 12, tol = 55 } = opts;
  if (!rgba || !w || !h || !box) return null;
  const x0 = clamp(Math.round(box.x + box.w * left), 0, w - 1);
  const x1 = clamp(Math.round(box.x + box.w * right), 0, w);
  const y0 = clamp(Math.round(box.y + box.h * top), 0, h - 1);
  const y1 = clamp(Math.round(box.y + box.h * bottom), 0, h);
  if (x1 <= x0 || y1 <= y0) return null;

  const rs = [], gs = [], bs = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      if (isGrass(r, g, b)) continue;
      rs.push(r); gs.push(g); bs.push(b);
    }
  }
  const n = rs.length;
  if (n < minSamples) return null;
  const med = arr => { const s = arr.slice().sort((a, b) => a - b); return s[s.length >> 1]; };
  const out = { r: med(rs), g: med(gs), b: med(bs), samples: n };
  let near = 0;
  for (let k = 0; k < n; k++) {
    if (Math.abs(rs[k] - out.r) + Math.abs(gs[k] - out.g) + Math.abs(bs[k] - out.b) <= tol * 3) near++;
  }
  out.purity = Math.round((near / n) * 1000) / 1000;
  return out;
}

/**
 * تجميع ألوان الطقم في مركزين (٢-mean). لو المركزين قريبين من بعض
 * (المسافة < minSeparation = ١٠٠) بيرجع مركز واحد، لأن الفرق بينهم ساعتها إضاءة مش طقم:
 * طقمان حقيقيان (أحمر/أزرق) بيفرقوا ~٢٠٠، ونفس الطقم تحت إضاءة مختلفة بيفرق ٤٠–٨٠.
 */
export function clusterKits(colors, { maxIter = 12, minSeparation = 100 } = {}) {
  const pts = (colors ?? []).filter(c => c && Number.isFinite(c.r));
  if (!pts.length) return { centroids: [], separation: 0, collapsed: false };
  const meanOf = arr => ({
    r: arr.reduce((a, p) => a + p.r, 0) / arr.length,
    g: arr.reduce((a, p) => a + p.g, 0) / arr.length,
    b: arr.reduce((a, p) => a + p.b, 0) / arr.length,
    n: arr.length,
  });
  const all = meanOf(pts);
  if (pts.length < 4) return { centroids: [all], separation: 0, collapsed: true };

  // البداية: أبعد نقطة عن المتوسط، وبعدها أبعد نقطة عنها — بداية حتمية، مش عشوائية.
  let c1 = pts[0], d1 = -1;
  for (const p of pts) { const d = dist(p, all); if (d > d1) { d1 = d; c1 = p; } }
  let c2 = pts[0], d2 = -1;
  for (const p of pts) { const d = dist(p, c1); if (d > d2) { d2 = d; c2 = p; } }

  let A = [], B = [];
  for (let it = 0; it < maxIter; it++) {
    A = []; B = [];
    for (const p of pts) (dist(p, c1) <= dist(p, c2) ? A : B).push(p);
    if (!A.length || !B.length) return { centroids: [all], separation: 0, collapsed: true };
    const na = meanOf(A), nb = meanOf(B);
    const moved = dist(na, c1) + dist(nb, c2);
    c1 = na; c2 = nb;
    if (moved < 0.5) break;
  }
  const sep = dist(c1, c2);
  if (sep < minSeparation) return { centroids: [all], separation: Math.round(sep), collapsed: true };
  const cs = [c1, c2].map(c => ({ r: Math.round(c.r), g: Math.round(c.g), b: Math.round(c.b), n: c.n }));
  cs.sort((a, b) => b.n - a.n); // الفريق الأكبر عيّنةً بيبقى A
  return { centroids: cs, separation: Math.round(sep), collapsed: false };
}

/**
 * تصنيف شخص واحد: فريق A / فريق B / حكم / طقم مختلف / مش معروف.
 * `conf` مش زينة: بيطلع من هامش المسافة (بُعد أقرب فريق ناقص بُعد تاني فريق).
 */
export function classifyPerson(color, centroids, { teamTol = 85 } = {}) {
  if (!color || !centroids?.length) {
    return { role: 'unknown', conf: 0, nearest: null, dist: null, margin: null, reason: 'لون الطقم مش مقروء (صندوق صغير أو إضاءة ضعيفة)' };
  }
  const ds = centroids.map((c, i) => ({ i, d: dist(color, c) })).sort((a, b) => a.d - b.d);
  const best = ds[0];
  const second = ds[1] ?? null;
  const margin = second ? Math.round(second.d - best.d) : null;

  if (best.d <= teamTol) {
    const team = best.i === 0 ? 'teamA' : 'teamB';
    // الثقة: كل ما الفريق التاني أبعد، كل ما التصنيف أوضح.
    const conf = second ? clamp(0.5 + margin / 240, 0, 0.99) : 0.5;
    // حكم لابس لون قريب من لون فريق بيسقط جوه المدى ده. مش بنسميه حكم — قميص
    // لاعب في الضل بيبان غامق ومحايد برضه — بس بنعلّم عليه `nearRef` عشان الشاشة
    // تقول للمحلل إن فيه صندوق غامق محايد محسوب لاعب ومحتاج عينه. محدش بيتشال من العدد.
    const nearRef = isDarkKit(color) && best.d > teamTol * 0.5;
    return {
      role: team, conf: Math.round(conf * 100) / 100, nearest: best.i,
      dist: Math.round(best.d), margin, nearRef,
      reason: `طقم قريب من لون ${team === 'teamA' ? 'الفريق A' : 'الفريق B'} (فرق ${Math.round(best.d)})${nearRef ? ' — غامق ومحايد، ممكن يكون حكم' : ''}`,
    };
  }
  // بعيد عن الفريقين: إما حكم (طقم غامق) أو حارس بطقم مختلف.
  const far = Math.round(best.d);
  const conf = Math.round(clamp(0.45 + (far - teamTol) / 300, 0, 0.9) * 100) / 100;
  if (isDarkKit(color)) {
    return {
      role: 'referee', conf, nearest: null, dist: far, margin,
      reason: `طقم غامق بعيد عن لوني الفريقين (أقرب فرق ${far}) — ده شكل طقم حكم`,
    };
  }
  return {
    role: 'other-kit', conf, nearest: null, dist: far, margin,
    reason: `طقم مختلف عن الفريقين (أقرب فرق ${far}) — حارس أو حكم، محتاج تأكيد`,
  };
}

/**
 * تصنيف كشف كامل. `frames` لازم يكون فيها `kitColors` (ألوان صناديق الأشخاص
 * بنفس ترتيبها) و`det` = ١ للإطارات اللي اتعمل عليها الكشف.
 * بيحط `roles` على كل إطار، وبيرجع إحصاء الحكام واللاعبين.
 */
export function classifyDetection(frames, opts = {}) {
  const list = frames ?? [];
  const colors = [];
  for (const f of list) for (const c of (f.kitColors ?? [])) if (c) colors.push(c);
  const { centroids, separation, collapsed } = clusterKits(colors, opts);

  let refFrames = 0, refTotal = 0, playerTotal = 0, detFrames = 0, unknown = 0, other = 0;
  let nearRefTotal = 0, nearRefFrames = 0;
  const perFrame = [];
  for (const f of list) {
    if (!f.det) { perFrame.push(null); continue; }
    const cols = f.kitColors ?? [];
    const cls = cols.map(c => classifyPerson(c, centroids, opts));
    const roles = cls.map(r => r.role);
    const nearRef = cls.filter(r => r.nearRef).length;
    nearRefTotal += nearRef;
    if (nearRef) nearRefFrames++;
    const refs = roles.filter(r => r === 'referee').length;
    const players = roles.filter(r => r === 'teamA' || r === 'teamB').length;
    const oth = roles.filter(r => r === 'other-kit').length;
    const unk = roles.filter(r => r === 'unknown').length;
    detFrames++;
    refTotal += refs; playerTotal += players; other += oth; unknown += unk;
    if (refs) refFrames++;
    f.roles = roles;
    perFrame.push({ t: f.t, refs, players, other: oth, unknown: unk, nearRef });
  }
  return {
    centroids, separation: Math.round(separation), collapsed,
    perFrame,
    stats: {
      detFrames,
      colorsRead: colors.length,
      refereeBoxes: refTotal,
      refereeFrames: refFrames,
      avgReferees: detFrames ? Math.round((refTotal / detFrames) * 10) / 10 : 0,
      playerBoxes: playerTotal,
      avgPlayers: detFrames ? Math.round((playerTotal / detFrames) * 10) / 10 : 0,
      otherKitBoxes: other,
      unknownBoxes: unknown,
      nearRefBoxes: nearRefTotal,
      nearRefFrames,
      teams: centroids.length,
    },
  };
}
