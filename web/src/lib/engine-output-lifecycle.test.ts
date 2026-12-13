import { afterEach, describe, expect, test } from 'bun:test';
import { TransferEngine, type TransferView } from './engine';
import { decoder, encoder, hex } from './protocol';
import { sha256 } from '@noble/hashes/sha2.js';

interface Packet { kind: 0 | 1; wire: string; control?: Record<string, unknown> }
interface Access {
  view: TransferView;
  keyReady: boolean;
  peerKeyReady: boolean;
  selected: Map<string, File>;
  batch: string;
  batchWire: Map<string, string>;
  batchLogicalIds: string[];
  cipher: unknown;
  socket: unknown;
  channel: unknown;
  input: Promise<void>;
  output: Promise<void>;
  active: unknown;
  acceptedWireIds: Set<string>;
  bindChannel(channel: RTCDataChannel): void;
  frame(kind: 0 | 1, wire: string, bytes: Uint8Array<ArrayBuffer>, direct?: boolean): Promise<void>;
  control(value: Record<string, unknown>): Promise<void>;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}
const engines: TransferEngine[] = [];
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else Reflect.deleteProperty(globalThis, 'navigator');
});
async function until(condition: () => boolean) {
  const end = Date.now() + 1500;
  while (!condition()) {
    if (Date.now() >= end) throw new Error('输出队列未按期推进');
    await Bun.sleep(1);
  }
}
function setup(delayEncryption?: Promise<void>, direct = false) {
  const engine = new TransferEngine();
  engines.push(engine);
  const access = engine as unknown as Access;
  const logical = 'a'.repeat(32), wire = 'b'.repeat(32), batch = 'c'.repeat(32);
  const file = new File(['data'], 'source.txt');
  access.view = { ...engine.getSnapshot(), role: 'sender', code: '12345678', phase: 'transferring', mode: direct ? 'direct' : 'relay', files: [{ id: logical, name: file.name, size: file.size, status: 'sending', progress: 0 }] };
  access.keyReady = access.peerKeyReady = true;
  access.selected.set(logical, file);
  access.batch = batch; access.batchWire = new Map([[wire, logical]]); access.batchLogicalIds = [logical];
  const encrypted = deferred();
  const events: (Packet | { type: string; files: { id: string }[] })[] = [];
  access.cipher = {
    async encrypt(kind: 0 | 1, wire: string, data: Uint8Array<ArrayBuffer>) {
      encrypted.resolve();
      if (delayEncryption) await delayEncryption;
      return { kind, wire, ...(kind === 0 ? { control: JSON.parse(decoder.decode(data)) } : {}) };
    },
    destroy() {},
  };
  const socket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send(value: string | Packet) { events.push(typeof value === 'string' ? JSON.parse(value) : value); }, close() {} };
  const channel = { readyState: 'open', bufferedAmount: 0, send(value: Packet) { events.push(value); }, close() {} };
  access.socket = socket;
  if (direct) access.channel = channel;
  return { engine, access, logical, wire, batch, socket, channel, encrypted, events };
}
function manifestEvent(events: ReturnType<typeof setup>['events']) { return events.find(event => 'type' in event && event.type === 'manifest'); }
function controls(events: ReturnType<typeof setup>['events']) { return events.flatMap(event => 'control' in event && event.control ? [event.control] : []); }

