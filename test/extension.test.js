import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { openDatabase } from '../lib/database.js';
import { profileName } from '../extension/config.js';
import { createCache } from '../extension/storage.js';
import { tweet } from './helpers.js';

const profile = { id: 'x:example', userName: 'Example' };
const script = readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');

test('扩展按需申请所选 AI 服务权限，采集仅支持博主主页', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  for (const [size, file] of Object.entries({ ...manifest.icons, ...manifest.action.default_icon })) {
    assert.equal(file, `icons/icon-${size}.png`);
    const image = readFileSync(new URL(`../extension/${file}`, import.meta.url));
    assert.deepEqual([...image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(image.readUInt32BE(16), Number(size));
    assert.equal(image.readUInt32BE(20), Number(size));
  }
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage']);
  assert.deepEqual(manifest.host_permissions ?? [], []);
  assert.deepEqual(manifest.optional_host_permissions, ['https://api.deepseek.com/*', 'https://api.openai.com/*', 'https://api.anthropic.com/*']);
  assert.equal(profileName('https://x.com/Example_1/?lang=zh'), 'Example_1');
  for (const url of ['https://x.com/home', 'https://x.com/i', 'https://x.com/search?q=test',
    'https://x.com/example/status/123', 'https://example.com/user', 'http://x.com/example', undefined]) {
    assert.equal(profileName(url), '');
  }
});

function localStorageMock() {
  const data = { settings: { limit: 10 } };
  const size = value => Object.entries(value).reduce((n, [key, row]) => n + Buffer.byteLength(key + JSON.stringify(row)), 0);
  return {
    QUOTA_BYTES: 1024,
    async get(key) { return structuredClone(key === null ? data : { [key]: data[key] }); },
    async set(items) {
      if (size({ ...data, ...items }) > this.QUOTA_BYTES) throw new Error('QUOTA_BYTES quota exceeded');
      Object.assign(data, structuredClone(items));
    },
    async remove(keys) { for (const key of keys) delete data[key]; },
    async getBytesInUse() { return size(data); },
  };
}

const batch = (id, text = '测试') => ({ account: { username: 'Example' }, tweets: [{ id, text }] });

test('插件兼容两种旧批次，重启后去重，新增批次只保存推文数据', async () => {
  const storage = localStorageMock();
  await storage.set({
    'tweets:old1': { batch: batch('1'), synced: 1 },
    'tweets:old2': { batch: batch('2'), synced: 0 },
  });
  const cache = createCache(storage, () => {});
  const original = await storage.get(null);
  assert.equal((await cache.info()).total, 2);
  assert.deepEqual(await storage.get(null), original);
  await Promise.all([cache.save(batch('3')), cache.save(batch('3'))]);
  const records = Object.entries(await storage.get(null)).filter(([key]) => !(key in original));
  assert.deepEqual(records.map(([, record]) => record), [{ batch: batch('3') }]);
  const restarted = createCache(storage, () => {});
  assert.equal((await restarted.info()).total, 3);
  assert.equal((await restarted.save(batch('2'))).duplicates, 1);
  assert.equal((await restarted.save({ ...batch('2'), account: { username: 'Other' } })).inserted, 1);
  assert.match((await restarted.clearTweets(3)).error, /数量已变化/);
  assert.equal((await restarted.info()).total, 4);
  assert.equal((await restarted.clearTweets(4)).total, 0);
  assert.deepEqual(await storage.get(null), { settings: { limit: 10 } });
});

test('单独删除博主时清除全部新旧批次和配图，不影响近似用户名、同 ID 推文、设置或密钥', async () => {
  const storage = localStorageMock();
  const keep = {
    settings: { limit: 10 }, deepseekApiKey: 'fake-d', anthropicApiKey: 'fake-c', openaiApiKey: 'fake-g',
    'tweets:other': { batch: { ...batch('1'), account: { username: 'Example2' } } },
  };
  await storage.set({
    ...keep,
    'tweets:old': { batch: batch('1'), synced: 1 },
    'tweets:copy': { batch: { account: { username: 'example' },
      tweets: [{ id: '1', text: '', images: ['https://pbs.twimg.com/media/fake'] }] } },
  });
  let warning;
  const cache = createCache(storage, near => { warning = near; });
  await cache.save(batch('2'));
  storage.QUOTA_BYTES = await storage.getBytesInUse();
  assert.equal((await cache.info()).near, true);
  const result = await cache.clearAccount('EXAMPLE', 2);
  assert.equal(result.username, 'example');
  assert.equal(result.removed, 2);
  assert.equal(result.total, 1);
  assert.equal(result.used, await storage.getBytesInUse());
  assert.equal(warning, false);
  assert.deepEqual(await storage.get(null), keep);
  assert.equal((await cache.save(keep['tweets:other'].batch)).duplicates, 1);
  assert.equal((await cache.save(batch('1'))).inserted, 1);
  assert.equal((await createCache(storage, () => {}).info()).total, 2);
});

test('确认后有新增、名称无效或存储删除失败时保留缓存和索引，之后能重新删除', async () => {
  const storage = localStorageMock();
  const cache = createCache(storage, () => {});
  await cache.save(batch('1'));
  const [, refused] = await Promise.all([cache.save(batch('2')), cache.clearAccount('Example', 1)]);
  assert.match(refused.error, /数量已变化/);
  const before = await storage.get(null);
  for (const name of ['', null, 'example:', '@example']) assert.match((await cache.clearAccount(name, 2)).error, /名称无效/);
  const remove = storage.remove;
  storage.remove = async () => { throw new Error('模拟失败'); };
  await assert.rejects(cache.clearAccount('example', 2), /模拟失败/);
  assert.deepEqual(await storage.get(null), before);
  assert.equal((await cache.info()).total, 2);
  storage.remove = remove;
  assert.equal((await cache.clearAccount('example', 2)).total, 0);
});

test('插件按实际配额达到九成提醒，超额不覆盖，满额仍可清空推文', async () => {
  const storage = localStorageMock();
  let warning;
  const cache = createCache(storage, near => { warning = near; });
  assert.equal((await cache.info()).near, false);
  await cache.save(batch('1', 'x'.repeat(810)));
  assert.equal(warning, true);
  const { used } = await cache.info();
  assert.ok(used >= 0.9 * storage.QUOTA_BYTES);
  storage.QUOTA_BYTES = used;
  const before = await storage.get(null);
  assert.equal((await cache.save(batch('2'))).full, true);
  assert.deepEqual(await storage.get(null), before);
  assert.equal((await cache.info()).total, 1);
  await cache.clearTweets(1);
  assert.equal(warning, false);
  assert.equal((await cache.save(batch('2'))).inserted, 1);
});

test('相同 ID 只补充关联，保留历史正文和原始数据，批内也去重', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.upsertAccount({ id: '123', userName: 'Example' });
  const original = tweet('111', '历史完整正文', { isReply: true });
  db.saveTweets('123', [original]);
  const result = db.saveExtensionTweets(profile, [tweet('111', '节选'), tweet('222'), tweet('222')]);
  assert.deepEqual(result, { inserted: 1, duplicates: 2 });
  assert.deepEqual(db.stats(), { accounts: 2, tweets: 2 });
  assert.equal(db.listTweets({ accountId: '123' }).total, 1);
  assert.equal(db.listTweets({ accountId: profile.id }).total, 2);
  assert.deepEqual(JSON.parse(db.contextTweets(profile.id)[0].raw_json), original);
});

