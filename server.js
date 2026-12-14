import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig, PROJECT_ROOT } from './lib/config.js';
import { openDatabase } from './lib/database.js';
import { AppError } from './extension/shared/errors.js';
import { normalizeImageUrls } from './extension/shared/image-urls.js';
import { createChatService } from './lib/chat.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/chat.js', ['chat.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/icon.svg', ['../extension/icons/icon.svg', 'image/svg+xml']],
]);
const extensionOriginPattern = /^chrome-extension:\/\/[a-p]{32}$/;

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function readJson(request, maxBytes = 192 * 1024) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AppError('请使用 application/json 发送请求。', 415);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new AppError('请求内容过大，请减少提交的内容。', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new AppError('请求不是有效 JSON。'); }
}

function positiveInteger(value, fallback, max) {
  const number = value === null ? fallback : Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) throw new AppError('分页参数无效。');
  return number;
}

function validateExtensionBatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError('请求内容必须是 JSON 对象。');
  const username = typeof body.account?.username === 'string' ? body.account.username.replace(/^@/, '') : '';
  if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) throw new AppError('无法识别当前 X 博主用户名。');
  if (!Array.isArray(body.tweets) || body.tweets.length < 1 || body.tweets.length > 25) {
    throw new AppError('每批必须包含 1～25 条推文。');
  }
  const tweets = body.tweets.map(tweet => {
    if (!tweet || typeof tweet !== 'object' || typeof tweet.id !== 'string' || !/^\d{1,25}$/.test(tweet.id)) {
      throw new AppError('推文包含无效 ID；当前批次未写入。');
    }
    if (typeof tweet.text !== 'string' || tweet.text.length > 20000) {
      throw new AppError('推文正文格式无效或超过 20000 个字符。');
    }
    const images = normalizeImageUrls(tweet.images);
    if (!images || (!tweet.text.trim() && !images.length)) throw new AppError('推文图片地址无效，或推文没有正文和图片。');
    if (tweet.createdAt !== undefined && tweet.createdAt !== null
      && (typeof tweet.createdAt !== 'string' || tweet.createdAt.length > 80 || !Number.isFinite(Date.parse(tweet.createdAt)))) {
      throw new AppError('推文日期格式无效。');
    }
    return {
      id: tweet.id,
      text: tweet.text,
      images,
      createdAt: tweet.createdAt || null,
      author: { userName: username },
      isReply: tweet.isReply === true,
      isRetweet: tweet.isRetweet === true,
      isQuote: tweet.isQuote === true,
      source: 'chrome-extension-dom-v1',
    };
  });
  return {
    username,
    displayName: typeof body.account.displayName === 'string' ? body.account.displayName.slice(0, 100) : '',
    tweets,
  };
}

