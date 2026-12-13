import { describe, expect, test } from 'bun:test';
import { TransferEngine, type TransferView } from './engine';
import type { SavedRoom } from './session';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}

describe('房间恢复的迟到回调', () => {
  test('仅当前成员过期时保留已接收文件，不把其他成员的房间当作被删除', async () => {
    const engine = new TransferEngine();
    const access = engine as unknown as { view: TransferView; receive: (data: string) => Promise<void> };
    access.view = { ...engine.getSnapshot(), phase: 'ready', role: 'receiver', code: '12345678', files: [{ id: 'a'.repeat(32), name: '已接收.txt', size: 1, progress: 1, status: 'received', downloadUrl: 'blob:received' }] };
    await access.receive(JSON.stringify({ type: 'member-expired' }));
    expect(engine.getSnapshot().phase).toBe('closed');
    expect(engine.getSnapshot().files[0].downloadUrl).toBe('blob:received');
    expect(engine.getSnapshot().notice).toContain('其他在线成员可继续使用');
    engine.dispose();
  });
  for (const event of [{ type: 'ready' }, { type: 'error', error: 'ROOM_NOT_FOUND' }]) {
    test(`${event.type}等待恢复缓存期间结束房间，完成回调不能恢复或关闭新的页面状态`, async () => {
      const engine = new TransferEngine();
      const access = engine as unknown as {
        pendingRestore: SavedRoom | null;
        restoreFiles: (saved: SavedRoom) => Promise<void>;
        receive: (data: string) => Promise<void>;
      };
      const entered = deferred();
      const complete = deferred();
      access.pendingRestore = { version: 1, lease: { code: '12345678', role: 'receiver', token: 'x'.repeat(43), expiresAt: Date.now() + 600_000 }, files: [], interrupted: false, savedAt: Date.now() };
      access.restoreFiles = async () => { entered.resolve(); await complete.promise; };
      const applying = access.receive(JSON.stringify(event));
      await entered.promise;
      engine.leave();
      complete.resolve();
      await applying;
      expect(engine.getSnapshot().phase).toBe('idle');
      expect(engine.getSnapshot().code).toBe('');
      expect(engine.getSnapshot().notice).toBeNull();
      engine.dispose();
    });
  }
});
