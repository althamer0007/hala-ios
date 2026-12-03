const router = require('express').Router();
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const db = require('../db');
const { requireRole, v, listCourses, getCourse, canEditCourse, instructorOf } = require('../lib');
const { upload, fileOf, publicUrl, removeFile } = require('../uploads');
const { slugify } = require('../seed');
const pay = require('../payments');

router.use(requireRole('admin', 'instructor'));
router.use(async (req, res, next) => { res.locals.isAdmin = req.user.role === 'admin'; res.locals.adminPath = req.path; next(); });
const adminOnly = async (req, res, next) => (req.user.role === 'admin' ? next() : res.status(404).render('error', { title: 'غير متاح', message: 'هذه الصفحة للإدارة فقط.' }));
const back = (req, res, fallback) => res.redirect(req.get('referer') || fallback);
const json = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const lines = (s) => String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 30);

// ============ الرئيسية ============
router.get('/', async (req, res) => {
  if (req.user.role !== 'admin') return res.redirect('/admin/courses');
  const one = async (sql, ...p) => (await db.prepare(sql).get(...p));
  const stats = {
    users: (await one('SELECT COUNT(*) c FROM users')).c,
    students: (await one("SELECT COUNT(*) c FROM users WHERE role='student'")).c,
    sales: (await one("SELECT COUNT(*) c FROM orders WHERE status='paid'")).c,
    revenue: (await one("SELECT COALESCE(SUM(total),0) s FROM orders WHERE status='paid'")).s,
    today: (await one("SELECT COALESCE(SUM(total),0) s FROM orders WHERE status='paid' AND substr(paid_at,1,10)=substr(now_txt(),1,10)")).s,
    month: (await one("SELECT COALESCE(SUM(total),0) s FROM orders WHERE status='paid' AND substr(paid_at,1,7)=substr(now_txt(),1,7)")).s,
    activeSubs: (await one("SELECT COUNT(*) c FROM subscriptions WHERE status IN ('active','cancelled') AND ends_at>now_txt()")).c,
    certificates: (await one('SELECT COUNT(*) c FROM certificates WHERE revoked=0')).c,
    unread: (await one('SELECT COUNT(*) c FROM messages WHERE is_read=0')).c,
    flagged: (await one('SELECT COUNT(*) c FROM reviews WHERE flagged=1')).c,
    pending: (await one("SELECT COUNT(*) c FROM orders WHERE status='pending'")).c,
  };
  const top = (await db.prepare(`SELECT oi.item_id id, MAX(oi.title) title, COUNT(*) n, SUM(oi.price) s FROM order_items oi JOIN orders o ON o.id=oi.order_id
    WHERE o.status='paid' AND oi.item_type='course' GROUP BY oi.item_id ORDER BY n DESC LIMIT 6`).all());
  const recent = (await db.prepare('SELECT o.*, u.name user_name FROM orders o JOIN users u ON u.id=o.user_id ORDER BY o.id DESC LIMIT 8').all());
  const days = (await db.prepare(`WITH d AS (SELECT to_char(g, 'YYYY-MM-DD') x FROM generate_series((now() AT TIME ZONE 'UTC')::date - 13, (now() AT TIME ZONE 'UTC')::date, interval '1 day') g)
    SELECT x AS day, COALESCE((SELECT SUM(total) FROM orders WHERE status='paid' AND substr(paid_at,1,10)=x),0) s FROM d ORDER BY x`).all());
  res.render('admin/index', { title: 'لوحة الإدارة', stats, top, recent, days });
});

