import { sha256 } from '@noble/hashes/sha2.js';
import { SessionCipher } from './crypto';
import { newDeviceName, validDeviceName } from './device-name';
import { CHUNK_SIZE, decoder, encoder, formatBytes, hex, id, MAX_FILES, MAX_FILE_SIZE, MAX_HISTORY_FILES, safeName, validOfferFiles, type FileInfo, type Lease, type Role } from './protocol';
import { cleanExpiredFiles, openSink, privateStorageAvailable, restoreStoredFile, type ReceiveSink } from './sink';
import { forgetRoom, readRoom, writeRoom, type SavedRoom } from './session';
import { readRoomRoute, syncRoomUrl } from './room-url';
export { formatBytes };

export interface TransferFile extends FileInfo {
  progress: number;
  status: 'pending' | 'sending' | 'receiving' | 'received' | 'download-requested' | 'failed' | 'cancelled' | 'rejected' | 'reselect' | 'skipped';
  downloadUrl?: string;
  error?: string;
  errorCode?: string;
  recoverable?: boolean;
  peerDeviceName?: string;
}
export interface TransferView {
  phase: 'idle' | 'creating' | 'joining' | 'restoring' | 'reconnecting' | 'waiting' | 'waiting-peer' | 'connecting' | 'ready' | 'transferring' | 'closed' | 'error';
  role: Role | null;
  code: string;
  expiresAt: number;
  localDeviceName: string;
  peerDeviceName: string | null;
  mode: null | 'connecting' | 'direct' | 'relay';
  files: TransferFile[];
  incoming: boolean;
  incomingIds: string[];
  error: string | null;
  notice: string | null;
}
interface ActiveFile {
  info: FileInfo;
  logicalId: string;
  sink: ReceiveSink;
  hash: ReturnType<typeof sha256.create>;
  bytes: number;
  sinceAck: number;
}
interface TransferScope { operation: number; batch: string }
/** 已被取消或替代的批次输出属于预期丢弃，不能由迟到的回调结束新批次。 */
class SupersededTransferOutput extends Error {
  constructor() { super('STOPPED'); }
}
const REQUEST_TIMEOUT = 10_000;
const CONNECTION_TIMEOUT = 10_000;
const HEARTBEAT_INTERVAL = 15_000;
const PONG_TIMEOUT = 15_000;
const initial = (): TransferView => ({ phase: 'idle', role: null, code: '', expiresAt: 0, localDeviceName: '', peerDeviceName: null, mode: null, files: [], incoming: false, incomingIds: [], error: null, notice: null });
const messages: Record<string, string> = {
  INVALID_CODE: '请输入 8 位房间码。', ROOM_NOT_FOUND: '房间不存在或已结束，请核对房间码。',
  ROOM_EXPIRED: '房间已过期，请重新创建。', ROOM_FULL: '房间已有两位成员，请稍后重试或创建新房间。',
  RATE_LIMITED: '操作过于频繁，请稍后再试。', SERVER_BUSY: '服务正忙，请稍后重试。',
  FILE_TOO_LARGE: '单个文件不能超过 300 MB。', TOO_MANY_FILES: '每批最多选择 32 个文件。',
  PEER_UNAVAILABLE: '对方尚未连接，或已离开房间。', UNAUTHORIZED: '房间连接已失效，请重新配对。',
  FORBIDDEN: '当前页面来源未获允许，请从配置的网站地址打开。',
  ALREADY_RECEIVED: '对方保留的是此前副本，请重新选择作为新文件发送。',
  FILE_READ_FAILED: '无法读取源文件，请重新选择后重试。', FILE_FAILED: '此文件未完成，请重试。',
  INTEGRITY_ERROR: '文件校验失败，请重新发送。', SAVE_UNAVAILABLE: '无法创建接收文件，请检查浏览器存储空间。',
  MEMORY_LIMIT: '接收端当前使用内存接收，未清理文件与本次选择总量不能超过 300 MB。请减少选择，或保存并主动清理已接收文件后重试。',
  REQUEST_TIMEOUT: '网络请求超时，请检查网络后重试。',
};
function message(error: unknown): string {
  const code = error instanceof Error ? error.message : String(error);
  return messages[code] ?? (code === 'STOPPED' ? '传输已取消。' : '操作未完成，请重新尝试；仍失败时请重新配对。');
}

export class TransferEngine {
  private view = initial();
  private listeners = new Set<() => void>();
  private waiters = new Set<() => void>();
  private selected = new Map<string, File>();
  private socket: WebSocket | null = null;
  private cipher: SessionCipher | null = null;
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private candidates: RTCIceCandidateInit[] = [];
  private timers: ReturnType<typeof setTimeout>[] = [];
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private socketDeadline: ReturnType<typeof setTimeout> | null = null;
  private pongDeadline: ReturnType<typeof setTimeout> | null = null;
  private probeNotice: { previous: string | null; text: string } | null = null;
  private disposed = false;
  private requests = new Set<AbortController>();
  private operation = 0;
  private generation = 0;
  private input: Promise<void> = Promise.resolve();
  private output: Promise<void> = Promise.resolve();
  private keyReady = false;
  private peerKeyReady = false;
  private accepted = false;
  private rejected = false;
  private manifestReady = false;
  private batchWire = new Map<string, string>();
  private batchLogicalIds: string[] = [];
  private acceptedWireIds = new Set<string>();
  private fileFailures = new Map<string, string>();
  private manifest: {id: string; size: number}[] = [];
  private readyFile = '';
  private completeFile = '';
  private acknowledgements = new Map<string, number>();
  private active: ActiveFile | null = null;
  private discarding = false;
  private batch = '';
  private retired = new Set<string>();
  private cleaning = false;
  private resources = new Map<string, () => Promise<void>>();
  private storageKeys = new Map<string, string>();
  private config = { stunUrls: [] as string[] };
  private lease: Lease | null = null;
  private paired = false;
  private waitingForMember = false;
  private dialing = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectUntil = 0;
  private authRetryUntil = 0;
  private retryCount = 0;
  private restoration: Promise<void> = Promise.resolve();
  private restoringFiles = false;
  private pendingRestore: SavedRoom | null = null;

