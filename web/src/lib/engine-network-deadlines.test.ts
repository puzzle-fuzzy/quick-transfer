import { afterEach, describe, expect, test } from 'bun:test';
import { deferred, hangUntilAbort, networkHarness, TestSocket } from './network-test-support';

let harness: ReturnType<typeof networkHarness> | undefined;
afterEach(() => { harness?.restore(); harness = undefined; });

describe('网络请求与房间认证的截止时间', () => {
  for (const role of ['sender', 'receiver'] as const) {
    for (const blocked of ['config', 'post'] as const) {
      test(`${role}的${blocked}请求无响应时退出忙碌，保留源引用且允许手动重试`, async () => {
        const value = harness = networkHarness();
        const file = new File(['keep'], 'source.txt');
        if (role === 'sender') value.engine.selectFiles([file]);
        value.fetcher((path, init) => blocked === 'config' || path !== '/api/config' ? hangUntilAbort(path, init) : Promise.resolve(Response.json({ stunUrls: [] })));
        const opening = role === 'sender' ? value.engine.createRoom() : value.engine.joinRoom('12345678');
        await value.flush();
        await value.advance(10_000);
        await opening;
        expect(value.engine.getSnapshot().phase).toBe('error');
        expect(value.engine.getSnapshot().error).toContain('超时');
        expect(value.requests.at(-1)?.init?.signal?.aborted).toBe(true);
        expect(value.requests.filter(request => request.path !== '/api/config')).toHaveLength(blocked === 'config' ? 0 : 1);
        if (role === 'sender') expect([...value.access.selected.values()]).toEqual([file]);
        value.fetcher(async path => Response.json(path === '/api/config' ? { stunUrls: [] } : { ...value.lease, role }));
        await (role === 'sender' ? value.engine.createRoom() : value.engine.joinRoom('12345678'));
        expect(value.sockets).toHaveLength(1);
      });
    }
  }

  test('离开时取消进行中的请求，迟到配置结果不能创建遗留房间', async () => {
    const value = harness = networkHarness();
    const late = deferred<Response>();
    value.fetcher(() => late.promise);
    const opening = value.engine.createRoom();
    await value.flush();
    value.engine.leave();
    expect(value.requests[0].init?.signal?.aborted).toBe(true);
    late.resolve(Response.json({ stunUrls: [] }));
    await opening;
    expect(value.requests).toHaveLength(1);
    expect(value.engine.getSnapshot().phase).toBe('idle');
    expect(value.sockets).toHaveLength(0);
  });

  test('dispose取消请求且超时计时器不能再改变页面状态', async () => {
    const value = harness = networkHarness();
    value.fetcher(hangUntilAbort);
    const opening = value.engine.createRoom();
    await value.flush();
    value.engine.dispose();
    const snapshot = value.engine.getSnapshot();
    await opening;
    await value.advance(120_000);
    expect(value.requests[0].init?.signal?.aborted).toBe(true);
    expect(value.engine.getSnapshot()).toBe(snapshot);
    expect(value.sockets).toHaveLength(0);
  });

  test('dispose后迟到的创建或加入动作不能重新发出请求', async () => {
    const value = harness = networkHarness();
    value.engine.dispose();
    const snapshot = value.engine.getSnapshot();
    await value.engine.createRoom();
    await value.engine.joinRoom('12345678');
    expect(value.requests).toHaveLength(0);
    expect(value.sockets).toHaveLength(0);
    expect(value.engine.getSnapshot()).toBe(snapshot);
  });

  for (const blocked of ['config', 'post'] as const) {
    test(`${blocked}已收到响应头但正文停滞也受同一个请求期限约束`, async () => {
      const value = harness = networkHarness();
      const body = deferred<unknown>();
      value.fetcher(async path => {
        const response = Response.json({ stunUrls: [] });
        if (blocked === 'config' || path !== '/api/config') response.json = () => body.promise;
        return response;
      });
      const opening = value.engine.createRoom();
      await value.flush();
      await value.advance(10_000);
      await opening;
      expect(value.engine.getSnapshot().phase).toBe('error');
      expect(value.engine.getSnapshot().error).toContain('超时');
      const snapshot = value.engine.getSnapshot();
      body.resolve(blocked === 'config' ? { stunUrls: [] } : value.lease);
      await value.flush();
      expect(value.engine.getSnapshot()).toBe(snapshot);
      expect(value.requests.filter(request => request.path === '/api/rooms')).toHaveLength(blocked === 'config' ? 0 : 1);
      expect(value.sockets).toHaveLength(0);
    });
  }

  for (const open of [false, true]) {
    test(`${open ? '认证' : 'WebSocket握手'}无响应时关闭旧socket并恢复同一身份`, async () => {
      const value = harness = networkHarness();
      await value.engine.createRoom();
      const old = value.sockets[0];
      if (open) old.open();
      await value.advance(10_000);
      expect(old.readyState).toBe(TestSocket.CLOSED);
      expect(value.engine.getSnapshot().phase).toBe('reconnecting');
      expect(value.access.dialing).toBe(false);
      await value.advance(400);
      expect(value.sockets).toHaveLength(2);
      const replacement = value.sockets[1];
      replacement.open();
      expect(replacement.json()[0]).toEqual({ type: 'authenticate', code: value.lease.code, role: value.lease.role, token: value.lease.token });
      old.event({ type: 'ready' });
      await value.flush();
      expect(value.access.dialing).toBe(true);
      replacement.event({ type: 'ready' });
      await value.flush();
      expect(value.engine.getSnapshot().phase).toBe('waiting');
      expect(value.requests.filter(request => request.path === '/api/rooms')).toHaveLength(1);
    });
  }

  test('收到ready后清除认证截止时间，超过恢复窗口仍未连接则结束而不永久dialing', async () => {
    const value = harness = networkHarness();
    await value.ready();
    await value.advance(11_000);
    expect(value.engine.getSnapshot().phase).toBe('waiting');
    value.sockets[0].onclose?.();
    await value.advance(121_000);
    expect(value.engine.getSnapshot().phase).toBe('closed');
    expect(value.access.dialing).toBe(false);
    const count = value.sockets.length;
    await value.advance(60_000);
    expect(value.sockets).toHaveLength(count);
  });
});