// ============ الدورات ============
router.get('/courses', async (req, res) => {
  const ins = await instructorOf(req.user);
  const q = v.str(req.query.q, 80);
  const where = []; const params = [];
  if (req.user.role !== 'admin') { where.push('c.instructor_id=?'); params.push(ins ? ins.id : -1); }
  if (q) { where.push('(c.title LIKE ? OR c.title_en LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  if (req.query.category) { where.push('cat.slug=?'); params.push(String(req.query.category)); }
  const courses = await listCourses(where.join(' AND ') || '1=1', params, 'cat.sort, c.id', 500);
  const categories = (await db.prepare('SELECT * FROM categories ORDER BY sort').all());
  res.render('admin/courses', { title: 'إدارة الدورات', courses, categories, q, query: req.query });
});

router.post('/courses/prices', adminOnly, async (req, res) => {
  const upd = db.prepare('UPDATE courses SET price=? WHERE id=?');
  await db.transaction(async () => {
    for (const [k, val] of Object.entries(req.body)) {
      const m = k.match(/^price_(\d+)$/); if (!m) continue;
      const p = v.num(val, 0, 100000); if (p !== null) await upd.run(p, Number(m[1]));
    }
  });
  req.flash('success', 'تم تحديث الأسعار');
  back(req, res, '/admin/courses');
});

async function courseForm(req, res, course) {
  res.render('admin/course_form', {
    title: course.id ? 'تعديل دورة' : 'دورة جديدة', course,
    categories: (await db.prepare('SELECT * FROM categories ORDER BY sort').all()),
    instructors: (await db.prepare('SELECT * FROM instructors ORDER BY name').all()),
  });
}

router.get('/courses/new', adminOnly, async (req, res) => courseForm(req, res, { learn: '[]', requirements: '[]', level: 'beginner', published: 0, in_subscription: 1, pass_score: 70, price: 0 }));

router.get('/courses/:id/edit', async (req, res) => {
  const course = (await db.prepare('SELECT * FROM courses WHERE id=?').get(Number(req.params.id)));
  if (!course || !await canEditCourse(req.user, course)) return res.status(404).render('error', { title: 'غير موجود', message: 'الدورة غير موجودة.' });
  courseForm(req, res, course);
});

const courseFiles = upload({ cover: 'image' });
async function saveCourse(req, res, existing) {
  const b = req.body;
  const data = {
    title: v.str(b.title, 150), title_en: v.str(b.title_en, 150) || null,
    category_id: v.int(b.category_id, 1), price: v.num(b.price, 0, 100000),
    level: ['beginner', 'intermediate', 'advanced'].includes(b.level) ? b.level : 'beginner',
    short_desc: v.str(b.short_desc, 300), description: v.str(b.description, 10000),
    learn: JSON.stringify(lines(b.learn)), requirements: JSON.stringify(lines(b.requirements)),
    duration_minutes: v.int(b.duration_minutes, 0, 100000) || 0,
    in_subscription: b.in_subscription ? 1 : 0, published: b.published ? 1 : 0,
    pass_score: v.int(b.pass_score, 1, 100) || 70,
    instructor_id: v.int(b.instructor_id, 1),
  };
  if (req.user.role !== 'admin') { data.instructor_id = existing.instructor_id; data.price = existing.price; data.published = existing.published; data.in_subscription = existing.in_subscription; }
  const errs = [];
  if (data.title.length < 3) errs.push('اسم الدورة قصير');
  if (!data.category_id) errs.push('اختر القسم');
  if (data.price === null) errs.push('السعر غير صحيح');
  let slug = slugify(v.str(b.slug, 120) || data.title_en || '') || (existing && existing.slug) || 'course-' + Date.now();
  if ((await db.prepare('SELECT 1 FROM courses WHERE slug=? AND id!=?').get(slug, existing ? existing.id : 0))) slug += '-' + crypto.randomBytes(2).toString('hex');
  data.slug = slug;
  if (errs.length) { errs.forEach((e) => req.flash('error', e)); return back(req, res, '/admin/courses'); }
  const cover = fileOf(req, 'cover'); const promo = fileOf(req, 'promo');
  if (cover) { if (existing) removeFile(existing.cover); data.cover = publicUrl(cover); }
  else if (b.remove_cover && existing) { removeFile(existing.cover); data.cover = null; }
  if (promo) { if (existing) removeFile(existing.promo_video); data.promo_video = promo.filename; }
  else if (b.promo_url !== undefined) {
    const u = v.str(b.promo_url, 500);
    if (u && /^https:\/\//.test(u)) data.promo_video = u;
    else if (!u && b.remove_promo) { if (existing) removeFile(existing.promo_video); data.promo_video = null; }
  }
  const keys = Object.keys(data);
  let id;
  if (existing) {
    (await db.prepare(`UPDATE courses SET ${keys.map((k) => `${k}=@${k}`).join(',')} WHERE id=@id`).run({ ...data, id: existing.id }));
    id = existing.id;
  } else {
    id = (await db.prepare(`INSERT INTO courses(${keys.join(',')}) VALUES(${keys.map((k) => '@' + k).join(',')})`).run(data)).lastInsertRowid;
  }
  req.flash('success', existing ? 'تم حفظ التعديلات' : 'تم إنشاء الدورة — أضف الآن الوحدات والدروس');
  res.redirect(existing ? `/admin/courses/${id}/edit` : `/admin/courses/${id}/content`);
}
router.post('/courses/new', adminOnly, courseFiles, async (req, res) => saveCourse(req, res, null));
router.post('/courses/:id/edit', courseFiles, async (req, res) => {
  const course = (await db.prepare('SELECT * FROM courses WHERE id=?').get(Number(req.params.id)));
  if (!course || !await canEditCourse(req.user, course)) return res.status(404).end();
  saveCourse(req, res, course);
});

router.post('/courses/:id/delete', adminOnly, async (req, res) => {
  const c = (await db.prepare('SELECT * FROM courses WHERE id=?').get(Number(req.params.id)));
  if (!c) return back(req, res, '/admin/courses');
  const used = (await db.prepare('SELECT COUNT(*) c FROM enrollments WHERE course_id=?').get(c.id)).c + (await db.prepare("SELECT COUNT(*) c FROM order_items WHERE item_type='course' AND item_id=?").get(c.id)).c;
  if (used) { req.flash('error', 'لا يمكن حذف دورة لها طلاب أو طلبات. يمكنك إخفاؤها (إلغاء النشر) بدلاً من ذلك.'); return back(req, res, '/admin/courses'); }
  const files = (await db.prepare('SELECT video_path p FROM lessons WHERE course_id=? UNION ALL SELECT path FROM attachments WHERE course_id=?').all(c.id, c.id));
  (await db.prepare('DELETE FROM courses WHERE id=?').run(c.id));
  files.forEach((f) => removeFile(f.p)); removeFile(c.cover); removeFile(c.promo_video);
  req.flash('success', 'تم حذف الدورة');
  res.redirect('/admin/courses');
});

// ============ محتوى الدورة ============
async function editable(req, res) {
  const course = await getCourse('c.id=?', Number(req.params.id));
  if (!course || !await canEditCourse(req.user, course)) { res.status(404).render('error', { title: 'غير موجود', message: 'الدورة غير موجودة.' }); return null; }
  return course;
}
router.get('/courses/:id/content', async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  const modules = (await db.prepare('SELECT * FROM modules WHERE course_id=? ORDER BY sort,id').all(course.id));
  const lessons = (await db.prepare('SELECT * FROM lessons WHERE course_id=? ORDER BY sort,id').all(course.id));
  modules.forEach((m) => (m.lessons = lessons.filter((l) => l.module_id === m.id)));
  const attachments = (await db.prepare('SELECT * FROM attachments WHERE course_id=? ORDER BY id').all(course.id));
  const questions = (await db.prepare('SELECT * FROM quiz_questions WHERE course_id=? ORDER BY sort,id').all(course.id));
  questions.forEach((q) => (q.options = json(q.options, [])));
  const editLesson = req.query.lesson ? lessons.find((l) => l.id === Number(req.query.lesson)) : null;
  res.render('admin/content', { title: 'محتوى: ' + course.title, course, modules, attachments, questions, editLesson });
});

router.post('/courses/:id/modules', async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  const title = v.str(req.body.title, 150);
  if (!title) { req.flash('error', 'اكتب اسم الوحدة'); return back(req, res); }
  const sort = ((await db.prepare('SELECT MAX(sort) m FROM modules WHERE course_id=?').get(course.id)).m ?? -1) + 1;
  (await db.prepare('INSERT INTO modules(course_id,title,sort) VALUES(?,?,?)').run(course.id, title, sort));
  res.redirect(`/admin/courses/${course.id}/content`);
});
router.post('/courses/:id/modules/:mid', async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  const mid = Number(req.params.mid);
  if (req.body.action === 'delete') {
    const files = (await db.prepare('SELECT video_path p FROM lessons WHERE module_id=? AND course_id=?').all(mid, course.id));
    (await db.prepare('DELETE FROM modules WHERE id=? AND course_id=?').run(mid, course.id));
    files.forEach((f) => removeFile(f.p));
  } else if (req.body.action === 'up' || req.body.action === 'down') {
    const mods = (await db.prepare('SELECT id FROM modules WHERE course_id=? ORDER BY sort,id').all(course.id)).map((m) => m.id);
    const i = mods.indexOf(mid); const j = req.body.action === 'up' ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < mods.length) { [mods[i], mods[j]] = [mods[j], mods[i]]; for (const [k, id] of mods.entries()) await db.prepare('UPDATE modules SET sort=? WHERE id=?').run(k, id); }
  } else {
    const title = v.str(req.body.title, 150);
    if (title) (await db.prepare('UPDATE modules SET title=? WHERE id=? AND course_id=?').run(title, mid, course.id));
  }
  res.redirect(`/admin/courses/${course.id}/content`);
});

