// طبقة قاعدة البيانات: Postgres (Netlify Database) في الإنتاج، و PGlite محلياً للتطوير والاختبارات.
const { AsyncLocalStorage } = require('async_hooks');
const fs = require('fs');
const path = require('path');

const MIGRATIONS = path.join(__dirname, '..', 'netlify', 'database', 'migrations');
const txStore = new AsyncLocalStorage();
let backend = null; // { query(text, params) => {rows,rowCount}, connect?() }
let ready = null;

function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => '$' + ++i);
}

async function makeBackend() {
  const url = process.env.NETLIFY_DB_URL || process.env.DATABASE_URL;
  if (url || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY_BLOBS_CONTEXT) {
    const pg = require('pg');
    pg.types.setTypeParser(20, (v) => Number(v));
    pg.types.setTypeParser(1700, (v) => Number(v));
    let pool;
    if (url) pool = new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL_MAX || 4), idleTimeoutMillis: 30000 });
    else pool = require('@netlify/database').getDatabase().pool;
    // شبكة أمان: إن لم تُطبَّق الهجرات بعد، طبّقها (الملف آمن للتكرار)
    // الهجرات آمنة للتكرار: على Netlify تُطبَّق عند النشر، وفي غيره (Render/Neon) نطبّقها عند التشغيل
    const has = await pool.query("SELECT to_regclass('public.users') t");
    if (!has.rows[0].t || !process.env.NETLIFY) for (const f of fs.readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) await pool.query(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
    return {
      kind: 'pg',
      query: (t, p) => pool.query(t, p),
      async tx(fn) {
        const c = await pool.connect();
        try { await c.query('BEGIN'); const r = await fn({ query: (t, p) => c.query(t, p) }); await c.query('COMMIT'); return r; }
        catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
        finally { c.release(); }
      },
    };
  }
  // تطوير محلي: PGlite (Postgres داخل العملية)
  const mod = '@electric-sql/pglite';
  const { PGlite, types } = require(mod);
  const dir = process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'pg') : undefined;
  if (dir) fs.mkdirSync(dir, { recursive: true });
  const lite = new PGlite(dir, { parsers: { [types.INT8]: (v) => Number(v), [types.NUMERIC]: (v) => Number(v) } });
  await lite.waitReady;
  for (const f of fs.readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) await lite.exec(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
  let chain = Promise.resolve();
  return {
    kind: 'pglite',
    query: (t, p) => lite.query(t, p).then((r) => ({ rows: r.rows, rowCount: r.affectedRows ?? r.rows.length })),
    tx(fn) { // PGlite اتصال واحد — نسلسل المعاملات
      const run = chain.then(() => lite.transaction((t) => fn({ query: (q, p) => t.query(q, p).then((r) => ({ rows: r.rows, rowCount: r.affectedRows ?? r.rows.length })) })));
      chain = run.catch(() => {});
      return run;
    },
  };
}

async function q(sql, params = []) {
  if (!ready) ready = makeBackend().then((b) => (backend = b));
  await ready;
  const client = txStore.getStore() || backend;
  let text = toPg(sql);
  if (/^\s*INSERT\b/i.test(text) && !/\bRETURNING\b/i.test(text)) text += ' RETURNING *';
  return client.query(text, params.map((x) => (x === undefined ? null : typeof x === 'boolean' ? (x ? 1 : 0) : x)));
}

const db = {
  prepare(sql) {
    return {
      get: async (...p) => (await q(sql, p)).rows[0],
      all: async (...p) => (await q(sql, p)).rows,
      run: async (...p) => {
        if (p.length === 1 && p[0] && typeof p[0] === 'object' && !Array.isArray(p[0]) && /@\w+/.test(sql)) {
          // معاملات مسمّاة @name
          const obj = p[0]; const vals = [];
          const s = sql.replace(/@(\w+)/g, (_, k) => { vals.push(obj[k]); return '?'; });
          const r = await q(s, vals);
          return { changes: r.rowCount, lastInsertRowid: r.rows[0] && r.rows[0].id };
        }
        const r = await q(sql, p);
        return { changes: r.rowCount, lastInsertRowid: r.rows[0] && r.rows[0].id };
      },
    };
  },
  exec: (sql) => q(sql),
  // معاملة: كل الاستعلامات داخل fn تمر على نفس الاتصال
  async transaction(fn) {
    if (txStore.getStore()) return fn();
    if (!ready) ready = makeBackend().then((b) => (backend = b));
    await ready;
    return backend.tx((client) => txStore.run(client, fn));
  },
  async setting(key, fallback = null) {
    const r = await db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return r ? r.value : fallback;
  },
  setSetting: (key, value) =>
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value)),
  kind: () => backend && backend.kind,
};

module.exports = db;
