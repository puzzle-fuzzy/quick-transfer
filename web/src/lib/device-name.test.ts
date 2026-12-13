import { describe, expect, test } from 'bun:test';
import { newDeviceName, validDeviceName } from './device-name';
import { readRoom, writeRoom, type SavedRoom } from './session';

describe('房间临时设备名称', () => {
  test('生成平台类别与随机短后缀，不使用账户或文件信息', () => {
    const name = newDeviceName();
    expect(name).toMatch(/^(iPhone\/iPad|Android|Windows|Mac|Linux|浏览器) [A-F0-9]{4}$/);
    expect(validDeviceName(name)).toBe(true);
  });

  test('拒绝过长、空白和控制字符，允许清晰的平台标签', () => {
    expect(validDeviceName('Mac 4A2F')).toBe(true);
    for (const value of ['', ' Mac 4A2F', 'Mac 4A2F ', 'x'.repeat(41), 'Mac\n4A2F', 123, null]) {
      expect(validDeviceName(value)).toBe(false);
    }
  });

  test('随标签页房间恢复记录保留两端名称，畸形名称不能进入恢复', () => {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) } as unknown as Storage;
    const saved: SavedRoom = {
      version: 1, lease: { code: '01234567', role: 'sender', token: 'a'.repeat(43), expiresAt: Date.now() + 60_000 },
      files: [], interrupted: false, savedAt: Date.now(), localDeviceName: 'Mac 4A2F', peerDeviceName: 'Android 1BCD',
    };
    expect(writeRoom(saved, storage)).toBe(true);
    expect(readRoom(storage)?.localDeviceName).toBe('Mac 4A2F');
    expect(readRoom(storage)?.peerDeviceName).toBe('Android 1BCD');
    writeRoom({ ...saved, peerDeviceName: '\ninvalid' }, storage);
    expect(readRoom(storage)).toBeNull();
    expect(values.size).toBe(0);
  });
});
