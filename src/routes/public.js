const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const db = require('../db');
const { listCourses, getCourse, courseAccess, progressFor, v, activeSubscription } = require('../lib');
const { coverSvg } = require('../covers');

const SORTS = {
  bestselling: 'sales DESC, students DESC, c.id',
  newest: 'c.created_at DESC, c.id DESC',
  rating: 'COALESCE(rating,0) DESC, reviews_count DESC',
  price_asc: 'c.price ASC',
  price_desc: 'c.price DESC',
};

router.get('/', async (req, res) => {
  const bestsellers = await listCourses('c.published=1', [], SORTS.bestselling, 8);
  const newest = await listCourses('c.published=1', [], SORTS.newest, 8);
  const categories = (await db.prepare('SELECT cat.*, (SELECT COUNT(*) FROM courses c WHERE c.category_id=cat.id AND c.published=1) n FROM categories cat ORDER BY sort').all());
  const reviews = (await db.prepare(`SELECT r.*, u.name user_name, c.title course_title, c.slug FROM reviews r JOIN users u ON u.id=r.user_id JOIN courses c ON c.id=r.course_id
    WHERE r.status='visible' AND r.flagged=0 AND r.comment IS NOT NULL AND r.comment!='' ORDER BY r.rating DESC, r.id DESC LIMIT 6`).all());
  const stats = {
    courses: (await db.prepare('SELECT COUNT(*) c FROM courses WHERE published=1').get()).c,
    students: (await db.prepare("SELECT COUNT(*) c FROM users WHERE role='student'").get()).c,
    lessons: (await db.prepare('SELECT COUNT(*) c FROM lessons l JOIN courses c ON c.id=l.course_id WHERE c.published=1').get()).c,
    certificates: (await db.prepare('SELECT COUNT(*) c FROM certificates WHERE revoked=0').get()).c,
  };
  const anySales = (await db.prepare("SELECT COUNT(*) c FROM orders WHERE status='paid'").get()).c > 0;
  res.render('home', { title: 'مهارة MAHARA | تعلم مهارة اليوم', bestsellers, newest, categories, reviews, stats, anySales });
});

router.get('/courses', async (req, res) => {
  const q = v.str(req.query.q, 100);
  const where = ['c.published=1']; const params = [];
  if (q) {
    where.push('(c.title LIKE ? OR c.title_en LIKE ? OR c.short_desc LIKE ? OR cat.name_ar LIKE ? OR cat.name_en LIKE ? OR i.name LIKE ?)');
    const like = `%${q}%`; params.push(like, like, like, like, like, like);
  }
  if (req.query.category) { where.push('cat.slug=?'); params.push(v.str(req.query.category, 40)); }
  if (['beginner', 'intermediate', 'advanced'].includes(req.query.level)) { where.push('c.level=?'); params.push(req.query.level); }
  const min = v.num(req.query.min, 0, 100000), max = v.num(req.query.max, 0, 100000);
  if (min !== null && req.query.min !== '') { where.push('c.price>=?'); params.push(min); }
  if (max !== null && req.query.max !== '') { where.push('c.price<=?'); params.push(max); }
  const ins = v.int(req.query.instructor, 1);
  if (ins) { where.push('c.instructor_id=?'); params.push(ins); }
  if (req.query.sub === '1') where.push('c.in_subscription=1');
  const sort = SORTS[req.query.sort] ? req.query.sort : 'bestselling';
  const courses = await listCourses(where.join(' AND '), params, SORTS[sort], 200);
  const categories = (await db.prepare('SELECT * FROM categories ORDER BY sort').all());
  const instructors = (await db.prepare('SELECT id,name FROM instructors ORDER BY name').all());
  const curCat = categories.find((c) => c.slug === req.query.category);
  res.render('courses', {
    title: curCat ? `${curCat.name_ar} | مهارة` : q ? `نتائج البحث: ${q}` : 'جميع الدورات | مهارة',
    courses, categories, instructors, query: req.query, q, sort, curCat,
  });
});

router.get('/category/:slug', async (req, res) => res.redirect(301, '/courses?category=' + encodeURIComponent(req.params.slug)));

router.get('/course/:slug', async (req, res) => {
  const course = await getCourse('c.slug=?', req.params.slug);
  if (!course || (!course.published && !(req.user && req.user.role === 'admin'))) return res.status(404).render('error', { title: 'غير موجودة', message: 'الدورة غير موجودة.' });
  const modules = (await db.prepare('SELECT * FROM modules WHERE course_id=? ORDER BY sort,id').all(course.id));
  const lessons = (await db.prepare('SELECT id,module_id,title,duration_sec,is_preview,(video_path IS NOT NULL OR video_url IS NOT NULL) has_video FROM lessons WHERE course_id=? ORDER BY sort,id').all(course.id));
  modules.forEach((m) => (m.lessons = lessons.filter((l) => l.module_id === m.id)));
  const reviews = (await db.prepare(`SELECT r.*, u.name user_name FROM reviews r JOIN users u ON u.id=r.user_id WHERE r.course_id=? AND r.status='visible' ORDER BY r.id DESC LIMIT 30`).all(course.id));
  const access = await courseAccess(req.user, course);
  const progress = req.user && access.ok ? await progressFor(req.user.id, course.id) : null;
  const fav = req.user ? !!(await db.prepare('SELECT 1 FROM favorites WHERE user_id=? AND course_id=?').get(req.user.id, course.id)) : false;
  const myReview = req.user ? (await db.prepare('SELECT * FROM reviews WHERE user_id=? AND course_id=?').get(req.user.id, course.id)) : null;
  const canReview = req.user && access.ok && access.via !== 'staff';
  const attachmentsCount = (await db.prepare('SELECT COUNT(*) c FROM attachments WHERE course_id=?').get(course.id)).c;
  const quizCount = (await db.prepare('SELECT COUNT(*) c FROM quiz_questions WHERE course_id=?').get(course.id)).c;
  const inCart = (req.session.data.cart || []).some((i) => i.type === 'course' && i.id === course.id);
  const related = await listCourses('c.category_id=? AND c.id!=? AND c.published=1', [course.category_id, course.id], 'c.id', 4);
  const promoLesson = !course.promo_video ? lessons.find((l) => l.is_preview && l.has_video) : null;
  res.render('course', {
    title: `${course.title} | مهارة`, course, modules, reviews, access, progress, fav, myReview, canReview, attachmentsCount, quizCount, inCart, related, promoLesson,
    learn: JSON.parse(course.learn || '[]'), requirements: JSON.parse(course.requirements || '[]'),
    meta: { description: course.short_desc, image: `/cover/${course.id}.svg` },
  });
});

