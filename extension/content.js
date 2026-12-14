(() => {
  // 重复打开弹窗或再次开始时复用当前标签页的监听器。
  if (globalThis.aiTalkInstalled) return;
  globalThis.aiTalkInstalled = true;
  const maxLimit = 3200;
  const idleChecks = 15;
  const encoder = new TextEncoder();
  const protectedIcon = '[data-testid="icon-lock"], [data-testid="protected"], [aria-label*="Protected" i], [aria-label*="受保护"], [aria-label*="已锁定"]';
  let session;
  let timer;

  function samePage(username) {
    return location.origin === 'https://x.com' && location.pathname.replace(/\/$/, '').toLowerCase() === `/${username.toLowerCase()}`;
  }

  function profileError(username, starting = false) {
    if (!samePage(username)) return '已离开原博主主页。';
    const header = document.querySelector('main [data-testid="UserName"]');
    // 已确认的主页向下滚动时，虚拟列表可能移除顶部资料卡。
    if (!header && !starting) return '';
    if (!header || !header.innerText.split(/\s+/).some(word => word.toLowerCase() === `@${username.toLowerCase()}`)) {
      return '无法确认博主身份，请等待主页加载完成后再试。';
    }
    if (header.querySelector(protectedIcon)) return '不支持采集受保护的账号。';
    return '';
  }

  function extract(article, username) {
    if (!article.getClientRects().length || article.querySelector(protectedIcon)) return;
    const time = article.querySelector('[data-testid="User-Name"] a[href*="/status/"] time');
    const link = time?.closest('a');
    if (!link || link.origin !== 'https://x.com' || link.closest('article') !== article) return;
    const match = link.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})\/?$/);
    if (!match || match[1].toLowerCase() !== username.toLowerCase()) return;
    // 引用卡片可能是唯一带文字或图片的节点，不能把被引用内容当作作者资料。
    const bodies = article.querySelectorAll?.('[data-testid="tweetText"]');
    const body = bodies
      ? [...bodies].find(node => node.closest('article') === article && !node.closest('[role="link"]') && node.getClientRects().length)
      : article.querySelector('[data-testid="tweetText"]');
    if (body && (body.closest('article') !== article || body.closest('[role="link"]') || !body.getClientRects().length)) return;
    const text = body?.innerText.trim() || '';
    if (text.length > 20000) return;
    const images = [];
    for (const image of article.querySelectorAll?.('[data-testid="tweetPhoto"] img') || []) {
      if (image.closest('article') !== article || image.closest('[role="link"]')) continue;
      const value = image.currentSrc || image.src;
      try {
        const url = new URL(value);
        if (/^https:\/\/pbs\.twimg\.com\/media\//i.test(value) && url.protocol === 'https:' && url.hostname === 'pbs.twimg.com'
          && !url.port && !url.username && !url.password && url.pathname.startsWith('/media/') && !url.hash
          && url.href.length <= 8192 && !images.includes(url.href)) {
          images.push(url.href);
        }
      } catch {}
      if (images.length === 4) break;
    }
    if (!text && !images.length) return;
    return { id: match[2], text, images, createdAt: time.dateTime || null };
  }

  function stop(reason) {
    clearInterval(timer);
    if (!session) return;
    session.running = false;
    session.paused = false;
    session.waiting = false;
    session.reason = reason;
  }

  function pause(reason) {
    session.paused = true;
    session.waiting = false;
    session.reason = reason;
  }

  function advance(current, hasArticles) {
    const column = document.querySelector('main [data-testid="primaryColumn"]');
    if (column?.querySelector('[data-testid="error-detail"], [data-testid="retry"]')) {
      return pause('页面加载异常，请处理页面提示后继续。');
    }
    const loading = column?.querySelector('[role="progressbar"]');
    // 保留约三分之一屏的重叠，不在空白的时间线上连续翻动。
    const before = window.scrollY;
    if (hasArticles && !loading) {
      window.scrollBy({ top: Math.ceil(window.innerHeight * 0.65), behavior: 'instant' });
    }
    if (window.scrollY > before + 1) {
      current.idle = 0;
      current.waiting = false;
      return;
    }
    current.waiting = true;
    if (++current.idle < idleChecks) return;
    if (loading || !hasArticles) return pause('未能加载推文，请检查页面后继续。');
    stop('页面已无法继续向下滚动，暂时没有更多推文。');
  }

  async function scan() {
    const current = session;
    if (!current?.running || current.busy) return;
    if (!chrome.runtime?.id) return stop('扩展已更新，请刷新页面。');
    if (!samePage(current.username)) return stop('已离开原博主主页。');
    if (document.hidden || current.paused) return;
    const error = profileError(current.username);
    if (error) return stop(error);
    const { limit } = current;
    const batch = { account: { username: current.username }, tweets: [] };
    const ids = new Set();
    let bytes = encoder.encode(JSON.stringify(batch)).length;
    const articles = document.querySelectorAll('main article[data-testid="tweet"]');
    for (const article of articles) {
      const tweet = extract(article, current.username);
      if (!tweet || ids.has(tweet.id)) continue;
      const signature = JSON.stringify(tweet.images);
      const isNew = !current.seen.has(tweet.id);
      if (!isNew && (!tweet.images.length || current.imageSignatures.get(tweet.id) === signature)) continue;
      bytes += encoder.encode(JSON.stringify(tweet)).length + 1;
      if (bytes > 192 * 1024) break;
      ids.add(tweet.id);
      batch.tweets.push(tweet);
      if (ids.size >= 25 || current.seen.size + [...ids].filter(id => !current.seen.has(id)).length >= limit) break;
    }
    // 当前屏没有待写入的数据时才滚动，避免虚拟列表提前回收节点。
    if (!ids.size) return advance(current, articles.length > 0);
    current.idle = 0;
    current.waiting = false;
    current.busy = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'saveBatch', batch });
      if (result.full) {
        if (current.running) pause('插件空间不足，本批未保存。请释放插件存储空间后继续采集。');
        return;
      }
      if (result.error) return stop(result.error);
      for (const tweet of batch.tweets) {
        current.seen.add(tweet.id);
        if (tweet.images.length) current.imageSignatures.set(tweet.id, JSON.stringify(tweet.images));
      }
      current.inserted += result.inserted;
      current.duplicates += result.duplicates;
      if (current.running && current.seen.size >= limit) stop(`本次已处理 ${limit} 条，采集结束。`);
    } catch {
      stop('扩展连接已中断，请刷新页面后重试。');
    } finally {
      current.busy = false;
    }
  }

  function status() {
    if (!session) return null;
    const { username, running, paused, waiting, busy, reason, inserted, duplicates, limit } = session;
    return { username, running, paused, waiting, busy, reason, inserted, duplicates, limit };
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message.type === 'start' && !session?.running && !session?.busy) {
      const username = message.username;
      if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) return;
      const error = profileError(username, true);
      if (error) { respond({ error }); return; }
      const limit = message.limit ?? maxLimit;
      if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
        respond({ error: `处理条数必须是 1 到 ${maxLimit} 之间的整数。` });
        return;
      }
      session = {
        username, limit, running: true, paused: false, busy: false, waiting: false,
        idle: 0, seen: new Set(), imageSignatures: new Map(), inserted: 0, duplicates: 0, reason: '',
      };
      timer = setInterval(scan, 1000);
      void scan();
    } else if (message.type === 'pause' && session?.running) {
      pause('已暂停，继续采集将保留本次进度。');
    } else if (message.type === 'resume' && session?.paused) {
      session.paused = false;
      session.reason = '';
      session.idle = 0;
      void scan();
    } else if (message.type === 'stop') {
      stop('已手动停止。');
    }
    respond(status());
  });

  window.addEventListener('pagehide', () => stop('页面已关闭。'));
  window.navigation?.addEventListener('currententrychange', () => {
    if (session?.running && !samePage(session.username)) stop('已离开原博主主页。');
  });
})();