const lessonFiles = upload({});
router.post('/courses/:id/lessons', lessonFiles, async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  const b = req.body;
  const lid = v.int(b.lesson_id, 1);
  const existing = lid ? (await db.prepare('SELECT * FROM lessons WHERE id=? AND course_id=?').get(lid, course.id)) : null;
  const mid = v.int(b.module_id, 1);
  if (!(await db.prepare('SELECT 1 FROM modules WHERE id=? AND course_id=?').get(mid, course.id))) { req.flash('error', 'اختر الوحدة'); return back(req, res); }
  const title = v.str(b.title, 200);
  if (!title) { req.flash('error', 'اكتب عنوان الدرس'); return back(req, res); }
  const dur = (v.int(b.minutes, 0, 1000) || 0) * 60 + (v.int(b.seconds, 0, 59) || 0);
  const video = fileOf(req, 'video');
  const url = v.str(b.video_url, 500);
  const data = { module_id: mid, title, body: v.str(b.body, 10000) || null, duration_sec: dur, is_preview: b.is_preview ? 1 : 0 };
  if (video) { if (existing) removeFile(existing.video_path); data.video_path = video.filename; data.video_url = null; }
  else if (url) { if (!/^https:\/\//.test(url)) { req.flash('error', 'رابط الفيديو يجب أن يبدأ بـ https'); return back(req, res); } if (existing) removeFile(existing.video_path); data.video_url = url; data.video_path = null; }
  else if (b.remove_video && existing) { removeFile(existing.video_path); data.video_path = null; data.video_url = null; }
  const keys = Object.keys(data);
  if (existing) (await db.prepare(`UPDATE lessons SET ${keys.map((k) => k + '=@' + k).join(',')} WHERE id=@id`).run({ ...data, id: existing.id }));
  else {
    const sort = ((await db.prepare('SELECT MAX(sort) m FROM lessons WHERE module_id=?').get(mid)).m ?? -1) + 1;
    (await db.prepare(`INSERT INTO lessons(course_id,sort,${keys.join(',')}) VALUES(@course_id,@sort,${keys.map((k) => '@' + k).join(',')})`).run({ ...data, course_id: course.id, sort }));
  }
  const total = (await db.prepare('SELECT COALESCE(SUM(duration_sec),0) s FROM lessons WHERE course_id=?').get(course.id)).s;
  (await db.prepare('UPDATE courses SET duration_minutes=? WHERE id=?').run(Math.round(total / 60), course.id));
  req.flash('success', existing ? 'تم تحديث الدرس' : 'تمت إضافة الدرس');
  res.redirect(`/admin/courses/${course.id}/content`);
});
router.post('/courses/:id/lessons/:lid/delete', async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  const l = (await db.prepare('SELECT * FROM lessons WHERE id=? AND course_id=?').get(Number(req.params.lid), course.id));
  if (l) { (await db.prepare('DELETE FROM lessons WHERE id=?').run(l.id)); removeFile(l.video_path); }
  req.flash('success', 'تم حذف الدرس');
  res.redirect(`/admin/courses/${course.id}/content`);
});
router.post('/courses/:id/lessons/:lid/move', async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  const l = (await db.prepare('SELECT * FROM lessons WHERE id=? AND course_id=?').get(Number(req.params.lid), course.id));
  if (l) {
    const ids = (await db.prepare('SELECT id FROM lessons WHERE module_id=? ORDER BY sort,id').all(l.module_id)).map((x) => x.id);
    const i = ids.indexOf(l.id); const j = req.body.dir === 'up' ? i - 1 : i + 1;
    if (j >= 0 && j < ids.length) { [ids[i], ids[j]] = [ids[j], ids[i]]; for (const [k, id] of ids.entries()) await db.prepare('UPDATE lessons SET sort=? WHERE id=?').run(k, id); }
  }
  res.redirect(`/admin/courses/${course.id}/content`);
});

