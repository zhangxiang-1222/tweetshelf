import { prefix } from './storage.js';
import { AppError } from './shared/errors.js';
import { providers, streamProvider } from './shared/providers.js';
import { buildMessages, verifyCitations } from './shared/messages.js';
import { isUsableTweet, normalizeImageUrls } from './shared/image-urls.js';

// 不将批次中的额外字段或其他插件设置作为资料发送。
export async function readAccounts(local, target) {
  const accounts = new Map();
  for (const [key, record] of Object.entries(await local.get(null))) {
    if (!key.startsWith(prefix)) continue;
    const batch = record?.batch;
    const name = batch?.account?.username;
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_]{1,15}$/.test(name) || !Array.isArray(batch.tweets)) continue;
    const username = name.toLowerCase();
    if (target && target !== username) continue;
    for (const tweet of batch.tweets) {
      const { id, text, createdAt } = tweet || {};
      const images = normalizeImageUrls(tweet?.images);
      if (typeof id !== 'string' || !/^\d{1,25}$/.test(id) || !images || !isUsableTweet(text, images)) continue;
      if (!accounts.has(username)) accounts.set(username, new Map());
      const timestamp = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
      const time = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
      const prior = accounts.get(username).get(id);
      accounts.get(username).set(id, { id, time: time || prior?.time || null, text: text || prior?.text || '', images: [...new Set([...(prior?.images || []), ...images])] });
    }
  }
  return accounts;
}

function permissionFor(provider) {
  return { origins: [`${new URL(provider.endpoint).origin}/*`] };
}

function modelFor(provider, model = '') {
  if (!providers[provider]) throw new AppError('AI 服务选择无效。');
  if (typeof model !== 'string') throw new AppError('模型 ID 格式无效。');
  return model.trim() || providers[provider].model;
}

