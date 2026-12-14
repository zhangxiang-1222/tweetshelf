import { MAX_IMAGES_PER_TWEET } from './shared/image-urls.js';

export const prefix = 'tweets:';

// 后台被 Chrome 回收后，从插件保存的批次重建索引，兼容旧版批次。
export function createCache(storage, setWarning) {
  const locations = new Map();
  let loaded = false;
  let queue = Promise.resolve();

  function index(key, { batch }) {
    const username = batch.account.username.toLowerCase();
    for (const tweet of batch.tweets) locations.set(`${username}:${tweet.id}`, key);
  }

  // 各标签页的写入和清理串行执行，失败不阻断后续操作。
  function serial(action) {
    const task = queue.then(async () => {
      if (!loaded) {
        for (const [key, record] of Object.entries(await storage.get(null))) {
          if (key.startsWith(prefix)) index(key, record);
        }
        loaded = true;
      }
      return action();
    });
    queue = task.catch(() => {});
    return task;
  }

  async function info() {
    const used = await storage.getBytesInUse(null);
    const quota = storage.QUOTA_BYTES;
    const near = used >= quota * 0.9;
    setWarning(near);
    return { used, quota, near, total: locations.size };
  }

  return {
    info: () => serial(info),
    save: ({ account, tweets }) => serial(async () => {
      const username = account.username.toLowerCase();
      const fresh = [];
      const writes = {};
      for (const tweet of tweets) {
        const key = locations.get(`${username}:${tweet.id}`);
        if (!key) { fresh.push(tweet); continue; }
        if (!tweet.images?.length) continue;
        const record = writes[key] || (await storage.get(key))[key];
        if (!record?.batch) continue;
        const existing = record.batch.tweets.find(row => row.id === tweet.id);
        const images = [...new Set([...(existing.images || []), ...tweet.images])].slice(0, MAX_IMAGES_PER_TWEET);
        if (images.length !== (existing.images || []).length) {
          existing.images = images;
          writes[key] = { batch: record.batch };
        }
      }
      if (fresh.length) writes[prefix + crypto.randomUUID()] = { batch: { account, tweets: fresh } };
      if (!Object.keys(writes).length) return { inserted: 0, duplicates: tweets.length };
      try {
        await storage.set(writes);
      } catch (error) {
        if (!/quota/i.test(error.message)) throw error;
        setWarning(true);
        return { full: true };
      }
      for (const [key, record] of Object.entries(writes)) index(key, record);
      await info();
      return { inserted: fresh.length, duplicates: tweets.length - fresh.length };
    }),
    clearAccount: (username, expectedTotal) => serial(async () => {
      const normalized = typeof username === 'string' ? username.toLowerCase() : '';
      if (!/^[a-zA-Z0-9_]{1,15}$/.test(normalized)) return { error: '博主名称无效，请刷新列表后重试。' };
      const currentTotal = [...locations.keys()].filter(key => key.startsWith(`${normalized}:`)).length;
      if (expectedTotal !== currentTotal) return { error: '该博主的推文数量已变化，请刷新列表后重新确认。' };
      const all = await storage.get(null);
      const keys = Object.entries(all).filter(([key, record]) => key.startsWith(prefix) &&
        record?.batch?.account?.username?.toLowerCase() === normalized).map(([key]) => key);
      if (keys.length) await storage.remove(keys);
      for (const key of [...locations.keys()]) if (key.startsWith(`${normalized}:`)) locations.delete(key);
      return { ...await info(), removed: currentTotal, username: normalized };
    }),
    clearTweets: expectedTotal => serial(async () => {
      // 确认期间其他标签页可能又保存了推文，数量变化时不要误删。
      if (expectedTotal !== locations.size) return { error: '推文数量已变化，请核对后重新确认。' };
      const keys = Object.keys(await storage.get(null)).filter(key => key.startsWith(prefix));
      if (keys.length) await storage.remove(keys);
      locations.clear();
      return info();
    }),
  };
}
