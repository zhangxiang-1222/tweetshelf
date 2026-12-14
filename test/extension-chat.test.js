import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatSession, readAccounts } from '../extension/chat-session.js';

const key = 'fake-test-only-key';
const tweet = (id, text = '测试正文') => ({ id: String(id), text, createdAt: new Date(id * 1000).toISOString() });
const batch = (username, tweets) => ({ batch: { account: { username }, tweets } });

function stream(content = '你好') {
  const bytes = new TextEncoder().encode(`: 心跳\n\ndata: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }], usage: { total_tokens: 17 } })}\r\n\r\ndata: [DONE]\n\n`);
  return new Response(new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } }));
}

function setup(records = {}, respond = () => stream()) {
  const calls = [];
  const data = {};
  const sessionData = {};
  const access = { granted: true, reads: 0, requests: [], checks: [] };
  const session = {
    async set(values) { Object.assign(sessionData, values); },
    async get(name) { return { [name]: sessionData[name] }; },
    async remove(name) { delete sessionData[name]; },
  };
  const local = {
    async get(name) {
      if (name === null) { access.reads++; return { ...records, ...data }; }
      return { [name]: data[name] ?? records[name] };
    },
    async set(values) { Object.assign(data, values); },
    async remove(name) { delete data[name]; },
  };
  const permissions = {
    async request(value) { access.requests.push(value); return access.granted; },
    async contains(value) { access.checks.push(value); return access.granted; },
  };
  const chat = createChatSession({ storage: { session, local }, permissions }, (url, options) => {
    calls.push({ url, ...options, body: JSON.parse(options.body) });
    return respond(options);
  });
  const ask = params => chat.ask({ question: '测试问题', signal: new AbortController().signal, onText() {}, ...params });
  return { chat, ask, calls, data, sessionData, access, local, storage: { session, local }, permissions };
}

function claudeStream(reason = 'end_turn', stopped = true) {
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 11 } } },
    { type: 'ping' },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: '分析 [推文:1]' } },
    { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 6 } },
  ];
  if (stopped) events.push({ type: 'message_stop' });
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

test('三家服务分别申请和检查权限，拒绝、撤销、清除或未知服务均不误用其他密钥', async () => {
  const { chat, ask, data, sessionData, access, calls } = setup();
  await assert.rejects(chat.saveKey('invalid', key), /服务选择无效/);
  await assert.rejects(ask({ provider: 'invalid' }), /服务选择无效/);
  assert.deepEqual(access.requests, []);
  await chat.saveKey('deepseek', key);
  await chat.saveKey('openai', 'fake-gpt', false);
  await chat.saveKey('anthropic', 'fake-claude');
  const permissions = ['deepseek', 'openai', 'anthropic'].map(name => ({ origins: [`https://api.${name}.com/*`] }));
  assert.deepEqual(access.requests, permissions);
  assert.deepEqual(data, { deepseekApiKey: key, anthropicApiKey: 'fake-claude' });
  assert.deepEqual(sessionData, { openaiApiKey: 'fake-gpt' });
  access.granted = false;
  await assert.rejects(chat.saveKey('openai', 'replacement'), /未获准/);
  assert.equal(sessionData.openaiApiKey, 'fake-gpt');
  assert.equal(data.openaiApiKey, undefined);
  for (const provider of ['deepseek', 'openai', 'anthropic']) await assert.rejects(ask({ provider }), /权限/);
  assert.deepEqual(access.checks, permissions);
  await chat.clearKey('openai');
  assert.equal(await chat.configured('openai'), false);
  assert.equal(await chat.configured('anthropic'), true);
  assert.equal(await chat.configured('deepseek'), true);
  await assert.rejects(ask({ provider: 'openai' }), /GPT API Key/);
  assert.equal(calls.length, 0);
});

