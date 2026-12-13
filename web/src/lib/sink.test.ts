import { afterEach, describe, expect, mock, test } from 'bun:test';
import { MAX_FILE_SIZE, type FileInfo } from './protocol';
import { openSink, privateStorageAvailable, type ReceiveSink, type StoredFile } from './sink';

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const resources: StoredFile[] = [];
afterEach(async () => {
  for (const stored of resources.splice(0)) await stored.dispose();
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else Reflect.deleteProperty(globalThis, 'navigator');
});
function file(size = 3): FileInfo { return { id: 'a'.repeat(32), name: '合成 文件.bin', size }; }
function useStorage(storage: unknown) { Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage } }); }
function failure(name: string) { return new DOMException('Synthetic storage failure', name); }
async function received(sink: ReceiveSink) {
  const stored = await sink.finish();
  resources.push(stored);
  const bytes = new Uint8Array(await (await fetch(stored.url)).arrayBuffer());
  return { stored, bytes };
}

function privateStorage(options: {
  estimateError?: unknown;
  directoryError?: unknown;
  childDirectoryError?: unknown;
  fileError?: unknown;
  writableError?: unknown;
  writeError?: unknown;
  closeError?: unknown;
  removeError?: unknown;
  missingWritable?: boolean;
  estimate?: StorageEstimate;
} = {}) {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  const events: string[] = [];
  const writer = {
    write: mock(async (bytes: Uint8Array<ArrayBuffer>) => {
      events.push('write');
      if (options.writeError) throw options.writeError;
      parts.push(bytes);
    }),
    close: mock(async () => { events.push('close'); if (options.closeError) throw options.closeError; }),
    abort: mock(async () => { events.push('abort'); }),
  };
  const handle = {
    createWritable: options.missingWritable ? undefined : mock(async () => {
      events.push('createWritable');
      if (options.writableError) throw options.writableError;
      return writer;
    }),
    getFile: mock(async () => new File(parts, 'private.bin')),
  };
  const directory = {
    getFileHandle: mock(async () => { events.push('getFileHandle'); if (options.fileError) throw options.fileError; return handle; }),
    removeEntry: mock(async () => { events.push('removeEntry'); if (options.removeError) throw options.removeError; }),
  };
  const root = {
    getDirectoryHandle: mock(async () => { events.push('getDirectoryHandle'); if (options.childDirectoryError) throw options.childDirectoryError; return directory; }),
  };
  const storage = {
    estimate: mock(async () => { events.push('estimate'); if (options.estimateError) throw options.estimateError; return options.estimate ?? { usage: 0, quota: 1_000_000_000 }; }),
    getDirectory: mock(async () => { events.push('getDirectory'); if (options.directoryError) throw options.directoryError; return root; }),
  };
  useStorage(storage);
  return { events, writer, handle, directory, root, storage };
}

describe('私有接收存储的真实可用性', () => {
  test('没有navigator或没有目录API时明确不可用', async () => {
    Reflect.deleteProperty(globalThis, 'navigator');
    expect(await privateStorageAvailable()).toBe(false);
    useStorage({});
    expect(await privateStorageAvailable()).toBe(false);
  });

  test('预检只打开应用目录，不创建测试文件或写入内容', async () => {
    const storage = privateStorage();
    expect(await privateStorageAvailable()).toBe(true);
    expect(storage.events).toEqual(['getDirectory', 'getDirectoryHandle']);
    expect(storage.root.getDirectoryHandle).toHaveBeenCalledWith('quick-transfer', { create: true });
    expect(storage.directory.getFileHandle).not.toHaveBeenCalled();
    expect(storage.writer.write).not.toHaveBeenCalled();
  });

  for (const name of ['UnknownError', 'SecurityError', 'NotAllowedError', 'NotSupportedError', 'InvalidStateError']) {
    test(`目录API存在但${name}时预检返回不可用，写入前转为真实内存副本`, async () => {
      const storage = privateStorage({ directoryError: failure(name) });
      expect(await privateStorageAvailable()).toBe(false);
      const sink = await openSink(file(), 3);
      await sink.write(new Uint8Array([1, 2, 3]));
      const { stored, bytes } = await received(sink);
      expect(stored.storageKey).toBeUndefined();
      expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
      expect(storage.directory.getFileHandle).not.toHaveBeenCalled();
      expect(storage.writer.write).not.toHaveBeenCalled();
    });
  }

  test('应用子目录被拒绝也按不可用处理', async () => {
    const storage = privateStorage({ childDirectoryError: failure('SecurityError') });
    expect(await privateStorageAvailable()).toBe(false);
    const sink = await openSink(file(0), 0);
    const { stored, bytes } = await received(sink);
    expect(stored.storageKey).toBeUndefined();
    expect(bytes.length).toBe(0);
    expect(storage.directory.getFileHandle).not.toHaveBeenCalled();
  });

  for (const name of ['QuotaExceededError', 'NotReadableError', 'AbortError']) {
    test(`${name}属于真实存储失败，不宣称不可用或静默分配内存`, async () => {
      privateStorage({ directoryError: failure(name) });
      await expect(privateStorageAvailable()).rejects.toThrow('SAVE_UNAVAILABLE');
      await expect(openSink(file(), 3)).rejects.toThrow('SAVE_UNAVAILABLE');
    });
  }
});

