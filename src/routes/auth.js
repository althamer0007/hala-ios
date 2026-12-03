const router = require('express').Router();
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const { v, login, logout } = require('../lib');

const limiter = rateLimit({ windowMs: 15 * 60e3, max: 20, standardHeaders: true, legacyHeaders: false, validate: false,
  handler: async (req, res) => res.status(429).render('error', { title: 'محاولات كثيرة', message: 'محاولات كثيرة جداً. انتظر 15 دقيقة ثم حاول مجدداً.' }) });

const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)/.test(n) ? n : null);

router.get('/login', async (req, res) => {
  if (req.user) return res.redirect('/dashboard');
  res.render('auth/login', { title: 'تسجيل الدخول | مهارة', next: safeNext(req.query.next) || '', email: '' });
});

router.post('/login', limiter, async (req, res) => {
  const email = v.email(req.body.email);
  const pass = String(req.body.password || '');
  const next = safeNext(req.body.next);
  const fail = (msg) => res.status(401).render('auth/login', { title: 'تسجيل الدخول', next: next || '', email: req.body.email || '', flash: [{ type: 'error', msg }] });
  if (!email || !pass) return fail('أدخل البريد الإلكتروني وكلمة المرور');
  const u = (await db.prepare('SELECT * FROM users WHERE email=?').get(email));
  if (u && u.locked_until && u.locked_until > Date.now()) return fail('تم إيقاف الدخول مؤقتاً بسبب محاولات خاطئة متكررة. حاول بعد 15 دقيقة.');
  if (!u || !bcrypt.compareSync(pass, u.password_hash)) {
    if (u) {
      const n = u.failed_logins + 1;
      (await db.prepare('UPDATE users SET failed_logins=?, locked_until=? WHERE id=?').run(n >= 5 ? 0 : n, n >= 5 ? Date.now() + 15 * 60e3 : null, u.id));
    }
    return fail('البريد الإلكتروني أو كلمة المرور غير صحيحة');
  }
  if (u.status !== 'active') return fail('هذا الحساب موقوف. تواصل مع الدعم.');
  (await db.prepare('UPDATE users SET failed_logins=0, locked_until=NULL WHERE id=?').run(u.id));
  await login(req, res, u.id);
  res.redirect(next || (u.role === 'admin' ? '/admin' : '/dashboard'));
});

router.get('/register', async (req, res) => {
  if (req.user) return res.redirect('/dashboard');
  res.render('auth/register', { title: 'إنشاء حساب | مهارة', form: {}, next: safeNext(req.query.next) || '' });
});

router.post('/register', limiter, async (req, res) => {
  const name = v.str(req.body.name, 80);
  const email = v.email(req.body.email);
  const pass = req.body.password;
  const next = safeNext(req.body.next);
  const errors = [];
  if (name.length < 2) errors.push('اكتب اسمك الكامل (حرفان على الأقل)');
  if (!email) errors.push('البريد الإلكتروني غير صحيح');
  if (!v.password(pass)) errors.push('كلمة المرور يجب أن تكون 8 أحرف على الأقل وتحتوي على حروف وأرقام');
  if (pass !== req.body.password2) errors.push('كلمتا المرور غير متطابقتين');
  if (!req.body.agree) errors.push('يجب الموافقة على الشروط والأحكام وسياسة الخصوصية');
  if (email && (await db.prepare('SELECT 1 FROM users WHERE email=?').get(email))) errors.push('هذا البريد مسجّل مسبقاً');
  if (errors.length) return res.status(400).render('auth/register', { title: 'إنشاء حساب', form: { name, email: req.body.email }, next: next || '', flash: errors.map((msg) => ({ type: 'error', msg })) });
  const id = (await db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,'student')").run(name, email, bcrypt.hashSync(pass, 11))).lastInsertRowid;
  await login(req, res, id, { _flash: [{ type: 'success', msg: `أهلاً ${name}! تم إنشاء حسابك بنجاح` }] });
  res.redirect(next || '/dashboard');
});

router.post('/logout', async (req, res) => { await logout(req, res); res.redirect('/'); });

router.get('/forgot', async (req, res) => res.render('auth/forgot', { title: 'نسيت كلمة المرور | مهارة' }));

module.exports = router;
