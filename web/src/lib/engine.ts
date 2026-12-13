import { sha256 } from '@noble/hashes/sha2.js';
import { SessionCipher } from './crypto';
import { CHUNK_SIZE, decoder, encoder, formatBytes, hex, id, MAX_FILES, MAX_FILE_SIZE, safeName, validFiles, type FileInfo, type Lease, type Role } from './protocol';
import { cleanExpiredFiles, openSink, type ReceiveSink } from './sink';
export { formatBytes };

export interface TransferFile extends FileInfo {
  progress: number;
  status: 'pending' | 'sending' | 'receiving' | 'received' | 'download-requested' | 'failed' | 'cancelled' | 'rejected';
  downloadUrl?: string;
  error?: string;
}
export interface TransferView {
  phase: 'idle' | 'creating' | 'joining' | 'waiting' | 'connecting' | 'verifying' | 'ready' | 'transferring' | 'closed' | 'error';
  role: Role | null;
  code: string;
  expiresAt: number;
  verification: string;
  verified: boolean;
  peerVerified: boolean;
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
const initial = (): TransferView => ({ phase: 'idle', role: null, code: '', expiresAt: 0, verification: '', verified: false, peerVerified: false, mode: null, files: [], incoming: false, error: null, notice: null });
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
  private config = { stunUrls: [] as string[] };

