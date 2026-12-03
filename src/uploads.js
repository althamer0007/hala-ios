// رفع الملفات إلى Netlify Blobs (محلياً: مجلد data/blobs). الصور عامة، المرفقات خاصة تُقدَّم بعد التحقق من الصلاحية.
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { verifyCsrf } = require('./lib');

const MAX = 4 * 1024 * 1024; // حد Netlify Functions لحجم الطلب
const RULES = {
  image: { prefix: 'public/', exts: ['.jpg', '.jpeg', '.png', '.webp'] },
  file: { prefix: 'private/', exts: ['.pdf', '.zip', '.docx', '.xlsx', '.pptx', '.txt', '.png', '.jpg', '.jpeg', '.mp3'] },
};
const TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf', '.zip': 'application/zip', '.txt': 'text/plain; charset=utf-8', '.mp3': 'audio/mpeg' };

const onNetlify = () => !!(process.env.NETLIFY_BLOBS_CONTEXT || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY);
let store = null;
function blobStore() {
  if (!store) store = require('@netlify/blobs').getStore({ name: 'mahara-uploads', region: 'eu-central-1', consistency: 'strong' });
  return store;
}
const LOCAL = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'blobs');

// خارج Netlify ومع قاعدة Postgres (مثل Render + Neon): الملفات تُحفظ داخل قاعدة البيانات لتبقى دائمة
const inDb = () => !onNetlify() && !!process.env.DATABASE_URL;
const db = () => require('./db');
const storage = {
  async put(key, buf, contentType) {
    if (inDb()) return db().prepare('INSERT INTO files(key,data,content_type) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data, content_type=excluded.content_type').run(key, buf, contentType);
    if (onNetlify()) return blobStore().set(key, buf, { metadata: { contentType } });
    const f = path.join(LOCAL, key); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf);
  },
  async get(key) {
    if (inDb()) {
      const r = await db().prepare('SELECT data, content_type FROM files WHERE key=?').get(key);
      return r ? { data: Buffer.from(r.data), contentType: r.content_type } : null;
    }
    if (onNetlify()) {
      const e = await blobStore().getWithMetadata(key, { type: 'arrayBuffer' });
      return e ? { data: Buffer.from(e.data), contentType: (e.metadata && e.metadata.contentType) || 'application/octet-stream' } : null;
    }
    const f = path.join(LOCAL, key);
    return fs.existsSync(f) ? { data: fs.readFileSync(f), contentType: TYPES[path.extname(f)] || 'application/octet-stream' } : null;
  },
  async del(key) {
    if (!key) return;
    if (inDb()) return db().prepare('DELETE FROM files WHERE key=?').run(key);
    if (onNetlify()) return blobStore().delete(key);
    const f = path.join(LOCAL, key); if (fs.existsSync(f)) fs.unlinkSync(f);
  },
};

// fields: { fieldName: 'image'|'file' }
function upload(fields) {
  const mw = multer({
    storage: multer.memoryStorage(), limits: { fileSize: MAX, files: Object.keys(fields).length, fields: 60 },
    fileFilter: (req, file, cb) => {
      const kind = fields[file.fieldname];
      if (!kind) return cb(new Error('حقل غير متوقع'));
      const ok = RULES[kind].exts.includes(path.extname(file.originalname).toLowerCase());
      cb(ok ? null : new Error('نوع الملف غير مسموح'), ok);
    },
  }).fields(Object.keys(fields).map((name) => ({ name, maxCount: 1 })));
  return [
    (req, res, next) => mw(req, res, (err) => {
      if (err) { req.flash('error', err.message === 'File too large' ? 'حجم الملف أكبر من 4 ميغابايت' : err.message); return res.redirect(req.get('referer') || '/'); }
      next();
    }),
    (req, res, next) => verifyCsrf(req, res, next),
    async (req, res, next) => {
      try {
        for (const [name, files] of Object.entries(req.files || {})) {
          const f = files[0]; const ext = path.extname(f.originalname).toLowerCase();
          f.filename = RULES[fields[name]].prefix + crypto.randomBytes(16).toString('hex') + ext;
          await storage.put(f.filename, f.buffer, TYPES[ext] || 'application/octet-stream');
          f.buffer = null;
        }
        next();
      } catch (e) { next(e); }
    },
  ];
}

const fileOf = (req, name) => (req.files && req.files[name] && req.files[name][0]) || null;
const publicUrl = (f) => '/uploads/' + f.filename;
// يقبل: '/uploads/public/x.png' أو 'private/x.pdf'
const keyOf = (p) => (p ? String(p).replace(/^\/uploads\//, '') : null);
const removeFile = (p) => { const k = keyOf(p); if (k && /^(public|private)\//.test(k)) storage.del(k).catch(() => {}); };

module.exports = { upload, fileOf, publicUrl, removeFile, storage, keyOf };
