import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../lib/database.js';
import { tweet } from './helpers.js';

function memoryDatabase(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.upsertAccount({ id: '123456', userName: 'example', name: 'Example' });
  return db;
}

test('stores string IDs, normalized dates, raw media, flags and trusted permalinks', t => {
  const db = memoryDatabase(t);
  const id = '1900000000000000001';
  db.saveTweets('123456', [tweet(id, 'hello 中文', {
    url: 'javascript:alert(1)', isReply: true,
    extendedEntities: { media: [{ type: 'photo', media_url_https: 'https://example.com/a.png' }] },
  })]);
  const row = db.listTweets().tweets[0];
  assert.equal(row.id, id);
  assert.equal(row.text, 'hello 中文');
  assert.equal(row.url, `https://x.com/i/status/${id}`);
  assert.equal(row.posted_at, '2025-01-01T00:00:00.000Z');
  assert.equal(row.is_reply, 1);
  assert.deepEqual(db.stats(), { accounts: 1, tweets: 1 });
});

test('repeat imports update instead of duplicating and retain associations for multiple accounts', t => {
  const db = memoryDatabase(t);
  assert.deepEqual(db.saveTweets('123456', [tweet('100')]), { inserted: 1, updated: 0 });
  assert.deepEqual(db.saveTweets('123456', [tweet('100', 'edited')]), { inserted: 0, updated: 1 });
  db.upsertAccount({ id: '654321', userName: 'other' });
  db.saveTweets('654321', [tweet('100', 'edited')]);
  assert.equal(db.stats().tweets, 1);
  assert.equal(db.listTweets({ accountId: '654321' }).total, 1);
  assert.equal(db.listTweets({ accountId: '123456' }).tweets[0].text, 'edited');
  assert.deepEqual(db.listAccounts().map(account => account.tweet_count), [1, 1]);
});

test('local search is parameterized, literal, paginated and handles null dates', t => {
  const db = memoryDatabase(t);
  db.saveTweets('123456', [tweet('10', '100% done'), tweet('9', 'a_b'), tweet('8', '中文', { createdAt: 'invalid' })]);
  assert.equal(db.listTweets({ search: '%' }).total, 1);
  assert.equal(db.listTweets({ search: '_' }).total, 1);
  assert.equal(db.listTweets({ search: "' OR 1=1 --" }).total, 0);
  assert.equal(db.listTweets({ page: 2, pageSize: 1 }).tweets[0].id, '9');
  assert.equal(db.listTweets({ search: '中文' }).tweets[0].posted_at, null);
});

test('rolls back an entire malformed page, not earlier pages', t => {
  const db = memoryDatabase(t);
  db.saveTweets('123456', [tweet('1')]);
  assert.throws(() => db.saveTweets('123456', [tweet('2'), { id: 3, text: 'bad numeric id' }]));
  assert.equal(db.stats().tweets, 1);
});

test('data persists across database restarts and unfinished jobs become interrupted', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'ai-talk-db-'));
  const filename = path.join(directory, 'data.sqlite');
  try {
    let db = openDatabase(filename);
    db.upsertAccount({ id: '123456', userName: 'example' });
    db.saveTweets('123456', [tweet('100', 'with media', {
      extendedEntities: { media: [{ media_url_https: 'https://example.com/a.png' }] },
    })]);
    db.createJob({ id: 'test', requestedAccount: '@example', maxTweets: 100, includeReplies: true });
    db.close();
    db = openDatabase(filename);
    try {
      db.interruptUnfinishedJobs();
      assert.equal(db.stats().tweets, 1);
      assert.equal(db.getJob('test').status, 'interrupted');
      assert.equal(db.listTweets().tweets[0].id, '100');
    } finally { db.close(); }
    const reader = new DatabaseSync(filename, { readOnly: true });
    try {
      const raw = JSON.parse(reader.prepare('SELECT raw_json FROM tweets WHERE id = ?').get('100').raw_json);
      assert.equal(raw.extendedEntities.media[0].media_url_https, 'https://example.com/a.png');
    } finally { reader.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
