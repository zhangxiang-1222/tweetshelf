import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));

function integerSetting(value, fallback, name, min, max) {
  const number = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的整数。`);
  }
  return number;
}

export function loadConfig(env = process.env) {
  return {
    deepseekApiKey: (env.DEEPSEEK_API_KEY || '').trim(),
    deepseekModel: (env.DEEPSEEK_MODEL || 'deepseek-flash').trim(),
    chatInputBudget: integerSetting(env.CHAT_INPUT_BYTE_BUDGET, 600000, 'CHAT_INPUT_BYTE_BUDGET', 1000, 3000000),
    port: integerSetting(env.PORT, 3000, 'PORT', 1, 65535),
    databasePath: path.resolve(PROJECT_ROOT, env.SQLITE_PATH || './data/ai-talk.sqlite'),
  };
}
