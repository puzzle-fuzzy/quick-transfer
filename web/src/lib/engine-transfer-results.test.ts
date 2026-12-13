import { afterEach, describe, expect, test } from 'bun:test';
import { TransferEngine, type TransferFile, type TransferView } from './engine';
import { decoder, MAX_HISTORY_FILES } from './protocol';

interface Access {
  view: TransferView;
  keyReady: boolean;
  peerKeyReady: boolean;
  batch: string;
  batchWire: Map<string, string>;
  batchLogicalIds: string[];
  acceptedWireIds: Set<string>;
  cipher: unknown;
  socket: unknown;
  input: Promise<void>;
  control(value: Record<string, unknown>): Promise<void>;
  frame(kind: 0 | 1, wire: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  json(value: object): void;
  receive(value: string): Promise<void>;
  handleControl(value: Record<string, unknown>): Promise<void>;
  packet(bytes: Uint8Array<ArrayBuffer>): Promise<void>;
}
const engines: TransferEngine[] = [];
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else Reflect.deleteProperty(globalThis, 'navigator');
});
function create(role: 'sender' | 'receiver') {
  const engine = new TransferEngine();
  engines.push(engine);
  const access = engine as unknown as Access;
  access.view = { ...engine.getSnapshot(), role, phase: 'ready', code: '12345678', mode: 'relay', localDeviceName: role, peerDeviceName: role === 'sender' ? 'receiver' : 'sender' };
  access.keyReady = true; access.peerKeyReady = true;
  access.socket = { readyState: WebSocket.OPEN, send() {}, close() {} };
  return { engine, access };
}
function useStorage(failWriteAt = -1, failOpenAt = -1) {
  let opened = 0;
  let aborted = 0;
  const removed: string[] = [];
  const directory = {
    async *[Symbol.asyncIterator]() {},
    async getDirectoryHandle() { return directory; },
    async removeEntry(key: string) { removed.push(key); },
    async getFileHandle() {
      const number = ++opened;
      const parts: Uint8Array<ArrayBuffer>[] = [];
      return {
        async createWritable() {
          if (number === failOpenAt) throw new Error('SAVE_UNAVAILABLE');
          return {
            async write(bytes: Uint8Array<ArrayBuffer>) { if (number === failWriteAt) throw new Error('SAVE_UNAVAILABLE'); parts.push(bytes); },
            async close() {},
            async abort() { aborted++; },
          };
        },
        async getFile() { return new File(parts, 'received.bin'); },
      };
    },
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { estimate: async () => ({ quota: 20_000_000, usage: 0 }), getDirectory: async () => directory } } });
  return { count: () => opened, aborted: () => aborted, removed };
}
function pair() {
  const sender = create('sender');
  const receiver = create('receiver');
  const errors: unknown[] = [];
  const route = (target: Access, apply: () => Promise<void>) => {
    target.input = target.input.then(apply).catch(error => { errors.push(error); });
  };
  for (const [from, to] of [[sender.access, receiver.access], [receiver.access, sender.access]]) {
    from.json = value => route(to, () => to.receive(JSON.stringify(value)));
    from.frame = async (kind, wire, bytes) => {
      const copy = bytes.slice();
      route(to, async () => {
        if (kind === 0) await to.handleControl(JSON.parse(decoder.decode(copy)));
        else {
          to.cipher = { decrypt: async () => ({ kind: 1, id: wire, data: copy }), destroy() {} };
          await to.packet(copy);
        }
      });
    };
  }
  return { sender, receiver, errors };
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 1500;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('test condition timed out'); await Bun.sleep(1); }
}
const source = (name: string, bytes = 'abc') => new File([bytes], name);
const status = (engine: TransferEngine) => engine.getSnapshot().files.map(file => file.status);