test('扩展写入失败时账号、推文和关联一起回滚', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  assert.throws(() => db.saveExtensionTweets(profile, [tweet('100'), tweet('abc')]));
  assert.deepEqual(db.stats(), { accounts: 0, tweets: 0 });
});

function article(id, author = 'Example', text = '正文', quoted = false) {
  const node = {
    getClientRects: () => [{}],
    querySelector(selector) {
      if (selector.includes('User-Name')) return {
        dateTime: '2025-01-01T00:00:00Z',
        closest: () => ({ origin: 'https://x.com', pathname: `/${author}/status/${id}`, closest: () => node }),
      };
      if (selector.includes('tweetText')) return {
        innerText: text, getClientRects: () => [{}], closest: s => s === 'article' || quoted ? node : null,
      };
      return null;
    },
  };
  return node;
}

function page(articles, error = '') {
  let listener;
  let tick;
  const batches = [];
  const header = { innerText: 'Example\n@example', querySelector: () => null };
  const location = new URL('https://x.com/Example');
  const column = { querySelector: () => null };
  const document = { hidden: false, querySelector: selector => selector.includes('primaryColumn') ? column : header, querySelectorAll: () => articles };
  const window = {
    innerHeight: 1000, scrollY: 0, bottom: 3000, addEventListener() {},
    scrollBy({ top }) { this.scrollY = Math.min(this.scrollY + top, this.bottom); },
  };
  const runtime = {
    id: 'test', onMessage: { addListener: callback => { listener = callback; } },
    async sendMessage({ batch }) {
      batches.push(batch);
      return error ? { error } : { inserted: batch.tweets.length, duplicates: 0 };
    },
  };
  vm.runInNewContext(script, {
    document, location, URL, chrome: { runtime }, window, TextEncoder,
    setInterval(callback) { tick = callback; return 1; }, clearInterval() { tick = undefined; },
  });
  function send(type, limit) {
    let result;
    listener({ type, username: 'Example', limit }, { id: runtime.id }, value => { result = value; });
    return result;
  }
  // 开始消息立即返回状态，首批写入确认在另一个微任务中完成。
  async function start(limit) {
    send('start', limit);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { batches, send, start, document, header, column, window, runtime, location, scan: () => tick?.() };
}

test('采集合法配图链接并允许纯图片推文，忽略非 X 图片地址', async () => {
  const node = article('99', 'Example', '');
  node.querySelectorAll = selector => {
    if (selector.includes('tweetText')) return [];
    if (selector.includes('tweetPhoto')) return [
      { currentSrc: 'https://pbs.twimg.com/media/fake-a?format=jpg', closest: value => value === 'article' ? node : null },
      { currentSrc: 'https://pbs.twimg.com.evil.example/media/fake-b', closest: value => value === 'article' ? node : null },
      { currentSrc: 'https://pbs.twimg.com/media/fake-c', closest: value => value === 'article' ? node : null },
    ];
    return [];
  };
  const p = page([node]);
  await p.start(1);
  await p.scan();
  assert.equal(p.batches.length, 1);
  assert.deepEqual(Array.from(p.batches[0].tweets[0].images), [
    'https://pbs.twimg.com/media/fake-a?format=jpg',
    'https://pbs.twimg.com/media/fake-c',
  ]);
  assert.equal(p.batches[0].tweets[0].text, '');
});

test('等待本屏所有写入确认后再自动滚动，后台、暂停和停止均不滚动', async () => {
  const articles = Array.from({ length: 26 }, (_, i) => article(String(i)));
  const p = page(articles);
  const save = p.runtime.sendMessage;
  let confirm;
  p.runtime.sendMessage = message => new Promise(resolve => { confirm = () => resolve(save(message)); });
  await p.start();
  await p.scan();
  assert.equal(p.send('status').busy, true);
  assert.equal(p.window.scrollY, 0);
  p.runtime.sendMessage = save;
  confirm();
  await new Promise(resolve => setImmediate(resolve));
  await p.scan();
  assert.equal(p.send('status').inserted, 26);
  assert.equal(p.window.scrollY, 0);
  await p.scan();
  assert.equal(p.window.scrollY, 650);
  p.document.hidden = true;
  await p.scan();
  p.document.hidden = false;
  assert.equal(p.send('pause').paused, true);
  articles.push(article('27'));
  await p.scan();
  assert.equal(p.window.scrollY, 650);
  assert.equal(p.send('status').inserted, 26);
  p.send('resume');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.send('status').inserted, 27);
  await p.scan();
  assert.equal(p.window.scrollY, 1300);
  p.send('stop');
  await p.scan();
  assert.equal(p.window.scrollY, 1300);
});

