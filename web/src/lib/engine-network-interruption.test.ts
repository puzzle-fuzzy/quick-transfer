import { afterEach, describe, expect, test } from 'bun:test';
import { networkHarness } from './network-test-support';

let harness: ReturnType<typeof networkHarness> | undefined;
afterEach(() => { harness?.restore(); harness = undefined; });

function transferring(role: 'sender' | 'receiver' = 'sender') {
  const value = harness = networkHarness();
  const logical = 'a'.repeat(32), wire = 'b'.repeat(32), batch = 'c'.repeat(32);
  const source = new File(['data'], 'source.txt');
  value.access.selected.set(logical, source);
  value.access.keyReady = value.access.peerKeyReady = true;
  value.access.batch = batch;
  value.access.batchLogicalIds = [logical];
  value.access.batchWire.set(wire, logical);
  value.access.view = { ...value.engine.getSnapshot(), role, phase: 'transferring', code: value.lease.code, mode: 'direct', files: [{ id: logical, name: source.name, size: source.size, progress: 1, status: role === 'sender' ? 'sending' : 'receiving' }, { id: 'd'.repeat(32), name: 'done.txt', size: 1, progress: 1, status: 'received', downloadUrl: 'blob:kept' }] };
  value.access.socket = { readyState: WebSocket.OPEN, bufferedAmount: 0, close() {} };
  const controls: Record<string, unknown>[] = [];
  value.access.control = async packet => { controls.push(packet); };
  const channel = { readyState: 'open', bufferedAmount: 0, close() { this.readyState = 'closed'; }, onclose: null as null | (() => void), onerror: null as null | (() => void) };
  value.access.bindChannel(channel as unknown as RTCDataChannel);
  return { ...value, logical, wire, batch, source, controls, channel };
}

describe('网络中断与主动取消的结果边界', () => {
  for (const role of ['sender', 'receiver'] as const) {
    for (const event of ['onclose', 'onerror'] as const) {
      test(`${role}的RTC ${event}把未完成项标失败，成功项与源引用保留`, async () => {
        const value = transferring(role);
        value.channel[event]?.();
        await value.flush();
        const files = value.engine.getSnapshot().files;
        expect(files.map(file => file.status)).toEqual(['failed', 'received']);
        expect(files[0].error).toContain('中断');
        expect(files[1].downloadUrl).toBe('blob:kept');
        expect(value.access.selected.get(value.logical)).toBe(value.source);
        expect(value.controls).toContainEqual({ type: 'cancel', reason: 'connection-interrupted' });
        if (role === 'sender') expect(value.engine.getSnapshot().mode).toBe('relay');
      });
    }
  }

  test('主动取消保留cancelled语义，不发送网络中断原因', () => {
    const value = transferring();
    value.engine.cancel();
    expect(value.engine.getSnapshot().files.map(file => file.status)).toEqual(['cancelled', 'received']);
    expect(value.controls).toContainEqual({ type: 'cancel' });
    expect(value.controls.some(control => control.reason === 'connection-interrupted')).toBe(false);
  });

  test('直连中断后用新批次中转重试源文件，真实发送循环完成且旧成功项保持不变', async () => {
    const value = transferring();
    value.channel.onclose?.();
    await value.flush();
    const access = value.access as unknown as {
      manifestReady: boolean; accepted: boolean; readyFile: string; completeFile: string;
      acceptedWireIds: Set<string>; acknowledgements: Map<string, number>;
      json(value: { type: string }): void;
      frame(kind: number, wire: string, bytes: Uint8Array<ArrayBuffer>, direct: boolean): Promise<void>;
    };
    const transferred: number[] = [];
    const paths: boolean[] = [];
    access.json = packet => { if (packet.type === 'manifest') access.manifestReady = true; };
    value.access.control = async packet => {
      if (packet.type === 'offer') { access.acceptedWireIds = new Set(value.access.batchWire.keys()); access.accepted = true; }
      if (packet.type === 'file-start') access.readyFile = String(packet.id);
      if (packet.type === 'file-end') access.completeFile = String(packet.id);
    };
    access.frame = async (_kind, wire, bytes, direct) => {
      transferred.push(...bytes); paths.push(direct);
      access.acknowledgements.set(wire, transferred.length);
    };
    await value.engine.send([value.logical]);
    expect(new TextDecoder().decode(Uint8Array.from(transferred))).toBe('data');
    expect(paths).toEqual([false]);
    expect(value.access.batch).not.toBe(value.batch);
    expect(value.engine.getSnapshot().files.map(file => file.status)).toEqual(['received', 'received']);
    expect(value.engine.getSnapshot().files[1].downloadUrl).toBe('blob:kept');
  });

  test('尚在选择接收时本页实际连接断开也标失败，不误记为主动取消', async () => {
    const value = transferring('receiver');
    value.access.lease = value.lease;
    value.access.view = { ...value.engine.getSnapshot(), phase: 'ready', incoming: true, incomingIds: [value.logical], files: value.engine.getSnapshot().files.map(file => file.id === value.logical ? { ...file, status: 'pending' } : file) };
    value.access.socket = { readyState: WebSocket.OPEN, bufferedAmount: 0, send() {}, close() {} };
    value.network(false);
    expect(value.engine.getSnapshot().incoming).toBe(true);
    await value.advance(15_000);
    expect(value.engine.getSnapshot().phase).toBe('reconnecting');
    expect(value.engine.getSnapshot().files.map(file => file.status)).toEqual(['failed', 'received']);
    expect(value.engine.getSnapshot().incoming).toBe(false);
  });

  test('对端的受限中断原因标failed，普通cancel仍标cancelled，未知原因拒绝', async () => {
    const value = transferring('receiver');
    await expect(value.access.handleControl({ type: 'cancel', batch: value.batch, reason: 'arbitrary error text' })).rejects.toThrow('INVALID_REQUEST');
    expect(value.engine.getSnapshot().files[0].status).toBe('receiving');
    await value.access.handleControl({ type: 'cancel', batch: value.batch, reason: 'connection-interrupted' });
    expect(value.engine.getSnapshot().files[0].status).toBe('failed');
    expect(value.engine.getSnapshot().notice).toContain('中断');
    value.access.view = { ...value.engine.getSnapshot(), phase: 'transferring', files: value.engine.getSnapshot().files.map(file => file.id === value.logical ? { ...file, status: 'receiving' } : file) };
    await value.access.handleControl({ type: 'cancel', batch: value.batch });
    expect(value.engine.getSnapshot().files[0].status).toBe('cancelled');
    expect(value.engine.getSnapshot().notice).toContain('取消');
  });

  test('旧批次或旧通道迟到的中断不能污染下一批', async () => {
    const value = transferring('receiver');
    const close = value.channel.onclose!;
    value.access.batch = 'e'.repeat(32);
    const replacement = { readyState: 'open', close() {} };
    value.access.bindChannel(replacement as unknown as RTCDataChannel);
    const snapshot = value.engine.getSnapshot();
    close();
    await value.access.handleControl({ type: 'cancel', batch: value.batch, reason: 'connection-interrupted' });
    expect(value.engine.getSnapshot()).toBe(snapshot);
    expect(value.controls).toEqual([]);
  });
});
