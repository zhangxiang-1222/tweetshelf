import { profileName } from './config.js';
import { createCache } from './storage.js';

const storage = chrome.storage.local;
void storage.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
const cache = createCache(storage, near => {
  void chrome.action.setBadgeText({ text: near ? '!' : '' });
});

async function handle(message, sender) {
  if (message.type === 'saveBatch') {
    const username = profileName(sender.url);
    const batch = message.batch;
    if (!username || sender.frameId !== 0 || username.toLowerCase() !== batch?.account?.username?.toLowerCase()) {
      return { error: '博主主页已变化，请在目标主页重新开始。' };
    }
    return cache.save(batch);
  }
  if (sender.url === chrome.runtime.getURL('popup.html')) {
    if (message.type === 'clearTweets') return cache.clearTweets(message.expectedTotal);
    return cache.info();
  }
  if (sender.url === chrome.runtime.getURL('chat.html') && message.type === 'clearAccount') {
    return cache.clearAccount(message.username, message.expectedTotal);
  }
  return;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !['saveBatch', 'cacheInfo', 'clearTweets', 'clearAccount'].includes(message?.type)) return;
  handle(message, sender).then(respond, () => respond({ error: '插件存储操作失败，请检查可用空间后重试。' }));
  return true;
});

chrome.runtime.onStartup.addListener(() => { void cache.info(); });
