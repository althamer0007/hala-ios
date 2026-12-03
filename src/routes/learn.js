const router = require('express').Router();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('../db');
const { requireAuth, getCourse, courseAccess, progressFor, v } = require('../lib');

const { storage, keyOf } = require('../uploads');

async function loadCourse(req, res) {
  const course = await getCourse('c.slug=?', req.params.slug);
  if (!course) { res.status(404).render('error', { title: 'غير موجودة', message: 'الدورة غير موجودة.' }); return null; }
  return course;
}

async function denied(res, course) {
  return res.status(403).render('error', { title: 'الدورة مقفلة', message: 'هذا المحتوى متاح بعد شراء الدورة أو الاشتراك.', link: { href: '/course/' + course.slug, text: 'صفحة الدورة' } });
}

async function courseTree(courseId, userId) {
  const modules = (await db.prepare('SELECT * FROM modules WHERE course_id=? ORDER BY sort,id').all(courseId));
  const lessons = (await db.prepare(`SELECT l.*, COALESCE(lp.completed,0) done, COALESCE(lp.position,0) position FROM lessons l
    LEFT JOIN lesson_progress lp ON lp.lesson_id=l.id AND lp.user_id=? WHERE l.course_id=? ORDER BY l.sort,l.id`).all(userId || 0, courseId));
  modules.forEach((m) => (m.lessons = lessons.filter((l) => l.module_id === m.id)));
  const flat = modules.flatMap((m) => m.lessons);
  return { modules, flat };
}

async function ensureEnrollment(user, course, access) {
  if (access.via === 'subscription' && !access.enrollment) {
    (await db.prepare("INSERT INTO enrollments(user_id,course_id,source) VALUES(?,?,'subscription') ON CONFLICT DO NOTHING").run(user.id, course.id));
  }
}

function genCode() {
  const a = crypto.randomBytes(5).toString('hex').toUpperCase();
  return `MH-${a.slice(0, 5)}-${a.slice(5)}`;
}

// إصدار الشهادة عند استيفاء المتطلبات: إكمال جميع الدروس + اجتياز الاختبار (إن وُجد)
async function tryIssueCertificate(user, course) {
  const prog = await progressFor(user.id, course.id);
  if (!prog.total || prog.done < prog.total) return null;
  const qCount = (await db.prepare('SELECT COUNT(*) c FROM quiz_questions WHERE course_id=?').get(course.id)).c;
  if (qCount) {
    const passed = (await db.prepare('SELECT 1 FROM quiz_attempts WHERE user_id=? AND course_id=? AND passed=1').get(user.id, course.id));
    if (!passed) return null;
  }
  (await db.prepare("UPDATE enrollments SET completed_at=COALESCE(completed_at, now_txt()) WHERE user_id=? AND course_id=?").run(user.id, course.id));
  let cert = (await db.prepare('SELECT * FROM certificates WHERE user_id=? AND course_id=?').get(user.id, course.id));
  if (!cert) {
    let code; do { code = genCode(); } while ((await db.prepare('SELECT 1 FROM certificates WHERE code=?').get(code)));
    (await db.prepare('INSERT INTO certificates(code,user_id,course_id,student_name,course_title,instructor_name) VALUES(?,?,?,?,?,?)')
      .run(code, user.id, course.id, user.name, course.title, course.instructor_name));
    cert = (await db.prepare('SELECT * FROM certificates WHERE code=?').get(code));
  }
  return cert;
}

router.get('/learn/:slug', requireAuth, async (req, res) => {
  const course = await loadCourse(req, res); if (!course) return;
  const access = await courseAccess(req.user, course);
  if (!access.ok) return denied(res, course);
  await ensureEnrollment(req.user, course, access);
  const en = (await db.prepare('SELECT last_lesson_id FROM enrollments WHERE user_id=? AND course_id=?').get(req.user.id, course.id));
  const { flat } = await courseTree(course.id, req.user.id);
  if (!flat.length) return res.render('error', { title: course.title, message: 'لم يُرفع محتوى هذه الدورة بعد. سيتم إشعارك عند إضافته.', link: { href: '/course/' + course.slug, text: 'صفحة الدورة' } });
  const target = (en && flat.find((l) => l.id === en.last_lesson_id)) || flat.find((l) => !l.done) || flat[0];
  res.redirect(`/learn/${course.slug}/lesson/${target.id}`);
});

