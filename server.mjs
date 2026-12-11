import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const staticPages = new Map([
  ['/', readFileSync(new URL('./index.html', import.meta.url))],
  ['/newNiu.html', readFileSync(new URL('./newNiu.html', import.meta.url))],
]);
staticPages.set('/index.html', staticPages.get('/'));

const fields = { name: 60, contact: 100, message: 2000 };
const bodyLimit = 24 * 1024;
const pageSize = 20;
const formatDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
});
const hash = value => createHash('sha256').update(value).digest();
const escapeHtml = value => String(value)
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

function html(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
  res.end(body);
}

function page(res, status, title, content, headers = {}) {
  html(res, status, `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} · 拾光咖啡</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#faf7f2;color:#1f1b16;font:16px/1.6 system-ui,sans-serif}
main{max-width:780px;margin:auto;padding:24px 16px 48px}
h1{margin:0 0 12px;font-size:clamp(24px,5vw,32px)}
h2{margin:0;font-size:18px}
a{color:#874526;display:inline-flex;align-items:center;min-height:44px}
article{background:#fff;border:1px solid #ece5db;border-radius:14px;padding:16px;margin-block:12px;overflow-wrap:anywhere}
time,.meta{color:#6b6259;font-size:14px}
.message{white-space:pre-wrap;margin-bottom:0}
nav{display:flex;flex-wrap:wrap;gap:16px}
</style>
<main><h1>${title}</h1>${content}</main>
</html>`, {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    ...headers,
  });
}

function formError(res, status, message, headers) {
  page(res, status, '留言未发送', `<p>${message}</p><a href="/#contact">返回留言表单</a>`, headers);
}

export function createCoffeeServer({ adminPassword, dbPath = './data/messages.sqlite' }) {
  if (!adminPassword || adminPassword.length < 16) {
    throw new Error('请设置至少 16 个字符的 ADMIN_PASSWORD，再启动服务器。');
  }
  const expectedCredentials = hash(`admin:${adminPassword}`);
  const database = resolve(dbPath);
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(database);
  db.exec(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    contact TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  const insert = db.prepare('INSERT INTO messages (name, contact, message, created_at) VALUES (?, ?, ?, ?)');
  const latest = db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT ?');
  const older = db.prepare('SELECT * FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?');

  async function submit(req, res) {
    const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/x-www-form-urlencoded') {
      return formError(res, 415, '请从首页的留言表单发送。');
    }
    const tooLarge = () => formError(res, 413, '留言太长，请缩短后重试。', { Connection: 'close' });
    if (Number(req.headers['content-length']) > bodyLimit) return tooLarge();

    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > bodyLimit) return tooLarge();
      chunks.push(chunk);
    }
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const values = [];
    for (const [key, max] of Object.entries(fields)) {
      const value = form.get(key)?.trim();
      if (!value || value.length > max || form.getAll(key).length !== 1) {
        return formError(res, 400, '请填写称呼、联系方式和留言，并确认没有超过字数限制。');
      }
      values.push(value);
    }
    insert.run(...values, new Date().toISOString());
    res.writeHead(303, { Location: '/messages/thanks', 'Cache-Control': 'no-store' }).end();
  }

  function admin(req, res, url) {
    const auth = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(req.headers.authorization ?? '');
    if (!auth || !timingSafeEqual(hash(Buffer.from(auth[1], 'base64')), expectedCredentials)) {
      return page(res, 401, '请登录留言后台', '<p>请在浏览器的登录窗口中输入管理员账号和密码。</p>', {
        'WWW-Authenticate': 'Basic realm="Shiguang Coffee Admin", charset="UTF-8"',
      });
    }
    const cursor = url.searchParams.get('before');
    const before = Number(cursor);
    if (cursor !== null && (!/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(before))) {
      return page(res, 400, '分页参数无效', '<a href="/admin">返回最新留言</a>');
    }
    const rows = cursor === null ? latest.all(pageSize + 1) : older.all(before, pageSize + 1);
    const hasMore = rows.length > pageSize;
    if (hasMore) rows.pop();
    const cards = rows.map(row => `<article>
      <h2>${escapeHtml(row.name)}</h2>
      <time datetime="${escapeHtml(row.created_at)}">${formatDate.format(new Date(row.created_at))}（北京时间）</time>
      <p class="meta">联系方式：${escapeHtml(row.contact)}</p>
      <p class="message">${escapeHtml(row.message)}</p>
    </article>`).join('');
    page(res, 200, '买家留言', `<p class="meta">按提交时间从新到旧，每页最多 ${pageSize} 条。</p>
      ${cards || '<p>暂无留言。</p>'}
      <nav aria-label="留言分页">
        ${cursor !== null ? '<a href="/admin">回到最新留言</a>' : ''}
        ${hasMore ? `<a href="/admin?before=${rows.at(-1).id}">查看更早留言</a>` : ''}
      </nav>`);
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && staticPages.has(url.pathname)) {
        return html(res, 200, staticPages.get(url.pathname));
      }
      if (req.method === 'POST' && url.pathname === '/messages') return await submit(req, res);
      if (req.method === 'GET' && url.pathname === '/messages/thanks') {
        return page(res, 200, '留言已收到', '<p>感谢留言，我们会通过你填写的联系方式回复。</p><a href="/">返回首页</a>');
      }
      if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/admin/')) {
        return admin(req, res, url);
      }
      page(res, 404, '页面不存在', '<a href="/">返回首页</a>');
    } catch {
      if (res.destroyed) return;
      if (!res.headersSent) {
        page(res, 500, '暂时无法处理请求', '<p>请稍后重试。</p><a href="/">返回首页</a>');
      } else {
        res.destroy();
      }
    }
  });
  server.on('close', () => db.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { ADMIN_PASSWORD, DB_PATH, HOST = '127.0.0.1', PORT = '3000' } = process.env;
  try {
    const port = Number(PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是 1–65535。');
    const server = createCoffeeServer({ adminPassword: ADMIN_PASSWORD, dbPath: DB_PATH });
    server.on('error', error => {
      console.error(`服务器启动失败：${error.message}`);
      process.exitCode = 1;
    });
    server.listen(port, HOST, () => {
      const host = HOST.includes(':') ? `[${HOST}]` : HOST;
      const url = `http://${host}:${port}`;
      console.log(`首页：${url}/\n留言后台：${url}/admin（账号：admin）`);
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
