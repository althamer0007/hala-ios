const crypto = require('crypto');
const db = require('./db');
const i18n = require('./i18n');

const SESSION_DAYS = 14;
const COOKIE = 'mhs';
const isProd = process.env.NODE_ENV === 'production';

function newId() { return crypto.randomBytes(32).toString('base64url'); }

async function createSession(userId = null, data = {}) {
  const id = newId();
  (await db.prepare('INSERT INTO sessions(id,user_id,csrf,data,expires_at) VALUES(?,?,?,?,?)')
    .run(id, userId, newId(), JSON.stringify(data), Date.now() + SESSION_DAYS * 864e5));
  return (await db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
}

function setCookie(res, id) {
  res.cookie(COOKIE, id, { httpOnly: true, sameSite: 'lax', secure: isProd, maxAge: SESSION_DAYS * 864e5, path: '/' });
}

// جلسات مخزنة في قاعدة البيانات
async function sessionMiddleware(req, res, next) {
  let s = null;
  const sid = req.cookies[COOKIE];
  if (sid) {
    s = (await db.prepare('SELECT * FROM sessions WHERE id=?').get(sid));
    if (s && s.expires_at < Date.now()) { (await db.prepare('DELETE FROM sessions WHERE id=?').run(sid)); s = null; }
  }
  if (!s) { s = await createSession(); setCookie(res, s.id); }
  if (Math.random() < 0.01) db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()).catch(() => {});
  s.data = JSON.parse(s.data || '{}');
  req.session = s;
  // تُحفظ الجلسة قبل إرسال الاستجابة (ضروري في البيئة السحابية)
  let dirty = false;
  req.sessionSet = (key, val) => {
    if (val === undefined) delete s.data[key]; else s.data[key] = val;
    dirty = true;
  };
  req.saveSession = async () => {
    if (!dirty || req.session !== s || s._dead) return;
    dirty = false;
    await db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(s.data), s.id);
  };
  const end = res.end;
  res.end = function (...args) {
    if (!dirty) return end.apply(res, args);
    req.saveSession().catch((e) => console.error('session save', e)).finally(() => end.apply(res, args));
    return res;
  };
  req.flash = (type, msg) => {
    const f = s.data._flash || [];
    f.push({ type, msg });
    req.sessionSet('_flash', f);
  };
  req.user = null;
  if (s.user_id) {
    const u = (await db.prepare('SELECT id,name,email,role,avatar,phone,status,created_at FROM users WHERE id=?').get(s.user_id));
    if (u && u.status === 'active') req.user = u;
  }
  next();
}

async function login(req, res, userId, extra = {}) {
  // منع تثبيت الجلسة: إنشاء جلسة جديدة مع نقل السلة
  const data = { cart: req.session.data.cart || [], ...extra };
  req.session._dead = true;
  await db.prepare('DELETE FROM sessions WHERE id=?').run(req.session.id);
  const s = await createSession(userId, data);
  setCookie(res, s.id);
}

async function logout(req, res) {
  req.session._dead = true;
  (await db.prepare('DELETE FROM sessions WHERE id=?').run(req.session.id));
  res.clearCookie(COOKIE, { path: '/' });
}

// حماية CSRF
function verifyCsrf(req, res, next) {
  const token = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (!token || !crypto.timingSafeEqual(Buffer.from(String(token)), Buffer.from(req.session.csrf)) ) {
    return res.status(403).render('error', { title: 'خطأ أمان', message: 'انتهت صلاحية النموذج. أعد تحميل الصفحة وحاول مرة أخرى.' });
  }
  next();
}
function csrfMiddleware(req, res, next) {
  if (req.method !== 'POST') return next();
  if (req.path.startsWith('/webhooks/')) return next();
  if ((req.get('content-type') || '').startsWith('multipart/form-data')) return next(); // يُتحقق بعد multer
  try { return verifyCsrf(req, res, next); } catch { return res.status(403).send('CSRF'); }
}
function safeVerify(req, res, next) {
  try { verifyCsrf(req, res, next); } catch { res.status(403).send('CSRF'); }
}

// الصلاحيات
function requireAuth(req, res, next) {
  if (!req.user) {
    req.flash('info', 'سجّل دخولك أولاً للمتابعة');
    return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  }
  next();
}
function requireRole(...roles) {
  return async (req, res, next) => {
    if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
    if (!roles.includes(req.user.role)) return res.status(404).render('error', { title: 'الصفحة غير موجودة', message: 'الصفحة التي تبحث عنها غير موجودة.' });
    next();
  };
}

// الاشتراك والوصول
async function activeSubscription(userId) {
  if (!userId) return null;
  return (await db.prepare(`SELECT s.*, p.name plan_name, p.code plan_code FROM subscriptions s JOIN plans p ON p.id=s.plan_id
    WHERE s.user_id=? AND s.status IN ('active','cancelled') AND s.ends_at > now_txt() ORDER BY s.ends_at DESC LIMIT 1`).get(userId));
}

async function instructorOf(user) {
  if (!user || user.role !== 'instructor') return null;
  return (await db.prepare('SELECT * FROM instructors WHERE user_id=?').get(user.id));
}

async function canEditCourse(user, course) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const ins = await instructorOf(user);
  return !!(ins && course.instructor_id === ins.id);
}

