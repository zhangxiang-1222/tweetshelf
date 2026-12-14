const $ = id => document.getElementById(id);

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

// 只把服务端核对过的数字 ID 变成链接，不解析模型生成的 HTML 或网址。
function turn(chat, historical = false) {
  const article = document.createElement('article');
  article.className = 'chat-turn';
  const answer = element('p', 'chat-answer', '');
  const text = chat.answer || (chat.status === 'running' ? '正在生成…' : '');
  const ids = chat.citations || [];
  let offset = 0;
  for (const match of text.matchAll(/\[推文:(\d{1,25})\]/g)) {
    const index = ids.indexOf(match[1]);
    if (index < 0) continue;
    const link = element('a', '', `[原文 ${index + 1} ↗]`);
    link.href = `https://x.com/i/status/${match[1]}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    answer.append(text.slice(offset, match.index), link);
    offset = match.index + match[0].length;
  }
  answer.append(text.slice(offset));
  article.append(element('p', 'chat-question', chat.question), element('strong', '', 'DeepSeek'), answer);
  if (chat.message) {
    const warning = element('p', 'chat-warning', chat.message);
    if (historical) {
      const details = document.createElement('details');
      const status = chat.status === 'interrupted' ? '已中断' : '请求失败';
      details.append(element('summary', 'field-note', `历史记录 · ${status}（查看原因）`), warning);
      article.append(details);
    } else {
      article.append(warning);
    }
  }
  if (chat.source_count) {
    const meta = [`${chat.source_count} 条推文`, chat.model];
    const time = chat.finished_at || chat.created_at;
    if (time) meta.unshift(new Date(time).toLocaleString('zh-CN', { hour12: false }));
    if (chat.usage?.total_tokens != null) meta.push(`${chat.usage.total_tokens} Token`);
    if (chat.status === 'succeeded' && !ids.length) meta.push('无可核对的原文引用');
    article.append(element('p', 'field-note', meta.join(' · ')));
  }
  return article;
}

async function ask(body, signal, onEvent) {
  const response = await fetch('/api/chat', {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ai-talk' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error((await response.json()).error);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error('回答连接已中断，请刷新记录查看结果。');
    const lines = (pending + value).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.type === 'finish') return event.chat;
      if (event.type === 'error') throw new Error(event.message);
      onEvent(event);
    }
  }
}

export function setupChat(api) {
  const account = $('chat-account');
  const question = $('question');
  const log = $('chat-log');
  const status = $('chat-status');
  const limit = $('chat-limit');
  let configured = false;
  let revision = '';
  let historyId = 0;
  let loading = false;
  let controller = null;
  let opened = false;

  function error(message = '') {
    $('chat-error').textContent = message;
    $('chat-error').hidden = !message;
  }

  function controls() {
    const busy = Boolean(controller);
    account.disabled = busy;
    limit.disabled = busy;
    question.disabled = busy || !account.value || !configured;
    $('chat-send').hidden = busy;
    $('chat-send').disabled = question.disabled || loading || !question.value.trim();
    $('chat-stop').hidden = !busy;
    $('chat-reload').disabled = busy || loading || !account.value;
  }

  async function history() {
    const id = ++historyId;
    error();
    loading = Boolean(account.value);
    controls();
    log.replaceChildren();
    status.textContent = loading ? '读取记录中…' : '';
    if (!account.value) {
      const hint = account.options.length > 1 ? '选择博主后，可基于已保存的推文提问。' : '请先使用 Chrome 扩展采集推文。';
      log.append(element('p', 'chat-empty', hint));
      return;
    }
    try {
      const { chats } = await api(`/api/chats?accountId=${encodeURIComponent(account.value)}`);
      if (id !== historyId) return;
      log.append(...chats.map(chat => turn(chat, true)));
      if (!chats.length) log.append(element('p', 'chat-empty', '还没有对话。试试让 DeepSeek 总结这位博主的近期观点。'));
      log.scrollTop = log.scrollHeight;
      status.textContent = chats.at(-1)?.status === 'running' ? '回答生成中，请稍后刷新记录。' : '';
    } catch (err) {
      if (id === historyId) { status.textContent = ''; error(err.message); }
    } finally {
      if (id === historyId) { loading = false; controls(); }
    }
  }

  function show(chat) {
    $('library-view').hidden = chat;
    $('chat-view').hidden = !chat;
    $('show-library').setAttribute('aria-pressed', String(!chat));
    $('show-chat').setAttribute('aria-pressed', String(chat));
    if (chat && !opened) {
      opened = true;
      const filter = $('account-filter').value;
      if (filter) account.value = filter;
      void history();
    }
  }
  $('show-library').addEventListener('click', () => show(false));
  $('show-chat').addEventListener('click', () => show(true));
  $('chat-reload').addEventListener('click', history);
  account.addEventListener('change', () => { question.value = ''; void history(); });
  question.addEventListener('input', controls);
  $('chat-stop').addEventListener('click', () => controller?.abort());
  $('chat-form').addEventListener('submit', async event => {
    event.preventDefault();
    if ($('chat-send').disabled || controller) return;
    const body = { accountId: account.value, question: question.value.trim(), limit: Number(limit.value) };
    controller = new AbortController();
    controls();
    error();
    status.textContent = '正在准备推文…';
    const card = turn({ question: body.question, status: 'running' });
    const answer = card.querySelector('.chat-answer');
    let text = '';
    try {
      const chat = await ask(body, controller.signal, event => {
        if (event.type === 'start') {
          status.textContent = `正在分析 ${event.sourceCount} 条推文${event.imageCount ? ` · ${event.imageCount} 张图片` : ''}…`;
          log.querySelector('.chat-empty')?.remove();
          log.append(card);
          log.scrollTop = log.scrollHeight;
          question.value = '';
        } else if (event.type === 'delta') {
          const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
          text += event.text;
          answer.textContent = text;
          if (follow) log.scrollTop = log.scrollHeight;
        }
      });
      card.replaceWith(turn(chat));
      if (log.childElementCount > 20) log.firstElementChild.remove();
      if (chat.status === 'succeeded') {
        status.textContent = '回答已保存到本机';
      } else {
        status.textContent = chat.status === 'interrupted' ? '本次回答已中断' : '本次请求失败，请查看上方原因。';
        question.value = body.question;
        log.scrollTop = log.scrollHeight;
      }
    } catch (err) {
      const message = controller.signal.aborted ? '已停止等待，已产生的调用可能计费。'
        : err instanceof TypeError || err instanceof SyntaxError ? '无法读取本地响应，请刷新记录确认结果。' : err.message;
      if (card.isConnected) answer.textContent = text || '回答未完成。';
      error(message);
      status.textContent = '';
      question.value = body.question;
    } finally {
      controller = null;
      controls();
      if (!$('chat-view').hidden) question.focus({ preventScroll: true });
    }
  });

  return ({ accounts, chat }) => {
    configured = chat.configured;
    $('chat-model').textContent = chat.model;
    $('chat-setup').hidden = configured;
    const next = JSON.stringify(accounts.map(a => [a.user_id, a.username, a.tweet_count]));
    if (!controller && revision !== next) {
      revision = next;
      const previous = account.value;
      const options = accounts.map(a => {
        const label = a.username ? `@${a.username}` : a.user_id;
        const source = a.user_id.startsWith('x:') ? '' : ' · 历史';
        return new Option(`${label}${source}（${a.tweet_count} 条）`, a.user_id);
      });
      account.replaceChildren(new Option('选择博主', ''), ...options);
      if (accounts.some(a => a.user_id === previous)) account.value = previous;
      else if (!previous && options.length === 1) account.value = options[0].value;
      if (opened && (!previous || previous !== account.value)) {
        question.value = '';
        void history();
      }
    }
    controls();
  };
}