export function createChatSession({ storage, permissions }, fetchImpl = fetch) {
  const { session, local } = storage;
  const conversations = new Map();
  const normalizeUsernames = (usernames, username = '') => {
    const names = Array.isArray(usernames) ? usernames : username ? [username] : typeof usernames === 'string' ? [usernames] : [];
    return [...new Set(names.map(name => name.toLowerCase()))].sort();
  };
  const scope = (usernames, limit, provider = 'deepseek', model = '') => {
    const names = normalizeUsernames(usernames);
    return JSON.stringify([names, limit, provider, modelFor(provider, model)]);
  };

  async function readKey(name) {
    const keyName = providers[name]?.keyName;
    if (!keyName) return '';
    const persistent = await local.get(keyName);
    if (persistent[keyName]) return persistent[keyName];
    return (await session.get(keyName))[keyName] || '';
  }

  async function saveKey(name, value, remember = true) {
    if (!providers[name] && (value === undefined || typeof value === 'boolean')) {
      remember = typeof value === 'boolean' ? value : remember;
      value = name;
      name = 'deepseek';
    }
    const provider = providers[name];
    if (!provider) throw new AppError('AI 服务选择无效。');
    const apiKey = typeof value === 'string' ? value.trim() : '';
    if (!/^[!-~]+$/.test(apiKey) || /^Bearer/i.test(apiKey)) {
      throw new AppError('请只填写密钥本身，不要包含空格或 Bearer 前缀。');
    }
    // 直接在用户保存操作中请求所选服务的权限，不在加载页面时授权或验证密钥。
    if (!await permissions.request(permissionFor(provider))) throw new AppError(`未获准访问 ${provider.label} 官方 API，密钥未保存。`);
    if (remember) {
      await local.set({ [provider.keyName]: apiKey });
      await session.remove(provider.keyName);
    } else {
      await session.set({ [provider.keyName]: apiKey });
      await local.remove(provider.keyName);
    }
  }

  async function ask({ provider: providerName = 'deepseek', model, username = '', usernames, limit = 100, question, signal, onText }) {
    question = question.trim();
    if (!question || question.length > 4000) throw new AppError('请输入 1～4000 个字符的问题。');
    if (![100, 500, 0].includes(limit)) throw new AppError('推文范围无效。');
    const selected = normalizeUsernames(usernames, username);
    if (selected.some(name => !/^[a-zA-Z0-9_]{1,15}$/.test(name))) throw new AppError('博主选择无效，请刷新列表后重试。');
    const provider = providers[providerName];
    if (!provider) throw new AppError('AI 服务选择无效，请刷新页面。');
    const apiKey = await readKey(providerName);
    if (!apiKey) throw new AppError(`请先设置 ${provider.label} API Key。`);
    if (!await permissions.contains(permissionFor(provider))) throw new AppError(`访问权限已关闭，请重新保存 API Key 并允许访问 ${provider.label}。`);
    const modelName = modelFor(providerName, model);
    if (!/^[a-zA-Z0-9._-]{1,100}$/.test(modelName)) {
      throw new AppError('模型 ID 格式无效，请使用字母、数字、点、下划线或连字符。');
    }

    const id = scope(selected, limit, providerName, modelName);
    const history = conversations.get(id) || [];
    let context;
    let sources = [];
    if (selected.length) {
      // 每次重新读取，防止把已经清理的缓存继续作为本轮资料。
      const accounts = await readAccounts(local);
      if (selected.some(name => !accounts.has(name))) throw new AppError('所选博主中有账号已无缓存，请刷新列表。');
      sources = selected.flatMap(name => [...accounts.get(name).values()].map(tweet => ({ ...tweet, username: name })));
      sources.sort((a, b) => (b.time || '').localeCompare(a.time || '') ||
        b.id.length - a.id.length || b.id.localeCompare(a.id));
      if (limit) sources = sources.slice(0, limit);
      context = JSON.stringify({ 博主: selected, 字段: ['博主', 'ID', '时间', '正文', '图片数'], 推文: sources.map(t => [t.username, t.id, t.time, t.text, t.images.length]) });
    }
    const images = sources.flatMap(tweet => tweet.images.map((url, index) => ({ tweetId: tweet.id, url, index: index + 1 })));
    const messages = buildMessages(question, history, context, images);
    const json = JSON.stringify(messages);
    if (json.includes(apiKey)) throw new AppError('内容包含当前 API Key，已阻止发送。请勿在问题中填写密钥。');
    if (new TextEncoder().encode(json).length > 600000) {
      throw new AppError(`输入超过 600000 字节，未调用 ${provider.label}。请缩小推文范围或新建对话。`);
    }
    let answer = '';
    const usage = await streamProvider({
      provider: providerName, config: { apiKey, model: modelName }, messages, signal, fetchImpl,
      keyHint: providerName === 'deepseek' ? '请在插件中重新设置 DeepSeek API Key。' : '',
      onText(text) {
        answer += text;
        onText(text);
      },
    });
    signal.throwIfAborted();
    if (!answer.trim()) throw new AppError(`${provider.label} 没有返回回答。`);
    const result = selected.length ? verifyCitations(answer, new Set(sources.map(t => t.id))) : { answer, citations: [] };
    const turn = { question, ...result, usage, sourceCount: sources.length };
    conversations.set(id, [...history.slice(-19), turn]);
    return turn;
  }

  return {
    saveKey, ask,
    configured: async (name = 'deepseek') => Boolean(await readKey(name)),
    clearKey: async (name = 'deepseek') => {
      const keyName = providers[name]?.keyName;
      if (!keyName) throw new AppError('AI 服务选择无效。');
      await Promise.all([session.remove(keyName), local.remove(keyName)]);
    },
    history: (username, limit, provider = 'deepseek', model) => conversations.get(scope(username, limit, provider, model)) || [],
    reset: (username, limit, provider = 'deepseek', model) => conversations.delete(scope(username, limit, provider, model)),
    resetAccount: username => {
      const target = username.toLowerCase();
      for (const key of conversations.keys()) {
        const [accounts] = JSON.parse(key);
        if (accounts.includes(target)) conversations.delete(key);
      }
    },
    providers,
  };
}
