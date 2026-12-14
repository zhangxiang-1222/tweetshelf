export const MAX_IMAGES_PER_TWEET = 4;

export function normalizeImageUrls(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_IMAGES_PER_TWEET) return null;
  const images = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 8192 || !/^https:\/\/pbs\.twimg\.com\/media\//i.test(item)) return null;
    let url;
    try { url = new URL(item); } catch { return null; }
    if (url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com' || url.port || url.username || url.password
      || !url.pathname.startsWith('/media/') || url.hash || url.href.length > 8192) return null;
    const normalized = url.href;
    if (!images.includes(normalized)) images.push(normalized);
  }
  return images;
}

export function isUsableTweet(text, images) {
  return typeof text === 'string' && text.length <= 20000 && Boolean(text.trim() || images.length);
}
