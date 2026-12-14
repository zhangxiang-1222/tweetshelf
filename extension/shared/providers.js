import { AppError } from './errors.js';

export const providers = {
  __proto__: null,
  deepseek: {
    label: 'DeepSeek', model: 'deepseek-flash', endpoint: 'https://api.deepseek.com/chat/completions',
    keyName: 'deepseekApiKey',
  },
  openai: {
    label: 'GPT', model: 'gpt-4.1-mini', endpoint: 'https://api.openai.com/v1/chat/completions',
    keyName: 'openaiApiKey',
  },
  anthropic: {
    label: 'Claude', model: 'claude-opus-5-5', endpoint: 'https://api.anthropic.com/v1/messages',
    keyName: 'anthropicApiKey',
  },
};

const errors = {
  400: '请求参数或上下文长度不符合要求，请检查模型或缩小推文范围。',
  401: '认证失败，上游未提供可识别的原因。',
  402: 'API 余额不足，请检查账户余额。',
  403: '当前密钥没有访问权限。',
  404: '未找到模型，请检查模型名称。',
  422: '请求参数不被接受，请检查模型设置。',
  429: '请求过于频繁，请稍后再试。',
  500: '服务内部错误，请稍后再试。',
  503: '服务繁忙，请稍后再试。',
};

// Chrome 109 的 ReadableStream 尚不支持直接异步迭代。
async function* readChunks(stream) {
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// 错误正文可能包含密钥或请求内容，只识别已知原因，不回显上游字段。
async function authenticationError(body) {
  try {
    const bytes = new Uint8Array(8192);
    let size = 0;
    for await (const chunk of readChunks(body)) {
      if (size + chunk.byteLength > bytes.length) return errors[401];
      bytes.set(chunk, size);
      size += chunk.byteLength;
    }
    const { error } = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
    const message = typeof error?.message === 'string' ? error.message : '';
    if (error?.code === 'missing_api_key' || /missing (?:api key|authorization)|no api key provided/i.test(message)) {
      return '上游报告缺少认证信息，请检查请求经过的代理是否保留认证头。';
    }
    if (error?.code === 'invalid_api_key' || /(?:invalid|incorrect) api key|api key.{0,256}is invalid/i.test(message)) {
      return '上游报告 API Key 无效。';
    }
  } catch {
    // 非 JSON 或读取失败时仍保留原始 HTTP 状态。
  }
  return errors[401];
}

// SSE 事件以空行分隔；网络分块可能落在汉字、换行或 JSON 字段中间。
async function* events(body) {
  let pending = '';
  const decoded = body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true }));
  for await (const text of readChunks(decoded)) {
    pending += text;
    const blocks = pending.split(/\r?\n\r?\n/);
    pending = blocks.pop();
    for (const block of blocks) {
      const data = block.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart()).join('\n').trim();
      if (data) yield data;
    }
  }
}

function usageCounts(usage) {
  const counts = {};
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) counts[key] = usage[key];
  }
  return Object.keys(counts).length ? counts : null;
}

function requestBody(name, model, messages) {
  const common = { model, stream: true, max_tokens: 4096 };
  if (name === 'anthropic') {
    const [system, ...conversation] = messages;
    return {
      ...common, system: system.content,
      messages: conversation.map(({ role, content }) => ({
        role, content: typeof content === 'string' ? content : content.map(block => block.type === 'image_url'
          ? { type: 'image', source: { type: 'url', url: block.image_url.url } } : block),
      })),
    };
  }
  const options = name === 'deepseek' ? { thinking: { type: 'disabled' } } : {};
  return { ...common, messages, stream_options: { include_usage: true }, ...options };
}

export async function streamProvider({ provider: name, config, messages, signal, fetchImpl, onText, keyHint }) {
  const provider = providers[name];
  if (!provider) throw new AppError('AI 服务选择无效。');
  const { label, endpoint } = provider;
  const auth = name === 'anthropic' ? {
    'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  } : { Authorization: `Bearer ${config.apiKey}` };
  signal.throwIfAborted();
  const response = await fetchImpl(endpoint, {
    method: 'POST', redirect: 'error', credentials: 'omit', signal,
    headers: { 'Content-Type': 'application/json', ...auth },
    body: JSON.stringify(requestBody(name, config.model, messages)),
  });
  if (!response.ok || !response.body) {
    let reason = errors[response.status] || '调用失败，请检查服务状态。';
    if (response.status === 401) {
      if (response.body) reason = await authenticationError(response.body);
      reason += keyHint || '';
    } else await response.body?.cancel();
    throw new AppError(`${label}（HTTP ${response.status}）：${reason}`, 502);
  }

  const packets = readPackets(response.body, signal, label);
  return name === 'anthropic' ? readClaude(packets, onText) : readCompletions(packets, onText, label);
}

async function* readPackets(body, signal, label) {
  for await (const data of events(body)) {
    signal.throwIfAborted();
    if (data === '[DONE]') { yield data; return; }
    let chunk;
    try { chunk = JSON.parse(data); }
    catch { throw new AppError(`${label} 返回了无效的流式数据。`, 502); }
    if (!chunk || chunk.error || chunk.type === 'error') throw new AppError(`${label} 返回异常，回答未完成。`, 502);
    yield chunk;
  }
}

async function readCompletions(packets, onText, label) {
  let usage = null;
  let finished = false;
  for await (const chunk of packets) {
    if (chunk === '[DONE]') {
      if (finished) return usage;
      break;
    }
    if (!Array.isArray(chunk.choices)) throw new AppError(`${label} 返回异常，回答未完成。`, 502);
    if (chunk.usage) usage = usageCounts(chunk.usage);
    const choice = chunk.choices[0];
    const text = choice?.delta?.content;
    if (typeof text === 'string' && text) onText(text);
    if (choice?.finish_reason != null) {
      if (choice.finish_reason === 'length') throw new AppError('回答达到长度上限，内容不完整。请缩小问题范围。', 502);
      if (choice.finish_reason !== 'stop') throw new AppError(`${label} 提前结束了回答，内容不完整。`, 502);
      finished = true;
    }
  }
  throw new AppError(`${label} 响应流中断，回答不完整。`, 502);
}

async function readClaude(packets, onText) {
  let input;
  let output;
  let reason;
  for await (const event of packets) {
    if (event.type === 'message_start') input = event.message?.usage?.input_tokens;
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
      onText(event.delta.text);
    }
    if (event.type === 'message_delta') {
      reason = event.delta?.stop_reason ?? reason;
      // Claude 的输出计数是累计值，不能逐次相加。
      output = event.usage?.output_tokens ?? output;
      if (reason === 'max_tokens') throw new AppError('回答达到长度上限，内容不完整。请缩小问题范围。', 502);
    }
    if (event.type === 'message_stop') {
      if (reason !== 'end_turn') throw new AppError('Claude 提前结束了回答，内容不完整。', 502);
      const usage = usageCounts({ prompt_tokens: input, completion_tokens: output });
      if (usage?.prompt_tokens != null && usage.completion_tokens != null) usage.total_tokens = input + output;
      return usage;
    }
  }
  throw new AppError('Claude 响应流中断，回答不完整。', 502);
}
