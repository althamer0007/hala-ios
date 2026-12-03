const router = require('express').Router();
const crypto = require('crypto');
const QRCode = require('qrcode');
const db = require('../db');
const pay = require('../payments');
const { requireAuth, v, activeSubscription } = require('../lib');

const cartOf = (req) => req.session.data.cart || [];

router.get('/cart', async (req, res) => {
  const { items, subtotal } = await pay.resolveCart(cartOf(req), req.user && req.user.id);
  const coupon = req.session.data.coupon || '';
  const cp = await pay.validateCoupon(coupon, subtotal);
  res.render('cart', { title: 'السلة | مهارة', items, subtotal, coupon, discount: cp.discount || 0, couponError: cp.error, total: pay.round2(subtotal - (cp.discount || 0)) });
});

router.post('/cart/add', async (req, res) => {
  const type = req.body.type === 'plan' ? 'plan' : 'course';
  const id = v.int(req.body.id, 1);
  let cart = cartOf(req);
  const exists = type === 'plan'
    ? (await db.prepare('SELECT 1 FROM plans WHERE id=? AND active=1').get(id))
    : (await db.prepare('SELECT 1 FROM courses WHERE id=? AND published=1').get(id));
  if (!exists) { req.flash('error', 'العنصر غير متاح'); return res.redirect(req.get('referer') || '/courses'); }
  if (type === 'plan') cart = cart.filter((i) => i.type !== 'plan'); // باقة واحدة فقط في السلة
  if (!cart.some((i) => i.type === type && i.id === id)) cart.push({ type, id });
  req.sessionSet('cart', cart);
  if (req.body.buy_now) return res.redirect('/checkout');
  req.flash('success', 'تمت الإضافة إلى السلة');
  res.redirect(req.body.back && /^\/(?!\/)/.test(req.body.back) ? req.body.back : '/cart');
});

router.post('/cart/remove', async (req, res) => {
  const id = v.int(req.body.id, 1);
  req.sessionSet('cart', cartOf(req).filter((i) => !(i.type === req.body.type && i.id === id)));
  res.redirect('/cart');
});

router.post('/cart/coupon', async (req, res) => {
  const code = v.str(req.body.code, 40);
  if (req.body.remove) { req.sessionSet('coupon', undefined); return res.redirect('/cart'); }
  const { subtotal } = await pay.resolveCart(cartOf(req), req.user && req.user.id);
  const cp = await pay.validateCoupon(code, subtotal);
  if (cp.error) req.flash('error', cp.error);
  else { req.sessionSet('coupon', cp.coupon.code); req.flash('success', `تم تطبيق الكوبون — خصم ${cp.discount} ر.س`); }
  res.redirect('/cart');
});

router.get('/checkout', requireAuth, async (req, res) => {
  const { items, subtotal } = await pay.resolveCart(cartOf(req), req.user.id);
  if (!items.length) { req.flash('info', 'سلتك فارغة'); return res.redirect('/courses'); }
  const coupon = req.session.data.coupon || '';
  const cp = await pay.validateCoupon(coupon, subtotal);
  const total = pay.round2(subtotal - (cp.discount || 0));
  res.render('checkout', { title: 'إتمام الطلب | مهارة', items, subtotal, discount: cp.discount || 0, coupon: cp.error ? '' : coupon, total, vat: await pay.vatOf(total) });
});

router.post('/checkout', requireAuth, async (req, res) => {
  if (pay.mode() === 'disabled') { req.flash('error', 'الدفع غير مفعّل حالياً'); return res.redirect('/checkout'); }
  if (!req.body.agree) { req.flash('error', 'يجب الموافقة على الشروط وسياسة الاسترجاع'); return res.redirect('/checkout'); }
  const r = await pay.createOrder(req.user.id, cartOf(req), req.session.data.coupon);
  if (r.error) { req.flash('error', r.error); return res.redirect('/cart'); }
  if (r.order.total === 0) { // طلب مجاني بالكامل بالكوبون
    await pay.fulfillOrder(r.order.id, 'coupon', 'FREE-' + r.order.number);
    await pay.logPayment(r.order.id, 'coupon', null, 'free', 'paid', 0, null);
    req.sessionSet('cart', []); req.sessionSet('coupon', undefined);
    return res.redirect('/orders/' + r.order.number);
  }
  res.redirect('/pay/' + r.order.number);
});

