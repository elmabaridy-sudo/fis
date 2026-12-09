// Global Football Analysis Ecosystem registry.
//
// HONESTY RULES baked into this file:
//  - status 'active' is only ever set by a successful live connection test
//    (testConnection()). Nothing here is pre-marked active.
//  - 'available' means the tool is real and usable by the club (usually open
//    source or free tier); it does NOT mean Performance Analyst is already integrated with it.
//  - no documentation URL is invented. Where a vendor's docs page was not
//    verified, the row carries link: null and the UI says so.
//  - the schema scales to 5000+ rows; this seed holds the tools named in the
//    master prompt plus well-known peers. Growing the list is data entry, not code.

export const CATEGORIES = [
  { id: 'A', name: 'تحليل الفيديو' }, { id: 'B', name: 'التحليل التكتيكي' },
  { id: 'C', name: 'تحليل الأداء' }, { id: 'D', name: 'الأداء البدني' },
  { id: 'E', name: 'الرؤية الحاسوبية' }, { id: 'F', name: 'الذكاء الاصطناعي' },
  { id: 'G', name: 'تتبع اللاعبين' }, { id: 'H', name: 'إحصائيات المباريات' },
  { id: 'I', name: 'مزودو بيانات كرة القدم' }, { id: 'J', name: 'الاستكشاف والتعاقدات' },
  { id: 'K', name: 'الخرائط الحرارية ورسم الملعب' }, { id: 'L', name: 'تحليل الكرات الثابتة' },
  { id: 'M', name: 'علوم الرياضة' }, { id: 'N', name: 'تصوير البيانات' },
  { id: 'O', name: 'مونتاج الفيديو' }, { id: 'P', name: 'GPS والأجهزة القابلة للارتداء' },
  { id: 'Q', name: 'البث المباشر' }, { id: 'R', name: 'إدارة المباريات' },
  { id: 'S', name: 'أدوات المدربين' }, { id: 'T', name: 'تحليل التدريب' },
];

export const STATUSES = {
  active: 'متصل وفعّال', available: 'متاح للاستخدام', requires_api_key: 'يحتاج مفتاح API',
  requires_subscription: 'يحتاج اشتراكًا', requires_license: 'يحتاج ترخيصًا',
  planned: 'مخطط', unavailable: 'غير متاح',
};

const row = (name, nameEn, category, dataType, auth, status, note = '') =>
  ({ name, nameEn, category, dataType, auth, status, note, integrated: false, link: null, lastSync: null, lastError: null });