async function courseAccess(user, course) {
  if (!user) return { ok: false };
  if (await canEditCourse(user, course)) return { ok: true, via: 'staff' };
  const en = (await db.prepare('SELECT * FROM enrollments WHERE user_id=? AND course_id=?').get(user.id, course.id));
  if (en && en.source !== 'subscription') return { ok: true, via: 'purchase', enrollment: en };
  if (course.in_subscription) {
    const sub = await activeSubscription(user.id);
    if (sub) return { ok: true, via: 'subscription', enrollment: en, sub };
  }
  return { ok: false, enrollment: en };
}

// إحصاءات الدورة (حقيقية من قاعدة البيانات)
const courseSelect = `SELECT c.*, cat.name_ar cat_name, cat.name_en cat_name_en, cat.slug cat_slug, cat.color cat_color, cat.sort cat_sort, i.name instructor_name, i.is_demo instructor_demo,
  (SELECT COUNT(*) FROM lessons l WHERE l.course_id=c.id) lessons_count,
  (SELECT COALESCE(SUM(duration_sec),0) FROM lessons l WHERE l.course_id=c.id) total_sec,
  (SELECT ROUND(AVG(rating)::numeric,1) FROM reviews r WHERE r.course_id=c.id AND r.status='visible') rating,
  (SELECT COUNT(*) FROM reviews r WHERE r.course_id=c.id AND r.status='visible') reviews_count,
  (SELECT COUNT(*) FROM enrollments e WHERE e.course_id=c.id) students,
  (SELECT COUNT(*) FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE oi.item_type='course' AND oi.item_id=c.id AND o.status='paid') sales
  FROM courses c LEFT JOIN categories cat ON cat.id=c.category_id LEFT JOIN instructors i ON i.id=c.instructor_id`;

async function getCourse(where, ...params) {
  return (await db.prepare(`${courseSelect} WHERE ${where}`).get(...params));
}
async function listCourses(where = '1=1', params = [], order = 'c.id', limit = 100) {
  const ord = order.replace(/\bcat\.sort\b/g, 'cat_sort').replace(/\bc\./g, '');
  return (await db.prepare(`SELECT * FROM (${courseSelect} WHERE ${where}) x ORDER BY ${ord} LIMIT ${Number(limit)}`).all(...params));
}

async function progressFor(userId, courseId) {
  const total = (await db.prepare('SELECT COUNT(*) c FROM lessons WHERE course_id=?').get(courseId)).c;
  const done = (await db.prepare('SELECT COUNT(*) c FROM lesson_progress lp JOIN lessons l ON l.id=lp.lesson_id WHERE lp.user_id=? AND l.course_id=? AND lp.completed=1').get(userId, courseId)).c;
  return { total, done, percent: total ? Math.round((done / total) * 100) : 0 };
}

function fmtMoney(n, lang = 'ar') {
  const v = Number(n || 0);
  const s = v % 1 === 0 ? String(v) : v.toFixed(2);
  return lang === 'en' ? `SAR ${s}` : `${s} ر.س`;
}
function fmtDuration(sec) {
  sec = Number(sec || 0);
  if (!sec) return '—';
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  if (sec < 60) return `${sec} ثانية`;
  return h ? `${h} س ${m} د` : `${m} دقيقة`;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const LEVELS = { beginner: 'مبتدئ', intermediate: 'متوسط', advanced: 'متقدم' };
const LEVELS_EN = { beginner: 'Beginner', intermediate: 'Intermediate', advanced: 'Advanced' };

// تحقق من المدخلات
const v = {
  str: (x, max = 500) => String(x ?? '').trim().slice(0, max),
  email: (x) => { const e = String(x ?? '').trim().toLowerCase(); return /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e) ? e : null; },
  int: (x, min = -Infinity, max = Infinity) => { const n = parseInt(x, 10); return Number.isFinite(n) && n >= min && n <= max ? n : null; },
  num: (x, min = -Infinity, max = Infinity) => { const n = Number(x); return Number.isFinite(n) && n >= min && n <= max ? n : null; },
  password: (x) => typeof x === 'string' && x.length >= 8 && x.length <= 128 && /[A-Za-z]/.test(x) && /\d/.test(x),
};

async function localsMiddleware(req, res, next) {
  const lang = req.cookies.lang === 'en' ? 'en' : 'ar';
  const flash = req.session.data._flash || [];
  if (flash.length) req.sessionSet('_flash', undefined);
  const cart = req.session.data.cart || [];
  Object.assign(res.locals, {
    user: req.user, csrf: req.session.csrf, flash, lang, dir: lang === 'en' ? 'ltr' : 'rtl',
    t: (k) => i18n.t(lang, k), cartCount: cart.length, fmtMoney: (n) => fmtMoney(n, lang), fmtDuration, LEVELS: lang === 'en' ? LEVELS_EN : LEVELS,
    path: req.path, baseUrl: process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || process.env.URL || `${req.protocol}://${req.get('host')}`,
    ctitle: (c) => (lang === 'en' && c.title_en ? c.title_en : c.title),
    catName: (c) => (lang === 'en' ? c.cat_name_en || c.name_en : c.cat_name || c.name_ar),
    announcement: (await db.prepare('SELECT * FROM announcements WHERE active=1 ORDER BY id DESC LIMIT 1').get()),
    paymentMode: require('./payments').mode(),
    meta: {},
    site: { contact_email: (await db.setting('contact_email', '')), contact_phone: (await db.setting('contact_phone', '')) },
  });
  next();
}

module.exports = {
  sessionMiddleware, csrfMiddleware, verifyCsrf: safeVerify, login, logout, requireAuth, requireRole,
  activeSubscription, courseAccess, canEditCourse, instructorOf, getCourse, listCourses, progressFor,
  fmtMoney, fmtDuration, esc, LEVELS, v, localsMiddleware, newId,
};
