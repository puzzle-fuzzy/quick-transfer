import { afterEach, describe, expect, mock, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import { TransferEngine, type TransferView } from "./engine";
import { hex } from "./protocol";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

interface TestAccess {
  view: TransferView;
  batch: string;
  active: unknown;
  keyReady: boolean;
  peerKeyReady: boolean;
  batchWire: Map<string, string>;
  batchLogicalIds: string[];
  acceptedWireIds: Set<string>;
  cipher: unknown;
  control: (value: object) => Promise<void>;
  handleControl(value: Record<string, unknown>): Promise<void>;
  packet(value: Uint8Array<ArrayBuffer>): Promise<void>;
}

const id = "a".repeat(32);
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const engines: TransferEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.dispose();
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
});

function receiver(size = 0) {
  const engine = new TransferEngine();
  engines.push(engine);
  const access = engine as unknown as TestAccess;
  access.batch = "b".repeat(32);
  access.keyReady = true; access.peerKeyReady = true;
  access.batchWire = new Map([[id, id]]);
  access.batchLogicalIds = [id];
  access.acceptedWireIds = new Set([id]);
  access.view = {
    ...engine.getSnapshot(), phase: "transferring", role: "receiver", code: "12345678",
    mode: "relay",
    files: [{ id, name: "pending.bin", size, progress: 0, status: "pending" }],
  };
  access.control = mock(async () => {});
  return { engine, access };
}

describe("接收端异步操作与取消的竞态", () => {
  for (const action of ["cancel", "leave"] as const) {
    test(`创建接收文件尚未完成时${action}，迟到writer会撤销且不会恢复接收状态`, async () => {
      const { engine, access } = receiver();
      const estimate = deferred<StorageEstimate>();
      const entered = deferred<void>();
      const abort = mock(async () => {});
      const remove = mock(async () => {});
      const writer = { abort, close: async () => {}, write: async () => {} };
      const directory = {
        getFileHandle: async () => ({ createWritable: async () => writer }),
        removeEntry: remove,
      };
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { storage: {
          estimate: () => { entered.resolve(); return estimate.promise; },
          getDirectory: async () => ({ getDirectoryHandle: async () => directory }),
        } },
      });
      const opening = access.handleControl({ type: "file-start", id, batch: access.batch });
      await entered.promise;
      engine[action]();
      estimate.resolve({ usage: 0, quota: 1_000_000_000 });
      await opening;
      expect(abort).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(access.active).toBeNull();
      expect(engine.getSnapshot().files.every((file) => file.status !== "receiving")).toBe(true);
      expect(access.control).not.toHaveBeenCalled();
    });
  }

  test("文件提交尚未完成时取消，迟到URL会释放并且不发布为已接收", async () => {
    const { engine, access } = receiver();
    const finish = deferred<{ url: string; dispose(): Promise<void> }>();
    const entered = deferred<void>();
    const dispose = mock(async () => {});
    const abort = mock(async () => {});
    access.view.files[0].status = "receiving";
    access.active = {
      info: access.view.files[0], logicalId: id, hash: sha256.create(), bytes: 0, sinceAck: 0,
      sink: { write: async () => {}, abort, finish: () => { entered.resolve(); return finish.promise; } },
    };
    const finishing = access.handleControl({ type: "file-end", id, batch: access.batch, hash: hex(sha256(new Uint8Array(0))) });
    await entered.promise;
    engine.cancel();
    finish.resolve({ url: "blob:stale-completion", dispose });
    await finishing;
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(engine.getSnapshot().files[0].status).toBe("cancelled");
    expect(engine.getSnapshot().files[0].downloadUrl).toBeUndefined();
    expect(access.control).not.toHaveBeenCalled();
  });

  test("分片写入尚未完成时取消，迟到结果不会回写进度或发送确认", async () => {
    const { engine, access } = receiver(2);
    const write = deferred<void>();
    const entered = deferred<void>();
    access.view.files[0].status = "receiving";
    access.active = {
      info: access.view.files[0], logicalId: id, hash: sha256.create(), bytes: 0, sinceAck: 0,
      sink: { write: () => { entered.resolve(); return write.promise; }, abort: async () => {}, finish: async () => ({ url: "blob:x", dispose: async () => {} }) },
    };
    access.cipher = { decrypt: async () => ({ kind: 1, id, data: new Uint8Array([1, 2]) }), destroy: () => {} };
    const writing = access.packet(new Uint8Array(0));
    await entered.promise;
    engine.cancel();
    write.resolve();
    await writing;
    expect(engine.getSnapshot().files[0].status).toBe("cancelled");
    expect(engine.getSnapshot().files[0].progress).toBe(0);
    expect(access.control).not.toHaveBeenCalled();
  });
});