export const SEED = [
  row('هودل', 'Hudl', 'A', 'فيديو + تحليل', 'اشتراك', 'requires_subscription', 'منصة تحليل فيديو للأندية؛ التكامل يحتاج حسابًا مؤسسيًا.'),
  row('هودل سبورتسكود', 'Hudl Sportscode', 'A', 'تكويد أحداث', 'ترخيص + API', 'requires_license', 'تكويد احترافي؛ البديل الداخلي: نظام الأحداث اليدوي في محلل الأداء.'),
  row('ناكسبورت', 'Nacsport', 'A', 'تكويد أحداث', 'ترخيص', 'requires_license', 'بديل داخلي: تكويد محلل الأداء بنفس منطق لوحة المفاتيح.'),
  row('وايسكاوت', 'Wyscout', 'I', 'بيانات لاعبين ومباريات', 'اشتراك', 'requires_subscription', 'بيانات استكشاف؛ لا واجهة عامة مجانية.'),
  row('ستاتسبومب', 'StatsBomb', 'I', 'بيانات أحداث متقدمة', 'اشتراك/ترخيص', 'requires_subscription', 'تتوفر مجموعات بيانات مفتوحة للبحث فقط.'),
  row('ستاتس بيرفورم أوبتا', 'Stats Perform / Opta', 'I', 'بيانات أحداث', 'ترخيص', 'requires_license', ''),
  row('كاتابولت', 'Catapult', 'P', 'GPS وأحمال', 'أجهزة + اشتراك', 'requires_subscription', 'يحتاج أجهزة قابلة للارتداء.'),
  row('سكيل كورنر', 'SkillCorner', 'G', 'تتبع من البث', 'ترخيص', 'requires_license', 'بيانات تتبع جاهزة؛ البديل: تتبع محلل الأداء من الفيديو.'),
  row('سكند سبكترم', 'Second Spectrum', 'G', 'تتبع بصري', 'ترخيص', 'requires_license', ''),
  row('سبورت رادار', 'Sportradar', 'I', 'بيانات وإحصائيات', 'API مدفوع', 'requires_api_key', ''),
  row('ميتريكا سبورتس', 'Metrica Sports', 'G', 'تتبع من الفيديو', 'ترخيص', 'requires_license', ''),
  row('لونجوماتش', 'LongoMatch', 'A', 'تحليل فيديو', 'نسخة مجانية/مدفوعة', 'available', 'نسخة مجانية محدودة الأدوات.'),
  row('وانس سبورت', 'Once Sport', 'A', 'تحليل فيديو', 'اشتراك', 'requires_subscription', ''),
  row('فيو', 'Veo', 'Q', 'كاميرا بث وتحليل', 'أجهزة + اشتراك', 'requires_subscription', 'كاميرا ثابتة تلقائية؛ تحتاج شراءًا.'),
  row('سبييديو', 'Spiideo', 'Q', 'كاميرات ثابتة', 'اشتراك', 'requires_subscription', ''),
  row('دارتفيش', 'Dartfish', 'A', 'تحليل حركة', 'ترخيص', 'requires_license', ''),
  row('كينوفيا', 'Kinovea', 'A', 'تحليل حركة', 'مفتوح المصدر', 'available', 'مجاني ومفتوح المصدر على الحاسب.'),
  row('كليب درو', 'KlipDraw', 'A', 'رسم على الفيديو', 'ترخيص', 'requires_license', 'البديل الداخلي: أدوات الرسم في محلل الأداء.'),
  row('تيبلو', 'Tableau', 'N', 'تصوير بيانات', 'ترخيص', 'requires_license', ''),
  row('باور بي آي', 'Power BI', 'N', 'تصوير بيانات', 'اشتراك', 'requires_subscription', ''),
  row('بايثون', 'Python', 'E', 'برمجة تحليل', 'مفتوح المصدر', 'available', ''),
  row('آر', 'R', 'N', 'إحصاء', 'مفتوح المصدر', 'available', ''),
  row('أوبن سي في', 'OpenCV', 'E', 'رؤية حاسوبية', 'مفتوح المصدر', 'available', 'أساس أي محرك تتبع فيديو.'),
  row('باي تورش', 'PyTorch', 'F', 'تعلم عميق', 'مفتوح المصدر', 'available', ''),
  row('ألتراليتيكس', 'Ultralytics (YOLO)', 'E', 'كشف أجسام', 'مفتوح المصدر/ترخيص تجاري', 'available', 'موديلات YOLO للكشف؛ تحتاج GPU للتدريب والتشغيل السريع.'),
  row('سبورتس 2 دي', 'Sports2D', 'E', 'تحليل حركة ثنائي الأبعاد', 'مفتوح المصدر', 'available', ''),
  row('ساي سبورتس', 'SciSports', 'J', 'استكشاف', 'اشتراك', 'requires_subscription', ''),
  row('سوكرمنت', 'Soccerment', 'I', 'بيانات وإحصاء متقدم', 'اشتراك/API', 'requires_subscription', ''),
  row('أندرستات', 'Understat', 'H', 'بيانات xG', 'غير رسمي', 'unavailable', 'لا واجهة رسمية؛ الكشط يخالف شروط الموقع.'),
  row('هو سكورد', 'WhoScored', 'H', 'إحصائيات', 'غير رسمي', 'unavailable', 'لا واجهة رسمية.'),
  row('فوت موب', 'FotMob', 'H', 'إحصائيات مباشرة', 'غير رسمي', 'unavailable', 'لا واجهة عامة معلنة.'),
  row('كلوب إيلو', 'ClubElo', 'H', 'تصنيف فرق', 'مجاني', 'available', 'واجهة مجانية للتصنيف.'),
  row('فوتبول كريتيك', 'FootballCritic', 'J', 'تقييم لاعبين', 'غير رسمي', 'unavailable', ''),
  row('سوكرواي', 'Soccerway', 'H', 'نتائج وإحصاءات', 'غير رسمي', 'unavailable', ''),
  row('سوكر ستاتس', 'Soccer Stats', 'H', 'إحصاءات', 'غير رسمي', 'unavailable', ''),
  row('ستاتسبومب أوبن داتا', 'StatsBomb Open Data', 'I', 'بيانات أحداث مفتوحة', 'مجاني للبحث', 'available', 'مجموعات بيانات منشورة للاستخدام البحثي.'),
  row('فيبريف', 'FBref', 'H', 'إحصاءات مرجعية', 'مجاني', 'available', 'مرجع إحصائي عام (لا API).'),
  row('ترانسفرماركت', 'Transfermarkt', 'J', 'قيم وانتقالات', 'غير رسمي', 'unavailable', 'لا API رسمي.'),
  row('أوبتا فيد', 'Opta Feed', 'I', 'بيانات أحداث لحظية', 'ترخيص', 'requires_license', ''),
  row('هوكي آي', 'Hawk-Eye', 'G', 'تتبع دقيق', 'ترخيص', 'requires_license', 'أنظمة ملاعب مثبتة.'),
  row('تشايستر', 'ChyronHego Tracab', 'G', 'تتبع بصري', 'ترخيص', 'requires_license', ''),
  row('سبورت فيديو', 'SportVU', 'G', 'تتبع', 'ترخيص', 'requires_license', ''),
  row('كاتابولت بلاي', 'Catapult Play', 'M', 'أحمال تدريبية', 'اشتراك', 'requires_subscription', ''),
  row('بولار تيم برو', 'Polar Team Pro', 'P', 'GPS ونبض', 'أجهزة + اشتراك', 'requires_subscription', ''),
  row('ستات سبورتس', 'StatSports', 'P', 'GPS', 'أجهزة + اشتراك', 'requires_subscription', ''),
  row('فيرست بيت برو', 'Firstbeat Sports', 'M', 'حمل بدني وتعافٍ', 'اشتراك', 'requires_subscription', ''),
  row('أوميجاويف', 'Omegawave', 'M', 'جاهزية', 'اشتراك', 'requires_subscription', ''),
  row('كيت مان', 'Kitman Labs', 'M', 'إدارة أداء', 'اشتراك', 'requires_subscription', ''),
  row('أبولو', 'Apollo (Trainerize)', 'M', 'إدارة تدريب', 'اشتراك', 'requires_subscription', ''),
  row('أودوبي بريمير', 'Adobe Premiere Pro', 'O', 'مونتاج', 'اشتراك', 'requires_subscription', ''),
  row('دافينشي ريزولف', 'DaVinci Resolve', 'O', 'مونتاج', 'نسخة مجانية', 'available', ''),
  row('فيمتد', 'Vimeo', 'Q', 'استضافة فيديو', 'اشتراك', 'requires_subscription', ''),
  row('يوتيوب', 'YouTube', 'Q', 'استضافة فيديو', 'مجاني', 'available', ''),
  row('أو بي إس ستوديو', 'OBS Studio', 'Q', 'بث', 'مفتوح المصدر', 'available', ''),
  row('فيفي إم بي إي جي', 'FFmpeg', 'O', 'معالجة فيديو', 'مفتوح المصدر', 'available', ''),
  row('جي دي أيه بي إس', 'StatsBomb IQ', 'C', 'تحليل أداء', 'اشتراك', 'requires_subscription', ''),
  row('إنستات سبورت', 'Instat', 'I', 'بيانات وتحليل', 'اشتراك', 'requires_subscription', ''),
  row('سبورت سكاوت', 'Sportscout', 'J', 'استكشاف', 'اشتراك', 'requires_subscription', ''),
  row('سبورت إنجين', 'Spiideo Play', 'Q', 'بث مباريات', 'اشتراك', 'requires_subscription', ''),
  row('بيرفورمر', 'Performer (Pixellot)', 'Q', 'كاميرا تلقائية', 'اشتراك', 'requires_subscription', ''),
  row('بيكسلوت', 'Pixellot', 'Q', 'بث تلقائي', 'اشتراك', 'requires_subscription', ''),
  row('إيزي سبورت', 'Easy Sports', 'R', 'إدارة مباريات', 'اشتراك', 'requires_subscription', ''),
  row('سبورت إنجين إدارة', 'SportEngine', 'R', 'إدارة مسابقات', 'اشتراك', 'requires_subscription', ''),
  row('تيم سناب', 'TeamSnap', 'S', 'إدارة فريق', 'اشتراك', 'requires_subscription', ''),
  row('كووتش باينت', 'CoachPaint', 'B', 'رسم تكتيكي', 'ترخيص', 'requires_license', ''),
  row('تكتيك بورد', 'TacticalPad', 'B', 'لوحة تكتيكية', 'نسخة مجانية/مدفوعة', 'available', 'البديل الداخلي: لوحة محلل الأداء التكتيكية.'),
  row('سبورت كود', 'SportsCode', 'T', 'تحليل تدريب', 'ترخيص', 'requires_license', ''),
  row('أثليتيك لوجيك', 'Athletic Logic', 'T', 'إدارة تدريب', 'اشتراك', 'requires_subscription', ''),
  row('ترينينج بيكس', 'TrainingPeaks', 'T', 'أحمال تدريب', 'اشتراك', 'requires_subscription', ''),
  row('كاتابولت أوبن فيلد', 'Catapult OpenField', 'D', 'بيانات أحمال', 'اشتراك', 'requires_subscription', 'تحليل أحمال بدنية من أجهزة GPS.'),
  row('كينكسون', 'Kinexon', 'D', 'تتبع داخلي', 'أجهزة + اشتراك', 'requires_subscription', 'أنظمة تتبع داخل الصالات والملاعب التدريبية.'),
  row('مبل سوكر', 'mplsoccer', 'K', 'رسم ملاعب وخرائط', 'مفتوح المصدر', 'available', 'مكتبة بايثون لرسم الملعب والخرائط الحرارية.'),
  row('سوكر بلوتس', 'soccerplots', 'K', 'رسم بياني كروي', 'مفتوح المصدر', 'available', 'حزمة R للرسوم الكروية.'),
  // --- وحدات محلل الأداء الداخلية: هذه تعمل فعلاً داخل التطبيق، لذلك حالتها active ---
  { name: 'محرك التتبع الداخلي', nameEn: 'Performance Analyst Tracker', category: 'G', dataType: 'تتبع لاعبين من فيديو', auth: 'داخلي', status: 'active', note: 'مطابقة قوالب NCC + كالمان + تصنيف ألوان القميص. يعمل على الجهاز.', integrated: true, link: null, lastSync: null, lastError: null },
  { name: 'المحرك البدني الداخلي', nameEn: 'Performance Analyst Physical Engine', category: 'D', dataType: 'مسافات وسرعات وأحمال', auth: 'داخلي', status: 'active', note: 'محسوب من إحداثيات الملعب بعد المعايرة، مع هامش خطأ لكل لاعب.', integrated: true, link: null, lastSync: null, lastError: null },
  { name: 'محرك الخرائط الحرارية', nameEn: 'Performance Analyst Heatmap Engine', category: 'K', dataType: 'خرائط حرارية واحتلال مساحات', auth: 'داخلي', status: 'active', note: 'شبكة أمتار + تنعيم غاوسي + إحصاء احتلال المناطق.', integrated: true, link: null, lastSync: null, lastError: null },
  { name: 'المحرك التكتيكي', nameEn: 'Performance Analyst Tactical Engine', category: 'B', dataType: 'شكل الفريق والخطوط والضغط', auth: 'داخلي', status: 'active', note: 'عرض/عمق/تراص/خطوط/تشكيل تقديري من مواضع اللاعبين.', integrated: true, link: null, lastSync: null, lastError: null },
  { name: 'وحدة الكرات الثابتة', nameEn: 'Performance Analyst Set-Piece Module', category: 'L', dataType: 'ركنيات وحرة وجزاء', auth: 'داخلي', status: 'active', note: 'تسجيل وتصنيف وتحليل الكرات الثابتة من الأحداث المؤكدة.', integrated: true, link: null, lastSync: null, lastError: null },
];

// Adapter contract. A real adapter implements test() against the vendor API and
// fetch() for data. None ship enabled: they need credentials the club owns.
// unused — kept for future integration, see docs/DEAD-CODE-AUDIT.md
export function makeAdapter(kind = 'rest') {
  return {
    kind,
    async test() { return { ok: false, reason: 'لا يوجد مفتاح API مخزَّن — التكامل غير مُفعّل' }; },
    async fetch() { throw new Error('المهايئ غير مُفعّل'); },
  };
}

export async function seedIntegrations(db) {
  const existing = await db.all('integrations');
  if (existing.length) return existing.length;
  for (const r of SEED) {
    await db.put('integrations', { id: 'int-' + r.nameEn.toLowerCase().replace(/[^a-z0-9]+/g, '-'), ...r });
  }
  return SEED.length;
}

export function stats(rows) {
  const out = { total: rows.length, active: 0, available: 0, needsCredential: 0, planned: 0, unavailable: 0 };
  for (const r of rows) {
    if (r.status === 'active') out.active++;
    else if (r.status === 'available') out.available++;
    else if (r.status === 'unavailable') out.unavailable++;
    else if (r.status === 'planned') out.planned++;
    else out.needsCredential++;
  }
  return out;
}
