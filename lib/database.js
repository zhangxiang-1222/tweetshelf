import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const timestamp = () => new Date().toISOString();
const asBoolean = value => value ? 1 : 0;

export function openDatabase(filename) {
  if (filename !== ':memory:') mkdirSync(path.dirname(filename), { recursive: true });
  const connection = new DatabaseSync(filename);
  connection.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS accounts (
      user_id TEXT PRIMARY KEY,
      username TEXT,
      display_name TEXT NOT NULL DEFAULT '',
      profile_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tweets (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(user_id),
      author_id TEXT,
      author_username TEXT,
      text TEXT NOT NULL,
      url TEXT NOT NULL,
      posted_at TEXT,
      is_reply INTEGER NOT NULL DEFAULT 0,
      is_retweet INTEGER NOT NULL DEFAULT 0,
      is_quote INTEGER NOT NULL DEFAULT 0,
      in_reply_to_id TEXT,
      conversation_id TEXT,
      raw_json TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tweets_account_date ON tweets(account_id, posted_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS account_tweets (
      account_id TEXT NOT NULL REFERENCES accounts(user_id),
      tweet_id TEXT NOT NULL REFERENCES tweets(id),
      PRIMARY KEY (account_id, tweet_id)
    );
    CREATE TABLE IF NOT EXISTS import_jobs (
      id TEXT PRIMARY KEY,
      requested_account TEXT NOT NULL,
      account_id TEXT REFERENCES accounts(user_id),
      max_tweets INTEGER NOT NULL,
      include_replies INTEGER NOT NULL,
      status TEXT NOT NULL,
      processed_count INTEGER NOT NULL DEFAULT 0,
      new_count INTEGER NOT NULL DEFAULT 0,
      updated_count INTEGER NOT NULL DEFAULT 0,
      fetched_count INTEGER NOT NULL DEFAULT 0,
      page_count INTEGER NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS sync_checkpoints (
      account_id TEXT NOT NULL REFERENCES accounts(user_id),
      include_replies INTEGER NOT NULL,
      head_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (account_id, include_replies)
    );
    CREATE TABLE IF NOT EXISTS chat_runs (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES accounts(user_id),
      question TEXT NOT NULL,
      answer TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      model TEXT NOT NULL,
      context_hash TEXT NOT NULL,
      source_count INTEGER NOT NULL,
      input_bytes INTEGER NOT NULL,
      citations_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT,
      message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS chat_account_date ON chat_runs(account_id, created_at);
  `);
  // Additive migration: existing tweet data and jobs are preserved.
  if (!connection.prepare('PRAGMA table_info(import_jobs)').all().some(column => column.name === 'mode')) {
    connection.exec("ALTER TABLE import_jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'import'");
  }
  if (!connection.prepare('PRAGMA table_info(tweets)').all().some(column => column.name === 'images_json')) {
    connection.exec("ALTER TABLE tweets ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'");
  }
  connection.exec(`
    PRAGMA user_version = 3;
  `);

  const query = (sql, ...params) => connection.prepare(sql).all(...params);
  const get = (sql, ...params) => connection.prepare(sql).get(...params);
  const run = (sql, ...params) => connection.prepare(sql).run(...params);
  const patchable = new Set([
    'account_id', 'status', 'processed_count', 'new_count', 'updated_count',
    'fetched_count', 'page_count', 'message', 'finished_at',
  ]);

  return {
    close: () => connection.close(),
    interruptUnfinishedJobs() {
      const now = timestamp();
      run(`UPDATE import_jobs SET status = 'interrupted', message = ?, updated_at = ?, finished_at = ?
           WHERE status IN ('queued', 'running')`,
      '上次进程退出，任务已中断；已写入的推文仍然保留，可重新发起导入。', now, now);
      run("UPDATE chat_runs SET status = 'interrupted', message = ?, finished_at = ? WHERE status = 'running'",
        '服务重启，回答中断。已产生的调用可能仍计费。', now);
    },
    getAccount(id) { return get('SELECT * FROM accounts WHERE user_id = ?', id) || null; },
    accountTweetIds(accountId) {
      return new Set(query('SELECT tweet_id FROM account_tweets WHERE account_id = ?', accountId).map(row => row.tweet_id));
    },
    getCheckpoint(accountId, includeReplies) {
      return get('SELECT * FROM sync_checkpoints WHERE account_id = ? AND include_replies = ?', accountId, asBoolean(includeReplies)) || null;
    },
    setCheckpoint(accountId, includeReplies, headId) {
      run(`INSERT INTO sync_checkpoints (account_id, include_replies, head_id, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(account_id, include_replies) DO UPDATE SET head_id = excluded.head_id, updated_at = excluded.updated_at`,
      accountId, asBoolean(includeReplies), headId, timestamp());
    },
    contextTweets(accountId) {
      return query(`SELECT t.* FROM tweets t JOIN account_tweets at ON at.tweet_id = t.id
        WHERE at.account_id = ? ORDER BY LENGTH(t.id), t.id`, accountId);
    },
    chatSources(accountId, limit) {
      return query(`SELECT t.id, t.posted_at, t.author_username, t.text, t.is_retweet, t.images_json
        FROM tweets t JOIN account_tweets at ON at.tweet_id = t.id
        WHERE at.account_id = ? AND (TRIM(t.text) <> '' OR t.images_json <> '[]')
        ORDER BY t.posted_at DESC, LENGTH(t.id) DESC, t.id DESC LIMIT ?`, accountId, limit || -1).reverse();
    },
    createChat({ id, accountId, question, model, contextHash, sourceCount, inputBytes }) {
      run(`INSERT INTO chat_runs
        (id, account_id, question, status, model, context_hash, source_count, input_bytes, created_at)
        VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
      id, accountId, question, model, contextHash, sourceCount, inputBytes, timestamp());
    },
    finishChat(id, { answer, status, citations, usage, message }) {
      run(`UPDATE chat_runs SET answer = ?, status = ?, citations_json = ?, usage_json = ?, message = ?, finished_at = ? WHERE id = ?`,
        answer, status, JSON.stringify(citations), usage ? JSON.stringify(usage) : null, message, timestamp(), id);
      return this.getChat(id);
    },
    getChat(id) {
      const row = get('SELECT * FROM chat_runs WHERE id = ?', id);
      if (!row) return null;
      const { citations_json, usage_json, ...rest } = row;
      return { ...rest, citations: JSON.parse(citations_json), usage: usage_json ? JSON.parse(usage_json) : null };
    },
    listChats(accountId, limit = 20) {
      return query('SELECT id FROM chat_runs WHERE account_id = ? ORDER BY rowid DESC LIMIT ?', accountId, limit)
        .reverse().map(row => this.getChat(row.id));
    },
    chatHistory(accountId) {
      return query(`SELECT question, answer FROM chat_runs WHERE account_id = ? AND status = 'succeeded'
        ORDER BY rowid DESC LIMIT 6`, accountId).reverse();
    },
    upsertAccount(profile) {
      const now = timestamp();
      run(`INSERT INTO accounts (user_id, username, display_name, profile_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             username = COALESCE(excluded.username, accounts.username),
             display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE accounts.display_name END,
             profile_json = CASE WHEN excluded.profile_json != '{}' THEN excluded.profile_json ELSE accounts.profile_json END,
             updated_at = excluded.updated_at`,
      profile.id, profile.userName || null, profile.name || '',
      Object.keys(profile).length > 1 ? JSON.stringify(profile) : '{}', now, now);
      return get('SELECT * FROM accounts WHERE user_id = ?', profile.id);
    },
    listAccounts() {
      return query(`SELECT a.user_id, a.username, a.display_name, a.created_at, a.updated_at,
          COUNT(t.id) AS tweet_count, MIN(t.posted_at) AS earliest_at, MAX(t.posted_at) AS latest_at
        FROM accounts a LEFT JOIN account_tweets at ON at.account_id = a.user_id
        LEFT JOIN tweets t ON t.id = at.tweet_id
        GROUP BY a.user_id ORDER BY a.updated_at DESC`);
    },
    stats() {
      return {
        accounts: get('SELECT COUNT(*) AS count FROM accounts').count,
        tweets: get('SELECT COUNT(*) AS count FROM tweets').count,
      };
    },
    latestTweetUpdate() {
      return get('SELECT MAX(updated_at) AS updated_at FROM tweets').updated_at || '';
    },
    saveTweets(accountId, tweets) {
      const now = timestamp();
      let inserted = 0;
      let updated = 0;
      connection.exec('BEGIN');
      try {
        for (const tweet of tweets) {
          if (typeof tweet.id !== 'string' || !/^\d+$/.test(tweet.id) || typeof tweet.text !== 'string') {
            throw new Error('服务商返回了缺少有效 ID 或正文的推文；当前页未写入。');
          }
          const existing = get('SELECT id FROM tweets WHERE id = ?', tweet.id);
          const author = tweet.author || {};
          const parsedDate = tweet.createdAt ? new Date(tweet.createdAt) : null;
          const postedAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : null;
          // Build a trusted X permalink, rather than rendering arbitrary upstream URLs.
          const url = `https://x.com/i/status/${tweet.id}`;
          run(`INSERT INTO tweets (
              id, account_id, author_id, author_username, text, url, posted_at,
              is_reply, is_retweet, is_quote, in_reply_to_id, conversation_id,
              raw_json, fetched_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              author_id = excluded.author_id, author_username = excluded.author_username,
              text = excluded.text, url = excluded.url, posted_at = excluded.posted_at,
              is_reply = excluded.is_reply, is_retweet = excluded.is_retweet, is_quote = excluded.is_quote,
              in_reply_to_id = excluded.in_reply_to_id, conversation_id = excluded.conversation_id,
              raw_json = excluded.raw_json, updated_at = excluded.updated_at`,
          tweet.id, accountId, typeof author.id === 'string' ? author.id : null,
          typeof author.userName === 'string' ? author.userName : null, tweet.text, url, postedAt,
          asBoolean(tweet.isReply), asBoolean(tweet.isRetweet), asBoolean(tweet.isQuote),
          typeof tweet.inReplyToId === 'string' ? tweet.inReplyToId : null,
          typeof tweet.conversationId === 'string' ? tweet.conversationId : null,
          JSON.stringify(tweet), now, now);
          run('INSERT OR IGNORE INTO account_tweets (account_id, tweet_id) VALUES (?, ?)', accountId, tweet.id);
          if (existing) updated += 1;
          else inserted += 1;
        }
        run('UPDATE accounts SET updated_at = ? WHERE user_id = ?', now, accountId);
        connection.exec('COMMIT');
      } catch (error) {
        connection.exec('ROLLBACK');
        throw error;
      }
      return { inserted, updated };
    },
    saveExtensionTweets(profile, tweets) {
      const now = timestamp();
      const accountId = profile.id;
      let inserted = 0;
      let duplicates = 0;
      connection.exec('BEGIN');
      try {
        this.upsertAccount(profile);
        for (const tweet of tweets) {
          if (typeof tweet.id !== 'string' || !/^\d{1,25}$/.test(tweet.id)
            || typeof tweet.text !== 'string' || tweet.text.length > 20000
            || (tweet.images !== undefined && !Array.isArray(tweet.images))
            || (!tweet.text.trim() && !tweet.images?.length)) {
            throw new Error('扩展提交了无效推文；当前批次未写入。');
          }
          const parsedDate = tweet.createdAt ? new Date(tweet.createdAt) : null;
          const postedAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString() : null;
          const existing = get('SELECT id, images_json FROM tweets WHERE id = ?', tweet.id);
          if (existing) {
            const previous = JSON.parse(existing.images_json || '[]');
            const images = [...new Set([...previous, ...(tweet.images || [])])].slice(0, 4);
            if (images.length !== previous.length) {
              run('UPDATE tweets SET images_json = ?, updated_at = ? WHERE id = ?', JSON.stringify(images), now, tweet.id);
            }
            duplicates += 1;
          } else {
            run(`INSERT INTO tweets (
                id, account_id, author_id, author_username, text, url, posted_at,
                is_reply, is_retweet, is_quote, raw_json, fetched_at, updated_at, images_json
              ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            tweet.id, accountId, tweet.author?.userName || null, tweet.text,
            `https://x.com/i/status/${tweet.id}`, postedAt,
            asBoolean(tweet.isReply), asBoolean(tweet.isRetweet), asBoolean(tweet.isQuote),
            JSON.stringify(tweet), now, now, JSON.stringify(tweet.images || []));
            inserted += 1;
          }
          run('INSERT OR IGNORE INTO account_tweets (account_id, tweet_id) VALUES (?, ?)', accountId, tweet.id);
        }
        connection.exec('COMMIT');
      } catch (error) {
        connection.exec('ROLLBACK');
        throw error;
      }
      return { inserted, duplicates };
    },
    listTweets({ accountId = '', search = '', page = 1, pageSize = 20 } = {}) {
      const clauses = [];
      const params = [];
      if (accountId) {
        clauses.push('EXISTS (SELECT 1 FROM account_tweets at WHERE at.tweet_id = t.id AND at.account_id = ?)');
        params.push(accountId);
      }
      if (search) {
        clauses.push("t.text LIKE ? ESCAPE '\\'");
        params.push(`%${search.replace(/[\\%_]/g, '\\$&')}%`);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const total = get(`SELECT COUNT(*) AS count FROM tweets t ${where}`, ...params).count;
      const rows = query(`SELECT t.id, t.account_id, t.author_username, t.text, t.url, t.posted_at,
          t.is_reply, t.is_retweet, t.is_quote, t.updated_at,
          a.username AS account_username, a.display_name AS account_name
        FROM tweets t JOIN accounts a ON a.user_id = t.account_id ${where}
        ORDER BY t.posted_at DESC, LENGTH(t.id) DESC, t.id DESC LIMIT ? OFFSET ?`,
      ...params, pageSize, (page - 1) * pageSize);
      return { tweets: rows, total, page, pageSize };
    },
    createJob({ id, requestedAccount, maxTweets, includeReplies, mode = 'import' }) {
      const now = timestamp();
      run(`INSERT INTO import_jobs
          (id, requested_account, max_tweets, include_replies, mode, status, message, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'queued', '准备导入', ?, ?)`,
      id, requestedAccount, maxTweets, asBoolean(includeReplies), mode, now, now);
      return this.getJob(id);
    },
    updateJob(id, fields) {
      const entries = Object.entries(fields);
      if (entries.some(([key]) => !patchable.has(key))) throw new Error('不支持的任务字段。');
      run(`UPDATE import_jobs SET ${entries.map(([key]) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
        ...entries.map(([, value]) => value), timestamp(), id);
      return this.getJob(id);
    },
    getJob(id) { return get('SELECT * FROM import_jobs WHERE id = ?', id) || null; },
    listJobs() { return query('SELECT * FROM import_jobs ORDER BY created_at DESC, rowid DESC LIMIT 20'); },
  };
}
