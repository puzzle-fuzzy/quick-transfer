import { MAX_FILE_SIZE, safeName, type FileInfo } from './protocol';
import { validStorageKey } from './session';

export interface StoredFile { url: string; storageKey?: string; dispose(): Promise<void> }

export interface ReceiveSink {
  write(bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  finish(): Promise<StoredFile>;
  abort(): Promise<void>;
}

export async function restoreStoredFile(file: FileInfo, storageKey: string): Promise<StoredFile> {
  if (!validStorageKey(storageKey) || typeof navigator.storage?.getDirectory !== 'function') throw new Error('SAVE_UNAVAILABLE');
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle('quick-transfer');
  const handle = await directory.getFileHandle(storageKey);
  const content = await handle.getFile();
  if (content.size !== file.size) throw new Error('INTEGRITY_ERROR');
  const url = URL.createObjectURL(content);
  return { url, storageKey, dispose: async () => { URL.revokeObjectURL(url); await directory.removeEntry(storageKey).catch(() => {}); } };
}

/** 仅清理上一次异常退出留下且已超过一天的临时文件，不触碰其他活跃页面。 */
export async function cleanExpiredFiles() {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') return;
  try {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle('quick-transfer', { create: true });
    for await (const [name] of directory as unknown as AsyncIterable<[string, FileSystemHandle]>) {
      const created = Number(name.split('-')[0]);
      if (Number.isFinite(created) && created > 0 && Date.now() - created > 86_400_000) await directory.removeEntry(name).catch(() => {});
    }
  } catch { /* 存储不可用时由实际接收操作报告，不阻挡配对。 */ }
}

/** 优先使用浏览器私有文件系统逐块写入，避免多文件累计占用内存。 */
export async function openSink(file: FileInfo): Promise<ReceiveSink> {
  let length = 0;
  if (typeof navigator.storage?.getDirectory === 'function') {
    const estimate = await navigator.storage.estimate();
    if (estimate.quota !== undefined && estimate.usage !== undefined && estimate.quota - estimate.usage < file.size + 1_048_576) throw new Error('SAVE_UNAVAILABLE');
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle('quick-transfer', { create: true });
    const key = `${Date.now()}-${file.id}-${crypto.randomUUID()}`;
    const handle = await directory.getFileHandle(key, { create: true });
    let writer: FileSystemWritableFileStream;
    try { writer = await handle.createWritable(); }
    catch { await directory.removeEntry(key).catch(() => {}); throw new Error('SAVE_UNAVAILABLE'); }
    const clean = async () => { await directory.removeEntry(key).catch(() => {}); };
    return {
      async write(bytes) {
        if (length + bytes.length > file.size || length + bytes.length > MAX_FILE_SIZE) throw new Error('FILE_TOO_LARGE');
        await writer.write(bytes);
        length += bytes.length;
      },
      async finish() {
        if (length !== file.size) throw new Error('INTEGRITY_ERROR');
        await writer.close();
        const stored = await handle.getFile();
        const url = URL.createObjectURL(stored);
        return { url, storageKey: key, dispose: async () => { URL.revokeObjectURL(url); await clean(); } };
      },
      async abort() { await writer.abort().catch(() => {}); await clean(); },
    };
  }
  // 不支持私有文件系统时只保留当前文件，累计缓存另有上限，避免多文件无限增长。
  let parts: Uint8Array<ArrayBuffer>[] = [];
  return {
    async write(bytes) {
      if (length + bytes.length > file.size || length + bytes.length > MAX_FILE_SIZE) throw new Error('FILE_TOO_LARGE');
      parts.push(bytes);
      length += bytes.length;
    },
    async finish() {
      if (length !== file.size) throw new Error('INTEGRITY_ERROR');
      const url = URL.createObjectURL(new File(parts, safeName(file.name), { type: 'application/octet-stream' }));
      parts = [];
      return { url, dispose: async () => { URL.revokeObjectURL(url); } };
    },
    async abort() { parts = []; },
  };
}