describe('写入前回退与已创建文件的清理', () => {
  test('原估算先于打开目录，配额不足不打开文件且不转内存', async () => {
    const storage = privateStorage({ estimate: { quota: 1_048_578, usage: 0 } });
    await expect(openSink(file(), 3)).rejects.toThrow('SAVE_UNAVAILABLE');
    expect(storage.events).toEqual(['estimate']);
  });

  test('估算配额API的真实配额错误仍失败', async () => {
    const storage = privateStorage({ estimateError: failure('QuotaExceededError') });
    await expect(openSink(file(), 3)).rejects.toThrow('SAVE_UNAVAILABLE');
    expect(storage.events).toEqual(['estimate']);
  });

  for (const missingWritable of [true, false]) {
    test(`createWritable${missingWritable ? '不存在' : '报告不支持'}时先删除空文件，再按预算回退`, async () => {
      const storage = privateStorage({ missingWritable, writableError: failure('NotSupportedError') });
      const sink = await openSink(file(), 3);
      expect(storage.directory.removeEntry).toHaveBeenCalledTimes(1);
      expect(storage.events.at(-1)).toBe('removeEntry');
      await sink.write(new Uint8Array([4, 5, 6]));
      const { stored, bytes } = await received(sink);
      expect(stored.storageKey).toBeUndefined();
      expect(bytes).toEqual(new Uint8Array([4, 5, 6]));
      expect(storage.writer.write).not.toHaveBeenCalled();
      expect(storage.writer.abort).not.toHaveBeenCalled();
    });
  }

  test('createWritable权限被拒绝时清理后回退', async () => {
    const storage = privateStorage({ writableError: failure('NotAllowedError') });
    const sink = await openSink(file(0), 0);
    expect(storage.directory.removeEntry).toHaveBeenCalledTimes(1);
    expect((await received(sink)).stored.storageKey).toBeUndefined();
  });

  test('createWritable真实配额错误清理空文件但不回退', async () => {
    const storage = privateStorage({ writableError: failure('QuotaExceededError') });
    await expect(openSink(file(), 3)).rejects.toThrow('SAVE_UNAVAILABLE');
    expect(storage.directory.removeEntry).toHaveBeenCalledTimes(1);
    expect(storage.writer.write).not.toHaveBeenCalled();
  });

  test('不能删除新建空文件时不隐去清理失败而回退', async () => {
    const storage = privateStorage({ missingWritable: true, removeError: failure('SecurityError') });
    await expect(openSink(file(), 3)).rejects.toThrow('SAVE_UNAVAILABLE');
    expect(storage.directory.removeEntry).toHaveBeenCalledTimes(1);
  });

  test('待清理文件已经不存在时仍可安全回退', async () => {
    const storage = privateStorage({ missingWritable: true, removeError: failure('NotFoundError') });
    const sink = await openSink(file(0), 0);
    expect((await received(sink)).stored.storageKey).toBeUndefined();
    expect(storage.directory.removeEntry).toHaveBeenCalledTimes(1);
  });

  test('OPFS已开始写入后的错误不能改成内存成功', async () => {
    const error = failure('UnknownError');
    const storage = privateStorage({ writeError: error });
    const sink = await openSink(file(), 3);
    await expect(sink.write(new Uint8Array([1, 2, 3]))).rejects.toBe(error);
    await sink.abort();
    expect(storage.writer.abort).toHaveBeenCalledTimes(1);
    expect(storage.directory.removeEntry).toHaveBeenCalledTimes(1);
  });

  test('OPFS提交时失败也保持失败，不生成内存替代品', async () => {
    const error = failure('UnknownError');
    const storage = privateStorage({ closeError: error });
    const sink = await openSink(file(), 3);
    await sink.write(new Uint8Array([1, 2, 3]));
    await expect(sink.finish()).rejects.toBe(error);
    await sink.abort();
    expect(storage.handle.getFile).not.toHaveBeenCalled();
    expect(storage.directory.removeEntry).toHaveBeenCalledTimes(1);
  });

  test('可用OPFS保留流式路径，不消耗剩余内存预算', async () => {
    const storage = privateStorage();
    const sink = await openSink(file(), 0);
    await sink.write(new Uint8Array([7, 8, 9]));
    const { stored, bytes } = await received(sink);
    expect(stored.storageKey).toMatch(/^\d{13}-[a-f0-9]{32}-[a-f0-9-]{36}$/);
    expect(bytes).toEqual(new Uint8Array([7, 8, 9]));
    expect(storage.events.slice(0, 5)).toEqual(['estimate', 'getDirectory', 'getDirectoryHandle', 'getFileHandle', 'createWritable']);
  });

  test('缺少可选容量估算API时仍使用实际可用的OPFS，不错误消耗内存预算', async () => {
    const storage = privateStorage();
    useStorage({ getDirectory: storage.storage.getDirectory });
    expect(await privateStorageAvailable()).toBe(true);
    const sink = await openSink(file(), 0);
    await sink.write(new Uint8Array([7, 8, 9]));
    const { stored, bytes } = await received(sink);
    expect(stored.storageKey).toBeDefined();
    expect(bytes).toEqual(new Uint8Array([7, 8, 9]));
    expect(storage.storage.estimate).not.toHaveBeenCalled();
  });
});

