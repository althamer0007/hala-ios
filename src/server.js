require('./env');
const express = require('express');
const path = require('path');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const db = require('./db');
const { seed } = require('./seed');
const lib = require('./lib');


const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      'script-src': ["'self'", 'https://cdn.moyasar.com', "'unsafe-inline'"],
      'style-src': ["'self'", "'unsafe-inline'", 'https://cdn.moyasar.com', 'https://fonts.googleapis.com'],
      'font-src': ["'self'", 'https://fonts.gstatic.com', 'data:'],
      'img-src': ["'self'", 'data:', 'blob:', 'https:'],
      'media-src': ["'self'", 'blob:', 'https:'],
      'frame-src': ["'self'", 'https://www.youtube.com', 'https://player.vimeo.com', 'https://*.moyasar.com', 'https:'],
      'connect-src': ["'self'", 'https://api.moyasar.com', 'https://*.moyasar.com'],
      'form-action': ["'self'", 'https://*.moyasar.com', 'https:'],
      'upgrade-insecure-requests': process.env.NODE_ENV === 'production' ? [] : null,
    },
  },
  crossOriginEmbedderPolicy: false,
}));

// Webhook يحتاج الجسم الخام قبل أي معالجة
app.use('/webhooks', express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: false, limit: '200kb' }));
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());
app.use('/static', express.static(path.join(__dirname, '..', 'public', 'static'), { maxAge: '7d' }));

// تجهيز قاعدة البيانات والبيانات الأولية مرة واحدة لكل تشغيل
let seeded = null;
app.use(async (req, res, next) => {
  if (!seeded) seeded = seed().catch((e) => { seeded = null; throw e; });
  try { await seeded; next(); } catch (e) { next(e); }
});
app.use(lib.sessionMiddleware);
app.use(lib.localsMiddleware);
app.use(lib.csrfMiddleware);

app.use(require('./routes/public'));
app.use(require('./routes/auth'));
app.use(require('./routes/shop'));
app.use(require('./routes/learn'));
app.use(require('./routes/account'));
app.use('/admin', require('./routes/admin'));

app.use((req, res) => res.status(404).render('error', { title: 'الصفحة غير موجودة', message: 'الصفحة التي تبحث عنها غير موجودة أو تم نقلها.' }));
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return;
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).render('error', { title: 'الملف كبير', message: 'حجم الملف أكبر من المسموح.' });
  res.status(500).render('error', { title: 'خطأ', message: 'حدث خطأ غير متوقع. حاول مرة أخرى.' });
});


const PORT = Number(process.env.PORT || 3000);
if (require.main === module) {
  app.listen(PORT, () => console.log(`مهارة تعمل على http://localhost:${PORT}  (وضع الدفع: ${require('./payments').mode()})`));
}
module.exports = app;
