export type RoomRoute = { kind: 'home' } | { kind: 'room'; code: string } | { kind: 'invalid' };

export function readRoomRoute(hash = typeof window === 'undefined' ? '' : window.location.hash): RoomRoute {
  if (hash === '' || hash === '#' || hash === '#/') return { kind: 'home' };
  const match = /^#\/room\/(\d{8})$/.exec(hash);
  return match ? { kind: 'room', code: match[1] } : { kind: 'invalid' };
}

/** 房间号是定位信息，放在 fragment 中，不随 HTTP 请求或 Referer 发送。 */
export function roomUrl(code: string, base: string): string {
  if (typeof code !== 'string' || !/^\d{8}$/.test(code)) throw new Error('INVALID_CODE');
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('INVALID_URL');
  url.username = '';
  url.password = '';
  url.pathname = '/';
  url.search = '';
  url.hash = `/room/${code}`;
  return url.href;
}

export function syncRoomUrl(code: string | null) {
  if (typeof window === 'undefined') return;
  const url = code ? roomUrl(code, window.location.href) : new URL('/', window.location.href).href;
  // 不为进度、刷新或重复恢复堆积历史条目，显式离开清除地址栏中的旧房间。
  if (url !== window.location.href) window.history.replaceState(null, '', url);
}
