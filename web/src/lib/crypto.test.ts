import { describe, expect, test } from "bun:test";
import { SessionCipher } from "./crypto";
import { encoder } from "./protocol";

async function pair(senderRoom = "12345678", receiverRoom = senderRoom) {
  const sender = new SessionCipher();
  const receiver = new SessionCipher();
  await Promise.all([sender.initialize(), receiver.initialize()]);
  const [senderCode, receiverCode] = await Promise.all([
    sender.connect(receiver.publicKey, senderRoom, "sender"),
    receiver.connect(sender.publicKey, receiverRoom, "receiver"),
  ]);
  return { sender, receiver, senderCode, receiverCode };
}

describe("房间会话加密与身份核对", () => {
  test("两端独立协商出相同六位校验码，文件和回复都能被对端解密", async () => {
    const { sender, receiver, senderCode, receiverCode } = await pair();
    expect(senderCode).toMatch(/^\d{6}$/);
    expect(receiverCode).toBe(senderCode);
    const payload = encoder.encode("文件内容与房间码不同，零字节也需要完整性校验。");
    const id = "a".repeat(32);
    const packet = await sender.encrypt(1, id, payload);
    expect(Buffer.from(packet).includes(Buffer.from(payload))).toBe(false);
    expect(await receiver.decrypt(packet)).toEqual({ kind: 1, id, data: payload });
    const reply = encoder.encode('{"type":"received"}');
    expect((await sender.decrypt(await receiver.encrypt(0, "", reply)))?.data).toEqual(reply);
  });

  test("房间不同、密文篡改和头部文件标识篡改都不能通过校验", async () => {
    const mismatch = await pair("12345678", "87654321");
    await expect(mismatch.receiver.decrypt(await mismatch.sender.encrypt(1, "b".repeat(32), encoder.encode("private")))).rejects.toThrow();
    for (const offset of [7, 24]) {
      const { sender, receiver } = await pair();
      const packet = await sender.encrypt(1, "c".repeat(32), encoder.encode("authenticated data"));
      packet[offset] ^= 1;
      await expect(receiver.decrypt(packet)).rejects.toThrow();
    }
  });

  test("重复帧被拒绝，同一方向密文不能由发送者自己解密", async () => {
    const { sender, receiver } = await pair();
    const packet = await sender.encrypt(1, "d".repeat(32), new Uint8Array(0));
    expect((await receiver.decrypt(packet))?.data.length).toBe(0);
    await expect(receiver.decrypt(packet)).rejects.toThrow("REPLAY_FRAME");
    await expect(sender.decrypt(packet)).rejects.toThrow();
  });

  test("拒绝自连、无效公钥与销毁后继续发送", async () => {
    const sender = new SessionCipher();
    await sender.initialize();
    await expect(sender.connect(sender.publicKey, "12345678", "sender")).rejects.toThrow("INVALID_KEY");
    await expect(sender.connect("not a public key", "12345678", "sender")).rejects.toThrow();
    const paired = await pair();
    paired.sender.destroy();
    await expect(paired.sender.encrypt(1, "e".repeat(32), encoder.encode("x"))).rejects.toThrow("CIPHER_CLOSED");
  });
});