  constructor() { void cleanExpiredFiles(); }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.view;
  private update(patch: Partial<TransferView>) {
    this.view = { ...this.view, ...patch };
    for (const listener of this.listeners) listener();
    this.wake();
  }
  private wake() { for (const waiter of [...this.waiters]) waiter(); }
  private file(fileId: string, patch: Partial<TransferFile>) {
    this.update({ files: this.view.files.map(file => file.id === fileId ? { ...file, ...patch } : file) });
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
    if (['creating', 'joining', 'transferring'].includes(this.view.phase)) return;
    this.disconnect(true);
    const generation = this.generation;
    this.update({ ...initial(), phase: role === 'sender' ? 'creating' : 'joining', role, files: role === 'sender' ? this.selectedRows() : [] });
    try {
      const configResponse = await fetch('/api/config', { cache: 'no-store' });
      if (!configResponse.ok) throw new Error('SERVER_BUSY');
      this.config = await configResponse.json();
      const lease = await this.request(role === 'sender' ? '/api/rooms' : '/api/rooms/join', role === 'sender' ? {} : { code });
      if (generation !== this.generation) return;
      this.cipher = new SessionCipher();
      await this.cipher.initialize();
      if (generation !== this.generation) return;
      this.update({ code: lease.code, expiresAt: lease.expiresAt, phase: role === 'sender' ? 'waiting' : 'connecting', mode: 'connecting' });
      const url = new URL('/api/socket', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(url);
      socket.binaryType = 'arraybuffer';
      this.socket = socket;
      socket.onopen = () => { if (generation === this.generation) this.json({ type: 'authenticate', code: lease.code, role: lease.role, token: lease.token }); };
      socket.onmessage = event => {
        this.input = this.input.then(async () => { if (generation === this.generation) await this.receive(event.data); }).catch(error => { if (generation === this.generation) this.fail(error); });
      };
      socket.onerror = () => { if (generation === this.generation) this.fail(new Error('PEER_UNAVAILABLE')); };
      socket.onclose = () => {
        if (generation === this.generation && !['idle', 'closed', 'error'].includes(this.view.phase)) {
          this.endRemote('连接已断开，请重新创建或加入房间。');
        }
      };
      this.heartbeat = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) this.json({ type: 'ping' });
      }, 15_000);
    } catch (error) { if (generation === this.generation) { this.disconnect(false); this.update({ phase: 'error', role: null, code: '', error: message(error) }); } }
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
      case 'ready': break;
      case 'pong': break;
      case 'peer-connected':
        this.update({ phase: 'connecting' });
        this.json({ type: 'signal', data: { kind: 'hello', publicKey: this.cipher?.publicKey } });
        break;
      case 'signal': await this.signal(value.data); break;
      case 'manifest':
        if (this.view.role !== 'receiver' || !Array.isArray(value.files) || value.files.length > MAX_FILES || value.files.some((file: {id: string; size: number}) => !/^[a-f0-9]{32}$/.test(file.id) || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_SIZE)) throw new Error('INVALID_REQUEST');
        this.manifest = value.files;
        this.json({ type: 'manifest-ready' });
        break;
      case 'manifest-ready': this.manifestReady = true; this.wake(); break;
      case 'peer-left': this.endRemote('对方已离开房间。'); break;
      case 'error': this.fail(new Error(value.error)); break;
      default: throw new Error('INVALID_REQUEST');
    }
  }
  private async signal(data: Record<string, unknown>) {
    if (!data || typeof data !== 'object') throw new Error('INVALID_REQUEST');
    if (data.kind === 'hello') {
      if (typeof data.publicKey !== 'string' || !this.cipher || !this.view.role) throw new Error('INVALID_KEY');
      const generation = this.generation;
      const cipher = this.cipher;
      const verification = await cipher.connect(data.publicKey, this.view.code, this.view.role);
      if (generation !== this.generation || cipher !== this.cipher) { cipher.destroy(); return; }
      this.update({ verification, phase: 'verifying' });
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
    try {
      this.update({ mode });
      await this.control({ type: 'mode', mode });
      if (mode === 'relay') { this.channel?.close(); this.pc?.close(); this.channel = null; this.pc = null; }
      this.refreshReady();
    } catch (error) { if (this.socket) this.fail(error); }
  }
  private refreshReady() {
    if (this.view.verified && this.view.peerVerified && ['direct', 'relay'].includes(this.view.mode ?? '') && this.view.phase !== 'transferring') this.update({ phase: 'ready' });
  }
  confirmVerification = () => {
    if (!this.view.verification || this.view.verified) return;
    this.update({ verified: true });
    void this.control({ type: 'verified' }).then(() => this.refreshReady()).catch(error => this.fail(error));
  };
  private frame(kind: 0 | 1, fileId: string, data: Uint8Array<ArrayBuffer>, direct = false): Promise<void> {
    const generation = this.generation;
    const send = this.output.then(async () => {
      if (!this.cipher || generation !== this.generation) throw new Error('STOPPED');
      const packet = await this.cipher.encrypt(kind, fileId, data);
      if (generation !== this.generation) throw new Error('STOPPED');
      if (direct) {
        const channel = this.channel;
        if (!channel || channel.readyState !== 'open') throw new Error('PEER_UNAVAILABLE');
        while (channel.bufferedAmount > 262_144) {
          await new Promise(resolve => setTimeout(resolve, 10));
          if (generation !== this.generation || channel.readyState !== 'open') throw new Error('STOPPED');
        }
        channel.send(packet);
      } else {
        const socket = this.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('PEER_UNAVAILABLE');
        while (socket.bufferedAmount > 262_144) {
          await new Promise(resolve => setTimeout(resolve, 10));
          if (generation !== this.generation || socket.readyState !== WebSocket.OPEN) throw new Error('STOPPED');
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
    const decoded = await this.cipher.decrypt(bytes);
    if (generation !== this.generation) return;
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
      case 'verified': this.update({ peerVerified: true }); this.refreshReady(); break;
      case 'mode':
        if (this.view.role !== 'receiver' || !['direct', 'relay'].includes(value.mode as string)) throw new Error('INVALID_REQUEST');
        this.update({ mode: value.mode as 'direct' | 'relay' });
        if (value.mode === 'relay') { this.channel?.close(); this.pc?.close(); this.channel = null; this.pc = null; }
        this.refreshReady();
        break;
      case 'offer': {
        const generation = this.generation;
        const operation = this.operation;
        if (this.view.role !== 'receiver' || !this.view.verified || !this.view.peerVerified || !validFiles(value.files)) throw new Error('INVALID_REQUEST');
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
        this.active = null;
        this.file(active.info.id, { status: 'received', progress: active.info.size, downloadUrl: stored.url });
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
    if (!this.view.incoming || !this.view.verified || !this.view.peerVerified) return;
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
    this.update({ phase: this.view.verification ? 'ready' : this.view.phase, incoming: false, notice, files: this.view.files.map(file => ['pending', 'sending', 'receiving'].includes(file.status) ? { ...file, status: failed ? 'failed' : 'cancelled', ...(failed ? { error: notice } : {}) } : file) });
  }
  downloadRequested = (fileId: string) => { this.file(fileId, { status: 'download-requested' }); };
  clearReceived = async () => {
    if (this.view.role !== 'receiver' || !['ready', 'closed'].includes(this.view.phase)) return;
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
    this.update({ phase: 'closed', incoming: false, notice, mode: null, verified: false, peerVerified: false });
  }
  private async cleanResources() {
    const tasks = [...this.resources.values()];
    this.resources.clear();
    await Promise.all(tasks.map(clean => clean().catch(() => {})));
  }
  private disconnect(release: boolean) {
    this.generation++;
    this.operation++;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
    this.socket?.close(); this.socket = null;
    const channel = this.channel; this.channel = null;
    this.pc?.close(); this.pc = null;
    if (channel) { channel.onclose = null; channel.onmessage = null; channel.onopen = null; channel.onerror = null; channel.close(); }
    this.cipher?.destroy(); this.cipher = null;
    this.candidates = [];
    this.discarding = false; this.batch = ''; this.retired.clear();
    if (this.active) { void this.active.sink.abort(); this.active = null; }
    this.input = Promise.resolve(); this.output = Promise.resolve();
    if (release) void this.cleanResources();
    this.wake();
  }
  leave = () => {
    if (this.socket?.readyState === WebSocket.OPEN) this.json({ type: 'leave' });
    this.disconnect(true);
    this.update({ ...initial(), files: this.selectedRows() });
  };
  dispose = () => { this.disconnect(true); };
}
