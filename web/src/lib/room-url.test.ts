import { afterEach, describe, expect, test } from 'bun:test';
import { readRoomRoute, roomUrl, syncRoomUrl } from './room-url';

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

describe('房间网址与身份边界', () => {
  test('首页与八位房间路由严格解析，保留前导零', () => {
    for (const hash of ['', '#', '#/']) expect(readRoomRoute(hash)).toEqual({ kind: 'home' });
    expect(readRoomRoute('#/room/01234567')).toEqual({ kind: 'room', code: '01234567' });
    expect(readRoomRoute('#/room/00000000')).toEqual({ kind: 'room', code: '00000000' });
  });

  test('畸形路由或额外身份参数不能被当作房间身份', () => {
    for (const hash of ['#/room/123', '#/room/123456789', '#/room/abcdefgh', '#/room/１２３４５６７８', '#/room/12345678/', '#/room/12345678?role=sender', '#/room/12345678&token=secret', '#/other/12345678', '#12345678', '#/room/%31%32%33%34%35%36%37%38']) {
      expect(readRoomRoute(hash)).toEqual({ kind: 'invalid' });
    }
  });

  test('分享网址仅包含本站和房间定位，不继承路径查询或旧身份字段', () => {
    const value = roomUrl('01234567', 'https://example.test/old/path?token=private&role=sender#old-secret');
    expect(value).toBe('https://example.test/#/room/01234567');
    const url = new URL(value);
    expect(url.search).toBe('');
    expect(url.username).toBe('');
    expect(url.hash).toBe('#/room/01234567');
    expect(roomUrl('12345678', 'http://127.0.0.1:8790/')).toBe('http://127.0.0.1:8790/#/room/12345678');
    expect(roomUrl('12345678', 'https://name:password@example.test/private?token=private')).toBe('https://example.test/#/room/12345678');
  });

  test('非法房间码和非网页协议不会生成可分享网址', () => {
    for (const code of ['', '1234', '123456789', '../12345678', '12345678?token=x', 12345678]) {
      expect(() => roomUrl(code as string, 'https://example.test/')).toThrow('INVALID_CODE');
    }
    for (const base of ['file:///tmp/index.html', 'javascript:alert(1)', 'data:text/html,room']) {
      expect(() => roomUrl('12345678', base)).toThrow('INVALID_URL');
    }
  });

  test('进入与离开替换当前地址且不堆积历史，非浏览器环境可安全调用', () => {
    expect(() => syncRoomUrl('12345678')).not.toThrow();
    const location = { href: 'https://example.test/?token=not-a-room#old' };
    const replacements: string[] = [];
    Object.defineProperty(globalThis, 'window', { configurable: true, value: {
      location,
      history: { replaceState(_state: unknown, _unused: string, target: string) { replacements.push(target); location.href = target; } },
    } });
    syncRoomUrl('01234567');
    syncRoomUrl('01234567');
    expect(replacements).toEqual(['https://example.test/#/room/01234567']);
    syncRoomUrl(null);
    expect(location.href).toBe('https://example.test/');
    expect(replacements).toHaveLength(2);
  });
});
