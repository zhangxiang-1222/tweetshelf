import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../extension/shared/errors.js';
import { streamDeepSeek } from '../extension/shared/deepseek.js';
import { buildMessages, verifyCitations } from '../extension/shared/messages.js';
import { normalizeImageUrls } from '../extension/shared/image-urls.js';

export function requireAccount(database, accountId) {
  if (typeof accountId !== 'string' || !/^(?:\d{1,25}|x:[A-Za-z0-9_]{1,15})$/.test(accountId)) {
    throw new AppError('请选择一位博主。');
  }
  const account = database.getAccount(accountId);
  if (!account) throw new AppError('未找到该博主。', 404);
  return account;
}

function prepare(database, config, body) {
  const { accountId, limit = 0 } = body;
  const account = requireAccount(database, accountId);
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question || question.length > 4000) throw new AppError('请输入 1～4000 个字符的问题。');
  if (![0, 100, 500].includes(limit)) throw new AppError('推文范围无效。');
  if (!config.deepseekApiKey) throw new AppError('请在 .env 中配置 DEEPSEEK_API_KEY 并重启本地服务。', 503);
  const sources = database.chatSources(accountId, limit).map(tweet => ({
    ...tweet,
    images: normalizeImageUrls(JSON.parse(tweet.images_json || '[]')) || [],
  }));
  if (!sources.length) throw new AppError('该博主暂无可用的推文资料。');
  const context = JSON.stringify({
    博主: account.username || accountId,
    字段: ['ID', '时间', '作者', '是否转推', '正文', '图片'],
    推文: sources.map(t => [t.id, t.posted_at, t.author_username, Boolean(t.is_retweet), t.text, t.images]),
  });
  const images = sources.flatMap(tweet => tweet.images.map((url, index) => ({ tweetId: tweet.id, url, index: index + 1 })));
  const messages = buildMessages(question, database.chatHistory(accountId), context, images);
  const inputBytes = Buffer.byteLength(JSON.stringify(messages));
  if (inputBytes > config.chatInputBudget) {
    throw new AppError(`本轮输入 ${inputBytes} 字节，超过预算 ${config.chatInputBudget} 字节。请缩小推文范围或调整 CHAT_INPUT_BYTE_BUDGET。未调用 DeepSeek。`, 413);
  }
  const run = {
    id: randomUUID(), accountId, question, model: config.deepseekModel, inputBytes,
    sourceCount: sources.length, imageCount: images.length, contextHash: createHash('sha256').update(context).digest('hex'),
  };
  return { run, messages, ids: new Set(sources.map(t => t.id)) };
}

export function createChatService(database, config, fetchImpl) {
  const active = new Map();
  const shutdown = new AbortController();

  async function generate(prepared, signal, emit) {
    const { run, messages, ids } = prepared;
    const timeout = AbortSignal.timeout(180000);
    const combined = AbortSignal.any([signal, shutdown.signal, timeout]);
    let answer = '';
    let usage = null;
    let status = 'succeeded';
    let message = '';
    try {
      combined.throwIfAborted();
      emit({ type: 'start', id: run.id, sourceCount: run.sourceCount, imageCount: run.imageCount });
      usage = await streamDeepSeek({
        config, messages, signal: combined, fetchImpl,
        keyHint: '请核对服务启动时使用的 DEEPSEEK_API_KEY，环境变量优先于 .env。',
        onText(text) {
          answer += text;
          emit({ type: 'delta', text });
        },
      });
      if (!answer.trim()) throw new AppError('DeepSeek 没有返回回答。', 502);
    } catch (error) {
      status = combined.aborted ? 'interrupted' : 'failed';
      if (timeout.aborted) message = 'DeepSeek 请求超时，已停止等待，已产生的调用可能计费。';
      else if (combined.aborted) message = '回答已中断，已产生的调用可能计费。';
      else message = error instanceof AppError ? error.message : '与 DeepSeek 的连接失败或中断，请检查网络。';
    }
    const chat = database.finishChat(run.id, { ...verifyCitations(answer, ids), usage, status, message });
    emit({ type: 'finish', chat });
  }

  return {
    history(accountId) {
      requireAccount(database, accountId);
      return database.listChats(accountId);
    },
    ask(body, signal, emit) {
      if (shutdown.signal.aborted) throw new AppError('服务正在关闭。', 503);
      if (active.has(body?.accountId)) throw new AppError('该博主已有回答正在生成，请稍后再试。', 409);
      const prepared = prepare(database, config, body ?? {});
      const { accountId } = prepared.run;
      database.createChat(prepared.run);
      const task = generate(prepared, signal, emit).finally(() => active.delete(accountId));
      active.set(accountId, task);
      return task;
    },
    async close() {
      shutdown.abort();
      await Promise.allSettled(active.values());
    },
  };
}
