import { MAX_HISTORY_FILES, safeName, validFiles, type FileInfo, type Lease } from './protocol';
import { validDeviceName } from './device-name';

const KEY = 'quick-transfer.room.v1';
const MAX_AGE = 86_400_000;
export interface SavedFile extends FileInfo {
  status: 'pending' | 'received' | 'download-requested' | 'failed' | 'cancelled' | 'skipped' | 'rejected' | 'reselect';
  error?: string;
  errorCode?: string;
  peerDeviceName?: string;
  storageKey?: string;
}
export interface SavedRoom {
  version: 1;
  lease: Lease;
  files: SavedFile[];
  interrupted: boolean;
  savedAt: number;
  paired?: boolean;
  waitingForMember?: boolean;
  closed?: boolean;
  localDeviceName?: string;
  peerDeviceName?: string | null;
}
function tabStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.sessionStorage; }
  catch { return null; }
}
export function validStorageKey(value: unknown): value is string {
  return typeof value === 'string' && /^\d{13}-[a-f0-9]{32}-[a-f0-9-]{36}$/.test(value);
}
/** 仅保存当前标签页的恢复信息，不使用跨标签页的 localStorage。 */
export function writeRoom(value: SavedRoom, storage = tabStorage()): boolean {
  if (!storage) return false;
  try { storage.setItem(KEY, JSON.stringify(value)); return true; }
  catch { return false; }
}
export function forgetRoom(storage = tabStorage()) {
  try { storage?.removeItem(KEY); } catch { /* 隐私模式可能禁止访问，继续正常结束房间。 */ }
}
export function readRoom(storage = tabStorage(), now = Date.now()): SavedRoom | null {
  if (!storage) return null;
  try {
    const text = storage.getItem(KEY);
    if (!text) return null;
    if (text.length > 500_000) throw new Error('INVALID_SESSION');
    const value = JSON.parse(text) as SavedRoom;
    const lease = value.lease;
    if (value.version !== 1 || !lease || typeof lease.code !== 'string' || !/^\d{8}$/.test(lease.code) || !['sender', 'receiver'].includes(lease.role) ||
      typeof lease.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(lease.token) ||
      !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt <= 0 ||
      !Number.isSafeInteger(value.savedAt) || value.savedAt > now + 300_000 || now - value.savedAt > MAX_AGE ||
      (value.paired !== undefined && typeof value.paired !== 'boolean') || (value.closed !== undefined && typeof value.closed !== 'boolean') ||
      (value.waitingForMember !== undefined && typeof value.waitingForMember !== 'boolean') ||
      (value.localDeviceName !== undefined && !validDeviceName(value.localDeviceName)) ||
      (value.peerDeviceName !== undefined && value.peerDeviceName !== null && !validDeviceName(value.peerDeviceName)) ||
      typeof value.interrupted !== 'boolean' || !Array.isArray(value.files) || value.files.length > MAX_HISTORY_FILES ||
      (value.files.length > 0 && !validFiles(value.files, MAX_HISTORY_FILES)) || value.files.some(file =>
        !['pending', 'received', 'download-requested', 'failed', 'cancelled', 'skipped', 'rejected', 'reselect'].includes(file.status) ||
        (file.error !== undefined && (typeof file.error !== 'string' || file.error.length > 300)) ||
        (file.peerDeviceName !== undefined && !validDeviceName(file.peerDeviceName)) ||
        (file.errorCode !== undefined && (typeof file.errorCode !== 'string' || file.errorCode.length > 80)) ||
        (file.storageKey !== undefined && !validStorageKey(file.storageKey)))) throw new Error('INVALID_SESSION');
    return { ...value, files: value.files.map(file => ({ ...file, name: safeName(file.name) })) };
  } catch { forgetRoom(storage); return null; }
}
