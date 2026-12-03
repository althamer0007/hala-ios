// اختبار منطق التحقق من ميسّر بمحاكاة واجهة ميسّر (بدون إنترنت)
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mahara-moy-'));
process.env.MOYASAR_SECRET_KEY = 'sk_test_x'; process.env.MOYASAR_PUBLISHABLE_KEY = 'pk_test_x'; process.env.MOYASAR_WEBHOOK_SECRET = 'whsec_abcdef123456';
process.env.ADMIN_PASSWORD = 'AdminPass123';

const realFetch = global.fetch;
const fake = {};
global.fetch = async (url, opts) => {
  const m = String(url).match(/api\.moyasar\.com\/v1\/payments\/(.+)$/);
  if (!m) return realFetch(url, opts);
  if (!String(opts.headers.Authorization).startsWith('Basic ')) throw new Error('no auth');
  const p = fake[decodeURIComponent(m[1])];
  return { ok: !!p, status: p ? 200 : 404, json: async () => p };
};

const app = require('../src/server');
const db = require('../src/db');
const pay = require('../src/payments');
let pass = 0, fail = 0;
const ok = (c, n) => { c ? pass++ : fail++; console.log(c ? '  ✓' : '  ✗', n); };

(async () => {
  console.log('\n[ميسّر] التحقق من الدفع من الخادم');
  ok(pay.mode() === 'moyasar', 'الوضع = ميسّر عند وجود المفاتيح');
  const uid = db.prepare("INSERT INTO users(name,email,password_hash) VALUES('ت','t@t.sa','x')").run().lastInsertRowid;
  const mk = () => pay.createOrder(uid, [{ type: 'course', id: 3 }]).order;

  let o = mk();
  fake['pay-wrong-amount-1'] = { id: 'pay-wrong-amount-1', status: 'paid', amount: 100, currency: 'SAR', metadata: { order_id: String(o.id) } };
  let r = await pay.verifyMoyasarPayment('pay-wrong-amount-1');
  ok(!r.ok && db.prepare('SELECT status FROM orders WHERE id=?').get(o.id).status === 'pending', 'مبلغ غير مطابق لا يفتح الدورة');

  fake['pay-failed-0001'] = { id: 'pay-failed-0001', status: 'failed', amount: 5900, currency: 'SAR', metadata: { order_id: String(o.id) }, source: { message: 'INSUFFICIENT_FUNDS' } };
  r = await pay.verifyMoyasarPayment('pay-failed-0001');
  ok(!r.ok && db.prepare('SELECT status FROM orders WHERE id=?').get(o.id).status === 'failed', 'دفع فاشل يسجل الطلب كفاشل');

  o = mk();
  fake['pay-good-00001'] = { id: 'pay-good-00001', status: 'paid', amount: Math.round(o.total * 100), currency: 'SAR', metadata: { order_id: String(o.id) } };
  r = await pay.verifyMoyasarPayment('pay-good-00001');
  ok(r.ok && db.prepare('SELECT 1 FROM enrollments WHERE user_id=? AND course_id=3').get(uid), 'دفع ناجح ومطابق يفتح الدورة');
  r = await pay.verifyMoyasarPayment('pay-good-00001');
  ok(db.prepare('SELECT COUNT(*) c FROM enrollments WHERE user_id=?').get(uid).c === 1, 'التكرار (callback + webhook) آمن');

  // Webhook عبر HTTP
  const srv = app.listen(3457);
  o = mk();
  db.prepare('DELETE FROM enrollments WHERE user_id=?').run(uid);
  o = pay.createOrder(uid, [{ type: 'course', id: 3 }]).order;
  fake['pay-webhook-001'] = { id: 'pay-webhook-001', status: 'paid', amount: Math.round(o.total * 100), currency: 'SAR', metadata: { order_id: String(o.id) } };
  let res = await realFetch('http://localhost:3457/webhooks/moyasar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'payment_paid', secret_token: 'whsec_abcdef123456', data: { id: 'pay-webhook-001', status: 'paid' } }) });
  ok(res.status === 200 && db.prepare('SELECT status FROM orders WHERE id=?').get(o.id).status === 'paid', 'Webhook صحيح يؤكد الطلب');
  res = await realFetch('http://localhost:3457/webhooks/moyasar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'payment_paid', secret_token: 'whsec_WRONG_123456', data: { id: 'pay-webhook-001' } }) });
  ok(res.status === 401, 'Webhook برمز خاطئ مرفوض');
  srv.close();
  console.log(`\nالنتيجة: ${pass} نجح، ${fail} فشل`);
  process.exit(fail ? 1 : 0);
})();