test('GPT 和 Claude 各自使用官方协议、配图和用量，模型与服务商切换不串话', async () => {
  const url = 'https://pbs.twimg.com/media/fake-image';
  const { chat, ask, calls } = setup({ 'tweets:1': batch('alice', [{ ...tweet(1), images: [url] }]) },
    options => options.headers['x-api-key'] ? claudeStream() : stream());
  await chat.saveKey('openai', 'fake-gpt');
  await chat.saveKey('anthropic', 'fake-claude');
  const gpt = await ask({ provider: 'openai', username: 'alice', model: '' });
  assert.equal(gpt.usage.total_tokens, 17);
  const first = calls[0];
  assert.equal(first.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(first.headers.Authorization, 'Bearer fake-gpt');
  assert.equal(first.headers['x-api-key'], undefined);
  assert.equal(first.body.model, 'gpt-4.1-mini');
  assert.equal(first.body.thinking, undefined);
  assert.equal(first.body.messages.at(-1).content.at(-1).image_url.url, url);
  assert.equal(first.body.stream_options.include_usage, true);
  let answer = '';
  const result = await ask({ provider: 'anthropic', username: 'alice', onText: text => { answer += text; } });
  const second = calls[1];
  assert.equal(second.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(second.headers['x-api-key'], 'fake-claude');
  assert.equal(second.headers.Authorization, undefined);
  assert.equal(second.headers['anthropic-version'], '2023-06-01');
  assert.equal(second.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(second.body.system, first.body.messages[0].content);
  assert.equal(second.body.stream_options, undefined);
  assert.deepEqual(second.body.messages.map(row => row.role), ['user']);
  assert.deepEqual(second.body.messages[0].content.at(-1), { type: 'image', source: { type: 'url', url } });
  assert.deepEqual(result.usage, { prompt_tokens: 11, completion_tokens: 6, total_tokens: 17 });
  assert.equal(result.answer, answer);
  assert.deepEqual(result.citations, ['1']);
  await ask({ provider: 'openai', model: ' custom-1 ', username: 'alice' });
  assert.equal(calls[2].body.model, 'custom-1');
  assert.equal(calls[2].body.messages.length, 2);
  await assert.rejects(ask({ provider: 'openai', model: 'bad model' }), /模型 ID/);
  assert.equal(calls.length, 3);
  assert.equal(chat.history('alice', 100, 'openai', '').length, 1);
  chat.reset('alice', 100, 'openai', '');
  assert.equal(chat.history('alice', 100, 'openai').length, 0);
  assert.equal(chat.history('alice', 100, 'openai', 'custom-1').length, 1);
  assert.equal(chat.history('alice', 100, 'anthropic').length, 1);
});

test('Claude 提前结束、断流、错误事件和鉴权失败不泄露正文，不保留部分回答', async () => {
  const responses = [claudeStream('max_tokens'), claudeStream('end_turn', false), claudeStream('refusal'),
    new Response('data: {"type":"error","error":{"message":"私密"}}\n\n'),
    Response.json({ error: { message: `私密 ${key}` } }, { status: 401 })];
  const { chat, ask, calls } = setup({}, () => responses.shift());
  await chat.saveKey('anthropic', key);
  for (const pattern of [/上限/, /中断/, /提前结束/, /异常/, /Claude.*401/]) {
    await assert.rejects(ask({ provider: 'anthropic' }), error => {
      assert.match(error.message, pattern);
      assert.doesNotMatch(error.message, /私密|fake-test-only-key|DeepSeek/);
      return true;
    });
  }
  assert.equal(calls.length, 5);
  assert.deepEqual(chat.history([], 100, 'anthropic'), []);
});

test('删除博主后清除所有涉及该博主的对话，保留其他博主的独立历史', async () => {
  const records = { 'tweets:a': batch('a', [tweet(1)]), 'tweets:ab': batch('ab', [tweet(2)]) };
  const { chat, ask, calls } = setup(records);
  await chat.saveKey(key);
  await chat.saveKey('openai', 'fake-gpt');
  await ask({ username: 'a' });
  await ask({ usernames: ['ab', 'a'], provider: 'openai', model: 'custom', limit: 500 });
  await ask({ username: 'ab' });
  chat.resetAccount('A');
  assert.deepEqual(chat.history('a', 100), []);
  assert.deepEqual(chat.history(['a', 'ab'], 500, 'openai', 'custom'), []);
  assert.equal(chat.history('ab', 100).length, 1);
  delete records['tweets:a'];
  await assert.rejects(ask({ usernames: ['a', 'ab'] }), /无缓存/);
  assert.equal(calls.length, 3);
});

test('只有主动保存才请求权限；拒绝、缺少或清除会话密钥均不调用接口', async () => {
  const { chat, ask, calls, data, access } = setup();
  assert.equal(await chat.configured(), false);
  await assert.rejects(ask(), /API Key/);
  await assert.rejects(chat.saveKey(`Bearer ${key}`), /前缀/);
  access.granted = false;
  await assert.rejects(chat.saveKey(key), /未获准/);
  assert.deepEqual(data, {});
  access.granted = true;
  await chat.saveKey(` ${key} `);
  assert.deepEqual(data, { deepseekApiKey: key });
  await assert.rejects(ask({ question: key }), /阻止发送/);
  access.granted = false;
  await assert.rejects(ask(), /权限/);
  await chat.clearKey();
  assert.deepEqual(data, {});
  await assert.rejects(ask(), /API Key/);
  assert.equal(calls.length, 0);
});

test('默认持久保存可跨聊天页读取；取消勾选仅写入 session，切换存储会清理旧副本', async () => {
  const { chat, data, sessionData, storage, access, permissions } = setup();
  await chat.saveKey(key);
  assert.deepEqual(data, { deepseekApiKey: key });
  assert.deepEqual(sessionData, {});
  const reloaded = createChatSession({ storage, permissions }, async () => stream());
  assert.equal(await reloaded.configured(), true);
  assert.equal(await reloaded.ask({ question: '测试', signal: new AbortController().signal, onText() {} }).then(() => true), true);

  await chat.saveKey('temporary-fake-key', false);
  assert.deepEqual(data, {});
  assert.deepEqual(sessionData, { deepseekApiKey: 'temporary-fake-key' });
  await chat.saveKey(key);
  assert.deepEqual(data, { deepseekApiKey: key });
  assert.deepEqual(sessionData, {});
  await chat.saveKey('temporary-fake-key', false);
  await chat.clearKey();
  assert.deepEqual(data, {});
  assert.deepEqual(sessionData, {});
});

test('删除推文缓存批次不会删除持久 API Key', async () => {
  const records = { 'tweets:one': batch('alice', [tweet(1)]) };
  const { chat, data } = setup(records);
  await chat.saveKey(key);
  delete records['tweets:one'];
  assert.equal(await chat.configured(), true);
  assert.deepEqual(data, { deepseekApiKey: key });
});

test('插件普通聊天不读取推文；仅使用官方端点和认证头，中文流与用量正常', async () => {
  const { chat, ask, calls, access } = setup();
  await chat.saveKey(key);
  let text = '';
  const result = await ask({ onText: delta => { text += delta; } });
  assert.equal(text, '你好');
  assert.equal(result.usage.total_tokens, 17);
  assert.equal(access.reads, 0);
  assert.equal(calls.length, 1);
  const [request] = calls;
  assert.equal(request.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(request.headers.Authorization, `Bearer ${key}`);
  assert.equal(request.redirect, 'error');
  assert.equal(request.credentials, 'omit');
  assert.equal(request.body.model, 'deepseek-flash');
  assert.equal(request.body.stream, true);
  assert.equal(request.body.messages.at(-1).content, '测试问题');
  assert.doesNotMatch(JSON.stringify([request.body, chat.history('')]), /fake-test-only-key|推文/);
});

test('按博主合并不同批次的缓存，按时间去重取最近范围，只核验本轮引用', async () => {
  const records = {
    settings: batch('alice', [tweet(700, '无关设置')]),
    'tweets:1': batch('Alice', Array.from({ length: 500 }, (_, i) => tweet(i + 1))),
    'tweets:2': batch('ALICE', [tweet(1), { ...tweet(501, '最新'), extra: '额外字段' }, {}]),
    'tweets:3': batch('bob', [tweet(700, '其他博主')]),
  };
  const { chat, ask, calls, local } = setup(records, () => stream('引用 [推文:501] [推文:1] [推文:700]'));
  assert.equal((await readAccounts(local)).get('alice').size, 501);
  await chat.saveKey(key);
  const result = await ask({ username: 'alice' });
  assert.equal(result.sourceCount, 100);
  assert.deepEqual(result.citations, ['501']);
  assert.match(result.answer, /引用未核实/);
  const content = calls[0].body.messages.at(-1).content;
  assert.match(content, /最新/);
  assert.doesNotMatch(content, /额外字段|其他博主|无关设置/);
  const rows = JSON.parse(content.split('\n')[1]).推文;
  assert.equal(rows[0][1], '501');
  assert.equal(rows.at(-1)[1], '402');
  assert.equal((await ask({ username: 'alice', limit: 500 })).sourceCount, 500);
  assert.equal((await ask({ username: 'alice', limit: 0 })).sourceCount, 501);
  delete records['tweets:1'];
  delete records['tweets:2'];
  await assert.rejects(ask({ username: 'alice' }), /无缓存/);
  assert.equal(calls.length, 3);
});

test('多选博主后按发布时间合并推文，并按所选博主集合隔离对话', async () => {
  const records = {
    'tweets:alice': batch('alice', [tweet(10, '较早的 Alice 推文')]),
    'tweets:bob': batch('bob', [tweet(20, '较新的 Bob 推文')]),
    'tweets:carol': batch('carol', [tweet(30, '未选中的推文')]),
  };
  const { chat, ask, calls } = setup(records, () => stream('引用 [推文:20]'));
  await chat.saveKey(key);
  const result = await ask({ usernames: ['bob', 'alice'] });
  assert.equal(result.sourceCount, 2);
  assert.deepEqual(result.citations, ['20']);
  const payload = JSON.parse(calls[0].body.messages.at(-1).content.split('\n')[1]);
  assert.deepEqual(payload.博主, ['alice', 'bob']);
  assert.deepEqual(payload.推文.map(row => row[0]), ['bob', 'alice']);
  assert.doesNotMatch(calls[0].body.messages.at(-1).content, /未选中的推文/);
  assert.equal(chat.history(['alice', 'bob'], 100).length, 1);
  assert.equal(chat.history(['alice'], 100).length, 0);
});

test('纯图片缓存参与推文分析，图片块标明所属推文且普通聊天不读取缓存', async () => {
  const url = 'https://pbs.twimg.com/media/fake-image?format=jpg';
  const records = {
    'tweets:image': batch('alice', [{ ...tweet(321, ''), images: [url] }]),
    'tweets:invalid': batch('alice', [{ ...tweet(322, ''), images: ['https://example.com/not-x.jpg'] }]),
  };
  const { chat, ask, calls, access, local } = setup(records);
  await chat.saveKey(key);
  assert.equal((await readAccounts(local)).get('alice').size, 1);
  await ask({ username: 'alice' });
  const payload = calls[0].body.messages.at(-1).content;
  assert.ok(Array.isArray(payload));
  assert.deepEqual(payload.at(-2), { type: 'text', text: '推文 321 的图片 1：' });
  assert.deepEqual(payload.at(-1), { type: 'image_url', image_url: { url, detail: 'high' } });
  const reads = access.reads;
  await ask();
  assert.equal(access.reads, reads);
  assert.equal(calls[1].body.messages.at(-1).content, '测试问题');
});

test('普通、博主、范围各自隔离，只发送最近六轮成功问答，支持单独清空', async () => {
  const { chat, ask, calls } = setup({ 'tweets:a': batch('a', [tweet(1)]), 'tweets:b': batch('b', [tweet(2)]) });
  await chat.saveKey(key);
  for (let i = 0; i < 8; i++) await ask({ question: `问题${i}`, username: 'a' });
  assert.equal(calls.at(-1).body.messages.length, 14);
  assert.equal(calls.at(-1).body.messages[1].content, '问题1');
  for (const params of [{}, { username: 'b' }, { username: 'a', limit: 500 }]) {
    await ask(params);
    assert.equal(calls.at(-1).body.messages.length, 2);
  }
  chat.reset('a', 100);
  assert.equal(chat.history('a', 100).length, 0);
  assert.equal(chat.history('b', 100).length, 1);
});

test('超过输入预算时不发送；401 不回显密钥、原始正文或服务端配置，不自动重试', async () => {
  const records = { 'tweets:1': batch('a', Array.from({ length: 11 }, (_, i) => tweet(i, '中'.repeat(20000)))) };
  const { chat, ask, calls } = setup(records, () => Response.json({ error: { code: 'invalid_api_key', message: `私密 ${key}` } }, { status: 401 }));
  await chat.saveKey(key);
  await assert.rejects(ask({ username: 'a' }), /600000/);
  await assert.rejects(ask(), error => {
    assert.match(error.message, /401.*无效.*插件/);
    assert.doesNotMatch(error.message, /私密|fake-test-only-key|\.env/);
    return true;
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(chat.history(''), []);
});

test('停止生成中断流，部分回答不进入下一轮', async () => {
  const controller = new AbortController();
  const { chat, ask, calls } = setup({}, () => stream('回答片段'));
  await chat.saveKey(key);
  await assert.rejects(ask({ signal: controller.signal, onText: () => controller.abort() }), { name: 'AbortError' });
  assert.equal(calls[0].signal.aborted, true);
  await ask();
  assert.equal(calls[1].body.messages.length, 2);
});
