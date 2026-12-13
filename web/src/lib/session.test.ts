import { describe, expect, test } from "bun:test";
import { forgetRoom, readRoom, validStorageKey, writeRoom, type SavedRoom } from "./session";

class MemoryStorage implements Storage {
  private values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

const now = Date.UTC(2026, 11, 13, 13);
const fileId = "a".repeat(32);
const storageKey = `${now}-${fileId}-01234567-89ab-cdef-0123-456789abcdef`;
const record = (): SavedRoom => ({
  version: 1,
  lease: { code: "01234567", role: "sender", token: "a".repeat(43), expiresAt: now + 600_000 },
  files: [{ id: fileId, name: "中文 文件.txt", size: 0, status: "pending" }],
  interrupted: false,
  savedAt: now,
});

function stored(value: unknown) {
  const storage = new MemoryStorage();
  storage.setItem("quick-transfer.room.v1", typeof value === "string" ? value : JSON.stringify(value));
  return storage;
}

describe("标签页房间恢复记录", () => {
  test("保留房间前导零及来源角色，仅记录元数据供刷新恢复", () => {
    const storage = new MemoryStorage();
    const value = record();
    expect(writeRoom(value, storage)).toBe(true);
    expect(readRoom(storage, now)).toEqual(value);
    expect(storage.length).toBe(1);
    expect(storage.getItem(storage.key(0)!)).not.toContain("privateKey");
    expect(storage.getItem(storage.key(0)!)).not.toContain("downloadUrl");
  });

  test("已配对会话允许超过初次加入期限，尚未超一天仍由服务器判断是否可恢复", () => {
    const value = record();
    value.lease.role = "receiver";
    value.lease.expiresAt = now - 1;
    value.files[0] = { ...value.files[0], status: "received", storageKey };
    value.interrupted = true;
    expect(readRoom(stored(value), now)).toEqual(value);
  });

  test("过期或远期恢复记录被清除，不让旧房间自动复活", () => {
    for (const savedAt of [now - 86_400_001, now + 300_001]) {
      const storage = stored({ ...record(), savedAt });
      expect(readRoom(storage, now)).toBeNull();
      expect(storage.length).toBe(0);
    }
    const storage = stored(record());
    storage.setItem("other-session", "preserve");
    forgetRoom(storage);
    expect(readRoom(storage, now)).toBeNull();
    expect(storage.length).toBe(1);
    expect(storage.getItem("other-session")).toBe("preserve");
  });

  test("损坏JSON、无效凭据和畸形文件记录不进入房间恢复", () => {
    const invalid: unknown[] = ["{broken", "x".repeat(100_001), null, {}, { ...record(), version: 2 }];
    for (const lease of [
      { ...record().lease, code: "1234" },
      { ...record().lease, code: 12345678 },
      { ...record().lease, role: "admin" },
      { ...record().lease, token: "short" },
      { ...record().lease, expiresAt: -1 },
      { ...record().lease, expiresAt: now + 0.5 },
    ]) invalid.push({ ...record(), lease });
    for (const file of [
      { ...record().files[0], id: "0".repeat(32) },
      { ...record().files[0], size: 300_000_001 },
      { ...record().files[0], status: "sending" },
      { ...record().files[0], storageKey: "../other-file" },
    ]) invalid.push({ ...record(), files: [file] });
    invalid.push({ ...record(), files: [record().files[0], record().files[0]] });
    for (const value of invalid) {
      const storage = stored(value);
      expect(readRoom(storage, now)).toBeNull();
      expect(storage.length).toBe(0);
    }
  });

  test("恢复的文件名不带路径，临时存储标识只接受受限格式", () => {
    const value = record();
    value.files[0].name = "../目录\\文件\u0000.txt";
    expect(readRoom(stored(value), now)?.files[0].name).toBe(".._目录_文件_.txt");
    expect(validStorageKey(storageKey)).toBe(true);
    for (const key of [null, 12, "../x", "x", storageKey + "/file", storageKey.replace(fileId, "z".repeat(32))]) {
      expect(validStorageKey(key)).toBe(false);
    }
  });

  test("浏览器禁用存储时正常返回不可恢复，不阻止创建和结束操作", () => {
    const unavailable = {
      getItem() { throw new Error("denied"); },
      setItem() { throw new Error("denied"); },
      removeItem() { throw new Error("denied"); },
    } as unknown as Storage;
    expect(writeRoom(record(), unavailable)).toBe(false);
    expect(readRoom(unavailable, now)).toBeNull();
    expect(() => forgetRoom(unavailable)).not.toThrow();
    expect(readRoom(null, now)).toBeNull();
    expect(writeRoom(record(), null)).toBe(false);
  });
});
