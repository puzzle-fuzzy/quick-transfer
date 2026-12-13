import { describe, expect, test } from 'bun:test';
import { TransferEngine } from './engine';
import type { SavedRoom } from './session';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}

describe('房间恢复的迟到回调', () => {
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
