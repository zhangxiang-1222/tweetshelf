import { profileName } from './config.js';

const $ = id => document.getElementById(id);
const button = $('toggle');
const limit = $('limit');
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const username = profileName(tab?.url);
const send = type => chrome.tabs.sendMessage(tab.id, { type, username, limit: limit.valueAsNumber });
let state;
let pending = false;
let problem = '';
let cache;
let working = false;
const mb = bytes => Number((bytes / 1048576).toFixed(2));

function renderStorage() {
  const collecting = Boolean(state?.busy || (state?.running && !state.paused));
  $('clean').disabled = working || !cache?.total || pending || collecting;
  if (!cache) return;
  const { used, quota, near, total } = cache;
  $('usage').textContent = `${mb(used)} / ${mb(quota)} MB`;
  $('capacity').value = used / quota * 100;
  $('capacity').classList.toggle('near', near);
  $('totals').textContent = `已保存 ${total} 条推文`;
  $('warning').hidden = !near;
  $('warning').textContent = near ? '插件空间即将用完。清空推文后无法恢复。' : '';
}

async function manage(type) {
  if (working) return;
  const clear = type === 'clearTweets';
  const expectedTotal = cache?.total;
  if (clear && !confirm(`确定永久删除插件中所有博主的 ${expectedTotal} 条推文及配图链接？此操作无法撤销。`)) return;
  working = true;
  const feedback = $('feedback');
  if (clear) {
    feedback.hidden = false;
    feedback.textContent = '正在清空推文…';
  }
  renderStorage();
  try {
    const result = await chrome.runtime.sendMessage(clear ? { type, expectedTotal } : { type });
    if (result.error) {
      feedback.hidden = false;
      feedback.textContent = result.error;
    } else {
      cache = result;
      if (clear) feedback.textContent = '已清空插件中的推文和配图链接。';
    }
  } catch {
    feedback.hidden = false;
    feedback.textContent = '无法访问插件存储，请重新打开扩展。';
  } finally {
    working = false;
    renderStorage();
  }
}

function render() {
  const running = state?.running;
  const paused = state?.paused;
  const finishing = !running && state?.busy;
  $('target').textContent = username ? `@${username}` : '请打开公开博主主页';
  $('hint').textContent = !username ? '请在 x.com/用户名 这样的博主主页打开扩展。'
    : finishing ? '正在等待最后一批的写入结果…'
    : state?.reason || (state?.waiting ? '正在等待 X 加载更多推文…'
      : running ? '正在自动滚动。可以关闭弹窗，请保持 X 标签页在前台。'
      : '开始后自动向下滚动，保存该博主已加载的公开推文正文和配图链接。上限包含已有推文。');
  $('counts').hidden = !state;
  if (state) {
    const { inserted, duplicates } = state;
    $('counts').textContent = `已处理 ${inserted + duplicates} / ${state.limit} 条 · 插件新增 ${inserted} · 已有 ${duplicates}`;
  }
  $('settings').hidden = !username || running || finishing;
  $('error').textContent = problem;
  $('error').hidden = !problem;
  renderStorage();
  button.disabled = pending || finishing || !username;
  button.textContent = pending ? '正在处理…' : paused ? '继续采集' : running ? '暂停采集' : state ? '重新开始采集' : '开始采集';
  $('stop').hidden = !running;
  $('stop').disabled = pending;
}

async function control(type) {
  if (type === 'start' && !limit.reportValidity()) return;
  pending = true;
  problem = '';
  render();
  try {
    if (type === 'start') {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    }
    const result = await send(type);
    if (result?.error) problem = result.error;
    else state = result;
  } catch {
    problem = '无法访问当前主页，请刷新 X 标签页后重新打开扩展。';
  } finally {
    pending = false;
    render();
  }
}

button.addEventListener('click', () => control(state?.paused ? 'resume' : state?.running ? 'pause' : 'start'));
$('stop').addEventListener('click', () => control('stop'));
$('clean').addEventListener('click', () => manage('clearTweets'));
if (username) state = await send('status').catch(() => null);
if (state?.username?.toLowerCase() !== username.toLowerCase()) state = null;
if (state) limit.value = state.limit;
render();
void manage('cacheInfo');
setInterval(() => manage('cacheInfo'), 2000);
setInterval(async () => {
  if (pending || !(state?.running || state?.busy)) return;
  const previous = state;
  const latest = await send('status').catch(() => null);
  if (pending || previous !== state) return;
  state = latest;
  if (!state) problem = '标签页已变化，请重新打开扩展。';
  render();
}, 1000);
