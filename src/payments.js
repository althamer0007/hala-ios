// منطق الطلبات والدفع. الدورة لا تُفتح إلا بعد تحقق الخادم من حالة الدفع لدى البوابة (ميسّر).
const crypto = require('crypto');
const db = require('./db');

const MOYASAR_API = 'https://api.moyasar.com/v1';

function mode() {
  if (process.env.MOYASAR_SECRET_KEY && process.env.MOYASAR_PUBLISHABLE_KEY) return 'moyasar';
  if (process.env.NODE_ENV !== 'production') return 'simulator';
  return 'disabled';
}

function round2(n) { return Math.round(n * 100) / 100; }

function validateCoupon(code, subtotal) {
  if (!code) return { discount: 0 };
  const c = db.prepare('SELECT * FROM coupons WHERE code=? COLLATE NOCASE').get(String(code).trim());
  if (!c || !c.active) return { error: 'الكوبون غير صالح' };
  if (c.expires_at && new Date(c.expires_at) < new Date()) return { error: 'انتهت صلاحية الكوبون' };
  if (c.max_uses && c.used >= c.max_uses) return { error: 'تم استنفاد استخدامات الكوبون' };
  let discount = c.type === 'percent' ? subtotal * (Math.min(c.value, 100) / 100) : c.value;
  discount = round2(Math.min(discount, subtotal));
  return { coupon: c, discount };
}

// يحسب محتويات السلة من قاعدة البيانات (لا يُوثق بأي سعر قادم من المتصفح)
function resolveCart(cart, userId) {
  const items = [];
  for (const it of cart || []) {
    if (it.type === 'course') {
      const c = db.prepare('SELECT id,title,price,slug FROM courses WHERE id=? AND published=1').get(it.id);
      if (!c) continue;
      if (userId) {
        const en = db.prepare("SELECT 1 FROM enrollments WHERE user_id=? AND course_id=? AND source!='subscription'").get(userId, c.id);
        if (en) continue; // مشتراة مسبقاً
      }
      items.push({ type: 'course', id: c.id, title: c.title, price: c.price, slug: c.slug });
    } else if (it.type === 'plan') {
      const p = db.prepare('SELECT id,name,price FROM plans WHERE id=? AND active=1').get(it.id);
      if (p) items.push({ type: 'plan', id: p.id, title: p.name, price: p.price });
    }
  }
  const subtotal = round2(items.reduce((s, i) => s + i.price, 0));
  return { items, subtotal };
}

function vatOf(total) {
  const rate = Number(db.setting('vat_rate', '15')) / 100;
  return round2(total - total / (1 + rate));
}

function createOrder(userId, cart, couponCode) {
  const { items, subtotal } = resolveCart(cart, userId);
  if (!items.length) return { error: 'السلة فارغة' };
  const cp = validateCoupon(couponCode, subtotal);
  if (cp.error) return { error: cp.error };
  const total = round2(subtotal - cp.discount);
  const number = 'MH-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const tx = db.transaction(() => {
    const id = db.prepare('INSERT INTO orders(number,user_id,subtotal,discount,total,vat,coupon_code,status,gateway) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(number, userId, subtotal, cp.discount, total, vatOf(total), cp.coupon ? cp.coupon.code : null, 'pending', mode()).lastInsertRowid;
    const ins = db.prepare('INSERT INTO order_items(order_id,item_type,item_id,title,price) VALUES(?,?,?,?,?)');
    items.forEach((i) => ins.run(id, i.type, i.id, i.title, i.price));
    return id;
  });
  const orderId = tx();
  return { order: db.prepare('SELECT * FROM orders WHERE id=?').get(orderId) };
}

function logPayment(orderId, gateway, gatewayId, event, status, amount, raw) {
  db.prepare('INSERT INTO payments(order_id,gateway,gateway_id,event,status,amount,raw) VALUES(?,?,?,?,?,?,?)')
    .run(orderId, gateway, gatewayId, event, status, amount, raw ? JSON.stringify(raw).slice(0, 8000) : null);
}