export function createApplication({ config = loadConfig(), fetchImpl = fetch } = {}) {
  config = { ...loadConfig({}), ...config };
  const database = openDatabase(config.databasePath);
  database.interruptUnfinishedJobs();
  const chats = createChatService(database, config, fetchImpl);

  const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const host = request.headers.host;
      if (!host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) throw new AppError('仅接受本机访问。', 403);
      const url = new URL(request.url, `http://${host}`);
      const origin = request.headers.origin || '';
      const extensionOrigin = extensionOriginPattern.test(origin);

      if (request.method === 'OPTIONS' && url.pathname === '/api/extension/import' && extensionOrigin) {
        response.writeHead(204, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-AI-Talk-Extension',
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        });
        response.end();
        return;
      }

      if (request.method !== 'GET') {
        const allowedWebWrite = !origin || origin === `http://${host}`;
        const allowedExtensionWrite = url.pathname === '/api/extension/import'
          && extensionOrigin && request.headers['x-ai-talk-extension'] === '1';
        if (!allowedWebWrite && !allowedExtensionWrite) throw new AppError('拒绝跨站请求。', 403);
        if (allowedExtensionWrite) {
          response.setHeader('Access-Control-Allow-Origin', origin);
          response.setHeader('Vary', 'Origin');
        } else if (request.headers['x-requested-with'] !== 'ai-talk') {
          throw new AppError('拒绝跨站请求。请通过本机网页操作。', 403);
        }
      }

      if (request.method === 'GET' && url.pathname === '/api/extension/health') {
        return sendJson(response, 200, { extensionApi: 1 });
      }
      if (request.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(response, 200, {
          stats: database.stats(),
          accounts: database.listAccounts(),
          updatedAt: database.latestTweetUpdate(),
          chat: { configured: Boolean(config.deepseekApiKey), model: config.deepseekModel },
        });
      }
      if (request.method === 'GET' && url.pathname === '/api/chats') {
        return sendJson(response, 200, { chats: chats.history(url.searchParams.get('accountId')) });
      }
      if (request.method === 'POST' && url.pathname === '/api/chat') {
        const body = await readJson(request, 32 * 1024);
        if (response.destroyed) return;
        const controller = new AbortController();
        response.once('close', () => controller.abort());
        await chats.ask(body, controller.signal, event => {
          if (response.destroyed) return;
          if (!response.headersSent) response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
          response.write(JSON.stringify(event) + '\n');
        });
        return response.end();
      }
      if (request.method === 'GET' && url.pathname === '/api/tweets') {
        const accountId = url.searchParams.get('accountId') || '';
        const search = (url.searchParams.get('search') || '').trim();
        if (accountId && !/^(?:\d{1,25}|x:[A-Za-z0-9_]{1,15})$/.test(accountId)) throw new AppError('账号 ID 无效。');
        if (search.length > 200) throw new AppError('搜索词不能超过 200 个字符。');
        return sendJson(response, 200, database.listTweets({
          accountId, search,
          page: positiveInteger(url.searchParams.get('page'), 1, 1000000),
          pageSize: positiveInteger(url.searchParams.get('pageSize'), 20, 100),
        }));
      }
      if (request.method === 'POST' && url.pathname === '/api/extension/import') {
        if (!extensionOrigin || request.headers['x-ai-talk-extension'] !== '1') {
          throw new AppError('仅接受已加载的 Chrome 扩展写入。', 403);
        }
        const batch = validateExtensionBatch(await readJson(request));
        const accountId = `x:${batch.username.toLowerCase()}`;
        const counts = database.saveExtensionTweets({
          id: accountId, userName: batch.username, name: batch.displayName,
        }, batch.tweets);
        return sendJson(response, 200, { accountId, ...counts });
      }
      if (request.method === 'GET' && assets.has(url.pathname)) {
        const [filename, contentType] = assets.get(url.pathname);
        const body = await readFile(path.join(PROJECT_ROOT, 'public', filename));
        response.writeHead(200, { 'Content-Type': contentType });
        response.end(body);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/favicon.ico') {
        response.writeHead(204); response.end(); return;
      }
      throw new AppError('页面或接口不存在。', 404);
    } catch (error) {
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) return response.end(JSON.stringify({ type: 'error', message: '保存对话失败，请刷新记录检查。' }) + '\n');
      const status = error instanceof AppError ? error.statusCode : 500;
      if (status === 500) console.error('本地请求处理失败，请检查 SQLite 文件权限或服务器配置。');
      sendJson(response, status, { error: status === 500 ? '服务器处理失败，请查看终端。' : error.message });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;

  return {
    server, database,
    async close() {
      const serverClosed = new Promise((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close(error => error ? reject(error) : resolve());
      });
      await Promise.all([serverClosed, chats.close()]);
      database.close();
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = loadConfig();
    const app = createApplication({ config });
    app.server.on('error', error => {
      console.error(error.code === 'EADDRINUSE'
        ? `端口 ${config.port} 已占用。请修改 .env 中的 PORT 后重试。`
        : '服务器启动失败，请检查配置和数据文件权限。');
      process.exitCode = 1;
    });
    app.server.listen(config.port, '127.0.0.1', () => {
      console.log(`TweetShelf 已启动 http://127.0.0.1:${config.port}`);
      console.log('资料库仅保存由 Chrome 扩展主动提交的页面可见推文。');
    });
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      await app.close();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