describe('取消与重试的密文输出生命周期', () => {
  test('旧分片加密迟到时先完成旧cancel，再发送新manifest，旧cancel仍携带旧批次', async () => {
    const gate = deferred();
    const { engine, access, logical, wire, batch, encrypted, events } = setup(gate.promise);
    const late = access.frame(1, wire, new Uint8Array([1])).catch(error => (error as Error).message);
    await encrypted.promise;
    engine.cancel();
    const retry = engine.send([logical]);
    await Bun.sleep(0);
    expect(events).toEqual([]);
    gate.resolve();
    expect(await late).toBe('STOPPED');
    await until(() => Boolean(manifestEvent(events)));
    expect(events.filter(event => 'kind' in event && event.kind === 1)).toEqual([]);
    expect(controls(events)).toEqual([{ type: 'cancel', batch }]);
    expect(events[0]).toHaveProperty('control.type', 'cancel');
    expect(events[1]).toHaveProperty('type', 'manifest');
    expect(access.batch).not.toBe(batch);
    engine.dispose();
    await retry;
  });

  for (const direct of [false, true]) {
    test(`${direct ? 'RTC' : 'WebSocket'}背压中的旧分片取消后不能进入新批次`, async () => {
      const { engine, access, logical, wire, batch, socket, channel, encrypted, events } = setup(undefined, direct);
      const transport = direct ? channel : socket;
      transport.bufferedAmount = 300_000;
      const late = access.frame(1, wire, new Uint8Array([1]), direct).catch(error => (error as Error).message);
      await encrypted.promise;
      await Bun.sleep(0);
      engine.cancel();
      const retry = engine.send([logical]);
      expect(await late).toBe('STOPPED');
      transport.bufferedAmount = 0;
      socket.bufferedAmount = 0;
      await until(() => Boolean(manifestEvent(events)));
      expect(events.filter(event => 'kind' in event && event.kind === 1)).toEqual([]);
      expect(controls(events)).toContainEqual({ type: 'cancel', batch });
      const oldCancel = events.findIndex(event => 'control' in event && event.control?.type === 'cancel');
      const manifest = events.findIndex(event => 'type' in event && event.type === 'manifest');
      expect(oldCancel).toBeLessThan(manifest);
      engine.dispose();
      await retry;
    });
  }

  test('旧批次回执会失效，握手与通道模式消息不依赖传输operation', async () => {
    const gate = deferred();
    const { engine, access, encrypted, events } = setup(gate.promise);
    const receipt = access.control({ type: 'file-ready', id: 'b'.repeat(32) }).catch(error => (error as Error).message);
    await encrypted.promise;
    const key = access.control({ type: 'key-ready' });
    const mode = access.control({ type: 'mode', mode: 'relay' });
    engine.cancel();
    gate.resolve();
    expect(await receipt).toBe('STOPPED');
    await Promise.all([key, mode, access.output]);
    expect(controls(events).map(value => value.type)).toEqual(['key-ready', 'mode', 'cancel']);
  });

  for (const receipt of ['file-ready', 'complete'] as const) {
    test(`接收端${receipt}加密迟到后，真实输入链的catch不能使新接收选择失败`, async () => {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: {} } });
      const gate = deferred();
      const { engine, access, logical, wire, batch, channel, encrypted } = setup(gate.promise, true);
      access.view = { ...access.view, role: 'receiver', files: [{ id: logical, name: 'source.txt', size: 4, status: 'pending', progress: 0 }] };
      access.acceptedWireIds = new Set([wire]);
      (access.cipher as { decrypt: (data: Uint8Array<ArrayBuffer>) => Promise<unknown> }).decrypt = async data => ({ kind: 0, id: '0'.repeat(32), data });
      const body = new Uint8Array([1, 2, 3, 4]);
      if (receipt === 'complete') {
        access.active = {
          info: { id: wire, name: 'source.txt', size: body.length }, logicalId: logical, bytes: body.length, sinceAck: 0,
          hash: sha256.create().update(body),
          sink: { write: async () => {}, abort: async () => {}, finish: async () => ({ url: 'blob:kept-complete', dispose: async () => {} }) },
        };
      }
      access.bindChannel(channel as unknown as RTCDataChannel);
      const input = receipt === 'file-ready'
        ? { type: 'file-start', id: wire, batch }
        : { type: 'file-end', id: wire, batch, hash: hex(sha256(body)) };
      (channel as unknown as { onmessage(event: { data: ArrayBuffer }): void }).onmessage({ data: encoder.encode(JSON.stringify(input)).buffer });
      await encrypted.promise;
      engine.cancel();
      // 模拟新批次已经进入选择；旧回执仍在等待加密完成。
      const next = 'd'.repeat(32);
      access.batch = 'e'.repeat(32);
      access.batchLogicalIds = [next];
      access.view = { ...access.view, phase: 'ready', incoming: true, incomingIds: [next], notice: '新接收选择仍保留', files: [...access.view.files, { id: next, name: 'next.txt', size: 1, status: 'pending', progress: 0 }] };
      gate.resolve();
      await access.input;
      await access.output;
      expect(engine.getSnapshot().incoming).toBe(true);
      expect(engine.getSnapshot().incomingIds).toEqual([next]);
      expect(engine.getSnapshot().files.at(-1)?.status).toBe('pending');
      expect(engine.getSnapshot().notice).toBe('新接收选择仍保留');
      expect(engine.getSnapshot().error).toBeNull();
      if (receipt === 'complete') expect(engine.getSnapshot().files[0].downloadUrl).toBe('blob:kept-complete');
    });
  }
});
