// نسخ احتياطي لقاعدة البيانات — يُشغّل من لوحة الإدارة أو يومياً: npm run backup
require('./env');
const path = require('path');
const fs = require('fs');
const db = require('./db');

async function run(keep = 14) {
  const dir = path.join(db.DATA_DIR, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `mahara-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.db`);
  await db.backup(file);
  const all = fs.readdirSync(dir).filter((f) => f.endsWith('.db')).sort();
  all.slice(0, Math.max(0, all.length - keep)).forEach((f) => fs.unlinkSync(path.join(dir, f)));
  return file;
}

if (require.main === module) run().then((f) => console.log('Backup:', f));
module.exports = { run };