async function ownOrder(req, res) {
  const o = (await db.prepare('SELECT * FROM orders WHERE number=?').get(String(req.params.number)));
  if (!o || (o.user_id !== req.user.id && req.user.role !== 'admin')) { res.status(404).render('error', { title: 'غير موجود', message: 'الطلب غير موجود.' }); return null; }
  return o;
}

router.get('/pay/:number', requireAuth, async (req, res) => {
  const o = await ownOrder(req, res); if (!o) return;
  if (o.status === 'paid') return res.redirect('/orders/' + o.number);
  if (o.status !== 'pending') { req.flash('error', 'هذا الطلب لم يعد قابلاً للدفع. أنشئ طلباً جديداً من السلة.'); return res.redirect('/cart'); }
  const items = (await db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id));
  res.render('pay', {
    title: 'الدفع | مهارة', order: o, items, mode: pay.mode(),
    moyasar: {
      pk: process.env.MOYASAR_PUBLISHABLE_KEY || '', version: process.env.MOYASAR_FORM_VERSION || '1.15.0',
      applePay: process.env.MOYASAR_APPLE_PAY === '1', stcPay: process.env.MOYASAR_STC_PAY === '1',
      callback: `${res.locals.baseUrl}/payments/callback?order=${o.number}`,
      isTest: (process.env.MOYASAR_PUBLISHABLE_KEY || '').startsWith('pk_test'),
    },
  });
});

// يسجل معرف الدفع فور إنشائه (للمتابعة فقط — لا يفتح أي دورة)
router.post('/pay/:number/record', requireAuth, async (req, res) => {
  const o = await ownOrder(req, res); if (!o) return;
  const pid = v.str(req.body.id, 64);
  if (/^[a-zA-Z0-9-]{8,64}$/.test(pid)) await pay.logPayment(o.id, 'moyasar', pid, 'created', 'initiated', o.total, null);
  res.json({ ok: true });
});

// بوابة محاكاة — تعمل فقط في وضع التطوير بدون مفاتيح ميسّر
router.post('/pay/:number/simulate', requireAuth, async (req, res) => {
  if (pay.mode() !== 'simulator') return res.status(404).end();
  const o = await ownOrder(req, res); if (!o) return;
  if (o.status !== 'pending') return res.redirect('/orders/' + o.number);
  const simId = 'SIM-' + crypto.randomBytes(6).toString('hex');
  if (req.body.result === 'success') {
    await pay.logPayment(o.id, 'simulator', simId, 'simulate', 'paid', o.total, { note: 'محاكاة تطوير' });
    await pay.fulfillOrder(o.id, 'simulator', simId);
    req.sessionSet('cart', []); req.sessionSet('coupon', undefined);
  } else {
    await pay.logPayment(o.id, 'simulator', simId, 'simulate', 'failed', o.total, { note: 'محاكاة رفض البطاقة' });
    (await db.prepare("UPDATE orders SET status='failed' WHERE id=?").run(o.id));
  }
  res.redirect('/orders/' + o.number);
});

// العودة من ميسّر: نتجاهل status في الرابط ونسأل ميسّر مباشرة من الخادم
router.get('/payments/callback', requireAuth, async (req, res) => {
  const o = (await db.prepare('SELECT * FROM orders WHERE number=? AND user_id=?').get(String(req.query.order || ''), req.user.id));
  if (!o) return res.status(404).render('error', { title: 'غير موجود', message: 'الطلب غير موجود.' });
  if (pay.mode() !== 'moyasar') return res.redirect('/orders/' + o.number);
  try {
    const r = await pay.verifyMoyasarPayment(String(req.query.id || ''), 'callback');
    if (r.ok && r.order.id === o.id) { req.sessionSet('cart', []); req.sessionSet('coupon', undefined); }
    else if (r.message) req.flash('error', 'لم تتم عملية الدفع: ' + r.message);
  } catch (e) {
    console.error('callback verify', e.message);
    req.flash('error', 'تعذر التحقق من الدفع الآن. إن خُصم المبلغ سيتم تفعيل الدورة تلقائياً عند وصول تأكيد البوابة.');
  }
  res.redirect('/orders/' + o.number);
});

