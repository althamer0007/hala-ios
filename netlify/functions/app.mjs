// دالة Netlify واحدة تشغّل تطبيق Express كاملاً (الملفات الثابتة تُخدم من الـ CDN أولاً)
import app from '../../src/server.js';

let portP = null;
function start() {
  if (!portP) {
    portP = new Promise((resolve, reject) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv.address().port));
      srv.on('error', (e) => { portP = null; reject(e); });
    });
  }
  return portP;
}

const HOP = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length'];

export default async (req, context) => {
  const port = await start();
  const url = new URL(req.url);
  const headers = new Headers(req.headers);
  for (const h of HOP) headers.delete(h);
  headers.set('x-forwarded-proto', url.protocol.replace(':', ''));
  headers.set('x-forwarded-host', url.host);
  if (context && context.ip) headers.set('x-forwarded-for', context.ip);
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.from(await req.arrayBuffer());
  const r = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: 'manual' });
  const out = new Headers(r.headers);
  for (const h of HOP) out.delete(h);
  return new Response(req.method === 'HEAD' ? null : await r.arrayBuffer(), { status: r.status, headers: out });
};

export const config = { path: '/*', preferStatic: true };