router.post('/courses/:id/attachments', upload({ file: 'file' }), async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  const f = fileOf(req, 'file');
  if (!f) { req.flash('error', 'اختر ملفاً'); return back(req, res); }
  (await db.prepare('INSERT INTO attachments(course_id,title,path,size) VALUES(?,?,?,?)').run(course.id, v.str(req.body.title, 150) || path.parse(f.originalname).name, f.filename, f.size));
  req.flash('success', 'تم رفع الملف');
  res.redirect(`/admin/courses/${course.id}/content#files`);
});
router.post('/courses/:id/attachments/:aid/delete', async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  const a = (await db.prepare('SELECT * FROM attachments WHERE id=? AND course_id=?').get(Number(req.params.aid), course.id));
  if (a) { (await db.prepare('DELETE FROM attachments WHERE id=?').run(a.id)); removeFile(a.path); }
  res.redirect(`/admin/courses/${course.id}/content#files`);
});

router.post('/courses/:id/questions', async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  const q = v.str(req.body.question, 500);
  const raw = [0, 1, 2, 3, 4, 5].map((i) => ({ i, t: v.str(req.body['opt' + i], 300) })).filter((o) => o.t);
  const opts = raw.map((o) => o.t);
  const ci = raw.findIndex((o) => o.i === v.int(req.body.correct, 0, 5));
  const correct = ci >= 0 ? ci : null;
  if (!q || opts.length < 2 || correct === null) { req.flash('error', 'اكتب السؤال وخيارين على الأقل وحدد الإجابة الصحيحة'); return res.redirect(`/admin/courses/${course.id}/content#quiz`); }
  (await db.prepare('INSERT INTO quiz_questions(course_id,question,options,correct_index,sort) VALUES(?,?,?,?,?)').run(course.id, q, JSON.stringify(opts), correct, Date.now() % 1e9));
  req.flash('success', 'تمت إضافة السؤال');
  res.redirect(`/admin/courses/${course.id}/content#quiz`);
});
router.post('/courses/:id/questions/:qid/delete', async (req, res) => {
  const course = await editable(req, res); if (!course) return;
  (await db.prepare('DELETE FROM quiz_questions WHERE id=? AND course_id=?').run(Number(req.params.qid), course.id));
  res.redirect(`/admin/courses/${course.id}/content#quiz`);
});