describe('内存副本的剩余预算', () => {
  test('显式无API时真实下载字节一致，预算恰好等于文件大小可接收', async () => {
    useStorage({});
    const sink = await openSink(file(), 3);
    await sink.write(new Uint8Array([1]));
    await sink.write(new Uint8Array([2, 3]));
    const { stored, bytes } = await received(sink);
    expect(stored.storageKey).toBeUndefined();
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  test('超过剩余预算或全局上限时在产生File/Blob前拒绝', async () => {
    useStorage({});
    const createUrl = mock(URL.createObjectURL);
    const original = URL.createObjectURL;
    URL.createObjectURL = createUrl;
    try {
      await expect(openSink(file(4), 3)).rejects.toThrow('MEMORY_LIMIT');
      await expect(openSink(file(MAX_FILE_SIZE + 1), MAX_FILE_SIZE + 1)).rejects.toThrow('MEMORY_LIMIT');
      expect(createUrl).not.toHaveBeenCalled();
    } finally { URL.createObjectURL = original; }
  });

  test('写入前OPFS回退仍受剩余预算限制，不能每文件重新获得300MB', async () => {
    privateStorage({ directoryError: failure('UnknownError') });
    const first = await openSink(file(2), 3);
    await first.write(new Uint8Array([1, 2]));
    expect((await received(first)).stored.storageKey).toBeUndefined();
    await expect(openSink(file(2), 1)).rejects.toThrow('MEMORY_LIMIT');
    const second = await openSink(file(1), 1);
    await second.write(new Uint8Array([3]));
    expect((await received(second)).bytes).toEqual(new Uint8Array([3]));
  });

  test('createWritable不可用回退时也清理空文件并检查剩余预算', async () => {
    const storage = privateStorage({ missingWritable: true });
    await expect(openSink(file(4), 3)).rejects.toThrow('MEMORY_LIMIT');
    expect(storage.directory.removeEntry).toHaveBeenCalledTimes(1);
    expect(storage.writer.write).not.toHaveBeenCalled();
  });

  test('零预算只允许零字节文件，并生成真实空副本', async () => {
    useStorage({});
    await expect(openSink(file(1), 0)).rejects.toThrow('MEMORY_LIMIT');
    const sink = await openSink(file(0), 0);
    expect((await received(sink)).bytes.length).toBe(0);
  });

  for (const budget of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    test(`非法剩余预算 ${budget} 不能进入内存接收`, async () => {
      useStorage({});
      await expect(openSink(file(0), budget)).rejects.toThrow('MEMORY_LIMIT');
    });
  }

  test('每次写入检查声明长度与剩余预算，拒绝超额块且不保留它', async () => {
    useStorage({});
    const sink = await openSink(file(2), 2);
    await sink.write(new Uint8Array([1]));
    await expect(sink.write(new Uint8Array([2, 3]))).rejects.toThrow('MEMORY_LIMIT');
    await sink.write(new Uint8Array([2]));
    expect((await received(sink)).bytes).toEqual(new Uint8Array([1, 2]));
  });
});
