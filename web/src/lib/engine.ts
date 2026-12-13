import { sha256 } from '@noble/hashes/sha2.js';
import { SessionCipher } from './crypto';
import { newDeviceName, validDeviceName } from './device-name';
import { CHUNK_SIZE, decoder, encoder, formatBytes, hex, id, MAX_FILES, MAX_FILE_SIZE, safeName, validFiles, type FileInfo, type Lease, type Role } from './protocol';
import { cleanExpiredFiles, openSink, restoreStoredFile, type ReceiveSink } from './sink';
import { forgetRoom, readRoom, writeRoom, type SavedRoom } from './session';
import { readRoomRoute, syncRoomUrl } from './room-url';
export { formatBytes };

export interface TransferFile extends FileInfo {
  progress: number;
  status: 'pending' | 'sending' | 'receiving' | 'received' | 'download-requested' | 'failed' | 'cancelled' | 'rejected' | 'reselect';
  downloadUrl?: string;
  error?: string;
  recoverable?: boolean;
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
  error: string | null;
  notice: string | null;
}
interface ActiveFile {
  info: FileInfo;
  sink: ReceiveSink;
  hash: ReturnType<typeof sha256.create>;
  bytes: number;
  sinceAck: number;
}
const initial = (): TransferView => ({ phase: 'idle', role: null, code: '', expiresAt: 0, localDeviceName: '', peerDeviceName: null, mode: null, files: [], incoming: false, error: null, notice: null });
const messages: Record<string, string> = {
  INVALID_CODE: '请输入 8 位房间码。', ROOM_NOT_FOUND: '房间不存在或已结束，请核对房间码。',
  ROOM_EXPIRED: '房间已过期，请重新创建。', ROOM_FULL: '房间已有接收方，请创建新房间。',
  RATE_LIMITED: '操作过于频繁，请稍后再试。', SERVER_BUSY: '服务正忙，请稍后重试。',
  FILE_TOO_LARGE: '单个文件不能超过 300 MB。', TOO_MANY_FILES: '每批最多选择 32 个文件。',
  PEER_UNAVAILABLE: '对方尚未连接，或已离开房间。', UNAUTHORIZED: '房间连接已失效，请重新配对。',
  FORBIDDEN: '当前页面来源未获允许，请从配置的网站地址打开。',
  INTEGRITY_ERROR: '文件校验失败，请重新发送。', SAVE_UNAVAILABLE: '无法创建接收文件，请检查浏览器存储空间。',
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
  private operation = 0;
  private generation = 0;
  private input: Promise<void> = Promise.resolve();
  private output: Promise<void> = Promise.resolve();
  private keyReady = false;
  private peerKeyReady = false;
  private accepted = false;
  private rejected = false;
  private manifestReady = false;
  private manifest: {id: string; size: number}[] = [];
  private readyFile = '';
  private completeFile = '';
  private acknowledgements = new Map<string, number>();
  private active: ActiveFile | null = null;
  private discarding = false;
  private batch = '';
  private retired = new Set<string>();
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
      if (saved.lease.role === 'sender') this.view.files = saved.files.map(file => ({ ...file, status: 'reselect', progress: 0 }));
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
  private saveRoom() {
    if (!this.lease || this.restoringFiles) return;
    writeRoom({ version: 1, lease: this.lease, localDeviceName: this.view.localDeviceName, peerDeviceName: this.view.peerDeviceName, paired: this.paired, waitingForMember: this.waitingForMember, closed: this.view.phase === 'closed', savedAt: Date.now(), interrupted: this.view.phase === 'transferring' || this.view.incoming,
      files: this.view.files.map(file => ({ id: file.id, name: file.name, size: file.size,
        status: this.view.role === 'sender' ? 'pending' : (file.downloadUrl ? (file.status === 'download-requested' ? 'download-requested' : 'received') : 'failed'),
        ...(this.storageKeys.has(file.id) ? { storageKey: this.storageKeys.get(file.id) } : {}),
      })),
    });
  }
  private sourceNotice() { return this.view.files.some(file => file.status === 'reselect') ? '房间已恢复，请重新选择要发送的文件。' : null; }
  private async restoreFiles(saved: SavedRoom) {
    const generation = this.generation;
    const files: TransferFile[] = [];
    for (const file of saved.files) {
      if (saved.lease.role === 'sender') { files.push({ ...file, progress: 0, status: 'reselect' }); continue; }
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
      files.push({ ...file, progress: 0, status: 'failed', error: '此文件未保留完整接收副本，请让对方重新发送。' });
    }
    this.restoringFiles = false;
    if (generation !== this.generation) return;
    this.update({ files, notice: saved.closed ? (files.some(file => file.downloadUrl) ? '此会话已结束，已接收文件仍可保存。' : null) : saved.lease.role === 'sender' && files.length ? '房间已恢复，请重新选择要发送的文件。' : saved.interrupted ? '刷新前的传输已中断，未完成文件需要重新发送。' : null });
  }
  clearError = () => { this.update({ error: null, notice: null }); };

  selectFiles = (files: File[]) => {
    if (this.view.role === 'receiver' || this.view.phase === 'transferring') return;
    if (files.length > MAX_FILES) { this.update({ error: messages.TOO_MANY_FILES }); return; }
    const valid = files.filter(file => file.size <= MAX_FILE_SIZE);
    if (valid.length === 0 && files.length > 0) { this.update({ error: messages.FILE_TOO_LARGE }); return; }
    this.selected.clear();
    const rows = valid.map(file => {
      const fileId = id();
      this.selected.set(fileId, file);
      return { id: fileId, name: safeName(file.name), size: file.size, progress: 0, status: 'pending' as const };
    });
    this.update({ files: rows, error: valid.length === files.length ? null : '超过 300 MB 的文件未加入，其他文件已保留。', notice: null });
  };

  private async request(path: string, body: object) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
    const value = await response.json();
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
    if (['creating', 'joining', 'restoring', 'transferring'].includes(this.view.phase)) return;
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
      const configResponse = await fetch('/api/config', { cache: 'no-store' });
      if (!configResponse.ok) throw new Error('SERVER_BUSY');
      this.config = await configResponse.json();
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
    socket.onopen = () => { if (generation === this.generation) this.json({ type: 'authenticate', code: lease.code, role: lease.role, token: lease.token }); };
    socket.onmessage = event => {
      this.input = this.input.then(async () => { if (generation === this.generation) await this.receive(event.data); }).catch(error => { if (generation === this.generation) this.fail(error); });
    };
    socket.onerror = () => { /* close 事件统一触发有上限的重连，不把临时离线当作结束房间。 */ };
    socket.onclose = () => {
      if (generation === this.generation && !['idle', 'closed'].includes(this.view.phase)) this.suspendConnection('连接暂时中断，正在恢复原房间。');
    };
    this.heartbeat = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN && this.socket === socket) this.json({ type: 'ping' });
    }, 15_000);
  }
  retryConnection = async () => {
    await this.restoration;
    if (!this.lease || this.dialing || this.view.phase === 'closed') return;
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.json({ type: 'ping' });
      this.update({ notice: '本页连接正常，正在等待对方重新连接。' });
      return;
    }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (!this.reconnectUntil) { this.reconnectUntil = Date.now() + 120_000; this.authRetryUntil = Date.now() + 5000; }
    if (Date.now() >= this.reconnectUntil) { this.endRemote('重连已超时，房间可能已经结束，请重新开始。'); return; }
    this.dialing = true;
    const generation = this.generation;
    this.update({ phase: 'restoring', error: null, incoming: false });
    try {
      const response = await fetch('/api/config', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('SERVER_BUSY');
      const config = await response.json();
      if (generation !== this.generation || !this.lease) return;
      this.config = config;
      await this.attachSocket(this.lease, generation);
    } catch { if (generation === this.generation) this.suspendConnection('连接暂时中断，正在恢复原房间。'); }
  };
  private suspendConnection(notice: string) {
    if (!this.lease || this.view.phase === 'closed') return;
    this.stopTransfer(notice, this.view.phase === 'transferring');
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
    return [...this.selected].map(([fileId, file]) => ({ id: fileId, name: safeName(file.name), size: file.size, progress: 0, status: 'pending' }));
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
        this.update({ phase: 'waiting-peer', ...(this.view.role === 'sender' && this.selected.size ? { files: this.selectedRows() } : {}) });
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
    channel.onclose = () => {
      if (channel === this.channel && generation === this.generation && this.view.mode === 'direct') {
        if (this.view.phase === 'transferring') this.cancelWithNotice('直连已中断，请重新发送。');
        if (this.view.role === 'sender') void this.chooseMode('relay');
      }
    };
    channel.onerror = () => { if (channel === this.channel && generation === this.generation && this.view.mode === 'direct') this.cancelWithNotice('直连已中断，请重新发送。'); };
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
      const obsolete = ['连接已恢复。', '对方连接暂时中断，正在等待重新连接。', '本页连接正常，正在等待对方重新连接。'];
      this.update({ phase: 'ready', notice: this.sourceNotice() ?? (obsolete.includes(this.view.notice ?? '') ? null : this.view.notice) });
    }
  }
  private frame(kind: 0 | 1, fileId: string, data: Uint8Array<ArrayBuffer>, direct = false): Promise<void> {
    const generation = this.generation;
    const cipher = this.cipher;
    const send = this.output.then(async () => {
      if (!cipher || generation !== this.generation || cipher !== this.cipher) throw new Error('STOPPED');
      const packet = await cipher.encrypt(kind, fileId, data);
      if (generation !== this.generation || cipher !== this.cipher) throw new Error('STOPPED');
      if (direct) {
        const channel = this.channel;
        if (!channel || channel.readyState !== 'open') throw new Error('PEER_UNAVAILABLE');
        while (channel.bufferedAmount > 262_144) {
          await new Promise(resolve => setTimeout(resolve, 10));
          if (generation !== this.generation || cipher !== this.cipher || channel.readyState !== 'open') throw new Error('STOPPED');
        }
        channel.send(packet);
      } else {
        const socket = this.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('PEER_UNAVAILABLE');
        while (socket.bufferedAmount > 262_144) {
          await new Promise(resolve => setTimeout(resolve, 10));
          if (generation !== this.generation || cipher !== this.cipher || socket.readyState !== WebSocket.OPEN) throw new Error('STOPPED');
        }
        socket.send(packet);
      }
    });
    this.output = send.catch(() => {});
    return send;
  }
  private control(data: Record<string, unknown>) {
    const value = ['offer', 'accept', 'reject', 'file-start', 'file-ready', 'progress', 'file-end', 'complete', 'cancel'].includes(data.type as string) ? { ...data, batch: this.batch } : data;
    return this.frame(0, '', encoder.encode(JSON.stringify(value)));
  }

  private async packet(bytes: Uint8Array<ArrayBuffer>) {
    if (!this.cipher) return;
    const generation = this.generation;
    const operation = this.operation;
    const cipher = this.cipher;
    let decoded: Awaited<ReturnType<SessionCipher['decrypt']>>;
    try { decoded = await cipher.decrypt(bytes); }
    catch (error) { if (cipher !== this.cipher || generation !== this.generation) return; throw error; }
    if (generation !== this.generation || cipher !== this.cipher) return;
    if (!decoded) return;
    if (decoded.kind === 0) { await this.handleControl(JSON.parse(decoder.decode(decoded.data))); return; }
    if (this.discarding || operation !== this.operation || this.retired.has(decoded.id)) return;
    const active = this.active;
    if (!active || active.info.id !== decoded.id || active.bytes + decoded.data.length > active.info.size) throw new Error('INTEGRITY_ERROR');
    try { await active.sink.write(decoded.data); }
    catch (error) { if (generation !== this.generation || operation !== this.operation || this.active !== active) return; throw error; }
    if (generation !== this.generation || operation !== this.operation || this.active !== active) return;
    active.hash.update(decoded.data);
    active.bytes += decoded.data.length;
    active.sinceAck += decoded.data.length;
    this.file(active.info.id, { progress: active.bytes });
    if (active.sinceAck >= CHUNK_SIZE * 8 || active.bytes === active.info.size) {
      active.sinceAck = 0;
      await this.control({ type: 'progress', id: active.info.id, bytes: active.bytes });
    }
  }
  private async handleControl(value: Record<string, unknown>) {
    if (['accept', 'reject', 'file-start', 'file-ready', 'progress', 'file-end', 'complete', 'cancel'].includes(value.type as string) && value.batch !== this.batch) return;
    if (this.discarding && ['file-start', 'file-ready', 'file-end', 'progress', 'complete', 'accept'].includes(value.type as string)) return;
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
        const generation = this.generation;
        const operation = this.operation;
        if (this.view.role !== 'receiver' || !this.keyReady || !this.peerKeyReady || !validFiles(value.files)) throw new Error('INVALID_REQUEST');
        if (this.active || this.view.phase === 'transferring' || this.view.incoming) throw new Error('INVALID_REQUEST');
        const files = value.files;
        if (typeof value.batch !== 'string' || !/^[a-f0-9]{32}$/.test(value.batch) || files.some(file => this.retired.has(file.id))) throw new Error('INVALID_REQUEST');
        if (files.length !== this.manifest.length || files.some((file, index) => file.id !== this.manifest[index].id || file.size !== this.manifest[index].size)) throw new Error('INVALID_REQUEST');
        this.batch = value.batch;
        if (this.view.files.some(file => file.downloadUrl)) {
          await this.control({ type: 'reject', reason: 'SAVE_PREVIOUS' });
          this.update({ notice: '请先保存上一批文件并选择“接收下一批”，再让对方重新发送。' });
          return;
        }
        await this.cleanResources();
        if (generation !== this.generation || operation !== this.operation) return;
        this.discarding = false;
        this.update({ files: files.map(file => ({ ...file, name: safeName(file.name), progress: 0, status: 'pending' })), incoming: true, error: null, notice: null });
        break;
      }
      case 'accept': this.accepted = true; this.wake(); break;
      case 'reject':
        this.rejected = true;
        this.update({ notice: value.reason === 'SAVE_PREVIOUS' ? '对方尚有未保存文件，请稍后重新发送。' : '对方已拒绝接收。', files: this.view.files.map(file => ({ ...file, status: 'rejected' })), phase: 'ready' });
        break;
      case 'file-start': {
        const generation = this.generation;
        const operation = this.operation;
        if (this.view.role !== 'receiver' || this.view.phase !== 'transferring' || this.active) throw new Error('INVALID_REQUEST');
        const info = this.view.files.find(file => file.id === value.id && file.status === 'pending');
        if (!info) throw new Error('INVALID_REQUEST');
        const sink = await openSink(info);
        if (generation !== this.generation || operation !== this.operation || this.discarding || this.view.phase !== 'transferring') { await sink.abort(); return; }
        this.active = { info, sink, hash: sha256.create(), bytes: 0, sinceAck: 0 };
        this.file(info.id, { status: 'receiving' });
        await this.control({ type: 'file-ready', id: info.id });
        break;
      }
      case 'file-ready': this.readyFile = String(value.id); this.wake(); break;
      case 'progress': {
        const file = this.view.files.find(file => file.id === value.id);
        if (this.view.role !== 'sender' || !file || !Number.isSafeInteger(value.bytes) || (value.bytes as number) < 0 || (value.bytes as number) > file.size) throw new Error('INVALID_REQUEST');
        this.acknowledgements.set(file.id, value.bytes as number);
        this.file(file.id, { progress: value.bytes as number });
        break;
      }
      case 'file-end': {
        const generation = this.generation;
        const operation = this.operation;
        const active = this.active;
        if (!active || value.id !== active.info.id || active.bytes !== active.info.size || hex(active.hash.digest()) !== value.hash) throw new Error('INTEGRITY_ERROR');
        let stored: Awaited<ReturnType<ReceiveSink['finish']>>;
        try { stored = await active.sink.finish(); }
        catch (error) { if (generation !== this.generation || operation !== this.operation || this.active !== active) return; throw error; }
        if (generation !== this.generation || operation !== this.operation || this.active !== active) { await stored.dispose(); return; }
        this.resources.set(active.info.id, stored.dispose);
        if (stored.storageKey) this.storageKeys.set(active.info.id, stored.storageKey);
        this.active = null;
        this.file(active.info.id, { status: 'received', progress: active.info.size, downloadUrl: stored.url, recoverable: Boolean(stored.storageKey) });
        await this.control({ type: 'complete', id: active.info.id });
        if (this.view.files.every(file => file.status === 'received' || file.status === 'download-requested')) this.update({ phase: 'ready', notice: '文件已接收，请保存到设备。' });
        break;
      }
      case 'complete': this.completeFile = String(value.id); this.wake(); break;
      case 'cancel': this.stopTransfer('传输已取消。'); break;
      default: throw new Error('INVALID_REQUEST');
    }
  }

  send = async () => {
    if (this.view.role !== 'sender' || this.view.phase !== 'ready') return;
    if (this.selected.size === 0) { this.update({ error: '请先选择文件。' }); return; }
    const operation = ++this.operation;
    this.batch = id();
    this.discarding = false;
    this.selected = new Map([...this.selected.values()].map(file => [id(), file]));
    this.accepted = false; this.rejected = false; this.manifestReady = false;
    this.readyFile = ''; this.completeFile = ''; this.acknowledgements.clear();
    this.update({ phase: 'transferring', files: this.selectedRows(), error: null, notice: '等待对方接收。' });
    try {
      this.json({ type: 'manifest', files: this.view.files.map(({ id, size }) => ({ id, size })) });
      await this.waitFor(() => this.manifestReady, operation);
      await this.control({ type: 'offer', files: this.view.files.map(({ id, name, size }) => ({ id, name, size })) });
      await this.waitFor(() => this.accepted || this.rejected, operation, 120_000);
      if (this.rejected) return;
      this.update({ notice: null });
      for (const [fileId, file] of this.selected) {
        this.checkOperation(operation);
        this.file(fileId, { status: 'sending' });
        this.readyFile = ''; this.completeFile = '';
        await this.control({ type: 'file-start', id: fileId });
        await this.waitFor(() => this.readyFile === fileId, operation);
        const hash = sha256.create();
        for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
          this.checkOperation(operation);
          const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer());
          hash.update(bytes);
          await this.frame(1, fileId, bytes, this.view.mode === 'direct');
          const total = offset + bytes.length;
          if (total % (CHUNK_SIZE * 8) === 0 || total === file.size) await this.waitFor(() => (this.acknowledgements.get(fileId) ?? 0) >= total, operation);
        }
        await this.control({ type: 'file-end', id: fileId, hash: hex(hash.digest()) });
        await this.waitFor(() => this.completeFile === fileId, operation);
        this.file(fileId, { status: 'received', progress: file.size });
      }
      this.update({ phase: 'ready', notice: '对方已接收全部文件。' });
    } catch (error) {
      if (operation === this.operation) {
        this.stopTransfer(message(error), true);
        void this.control({ type: 'cancel' }).catch(() => {});
      }
    }
  };
  accept = async () => {
    if (!this.view.incoming || !this.keyReady || !this.peerKeyReady) return;
    if (typeof navigator.storage?.getDirectory !== 'function' && this.view.files.reduce((sum, file) => sum + file.size, 0) > MAX_FILE_SIZE) {
      this.update({ error: '此浏览器使用内存接收，请将每批总量控制在 300 MB 内，或使用支持浏览器文件存储的浏览器。' });
      return;
    }
    try {
      this.discarding = false;
      this.update({ incoming: false, phase: 'transferring', error: null, notice: null });
      await this.control({ type: 'accept' });
    } catch (error) { this.fail(error); }
  };
  reject = () => {
    if (!this.view.incoming) return;
    this.update({ incoming: false, files: this.view.files.map(file => ({ ...file, status: 'rejected' })), notice: '已拒绝接收。' });
    void this.control({ type: 'reject' }).catch(error => this.fail(error));
  };
  cancel = () => this.cancelWithNotice('传输已取消，可以重新发送。');
  private cancelWithNotice(notice: string) {
    this.stopTransfer(notice);
    if (this.socket?.readyState === WebSocket.OPEN) void this.control({ type: 'cancel' }).catch(() => {});
  }
  private stopTransfer(notice: string, failed = false) {
    this.operation++;
    this.discarding = true;
    for (const file of this.view.files) this.retired.add(file.id);
    while (this.retired.size > 1024) this.retired.delete(this.retired.values().next().value!);
    if (this.active) { void this.active.sink.abort(); this.active = null; }
    this.update({ phase: this.keyReady && this.peerKeyReady ? 'ready' : this.view.phase, incoming: false, notice, files: this.view.files.map(file => ['pending', 'sending', 'receiving'].includes(file.status) ? { ...file, status: failed ? 'failed' : 'cancelled', ...(failed ? { error: notice } : {}) } : file) });
  }
  downloadRequested = (fileId: string) => { this.file(fileId, { status: 'download-requested' }); };
  clearReceived = async () => {
    if (this.view.role !== 'receiver' || !['ready', 'closed', 'waiting-peer', 'reconnecting'].includes(this.view.phase)) return;
    const generation = this.generation;
    const operation = this.operation;
    await this.cleanResources();
    if (generation === this.generation && operation === this.operation) this.update({ files: [], incoming: false, notice: '接收记录已清除，可以让对方发送下一批。' });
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
    this.stopTransfer(message(error), true);
    this.update({ error: message(error) });
  }
  private endRemote(notice: string) {
    this.stopTransfer(notice);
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
    if (this.active) { void this.active.sink.abort(); this.active = null; }
    this.output = Promise.resolve();
  }
  private disconnect(release: boolean) {
    this.generation++;
    this.operation++;
    this.dialing = false;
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
    this.update({ ...initial(), files: this.selectedRows() });
  };
  dispose = () => { this.disconnect(false); };
}
