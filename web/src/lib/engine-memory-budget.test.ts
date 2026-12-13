import { afterEach, describe, expect, test } from 'bun:test';
import { TransferEngine, type TransferView } from './engine';
import { MAX_FILE_SIZE } from './protocol';

interface Access {
  view: TransferView; keyReady: boolean; peerKeyReady: boolean;
  batch: string; batchWire: Map<string, string>; batchLogicalIds: string[];
  active: unknown; socket: unknown;
  control(value: Record<string, unknown>): Promise<void>;
  handleControl(value: Record<string, unknown>): Promise<void>;
}
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const engines: TransferEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else Reflect.deleteProperty(globalThis, 'navigator');
});
function storage(getDirectory?: () => Promise<unknown>) {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory } } });
}
function receiver() {
  const engine = new TransferEngine(); engines.push(engine);
  const access = engine as unknown as Access;
  const wire = 'a'.repeat(32), logical = 'b'.repeat(32), batch = 'c'.repeat(32);
  access.batch = batch; access.batchWire = new Map([[wire, logical]]); access.batchLogicalIds = [logical];
  access.keyReady = access.peerKeyReady = true;
  access.view = { ...engine.getSnapshot(), phase: 'ready', role: 'receiver', mode: 'relay', incoming: true, incomingIds: [logical], files: [
    { id: 'd'.repeat(32), name: 'old.bin', size: MAX_FILE_SIZE - 1, status: 'received', progress: MAX_FILE_SIZE - 1, downloadUrl: 'blob:previous', recoverable: false },
    { id: logical, name: 'new.bin', size: 2, status: 'pending', progress: 0 },
  ] };
  const controls: Record<string, unknown>[] = [];
  access.control = async value => { controls.push(value); };
  access.socket = { readyState: WebSocket.OPEN, send() {}, close() {} };
  return { engine, access, wire, logical, batch, controls };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(yes => { resolve = yes; }), resolve: (value: T) => resolve(value) };
}

describe('接收能力回退与跨批次内存预算', () => {
  for (const apiExists of [false, true]) {
    test(`${apiExists ? 'API存在但不可用' : '没有API'}时旧内存副本加新选择超限，保留接收选择且不发accept`, async () => {
      const value = receiver();
      storage(apiExists ? async () => { throw new DOMException('restricted profile', 'UnknownError'); } : undefined);
      await value.engine.accept();
      expect(value.engine.getSnapshot().error).toContain('300 MB');
      expect(value.engine.getSnapshot().incoming).toBe(true);
      expect(value.engine.getSnapshot().files[0].downloadUrl).toBe('blob:previous');
      expect(value.controls).toEqual([]);
    });
  }

  test('目录探测可用但writer不可用时再次检查剩余预算，逐文件向发送方报告MEMORY_LIMIT', async () => {
    const value = receiver();
    let removed = 0;
    const directory = {
      async getDirectoryHandle() { return directory; },
      async getFileHandle() { return { async createWritable() { throw new DOMException('not supported', 'NotSupportedError'); } }; },
      async removeEntry() { removed++; },
    };
    storage(async () => directory);
    await value.engine.accept();
    expect(value.engine.getSnapshot().phase).toBe('transferring');
    await value.access.handleControl({ type: 'file-start', id: value.wire, batch: value.batch });
    expect(removed).toBe(1);
    expect(value.access.active).toBeNull();
    expect(value.engine.getSnapshot().files.map(file => file.status)).toEqual(['received', 'failed']);
    expect(value.engine.getSnapshot().files[1].errorCode).toBe('MEMORY_LIMIT');
    expect(value.controls).toContainEqual({ type: 'file-failed', id: value.wire, error: 'MEMORY_LIMIT' });
    expect(value.engine.getSnapshot().files[0].downloadUrl).toBe('blob:previous');
  });

  for (const action of ['cancel', 'leave'] as const) {
    test(`探测存储期间${action}，迟到结果不能接收旧批次或改写新状态`, async () => {
      const value = receiver();
      const gate = deferred<unknown>(); storage(() => gate.promise);
      const accepting = value.engine.accept();
      value.engine[action]();
      const snapshot = value.engine.getSnapshot();
      gate.resolve({ async getDirectoryHandle() { return {}; } });
      await accepting;
      expect(value.engine.getSnapshot()).toBe(snapshot);
      expect(value.controls.some(control => control.type === 'accept')).toBe(false);
    });
  }

  test('重复确认只发一次accept，存储配额错误保留选择而不伪装内存降级', async () => {
    const value = receiver();
    storage(async () => { throw new DOMException('quota', 'QuotaExceededError'); });
    await value.engine.accept();
    expect(value.engine.getSnapshot().incoming).toBe(true);
    expect(value.engine.getSnapshot().error).toContain('存储空间');
    const gate = deferred<unknown>(); storage(() => gate.promise);
    const first = value.engine.accept(), second = value.engine.accept();
    gate.resolve({ async getDirectoryHandle() { return {}; } });
    await Promise.all([first, second]);
    expect(value.controls.filter(control => control.type === 'accept')).toHaveLength(1);
  });
});