test('触底后等新内容，恢复滚动；持续无更多内容才停止', async () => {
  const articles = [article('1')];
  const p = page(articles);
  p.window.bottom = 0;
  await p.start();
  for (let i = 0; i < 14; i++) await p.scan();
  assert.equal(p.send('status').waiting, true);
  articles.push(article('2'));
  p.window.bottom = 500;
  await p.scan();
  await p.scan();
  assert.equal(p.window.scrollY, 500);
  assert.equal(p.send('status').inserted, 2);
  for (let i = 0; i < 15; i++) await p.scan();
  assert.equal(p.send('status').running, false);
  assert.match(p.send('status').reason, /没有更多/);
});

test('加载超时暂停，手动继续后保留进度并按自定义上限停止', async () => {
  const articles = [article('1')];
  const p = page(articles);
  for (const invalid of [0, 1.2, 3201]) assert.ok(p.send('start', invalid).error);
  p.column.querySelector = selector => selector.includes('progressbar') ? {} : null;
  await p.start(2);
  for (let i = 0; i < 15; i++) await p.scan();
  assert.equal(p.send('status').paused, true);
  assert.equal(p.window.scrollY, 0);
  p.column.querySelector = () => null;
  articles.push(article('2'), article('3'));
  p.send('resume');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.send('status').inserted, 2);
  assert.equal(p.send('status').running, false);
  assert.equal(p.batches[1].tweets.length, 1);
});

