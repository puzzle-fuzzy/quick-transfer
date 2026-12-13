export const MAX_FILE_SIZE = 300_000_000;
export const MAX_FILES = 32;
export const MAX_HISTORY_FILES = 256;
export const CHUNK_SIZE = 32 * 1024;
export const HEADER_SIZE = 22;
export const encoder = new TextEncoder();
export const decoder = new TextDecoder('utf-8', { fatal: true });
export type Role = 'sender' | 'receiver';
export interface FileInfo { id: string; name: string; size: number }
export interface OfferedFile extends FileInfo { logicalId: string }
export interface Lease { code: string; role: Role; token: string; expiresAt: number }
export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
export function id(): string { return hex(crypto.getRandomValues(new Uint8Array(16))); }
export function safeName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 240) || '未命名文件';
}
export function validFiles(value: unknown, limit = MAX_FILES): value is FileInfo[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > limit) return false;
  const ids = new Set<string>();
  return value.every(file => {
    if (!file || typeof file !== 'object' || !/^[a-f0-9]{32}$/.test(file.id) ||
      typeof file.name !== 'string' || file.name.length === 0 || file.name.length > 1024 ||
      file.id === '0'.repeat(32) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_SIZE || ids.has(file.id)) return false;
    ids.add(file.id);
    return true;
  });
}
export function validOfferFiles(value: unknown): value is OfferedFile[] {
  if (!validFiles(value)) return false;
  const logical = new Set<string>();
  return value.every(file => {
    const logicalId = (file as OfferedFile).logicalId;
    if (typeof logicalId !== 'string' || !/^[a-f0-9]{32}$/.test(logicalId) || logicalId === '0'.repeat(32) || logical.has(logicalId)) return false;
    logical.add(logicalId);
    return true;
  });
}
export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(bytes < 10_000 ? 1 : 0)} KB`;
  return `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`;
}
export function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}
export function unbase64(value: string): Uint8Array<ArrayBuffer> {
  if (value.length > 256 || !/^[A-Za-z0-9+/]+=*$/.test(value)) throw new Error('INVALID_KEY');
  return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}