// ============ كل ما يلي للإدارة فقط ============
router.use(adminOnly);

// الطلاب والمستخدمون
router.get('/users', async (req, res) => {
  const q = v.str(req.query.q, 80); const role = req.query.role;
  const where = []; const p = [];
  if (q) { where.push('(name LIKE ? OR email LIKE ?)'); p.push(`%${q}%`, `%${q}%`); }
  if (['student', 'instructor', 'admin'].includes(role)) { where.push('role=?'); p.push(role); }
  const users = (await db.prepare(`SELECT u.*, (SELECT COUNT(*) FROM enrollments e WHERE e.user_id=u.id) courses,
    (SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.user_id=u.id AND o.status='paid') spent FROM users u ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 300`).all(...p));
  res.render('admin/users', { title: 'إدارة الطلاب والمستخدمين', users, q, role });
});
router.get('/users/:id', async (req, res) => {
  const u = (await db.prepare('SELECT * FROM users WHERE id=?').get(Number(req.params.id)));
  if (!u) return res.redirect('/admin/users');
  const enrollments = (await db.prepare('SELECT e.*, c.title, c.slug FROM enrollments e JOIN courses c ON c.id=e.course_id WHERE e.user_id=? ORDER BY e.id DESC').all(u.id));
  const orders = (await db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC').all(u.id));
  const subs = (await db.prepare('SELECT s.*, p.name plan_name FROM subscriptions s JOIN plans p ON p.id=s.plan_id WHERE user_id=? ORDER BY s.id DESC').all(u.id));
  const courses = (await db.prepare('SELECT id,title FROM courses ORDER BY title').all());
  const tempPass = req.session.data._tempPass;
  if (tempPass) req.sessionSet('_tempPass', undefined);
  res.render('admin/user', { title: u.name, u, enrollments, orders, subs, courses, tempPass });
});
router.post('/users/:id', async (req, res) => {
  const u = (await db.prepare('SELECT * FROM users WHERE id=?').get(Number(req.params.id)));
  if (!u) return res.redirect('/admin/users');
  const a = req.body.action;
  if (u.id === req.user.id && ['ban', 'role'].includes(a)) { req.flash('error', 'لا يمكنك تعديل حسابك من هنا'); return back(req, res); }
  if (a === 'ban') { (await db.prepare("UPDATE users SET status=CASE status WHEN 'active' THEN 'banned' ELSE 'active' END WHERE id=?").run(u.id)); (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id)); }
  if (a === 'role' && ['student', 'instructor', 'admin'].includes(req.body.role)) (await db.prepare('UPDATE users SET role=? WHERE id=?').run(req.body.role, u.id));
  if (a === 'grant') {
    const cid = v.int(req.body.course_id, 1);
    if (cid) (await db.prepare("INSERT INTO enrollments(user_id,course_id,source) VALUES(?,?,'admin') ON CONFLICT(user_id,course_id) DO UPDATE SET source='admin'").run(u.id, cid));
  }
  if (a === 'revoke') (await db.prepare('DELETE FROM enrollments WHERE id=? AND user_id=?').run(v.int(req.body.enrollment_id, 1), u.id));
  if (a === 'reset') {
    const tmp = crypto.randomBytes(6).toString('base64url') + '7a';
    (await db.prepare('UPDATE users SET password_hash=?, failed_logins=0, locked_until=NULL WHERE id=?').run(bcrypt.hashSync(tmp, 11), u.id));
    (await db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id));
    req.sessionSet('_tempPass', tmp);
  }
  req.flash('success', 'تم التنفيذ');
  res.redirect('/admin/users/' + u.id);
});