test('仅主动开始后采集，过滤他人、引用和重复节点；后台暂停，离开主页停止', async () => {
  const articles = [article('1'), article('1'), article('2', 'other'), article('3', 'Example', '引用', true)];
  const p = page(articles);
  assert.equal(p.send('status'), null);
  assert.equal(p.batches.length, 0);
  await p.start();
  assert.equal(p.batches[0].tweets.length, 1);
  assert.equal(p.batches[0].tweets[0].id, '1');
  articles.push(article('4'));
  p.document.hidden = true;
  await p.scan();
  assert.equal(p.batches.length, 1);
  p.document.hidden = false;
  await p.scan();
  assert.equal(p.send('status').inserted, 2);
  p.location.pathname = '/Other';
  await p.scan();
  assert.equal(p.send('status').running, false);
  assert.equal(p.batches.length, 2);
});

test('受保护标记、身份不符或服务异常时不继续采集', async () => {
  const p = page([article('1')]);
  p.header.innerText = '@other';
  assert.ok(p.send('start').error);
  p.header.innerText = '@example';
  p.header.querySelector = () => ({});
  assert.match(p.send('start').error, /受保护/);
  assert.equal(p.batches.length, 0);
  const broken = page([article('2')], '写入失败');
  await broken.start();
  await broken.scan();
  assert.equal(broken.send('status').reason, '写入失败');
  assert.equal(broken.send('status').inserted, 0);
  assert.equal(broken.batches.length, 1);
});

test('批次同时受条数和字节数限制，手动停止后不再写入', async () => {
  const p = page(Array.from({ length: 30 }, (_, i) => article(String(i))));
  await p.start();
  assert.equal(p.batches[0].tweets.length, 25);
  p.send('stop');
  await p.scan();
  assert.equal(p.batches.length, 1);
  const large = page(Array.from({ length: 5 }, (_, i) => article(String(i), 'Example', '中'.repeat(20000))));
  await large.start();
  await large.scan();
  assert.equal(large.batches.length, 2);
  assert.equal(large.send('status').inserted, 5);
  for (const batch of large.batches) assert.ok(Buffer.byteLength(JSON.stringify(batch)) <= 192 * 1024);
});

test('插件写满时暂停且不计入本批，释放空间后重试同一屏', async () => {
  const p = page([article('13')]);
  const save = p.runtime.sendMessage;
  p.runtime.sendMessage = async () => ({ full: true });
  await p.start(1);
  assert.equal(p.send('status').paused, true);
  assert.equal(p.send('status').inserted, 0);
  await p.scan();
  assert.equal(p.window.scrollY, 0);
  p.runtime.sendMessage = save;
  p.send('resume');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.batches[0].tweets[0].id, '13');
  assert.equal(p.send('status').inserted, 1);
  assert.equal(p.send('status').running, false);
});

test('模拟滚动加载 3201 条，达到 3200 条后自动停止', async () => {
  const articles = [];
  const p = page(articles);
  await p.start();
  for (let offset = 0; offset <= 3200; offset += 25) {
    articles.length = 0;
    for (let i = offset; i < offset + 25 && i <= 3200; i++) articles.push(article(String(i)));
    await p.scan();
  }
  assert.equal(p.batches.length, 128);
  assert.equal(p.send('status').inserted, 3200);
  assert.equal(p.send('status').running, false);
});
