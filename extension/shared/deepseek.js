import { streamProvider } from './providers.js';

// 保留旧版调用方的配置格式。
export function streamDeepSeek({ config, ...options }) {
  return streamProvider({ ...options, provider: 'deepseek', config: {
    apiKey: config.deepseekApiKey, model: config.deepseekModel,
  } });
}
