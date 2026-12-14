import { createChatSession, readAccounts } from './chat-session.js';
import { AppError } from './shared/errors.js';
import { prefix } from './storage.js';

const $ = id => document.getElementById(id);
const chat = createChatSession(chrome);
const log = $('log');
const input = $('question');
const accountsContainer = $('accounts');
const limit = $('limit');
let configured = false;
let providerName = $('provider').value;
const models = new Map();
let loading = false;
let saving = false;
let active;

function selectedAccounts() {
  return [...accountsContainer.querySelectorAll('input[type="checkbox"]:checked')].map(input => input.value);
}

function updateControls() {
  const busy = Boolean(active) || saving || loading;
  const unavailable = !selectedAccounts().length;
  for (const id of ['refresh', 'limit', 'reset', 'key', 'remember-key', 'save', 'clear', 'example', 'provider', 'model']) {
    $(id).disabled = busy;
  }
  for (const checkbox of accountsContainer.querySelectorAll('input[type="checkbox"]')) checkbox.disabled = busy;
  for (const button of accountsContainer.querySelectorAll('button')) button.disabled = busy;
  $('reset').disabled = busy || !$('turns').childElementCount;
  $('clear').hidden = !configured;
  $('key-state').textContent = configured ? '已保存 · 更换或清除密钥' : '设置 API Key';
  $('key-label').textContent = `${chat.providers[providerName].label} API Key`;
  $('save').textContent = saving ? '处理中…' : '保存密钥';
  input.disabled = Boolean(active) || unavailable;
  $('send').disabled = busy || unavailable || !configured || !input.value.trim();
  $('send').hidden = Boolean(active);
  $('stop').hidden = !active;
  $('status').textContent = active ? '正在生成…' : !configured ? '请先保存 API Key' : unavailable ? '请至少选择一位博主' : 'Ctrl / ⌘ + Enter 发送';
}

async function changeKey(clear) {
  saving = true;
  $('key-error').textContent = '';
  updateControls();
  try {
    if (clear) await chat.clearKey(providerName);
    else await chat.saveKey(providerName, $('key').value, $('remember-key').checked);
    configured = !clear;
    $('settings').open = clear;
    $('error').textContent = '';
  } catch (error) {
    $('key-error').textContent = error instanceof AppError ? error.message : '无法更新密钥，请检查扩展权限后重试。';
  } finally {
    $('key').value = '';
    saving = false;
    updateControls();
  }
}

$('save').onclick = () => changeKey(false);
$('clear').onclick = () => changeKey(true);
async function selectProvider() {
  loading = true;
  models.set(providerName, $('model').value.trim());
  providerName = $('provider').value;
  $('model').value = models.get(providerName) || chat.providers[providerName].model;
  $('key').value = '';
  $('key-error').textContent = '';
  configured = false;
  showConversation();
  try {
    configured = await chat.configured(providerName);
  } catch {
    $('key-error').textContent = '无法读取密钥设置，请重新打开扩展。';
  } finally {
    $('settings').open = !configured;
    loading = false;
    updateControls();
  }
}
$('provider').onchange = selectProvider;
$('model').onchange = showConversation;
$('key').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing) $('save').click();
};
$('settings').ontoggle = () => { if (!$('settings').open) $('key').value = ''; };
chrome.storage.onChanged.addListener(async (changes, area) => {
  // 清理可能来自其他对话页或弹窗；仅清除涉及已删除博主的历史。
  if (area === 'local') {
    const removed = new Set();
    for (const [key, change] of Object.entries(changes)) {
      if (!key.startsWith(prefix) || change.newValue !== undefined) continue;
      const name = change.oldValue?.batch?.account?.username;
      if (typeof name === 'string') removed.add(name.toLowerCase());
    }
    for (const name of removed) chat.resetAccount(name);
    if (removed.size) {
      const affected = selectedAccounts().some(name => removed.has(name));
      for (const box of accountsContainer.querySelectorAll('input')) {
        if (removed.has(box.value)) box.closest('.account-row').remove();
      }
      if (affected) {
        active?.abort();
        showConversation();
      }
      if (!loading) $('cache-note').textContent = '缓存已更新，可刷新列表查看。';
    }
  }
  const name = providerName;
  if (!['local', 'session'].includes(area) || !changes[chat.providers[name].keyName]) return;
  const saved = await chat.configured(name);
  if (name !== providerName) return;
  configured = saved;
  if (!configured) $('settings').open = true;
  updateControls();
});

