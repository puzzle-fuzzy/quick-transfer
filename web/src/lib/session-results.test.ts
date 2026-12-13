import { describe, expect, test } from 'bun:test';
import { MAX_HISTORY_FILES } from './protocol';
import { readRoom, writeRoom, type SavedRoom } from './session';
class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, value); }
}
const now = Date.now();
function record(): SavedRoom {
  return {
    version: 1, lease: { code: '01234567', role: 'receiver', token: 'x'.repeat(43), expiresAt: now + 600000 },
    files: [], interrupted: false, savedAt: now, localDeviceName: 'Mac AB12', peerDeviceName: 'Android CD34',
  };
}
describe('逐文件结果历史恢复', () => {
  test('保存超过一批的部分成功与跳过结果，并保留当时对端设备名和重选原因', () => {
    const value = record();
    const statuses = ['received', 'failed', 'cancelled', 'skipped', 'rejected', 'reselect'] as const;
    value.files = Array.from({ length: MAX_HISTORY_FILES }, (_, i) => ({
      id: (i + 1).toString(16).padStart(32, '0'), name: '长'.repeat(1024), size: 0, status: statuses[i % statuses.length],
      peerDeviceName: 'Windows EF56', ...(i % statuses.length === 5 ? { errorCode: 'ALREADY_RECEIVED', error: '请添加为新文件' } : {}),
    }));
    const storage = new MemoryStorage();
    expect(writeRoom(value, storage)).toBe(true);
    expect(storage.getItem('quick-transfer.room.v1')!.length).toBeGreaterThan(100000);
    const restored = readRoom(storage, now)!;
    expect(restored.files).toHaveLength(MAX_HISTORY_FILES);
    expect(restored.files.map(file => file.status)).toEqual(value.files.map(file => file.status));
    expect(restored.files[0].peerDeviceName).toBe('Windows EF56');
    expect(restored.files[5].errorCode).toBe('ALREADY_RECEIVED');
    expect(restored.localDeviceName).toBe('Mac AB12');
    expect(restored.peerDeviceName).toBe('Android CD34');
  });
  test('超出历史上限或畸形结果设备名不作为可恢复记录', () => {
    const value = record();
    value.files = Array.from({ length: MAX_HISTORY_FILES + 1 }, (_, i) => ({ id: (i + 1).toString(16).padStart(32, '0'), name: 'file', size: 0, status: 'skipped' }));
    const storage = new MemoryStorage();
    writeRoom(value, storage);
    expect(readRoom(storage, now)).toBeNull();
    value.files = [{ id: 'a'.repeat(32), name: 'file', size: 0, status: 'failed', peerDeviceName: 'x'.repeat(41) }];
    writeRoom(value, storage);
    expect(readRoom(storage, now)).toBeNull();
  });
});
