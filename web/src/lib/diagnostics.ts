import type { TransferView } from './engine';

const phases = ['idle', 'creating', 'joining', 'restoring', 'reconnecting', 'waiting', 'waiting-peer', 'connecting', 'ready', 'transferring', 'closed', 'error'];
const statuses = ['pending', 'sending', 'receiving', 'received', 'download-requested', 'failed', 'cancelled', 'rejected', 'reselect', 'skipped'];
const errorCodes = new Set(['FILE_TOO_LARGE', 'TOO_MANY_FILES', 'ALREADY_RECEIVED', 'FILE_READ_FAILED', 'FILE_FAILED', 'INTEGRITY_ERROR', 'SAVE_UNAVAILABLE', 'MEMORY_LIMIT', 'NOT_SELECTED']);

function platform(): string {
  if (typeof navigator === 'undefined') return 'unknown';
  const agent = navigator.userAgent;
  if (/Android/i.test(agent)) return 'Android';
  if (/iPad|iPhone|iPod/i.test(agent) || (/Macintosh/i.test(agent) && navigator.maxTouchPoints > 1)) return 'iOS';
  if (/Windows/i.test(agent)) return 'Windows';
  if (/Macintosh|Mac OS X/i.test(agent)) return 'macOS';
  if (/Linux/i.test(agent)) return 'Linux';
  return 'unknown';
}

/** 显式白名单快照；不读取房间凭据、浏览器存储或错误自由文本，也不发送请求。 */
export function buildDiagnostics(view: TransferView, build: { version: string; commit: string }): string {
  const counts = Object.fromEntries(statuses.map(status => [status, view.files.filter(file => file.status === status).length]));
  return JSON.stringify({
    schemaVersion: 1,
    app: 'quick-transfer',
    version: /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(build.version) ? build.version : 'unknown',
    commit: /^[a-f0-9]{40}$/.test(build.commit) ? build.commit.slice(0, 12) : 'unknown',
    platform: platform(),
    phase: phases.includes(view.phase) ? view.phase : 'unknown',
    role: view.role === 'sender' || view.role === 'receiver' ? view.role : null,
    mode: view.mode === 'direct' || view.mode === 'relay' || view.mode === 'connecting' ? view.mode : null,
    results: counts,
    errorCodes: [...new Set(view.files.map(file => file.errorCode).filter((code): code is string => Boolean(code && errorCodes.has(code))))].sort(),
    capabilities: {
      secureContext: globalThis.isSecureContext === true,
      webRtc: typeof RTCPeerConnection === 'function',
      privateStorageApi: typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function',
      clipboardApi: typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function',
    },
  }, null, 2);
}
