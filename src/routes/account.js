const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAuth, listCourses, progressFor, activeSubscription, v } = require('../lib');
const { upload, fileOf, publicUrl, removeFile } = require('../uploads');

router.use('/dashboard', requireAuth);

function myCourses(userId) {
  const rows = db.prepare(`SELECT e.*, e.course_id cid FROM enrollments e WHERE e.user_id=? ORDER BY e.id DESC`).all(userId);
  const sub = activeSubscription(userId);
  return rows.map((e) => {
    const c = listCourses('c.id=?', [e.cid])[0];
    if (!c) return null;
    c.enrollment = e; c.progress = progressFor(userId, c.id);
    c.locked = e.source === 'subscription' && (!sub || !c.in_subscription);
    c.cert = db.prepare('SELECT code FROM certificates WHERE user_id=? AND course_id=? AND revoked=0').get(userId, c.id);
    return c;
  }).filter(Boolean);
}

router.get('/dashboard', (req, res) => {
  const courses = myCourses(req.user.id);
  const stats = {
    total: courses.length,
    completed: courses.filter((c) => c.enrollment.completed_at).length,
    inProgress: courses.filter((c) => !c.enrollment.completed_at && c.progress.done > 0).length,
    certificates: db.prepare('SELECT COUNT(*) c FROM certificates WHERE user_id=? AND revoked=0').get(req.user.id).c,
  };
  const avg = courses.length ? Math.round(courses.reduce((s, c) => s + c.progress.percent, 0) / courses.length) : 0;
  res.render('dashboard/index', { title: 'لوحتي | مهارة', tab: 'home', courses: courses.slice(0, 4), stats, avg, sub: activeSubscription(req.user.id) });
});

router.get('/dashboard/courses', (req, res) => {
  let courses = myCourses(req.user.id);
  const f = req.query.f;
  if (f === 'completed') courses = courses.filter((c) => c.enrollment.completed_at);
  if (f === 'progress') courses = courses.filter((c) => !c.enrollment.completed_at);
  res.render('dashboard/courses', { title: 'دوراتي | مهارة', tab: 'courses', courses, f: f || 'all' });
});

router.get('/dashboard/certificates', (req, res) => {
  const certs = db.prepare('SELECT * FROM certificates WHERE user_id=? ORDER BY id DESC').all(req.user.id);
  res.render('dashboard/certificates', { title: 'شهاداتي | مهارة', tab: 'certificates', certs });
});

router.get('/dashboard/favorites', (req, res) => {
  const courses = listCourses('c.id IN (SELECT course_id FROM favorites WHERE user_id=?)', [req.user.id]);
  res.render('dashboard/favorites', { title: 'المفضلة | مهارة', tab: 'favorites', courses });
});

router.get('/dashboard/orders', (req, res) => {
  const orders = db.prepare(`SELECT o.*, (SELECT GROUP_CONCAT(title, '، ') FROM order_items WHERE order_id=o.id) items FROM orders o WHERE user_id=? ORDER BY id DESC`).all(req.user.id);
  res.render('dashboard/orders', { title: 'سجل المشتريات | مهارة', tab: 'orders', orders });
});

router.get('/dashboard/subscription', (req, res) => {
  const sub = activeSubscription(req.user.id);
  const history = db.prepare('SELECT s.*, p.name plan_name FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.user_id=? ORDER BY s.id DESC').all(req.user.id);
  const plans = db.prepare('SELECT * FROM plans WHERE active=1 ORDER BY price').all();
  res.render('dashboard/subscription', { title: 'اشتراكي | مهارة', tab: 'subscription', sub, history, plans });
});

router.get('/dashboard/profile', (req, res) => res.render('dashboard/profile', { title: 'حسابي | مهارة', tab: 'profile' }));

router.post('/dashboard/profile', upload({ avatar: 'image' }), (req, res) => {
  const name = v.str(req.body.name, 80);
  const phone = v.str(req.body.phone, 20);
  const email = v.email(req.body.email);
  if (name.length < 2 || !email) { req.flash('error', 'تحقق من الاسم والبريد'); return res.redirect('/dashboard/profile'); }
  if (phone && !/^\+?[0-9\s-]{7,20}$/.test(phone)) { req.flash('error', 'رقم الجوال غير صحيح'); return res.redirect('/dashboard/profile'); }
  if (db.prepare('SELECT 1 FROM users WHERE email=? AND id!=?').get(email, req.user.id)) { req.flash('error', 'البريد مستخدم في حساب آخر'); return res.redirect('/dashboard/profile'); }
  const av = fileOf(req, 'avatar');
  if (av) { removeFile(req.user.avatar); db.prepare('UPDATE users SET avatar=? WHERE id=?').run(publicUrl(av), req.user.id); }
  db.prepare('UPDATE users SET name=?, email=?, phone=? WHERE id=?').run(name, email, phone || null, req.user.id);
  req.flash('success', 'تم حفظ بياناتك');
  res.redirect('/dashboard/profile');
});

router.post('/dashboard/password', (req, res) => {
  const u = db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.user.id);
  if (!bcrypt.compareSync(String(req.body.current || ''), u.password_hash)) { req.flash('error', 'كلمة المرور الحالية غير صحيحة'); return res.redirect('/dashboard/profile'); }
  if (!v.password(req.body.password) || req.body.password !== req.body.password2) { req.flash('error', 'كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل بحروف وأرقام، ومتطابقة'); return res.redirect('/dashboard/profile'); }
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(req.body.password, 11), req.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND id!=?').run(req.user.id, req.session.id); // إنهاء الجلسات الأخرى
  req.flash('success', 'تم تغيير كلمة المرور');
  res.redirect('/dashboard/profile');
});

module.exports = router;
