import { base64, encoder, HEADER_SIZE, hex, type Role, unbase64 } from './protocol';

/** 每个房间连接生成独立 ECDH 密钥，短房间码不充当文件密钥。 */
export class SessionCipher {
  private pair: CryptoKeyPair | null = null;
  private write: CryptoKey | null = null;
  private read: CryptoKey | null = null;
  private counter = 0;
  private highest = 0;
  private seen = new Set<number>();
  publicKey = '';

  async initialize() {
    this.pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    this.publicKey = base64(new Uint8Array(await crypto.subtle.exportKey('raw', this.pair.publicKey)));
  }

  async connect(publicKey: string, room: string, role: Role): Promise<string> {
    if (!this.pair || this.write) throw new Error('INVALID_KEY');
    const bytes = unbase64(publicKey);
    if (bytes.length !== 65 || publicKey === this.publicKey) throw new Error('INVALID_KEY');
    const peer = await crypto.subtle.importKey('raw', bytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, this.pair.privateKey, 256);
    const root = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const keys = role === 'sender' ? [this.publicKey, publicKey] : [publicKey, this.publicKey];
    const transcript = `quick-transfer.v1:${room}:${keys.join(':')}`;
    const salt = await crypto.subtle.digest('SHA-256', encoder.encode(transcript));
    const derive = (direction: Role) => crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(`quick-transfer.file.v1:${direction}`) },
      root, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
    );
    this.write = await derive(role);
    this.read = await derive(role === 'sender' ? 'receiver' : 'sender');
    const verification = await crypto.subtle.digest('SHA-256', new Uint8Array([...new Uint8Array(shared), ...encoder.encode(transcript)]));
    new Uint8Array(shared).fill(0);
    return (new DataView(verification).getUint32(0) % 1_000_000).toString().padStart(6, '0');
  }

  async encrypt(kind: 0 | 1, fileId: string, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    if (!this.write || this.counter >= 0xffff_ffff) throw new Error('CIPHER_CLOSED');
    const header = new Uint8Array(HEADER_SIZE);
    header[0] = 1;
    header[1] = kind;
    const counter = ++this.counter;
    new DataView(header.buffer).setUint32(2, counter);
    if (kind === 1) {
      if (!/^[a-f0-9]{32}$/.test(fileId)) throw new Error('INVALID_FILE');
      for (let index = 0; index < 16; index++) header[6 + index] = Number.parseInt(fileId.slice(index * 2, index * 2 + 2), 16);
    }
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setUint32(8, counter);
    const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header }, this.write, data);
    const packet = new Uint8Array(HEADER_SIZE + body.byteLength);
    packet.set(header);
    packet.set(new Uint8Array(body), HEADER_SIZE);
    return packet;
  }

  async decrypt(packet: Uint8Array<ArrayBuffer>): Promise<{kind: number; id: string; data: Uint8Array<ArrayBuffer>} | null> {
    if (!this.read || packet.length < HEADER_SIZE + 16 || packet.length > 65_536 || packet[0] !== 1 || packet[1] > 1) throw new Error('INVALID_FRAME');
    const counter = new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint32(2);
    if (counter === 0 || this.seen.has(counter) || counter + 4096 < this.highest) throw new Error('REPLAY_FRAME');
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setUint32(8, counter);
    const body = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: packet.slice(0, HEADER_SIZE) }, this.read, packet.slice(HEADER_SIZE));
    this.seen.add(counter);
    this.highest = Math.max(this.highest, counter);
    for (const old of this.seen) if (old + 4096 < this.highest) this.seen.delete(old);
    return { kind: packet[1], id: hex(packet.slice(6, HEADER_SIZE)), data: new Uint8Array(body) };
  }

  destroy() { this.pair = null; this.write = null; this.read = null; this.seen.clear(); }
}