// تنفيذ الطلب بعد التأكد من الدفع — آمن للتكرار (idempotent)
function fulfillOrder(orderId, gateway, gatewayId) {
  const tx = db.transaction(() => {
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    if (!o) throw new Error('order not found');
    if (o.status === 'paid') return o;
    db.prepare("UPDATE orders SET status='paid', paid_at=datetime('now'), payment_id=?, gateway=? WHERE id=?").run(gatewayId, gateway, orderId);
    const items = db.prepare('SELECT * FROM order_items WHERE order_id=?').all(orderId);
    for (const it of items) {
      if (it.item_type === 'course') {
        db.prepare(`INSERT INTO enrollments(user_id,course_id,source,order_id) VALUES(?,?,'purchase',?)
          ON CONFLICT(user_id,course_id) DO UPDATE SET source='purchase', order_id=excluded.order_id`).run(o.user_id, it.item_id, orderId);
      } else if (it.item_type === 'plan') {
        const plan = db.prepare('SELECT * FROM plans WHERE id=?').get(it.item_id);
        const cur = db.prepare("SELECT ends_at FROM subscriptions WHERE user_id=? AND status IN ('active','cancelled') AND ends_at>datetime('now') ORDER BY ends_at DESC LIMIT 1").get(o.user_id);
        const start = cur ? cur.ends_at : db.prepare("SELECT datetime('now') d").get().d;
        const end = db.prepare('SELECT datetime(?, ?) d').get(start, `+${plan.days} days`).d;
        db.prepare("INSERT INTO subscriptions(user_id,plan_id,order_id,status,starts_at,ends_at) VALUES(?,?,?,'active',?,?)").run(o.user_id, plan.id, orderId, start, end);
      }
    }
    if (o.coupon_code) db.prepare('UPDATE coupons SET used=used+1 WHERE code=?').run(o.coupon_code);
    return db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  });
  return tx();
}

async function fetchMoyasarPayment(paymentId) {
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(String(paymentId))) throw new Error('bad payment id');
  const auth = Buffer.from(process.env.MOYASAR_SECRET_KEY + ':').toString('base64');
  const r = await fetch(`${MOYASAR_API}/payments/${encodeURIComponent(paymentId)}`, { headers: { Authorization: `Basic ${auth}` } });
  if (!r.ok) throw new Error('moyasar fetch failed: ' + r.status);
  return r.json();
}

// التحقق من الدفع عبر واجهة ميسّر من الخادم — لا يُعتمد على أي معامل في رابط المتصفح
async function verifyMoyasarPayment(paymentId, event = 'callback') {
  const p = await fetchMoyasarPayment(paymentId);
  const orderId = Number(p.metadata && p.metadata.order_id);
  const o = orderId && db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
  logPayment(o ? o.id : null, 'moyasar', p.id, event, p.status, p.amount / 100, { id: p.id, status: p.status, amount: p.amount, currency: p.currency, source: p.source && { type: p.source.type, company: p.source.company, message: p.source.message } });
  if (!o) return { ok: false, reason: 'order_not_found' };
  if (p.status === 'paid' && p.currency === 'SAR' && p.amount === Math.round(o.total * 100)) {
    return { ok: true, order: fulfillOrder(o.id, 'moyasar', p.id) };
  }
  if (['failed', 'voided'].includes(p.status) && o.status === 'pending') {
    db.prepare("UPDATE orders SET status='failed', payment_id=? WHERE id=?").run(p.id, o.id);
  }
  return { ok: false, order: o, reason: p.status === 'paid' ? 'amount_mismatch' : p.status, message: p.source && p.source.message };
}

module.exports = { mode, resolveCart, validateCoupon, createOrder, fulfillOrder, verifyMoyasarPayment, logPayment, vatOf, round2 };