// الطلبات والمدفوعات
router.get('/orders', async (req, res) => {
  const st = ['paid', 'pending', 'failed', 'refunded'].includes(req.query.status) ? req.query.status : null;
  const q = v.str(req.query.q, 60);
  const where = []; const p = [];
  if (st) { where.push('o.status=?'); p.push(st); }
  if (q) { where.push('(o.number LIKE ? OR u.email LIKE ? OR u.name LIKE ?)'); p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  const orders = (await db.prepare(`SELECT o.*, u.name user_name, u.email FROM orders o JOIN users u ON u.id=o.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY o.id DESC LIMIT 300`).all(...p));
  res.render('admin/orders', { title: 'الطلبات والمدفوعات', orders, status: st, q });
});
router.get('/orders/:id', async (req, res) => {
  const o = (await db.prepare('SELECT o.*, u.name user_name, u.email FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=?').get(Number(req.params.id)));
  if (!o) return res.redirect('/admin/orders');
  const items = (await db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id));
  const payments = (await db.prepare('SELECT * FROM payments WHERE order_id=? ORDER BY id').all(o.id));
  res.render('admin/order', { title: 'الطلب ' + o.number, o, items, payments, mode: pay.mode() });
});
router.post('/orders/:id/refund', async (req, res) => {
  const o = (await db.prepare('SELECT * FROM orders WHERE id=?').get(Number(req.params.id)));
  if (!o || o.status !== 'paid') return back(req, res, '/admin/orders');
  await db.transaction(async () => {
    (await db.prepare("UPDATE orders SET status='refunded' WHERE id=?").run(o.id));
    (await db.prepare("DELETE FROM enrollments WHERE order_id=? AND source='purchase'").run(o.id));
    (await db.prepare("UPDATE subscriptions SET status='expired', ends_at=now_txt() WHERE order_id=?").run(o.id));
    await pay.logPayment(o.id, 'admin', null, 'refund_marked', 'refunded', o.total, { by: req.user.email });
  });
  req.flash('success', 'تم تسجيل الطلب كمسترد وسحب الوصول. نفّذ الاسترداد المالي من لوحة بوابة الدفع.');
  res.redirect('/admin/orders/' + o.id);
});
router.get('/payments', async (req, res) => {
  const payments = (await db.prepare('SELECT p.*, o.number FROM payments p LEFT JOIN orders o ON o.id=p.order_id ORDER BY p.id DESC LIMIT 300').all());
  res.render('admin/payments', { title: 'سجل عمليات الدفع', payments });
});

// الكوبونات
router.get('/coupons', async (req, res) => res.render('admin/coupons', { title: 'الكوبونات', coupons: (await db.prepare('SELECT * FROM coupons ORDER BY id DESC').all()) }));
router.post('/coupons', async (req, res) => {
  const code = v.str(req.body.code, 30).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const type = req.body.type === 'fixed' ? 'fixed' : 'percent';
  const value = v.num(req.body.value, 0.01, type === 'percent' ? 100 : 100000);
  if (!code || value === null) { req.flash('error', 'تحقق من الرمز والقيمة'); return res.redirect('/admin/coupons'); }
  if ((await db.prepare('SELECT 1 FROM coupons WHERE code=?').get(code))) { req.flash('error', 'الرمز مستخدم'); return res.redirect('/admin/coupons'); }
  const exp = /^\d{4}-\d{2}-\d{2}$/.test(req.body.expires_at || '') ? req.body.expires_at + ' 23:59:59' : null;
  (await db.prepare('INSERT INTO coupons(code,type,value,max_uses,expires_at) VALUES(?,?,?,?,?)').run(code, type, value, v.int(req.body.max_uses, 1) || null, exp));
  req.flash('success', 'تم إنشاء الكوبون ' + code);
  res.redirect('/admin/coupons');
});
router.post('/coupons/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (req.body.action === 'delete') (await db.prepare('DELETE FROM coupons WHERE id=?').run(id));
  else (await db.prepare('UPDATE coupons SET active=1-active WHERE id=?').run(id));
  res.redirect('/admin/coupons');
});

// الباقات والأسعار
router.get('/plans', async (req, res) => res.render('admin/plans', { title: 'الاشتراكات والأسعار', plans: (await db.prepare('SELECT * FROM plans ORDER BY price').all()),
  subs: (await db.prepare("SELECT s.*, u.name user_name, u.email, p.name plan_name FROM subscriptions s JOIN users u ON u.id=s.user_id JOIN plans p ON p.id=s.plan_id ORDER BY s.id DESC LIMIT 100").all()) }));
router.post('/plans/:id', async (req, res) => {
  const price = v.num(req.body.price, 0, 100000), days = v.int(req.body.days, 1, 3650);
  if (price === null || !days) { req.flash('error', 'قيم غير صحيحة'); return res.redirect('/admin/plans'); }
  (await db.prepare('UPDATE plans SET name=?, price=?, days=?, active=? WHERE id=?').run(v.str(req.body.name, 60) || 'باقة', price, days, req.body.active ? 1 : 0, Number(req.params.id)));
  req.flash('success', 'تم الحفظ');
  res.redirect('/admin/plans');
});

// الشهادات
router.get('/certificates', async (req, res) => {
  const q = v.str(req.query.q, 60);
  const certs = (await db.prepare(`SELECT * FROM certificates ${q ? 'WHERE code LIKE ? OR student_name LIKE ?' : ''} ORDER BY id DESC LIMIT 300`).all(...(q ? [`%${q}%`, `%${q}%`] : [])));
  res.render('admin/certificates', { title: 'إدارة الشهادات', certs, q });
});
router.post('/certificates/:id', async (req, res) => {
  (await db.prepare('UPDATE certificates SET revoked=1-revoked WHERE id=?').run(Number(req.params.id)));
  res.redirect('/admin/certificates');
});

