import { TransferEngine, type TransferView } from './engine';
import type { Lease } from './protocol';

export interface NetworkAccess {
  view: TransferView;
  lease: Lease | null;
  generation: number;
  dialing: boolean;
  keyReady: boolean;
  peerKeyReady: boolean;
  input: Promise<void>;
  output: Promise<void>;
  cipher: unknown;
  batch: string;
  batchWire: Map<string, string>;
  batchLogicalIds: string[];
  selected: Map<string, File>;
  socket: unknown;
  channel: unknown;
  active: unknown;
  control(value: Record<string, unknown>): Promise<void>;
  bindChannel(channel: RTCDataChannel): void;
  handleControl(value: Record<string, unknown>): Promise<void>;
}

export class TestSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: TestSocket[] = [];
  readyState = TestSocket.CONNECTING;
  bufferedAmount = 0;
  binaryType = 'arraybuffer';
  sent: (string | ArrayBuffer | Uint8Array)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string | URL) { TestSocket.instances.push(this); }
  open() { this.readyState = TestSocket.OPEN; this.onopen?.(); }
  event(value: object) { this.onmessage?.({ data: JSON.stringify(value) }); }
  send(value: string | ArrayBuffer | Uint8Array) { this.sent.push(value); }
  close() { this.readyState = TestSocket.CLOSED; }
  json() { return this.sent.filter((value): value is string => typeof value === 'string').map(value => JSON.parse(value)); }
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

export function networkHarness() {
  const keys = ['window', 'location', 'navigator', 'WebSocket', 'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
  const descriptors = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const originalNow = Date.now;
  let now = originalNow();
  let nextTimer = 1;
  const timers = new Map<number, { at: number; every: number; callback(): void }>();
  const set = (callback: () => void, delay = 0, every = 0) => {
    const timer = nextTimer++;
    timers.set(timer, { at: now + delay, every, callback });
    return timer;
  };
  const define = (key: typeof keys[number], value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  define('setTimeout', (callback: () => void, delay = 0) => set(callback, delay));
  define('clearTimeout', (timer: number) => timers.delete(timer));
  define('setInterval', (callback: () => void, delay = 0) => set(callback, delay, delay));
  define('clearInterval', (timer: number) => timers.delete(timer));
  Date.now = () => now;
  const events = new EventTarget();
  const location = { href: 'https://transfer.yxswy.com/', hash: '', protocol: 'https:' };
  const storage = new Map<string, string>();
  define('window', {
    location,
    sessionStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
    history: { replaceState: (_: unknown, __: unknown, url: string) => { location.href = url; location.hash = new URL(url).hash; } },
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  });
  define('location', location);
  const navigator = { onLine: true, storage: {} };
  define('navigator', navigator);
  TestSocket.instances = [];
  define('WebSocket', TestSocket);
  const requests: { path: string; init?: RequestInit }[] = [];
  const lease: Lease = { code: '12345678', role: 'sender', token: 'x'.repeat(43), expiresAt: now + 600_000 };
  let fetcher = async (path: string, _init?: RequestInit): Promise<Response> => Response.json(path === '/api/config' ? { stunUrls: [] } : { ...lease, role: path.endsWith('/join') ? 'receiver' : 'sender' });
  define('fetch', (path: string, init?: RequestInit) => { requests.push({ path, init }); return fetcher(path, init); });
  const engine = new TransferEngine();
  const access = engine as unknown as NetworkAccess;
  const flush = async () => { for (let count = 0; count < 12; count++) await Promise.resolve(); await Bun.sleep(1); };
  return {
    engine, access, requests, lease, navigator,
    get sockets() { return TestSocket.instances; },
    fetcher(value: typeof fetcher) { fetcher = value; },
    flush,
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [key, timer] = next;
        now = timer.at;
        if (timer.every) timer.at += timer.every; else timers.delete(key);
        timer.callback();
        await flush();
      }
      now = end;
      await flush();
    },
    async ready() {
      await engine.createRoom();
      const socket = TestSocket.instances.at(-1)!;
      socket.open();
      socket.event({ type: 'ready', code: lease.code, role: lease.role });
      await flush();
      return socket;
    },
    network(online: boolean) { navigator.onLine = online; events.dispatchEvent(new Event(online ? 'online' : 'offline')); },
    restore() {
      engine.dispose();
      Date.now = originalNow;
      for (const key of keys) {
        const descriptor = descriptors.get(key);
        if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

export function hangUntilAbort(_path: string, init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) reject(signal.reason);
    else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
