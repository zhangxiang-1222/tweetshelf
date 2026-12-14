import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createApplication } from '../server.js';

const origin = `chrome-extension://${'abcdefghijklmnop'.repeat(2)}`;
const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-AI-Talk-Extension': '1' };
const account = { username: '@Example' };
const item = { id: '1900000000000000001', text: '中文 <script>test</script>', createdAt: '2025-01-01T00:00:00Z' };
const batch = { account, tweets: [item] };

async function startServer(t) {
  const app = createApplication({ config: { databasePath: ':memory:' } });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (body = batch, customHeaders = headers) => fetch(base + '/api/extension/import', {
    method: 'POST', headers: customHeaders, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { base, post, database: app.database };
}

test('无需第三方配置即可加载资料库，旧导入接口已移除', async t => {
  const { base } = await startServer(t);
  const page = await fetch(base);
  assert.match(await page.text(), /加载已解压的扩展程序/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  for (const asset of ['/app.js', '/chat.js', '/style.css']) assert.equal((await fetch(base + asset)).status, 200);
  assert.deepEqual(await (await fetch(base + '/api/state')).json(), {
    stats: { accounts: 0, tweets: 0 }, accounts: [], updatedAt: '',
    chat: { configured: false, model: 'deepseek-flash' },
  });
  assert.deepEqual(await (await fetch(base + '/api/extension/health')).json(), { extensionApi: 1 });
  assert.equal((await fetch(base + '/api/imports', {
    method: 'POST', headers: { 'X-Requested-With': 'ai-talk' },
  })).status, 404);
});

test('扩展导入、按 ID 去重、按用户名筛选和正文搜索', async t => {
  const { base, post } = await startServer(t);
  const response = await post();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  assert.deepEqual(await response.json(), { accountId: 'x:example', inserted: 1, duplicates: 0 });
  const again = await post({ account: { username: 'example' }, tweets: [{ ...item, text: '不应覆盖' }] });
  assert.deepEqual(await again.json(), { accountId: 'x:example', inserted: 0, duplicates: 1 });
  const state = await (await fetch(base + '/api/state')).json();
  assert.deepEqual(state.stats, { accounts: 1, tweets: 1 });
  assert.ok(state.updatedAt);
  const result = await (await fetch(base + '/api/tweets?accountId=x%3Aexample&search=中文')).json();
  assert.equal(result.total, 1);
  assert.equal(result.tweets[0].id, item.id);
  assert.equal(result.tweets[0].text, item.text);
  assert.equal(result.tweets[0].posted_at, '2025-01-01T00:00:00.000Z');
  assert.ok(!('raw_json' in result.tweets[0]));
  for (const query of ['page=-1', 'pageSize=101', 'accountId=x:', 'search=' + 'a'.repeat(201)]) {
    assert.equal((await fetch(`${base}/api/tweets?${query}`)).status, 400);
  }
});

test('扩展批次校验并保存图片 URL，允许纯图片推文且拒绝伪造图片主机', async t => {
  const { post, database } = await startServer(t);
  const url = 'https://pbs.twimg.com/media/fake-image?format=jpg';
  const response = await post({ account, tweets: [{ ...item, text: '', images: [url] }] });
  assert.equal(response.status, 200);
  const [source] = database.chatSources('x:example', 0);
  assert.equal(source.text, '');
  assert.deepEqual(JSON.parse(source.images_json), [url]);
  const invalid = await post({ account, tweets: [{ ...item, text: '', images: ['https://pbs.twimg.com.evil.example/media/x'] }] });
  assert.equal(invalid.status, 400);
  assert.equal(database.stats().tweets, 1);
});

test('按扩展来源处理预检，拒绝无来源、网页来源及缺少扩展请求头的写入', async t => {
  const { base, post, database } = await startServer(t);
  const preflight = await fetch(base + '/api/extension/import', { method: 'OPTIONS', headers: { Origin: origin } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.match(preflight.headers.get('access-control-allow-headers'), /X-AI-Talk-Extension/i);
  for (const value of ['', base, 'https://x.com', 'null', 'chrome-extension://example', origin + '.example']) {
    const custom = { ...headers, 'X-Requested-With': 'ai-talk', Origin: value };
    if (!value) delete custom.Origin;
    const response = await post(batch, custom);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  assert.equal((await post(batch, { Origin: origin })).status, 403);
  assert.equal((await fetch(base + '/api/extension/import', { method: 'OPTIONS', headers: { Origin: 'https://x.com' } })).status, 403);
  assert.equal(database.stats().tweets, 0);
});

test('无效批次整批拒绝，限制 JSON 格式、字节数、推文数量和字段', async t => {
  const { post, database } = await startServer(t);
  for (const body of ['{', null, {}, { ...batch, account: { username: 'bad-name' } },
    { account, tweets: [] }, { account, tweets: Array(26).fill(item) },
    ...[{ id: 2 }, { id: '1'.repeat(26) }, { id: 'abc' }, { text: ' ' }, { text: 'a'.repeat(20001) },
      { createdAt: 123 }, { createdAt: '非法日期' }].map(fields => ({ account, tweets: [item, { ...item, ...fields }] })),
  ]) assert.equal((await post(body)).status, 400);
  assert.equal((await post(batch, { ...headers, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post({ ...batch, extra: '中'.repeat(66000) })).status, 413);
  assert.deepEqual(database.stats(), { accounts: 0, tweets: 0 });
});

test('仅允许本机 Host 与静态文件白名单', async t => {
  const { base } = await startServer(t);
  for (const pathname of ['/.env', '/data/ai-talk.sqlite', '/package.json', '/lib/config.js']) {
    assert.equal((await fetch(base + pathname)).status, 404);
  }
  const status = await new Promise((resolve, reject) => {
    const request = http.get(base + '/api/state', { headers: { Host: 'invalid.example' } }, result => {
      result.resume();
      result.on('end', () => resolve(result.statusCode));
    });
    request.on('error', reject);
  });
  assert.equal(status, 403);
});