  constructor() {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('offline', this.offline);
      window.addEventListener('online', this.online);
    }
    void cleanExpiredFiles();
    const saved = readRoom();
    if (!saved) {
      const route = readRoomRoute();
      if (route.kind === 'room') queueMicrotask(() => { void this.joinRoom(route.code); });
      else if (route.kind === 'invalid') this.view = { ...initial(), error: '房间链接无效，请检查网址或输入 8 位房间码。' };
      return;
    }
    syncRoomUrl(saved.lease.code);
    this.lease = saved.lease;
    this.paired = saved.paired ?? saved.lease.role === 'receiver';
    this.waitingForMember = saved.waitingForMember ?? false;
    this.view = { ...initial(), localDeviceName: saved.localDeviceName ?? newDeviceName(), peerDeviceName: saved.peerDeviceName ?? null, role: saved.lease.role, code: saved.lease.code, expiresAt: saved.lease.expiresAt, phase: saved.closed ? 'closed' : 'restoring' };
    this.restoringFiles = true;
    if (saved.closed) this.restoration = this.restoreFiles(saved);
    else {
      // 复制标签页会克隆 sessionStorage；先认领身份，才能获得可删除的接收文件句柄。
      this.pendingRestore = saved;
      if (saved.lease.role === 'sender') this.view.files = saved.files.map(file => ({ ...file, status: this.completed(file) || file.errorCode === 'ALREADY_RECEIVED' ? file.status : 'reselect', progress: this.completed(file) ? file.size : 0 }));
      queueMicrotask(() => { void this.retryConnection(); });
    }
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.view;
  private update(patch: Partial<TransferView>, persist = true) {
    this.view = { ...this.view, ...patch };
    if (persist) this.saveRoom();
    for (const listener of this.listeners) listener();
    this.wake();
  }
  private wake() { for (const waiter of [...this.waiters]) waiter(); }
  private file(fileId: string, patch: Partial<TransferFile>) {
    this.update({ files: this.view.files.map(file => file.id === fileId ? { ...file, ...patch } : file) }, Object.keys(patch).some(key => key !== 'progress'));
  }
  private completed(file: { status: string }) { return file.status === 'received' || file.status === 'download-requested'; }
  private saveRoom() {
    if (!this.lease || this.restoringFiles) return;
    writeRoom({ version: 1, lease: this.lease, localDeviceName: this.view.localDeviceName, peerDeviceName: this.view.peerDeviceName, paired: this.paired, waitingForMember: this.waitingForMember, closed: this.view.phase === 'closed', savedAt: Date.now(), interrupted: this.view.phase === 'transferring' || this.view.incoming,
      files: this.view.files.map(file => ({ id: file.id, name: file.name, size: file.size,
        status: file.status === 'sending' || file.status === 'receiving' ? 'failed' as const : file.status,
        ...(file.error ? { error: file.error } : {}),
        ...(file.errorCode ? { errorCode: file.errorCode } : {}),
        ...(file.peerDeviceName ? { peerDeviceName: file.peerDeviceName } : {}),
        ...(this.storageKeys.has(file.id) ? { storageKey: this.storageKeys.get(file.id) } : {}),
      })),
    });
  }
  private sourceNotice() { return this.view.files.some(file => file.status === 'reselect') ? '房间已恢复，请重新选择要发送的文件。' : null; }
  private async restoreFiles(saved: SavedRoom) {
    const generation = this.generation;
    const files: TransferFile[] = [];
    for (const file of saved.files) {
      if (saved.lease.role === 'sender') { files.push({ ...file, progress: this.completed(file) ? file.size : 0, status: this.completed(file) || file.errorCode === 'ALREADY_RECEIVED' ? file.status : 'reselect' }); continue; }
      if (file.storageKey && ['received', 'download-requested'].includes(file.status)) {
        try {
          const stored = await restoreStoredFile(file, file.storageKey);
          if (generation !== this.generation) { await stored.dispose(); continue; }
          this.resources.set(file.id, stored.dispose);
          this.storageKeys.set(file.id, file.storageKey);
          files.push({ ...file, progress: file.size, status: 'received', downloadUrl: stored.url, recoverable: true });
          continue;
        } catch { /* 缓存缺失或存储不可用时如实要求重传，不伪造可保存入口。 */ }
      }
      files.push({ ...file, progress: 0, status: this.completed(file) || file.status === 'pending' ? 'failed' : file.status, ...(this.completed(file) || file.status === 'pending' ? { error: '此文件未保留完整接收副本，请让对方重新发送。' } : {}) });
    }
    this.restoringFiles = false;
    if (generation !== this.generation) return;
    this.update({ files, notice: saved.closed ? (files.some(file => file.downloadUrl) ? '此会话已结束，已接收文件仍可保存。' : null) : saved.lease.role === 'sender' ? (files.some(file => file.status === 'reselect') ? '房间已恢复，请重新选择要发送的文件。' : null) : saved.interrupted ? '刷新前的传输已中断，未完成文件需要重新发送。' : null });
  }
  clearError = () => { this.update({ error: null, notice: null }); };

  selectFiles = (files: File[], reselectIds?: string[]) => {
    if (this.cleaning || this.view.role === 'receiver' || this.view.phase === 'transferring') return;
    if (files.length > MAX_FILES) { this.update({ error: messages.TOO_MANY_FILES }); return; }
    const valid = files.filter(file => file.size <= MAX_FILE_SIZE);
    if (valid.length === 0 && files.length > 0) { this.update({ error: messages.FILE_TOO_LARGE }); return; }
    const rows = [...this.view.files];
    const targets = new Set(reselectIds ?? []);
    const used = new Set<string>();
    const choices: [string, File][] = [];
    for (const file of valid) {
      const match = rows.find(row => targets.has(row.id) && !this.completed(row) && row.errorCode !== 'ALREADY_RECEIVED' && !used.has(row.id) && row.name === safeName(file.name) && row.size === file.size);
      const fileId = match?.id ?? id();
      used.add(fileId);
      choices.push([fileId, file]);
      const row: TransferFile = { id: fileId, name: safeName(file.name), size: file.size, progress: 0, status: 'pending' };
      if (match) rows[rows.indexOf(match)] = row;
      else rows.push(row);
    }
    if (rows.length > MAX_HISTORY_FILES) { this.update({ error: '最多保留 256 条结果，请先主动清理不再需要的记录。' }); return; }
    for (const [fileId, file] of choices) this.selected.set(fileId, file);
    this.update({ files: rows, error: valid.length === files.length ? null : '超过 300 MB 的文件未加入，其他文件已保留。', notice: null });
  };

  removePendingFile = (fileId: string) => {
    if (this.cleaning || this.view.role === 'receiver' || this.view.incoming || ['creating', 'joining', 'restoring', 'transferring'].includes(this.view.phase)) return;
    const selected = this.view.files.find(file => file.id === fileId);
    if (!selected || !['pending', 'reselect'].includes(selected.status) || selected.downloadUrl) return;
    const files = this.view.files.filter(file => file.id !== fileId);
    this.selected.delete(fileId);
    const clearSourceNotice = this.view.notice === this.sourceNotice() && !files.some(file => file.status === 'reselect');
    this.update({ files, ...(clearSourceNotice ? { notice: null } : {}) });
  };