describe('逐文件结果、部分接收与独立重试', () => {
  test('只接收勾选文件，未勾选项不创建文件且变为skipped，旧成功保留', async () => {
    const storage = useStorage();
    const { sender, receiver, errors } = pair();
    sender.engine.selectFiles([source('one.txt'), source('two.txt'), source('three.txt')]);
    const ids = sender.engine.getSnapshot().files.map(file => file.id);
    const sending = sender.engine.send();
    await until(() => receiver.engine.getSnapshot().incoming);
    expect(receiver.engine.getSnapshot().incomingIds).toEqual(ids);
    await receiver.engine.accept([ids[0], ids[2]]);
    await sending;
    expect(status(sender.engine)).toEqual(['received', 'skipped', 'received']);
    expect(status(receiver.engine)).toEqual(['received', 'skipped', 'received']);
    expect(storage.count()).toBe(2);
    const urls = receiver.engine.getSnapshot().files.map(file => file.downloadUrl);
    const retrying = sender.engine.send([ids[1]]);
    await until(() => receiver.engine.getSnapshot().incoming);
    expect(receiver.engine.getSnapshot().incomingIds).toEqual([ids[1]]);
    await receiver.engine.accept([ids[1]]);
    await retrying;
    expect(status(receiver.engine)).toEqual(['received', 'received', 'received']);
    expect(receiver.engine.getSnapshot().files[0].downloadUrl).toBe(urls[0]);
    expect(receiver.engine.getSnapshot().files[2].downloadUrl).toBe(urls[2]);
    expect(storage.count()).toBe(3);
    expect(errors).toEqual([]);
  });

  test('第二项写入失败时保留第一项并继续第三项，仅重试失败逻辑项', async () => {
    const storage = useStorage(2);
    const { sender, receiver, errors } = pair();
    sender.engine.selectFiles([source('one.txt'), source('two.txt'), source('three.txt')]);
    const ids = sender.engine.getSnapshot().files.map(file => file.id);
    const sending = sender.engine.send();
    await until(() => receiver.engine.getSnapshot().incoming);
    const oldWire = [...receiver.access.batchWire].find(([, logical]) => logical === ids[1])![0];
    await receiver.engine.accept();
    await sending;
    expect(status(sender.engine)).toEqual(['received', 'failed', 'received']);
    expect(status(receiver.engine)).toEqual(['received', 'failed', 'received']);
    expect(storage.aborted()).toBe(1);
    const firstUrl = receiver.engine.getSnapshot().files[0].downloadUrl;
    const thirdUrl = receiver.engine.getSnapshot().files[2].downloadUrl;
    // 默认重试只选择failed，不重新发送成功项；wire更新而逻辑ID不变。
    const retrying = sender.engine.send();
    await until(() => receiver.engine.getSnapshot().incoming);
    expect(receiver.engine.getSnapshot().incomingIds).toEqual([ids[1]]);
    expect([...receiver.access.batchWire.keys()]).not.toContain(oldWire);
    await receiver.engine.accept();
    await retrying;
    expect(receiver.engine.getSnapshot().files.map(file => file.id)).toEqual(ids);
    expect(status(sender.engine)).toEqual(['received', 'received', 'received']);
    expect(status(receiver.engine)).toEqual(['received', 'received', 'received']);
    expect(receiver.engine.getSnapshot().files[0].downloadUrl).toBe(firstUrl);
    expect(receiver.engine.getSnapshot().files[2].downloadUrl).toBe(thirdUrl);
    expect(storage.count()).toBe(4);
    expect(errors).toEqual([]);
  });

  test('发送方源文件读取失败只失败该项，其他文件继续，迟到旧wire分片丢弃', async () => {
    useStorage();
    const { sender, receiver, errors } = pair();
    const broken = source('unreadable.txt');
    Object.defineProperty(broken, 'slice', { value: () => ({ arrayBuffer: async () => { throw new Error('read denied'); } }) });
    sender.engine.selectFiles([broken, source('good.txt')]);
    const sending = sender.engine.send();
    await until(() => receiver.engine.getSnapshot().incoming);
    const oldWire = [...receiver.access.batchWire.keys()][0];
    await receiver.engine.accept();
    await sending;
    expect(status(sender.engine)).toEqual(['failed', 'received']);
    expect(status(receiver.engine)).toEqual(['failed', 'received']);
    receiver.access.cipher = { decrypt: async () => ({ kind: 1, id: oldWire, data: new Uint8Array([1]) }), destroy() {} };
    await receiver.access.packet(new Uint8Array(0));
    expect(status(receiver.engine)).toEqual(['failed', 'received']);
    expect(errors).toEqual([]);
  });

  test('未勾选wire主动发送file-start也不能创建或写入文件', async () => {
    const storage = useStorage();
    const { engine, access } = create('receiver');
    const wire = 'a'.repeat(32), logical = 'b'.repeat(32);
    access.batch = 'c'.repeat(32);
    access.batchWire = new Map([[wire, logical]]);
    access.batchLogicalIds = [logical];
    access.view.files = [{ id: logical, name: 'not-selected.txt', size: 3, progress: 0, status: 'skipped' }];
    const controls: unknown[] = [];
    access.control = async value => { controls.push(value); };
    await access.handleControl({ type: 'file-start', id: wire, batch: access.batch });
    access.cipher = { decrypt: async () => ({ kind: 1, id: wire, data: new Uint8Array([1, 2, 3]) }), destroy() {} };
    await access.packet(new Uint8Array(0));
    expect(storage.count()).toBe(0);
    expect(engine.getSnapshot().files[0].status).toBe('skipped');
    expect(controls).toContainEqual({ type: 'file-failed', id: wire, error: 'NOT_SELECTED' });
  });

  test('选择新文件和更换成员不会清除成功历史，满额明确拒绝新增', async () => {
    const { engine, access } = create('sender');
    const complete: TransferFile = { id: 'a'.repeat(32), name: 'done.txt', size: 3, progress: 3, status: 'received' };
    access.view.files = [complete];
    engine.selectFiles([source('new.txt')]);
    expect(engine.getSnapshot().files[0]).toEqual(complete);
    await access.receive(JSON.stringify({ type: 'peer-left' }));
    expect(engine.getSnapshot().files[0]).toEqual(complete);
    access.view.files = Array.from({ length: MAX_HISTORY_FILES }, (_, i) => ({ ...complete, id: (i + 1).toString(16).padStart(32, '0') }));
    const before = engine.getSnapshot().files;
    engine.selectFiles([source('extra.txt')]);
    expect(engine.getSnapshot().files).toEqual(before);
    expect(engine.getSnapshot().error).toContain('256');
  });

  test('异步清理期间新offer明确BUSY拒绝，不吞掉一个已显示的接收选择', async () => {
    for (const action of ['clearReceived', 'clearHistory'] as const) {
      const { engine, access } = create('receiver');
      const doneId = 'd'.repeat(32), newId = 'e'.repeat(32), wire = 'f'.repeat(32);
      access.view.files = [{ id: doneId, name: 'done.txt', size: 1, progress: 1, status: 'received', downloadUrl: 'blob:kept' }];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      (access as unknown as { cleanResources(): Promise<void> }).cleanResources = () => gate;
      const controls: Record<string, unknown>[] = [];
      access.control = async value => { controls.push(value); };
      const clearing = engine[action]();
      await access.receive(JSON.stringify({ type: 'manifest', files: [{ id: wire, size: 1 }] }));
      await access.handleControl({ type: 'offer', batch: 'b'.repeat(32), files: [{ id: wire, logicalId: newId, name: 'new.txt', size: 1 }] });
      expect(controls).toContainEqual({ type: 'reject', reason: 'BUSY' });
      expect(engine.getSnapshot().incoming).toBe(false);
      expect(engine.getSnapshot().files.map(file => file.id)).toEqual([doneId]);
      release(); await clearing;
      expect(engine.getSnapshot().files).toEqual([]);
    }
  });

  test('收到旧成功逻辑ID时明确拒绝，不能按同名同大小确认新内容成功', async () => {
    useStorage();
    const { sender, receiver, errors } = pair();
    sender.engine.selectFiles([source('one.txt', 'old')]);
    const logical = sender.engine.getSnapshot().files[0].id;
    const sending = sender.engine.send();
    await until(() => receiver.engine.getSnapshot().incoming);
    await receiver.engine.accept(); await sending;
    const oldUrl = receiver.engine.getSnapshot().files[0].downloadUrl;
    // 模拟完成ACK丢失，发送端重选同名同大小但内容已变的源。
    sender.access.view.files[0] = { ...sender.access.view.files[0], status: 'failed' };
    sender.engine.selectFiles([source('one.txt', 'new')], [logical]);
    expect(sender.engine.getSnapshot().files[0].id).toBe(logical);
    await sender.engine.send();
    expect(sender.engine.getSnapshot().files[0].status).toBe('reselect');
    expect(sender.engine.getSnapshot().files[0].errorCode).toBe('ALREADY_RECEIVED');
    expect(receiver.engine.getSnapshot().files[0].downloadUrl).toBe(oldUrl);
    expect(receiver.engine.getSnapshot().incoming).toBe(false);
    sender.engine.selectFiles([source('one.txt', 'new')], [logical]);
    expect(sender.engine.getSnapshot().files).toHaveLength(2);
    expect(sender.engine.getSnapshot().files[1].id).not.toBe(logical);
    expect(sender.engine.getSnapshot().files[1].status).toBe('pending');
    expect(errors).toEqual([]);
  });

  test('离开后清空本地结果和源引用，新房间不会继承旧成功事实', () => {
    const { engine, access } = create('sender');
    engine.selectFiles([source('old.txt')]);
    const oldId = engine.getSnapshot().files[0].id;
    access.view.files[0].status = 'received';
    engine.leave();
    expect(engine.getSnapshot().files).toEqual([]);
    expect(engine.getSnapshot().role).toBeNull();
    engine.selectFiles([source('old.txt')]);
    expect(engine.getSnapshot().files[0].status).toBe('pending');
    expect(engine.getSnapshot().files[0].id).not.toBe(oldId);
  });

  test('累计待发超过32项时默认分批发送，不丢弃其余待发', async () => {
    useStorage();
    const { sender, receiver, errors } = pair();
    sender.engine.selectFiles(Array.from({ length: 20 }, (_, i) => source(`${i}.txt`, '')));
    sender.engine.selectFiles(Array.from({ length: 20 }, (_, i) => source(`${i + 20}.txt`, '')));
    expect(sender.engine.getSnapshot().files).toHaveLength(40);
    const first = sender.engine.send();
    await until(() => receiver.engine.getSnapshot().incoming);
    expect(receiver.engine.getSnapshot().incomingIds).toHaveLength(32);
    await receiver.engine.accept(); await first;
    expect(status(sender.engine).filter(value => value === 'pending')).toHaveLength(8);
    const second = sender.engine.send();
    await until(() => receiver.engine.getSnapshot().incoming);
    expect(receiver.engine.getSnapshot().incomingIds).toHaveLength(8);
    await receiver.engine.accept(); await second;
    expect(status(sender.engine).every(value => value === 'received')).toBe(true);
    expect(receiver.engine.getSnapshot().files).toHaveLength(40);
    expect(errors).toEqual([]);
  });

  test('创建首项接收文件失败时不等待30秒，下一项仍能完成', async () => {
    useStorage(-1, 1);
    const { sender, receiver, errors } = pair();
    sender.engine.selectFiles([source('failed-open.txt'), source('next.txt')]);
    const sending = sender.engine.send();
    await until(() => receiver.engine.getSnapshot().incoming);
    await receiver.engine.accept();
    await sending;
    expect(status(sender.engine)).toEqual(['failed', 'received']);
    expect(status(receiver.engine)).toEqual(['failed', 'received']);
    expect(errors).toEqual([]);
  });

  test('内存回退将已保留副本与本次勾选合计限制为300MB', async () => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: {} } });
    const { engine, access } = create('receiver');
    const previous = { id: 'a'.repeat(32), name: 'previous.bin', size: 200_000_000, status: 'received', progress: 200_000_000, downloadUrl: 'blob:previous' } as TransferFile;
    const next = { id: 'b'.repeat(32), name: 'next.bin', size: 100_000_001, status: 'pending', progress: 0 } as TransferFile;
    access.view = { ...access.view, incoming: true, incomingIds: [next.id], files: [previous, next] };
    access.batchWire = new Map([['c'.repeat(32), next.id]]);
    access.batchLogicalIds = [next.id];
    await engine.accept([next.id]);
    expect(engine.getSnapshot().incoming).toBe(true);
    expect(engine.getSnapshot().error).toContain('300 MB');
    expect(engine.getSnapshot().files[0].downloadUrl).toBe('blob:previous');
  });
});