router.get('/learn/:slug/lesson/:id', async (req, res) => {
  const course = await loadCourse(req, res); if (!course) return;
  const lesson = (await db.prepare('SELECT * FROM lessons WHERE id=? AND course_id=?').get(Number(req.params.id), course.id));
  if (!lesson) return res.status(404).render('error', { title: 'غير موجود', message: 'الدرس غير موجود.' });
  const access = await courseAccess(req.user, course);
  if (!access.ok && !lesson.is_preview) {
    if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
    return denied(res, course);
  }
  if (access.ok) {
    await ensureEnrollment(req.user, course, access);
    (await db.prepare('UPDATE enrollments SET last_lesson_id=? WHERE user_id=? AND course_id=?').run(lesson.id, req.user.id, course.id));
  }
  const { modules, flat } = await courseTree(course.id, req.user && req.user.id);
  const idx = flat.findIndex((l) => l.id === lesson.id);
  const cur = flat[idx];
  const attachments = access.ok ? (await db.prepare('SELECT * FROM attachments WHERE course_id=? ORDER BY id').all(course.id)) : [];
  const progress = req.user && access.ok ? await progressFor(req.user.id, course.id) : null;
  const qCount = (await db.prepare('SELECT COUNT(*) c FROM quiz_questions WHERE course_id=?').get(course.id)).c;
  const cert = req.user ? (await db.prepare('SELECT code FROM certificates WHERE user_id=? AND course_id=? AND revoked=0').get(req.user.id, course.id)) : null;
  res.render('learn', {
    title: `${lesson.title} | ${course.title}`, course, lesson: cur, modules, prev: flat[idx - 1], next: flat[idx + 1],
    access, attachments, progress, qCount, cert, embed: embedUrl(lesson.video_url),
  });
});

function embedUrl(url) {
  if (!url) return null;
  let m = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([\w-]{6,})/);
  if (m) return { type: 'iframe', src: `https://www.youtube.com/embed/${m[1]}?rel=0` };
  m = url.match(/vimeo\.com\/(?:video\/)?(\d+)/);
  if (m) return { type: 'iframe', src: `https://player.vimeo.com/video/${m[1]}` };
  if (/^https:\/\/(iframe|player)\.mediadelivery\.net\/(embed|play)\//.test(url)) return { type: 'iframe', src: url.replace('/play/', '/embed/') };
  if (/^https:\/\/.+\.(mp4|webm|m3u8)(\?.*)?$/i.test(url)) return { type: 'video', src: url };
  return { type: 'link', src: url };
}

// تحميل المرفقات المحمية (الفيديوهات على Netlify تُضاف كروابط بث خارجية)
router.get('/media/attachment/:id', requireAuth, async (req, res) => {
  const a = (await db.prepare('SELECT * FROM attachments WHERE id=?').get(Number(req.params.id)));
  if (!a) return res.status(404).end();
  const course = await getCourse('c.id=?', a.course_id);
  if (!(await courseAccess(req.user, course)).ok) return res.status(403).end();
  const f = await storage.get(keyOf(a.path));
  if (!f) return res.status(404).end();
  const name = encodeURIComponent(a.title + path.extname(a.path));
  res.set('Content-Type', f.contentType).set('Cache-Control', 'private, no-store').set('Content-Disposition', `attachment; filename*=UTF-8''${name}`).send(f.data);
});

// الصور العامة (أغلفة، صور شخصية، صور المدربين)
router.get('/uploads/public/:key', async (req, res) => {
  const key = 'public/' + path.basename(req.params.key);
  const f = await storage.get(key);
  if (!f) return res.status(404).end();
  res.set('Content-Type', f.contentType).set('Cache-Control', 'public, max-age=604800, immutable').send(f.data);
});

