export function tweet(id, text = `Tweet ${id}`, overrides = {}) {
  return {
    id: String(id), text, createdAt: 'Wed Jan 01 00:00:00 +0000 2025',
    author: { id: '123456', userName: 'example', name: 'Example' },
    isReply: false, isRetweet: false, isQuote: false, ...overrides,
  };
}
