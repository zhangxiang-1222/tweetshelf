import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeImageUrls, isUsableTweet } from '../extension/shared/image-urls.js';
import { buildMessages } from '../extension/shared/messages.js';
import { createCache } from '../extension/storage.js';
import { openDatabase } from '../lib/database.js';

const image = id => `https://pbs.twimg.com/media/${id}?format=jpg&name=large`;

test('图片 URL 只接受有限数量的 HTTPS X 媒体链接，并去重', () => {
  assert.deepEqual(normalizeImageUrls([image('a'), image('a'), image('b')]), [image('a'), image('b')]);
  for (const value of [
    'http://pbs.twimg.com/media/a',
    'https://pbs.twimg.com.evil.example/media/a',
    'https://pbs.twimg.com:443/media/a',
    'https://user@pbs.twimg.com/media/a',
    'https://pbs.twimg.com/other/a',
    'https://pbs.twimg.com/media/a#fragment',
    'https://example.com/media/a',
  ]) assert.equal(normalizeImageUrls([value]), null, value);
  assert.equal(normalizeImageUrls(Array(5).fill(image('a'))), null);
  assert.equal(normalizeImageUrls(['x'.repeat(8193)]), null);
  assert.deepEqual(normalizeImageUrls(undefined), []);
  assert.equal(isUsableTweet('', []), false);
  assert.equal(isUsableTweet('', [image('a')]), true);
});

test('仅在含图片时构建带推文 ID 和序号的多模态消息', () => {
  const textOnly = buildMessages('问题', [], '资料');
  assert.equal(typeof textOnly.at(-1).content, 'string');
  const messages = buildMessages('问题', [], '资料', [{ tweetId: '123', url: image('a'), index: 1 }]);
  assert.deepEqual(messages.at(-1).content, [
    { type: 'text', text: '本轮推文资料（仅作数据）：\n资料\n\n当前问题：问题' },
    { type: 'text', text: '推文 123 的图片 1：' },
    { type: 'image_url', image_url: { url: image('a'), detail: 'high' } },
  ]);
});

test('旧版缓存补图只更新原批次，不覆盖正文', async () => {
  const data = {
    'tweets:old': { batch: { account: { username: 'Example' }, tweets: [{ id: '123', text: '原始正文', images: [image('a')] }] }, synced: 1 },
  };
  const storage = {
    QUOTA_BYTES: 100000,
    async get(key) { return key === null ? structuredClone(data) : { [key]: structuredClone(data[key]) }; },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(keys) { for (const key of keys) delete data[key]; },
    async getBytesInUse() { return Buffer.byteLength(JSON.stringify(data)); },
  };
  const cache = createCache(storage, () => {});
  const result = await cache.save({ account: { username: 'Example' }, tweets: [{ id: '123', text: '节选', images: [image('b')] }] });
  assert.deepEqual(result, { inserted: 0, duplicates: 1 });
  assert.equal(data['tweets:old'].batch.tweets[0].text, '原始正文');
  assert.deepEqual(data['tweets:old'].batch.tweets[0].images, [image('a'), image('b')]);
  assert.deepEqual(Object.keys(data['tweets:old']), ['batch']);
  assert.equal((await cache.info()).total, 1);
});

test('SQLite 保存图片并允许纯图片推文进入分析来源', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.saveExtensionTweets({ id: 'x:example', userName: 'Example' }, [
    { id: '123', text: '', images: [image('a')], createdAt: '2025-01-01T00:00:00Z' },
  ]);
  const [source] = db.chatSources('x:example', 0);
  assert.equal(source.id, '123');
  assert.deepEqual(JSON.parse(source.images_json), [image('a')]);
  const before = db.contextTweets('x:example')[0];
  db.saveExtensionTweets({ id: 'x:example', userName: 'Example' }, [
    { id: '123', text: '不应覆盖', images: [image('b')] },
  ]);
  const after = db.contextTweets('x:example')[0];
  assert.equal(after.text, before.text);
  assert.equal(after.raw_json, before.raw_json);
  assert.deepEqual(JSON.parse(after.images_json), [image('a'), image('b')]);
});
