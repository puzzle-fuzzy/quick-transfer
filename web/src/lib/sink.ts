import { MAX_FILE_SIZE, safeName, type FileInfo } from './protocol';
import { validStorageKey } from './session';

export interface StoredFile { url: string; storageKey?: string; dispose(): Promise<void> }

export interface ReceiveSink {
  write(bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  finish(): Promise<StoredFile>;
  abort(): Promise<void>;
}

const unavailableStorageErrors = new Set(['UnknownError', 'SecurityError', 'NotAllowedError', 'NotSupportedError', 'InvalidStateError']);
function privateStorageUnavailable(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'name' in error && typeof error.name === 'string' && unavailableStorageErrors.has(error.name);
}

/** 只打开私有目录；方法存在不代表当前浏览器资料允许使用私有存储。 */
export async function privateStorageAvailable(): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') return false;
  try {
    const root = await navigator.storage.getDirectory();
    if (typeof root.getDirectoryHandle !== 'function') return false;
    await root.getDirectoryHandle('quick-transfer', { create: true });
    return true;
  } catch (error) {
    if (privateStorageUnavailable(error)) return false;
    throw new Error('SAVE_UNAVAILABLE');
  }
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

async function openPrivateSink(file: FileInfo): Promise<ReceiveSink | null> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') return null;
  let length = 0;
  let directory: FileSystemDirectoryHandle | undefined;
  let key: string | undefined;
  try {
    if (typeof navigator.storage.estimate === 'function') {
      const estimate = await navigator.storage.estimate();
      if (estimate.quota !== undefined && estimate.usage !== undefined && estimate.quota - estimate.usage < file.size + 1_048_576) throw new Error('SAVE_UNAVAILABLE');
    }
    const root = await navigator.storage.getDirectory();
    if (typeof root.getDirectoryHandle !== 'function') return null;
    directory = await root.getDirectoryHandle('quick-transfer', { create: true });
    if (typeof directory.getFileHandle !== 'function') return null;
    key = `${Date.now()}-${file.id}-${crypto.randomUUID()}`;
    const handle = await directory.getFileHandle(key, { create: true });
    if (typeof handle.createWritable !== 'function') throw new DOMException('Private file writing is unavailable', 'NotSupportedError');
    const writer = await handle.createWritable();
    const storageDirectory = directory;
    const storageKey = key;
    const clean = async () => { await storageDirectory.removeEntry(storageKey).catch(() => {}); };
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
        return { url, storageKey, dispose: async () => { URL.revokeObjectURL(url); await clean(); } };
      },
      async abort() { await writer.abort().catch(() => {}); await clean(); },
    };
  } catch (error) {
    if (directory && key) {
      try { await directory.removeEntry(key); }
      catch (cleanupError) {
        // A missing entry is already clean. Other cleanup failures cannot silently fall back.
        if (!(cleanupError !== null && typeof cleanupError === 'object' && 'name' in cleanupError && cleanupError.name === 'NotFoundError')) throw new Error('SAVE_UNAVAILABLE');
      }
    }
    if (privateStorageUnavailable(error)) return null;
    throw new Error('SAVE_UNAVAILABLE');
  }
}

function memorySink(file: FileInfo, remainingMemoryBytes: number): ReceiveSink {
  const limit = Math.min(MAX_FILE_SIZE, remainingMemoryBytes);
  if (!Number.isSafeInteger(file.size) || file.size < 0 || !Number.isSafeInteger(remainingMemoryBytes) || remainingMemoryBytes < 0 || file.size > limit) throw new Error('MEMORY_LIMIT');
  let length = 0;
  let parts: Uint8Array<ArrayBuffer>[] = [];
  return {
    async write(bytes) {
      if (length + bytes.length > file.size || length + bytes.length > limit) throw new Error('MEMORY_LIMIT');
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

/** 优先逐块写入私有文件；仅在写入前确认 API 不可用时使用受剩余预算约束的内存。 */
export async function openSink(file: FileInfo, remainingMemoryBytes = MAX_FILE_SIZE): Promise<ReceiveSink> {
  return await openPrivateSink(file) ?? memorySink(file, remainingMemoryBytes);
}
