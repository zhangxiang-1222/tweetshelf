import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { createApplication } from '../server.js';
import { tweet } from './helpers.js';

const key = 'fake-test-only-key';
const profile = { id: 'x:example', userName: 'Example' };
const tweetId = '1900000000000000001';
const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'ai-talk' };
const usage = { prompt_tokens: 123, completion_tokens: 10, total_tokens: 133 };
const packet = data => `data: ${JSON.stringify(data)}\r\n\r\n`;
const delta = (content, reason = null) => packet({ choices: [{ delta: { content }, finish_reason: reason }] });
const result = text => new Response(delta(text, 'stop') + 'data: [DONE]\n\n');
const readEvents = async response => (await response.text()).trim().split('\n').map(line => JSON.parse(line));

async function start(t, handler, settings = {}) {
  const calls = [];
  const app = createApplication({
    config: { databasePath: ':memory:', deepseekApiKey: key, ...settings },
    fetchImpl(url, options) {
      calls.push({ url, ...options, body: JSON.parse(options.body) });
      return handler(options);
    },
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (body = {}, options = {}) => fetch(base + '/api/chat', {
    method: 'POST', headers, body: JSON.stringify({ accountId: profile.id, question: '总结一下', ...body }), ...options,
  });
  const get = async path => (await fetch(base + path)).json();
  const db = app.database;
  db.upsertAccount({ id: '123', userName: 'Other' });
  db.saveTweets('123', [tweet(tweetId, '共享完整正文', { internal: '不传原始字段' }), tweet('88', '仅历史账号可见')]);
  db.saveExtensionTweets(profile, [tweet(tweetId, '节选'), tweet('77', '仅扩展账号可见')]);
  return { db, post, get, calls };
}

test('按关联选择推文；中文逐字节流、心跳、引用校验、用量与历史保存', async t => {
  const raw = ': keep-alive\r\n\r\n' + packet({ choices: [{ delta: { reasoning_content: '不显示思考' } }] })
    + delta('观点') + delta(`[推文:${tweetId}][推文:88][推文:${tweetId}]`, 'stop')
    + packet({ choices: [], usage: { ...usage, extra: key } }) + 'data: [DONE]\r\n\r\n';
  const { calls, post, get, db } = await start(t, () => new Response(new ReadableStream({
    start(controller) {
      for (const byte of Buffer.from(raw)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  })));
  const response = await post();
  assert.match(response.headers.get('content-type'), /ndjson/);
  const events = await readEvents(response);
  assert.deepEqual(events.map(e => e.type), ['start', 'delta', 'delta', 'finish']);
  assert.equal(events[1].text, '观点');
  const chat = events.at(-1).chat;
  assert.equal(chat.status, 'succeeded');
  assert.equal(chat.source_count, 2);
  assert.deepEqual(chat.citations, [tweetId]);
  assert.doesNotMatch(chat.answer, /推文:88/);
  assert.deepEqual(chat.usage, usage);
  assert.equal(chat.context_hash.length, 64);
  assert.deepEqual((await get('/api/chats?accountId=x%3Aexample')).chats, [chat]);
  assert.deepEqual(db.listChats('123'), []);
  assert.doesNotMatch(JSON.stringify([events, await get('/api/state')]), /fake-test-only-key|不显示思考/);
  const [request] = calls;
  assert.equal(request.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(request.headers.Authorization, `Bearer ${key}`);
  assert.equal(request.body.stream, true);
  assert.equal(request.body.thinking.type, 'disabled');
  assert.equal(request.body.stream_options.include_usage, true);
  const input = JSON.stringify(request.body.messages);
  assert.equal(chat.input_bytes, Buffer.byteLength(input));
  assert.match(input, /共享完整正文/);
  assert.match(input, /仅扩展账号可见/);
  assert.doesNotMatch(input, /不传原始字段|仅历史账号可见|节选|fake-test-only-key/);
});

test('多轮仅携带当前博主最近六次成功对话，兼容数字账号', async t => {
  const { post, calls } = await start(t, () => result('回复'));
  for (let i = 1; i <= 8; i++) await readEvents(await post({ question: `问题${i}` }));
  const inputs = calls.at(-1).body.messages.map(m => m.content);
  assert.ok(!inputs.includes('问题1'));
  assert.ok(inputs.includes('问题2'));
  assert.match(inputs.at(-1), /当前问题：问题8$/);
  await readEvents(await post({ accountId: '123' }));
  const input = JSON.stringify(calls.at(-1).body.messages);
  assert.match(input, /仅历史账号可见/);
  assert.doesNotMatch(input, /问题8|仅扩展账号可见/);
});

test('无密钥时仍可读记录，不调用上游', async t => {
  const { post, calls, get } = await start(t, null, { deepseekApiKey: '' });
  const response = await post();
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /DEEPSEEK_API_KEY/);
  assert.deepEqual(await get('/api/chats?accountId=123'), { chats: [] });
  assert.equal(calls.length, 0);
});

test('拒绝空账号、空正文库、非法范围、无效问题和跨站提交', async t => {
  const { post, db, calls } = await start(t, null);
  db.upsertAccount({ id: '999' });
  for (const body of [{ accountId: '' }, { accountId: ['123'] }, { accountId: '999' }, { limit: -1 },
    { question: ' ' }, { question: 3 }, { question: '文'.repeat(4001) }]) assert.equal((await post(body)).status, 400);
  assert.equal((await post({ accountId: '1000' })).status, 404);
  assert.equal((await post({}, { headers: { ...headers, Origin: 'https://example.org' } })).status, 403);
  assert.equal((await post({}, { headers: { 'Content-Type': 'application/json' } })).status, 403);
  assert.equal(calls.length, 0);
});

test('超出预算时拒绝调用，不截断；用户可以手动选择最近 100 条', async t => {
  const { post, db, calls } = await start(t, () => result('正常'), { chatInputBudget: 16000 });
  db.saveExtensionTweets(profile, [tweet('12', '旧推文'.repeat(2000), { createdAt: '2001-01-01' }),
    ...Array.from({ length: 100 }, (_, i) => tweet(1000 + i, `新推文${i}`, { createdAt: '2026-01-01' }))]);
  const response = await post();
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /未调用/);
  assert.equal(calls.length, 0);
  assert.deepEqual(db.listChats(profile.id), []);
  const events = await readEvents(await post({ limit: 100 }));
  assert.equal(events[0].sourceCount, 100);
  const input = JSON.stringify(calls[0].body.messages);
  assert.doesNotMatch(input, /旧推文|共享完整正文/);
  assert.match(input, /新推文99/);
});

test('上游失败不重试，不暴露错误正文、密钥或网络异常，失败轮次不进入历史', async t => {
  const errors = [401, 402, 429, 503, 0];
  const { post, db, calls } = await start(t, () => {
    const status = errors.shift();
    if (!status) throw new Error(key);
    return new Response(key, { status });
  });
  for (let i = 0; i < 5; i++) {
    const expected = errors[0];
    const events = await readEvents(await post());
    const { chat } = events.at(-1);
    assert.equal(chat.status, 'failed');
    assert.doesNotMatch(JSON.stringify(events), /fake-test-only-key/);
    if (expected) assert.ok(chat.message.includes(String(expected)));
  }
  assert.equal(calls.length, 5);
  assert.deepEqual(db.chatHistory(profile.id), []);
  assert.equal(db.listChats(profile.id).length, 5);
});

test('401 仅显示已识别的原因，历史记录保留时间，刷新不触发上游请求', async t => {
  const cases = [
    [{ code: 'invalid_api_key', message: key }, /API Key 无效/],
    [{ code: 'invalid_request_error', message: `Authentication Fails, Your api key: ${key} is invalid` }, /API Key 无效/],
    [{ code: 'missing_api_key', message: `Authorization: Bearer ${key}` }, /缺少认证信息/],
    [{ code: key, message: `私密正文 ${key}` }, /未提供可识别的原因/],
    [{ code: 'invalid_api_key', message: key.repeat(1024) }, /未提供可识别的原因/],
  ];
  const { post, get, calls } = await start(t, () => Response.json({ error: cases[calls.length - 1][0] }, { status: 401 }));
  for (const [, expected] of cases) {
    const events = await readEvents(await post());
    const { chat } = events.at(-1);
    assert.equal(chat.status, 'failed');
    assert.match(chat.message, /HTTP 401/);
    assert.match(chat.message, expected);
    assert.ok(Number.isFinite(Date.parse(chat.finished_at)));
    const { chats } = await get('/api/chats?accountId=x%3Aexample');
    assert.deepEqual(chats.at(-1), chat);
    assert.doesNotMatch(JSON.stringify([events, chats]), /fake-test-only-key|私密正文|Bearer/);
  }
  assert.equal(calls.length, cases.length);
});

test('提前断流、缺少终止原因、长度截断及异常事件不能算作成功', async t => {
  const chunks = [delta('部分', 'stop'), delta('部分') + 'data: [DONE]\n\n', delta('部分', 'length'),
    delta('部分') + packet({ error: { message: key } }), delta('部分') + 'data: not-json\n\n'];
  const { post, db } = await start(t, () => new Response(chunks.shift()));
  while (chunks.length) {
    const chat = (await readEvents(await post())).at(-1).chat;
    assert.equal(chat.status, 'failed');
    assert.equal(chat.answer, '部分');
    assert.doesNotMatch(chat.message, /fake-test-only-key/);
  }
  assert.deepEqual(db.chatHistory(profile.id), []);
});

test('生成期间阻止重复调用，浏览器断开时取消请求并记录中断', { timeout: 5000 }, async t => {
  const aborted = Promise.withResolvers();
  const { post, calls, db } = await start(t, ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { reject(signal.reason); aborted.resolve(); });
  }));
  const controller = new AbortController();
  const response = await post({}, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.equal((await post()).status, 409);
  assert.equal(calls.length, 1);
  controller.abort();
  await aborted.promise;
  await setImmediate();
  assert.equal(db.listChats(profile.id)[0].status, 'interrupted');
});
