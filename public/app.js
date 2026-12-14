import { setupChat } from './chat.js';

const $ = id => document.getElementById(id);
const updateChat = setupChat(api);
let currentPage = 1;
let totalPages = 1;
let loadingState = false;
let stateRefreshQueued = false;
let tweetRequestId = 0;
let lastRevision = '';
let searchTimer;

function showError(message) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

async function api(url) {
  let response;
  try {
    response = await fetch(url, { headers: { 'X-Requested-With': 'ai-talk' } });
  } catch { throw new Error('无法连接本地服务，请确认终端中的服务仍在运行。'); }
  let body;
  try { body = await response.json(); } catch { throw new Error('本地服务返回了无效响应，请尝试刷新。'); }
  if (!response.ok) throw new Error(body.error || `请求失败（${response.status}）`);
  return body;
}

async function refreshState(force = false) {
  if (loadingState) { stateRefreshQueued = stateRefreshQueued || force; return; }
  loadingState = true;
  try {
    const state = await api('/api/state');
    if ($('service-status').classList.contains('failed')) showError('');
    $('service-status').className = 'badge succeeded';
    $('service-status').textContent = '已连接';
    $('service-detail').textContent = `SQLite 中已有 ${state.stats.accounts} 个博主、${state.stats.tweets} 条推文。`;
    $('library-summary').textContent = `${state.stats.accounts} 个博主 · ${state.stats.tweets} 条本地推文`;
    updateChat(state);
    const selection = $('account-filter').value;
    const options = [new Option('全部博主', '')];
    for (const account of state.accounts) {
      const label = account.username ? `@${account.username}` : account.user_id;
      const source = account.user_id.startsWith('x:') ? '' : ' · 历史';
      options.push(new Option(`${label}${source} (${account.tweet_count})`, account.user_id));
    }
    $('account-filter').replaceChildren(...options);
    if (state.accounts.some(account => account.user_id === selection)) $('account-filter').value = selection;
    const revision = JSON.stringify([state.stats, state.updatedAt, state.accounts.map(a => [a.user_id, a.tweet_count])]);
    if (force || revision !== lastRevision) {
      lastRevision = revision;
      await loadTweets();
    }
  } catch (error) {
    $('service-status').className = 'badge failed';
    $('service-status').textContent = '未连接';
    $('service-detail').textContent = '请在项目目录运行 npm start，然后刷新此页面。';
    showError(error.message);
  } finally {
    loadingState = false;
    if (stateRefreshQueued) { stateRefreshQueued = false; void refreshState(true); }
  }
}

function formatDate(value) {
  if (!value) return '日期未知';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '日期未知'
    : date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function tweetCard(tweet) {
  const card = document.createElement('article');
  card.className = 'tweet';
  const heading = document.createElement('div');
  heading.className = 'tweet-heading';
  const author = document.createElement('div');
  author.className = 'tweet-author';
  author.textContent = tweet.author_username ? `@${tweet.author_username}`
    : tweet.account_username ? `@${tweet.account_username}` : tweet.account_id;
  const time = document.createElement('time');
  if (tweet.posted_at) time.dateTime = tweet.posted_at;
  time.textContent = formatDate(tweet.posted_at);
  heading.append(author, time);
  const text = document.createElement('p');
  text.className = 'tweet-text';
  text.textContent = tweet.text || '（这条推文没有正文；可能包含媒体。）';
  const footer = document.createElement('div');
  footer.className = 'tweet-footer';
  const tags = document.createElement('div');
  tags.className = 'tweet-tags';
  for (const [flag, label] of [[tweet.is_reply, '回复'], [tweet.is_retweet, '转推'], [tweet.is_quote, '引用']]) {
    if (!flag) continue;
    const tag = document.createElement('span');
    tag.className = 'tweet-tag'; tag.textContent = label; tags.append(tag);
  }
  if (!tags.childElementCount) {
    const tag = document.createElement('span');
    tag.className = 'tweet-tag'; tag.textContent = '推文'; tags.append(tag);
  }
  const link = document.createElement('a');
  link.className = 'tweet-link'; link.textContent = '查看原文 ↗';
  link.href = `https://x.com/i/status/${tweet.id}`;
  link.target = '_blank'; link.rel = 'noopener noreferrer';
  footer.append(tags, link);
  card.append(heading, text, footer);
  return card;
}

async function loadTweets() {
  const requestId = ++tweetRequestId;
  const query = new URLSearchParams({
    accountId: $('account-filter').value, search: $('search').value.trim(),
    page: String(currentPage), pageSize: '20',
  });
  try {
    const data = await api(`/api/tweets?${query}`);
    if (requestId !== tweetRequestId) return;
    totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));
    if (currentPage > totalPages) { currentPage = totalPages; return loadTweets(); }
    $('tweets').replaceChildren(...data.tweets.map(tweetCard));
    $('empty-state').hidden = data.tweets.length > 0;
    const filtered = $('account-filter').value || $('search').value.trim();
    $('empty-title').textContent = filtered ? '没有找到匹配的推文' : '暂无历史推文';
    $('empty-description').textContent = filtered ? '试试其他关键词或切换博主。'
      : '新版扩展采集的推文仅保存在 Chrome 中，请在扩展中使用「推文分析」。';
    $('pagination').hidden = data.total === 0;
    $('page-label').textContent = `第 ${currentPage} / ${totalPages} 页 · ${data.total} 条`;
    $('previous-page').disabled = currentPage <= 1;
    $('next-page').disabled = currentPage >= totalPages;
  } catch (error) { if (requestId === tweetRequestId) showError(error.message); }
}

$('refresh-button').addEventListener('click', () => { showError(''); void refreshState(true); });
$('filter-form').addEventListener('submit', event => { event.preventDefault(); currentPage = 1; void loadTweets(); });
$('account-filter').addEventListener('change', () => { currentPage = 1; void loadTweets(); });
$('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { currentPage = 1; void loadTweets(); }, 300);
});
$('previous-page').addEventListener('click', () => { if (currentPage > 1) { currentPage -= 1; void loadTweets(); } });
$('next-page').addEventListener('click', () => { if (currentPage < totalPages) { currentPage += 1; void loadTweets(); } });
void refreshState(true);
setInterval(() => { if (!document.hidden) void refreshState(); }, 2000);
