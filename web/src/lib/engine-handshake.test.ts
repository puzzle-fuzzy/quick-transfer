import { afterEach, describe, expect, mock, test } from 'bun:test';
import { TransferEngine, type TransferView } from './engine';

interface Access {
  view: TransferView;
  cipher: { connect(): Promise<void>; destroy(): void } | null;
  control(value: Record<string, unknown>): Promise<void>;
  setupRtc(): Promise<void>;
  signal(value: Record<string, unknown>): Promise<void>;
  handleControl(value: Record<string, unknown>): Promise<void>;
}
const engines: TransferEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.dispose(); });
function connecting() {
  const engine = new TransferEngine();
  engines.push(engine);
  const access = engine as unknown as Access;
  access.view = { ...engine.getSnapshot(), role: 'sender', code: '12345678', phase: 'connecting', mode: 'connecting' };
  access.cipher = { connect: async () => {}, destroy: () => {} };
  access.control = mock(async () => {});
  access.setupRtc = mock(async () => {});
  return { engine, access };
}

describe('加密连接自动就绪', () => {
  test('协商后自动发送加密密钥确认，仍等待对端确认及可用通道', async () => {
    const { engine, access } = connecting();
    await access.signal({ kind: 'hello', publicKey: 'test-key' });
    expect(access.control).toHaveBeenCalledWith({ type: 'key-ready' });
    expect(engine.getSnapshot().phase).toBe('connecting');
    await access.handleControl({ type: 'key-ready' });
    expect(engine.getSnapshot().phase).toBe('connecting');
    access.view = { ...engine.getSnapshot(), mode: 'relay' };
    await access.handleControl({ type: 'key-ready' });
    expect(engine.getSnapshot().phase).toBe('ready');
    expect('confirmVerification' in engine).toBe(false);
  });

  test('只有通道可用时不能跳过对端密钥确认', async () => {
    const { engine, access } = connecting();
    access.view = { ...engine.getSnapshot(), mode: 'direct' };
    await access.signal({ kind: 'hello', publicKey: 'test-key' });
    expect(engine.getSnapshot().phase).toBe('connecting');
    await access.handleControl({ type: 'key-ready' });
    expect(engine.getSnapshot().phase).toBe('ready');
  });

  test('离开后才完成的密钥协商不能恢复旧房间或发送确认', async () => {
    const { engine, access } = connecting();
    let finish!: () => void;
    access.cipher!.connect = () => new Promise<void>(resolve => { finish = resolve; });
    const hello = access.signal({ kind: 'hello', publicKey: 'test-key' });
    engine.leave();
    finish();
    await hello;
    expect(engine.getSnapshot().phase).toBe('idle');
    expect(access.control).not.toHaveBeenCalled();
    expect(access.setupRtc).not.toHaveBeenCalled();
  });
});