function appendTurn(question) {
  $('welcome').hidden = true;
  const article = document.createElement('article');
  const ask = document.createElement('div');
  ask.className = 'ask';
  ask.textContent = question;
  const heading = document.createElement('h2');
  heading.textContent = chat.providers[providerName].label;
  const reply = document.createElement('div');
  const meta = document.createElement('small');
  article.append(ask, heading, reply, meta);
  $('turns').append(article);
  return { reply, meta };
}

function finish({ reply, meta }, turn) {
  reply.replaceChildren();
  let start = 0;
  for (const match of turn.answer.matchAll(/\[推文:(\d+)\]/g)) {
    if (!turn.citations.includes(match[1])) continue;
    const link = document.createElement('a');
    link.href = `https://x.com/i/status/${match[1]}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `[原文 ${turn.citations.indexOf(match[1]) + 1}]`;
    reply.append(turn.answer.slice(start, match.index), link);
    start = match.index + match[0].length;
  }
  reply.append(turn.answer.slice(start));
  const counts = [];
  if (turn.sourceCount) counts.push(`${turn.sourceCount} 条推文`);
  if (turn.usage?.total_tokens != null) counts.push(`${turn.usage.total_tokens} Token`);
  meta.textContent = counts.join(' · ');
}

function showConversation() {
  const usernames = selectedAccounts();
  const history = usernames.length ? chat.history(usernames, Number(limit.value), providerName, $('model').value.trim()) : [];
  const label = usernames.map(name => `@${name}`).join('、');
  $('subject').textContent = label ? `${label} · ${limit.selectedOptions[0].text}` : '推文分析';
  $('title').textContent = !usernames.length ? '选择博主，开始分析推文'
    : usernames.length > 1 ? '想了解这些博主的哪些观点？' : '想了解这位博主的哪些观点？';
  $('example').hidden = !usernames.length;
  $('intro').textContent = '回答会附上可核对的推文引用。';
  $('example').textContent = '总结所选博主最近的主要话题，并引用原文。';
  $('notice').textContent = `发送时，所选博主的缓存推文正文和配图链接、问题及本对话最近 6 轮成功问答将发给${chat.providers[providerName].label}（${$('model').value.trim() || chat.providers[providerName].model}），可能产生费用。`;
  $('error').textContent = '';
  $('turns').replaceChildren();
  $('welcome').hidden = history.length > 0;
  for (const turn of history) finish(appendTurn(turn.question), turn);
  log.scrollTop = log.scrollHeight;
  updateControls();
}

async function loadAccounts(feedback = '') {
  loading = true;
  const selectFirst = !feedback && !accountsContainer.childElementCount;
  const previous = new Set(selectedAccounts());
  accountsContainer.replaceChildren();
  $('cache-note').textContent = '正在读取插件缓存…';
  showConversation();
  try {
    const accounts = await readAccounts(chrome.storage.local);
    for (const [name, tweets] of accounts) {
      const row = document.createElement('div');
      row.className = 'account-row';
      const label = document.createElement('label');
      label.className = 'account-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = name;
      checkbox.checked = previous.has(name) || (selectFirst && accounts.keys().next().value === name);
      checkbox.onchange = showConversation;
      const text = document.createElement('span');
      text.textContent = `@${name} · ${tweets.size} 条`;
      label.append(checkbox, text);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'delete-account';
      remove.textContent = '删除';
      remove.setAttribute('aria-label', `删除 @${name} 的全部缓存推文`);
      remove.onclick = async () => {
        if (!confirm(`永久删除 @${name} 的 ${tweets.size} 条缓存推文和配图链接？涉及该博主的对话也会清除。其他博主缓存和 API Key 不受影响。此操作无法撤销。`)) return;
        loading = true;
        updateControls();
        $('cache-note').textContent = `正在删除 @${name} 的缓存…`;
        try {
          const result = await chrome.runtime.sendMessage({ type: 'clearAccount', username: name, expectedTotal: tweets.size });
          if (result?.error) {
            $('cache-note').textContent = result.error;
            return;
          }
          if (result?.username !== name || result.removed !== tweets.size) {
            $('cache-note').textContent = '未能确认删除结果，请刷新列表核对。';
            return;
          }
          chat.resetAccount(name);
          await loadAccounts(`已删除 @${name} 的 ${result.removed} 条缓存推文。`);
          $('refresh').focus();
        } catch {
          $('cache-note').textContent = '删除失败，请刷新列表后重试。';
        } finally {
          loading = false;
          updateControls();
        }
      };
      row.append(label, remove);
      accountsContainer.append(row);
    }
    $('cache-note').textContent = feedback || (accounts.size ? '可勾选一位或多位博主；推文按发布时间合并排序。' : '暂无缓存。请先采集推文，再刷新列表。');
  } catch {
    $('cache-note').textContent = '读取缓存失败，请重新打开扩展。';
  } finally {
    loading = false;
    showConversation();
  }
}

$('refresh').onclick = () => loadAccounts();
limit.onchange = showConversation;
$('example').onclick = () => {
  if (!input.disabled && !input.value) input.value = $('example').textContent;
  input.focus();
  updateControls();
};
$('reset').onclick = () => {
  if (!confirm('清空当前对话并重新开始？其他对话和推文缓存不受影响。')) return;
  chat.reset(selectedAccounts(), Number(limit.value), providerName, $('model').value.trim());
  input.value = '';
  showConversation();
  input.focus();
};
input.oninput = updateControls;
input.onkeydown = event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    $('composer').requestSubmit();
  }
};
$('stop').onclick = () => active?.abort();
$('composer').onsubmit = async event => {
  event.preventDefault();
  if ($('send').disabled) return;
  const question = input.value.trim();
  const usernames = selectedAccounts();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('timeout'), 180000);
  const { signal } = controller;
  active = controller;
  $('error').textContent = '';
  input.value = '';
  updateControls();
  let current;
  let frame;
  try {
    const turn = await chat.ask({
      provider: providerName, model: $('model').value.trim(), usernames, limit: Number(limit.value), question, signal,
      onText(text) {
        if (!current) {
          current = appendTurn(question);
          log.scrollTop = log.scrollHeight;
        }
        current.reply.append(text);
        if (!frame) frame = requestAnimationFrame(() => {
          if (log.scrollHeight - log.clientHeight - log.scrollTop < 120) log.scrollTop = log.scrollHeight;
          frame = null;
        });
      },
    });
    finish(current, turn);
    while ($('turns').childElementCount > 20) $('turns').firstElementChild.remove();
  } catch (error) {
    if (current) current.meta.textContent = '回答不完整，不用于追问。';
    const reason = signal.reason === 'timeout' ? '请求超时' : '已停止生成';
    $('error').textContent = signal.aborted ? `${reason}，已发出的请求仍可能计费。`
      : error instanceof AppError ? error.message : '请求失败或连接中断，请检查网络和扩展权限。';
    input.value = question;
  } finally {
    clearTimeout(timer);
    active = null;
    updateControls();
    input.focus({ preventScroll: true });
  }
};

await selectProvider();
await loadAccounts();
