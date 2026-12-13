import { afterEach, describe, expect, test } from 'bun:test';
import { buildDiagnostics } from './diagnostics';
import type { TransferView } from './engine';

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
afterEach(() => {
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  else Reflect.deleteProperty(globalThis, 'navigator');
});
const view: TransferView = {
  phase: 'ready', role: 'receiver', mode: 'relay', code: '87654321', expiresAt: 1234567890,
  localDeviceName: 'private-local-device', peerDeviceName: 'private-peer-device',
  incoming: false, incomingIds: ['private-incoming-id'], error: 'private-page-error', notice: 'private-notice',
  files: [
    { id: 'private-id', name: 'private-filename.txt', size: 9812345, progress: 9812345, status: 'received', downloadUrl: 'blob:private-url', peerDeviceName: 'private-source', recoverable: true },
    { id: 'private-id2', name: 'private-filename2.txt', size: 9876543, progress: 0, status: 'failed', error: 'private-error-text', errorCode: 'MEMORY_LIMIT' },
    { id: 'private-id3', name: 'private-filename3.txt', size: 23456, progress: 0, status: 'failed', errorCode: 'private-untrusted-error-code' },
  ],
};
const build = { version: '0.1.1', commit: 'a'.repeat(40) };

describe('主动复制的排障白名单', () => {
  test('仅包含版本、技术状态数量及允许错误码，不传播隐私字段或自由文本', () => {
    const before = JSON.stringify(view);
    const report = buildDiagnostics(view, build);
    expect(report).not.toContain('private-');
    for (const sensitive of ['87654321', '9812345', '9876543', '23456', '1234567890', 'blob:']) expect(report).not.toContain(sensitive);
    const parsed = JSON.parse(report);
    expect(parsed.version).toBe('0.1.1');
    expect(parsed.commit).toBe('a'.repeat(12));
    expect(parsed.results.received).toBe(1); expect(parsed.results.failed).toBe(2);
    expect(parsed.errorCodes).toEqual(['MEMORY_LIMIT']);
    expect(Object.keys(parsed).sort()).toEqual(['app', 'capabilities', 'commit', 'errorCodes', 'mode', 'phase', 'platform', 'results', 'role', 'schemaVersion', 'version']);
    expect(JSON.stringify(view)).toBe(before);
  });

  test('不复制任意构建元数据及运行时意外状态', () => {
    const result = buildDiagnostics({ ...view, phase: 'private-phase', mode: 'private-mode', role: 'private-role' } as unknown as TransferView, { version: 'private-version', commit: 'private-commit' });
    expect(result).not.toContain('private-');
    const parsed = JSON.parse(result);
    expect(parsed.version).toBe('unknown'); expect(parsed.commit).toBe('unknown');
    expect(parsed.phase).toBe('unknown'); expect(parsed.mode).toBeNull(); expect(parsed.role).toBeNull();
  });

  test('无navigator时可用，能力信息只是API标志，不执行存储与剪贴板操作', () => {
    Reflect.deleteProperty(globalThis, 'navigator');
    expect(JSON.parse(buildDiagnostics(view, build)).platform).toBe('unknown');
    let called = false;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
      userAgent: 'private-user-agent Windows NT 10.0', maxTouchPoints: 0,
      storage: { getDirectory() { called = true; } }, clipboard: { writeText() { called = true; } },
    } });
    const parsed = JSON.parse(buildDiagnostics(view, build));
    expect(parsed.platform).toBe('Windows');
    expect(parsed.capabilities.privateStorageApi).toBe(true); expect(parsed.capabilities.clipboardApi).toBe(true);
    expect(called).toBe(false);
  });

  test('错误码去重且只保留受限枚举，iPad桌面标识只归类iOS', () => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Macintosh private-agent', maxTouchPoints: 5 } });
    const parsed = JSON.parse(buildDiagnostics({ ...view, files: [view.files[1], view.files[1], { ...view.files[1], errorCode: 'SAVE_UNAVAILABLE' }] }, build));
    expect(parsed.errorCodes).toEqual(['MEMORY_LIMIT', 'SAVE_UNAVAILABLE']);
    expect(parsed.platform).toBe('iOS');
  });
});