// المدربون
router.get('/instructors', async (req, res) => {
  const list = (await db.prepare('SELECT i.*, u.email, (SELECT COUNT(*) FROM courses c WHERE c.instructor_id=i.id) n FROM instructors i LEFT JOIN users u ON u.id=i.user_id ORDER BY i.id').all());
  const edit = req.query.edit ? list.find((i) => i.id === Number(req.query.edit)) : null;
  res.render('admin/instructors', { title: 'إدارة المدربين', list, edit });
});
router.post('/instructors', upload({ avatar: 'image' }), async (req, res) => {
  const id = v.int(req.body.id, 1);
  const ex = id ? (await db.prepare('SELECT * FROM instructors WHERE id=?').get(id)) : null;
  const name = v.str(req.body.name, 100);
  if (!name) { req.flash('error', 'اكتب اسم المدرب'); return res.redirect('/admin/instructors'); }
  let userId = ex ? ex.user_id : null;
  const email = v.email(req.body.email);
  if (email) {
    const u = (await db.prepare('SELECT * FROM users WHERE email=?').get(email));
    if (!u) { req.flash('error', 'لا يوجد حساب بهذا البريد. اطلب من المدرب إنشاء حساب أولاً.'); return res.redirect('/admin/instructors'); }
    userId = u.id;
    if (u.role === 'student') (await db.prepare("UPDATE users SET role='instructor' WHERE id=?").run(u.id));
  } else if (req.body.email === '') userId = null;
  const av = fileOf(req, 'avatar');
  const data = { name, title: v.str(req.body.title, 150), bio: v.str(req.body.bio, 3000), is_demo: req.body.is_demo ? 1 : 0, user_id: userId };
  if (av) { if (ex) removeFile(ex.avatar); data.avatar = publicUrl(av); }
  const keys = Object.keys(data);
  if (ex) (await db.prepare(`UPDATE instructors SET ${keys.map((k) => k + '=@' + k).join(',')} WHERE id=@id`).run({ ...data, id: ex.id }));
  else (await db.prepare(`INSERT INTO instructors(${keys.join(',')}) VALUES(${keys.map((k) => '@' + k).join(',')})`).run(data));
  req.flash('success', 'تم حفظ المدرب');
  res.redirect('/admin/instructors');
});
router.post('/instructors/:id/delete', async (req, res) => {
  const n = (await db.prepare('SELECT COUNT(*) c FROM courses WHERE instructor_id=?').get(Number(req.params.id))).c;
  if (n) req.flash('error', 'انقل دورات هذا المدرب لمدرب آخر قبل حذفه');
  else (await db.prepare('DELETE FROM instructors WHERE id=?').run(Number(req.params.id)));
  res.redirect('/admin/instructors');
});

// الإعلانات والتنبيهات
router.get('/announcements', async (req, res) => res.render('admin/announcements', { title: 'الإعلانات والتنبيهات', list: (await db.prepare('SELECT * FROM announcements ORDER BY id DESC').all()) }));
router.post('/announcements', async (req, res) => {
  const title = v.str(req.body.title, 200);
  const link = v.str(req.body.link, 300);
  if (!title) return res.redirect('/admin/announcements');
  (await db.prepare('INSERT INTO announcements(title,body,link) VALUES(?,?,?)').run(title, v.str(req.body.body, 1000), /^(\/|https:\/\/)/.test(link) ? link : null));
  res.redirect('/admin/announcements');
});
router.post('/announcements/:id', async (req, res) => {
  if (req.body.action === 'delete') (await db.prepare('DELETE FROM announcements WHERE id=?').run(Number(req.params.id)));
  else (await db.prepare('UPDATE announcements SET active=1-active WHERE id=?').run(Number(req.params.id)));
  res.redirect('/admin/announcements');
});

// التقييمات
router.get('/reviews', async (req, res) => {
  const flagged = req.query.flagged === '1';
  const list = (await db.prepare(`SELECT r.*, u.name user_name, u.email, c.title course_title,
    EXISTS(SELECT 1 FROM enrollments e WHERE e.user_id=r.user_id AND e.course_id=r.course_id) verified
    FROM reviews r JOIN users u ON u.id=r.user_id JOIN courses c ON c.id=r.course_id ${flagged ? 'WHERE r.flagged=1' : ''} ORDER BY r.flagged DESC, r.id DESC LIMIT 300`).all());
  res.render('admin/reviews', { title: 'إدارة التقييمات', list, flagged });
});
router.post('/reviews/:id', async (req, res) => {
  const id = Number(req.params.id); const a = req.body.action;
  if (a === 'hide') (await db.prepare("UPDATE reviews SET status=CASE status WHEN 'visible' THEN 'hidden' ELSE 'visible' END WHERE id=?").run(id));
  if (a === 'flag') (await db.prepare("UPDATE reviews SET flagged=1, flag_reason=COALESCE(flag_reason,'مشبوه — من الإدارة') WHERE id=?").run(id));
  if (a === 'unflag') (await db.prepare('UPDATE reviews SET flagged=0, flag_reason=NULL WHERE id=?').run(id));
  if (a === 'delete') (await db.prepare('DELETE FROM reviews WHERE id=?').run(id));
  back(req, res, '/admin/reviews');
});

