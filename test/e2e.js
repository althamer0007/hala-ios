// اختبار شامل لكل العمليات: npm test
// يشغّل الخادم على قاعدة بيانات مؤقتة ويختبر الرحلة كاملة.
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3456;
const BASE = `http://localhost:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'mahara-test-'));
let pass = 0, fail = 0;
const ok = (cond, name) => { if (cond) { pass++; console.log('  ✓', name); } else { fail++; console.log('  ✗', name); } };

class Client {
  constructor() { this.jar = {}; this.csrf = null; }
  cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  store(res) {
    for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
      const [kv] = c.split(';'); const [k, v] = kv.split('=');
      if (v === '' || /Expires=Thu, 01 Jan 1970/.test(c)) delete this.jar[k]; else this.jar[k] = v;
    }
  }
  async req(method, url, body, opts = {}) {
    const headers = { cookie: this.cookie(), ...(opts.headers || {}) };
    let payload;
    if (body instanceof FormData) payload = body;
    else if (opts.json) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    else if (body) { headers['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams(body).toString(); }
    const res = await fetch(BASE + url, { method, headers, body: payload, redirect: 'manual' });
    this.store(res);
    const text = await res.text();
    const m = text.match(/<meta name="csrf" content="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location'), headers: res.headers };
  }
  get(u, o) { return this.req('GET', u, null, o); }
  async post(u, body = {}, o) { if (!this.csrf) await this.get('/'); return this.req('POST', u, body instanceof FormData ? body : { _csrf: this.csrf, ...body }, o); }
  async follow(r) { let x = r; let n = 0; while (x.location && n++ < 6) x = await this.get(x.location); return x; }
}

async function waitUp() { for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/robots.txt'); return; } catch { await new Promise((r) => setTimeout(r, 200)); } } throw new Error('server did not start'); }

(async () => {
  const srv = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, PORT, DATA_DIR: DATA, ADMIN_EMAIL: 'admin@test.sa', ADMIN_PASSWORD: 'AdminPass123', NODE_ENV: 'development', MOYASAR_SECRET_KEY: '', MOYASAR_PUBLISHABLE_KEY: '', MOYASAR_WEBHOOK_SECRET: 'whsec_test_123' }, cwd: path.join(__dirname, '..') });
  let logs = ''; srv.stdout.on('data', (d) => (logs += d)); srv.stderr.on('data', (d) => (logs += d));
  try {
    await waitUp();
    const guest = new Client();

    console.log('\n[1] الصفحات العامة');
    for (const u of ['/', '/courses', '/courses?q=' + encodeURIComponent('الذكاء'), '/courses?category=games&sort=price_asc', '/courses?level=advanced', '/courses?min=30&max=50&sort=rating', '/courses?instructor=2', '/course/ai-from-zero', '/pricing', '/instructors', '/instructor/1', '/about', '/contact', '/faq', '/privacy', '/terms', '/refund', '/verify', '/login', '/register', '/forgot', '/cart', '/sitemap.xml', '/robots.txt', '/cover/5.svg']) {
      const r = await guest.get(u); ok(r.status === 200, `${u} → ${r.status}`);
    }
    const s1 = await guest.get('/courses?q=' + encodeURIComponent('برمجة'));
    ok(s1.text.includes('تعلم البرمجة للمبتدئين'), 'البحث بالاسم يعمل');
    const s2 = await guest.get('/courses?category=business&sort=price_asc');
    ok(s2.text.indexOf('أساسيات الإدارة المالية الشخصية') < s2.text.indexOf('أساسيات العمل المصرفي'), 'الترتيب حسب السعر يعمل');
    const home = await guest.get('/');
    ok(home.text.includes('تعلم مهارة اليوم') && home.text.includes('لا توجد تقييمات بعد'), 'الرئيسية بدون تقييمات وهمية');
    ok((await guest.get('/admin')).status === 302, 'لوحة الإدارة محمية للزوار');
    ok((await guest.get('/dashboard')).status === 302, 'لوحة الطالب تتطلب دخول');
    ok((await guest.get('/nope')).status === 404, 'صفحة 404');
    ok((await guest.req('POST', '/contact', { name: 'x', email: 'a@b.cc', body: 'hello there' })).status === 403, 'رفض نموذج بدون CSRF');
    ok((await guest.post('/contact', { name: 'زائر', email: 'v@test.sa', subject: 'سؤال', body: 'متى تنزل الدورات؟' })).status === 302, 'نموذج اتصل بنا');

    console.log('\n[2] التسجيل وتسجيل الدخول');
    const st = new Client();
    await st.get('/register');
    let r = await st.post('/register', { name: 'سارة', email: 'bad', password: '123', password2: '1' });
    ok(r.status === 400, 'رفض بيانات تسجيل غير صالحة');
    r = await st.post('/register', { name: 'سارة أحمد', email: 'sara@test.sa', password: 'Sara12345', password2: 'Sara12345', agree: '1' });
    ok(r.status === 302 && r.location === '/dashboard', 'إنشاء حساب طالب');
    r = await st.get('/dashboard'); ok(r.status === 200 && r.text.includes('سارة'), 'لوحة الطالب تعمل');
    const dup = new Client(); await dup.get('/register');
    r = await dup.post('/register', { name: 'x y', email: 'sara@test.sa', password: 'Sara12345', password2: 'Sara12345', agree: '1' });
    ok(r.status === 400, 'منع تكرار البريد');

    const admin = new Client(); await admin.get('/login');
    r = await admin.post('/login', { email: 'admin@test.sa', password: 'AdminPass123' });
    ok(r.status === 302 && r.location === '/admin', 'دخول المدير');
    ok((await st.get('/admin')).status === 404, 'الطالب لا يرى لوحة الإدارة');

    console.log('\n[3] الكوبونات والسلة والدفع');
    await admin.get('/admin/coupons');
    r = await admin.post('/admin/coupons', { code: 'TEST20', type: 'percent', value: '20', max_uses: '5' });
    ok(r.status === 302, 'إنشاء كوبون');
    await st.get('/course/ai-from-zero');
    r = await st.post('/cart/add', { type: 'course', id: '1' }); ok(r.status === 302, 'إضافة دورة للسلة');
    r = await st.post('/cart/add', { type: 'course', id: '2' });
    r = await st.get('/cart'); ok(r.text.includes('تعلم الذكاء الاصطناعي من الصفر') && r.text.includes('احتراف كتابة البرومبتات'), 'السلة تعرض العناصر');
    r = await st.post('/cart/coupon', { code: 'WRONG' }); r = await st.follow(r); ok(r.text.includes('الكوبون غير صالح'), 'رفض كوبون خاطئ');
    r = await st.post('/cart/coupon', { code: 'test20' }); r = await st.get('/cart');
    ok(r.text.includes('70.4'), 'تطبيق الكوبون (88 − 20% = 70.4)');
    r = await st.post('/cart/remove', { type: 'course', id: '2' });
    r = await st.get('/checkout'); ok(r.status === 200 && r.text.includes('39.2'), 'صفحة إتمام الطلب (49 − 20%)');
    r = await st.post('/checkout', { agree: '1' }); ok(r.status === 302 && r.location.startsWith('/pay/'), 'إنشاء الطلب');
    const orderNo = r.location.split('/').pop();
    r = await st.get(r.location); ok(r.text.includes('بوابة محاكاة'), 'صفحة الدفع (محاكاة)');

    // محاولات احتيال: رابط نجاح مزيف من المتصفح
    r = await st.get(`/payments/callback?order=${orderNo}&id=fake-payment-123&status=paid`);
    r = await st.get('/learn/ai-from-zero'); ok(r.status === 403, 'رابط نجاح مزيف لا يفتح الدورة');
    const other = new Client(); await other.get('/register');
    await other.post('/register', { name: 'علي', email: 'ali@test.sa', password: 'Ali123456', password2: 'Ali123456', agree: '1' });
    await other.get('/');
    r = await other.post(`/pay/${orderNo}/simulate`, { result: 'success' }); ok(r.status === 404, 'لا يمكن دفع طلب مستخدم آخر');
    r = await guest.req('POST', '/webhooks/moyasar', { type: 'payment_paid', data: { id: 'x' } }, { json: true }); ok(r.status === 401, 'Webhook بدون رمز سري مرفوض');
    r = await guest.req('POST', '/webhooks/moyasar', { secret_token: 'wrong_token_12', type: 'payment_paid', data: { id: 'x' } }, { json: true }); ok(r.status === 401, 'Webhook برمز خاطئ مرفوض');

    r = await st.post(`/pay/${orderNo}/simulate`, { result: 'fail' }); r = await st.follow(r);
    ok(r.text.includes('لم تتم عملية الدفع'), 'محاكاة رفض البطاقة');
    ok((await st.get('/learn/ai-from-zero')).status === 403, 'الدورة مقفلة بعد فشل الدفع');
    r = await st.post('/checkout', { agree: '1' }); const orderNo2 = r.location.split('/').pop();
    r = await st.post(`/pay/${orderNo2}/simulate`, { result: 'success' }); r = await st.follow(r);
    ok(r.text.includes('تم الدفع بنجاح'), 'محاكاة دفع ناجح');
    r = await st.get('/learn/ai-from-zero'); ok(r.status === 302 && r.location.includes('/lesson/'), 'الدورة فُتحت للمشتري');
    ok((await other.get('/learn/ai-from-zero')).status === 403, 'الدورة غير مفتوحة لحساب آخر');
    r = await st.get('/invoice/' + orderNo2); ok(r.status === 200 && r.text.includes('فاتورة ضريبية') && r.text.includes('data:image/png'), 'الفاتورة الإلكترونية مع QR');
    ok((await other.get('/invoice/' + orderNo2)).status === 404, 'لا يمكن رؤية فاتورة الغير');
    r = await st.get('/dashboard/orders'); ok(r.text.includes(orderNo2), 'سجل المشتريات');
    r = await st.post(`/pay/${orderNo2}/simulate`, { result: 'success' }); ok(r.status === 302, 'إعادة الدفع لطلب مدفوع لا تكرر');
    const cp = await admin.get('/admin/coupons'); ok(cp.text.includes('1 / 5'), 'عدّاد استخدام الكوبون');

    console.log('\n[4] المحتوى، الفيديو المحمي، التقدم، الاختبار، الشهادة');
    await admin.get('/admin/courses/1/content');
    const fd = new FormData();
    fd.append('_csrf', admin.csrf); fd.append('module_id', '1'); fd.append('title', 'درس فيديو تجريبي للاختبار'); fd.append('minutes', '3'); fd.append('seconds', '0');
    fd.append('video_url', 'https://youtu.be/dQw4w9WgXcQ');
    r = await admin.post('/admin/courses/1/lessons', fd); ok(r.status === 302, 'إضافة درس برابط فيديو');
    const bad = new FormData(); bad.append('_csrf', admin.csrf); bad.append('title', 'x'); bad.append('file', new Blob(['MZ']), 'evil.exe');
    r = await admin.post('/admin/courses/1/attachments', bad); r = await admin.follow(r); ok(r.text.includes('نوع الملف غير مسموح'), 'رفض ملف غير مسموح');
    const content = await admin.get('/admin/courses/1/content');
    const allIds = [...content.text.matchAll(/\?lesson=(\d+)#lesson-form/g)].map((m) => Number(m[1]));
    const vidLesson = Math.max(...allIds);
    r = await st.get(`/learn/ai-from-zero/lesson/${vidLesson}`); ok(r.text.includes('youtube.com/embed/dQw4w9WgXcQ'), 'المشتري يشاهد الفيديو');
    ok((await other.get(`/learn/ai-from-zero/lesson/${vidLesson}`)).status === 403, 'الدرس محمي عن غير المشتري');
    ok((await guest.get(`/learn/ai-from-zero/lesson/${vidLesson}`)).status === 302, 'الدرس محمي عن الزائر');

    // مرفق
    const af = new FormData(); af.append('_csrf', admin.csrf); af.append('title', 'ملخص الدورة'); af.append('file', new Blob(['%PDF-1.4 test']), 'summary.pdf');
    r = await admin.post('/admin/courses/1/attachments', af); ok(r.status === 302, 'رفع مرفق');
    const lp = await st.get(`/learn/ai-from-zero/lesson/${vidLesson}`);
    const attId = (lp.text.match(/\/media\/attachment\/(\d+)/) || [])[1];
    ok(attId && (await st.get('/media/attachment/' + attId)).status === 200, 'تحميل المرفق للمشتري');
    ok((await other.get('/media/attachment/' + attId)).status === 403, 'المرفق محمي');

    // حفظ نقطة التوقف
    r = await st.req('POST', '/api/progress', { lesson_id: vidLesson, position: 1.5 }, { json: true, headers: { 'x-csrf-token': st.csrf } });
    ok(r.status === 200 && JSON.parse(r.text).ok, 'حفظ موضع المشاهدة');
    r = await st.get('/learn/ai-from-zero'); ok(r.location && r.location.endsWith('/lesson/' + vidLesson), 'فتح الدورة يعود لآخر درس');

    // أسئلة الاختبار
    await admin.post('/admin/courses/1/questions', { question: 'ما هو الذكاء الاصطناعي؟', opt0: 'برنامج يحاكي التفكير', opt1: 'جهاز طباعة', opt2: '', opt3: 'نوع طعام', correct: '0' });
    await admin.post('/admin/courses/1/questions', { question: 'هل البرومبت مهم؟', opt0: 'لا', opt1: 'نعم', correct: '1' });
    r = await st.get('/learn/ai-from-zero/quiz'); ok(r.text.includes('أكمل جميع الدروس أولاً'), 'الاختبار يتطلب إكمال الدروس');
    // إكمال كل الدروس
    const learnPage = await st.get(`/learn/ai-from-zero/lesson/${vidLesson}`);
    const ids = [...new Set([...learnPage.text.matchAll(/\/learn\/ai-from-zero\/lesson\/(\d+)"/g)].map((m) => m[1]))];
    for (const id of ids) await st.post(`/learn/ai-from-zero/lesson/${id}/complete`);
    r = await st.get('/course/ai-from-zero'); ok(r.text.includes('100%'), 'نسبة التقدم 100%');
    r = await st.get('/learn/ai-from-zero/quiz');
    const qids = [...r.text.matchAll(/name="q(\d+)"/g)].map((m) => m[1]);
    const uq = [...new Set(qids)];
    r = await st.post('/learn/ai-from-zero/quiz', Object.fromEntries(uq.map((q) => ['q' + q, '2'])));
    ok(r.text.includes('لم تجتز الاختبار'), 'رسوب في الاختبار لا يصدر شهادة');
    r = await st.post('/learn/ai-from-zero/quiz', { ['q' + uq[0]]: '0', ['q' + uq[1]]: '1' });
    ok(r.text.includes('اجتزت الاختبار'), 'نجاح في الاختبار');
    const code = (r.text.match(/\/certificate\/(MH-[A-F0-9]{5}-[A-F0-9]{5})/) || [])[1];
    ok(!!code, 'إصدار شهادة برقم فريد ' + code);
    r = await guest.get('/certificate/' + code); ok(r.status === 200 && r.text.includes('سارة أحمد') && r.text.includes('تعلم الذكاء الاصطناعي من الصفر'), 'صفحة الشهادة');
    r = await guest.get('/verify?code=' + code); ok(r.text.includes('شهادة صحيحة'), 'التحقق من الشهادة');
    r = await guest.get('/verify?code=MH-00000-00000'); ok(r.text.includes('لا توجد شهادة'), 'رقم شهادة غير موجود');
    r = await st.get('/dashboard/certificates'); ok(r.text.includes(code), 'الشهادة في لوحة الطالب');
    r = await st.get('/dashboard/courses?f=completed'); ok(r.text.includes('تعلم الذكاء الاصطناعي من الصفر'), 'الدورات المكتملة');

    console.log('\n[5] التقييمات والمفضلة');
    r = await other.post('/course/1/review', { rating: '5', comment: 'تقييم مزيف' }); r = await other.follow(r);
    ok(r.text.includes('للطلاب المسجلين'), 'غير المشتري لا يستطيع التقييم');
    r = await st.post('/course/1/review', { rating: '5', comment: 'دورة ممتازة ومرتبة' }); ok(r.status === 302, 'تقييم طالب مشترٍ');
    r = await guest.get('/course/ai-from-zero'); ok(r.text.includes('دورة ممتازة ومرتبة'), 'التقييم يظهر في الدورة');
    const rid = (r.text.match(/\/review\/(\d+)\/report/) || [])[1];
    r = await other.post(`/review/${rid || 1}/report`, { reason: 'مشكوك فيه' }); ok(r.status === 302, 'الإبلاغ عن تقييم');
    r = await admin.get('/admin/reviews?flagged=1'); ok(r.text.includes('مشكوك فيه'), 'البلاغ يظهر للإدارة');
    const av = new FormData(); av.append('_csrf', st.csrf); av.append('name', 'سارة أحمد'); av.append('email', 'sara@test.sa'); av.append('phone', '');
    av.append('avatar', new Blob([Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')], { type: 'image/png' }), 'me.png');
    r = await st.post('/dashboard/profile', av); r = await st.get('/dashboard/profile'); const avUrl = (r.text.match(/\/uploads\/public\/[a-f0-9]+\.png/) || [])[0];
    ok(avUrl && (await guest.get(avUrl)).status === 200, 'رفع الصورة الشخصية وعرضها');
    r = await st.post('/favorite/3'); r = await st.get('/dashboard/favorites'); ok(r.text.includes('صناعة الصور بالذكاء الاصطناعي'), 'المفضلة');

    console.log('\n[6] الاشتراكات');
    ok((await other.get('/learn/english-from-zero')).status === 403, 'قبل الاشتراك: مقفلة');
    r = await other.post('/plan/1/subscribe'); ok(r.location === '/checkout', 'اختيار باقة');
    r = await other.post('/checkout', { agree: '1' }); const subOrder = r.location.split('/').pop();
    await other.post(`/pay/${subOrder}/simulate`, { result: 'success' });
    r = await other.get('/learn/english-from-zero'); ok(r.status === 302, 'بعد الاشتراك: الدورة مفتوحة');
    r = await other.get('/dashboard/subscription'); ok(r.text.includes('فعّال'), 'صفحة اشتراكي');
    r = await other.post('/subscription/cancel'); r = await other.get('/dashboard/subscription'); ok(r.text.includes('ملغى'), 'إلغاء الاشتراك (بدون خصم)');
    ok((await other.get('/learn/english-from-zero')).status === 302, 'الوصول مستمر حتى نهاية الفترة');

    console.log('\n[7] لوحة الإدارة');
    for (const u of ['/admin', '/admin/courses', '/admin/courses/new', '/admin/courses/1/edit', '/admin/courses/1/content', '/admin/users', '/admin/orders', '/admin/payments', '/admin/coupons', '/admin/plans', '/admin/certificates', '/admin/instructors', '/admin/reviews', '/admin/announcements', '/admin/messages', '/admin/reports', '/admin/settings']) {
      r = await admin.get(u); ok(r.status === 200, `${u} → ${r.status}`);
    }
    r = await admin.get('/admin'); ok(r.text.includes('130.4') || r.text.includes('39.2'), 'الإيرادات محسوبة من الطلبات الحقيقية');
    r = await admin.get('/admin/reports?csv=monthly'); ok(r.headers.get('content-type').includes('text/csv'), 'تصدير التقرير CSV');
    r = await admin.post('/admin/courses/prices', { price_5: '75' }); r = await guest.get('/course/ai-commercial-ads'); ok(r.text.includes('75 ر.س'), 'تعديل الأسعار من الإدارة');
    await admin.post('/admin/plans/1', { name: 'الاشتراك الشهري', price: '45', days: '30', active: '1' });
    r = await guest.get('/pricing'); ok(r.text.includes('45 ر.س'), 'تعديل سعر الاشتراك');
    const nc = new FormData(); nc.append('_csrf', admin.csrf); nc.append('title', 'دورة جديدة للاختبار'); nc.append('title_en', 'New Test Course'); nc.append('category_id', '1'); nc.append('instructor_id', '1'); nc.append('price', '25'); nc.append('level', 'beginner'); nc.append('short_desc', 'وصف'); nc.append('published', '1'); nc.append('learn', 'نقطة 1\nنقطة 2');
    r = await admin.post('/admin/courses/new', nc); ok(r.status === 302 && r.location.includes('/content'), 'إضافة دورة جديدة');
    r = await guest.get('/course/new-test-course'); ok(r.status === 200, 'الدورة الجديدة منشورة');
    await admin.post('/admin/announcements', { title: 'إعلان اختبار', body: 'خصم', link: '/courses' });
    r = await guest.get('/'); ok(r.text.includes('إعلان اختبار'), 'نشر إعلان على الموقع');
    r = await admin.post('/admin/courses/1/delete'); r = await admin.follow(r); ok(r.text.includes('لا يمكن حذف دورة لها طلاب'), 'حماية حذف دورة لها طلاب');
    r = await admin.get('/admin/export'); ok(r.status === 200 && JSON.parse(r.text).tables.courses.length >= 33 && !r.text.includes('password_hash'), 'تصدير نسخة البيانات');
    const certList = await admin.get('/admin/certificates'); const cid = (certList.text.match(/\/admin\/certificates\/(\d+)/) || [])[1];
    await admin.post('/admin/certificates/' + cid); r = await guest.get('/verify?code=' + code); ok(r.text.includes('ملغاة'), 'إلغاء الشهادة ينعكس على التحقق');
    await admin.post('/admin/certificates/' + cid);

    console.log('\n[8] المدرب والاسترداد والأمان');
    const sara = await admin.get('/admin/users?q=sara'); const saraId = (sara.text.match(/\/admin\/users\/(\d+)/) || [])[1];
    await admin.post('/admin/instructors', { id: '1', name: 'مدرب تجريبي — الذكاء الاصطناعي', title: 't', bio: '', email: 'ali@test.sa', is_demo: '1' });
    await other.get('/');
    r = await other.get('/admin/courses'); ok(r.status === 200 && r.text.includes('احتراف كتابة البرومبتات') && !r.text.includes('تعلم اللغة الإنجليزية من الصفر'), 'المدرب يرى دوراته فقط');
    ok((await other.get('/admin/users')).status === 404, 'المدرب لا يصل لإدارة الطلاب');
    ok((await other.get('/admin/courses/30/content')).status === 404, 'المدرب لا يعدّل دورة غيره');
    const ord = await admin.get('/admin/orders?status=paid'); const oid = [...ord.text.matchAll(/\/admin\/orders\/(\d+)/g)].map((m) => m[1]).pop();
    r = await admin.post(`/admin/orders/${oid}/refund`); ok(r.status === 302, 'تسجيل استرداد');
    ok((await st.get('/learn/ai-from-zero')).status === 403, 'سحب الوصول بعد الاسترداد');
    const lock = new Client(); await lock.get('/login');
    for (let i = 0; i < 5; i++) await lock.post('/login', { email: 'sara@test.sa', password: 'wrong' + i });
    r = await lock.post('/login', { email: 'sara@test.sa', password: 'Sara12345' }); ok(r.status === 401 && r.text.includes('إيقاف الدخول مؤقتاً'), 'قفل الحساب بعد 5 محاولات خاطئة');
    r = await guest.get('/login?next=//evil.com'); ok(!r.text.includes('evil.com'), 'منع إعادة التوجيه الخارجي');
    r = await guest.get('/'); ok(/content-security-policy/i.test([...r.headers.keys()].join(',')), 'ترويسات الأمان (CSP)');
    r = await guest.get('/lang/en'); r = await guest.get('/'); ok(r.text.includes('dir="ltr"') && r.text.includes('Browse courses'), 'دعم اللغة الإنجليزية');
  } catch (e) { fail++; console.error(e); console.log(logs.slice(-3000)); }
  finally {
    srv.kill();
    console.log(`\nالنتيجة: ${pass} نجح، ${fail} فشل`);
    process.exit(fail ? 1 : 0);
  }
})();