// حفظ التقدم ونقطة التوقف
router.post('/api/progress', requireAuth, async (req, res) => {
  const lesson = (await db.prepare('SELECT * FROM lessons WHERE id=?').get(v.int(req.body.lesson_id, 1)));
  if (!lesson) return res.status(404).json({ ok: false });
  const course = await getCourse('c.id=?', lesson.course_id);
  if (!(await courseAccess(req.user, course)).ok) return res.status(403).json({ ok: false });
  const position = v.num(req.body.position, 0, 1e6) || 0;
  const completed = req.body.completed ? 1 : 0;
  (await db.prepare(`INSERT INTO lesson_progress(user_id,lesson_id,position,completed,updated_at) VALUES(?,?,?,?,now_txt())
    ON CONFLICT(user_id,lesson_id) DO UPDATE SET position=excluded.position, completed=GREATEST(lesson_progress.completed, excluded.completed), updated_at=excluded.updated_at`)
    .run(req.user.id, lesson.id, position, completed));
  let cert = null;
  if (completed) cert = await tryIssueCertificate(req.user, course);
  res.json({ ok: true, progress: await progressFor(req.user.id, course.id), certificate: cert && cert.code });
});

router.post('/learn/:slug/lesson/:id/complete', requireAuth, async (req, res) => {
  const course = await loadCourse(req, res); if (!course) return;
  if (!(await courseAccess(req.user, course)).ok) return denied(res, course);
  const lesson = (await db.prepare('SELECT * FROM lessons WHERE id=? AND course_id=?').get(Number(req.params.id), course.id));
  if (!lesson) return res.status(404).end();
  (await db.prepare(`INSERT INTO lesson_progress(user_id,lesson_id,completed) VALUES(?,?,1) ON CONFLICT(user_id,lesson_id) DO UPDATE SET completed=1, updated_at=now_txt()`).run(req.user.id, lesson.id));
  const cert = await tryIssueCertificate(req.user, course);
  if (cert) { req.flash('success', 'مبروك! أكملت الدورة وصدرت شهادتك'); return res.redirect('/certificate/' + cert.code); }
  const { flat } = await courseTree(course.id, req.user.id);
  const next = flat[flat.findIndex((l) => l.id === lesson.id) + 1];
  if (next) return res.redirect(`/learn/${course.slug}/lesson/${next.id}`);
  const qCount = (await db.prepare('SELECT COUNT(*) c FROM quiz_questions WHERE course_id=?').get(course.id)).c;
  const p = await progressFor(req.user.id, course.id);
  if (qCount && p.done === p.total) { req.flash('success', 'أكملت جميع الدروس! بقي الاختبار النهائي للحصول على الشهادة'); return res.redirect(`/learn/${course.slug}/quiz`); }
  res.redirect(`/learn/${course.slug}/lesson/${lesson.id}`);
});

// الاختبار النهائي
router.get('/learn/:slug/quiz', requireAuth, async (req, res) => {
  const course = await loadCourse(req, res); if (!course) return;
  if (!(await courseAccess(req.user, course)).ok) return denied(res, course);
  const questions = (await db.prepare('SELECT id,question,options FROM quiz_questions WHERE course_id=? ORDER BY sort,id').all(course.id));
  questions.forEach((q) => (q.options = JSON.parse(q.options)));
  const progress = await progressFor(req.user.id, course.id);
  const attempts = (await db.prepare('SELECT * FROM quiz_attempts WHERE user_id=? AND course_id=? ORDER BY id DESC LIMIT 5').all(req.user.id, course.id));
  res.render('quiz', { title: `اختبار ${course.title}`, course, questions, progress, attempts, result: null });
});