// الرسائل
router.get('/messages', async (req, res) => {
  const list = (await db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT 300').all());
  (await db.prepare('UPDATE messages SET is_read=1 WHERE is_read=0').run());
  res.render('admin/messages', { title: 'رسائل التواصل', list });
});

// التقارير
router.get('/reports', async (req, res) => {
  const daily = (await db.prepare(`WITH d AS (SELECT to_char(g, 'YYYY-MM-DD') x FROM generate_series((now() AT TIME ZONE 'UTC')::date - 29, (now() AT TIME ZONE 'UTC')::date, interval '1 day') g)
    SELECT x AS k, (SELECT COUNT(*) FROM orders WHERE status='paid' AND substr(paid_at,1,10)=x) n, (SELECT COALESCE(SUM(total),0) FROM orders WHERE status='paid' AND substr(paid_at,1,10)=x) s,
    (SELECT COALESCE(SUM(vat),0) FROM orders WHERE status='paid' AND substr(paid_at,1,10)=x) vat FROM d ORDER BY x DESC`).all());
  const monthly = (await db.prepare(`WITH m AS (SELECT to_char(date_trunc('month', now() AT TIME ZONE 'UTC') - make_interval(months => i), 'YYYY-MM') k FROM generate_series(0, 11) i)
    SELECT k, (SELECT COUNT(*) FROM orders WHERE status='paid' AND substr(paid_at,1,7)=m.k) n,
    (SELECT COALESCE(SUM(total),0) FROM orders WHERE status='paid' AND substr(paid_at,1,7)=m.k) s,
    (SELECT COALESCE(SUM(vat),0) FROM orders WHERE status='paid' AND substr(paid_at,1,7)=m.k) vat FROM m ORDER BY k DESC`).all());
  const byCourse = (await db.prepare(`SELECT MAX(oi.title) title, COUNT(*) n, SUM(oi.price) s FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.status='paid' GROUP BY oi.item_type, oi.item_id ORDER BY s DESC`).all());
  if (req.query.csv) {
    const rows = req.query.csv === 'monthly' ? monthly : daily;
    res.set('Content-Type', 'text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="mahara-${req.query.csv}.csv"`);
    return res.send('﻿الفترة,عدد الطلبات,الإيراد,الضريبة\n' + rows.map((r) => `${r.k},${r.n},${r.s},${r.vat.toFixed(2)}`).join('\n'));
  }
  res.render('admin/reports', { title: 'تقارير المبيعات', daily, monthly, byCourse });
});

// الإعدادات والنسخ الاحتياطي
router.get('/settings', async (req, res) => {
  const keys = ['seller_name', 'vat_number', 'vat_rate', 'contact_email', 'contact_phone'];
  const s = {}; for (const k of keys) s[k] = await db.setting(k, '');
  res.render('admin/settings', { title: 'الإعدادات', s, mode: pay.mode(), webhookUrl: res.locals.baseUrl + '/webhooks/moyasar' });
});
router.post('/settings', async (req, res) => {
  db.setSetting('seller_name', v.str(req.body.seller_name, 120));
  db.setSetting('vat_number', v.str(req.body.vat_number, 20).replace(/\D/g, ''));
  db.setSetting('vat_rate', String(v.num(req.body.vat_rate, 0, 100) ?? 15));
  db.setSetting('contact_email', v.email(req.body.contact_email) || '');
  db.setSetting('contact_phone', v.str(req.body.contact_phone, 30));
  req.flash('success', 'تم حفظ الإعدادات');
  res.redirect('/admin/settings');
});
// تصدير نسخة كاملة من البيانات (JSON) — قاعدة Netlify تحتفظ أيضاً بنسخ تلقائية
const EXPORT_TABLES = ['users', 'categories', 'instructors', 'courses', 'modules', 'lessons', 'attachments', 'enrollments', 'lesson_progress', 'quiz_questions', 'quiz_attempts', 'certificates', 'favorites', 'reviews', 'coupons', 'plans', 'orders', 'order_items', 'payments', 'subscriptions', 'announcements', 'messages', 'settings'];
router.get('/export', async (req, res) => {
  const out = { exported_at: new Date().toISOString(), tables: {} };
  for (const t of EXPORT_TABLES) out.tables[t] = await db.prepare(`SELECT * FROM ${t}`).all();
  out.tables.users.forEach((u) => delete u.password_hash);
  res.set('Content-Disposition', `attachment; filename="mahara-backup-${new Date().toISOString().slice(0, 10)}.json"`).json(out);
});

module.exports = router;
