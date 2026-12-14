export function profileName(address) {
  if (!address) return '';
  const url = new URL(address);
  if (url.origin !== 'https://x.com') return '';
  const name = url.pathname.match(/^\/([a-zA-Z0-9_]{1,15})\/?$/)?.[1] || '';
  return /^(home|explore|notifications|messages|settings|search|i|login|signup|compose|jobs|chat|bookmarks|lists|communities|premium|tos|privacy)$/i.test(name) ? '' : name;
}