router.get('/cover/:id.svg', async (req, res) => {
  const course = await getCourse('c.id=?', Number(req.params.id));
  if (!course) return res.status(404).end();
  if (course.cover) return res.redirect(course.cover);
  res.set('Content-Type', 'image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(coverSvg(course));
});

router.get('/instructors', async (req, res) => {
  const instructors = (await db.prepare('SELECT i.*, (SELECT COUNT(*) FROM courses c WHERE c.instructor_id=i.id AND c.published=1) n FROM instructors i ORDER BY n DESC').all());
  res.render('instructors', { title: 'المدربون | مهارة', instructors });
});
router.get('/instructor/:id', async (req, res) => {
  const ins = (await db.prepare('SELECT * FROM instructors WHERE id=?').get(Number(req.params.id)));
  if (!ins) return res.status(404).render('error', { title: 'غير موجود', message: 'المدرب غير موجود.' });
  const courses = await listCourses('c.instructor_id=? AND c.published=1', [ins.id]);
  res.render('instructor', { title: `${ins.name} | مهارة`, ins, courses });
});

router.get('/pricing', async (req, res) => {
  const plans = (await db.prepare('SELECT * FROM plans WHERE active=1 ORDER BY price').all());
  const subCount = (await db.prepare('SELECT COUNT(*) c FROM courses WHERE in_subscription=1 AND published=1').get()).c;
  res.render('pricing', { title: 'الاشتراكات | مهارة', plans, subCount, sub: req.user ? await activeSubscription(req.user.id) : null });
});

for (const page of ['about', 'faq', 'privacy', 'terms', 'refund']) {
  router.get('/' + page, async (req, res) => res.render('pages/' + page, { title: res.locals.t(page) + ' | مهارة' }));
}

router.get('/contact', async (req, res) => res.render('pages/contact', { title: 'اتصل بنا | مهارة', form: {} }));
router.post('/contact', rateLimit({ windowMs: 15 * 60e3, max: 5, validate: false }), async (req, res) => {
  const name = v.str(req.body.name, 100), email = v.email(req.body.email), subject = v.str(req.body.subject, 150), body = v.str(req.body.body, 3000);
  if (!name || !email || body.length < 5) {
    req.flash('error', 'تأكد من تعبئة الاسم والبريد والرسالة بشكل صحيح');
    return res.render('pages/contact', { title: 'اتصل بنا', form: req.body, flash: [{ type: 'error', msg: 'تأكد من تعبئة الاسم والبريد والرسالة بشكل صحيح' }] });
  }
  (await db.prepare('INSERT INTO messages(name,email,subject,body) VALUES(?,?,?,?)').run(name, email, subject, body));
  req.flash('success', 'وصلتنا رسالتك، سنرد عليك قريباً');
  res.redirect('/contact');
});

router.get('/verify', async (req, res) => {
  const code = v.str(req.query.code, 40).toUpperCase();
  const cert = code ? (await db.prepare('SELECT * FROM certificates WHERE code=?').get(code)) : null;
  res.render('verify', { title: 'التحقق من الشهادة | مهارة', code, cert, searched: !!code });
});

router.get('/lang/:l', async (req, res) => {
  res.cookie('lang', req.params.l === 'en' ? 'en' : 'ar', { maxAge: 365 * 864e5, sameSite: 'lax' });
  const back = req.get('referer');
  res.redirect(back && back.startsWith(res.locals.baseUrl) ? back : '/');
});

router.get('/robots.txt', async (req, res) => res.type('text').send(`User-agent: *\nDisallow: /admin\nDisallow: /dashboard\nDisallow: /learn\nDisallow: /checkout\nSitemap: ${res.locals.baseUrl}/sitemap.xml\n`));
router.get('/sitemap.xml', async (req, res) => {
  const base = res.locals.baseUrl;
  const urls = ['/', '/courses', '/pricing', '/instructors', '/about', '/contact', '/faq', '/privacy', '/terms', '/refund', '/verify']
    .concat((await db.prepare('SELECT slug FROM courses WHERE published=1').all()).map((c) => '/course/' + c.slug))
    .concat((await db.prepare('SELECT slug FROM categories').all()).map((c) => '/courses?category=' + c.slug));
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${base}${u.replace(/&/g, '&amp;')}</loc></url>`).join('')}</urlset>`);
});

module.exports = router;
