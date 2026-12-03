const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAuth, listCourses, progressFor, activeSubscription, v } = require('../lib');
const { upload, fileOf, publicUrl, removeFile } = require('../uploads');

router.use('/dashboard', requireAuth);

async function myCourses(userId) {
  const rows = (await db.prepare(`SELECT e.*, e.course_id cid FROM enrollments e WHERE e.user_id=? ORDER BY e.id DESC`).all(userId));
  const sub = await activeSubscription(userId);
  const out = [];
  for (const e of rows) {
    const c = (await listCourses('c.id=?', [e.cid]))[0];
    if (!c) continue;
    c.enrollment = e; c.progress = await progressFor(userId, c.id);
    c.locked = e.source === 'subscription' && (!sub || !c.in_subscription);
    c.cert = (await db.prepare('SELECT code FROM certificates WHERE user_id=? AND course_id=? AND revoked=0').get(userId, c.id));
    out.push(c);
  }
  return out;
}

router.get('/dashboard', async (req, res) => {
  const courses = await myCourses(req.user.id);
  const stats = {
    total: courses.length,
    completed: courses.filter((c) => c.enrollment.completed_at).length,
    inProgress: courses.filter((c) => !c.enrollment.completed_at && c.progress.done > 0).length,
    certificates: (await db.prepare('SELECT COUNT(*) c FROM certificates WHERE user_id=? AND revoked=0').get(req.user.id)).c,
  };
  const avg = courses.length ? Math.round(courses.reduce((s, c) => s + c.progress.percent, 0) / courses.length) : 0;
  res.render('dashboard/index', { title: 'لوحتي | مهارة', tab: 'home', courses: courses.slice(0, 4), stats, avg, sub: await activeSubscription(req.user.id) });
});

router.get('/dashboard/courses', async (req, res) => {
  let courses = await myCourses(req.user.id);
  const f = req.query.f;
  if (f === 'completed') courses = courses.filter((c) => c.enrollment.completed_at);
  if (f === 'progress') courses = courses.filter((c) => !c.enrollment.completed_at);
  res.render('dashboard/courses', { title: 'دوراتي | مهارة', tab: 'courses', courses, f: f || 'all' });
});

router.get('/dashboard/certificates', async (req, res) => {
  const certs = (await db.prepare('SELECT * FROM certificates WHERE user_id=? ORDER BY id DESC').all(req.user.id));
  res.render('dashboard/certificates', { title: 'شهاداتي | مهارة', tab: 'certificates', certs });
});

router.get('/dashboard/favorites', async (req, res) => {
  const courses = await listCourses('c.id IN (SELECT course_id FROM favorites WHERE user_id=?)', [req.user.id]);
  res.render('dashboard/favorites', { title: 'المفضلة | مهارة', tab: 'favorites', courses });
});

router.get('/dashboard/orders', async (req, res) => {
  const orders = (await db.prepare(`SELECT o.*, (SELECT string_agg(title, '، ') FROM order_items WHERE order_id=o.id) items FROM orders o WHERE user_id=? ORDER BY id DESC`).all(req.user.id));
  res.render('dashboard/orders', { title: 'سجل المشتريات | مهارة', tab: 'orders', orders });
});

router.get('/dashboard/subscription', async (req, res) => {
  const sub = await activeSubscription(req.user.id);
  const history = (await db.prepare('SELECT s.*, p.name plan_name FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE s.user_id=? ORDER BY s.id DESC').all(req.user.id));
  const plans = (await db.prepare('SELECT * FROM plans WHERE active=1 ORDER BY price').all());
  res.render('dashboard/subscription', { title: 'اشتراكي | مهارة', tab: 'subscription', sub, history, plans });
});

router.get('/dashboard/profile', async (req, res) => res.render('dashboard/profile', { title: 'حسابي | مهارة', tab: 'profile' }));

router.post('/dashboard/profile', upload({ avatar: 'image' }), async (req, res) => {
  const name = v.str(req.body.name, 80);
  const phone = v.str(req.body.phone, 20);
  const email = v.email(req.body.email);
  if (name.length < 2 || !email) { req.flash('error', 'تحقق من الاسم والبريد'); return res.redirect('/dashboard/profile'); }
  if (phone && !/^\+?[0-9\s-]{7,20}$/.test(phone)) { req.flash('error', 'رقم الجوال غير صحيح'); return res.redirect('/dashboard/profile'); }
  if ((await db.prepare('SELECT 1 FROM users WHERE email=? AND id!=?').get(email, req.user.id))) { req.flash('error', 'البريد مستخدم في حساب آخر'); return res.redirect('/dashboard/profile'); }
  const av = fileOf(req, 'avatar');
  if (av) { removeFile(req.user.avatar); (await db.prepare('UPDATE users SET avatar=? WHERE id=?').run(publicUrl(av), req.user.id)); }
  (await db.prepare('UPDATE users SET name=?, email=?, phone=? WHERE id=?').run(name, email, phone || null, req.user.id));
  req.flash('success', 'تم حفظ بياناتك');
  res.redirect('/dashboard/profile');
});

router.post('/dashboard/password', async (req, res) => {
  const u = (await db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.user.id));
  if (!bcrypt.compareSync(String(req.body.current || ''), u.password_hash)) { req.flash('error', 'كلمة المرور الحالية غير صحيحة'); return res.redirect('/dashboard/profile'); }
  if (!v.password(req.body.password) || req.body.password !== req.body.password2) { req.flash('error', 'كلمة المرور الجديدة يجب أن تكون 8 أحرف على الأقل بحروف وأرقام، ومتطابقة'); return res.redirect('/dashboard/profile'); }
  (await db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(req.body.password, 11), req.user.id));
  (await db.prepare('DELETE FROM sessions WHERE user_id=? AND id!=?').run(req.user.id, req.session.id)); // إنهاء الجلسات الأخرى
  req.flash('success', 'تم تغيير كلمة المرور');
  res.redirect('/dashboard/profile');
});

module.exports = router;