router.post('/learn/:slug/quiz', requireAuth, async (req, res) => {
  const course = await loadCourse(req, res); if (!course) return;
  if (!(await courseAccess(req.user, course)).ok) return denied(res, course);
  const progress = await progressFor(req.user.id, course.id);
  if (progress.done < progress.total) { req.flash('error', 'أكمل جميع الدروس أولاً قبل الاختبار'); return res.redirect(`/learn/${course.slug}/quiz`); }
  const questions = (await db.prepare('SELECT * FROM quiz_questions WHERE course_id=? ORDER BY sort,id').all(course.id));
  if (!questions.length) return res.redirect(`/learn/${course.slug}`);
  let correct = 0;
  const review = questions.map((q) => {
    const ans = v.int(req.body['q' + q.id], 0, 20);
    const ok = ans === q.correct_index; if (ok) correct++;
    return { id: q.id, ok };
  });
  const score = Math.round((correct / questions.length) * 100);
  const passed = score >= course.pass_score ? 1 : 0;
  (await db.prepare('INSERT INTO quiz_attempts(user_id,course_id,score,passed) VALUES(?,?,?,?)').run(req.user.id, course.id, score, passed));
  const cert = passed ? await tryIssueCertificate(req.user, course) : null;
  const qs = questions.map((q) => ({ id: q.id, question: q.question, options: JSON.parse(q.options) }));
  const attempts = (await db.prepare('SELECT * FROM quiz_attempts WHERE user_id=? AND course_id=? ORDER BY id DESC LIMIT 5').all(req.user.id, course.id));
  res.render('quiz', { title: `نتيجة اختبار ${course.title}`, course, questions: qs, progress, attempts, result: { score, passed, correct, total: questions.length, review, cert } });
});

// الشهادة (عامة للتحقق)
router.get('/certificate/:code', async (req, res) => {
  const cert = (await db.prepare('SELECT * FROM certificates WHERE code=?').get(String(req.params.code).toUpperCase()));
  if (!cert) return res.status(404).render('error', { title: 'غير موجودة', message: 'لا توجد شهادة بهذا الرقم.' });
  res.render('certificate', { title: `شهادة ${cert.student_name}`, cert, layoutless: true });
});

// التقييمات
router.post('/course/:id/review', requireAuth, async (req, res) => {
  const course = await getCourse('c.id=?', Number(req.params.id));
  if (!course) return res.status(404).end();
  const access = await courseAccess(req.user, course);
  if (!access.ok || access.via === 'staff') { req.flash('error', 'التقييم متاح للطلاب المسجلين في الدورة فقط'); return res.redirect('/course/' + course.slug); }
  const rating = v.int(req.body.rating, 1, 5);
  if (!rating) { req.flash('error', 'اختر تقييماً من 1 إلى 5'); return res.redirect('/course/' + course.slug + '#reviews'); }
  const comment = v.str(req.body.comment, 1000);
  (await db.prepare(`INSERT INTO reviews(user_id,course_id,rating,comment) VALUES(?,?,?,?)
    ON CONFLICT(user_id,course_id) DO UPDATE SET rating=excluded.rating, comment=excluded.comment, created_at=now_txt()`).run(req.user.id, course.id, rating, comment));
  req.flash('success', 'شكراً لتقييمك');
  res.redirect('/course/' + course.slug + '#reviews');
});

router.post('/review/:id/report', requireAuth, async (req, res) => {
  const r = (await db.prepare('SELECT r.*, c.slug FROM reviews r JOIN courses c ON c.id=r.course_id WHERE r.id=?').get(Number(req.params.id)));
  if (!r) return res.status(404).end();
  (await db.prepare('UPDATE reviews SET flagged=1, flag_reason=? WHERE id=?').run(v.str(req.body.reason, 200) || 'بلاغ من مستخدم', r.id));
  req.flash('success', 'تم إرسال البلاغ للإدارة للمراجعة');
  res.redirect('/course/' + r.slug + '#reviews');
});

router.post('/favorite/:id', requireAuth, async (req, res) => {
  const c = (await db.prepare('SELECT id,slug FROM courses WHERE id=?').get(Number(req.params.id)));
  if (!c) return res.status(404).end();
  const has = (await db.prepare('SELECT 1 FROM favorites WHERE user_id=? AND course_id=?').get(req.user.id, c.id));
  if (has) (await db.prepare('DELETE FROM favorites WHERE user_id=? AND course_id=?').run(req.user.id, c.id));
  else (await db.prepare('INSERT INTO favorites(user_id,course_id) VALUES(?,?)').run(req.user.id, c.id));
  if (req.get('accept') === 'application/json') return res.json({ ok: true, fav: !has });
  const back = req.body.back && /^\/(?!\/)/.test(req.body.back) ? req.body.back : '/course/' + c.slug;
  res.redirect(back);
});

module.exports = router;
module.exports.tryIssueCertificate = tryIssueCertificate;
