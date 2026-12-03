// رفع الملفات: الصور عامة، الفيديوهات والمرفقات خاصة (تُقدَّم فقط عبر مسارات تتحقق من الصلاحية)
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const { verifyCsrf } = require('./lib');

const PUB = path.join(db.DATA_DIR, 'uploads', 'public');
const PRIV = path.join(db.DATA_DIR, 'uploads', 'private');
fs.mkdirSync(PUB, { recursive: true });
fs.mkdirSync(PRIV, { recursive: true });

const RULES = {
  image: { dir: PUB, exts: ['.jpg', '.jpeg', '.png', '.webp'], max: 5 * 1024 * 1024 },
  video: { dir: PRIV, exts: ['.mp4', '.webm', '.mov', '.m4v'], max: 4 * 1024 * 1024 * 1024 },
  file: { dir: PRIV, exts: ['.pdf', '.zip', '.docx', '.xlsx', '.pptx', '.txt', '.png', '.jpg', '.jpeg', '.mp3', '.psd', '.blend', '.unitypackage'], max: 500 * 1024 * 1024 },
};

// fields: { fieldName: 'image'|'video'|'file' }
function upload(fields) {
  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, RULES[fields[file.fieldname]].dir),
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + path.extname(file.originalname).toLowerCase()),
  });
  const maxSize = Math.max(...Object.values(fields).map((k) => RULES[k].max));
  const mw = multer({
    storage, limits: { fileSize: maxSize, files: Object.keys(fields).length, fields: 60 },
    fileFilter: (req, file, cb) => {
      const kind = fields[file.fieldname];
      if (!kind) return cb(new Error('حقل غير متوقع'));
      const ok = RULES[kind].exts.includes(path.extname(file.originalname).toLowerCase());
      cb(ok ? null : new Error('نوع الملف غير مسموح'), ok);
    },
  }).fields(Object.keys(fields).map((name) => ({ name, maxCount: 1 })));
  return [
    (req, res, next) => mw(req, res, (err) => {
      if (err) { req.flash('error', err.message === 'File too large' ? 'حجم الملف أكبر من المسموح' : err.message); return res.redirect(req.get('referer') || '/'); }
      // التحقق من الحجم لكل نوع
      for (const [name, files] of Object.entries(req.files || {})) {
        const f = files[0];
        if (f.size > RULES[fields[name]].max) { fs.unlinkSync(f.path); req.flash('error', 'حجم الملف أكبر من المسموح'); return res.redirect(req.get('referer') || '/'); }
      }
      next();
    }),
    (req, res, next) => verifyCsrf(req, res, (e) => {
      if (e) return next(e);
      next();
    }),
  ];
}

const fileOf = (req, name) => (req.files && req.files[name] && req.files[name][0]) || null;
const publicUrl = (f) => '/uploads/public/' + f.filename;

function removeFile(p) {
  if (!p) return;
  const base = path.basename(p);
  for (const d of [PUB, PRIV]) { const f = path.join(d, base); if (fs.existsSync(f)) fs.unlinkSync(f); }
}

module.exports = { upload, fileOf, publicUrl, removeFile };
