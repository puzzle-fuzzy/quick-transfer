import { afterEach, describe, expect, test } from 'bun:test';
import { deferred, hangUntilAbort, networkHarness, TestSocket } from './network-test-support';

let harness: ReturnType<typeof networkHarness> | undefined;
afterEach(() => { harness?.restore(); harness = undefined; });

describe('心跳与在线状态恢复', () => {
  test('OPEN但无pong的连接被关闭，原房间身份和源引用及已完成文件保留', async () => {
    const value = harness = networkHarness();
    const old = await value.ready();
    const source = new File(['source'], 'source.txt');
    value.engine.selectFiles([source]);
    const logical = value.engine.getSnapshot().files[0].id;
    value.access.keyReady = value.access.peerKeyReady = true;
    value.access.batchLogicalIds = [logical];
    value.access.view = { ...value.engine.getSnapshot(), phase: 'transferring', files: [{ ...value.engine.getSnapshot().files[0], status: 'sending' }, { id: 'd'.repeat(32), name: 'done.txt', size: 1, progress: 1, status: 'received', downloadUrl: 'blob:kept' }] };
    await value.advance(30_000);
    expect(old.readyState).toBe(TestSocket.CLOSED);
    expect(value.engine.getSnapshot().phase).toBe('reconnecting');
    expect(value.engine.getSnapshot().files.map(file => file.status)).toEqual(['failed', 'received']);
    expect(value.engine.getSnapshot().files[1].downloadUrl).toBe('blob:kept');
    expect(value.access.selected.get(logical)).toBe(source);
    await value.advance(400);
    value.sockets[1].open();
    expect(value.sockets[1].json()[0]).toMatchObject({ type: 'authenticate', token: value.lease.token, code: value.lease.code });
    expect(value.requests.filter(request => request.path === '/api/rooms')).toHaveLength(1);
  });

  test('持续收到pong时保持单连接，手动探测成功后恢复原提示', async () => {
    const value = harness = networkHarness();
    const socket = await value.ready();
    for (let tick = 0; tick < 4; tick++) {
      await value.advance(15_000);
      socket.event({ type: 'pong' });
      await value.flush();
    }
    value.access.view = { ...value.engine.getSnapshot(), notice: '等待对方选择接收文件。' };
    await value.engine.retryConnection();
    expect(value.engine.getSnapshot().notice).toBe('正在确认本页连接。');
    socket.event({ type: 'pong' });
    await value.flush();
    expect(value.engine.getSnapshot().notice).toBe('等待对方选择接收文件。');
    expect(value.sockets).toHaveLength(1);
    expect(socket.readyState).toBe(TestSocket.OPEN);
  });

  test('pong不排在慢文件写入之后，及时确认可以阻止误报断线', async () => {
    const value = harness = networkHarness();
    const socket = await value.ready();
    const slowWrite = deferred<void>();
    value.access.input = slowWrite.promise;
    await value.advance(15_000);
    socket.event({ type: 'pong' });
    await value.flush();
    await value.advance(15_000);
    expect(socket.readyState).toBe(TestSocket.OPEN);
    expect(value.engine.getSnapshot().phase).toBe('waiting');
    slowWrite.resolve();
  });

  test('旧socket迟到的pong不能延长替代连接的心跳期限', async () => {
    const value = harness = networkHarness();
    const old = await value.ready();
    const stale = old.onmessage!;
    await value.advance(30_400);
    const next = value.sockets[1];
    next.open(); next.event({ type: 'ready' });
    await value.flush();
    await value.advance(15_000);
    stale({ data: JSON.stringify({ type: 'pong' }) });
    await value.advance(15_000);
    expect(next.readyState).toBe(TestSocket.CLOSED);
    expect(value.engine.getSnapshot().phase).toBe('reconnecting');
  });

  for (const phase of ['waiting', 'transferring'] as const) {
    test(`onLine假阴性但pong正常时保留${phase}状态与原提示及源引用`, async () => {
      const value = harness = networkHarness();
      const socket = await value.ready();
      const source = new File(['source'], 'source.txt');
      value.engine.selectFiles([source]);
      const logical = value.engine.getSnapshot().files[0].id;
      value.access.keyReady = value.access.peerKeyReady = true;
      value.access.batchLogicalIds = [logical];
      value.access.view = { ...value.engine.getSnapshot(), phase, notice: phase === 'transferring' ? '正在发送第一个文件。' : null, files: value.engine.getSnapshot().files.map(file => ({ ...file, status: phase === 'transferring' ? 'sending' : 'pending' })) };
      const before = value.engine.getSnapshot();
      const generation = value.access.generation;
      value.network(false);
      expect(value.engine.getSnapshot().phase).toBe(phase);
      expect(socket.readyState).toBe(TestSocket.OPEN);
      expect(socket.json().at(-1)).toEqual({ type: 'ping' });
      socket.event({ type: 'pong' });
      await value.flush();
      expect(value.engine.getSnapshot().notice).toBe(before.notice);
      expect(value.engine.getSnapshot().files).toEqual(before.files);
      expect(value.access.selected.get(logical)).toBe(source);
      expect(value.access.generation).toBe(generation);
      await value.advance(15_000);
      socket.event({ type: 'pong' });
      await value.flush();
      expect(value.sockets).toHaveLength(1);
      expect(value.engine.getSnapshot().phase).toBe(phase);
    });
  }

  test('探测期间的新传输提示不能被迟到pong覆盖', async () => {
    const value = harness = networkHarness();
    const socket = await value.ready();
    value.network(false);
    value.access.view = { ...value.engine.getSnapshot(), phase: 'transferring', notice: '等待对方选择接收文件。' };
    socket.event({ type: 'pong' });
    await value.flush();
    expect(value.engine.getSnapshot().notice).toBe('等待对方选择接收文件。');
  });

  test('offline只触发探测，实际无pong才回收旧连接并允许onLine为false时自动恢复', async () => {
    const value = harness = networkHarness();
    const old = await value.ready();
    value.network(false);
    expect(old.readyState).toBe(TestSocket.OPEN);
    expect(value.engine.getSnapshot().phase).toBe('waiting');
    await value.advance(15_000);
    expect(old.readyState).toBe(TestSocket.CLOSED);
    expect(value.engine.getSnapshot().phase).toBe('reconnecting');
    await value.advance(400);
    expect(value.sockets).toHaveLength(2);
    value.sockets[1].open();
    value.sockets[1].event({ type: 'ready' });
    await value.flush();
    expect(value.engine.getSnapshot().phase).toBe('waiting');
    expect(value.navigator.onLine).toBe(false);
    expect(value.sockets[1].json()[0]).toMatchObject({ type: 'authenticate', token: value.lease.token });
    expect(value.requests.filter(request => request.path === '/api/rooms')).toHaveLength(1);
  });

  test('onLine为false时手动重试仍可立即恢复原身份，online不产生重复连接', async () => {
    const value = harness = networkHarness();
    const old = await value.ready();
    value.navigator.onLine = false;
    old.readyState = TestSocket.CLOSED;
    old.onclose?.();
    await value.engine.retryConnection();
    expect(value.sockets).toHaveLength(2);
    value.network(true);
    value.network(true);
    await value.flush();
    expect(value.sockets).toHaveLength(2);
    value.sockets[1].open();
    expect(value.sockets[1].json()[0]).toMatchObject({ type: 'authenticate', token: value.lease.token });
    expect(value.requests.filter(request => request.path === '/api/rooms')).toHaveLength(1);
  });

  test('反复online不能延长120秒恢复窗口', async () => {
    const value = harness = networkHarness();
    const old = await value.ready();
    value.fetcher(hangUntilAbort);
    value.navigator.onLine = false;
    old.readyState = TestSocket.CLOSED;
    old.onclose?.();
    for (let attempt = 0; attempt < 4; attempt++) {
      await value.advance(30_000);
      value.network(true);
      await value.flush();
    }
    await value.advance(1000);
    expect(value.engine.getSnapshot().phase).toBe('closed');
    value.network(true);
    await value.flush();
    expect(value.sockets).toHaveLength(1);
  });

  for (const action of ['leave', 'dispose'] as const) {
    test(`${action}后心跳与网络事件不能恢复旧房间`, async () => {
      const value = harness = networkHarness();
      await value.ready();
      value.engine[action]();
      const snapshot = value.engine.getSnapshot();
      value.network(false); value.network(true);
      await value.advance(121_000);
      expect(value.sockets).toHaveLength(1);
      expect(value.engine.getSnapshot()).toBe(snapshot);
    });
  }
});