  private async requestJson(path: string, init: RequestInit = {}, timeout = REQUEST_TIMEOUT) {
    const controller = new AbortController();
    this.requests.add(controller);
    const timer = setTimeout(() => controller.abort(new Error('REQUEST_TIMEOUT')), timeout);
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // 同一截止时间覆盖响应头和响应正文；取消后的迟到结果没有状态写入机会。
      return await Promise.race([aborted, (async () => {
        const response = await fetch(path, { ...init, cache: 'no-store', signal: controller.signal });
        const value = await response.json();
        return { response, value };
      })()]);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      this.requests.delete(controller);
    }
  }
  private async request(path: string, body: object) {
    const { response, value } = await this.requestJson(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(value.error ?? 'INVALID_REQUEST');
    return value as Lease;
  }
  createRoom = async () => { await this.open('sender'); };
  joinRoom = async (code: string) => {
    const cleaned = code.replace(/\s/g, '');
    if (!/^\d{8}$/.test(cleaned)) { this.update({ error: messages.INVALID_CODE }); return; }
    await this.open('receiver', cleaned);
  };
  private async open(role: Role, code = '') {
    if (this.disposed || ['creating', 'joining', 'restoring', 'transferring'].includes(this.view.phase)) return;
    if (this.view.code) this.selected.clear();
    this.lease = null;
    this.paired = false;
    this.waitingForMember = false;
    this.pendingRestore = null;
    this.restoringFiles = false;
    forgetRoom();
    this.disconnect(true);
    const generation = this.generation;
    this.update({ ...initial(), localDeviceName: newDeviceName(), phase: role === 'sender' ? 'creating' : 'joining', role, files: role === 'sender' ? this.selectedRows() : [] });
    try {
      const { response: configResponse, value: config } = await this.requestJson('/api/config');
      if (!configResponse.ok) throw new Error('SERVER_BUSY');
      if (generation !== this.generation) return;
      this.config = config;
      const lease = await this.request(role === 'sender' ? '/api/rooms' : '/api/rooms/join', role === 'sender' ? {} : { code });
      if (generation !== this.generation) return;
      this.lease = lease;
      syncRoomUrl(lease.code);
      this.reconnectUntil = Date.now() + 120_000;
      this.authRetryUntil = Date.now() + 5000;
      this.update({ role: lease.role, files: lease.role === 'sender' ? this.selectedRows() : [], code: lease.code, expiresAt: lease.expiresAt, phase: lease.role === 'sender' ? 'waiting' : 'connecting', mode: 'connecting' });
      await this.attachSocket(lease, generation);
    } catch (error) {
      if (generation !== this.generation) return;
      if (this.lease) this.suspendConnection('连接暂时中断，正在恢复原房间。');
      else { this.disconnect(false); this.update({ phase: 'error', role: null, code: '', error: message(error) }); }
    }
  }
  private async attachSocket(lease: Lease, generation: number) {
    this.dialing = true;
    const cipher = new SessionCipher();
    this.cipher = cipher;
    await cipher.initialize();
    if (generation !== this.generation || cipher !== this.cipher) { cipher.destroy(); return; }
    const url = new URL('/api/socket', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    const remaining = this.reconnectUntil ? this.reconnectUntil - Date.now() : CONNECTION_TIMEOUT;
    this.socketDeadline = setTimeout(() => {
      if (generation === this.generation && socket === this.socket) this.suspendConnection('连接或房间认证超时，正在恢复原房间。');
    }, Math.max(0, Math.min(CONNECTION_TIMEOUT, remaining)));
    socket.onopen = () => { if (generation === this.generation) this.json({ type: 'authenticate', code: lease.code, role: lease.role, token: lease.token }); };
    socket.onmessage = event => {
      if (generation !== this.generation || socket !== this.socket) return;
      // pong 只确认当前信令连接，不等待可能被存储写入阻塞的文件输入链。
      if (typeof event.data === 'string') {
        try {
          if (JSON.parse(event.data)?.type === 'pong') {
            if (this.pongDeadline) clearTimeout(this.pongDeadline);
            this.pongDeadline = null;
            if (this.probeNotice && this.view.notice === this.probeNotice.text) this.update({ notice: this.probeNotice.previous });
            this.probeNotice = null;
            return;
          }
        } catch { /* 其他消息由协议输入链统一校验。 */ }
      }
      this.input = this.input.then(async () => { if (generation === this.generation) await this.receive(event.data); }).catch(error => { if (generation === this.generation) this.fail(error); });
    };
    socket.onerror = () => { /* close 事件统一触发有上限的重连，不把临时离线当作结束房间。 */ };
    socket.onclose = () => {
      if (generation === this.generation && !['idle', 'closed'].includes(this.view.phase)) this.suspendConnection('连接暂时中断，正在恢复原房间。');
    };
    this.heartbeat = setInterval(() => {
      if (!this.dialing && this.socket === socket) this.probeConnection();
    }, HEARTBEAT_INTERVAL);
  }
  private probeConnection(manual = false) {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (manual && !this.probeNotice) {
      this.probeNotice = { previous: this.view.notice, text: '正在确认本页连接。' };
      this.update({ notice: this.probeNotice.text });
    }
    if (this.pongDeadline) return;
    const generation = this.generation;
    this.pongDeadline = setTimeout(() => {
      if (generation === this.generation && socket === this.socket) this.suspendConnection('连接响应超时，正在恢复原房间。');
    }, PONG_TIMEOUT);
    try { this.json({ type: 'ping' }); }
    catch { this.suspendConnection('连接暂时中断，正在恢复原房间。'); }
  }
  private offline = () => {
    if (this.disposed || !this.lease || this.view.phase === 'closed') return;
    // 系统的离线提示可能是假阴性；以 HTTP、WebSocket 和 pong 的实际结果判断。
    if (this.socket?.readyState === WebSocket.OPEN) this.probeConnection(true);
    else void this.retryConnection();
  };
  private online = () => {
    if (!this.disposed && this.lease && this.view.phase !== 'closed') void this.retryConnection();
  };
  retryConnection = async () => {
    await this.restoration;
    if (this.disposed || !this.lease || this.dialing || this.view.phase === 'closed') return;
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.probeConnection(true);
      return;
    }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (!this.reconnectUntil) { this.reconnectUntil = Date.now() + 120_000; this.authRetryUntil = Date.now() + 5000; }
    if (Date.now() >= this.reconnectUntil) { this.endRemote('重连已超时，房间可能已经结束，请重新开始。'); return; }
    this.dialing = true;
    const generation = this.generation;
    this.update({ phase: 'restoring', error: null, incoming: false });
    try {
      const { response, value: config } = await this.requestJson('/api/config', {}, Math.min(5000, this.reconnectUntil - Date.now()));
      if (!response.ok) throw new Error('SERVER_BUSY');
      if (generation !== this.generation || !this.lease) return;
      this.config = config;
      await this.attachSocket(this.lease, generation);
    } catch { if (generation === this.generation) this.suspendConnection('连接暂时中断，正在恢复原房间。'); }
  };
  private suspendConnection(notice: string) {
    if (!this.lease || this.view.phase === 'closed') return;
    this.stopTransfer(notice, true);
    this.disconnect(false);
    this.update({ phase: 'reconnecting', incoming: false, mode: null, notice, error: null });
    if (!this.reconnectUntil) { this.reconnectUntil = Date.now() + 120_000; this.authRetryUntil = Date.now() + 5000; }
    if (Date.now() >= this.reconnectUntil) { this.endRemote('重连已超时，房间可能已经结束，请重新开始。'); return; }
    const delay = Math.min(400 * 2 ** this.retryCount++, 5000);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; void this.retryConnection(); }, delay);
  }
  private resetPeer(notice: string | null) {
    if (this.view.phase === 'transferring' || this.view.incoming) this.stopTransfer('对方刷新或断线，未完成文件需要重新发送。', true);
    else this.operation++;
    this.clearPeerTransport();
    this.update({ phase: 'reconnecting', incoming: false, peerDeviceName: null, mode: null, notice });
  }
  private async connectPeer() {
    const resumed = this.paired;
    this.resetPeer(resumed ? (this.sourceNotice() ?? '连接已恢复。') : null);
    this.paired = true;
    this.waitingForMember = false;
    const generation = this.generation;
    const cipher = new SessionCipher();
    this.cipher = cipher;
    await cipher.initialize();
    if (generation !== this.generation || cipher !== this.cipher) { cipher.destroy(); return; }
    this.update({ phase: 'connecting', mode: 'connecting' });
    this.json({ type: 'signal', data: { kind: 'hello', publicKey: cipher.publicKey } });
  }
  private selectedRows(): TransferFile[] {
    return [...this.selected].map(([fileId, file]) => this.view.files.find(row => row.id === fileId) ?? ({ id: fileId, name: safeName(file.name), size: file.size, progress: 0, status: 'pending' }));
  }
  private json(value: object) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('PEER_UNAVAILABLE');
    this.socket.send(JSON.stringify(value));
  }
  private async receive(data: string | ArrayBuffer) {
    if (typeof data !== 'string') { await this.packet(new Uint8Array(data)); return; }
    const value = JSON.parse(data);
    switch (value.type) {
      case 'ready': {
        const generation = this.generation;
        if (this.socketDeadline) clearTimeout(this.socketDeadline);
        this.socketDeadline = null;
        this.dialing = false; this.retryCount = 0; this.reconnectUntil = 0; this.authRetryUntil = 0;
        if (this.pendingRestore) {
          const saved = this.pendingRestore;
          this.pendingRestore = null;
          await this.restoreFiles(saved);
        }
        if (generation !== this.generation) return;
        this.update({ phase: this.waitingForMember ? 'waiting-peer' : this.paired || this.view.role === 'receiver' ? 'reconnecting' : 'waiting', notice: this.sourceNotice() ?? this.view.notice, error: null });
        break;
      }
      case 'pong': break;
      case 'peer-connected':
        await this.connectPeer();
        break;
      case 'peer-disconnected': this.resetPeer('对方连接暂时中断，正在等待重新连接。'); break;
      case 'signal': await this.signal(value.data); break;
      case 'manifest':
        if (this.view.role !== 'receiver' || !Array.isArray(value.files) || value.files.length > MAX_FILES || value.files.some((file: {id: string; size: number}) => !/^[a-f0-9]{32}$/.test(file.id) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_SIZE)) throw new Error('INVALID_REQUEST');
        this.manifest = value.files;
        this.json({ type: 'manifest-ready' });
        break;
      case 'manifest-ready': this.manifestReady = true; this.wake(); break;
      case 'peer-left':
        this.paired = false;
        this.waitingForMember = true;
        this.resetPeer('对方已离开，房间仍保留，可以邀请新成员。');
        this.update({ phase: 'waiting-peer' });
        break;
      case 'room-closed': this.endRemote('房间已结束，已接收文件仍可保存。'); break;
      case 'member-expired': this.endRemote('你的房间身份已过期，已接收文件仍可保存。其他在线成员可继续使用房间。'); break;
      case 'error': {
        const generation = this.generation;
        if (value.error === 'UNAUTHORIZED' && Date.now() < this.authRetryUntil) this.suspendConnection('正在等待原连接释放，恢复当前房间。');
        else if (['UNAUTHORIZED', 'ROOM_NOT_FOUND', 'ROOM_EXPIRED', 'FORBIDDEN'].includes(value.error)) {
          if (this.pendingRestore) {
            const saved = this.pendingRestore;
            this.pendingRestore = null;
            if (value.error === 'UNAUTHORIZED' || value.error === 'FORBIDDEN') {
              this.restoringFiles = false;
              this.lease = null;
              forgetRoom();
            } else await this.restoreFiles(saved);
          }
          if (generation !== this.generation) return;
          this.endRemote(value.error === 'UNAUTHORIZED' ? '此房间身份正在其他标签页使用，或已失效，请重新开始。' : message(new Error(value.error)));
        }
        else this.fail(new Error(value.error));
        break;
      }
      default: throw new Error('INVALID_REQUEST');
    }
  }
  private async signal(data: Record<string, unknown>) {
    if (!data || typeof data !== 'object') throw new Error('INVALID_REQUEST');
    if (data.kind === 'hello') {
      if (typeof data.publicKey !== 'string' || !this.cipher || !this.view.role) throw new Error('INVALID_KEY');
      const generation = this.generation;
      const cipher = this.cipher;
      await cipher.connect(data.publicKey, this.view.code, this.view.role);
      if (generation !== this.generation || cipher !== this.cipher) { cipher.destroy(); return; }
      this.keyReady = true;
      this.update({ phase: 'connecting' });
      await this.control({ type: 'key-ready' });
      await this.control({ type: 'device', name: this.view.localDeviceName });
      if (generation !== this.generation || cipher !== this.cipher) return;
      this.refreshReady();
      await this.setupRtc();
    } else if (data.kind === 'description') {
      const pc = this.pc;
      const generation = this.generation;
      if (!pc) return;
      const description = data.description as RTCSessionDescriptionInit;
      if (!description || !['offer', 'answer'].includes(description.type) || typeof description.sdp !== 'string' || description.sdp.length > 16_384) throw new Error('INVALID_REQUEST');
      await pc.setRemoteDescription(description);
      if (pc !== this.pc || generation !== this.generation) return;
      for (const candidate of this.candidates.splice(0)) await pc.addIceCandidate(candidate);
      if (description.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        if (pc !== this.pc || generation !== this.generation) return;
        this.json({ type: 'signal', data: { kind: 'description', description: pc.localDescription } });
      }
    } else if (data.kind === 'candidate') {
      if (!this.pc) return;
      const candidate = data.candidate as RTCIceCandidateInit;
      if (!candidate || typeof candidate.candidate !== 'string' || candidate.candidate.length > 4096) throw new Error('INVALID_REQUEST');
      if (this.pc.remoteDescription) await this.pc.addIceCandidate(candidate);
      else if (this.candidates.length < 64) this.candidates.push(candidate);
    }
  }
  private async setupRtc() {
    const generation = this.generation;
    if (this.view.role === 'sender') {
      this.timers.push(setTimeout(() => { if (this.view.mode === 'connecting') void this.chooseMode('relay'); }, 5000));
    }
    try {
      const pc = new RTCPeerConnection({ iceServers: this.config.stunUrls.length ? [{ urls: this.config.stunUrls }] : [] });
      this.pc = pc;
      pc.onicecandidate = event => {
        if (pc === this.pc && generation === this.generation && event.candidate && this.socket?.readyState === WebSocket.OPEN) this.json({ type: 'signal', data: { kind: 'candidate', candidate: event.candidate.toJSON() } });
      };
      if (this.view.role === 'sender') {
        this.bindChannel(pc.createDataChannel('quick-transfer-v1', { ordered: true }));
        await pc.setLocalDescription(await pc.createOffer());
        if (pc !== this.pc || generation !== this.generation) return;
        this.json({ type: 'signal', data: { kind: 'description', description: pc.localDescription } });
      } else pc.ondatachannel = event => {
        if (pc === this.pc && generation === this.generation) this.bindChannel(event.channel);
        else event.channel.close();
      };
    } catch {
      if (generation === this.generation && this.view.role === 'sender') await this.chooseMode('relay');
    }
  }
  private bindChannel(channel: RTCDataChannel) {
    const generation = this.generation;
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => { if (channel === this.channel && generation === this.generation && this.view.role === 'sender' && this.view.mode === 'connecting') void this.chooseMode('direct'); };
    channel.onmessage = event => {
      if (generation !== this.generation || channel !== this.channel) return;
      this.input = this.input.then(async () => { if (generation === this.generation && channel === this.channel) await this.packet(new Uint8Array(event.data)); }).catch(error => { if (generation === this.generation && channel === this.channel) this.fail(error); });
    };
    const interrupted = () => {
      if (channel !== this.channel || generation !== this.generation || this.view.mode !== 'direct') return;
      channel.onclose = null; channel.onerror = null;
      if (this.view.phase === 'transferring' || this.view.incoming) this.interruptTransfer('直连已中断，请重新发送。');
      this.channel = null;
      channel.close(); this.pc?.close(); this.pc = null;
      if (this.view.role === 'sender') void this.chooseMode('relay');
    };
    channel.onclose = interrupted;
    channel.onerror = interrupted;
  }
  private async chooseMode(mode: 'direct' | 'relay') {
    const generation = this.generation;
    const cipher = this.cipher;
    try {
      this.update({ mode });
      await this.control({ type: 'mode', mode });
      if (generation !== this.generation || cipher !== this.cipher) return;
      if (mode === 'relay') { this.channel?.close(); this.pc?.close(); this.channel = null; this.pc = null; }
      this.refreshReady();
    } catch (error) { if (this.socket && generation === this.generation && cipher === this.cipher) this.fail(error); }
  }
  private refreshReady() {
    if (this.keyReady && this.peerKeyReady && ['direct', 'relay'].includes(this.view.mode ?? '') && this.view.phase !== 'transferring') {
      const obsolete = ['连接已恢复。', '对方连接暂时中断，正在等待重新连接。'];
      this.update({ phase: 'ready', notice: this.sourceNotice() ?? (obsolete.includes(this.view.notice ?? '') ? null : this.view.notice) });
    }
  }
  private frame(kind: 0 | 1, fileId: string, data: Uint8Array<ArrayBuffer>, direct = false, scope?: TransferScope): Promise<void> {
    const generation = this.generation;
    const cipher = this.cipher;
    const transfer = scope ?? (kind === 1 ? { operation: this.operation, batch: this.batch } : null);
    const checkCurrent = () => {
      if (!cipher || generation !== this.generation || cipher !== this.cipher) throw new Error('STOPPED');
      if (transfer && (transfer.operation !== this.operation || transfer.batch !== this.batch)) throw new SupersededTransferOutput();
    };
    const send = this.output.then(async () => {
      checkCurrent();
      const packet = await cipher!.encrypt(kind, fileId, data);
      checkCurrent();
      if (direct) {
        const channel = this.channel;
        if (!channel || channel.readyState !== 'open') throw new Error('PEER_UNAVAILABLE');
        while (channel.bufferedAmount > 262_144) {
          await new Promise(resolve => setTimeout(resolve, 10));
          checkCurrent();
          if (channel.readyState !== 'open') throw new Error('STOPPED');
        }
        checkCurrent();
        channel.send(packet);
      } else {
        const socket = this.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('PEER_UNAVAILABLE');
        while (socket.bufferedAmount > 262_144) {
          await new Promise(resolve => setTimeout(resolve, 10));
          checkCurrent();
          if (socket.readyState !== WebSocket.OPEN) throw new Error('STOPPED');
        }
        checkCurrent();
        socket.send(packet);
      }
    });
    this.output = send.catch(() => {});
    return send;
  }
  private control(data: Record<string, unknown>) {
    const scoped = ['offer', 'accept', 'reject', 'file-start', 'file-ready', 'progress', 'file-end', 'complete', 'file-failed', 'cancel'].includes(data.type as string);
    const value = scoped ? { ...data, batch: this.batch } : data;
    // cancel 必须通知旧批次；新批次会等待该队列清空后才发送 manifest。
    const scope = scoped && data.type !== 'cancel' ? { operation: this.operation, batch: this.batch } : undefined;
    return this.frame(0, '', encoder.encode(JSON.stringify(value)), false, scope);
  }

  private retire(wireId: string) {
    this.retired.add(wireId);
    while (this.retired.size > 2048) this.retired.delete(this.retired.values().next().value!);
  }
  private async failFile(wireId: string, error: unknown, notify = true) {
    const logicalId = this.batchWire.get(wireId);
    if (!logicalId) return;
    const code = error instanceof Error ? error.message : String(error);
    const explanation = messages[code] ?? messages.FILE_FAILED;
    this.fileFailures.set(wireId, explanation);
    this.retire(wireId);
    const active = this.active;
    if (active?.info.id === wireId) { this.active = null; void active.sink.abort(); }
    const row = this.view.files.find(file => file.id === logicalId);
    if (row && !this.completed(row) && row.status !== 'skipped') this.file(logicalId, { status: 'failed', error: explanation, errorCode: error instanceof Error ? error.message.slice(0, 80) : 'FILE_FAILED' });
    this.wake();
    if (notify && this.socket?.readyState === WebSocket.OPEN) await this.control({ type: 'file-failed', id: wireId, error: error instanceof Error && ['INTEGRITY_ERROR', 'SAVE_UNAVAILABLE', 'MEMORY_LIMIT', 'FILE_READ_FAILED', 'NOT_SELECTED'].includes(error.message) ? error.message : 'FILE_FAILED' });
    this.finishBatch();
  }
  private finishBatch() {
    if (this.view.phase !== 'transferring' || this.view.incoming || this.active || !this.batchLogicalIds.length) return;
    const rows = this.view.files.filter(file => this.batchLogicalIds.includes(file.id));
    if (rows.some(file => ['pending', 'sending', 'receiving'].includes(file.status))) return;
    const successes = rows.filter(file => this.completed(file)).length;
    const failures = rows.filter(file => file.status === 'failed').length;
    const skipped = rows.filter(file => file.status === 'skipped' || file.status === 'rejected').length;
    const remaining = this.view.files.filter(file => !this.batchLogicalIds.includes(file.id) && this.selected.has(file.id) && ['pending', 'failed', 'cancelled'].includes(file.status)).length;
    this.update({ phase: 'ready', incomingIds: [], notice: `本批已接收 ${successes} 个${failures ? `，失败 ${failures} 个` : ''}${skipped ? `，未接收 ${skipped} 个` : ''}${remaining ? `，另有 ${remaining} 项待发送` : ''}。` });
  }
  private async packet(bytes: Uint8Array<ArrayBuffer>) {
    if (!this.cipher) return;
    const generation = this.generation;
    const operation = this.operation;
    const cipher = this.cipher;
    let decoded: Awaited<ReturnType<SessionCipher['decrypt']>>;
    try { decoded = await cipher.decrypt(bytes); }
    catch (error) { if (cipher !== this.cipher || generation !== this.generation) return; throw error; }
    if (generation !== this.generation || cipher !== this.cipher || !decoded) return;
    if (decoded.kind === 0) { await this.handleControl(JSON.parse(decoder.decode(decoded.data))); return; }
    if (this.discarding || operation !== this.operation || this.retired.has(decoded.id)) return;
    // 未勾选项即使被对方主动发送，也不允许创建或写入接收文件。
    if (!this.acceptedWireIds.has(decoded.id)) return;
    const active = this.active;
    if (!active || active.info.id !== decoded.id) { await this.failFile(decoded.id, new Error('INTEGRITY_ERROR')); return; }
    if (active.bytes + decoded.data.length > active.info.size) { await this.failFile(decoded.id, new Error('INTEGRITY_ERROR')); return; }
    try { await active.sink.write(decoded.data); }
    catch (error) {
      if (generation !== this.generation || operation !== this.operation || this.active !== active) return;
      await this.failFile(decoded.id, error);
      return;
    }
    if (generation !== this.generation || operation !== this.operation || this.active !== active) return;
    active.hash.update(decoded.data);
    active.bytes += decoded.data.length;
    active.sinceAck += decoded.data.length;
    this.file(active.logicalId, { progress: active.bytes });
    if (active.sinceAck >= CHUNK_SIZE * 8 || active.bytes === active.info.size) {
      active.sinceAck = 0;
      await this.control({ type: 'progress', id: active.info.id, bytes: active.bytes });
    }
  }
  private async handleControl(value: Record<string, unknown>) {
    const scoped = ['accept', 'reject', 'file-start', 'file-ready', 'progress', 'file-end', 'complete', 'file-failed', 'cancel'];
    if (scoped.includes(value.type as string) && value.batch !== this.batch) return;
    if (this.discarding && ['file-start', 'file-ready', 'file-end', 'progress', 'complete', 'accept', 'file-failed'].includes(value.type as string)) return;
    if (typeof value.id === 'string' && this.retired.has(value.id) && ['file-start', 'file-ready', 'progress', 'file-end', 'complete'].includes(value.type as string)) return;
    switch (value.type) {
      case 'device':
        if (!validDeviceName(value.name)) throw new Error('INVALID_REQUEST');
        this.update({ peerDeviceName: value.name });
        break;
      case 'key-ready': this.peerKeyReady = true; this.refreshReady(); break;
      case 'mode':
        if (this.view.role !== 'receiver' || !['direct', 'relay'].includes(value.mode as string)) throw new Error('INVALID_REQUEST');
        this.update({ mode: value.mode as 'direct' | 'relay' });
        if (value.mode === 'relay') { this.channel?.close(); this.pc?.close(); this.channel = null; this.pc = null; }
        this.refreshReady();
        break;
      case 'offer': {
        if (this.view.role !== 'receiver' || !this.keyReady || !this.peerKeyReady || !validOfferFiles(value.files)) throw new Error('INVALID_REQUEST');
        if (this.active || this.view.phase === 'transferring' || this.view.incoming) throw new Error('INVALID_REQUEST');
        const files = value.files;
        if (typeof value.batch !== 'string' || !/^[a-f0-9]{32}$/.test(value.batch) || files.some(file => this.retired.has(file.id))) throw new Error('INVALID_REQUEST');
        if (files.length !== this.manifest.length || files.some((file, index) => file.id !== this.manifest[index].id || file.size !== this.manifest[index].size)) throw new Error('INVALID_REQUEST');
        this.batch = value.batch;
        if (this.cleaning) { await this.control({ type: 'reject', reason: 'BUSY' }); return; }
        const newCount = files.filter(file => !this.view.files.some(row => row.id === file.logicalId)).length;
        if (this.view.files.length + newCount > MAX_HISTORY_FILES) {
          await this.control({ type: 'reject', reason: 'HISTORY_FULL' });
          this.update({ notice: '结果已达到 256 条，请保存所需文件并主动清理记录后再接收。' });
          return;
        }
        const duplicates = files.filter(file => this.view.files.some(row => row.id === file.logicalId && this.completed(row)));
        if (duplicates.length) {
          await this.control({ type: 'reject', reason: 'ALREADY_RECEIVED', ids: duplicates.map(file => file.id) });
          this.update({ notice: '此前已接收的副本仍保留；如需发送新内容，请对方添加为新文件。' });
          return;
        }
        const rows = [...this.view.files];
        this.batchWire = new Map(files.map(file => [file.id, file.logicalId]));
        this.batchLogicalIds = files.map(file => file.logicalId);
        this.acceptedWireIds.clear(); this.fileFailures.clear();
        this.discarding = false;
        const incomingIds: string[] = [];
        for (const file of files) {
          const prior = rows.find(row => row.id === file.logicalId);
          if (prior && (prior.name !== safeName(file.name) || prior.size !== file.size)) throw new Error('INVALID_REQUEST');
          const row: TransferFile = { id: file.logicalId, name: safeName(file.name), size: file.size, progress: 0, status: 'pending', ...(this.view.peerDeviceName ? { peerDeviceName: this.view.peerDeviceName } : {}) };
          if (prior) rows[rows.indexOf(prior)] = row;
          else rows.push(row);
          incomingIds.push(file.logicalId);
        }
        this.update({ files: rows, incoming: incomingIds.length > 0, incomingIds, error: null, notice: null });
        break;
      }
      case 'accept': {
        if (this.view.role !== 'sender' || !Array.isArray(value.ids)) throw new Error('INVALID_REQUEST');
        const ids = value.ids as unknown[];
        if (ids.length > this.batchWire.size || new Set(ids).size !== ids.length || ids.some(wire => typeof wire !== 'string' || !this.batchWire.has(wire))) throw new Error('INVALID_REQUEST');
        this.acceptedWireIds = new Set(ids as string[]);
        for (const [wire, logical] of this.batchWire) {
          if (!this.acceptedWireIds.has(wire)) this.file(logical, { status: 'skipped' });
        }
        this.accepted = true; this.wake();
        break;
      }
      case 'reject': {
        this.rejected = true;
        if (value.reason === 'ALREADY_RECEIVED') {
          if (!Array.isArray(value.ids) || value.ids.some(wire => typeof wire !== 'string' || !this.batchWire.has(wire))) throw new Error('INVALID_REQUEST');
          for (const wire of value.ids as string[]) {
            const logical = this.batchWire.get(wire)!;
            this.selected.delete(logical);
            this.file(logical, { status: 'reselect', errorCode: 'ALREADY_RECEIVED', error: messages.ALREADY_RECEIVED });
          }
          this.update({ phase: 'ready', notice: messages.ALREADY_RECEIVED });
        } else {
          this.update({ notice: value.reason === 'HISTORY_FULL' ? '对方结果记录已满，请稍后重试。' : value.reason === 'BUSY' ? '对方正在清理文件，请稍后重试。' : '对方已拒绝接收。', files: this.view.files.map(file => this.batchLogicalIds.includes(file.id) && !this.completed(file) ? { ...file, status: 'rejected' } : file), phase: 'ready' });
        }
        break;
      }
      case 'file-start': {
        const generation = this.generation;
        const operation = this.operation;
        const wire = String(value.id);
        const logical = this.batchWire.get(wire);
        if (!logical) throw new Error('INVALID_REQUEST');
        if (!this.acceptedWireIds.has(wire)) { this.retire(wire); await this.control({ type: 'file-failed', id: wire, error: 'NOT_SELECTED' }); return; }
        if (this.view.role !== 'receiver' || this.view.phase !== 'transferring' || this.active) throw new Error('INVALID_REQUEST');
        const row = this.view.files.find(file => file.id === logical && file.status === 'pending');
        if (!row) { await this.failFile(wire, new Error('INVALID_REQUEST')); return; }
        const info = { id: wire, name: row.name, size: row.size };
        let sink: ReceiveSink;
        try { sink = await openSink(info, Math.max(0, MAX_FILE_SIZE - this.retainedMemoryBytes())); }
        catch (error) { if (generation === this.generation && operation === this.operation) await this.failFile(wire, error); return; }
        if (generation !== this.generation || operation !== this.operation || this.discarding || this.view.phase !== 'transferring' || this.retired.has(wire)) { await sink.abort(); return; }
        this.active = { info, logicalId: logical, sink, hash: sha256.create(), bytes: 0, sinceAck: 0 };
        this.file(logical, { status: 'receiving' });
        await this.control({ type: 'file-ready', id: wire });
        break;
      }
      case 'file-ready': this.readyFile = String(value.id); this.wake(); break;
      case 'progress': {
        const wire = String(value.id);
        const logical = this.batchWire.get(wire);
        const file = this.view.files.find(file => file.id === logical);
        if (this.view.role !== 'sender' || !file || !Number.isSafeInteger(value.bytes) || (value.bytes as number) < 0 || (value.bytes as number) > file.size) throw new Error('INVALID_REQUEST');
        this.acknowledgements.set(wire, value.bytes as number);
        this.file(file.id, { progress: value.bytes as number });
        break;
      }
      case 'file-end': {
        const generation = this.generation;
        const operation = this.operation;
        const active = this.active;
        const wire = String(value.id);
        if (!active || wire !== active.info.id) { if (this.batchWire.has(wire)) await this.failFile(wire, new Error('INTEGRITY_ERROR')); return; }
        if (active.bytes !== active.info.size || hex(active.hash.digest()) !== value.hash) { await this.failFile(wire, new Error('INTEGRITY_ERROR')); return; }
        let stored: Awaited<ReturnType<ReceiveSink['finish']>>;
        try { stored = await active.sink.finish(); }
        catch (error) { if (generation === this.generation && operation === this.operation && this.active === active) await this.failFile(wire, error); return; }
        if (generation !== this.generation || operation !== this.operation || this.active !== active) { await stored.dispose(); return; }
        this.resources.set(active.logicalId, stored.dispose);
        if (stored.storageKey) this.storageKeys.set(active.logicalId, stored.storageKey);
        this.active = null;
        this.file(active.logicalId, { status: 'received', progress: active.info.size, downloadUrl: stored.url, recoverable: Boolean(stored.storageKey), error: undefined });
        await this.control({ type: 'complete', id: wire });
        this.finishBatch();
        break;
      }
      case 'complete': this.completeFile = String(value.id); this.wake(); break;
      case 'file-failed': await this.failFile(String(value.id), new Error(typeof value.error === 'string' ? value.error : 'FILE_FAILED'), false); break;
      case 'cancel': {
        if (value.reason !== undefined && value.reason !== 'connection-interrupted') throw new Error('INVALID_REQUEST');
        const interrupted = value.reason === 'connection-interrupted';
        this.stopTransfer(interrupted ? '连接已中断，未完成文件需要重新发送，已接收文件仍保留。' : '本次传输已取消，房间和已接收文件仍保留。', interrupted);
        if (interrupted && this.view.role === 'sender' && this.view.mode === 'direct') await this.chooseMode('relay');
        break;
      }
      default: throw new Error('INVALID_REQUEST');
    }
  }

  send = async (ids?: string[]) => {
    if (this.view.role !== 'sender' || this.view.phase !== 'ready' || !this.keyReady || !this.peerKeyReady) return;
    const requested = ids ? new Set(ids) : null;
    const eligible = this.view.files.filter(row => !this.completed(row) && this.selected.has(row.id) && (requested ? requested.has(row.id) : ['pending', 'failed', 'cancelled'].includes(row.status)));
    const rows = requested ? eligible : eligible.slice(0, MAX_FILES);
    if (!rows.length) { this.update({ error: '请先选择待发送或需要重试的文件。' }); return; }
    if (rows.length > MAX_FILES) { this.update({ error: messages.TOO_MANY_FILES }); return; }
    const operation = ++this.operation;
    this.batch = id();
    this.discarding = false;
    this.batchWire = new Map(rows.map(row => [id(), row.id]));
    this.batchLogicalIds = rows.map(row => row.id);
    this.acceptedWireIds.clear(); this.fileFailures.clear();
    this.accepted = false; this.rejected = false; this.manifestReady = false;
    this.readyFile = ''; this.completeFile = ''; this.acknowledgements.clear();
    const logicalIds = new Set(this.batchLogicalIds);
    this.update({ phase: 'transferring', incomingIds: [], files: this.view.files.map(row => logicalIds.has(row.id) ? { ...row, status: 'pending', progress: 0, error: undefined, peerDeviceName: this.view.peerDeviceName ?? undefined } : row), error: null, notice: '等待对方选择接收文件。' });
    try {
      // 旧取消与密文输出先完成，避免新声明先于旧分片抵达服务器。
      await this.output;
      this.checkOperation(operation);
      const offer = [...this.batchWire].map(([wire, logical]) => { const row = rows.find(file => file.id === logical)!; return { id: wire, logicalId: logical, name: row.name, size: row.size }; });
      this.json({ type: 'manifest', files: offer.map(({ id, size }) => ({ id, size })) });
      await this.waitFor(() => this.manifestReady, operation);
      await this.control({ type: 'offer', files: offer });
      await this.waitFor(() => this.accepted || this.rejected, operation, 120_000);
      if (this.rejected) return;
      this.update({ notice: null });
      for (const [wire, logical] of this.batchWire) {
        if (!this.acceptedWireIds.has(wire)) continue;
        this.checkOperation(operation);
        const file = this.selected.get(logical)!;
        this.file(logical, { status: 'sending' });
        this.readyFile = ''; this.completeFile = '';
        try {
          await this.control({ type: 'file-start', id: wire });
          await this.waitFor(() => this.readyFile === wire || this.fileFailures.has(wire), operation);
          if (this.fileFailures.has(wire)) continue;
          const hash = sha256.create();
          for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
            this.checkOperation(operation);
            if (this.fileFailures.has(wire)) break;
            let bytes: Uint8Array<ArrayBuffer>;
            try { bytes = new Uint8Array(await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer()); }
            catch { throw new Error('FILE_READ_FAILED'); }
            this.checkOperation(operation);
            if (this.fileFailures.has(wire)) break;
            hash.update(bytes);
            await this.frame(1, wire, bytes, this.view.mode === 'direct');
            const total = offset + bytes.length;
            if (total % (CHUNK_SIZE * 8) === 0 || total === file.size) await this.waitFor(() => (this.acknowledgements.get(wire) ?? 0) >= total || this.fileFailures.has(wire), operation);
          }
          if (this.fileFailures.has(wire)) continue;
          await this.control({ type: 'file-end', id: wire, hash: hex(hash.digest()) });
          await this.waitFor(() => this.completeFile === wire || this.fileFailures.has(wire), operation);
          if (!this.fileFailures.has(wire)) this.file(logical, { status: 'received', progress: file.size });
        } catch (error) {
          this.checkOperation(operation);
          const code = error instanceof Error ? error.message : '';
          if (['PEER_UNAVAILABLE', 'STOPPED'].includes(code) || this.socket?.readyState !== WebSocket.OPEN) throw error;
          await this.failFile(wire, error);
        }
      }
      this.finishBatch();
    } catch (error) {
      if (operation === this.operation) {
        this.interruptTransfer(message(error));
      }
    }
  };
  private retainedMemoryBytes() { return this.view.files.filter(file => file.downloadUrl && !file.recoverable).reduce((sum, file) => sum + file.size, 0); }
  accept = async (ids?: string[]) => {
    if (this.view.role !== 'receiver' || !this.view.incoming || !this.keyReady || !this.peerKeyReady) return;
    const chosen = new Set(ids ?? this.view.incomingIds);
    if ([...chosen].some(logical => !this.view.incomingIds.includes(logical))) { this.update({ error: '接收选择已变化，请重新选择。' }); return; }
    const selected = this.view.files.filter(file => chosen.has(file.id));
    const memoryBytes = this.retainedMemoryBytes() + selected.reduce((sum, file) => sum + file.size, 0);
    if (memoryBytes > MAX_FILE_SIZE) {
      const generation = this.generation, operation = this.operation, batch = this.batch;
      const current = () => generation === this.generation && operation === this.operation && batch === this.batch && this.view.incoming;
      try {
        const available = await privateStorageAvailable();
        if (!current()) return;
        if (!available) { this.update({ error: messages.MEMORY_LIMIT }); return; }
      } catch (error) { if (current()) this.update({ error: message(error) }); return; }
    }
    try {
      this.discarding = false;
      this.acceptedWireIds = new Set([...this.batchWire].filter(([, logical]) => chosen.has(logical)).map(([wire]) => wire));
      const incoming = new Set(this.view.incomingIds);
      this.update({ incoming: false, incomingIds: [], phase: 'transferring', files: this.view.files.map(row => incoming.has(row.id) && !chosen.has(row.id) ? { ...row, status: 'skipped' } : row), error: null, notice: null });
      await this.control({ type: 'accept', ids: [...this.acceptedWireIds] });
      this.finishBatch();
    } catch (error) { this.fail(error); }
  };
  reject = () => {
    if (!this.view.incoming) return;
    const incoming = new Set(this.view.incomingIds);
    this.update({ incoming: false, incomingIds: [], files: this.view.files.map(file => incoming.has(file.id) ? { ...file, status: 'rejected' } : file), notice: '已拒绝接收。' });
    void this.control({ type: 'reject' }).catch(error => this.fail(error));
  };
  cancel = () => this.cancelWithNotice('传输已取消，可以重新发送。');
  private cancelWithNotice(notice: string) {
    this.stopTransfer(notice);
    if (this.socket?.readyState === WebSocket.OPEN) void this.control({ type: 'cancel' }).catch(() => {});
  }
  private interruptTransfer(notice: string) {
    this.stopTransfer(notice, true);
    if (this.socket?.readyState === WebSocket.OPEN) void this.control({ type: 'cancel', reason: 'connection-interrupted' }).catch(() => {});
  }
  private stopTransfer(notice: string, failed = false) {
    this.operation++;
    this.discarding = true;
    for (const wire of this.batchWire.keys()) this.retire(wire);
    if (this.active) { void this.active.sink.abort(); this.active = null; }
    this.update({ phase: this.keyReady && this.peerKeyReady ? 'ready' : this.view.phase, incoming: false, incomingIds: [], notice, files: this.view.files.map(file => this.batchLogicalIds.includes(file.id) && ['pending', 'sending', 'receiving'].includes(file.status) ? { ...file, status: failed ? 'failed' : 'cancelled', ...(failed ? { error: notice } : {}) } : file) });
  }
  downloadRequested = (fileId: string) => { this.file(fileId, { status: 'download-requested' }); };
  clearReceived = async () => {
    if (this.cleaning || this.view.role !== 'receiver' || !['ready', 'closed', 'waiting-peer', 'reconnecting'].includes(this.view.phase) || this.view.incoming) return;
    const generation = this.generation;
    const operation = this.operation;
    this.cleaning = true;
    try { await this.cleanResources(); } finally { this.cleaning = false; }
    if (generation === this.generation && operation === this.operation) this.update({ files: this.view.files.filter(file => !this.completed(file)), incoming: false, incomingIds: [], notice: '已接收文件与副本已主动清除，其他结果仍保留。' });
  };
  clearHistory = async () => {
    if (this.cleaning || ['transferring', 'creating', 'joining', 'restoring'].includes(this.view.phase) || this.view.incoming) return;
    const generation = this.generation;
    const operation = this.operation;
    this.cleaning = true;
    try { await this.cleanResources(); } finally { this.cleaning = false; }
    if (generation !== this.generation || operation !== this.operation) return;
    this.selected.clear();
    this.update({ files: [], incomingIds: [], notice: '结果记录已主动清除。' });
  };
  private checkOperation(operation: number) { if (operation !== this.operation || !this.socket) throw new Error('STOPPED'); }
  private waitFor(predicate: () => boolean, operation: number, timeout = 30_000): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const check = () => {
        if (operation !== this.operation) { cleanup(); reject(new Error('STOPPED')); }
        else if (predicate()) { cleanup(); resolve(); }
      };
      const cleanup = () => { clearTimeout(timer); this.waiters.delete(check); };
      timer = setTimeout(() => { cleanup(); reject(new Error('PEER_UNAVAILABLE')); }, timeout);
      this.waiters.add(check);
      check();
    });
  }
  private fail(error: unknown) {
    if (error instanceof SupersededTransferOutput) return;
    this.stopTransfer(message(error), true);
    this.update({ error: message(error) });
  }
  private endRemote(notice: string) {
    this.stopTransfer(notice, true);
    this.disconnect(false);
    this.update({ phase: 'closed', incoming: false, notice, mode: null });
  }
  private async cleanResources() {
    const tasks = [...this.resources.values()];
    this.resources.clear();
    this.storageKeys.clear();
    await Promise.all(tasks.map(clean => clean().catch(() => {})));
  }
  private clearPeerTransport() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    const channel = this.channel; this.channel = null;
    this.pc?.close(); this.pc = null;
    if (channel) { channel.onclose = null; channel.onmessage = null; channel.onopen = null; channel.onerror = null; channel.close(); }
    this.cipher?.destroy(); this.cipher = null;
    this.keyReady = false; this.peerKeyReady = false;
    this.candidates = [];
    this.discarding = false; this.batch = ''; this.retired.clear();
    this.batchWire.clear(); this.batchLogicalIds = []; this.acceptedWireIds.clear(); this.fileFailures.clear();
    if (this.active) { void this.active.sink.abort(); this.active = null; }
    this.output = Promise.resolve();
  }
  private disconnect(release: boolean) {
    this.generation++;
    this.operation++;
    this.dialing = false;
    for (const controller of this.requests) controller.abort(new Error('STOPPED'));
    this.requests.clear();
    if (this.socketDeadline) clearTimeout(this.socketDeadline);
    this.socketDeadline = null;
    if (this.pongDeadline) clearTimeout(this.pongDeadline);
    this.pongDeadline = null;
    this.probeNotice = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.socket?.close(); this.socket = null;
    this.clearPeerTransport();
    this.input = Promise.resolve();
    if (release) void this.cleanResources();
    this.wake();
  }
  leave = () => {
    if (this.socket?.readyState === WebSocket.OPEN) this.json({ type: 'leave' });
    this.lease = null;
    this.paired = false;
    this.waitingForMember = false;
    this.pendingRestore = null;
    this.restoringFiles = false;
    this.reconnectUntil = 0;
    forgetRoom();
    syncRoomUrl(null);
    this.disconnect(true);
    this.selected.clear();
    this.update(initial());
  };
  dispose = () => {
    this.disposed = true;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('offline', this.offline);
      window.removeEventListener('online', this.online);
    }
    this.disconnect(false);
  };
}
