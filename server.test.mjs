import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCoffeeServer } from './server.mjs';

const adminPassword = 'integration-test-password';
const credentials = password => ({
  Authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`,
});

async function start(t, dbPath) {
  const server = createCoffeeServer({ adminPassword, dbPath });
  const stop = async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  };
  t.after(stop);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    stop,
    get: (path, headers) => fetch(base + path, { headers }),
    post: fields => fetch(`${base}/messages`, {
      method: 'POST',
      body: new URLSearchParams(fields),
      redirect: 'manual',
    }),
  };
}

test('requires an explicitly configured strong-length password', () => {
  assert.throws(() => createCoffeeServer({}), /ADMIN_PASSWORD/);
  assert.throws(() => createCoffeeServer({ adminPassword: 'short' }), /ADMIN_PASSWORD/);
});

test('accepts and stores customer messages for authenticated viewing only', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'shiguang-test-'));
  try {
    const dbPath = join(dir, 'messages.sqlite');
    const app = await start(t, dbPath);
    try {
      const auth = credentials(adminPassword);
      const home = await app.get('/');
      assert.match(await home.text(), /<form action="\/messages" method="POST">/);
      assert.equal((await app.get('/newNiu.html')).status, 200);
      assert.match(await (await app.get('/admin', auth)).text(), /暂无留言/);
      assert.equal((await app.get('/admin', credentials('incorrect'))).status, 401);

      const entry = { name: '测试买家', contact: 'wx-coffee-test', message: '咨询拼配\n<p>请回电</p>' };
      assert.equal((await app.post({ ...entry, message: '   ' })).status, 400);
      assert.equal((await app.post({ ...entry, name: '字'.repeat(61) })).status, 400);
      assert.equal((await app.post({ ...entry, message: '字'.repeat(3000) })).status, 413);
      assert.match(await (await app.get('/admin', auth)).text(), /暂无留言/);

      const posted = await app.post(entry);
      assert.equal(posted.status, 303);
      assert.equal(posted.headers.get('location'), '/messages/thanks');
      assert.match(await (await app.get(posted.headers.get('location'))).text(), /留言已收到/);
      const anonymous = await app.get('/admin');
      assert.equal(anonymous.status, 401);
      assert.match(anonymous.headers.get('www-authenticate'), /^Basic /);
      assert.doesNotMatch(await anonymous.text(), /wx-coffee-test/);
      assert.equal((await app.get('/data/messages.sqlite', auth)).status, 404);

      for (let i = 1; i <= 20; i++) {
        assert.equal((await app.post({ ...entry, name: `第 ${i} 位买家` })).status, 303);
      }
      const response = await app.get('/admin', auth);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const list = await response.text();
      assert.equal((list.match(/<article>/g) ?? []).length, 20);
      assert.ok(list.indexOf('第 20 位买家') < list.indexOf('第 1 位买家'));
      assert.doesNotMatch(list, /测试买家/);
      const olderPage = list.match(/href="(\/admin\?before=\d+)"/)?.[1];
      assert.ok(olderPage);
      assert.equal((await app.get('/admin?before=invalid', auth)).status, 400);
      await app.stop();

      const restarted = await start(t, dbPath);
      try {
        const older = await (await restarted.get(olderPage, auth)).text();
        assert.match(older, /测试买家/);
        assert.match(older, /wx-coffee-test/);
        assert.match(older, /咨询拼配\n&lt;p&gt;请回电&lt;\/p&gt;/);
        assert.match(older, /<time datetime="[^"]+">/);
        assert.doesNotMatch(older, /查看更早留言/);
      } finally {
        await restarted.stop();
      }
    } finally {
      await app.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