// Webhook من ميسّر — نتحقق من الرمز السري ثم نعيد جلب الدفع من واجهة ميسّر
router.post('/webhooks/moyasar', async (req, res) => {
  const secret = process.env.MOYASAR_WEBHOOK_SECRET || '';
  const got = String((req.body && req.body.secret_token) || '');
  const okToken = secret && got.length === secret.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(secret));
  if (!okToken) return res.status(401).json({ ok: false });
  const pid = req.body && req.body.data && req.body.data.id;
  if (!pid) return res.status(400).json({ ok: false });
  try {
    await pay.verifyMoyasarPayment(pid, 'webhook:' + String(req.body.type || ''));
    res.json({ ok: true });
  } catch (e) {
    console.error('webhook', e.message);
    res.status(500).json({ ok: false }); // ميسّر يعيد المحاولة
  }
});

router.get('/orders/:number', requireAuth, async (req, res) => {
  const o = await ownOrder(req, res); if (!o) return;
  const items = (await db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id));
  for (const i of items) { if (i.item_type === 'course') i.slug = ((await db.prepare('SELECT slug FROM courses WHERE id=?').get(i.item_id)) || {}).slug; }
  res.render('order', { title: `الطلب ${o.number} | مهارة`, order: o, items });
});

// فاتورة ضريبية مبسطة مع رمز QR (صيغة TLV لهيئة الزكاة والضريبة — المرحلة الأولى)
function zatcaTLV(fields) {
  const parts = fields.map((val, i) => { const b = Buffer.from(String(val), 'utf8'); return Buffer.concat([Buffer.from([i + 1, b.length]), b]); });
  return Buffer.concat(parts).toString('base64');
}
router.get('/invoice/:number', requireAuth, async (req, res) => {
  const o = await ownOrder(req, res); if (!o) return;
  if (o.status !== 'paid') { req.flash('info', 'الفاتورة تصدر بعد إتمام الدفع'); return res.redirect('/orders/' + o.number); }
  const items = (await db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id));
  const buyer = (await db.prepare('SELECT name,email FROM users WHERE id=?').get(o.user_id));
  const seller = (await db.setting('seller_name', 'مهارة MAHARA')), vatNo = (await db.setting('vat_number', ''));
  const ts = new Date(o.paid_at.replace(' ', 'T') + 'Z').toISOString();
  const qr = await QRCode.toDataURL(zatcaTLV([seller, vatNo || '-', ts, o.total.toFixed(2), o.vat.toFixed(2)]), { margin: 1, width: 180 });
  res.render('invoice', { title: `فاتورة ${o.number}`, order: o, items, buyer, seller, vatNo, qr, vatRate: (await db.setting('vat_rate', '15')) });
});

router.post('/plan/:id/subscribe', async (req, res) => {
  const id = v.int(req.params.id, 1);
  if (!(await db.prepare('SELECT 1 FROM plans WHERE id=? AND active=1').get(id))) return res.redirect('/pricing');
  const cart = cartOf(req).filter((i) => i.type !== 'plan');
  cart.push({ type: 'plan', id });
  req.sessionSet('cart', cart);
  res.redirect('/checkout');
});

router.post('/subscription/cancel', requireAuth, async (req, res) => {
  const sub = await activeSubscription(req.user.id);
  if (sub && sub.status === 'active') {
    (await db.prepare("UPDATE subscriptions SET status='cancelled', cancelled_at=now_txt() WHERE user_id=? AND status='active'").run(req.user.id));
    req.flash('success', 'تم إلغاء الاشتراك. يبقى وصولك فعّالاً حتى نهاية الفترة المدفوعة، ولن يُخصم أي مبلغ.');
  }
  res.redirect('/dashboard/subscription');
});

module.exports = router;
