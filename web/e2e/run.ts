import { chromium, expect as playwrightExpect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, truncateSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const expect = playwrightExpect.configure({ timeout: 15_000 });
const artifactDirectory = join(root, ".artifacts", "e2e", new Date().toISOString().replaceAll(":", "-"));
mkdirSync(artifactDirectory, { recursive: true });
const apiPort = Number(process.env.QUICK_TRANSFER_E2E_API_PORT ?? "18787");
const webPort = Number(process.env.QUICK_TRANSFER_E2E_WEB_PORT ?? "15173");
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const baseUrl = process.env.QUICK_TRANSFER_E2E_URL ?? `http://127.0.0.1:${webPort}`;
if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname)) {
  throw new Error("端到端验收只能连接本机隔离服务");
}

const results: { name: string; seconds: number }[] = [];
const browserErrors: string[] = [];
const children: ChildProcess[] = [];
let browser: Browser | undefined;

function start(command: string, args: string[], name: string, env: Record<string, string | undefined> = {}) {
  const log = join(artifactDirectory, `${name}.log`);
  const descriptor = openSync(log, "w");
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", descriptor, descriptor],
  });
  closeSync(descriptor);
  children.push(child);
  return { child, log };
}

async function finished(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    if (child.exitCode !== 0) throw new Error(`命令退出码：${child.exitCode}`);
    return;
  }
  await new Promise<void>((success, failure) => {
    child.once("error", failure);
    child.once("exit", (code) => code === 0 ? success() : failure(new Error(`命令退出码：${code}`)));
  });
}

async function ready(url: string, child: ChildProcess, log: string) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(readFileSync(log, "utf8").slice(-4_000));
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(1_000) })).ok) return;
    } catch { /* 进程初始化时尚未开始监听。 */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`本机服务未就绪：${url}`);
}

async function check(name: string, work: () => Promise<void>) {
  if (process.env.QUICK_TRANSFER_E2E_UI_REVIEW && !['电脑与手机首屏布局及键盘入口', '自动握手后直连多文件部分接收，未选择文件不传输', '逐文件失败保留成功结果，单项重试和新批次可与旧文件共存'].includes(name)) return;
  if (process.env.QUICK_TRANSFER_E2E_FILTER && !name.includes(process.env.QUICK_TRANSFER_E2E_FILTER)) return;
  const started = performance.now();
  await work();
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  results.push({ name, seconds });
  console.log(`通过：${name}（${seconds}s）`);
}

async function context(forceRelay = false, mobile = false): Promise<BrowserContext> {
  if (!browser) throw new Error("测试浏览器尚未启动");
  const value = await browser.newContext({
    acceptDownloads: true,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
    serviceWorkers: "block",
  });
  if (forceRelay) {
    await value.addInitScript(() => {
      Object.defineProperty(window, "RTCPeerConnection", {
        configurable: true,
        value: class { constructor() { throw new Error("E2E 强制测试中转路径"); } },
      });
    });
  }
  value.on("page", (page) => page.on("pageerror", (error) => browserErrors.push(error.message)));
  return value;
}

const samples = [
  { name: "中文 文件.txt", mimeType: "text/plain", buffer: Buffer.from("两个网页之间的真实传输。\n".repeat(200)) },
  { name: "empty.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(0) },
  { name: "binary.dat", mimeType: "application/octet-stream", buffer: Buffer.from(Array.from({ length: 181_327 }, (_, index) => (index * 31 + 7) % 256)) },
];

function digest(bytes: Uint8Array) { return createHash("sha256").update(bytes).digest("hex"); }

async function assertNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    viewport: window.innerWidth,
    content: document.documentElement.scrollWidth,
  }));
  expect(dimensions.content).toBeLessThanOrEqual(dimensions.viewport + 1);
}

async function screenshot(page: Page, name: string) {
  if (process.env.QUICK_TRANSFER_E2E_UI_REVIEW) {
    const original = page.viewportSize();
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(page.locator('header.site-header')).toHaveCount(1);
      await expect(page.locator('main.workspace')).toHaveCount(1);
      const scrolling = await page.evaluate(async () => {
        const expected = Math.min(120, Math.max(0, document.documentElement.scrollHeight - innerHeight));
        scrollTo(0, expected);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const actual = scrollY;
        scrollTo(0, 0);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { expected, actual };
      });
      expect(Math.abs(scrolling.actual - scrolling.expected)).toBeLessThanOrEqual(1);
      await assertNoHorizontalOverflow(page);
      await page.screenshot({ path: join(artifactDirectory, `${name}-${width}.png`), fullPage: true, style: '[data-testid="room-code-display"] { visibility: hidden !important; }' });
      if (width === 390) await page.screenshot({ path: join(artifactDirectory, `${name}-${width}-viewport.png`), style: '[data-testid="room-code-display"] { visibility: hidden !important; }' });
    }
    if (original) await page.setViewportSize(original);
    return;
  }
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: join(artifactDirectory, `${name}.png`), fullPage: true });
}

async function pair(forceRelay = false, mobileReceiver = false, files: string[] | typeof samples = samples, slowReceiver = false, linkEntry = false, failReceiverFile = 0) {
  const senderContext = await context(forceRelay);
  const receiverContext = await context(forceRelay, mobileReceiver);
  if (slowReceiver) {
    // 仅验收时延迟浏览器写入，确保刷新发生在传输中而非完成之后。
    await receiverContext.addInitScript(() => {
      const prototype = globalThis.FileSystemWritableFileStream?.prototype;
      if (!prototype) return;
      const write = prototype.write;
      prototype.write = async function(data) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return write.call(this, data);
      };
    });
  }
  if (failReceiverFile) {
    // 只让指定接收文件的一次真实OPFS写入失败，验证业务级逐项恢复而非伪造引擎状态。
    await receiverContext.addInitScript((fileIndex) => {
      const filePrototype = globalThis.FileSystemFileHandle?.prototype;
      const streamPrototype = globalThis.FileSystemWritableFileStream?.prototype;
      if (!filePrototype || !streamPrototype) return;
      const open = filePrototype.createWritable;
      const write = streamPrototype.write;
      let opened = 0;
      let failed = false;
      let target: FileSystemWritableFileStream | null = null;
      (window as unknown as { __opfsFailureCount: number }).__opfsFailureCount = 0;
      filePrototype.createWritable = async function(options) {
        const stream = await open.call(this, options);
        if (++opened === fileIndex) target = stream;
        return stream;
      };
      streamPrototype.write = async function(data) {
        if (this === target && !failed) {
          failed = true;
          (window as unknown as { __opfsFailureCount: number }).__opfsFailureCount++;
          throw new DOMException("E2E only: one file cannot be written", "QuotaExceededError");
        }
        return write.call(this, data);
      };
    }, failReceiverFile);
  }
  const sender = await senderContext.newPage();
  const receiver = await receiverContext.newPage();
  await Promise.all([sender.goto(baseUrl), receiver.goto(baseUrl)]);
  if (slowReceiver) expect(await receiver.evaluate(() => typeof globalThis.FileSystemWritableFileStream?.prototype?.write === "function")).toBe(true);
  await sender.getByTestId("file-input").setInputFiles(files);
  await sender.getByTestId("create-room").click();
  const code = sender.getByTestId("room-code-display");
  await expect(code).toHaveText(/\d{8}/);
  const roomCode = (await code.innerText()).replaceAll(/\s/g, "");
  const address = new URL(`/#/room/${roomCode}`, baseUrl).href;
  await expect(sender).toHaveURL(address);
  if (linkEntry) {
    await senderContext.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseUrl });
    await sender.getByTestId("copy-room-link").click();
    expect(await sender.evaluate(() => navigator.clipboard.readText())).toBe(address);
    await receiver.goto(address);
  } else {
    await receiver.getByTestId("room-code").fill(roomCode);
    await receiver.getByTestId("join-room").click();
  }
  await verifyAgain(sender, receiver);
  await expect(receiver).toHaveURL(address);
  if (linkEntry) {
    await expect(receiver.getByRole("heading", { name: "接收文件", exact: true })).toBeVisible();
    await expect(receiver.getByTestId("file-input")).toHaveCount(0);
  }
  await screenshot(receiver, `${forceRelay ? "relay" : "direct"}-connected${mobileReceiver ? "-mobile" : ""}`);
  await expect(sender.getByTestId("send-files")).toBeEnabled({ timeout: 20_000 });
  await expect(sender.getByTestId("connection-mode")).toHaveText(forceRelay ? "加密中转" : "直连");
  await expect(receiver.getByTestId("connection-mode")).toHaveText(forceRelay ? "加密中转" : "直连");
  return { sender, receiver, senderContext, receiverContext };
}

async function reloadRoom(page: Page) {
  const handleDialog = async (dialog: import("@playwright/test").Dialog) => {
    if (dialog.type() === "beforeunload") await dialog.accept();
    else await dialog.dismiss();
  };
  page.on("dialog", handleDialog);
  try { await page.reload(); }
  finally { page.off("dialog", handleDialog); }
}

async function reselectSourceFiles(page: Page, files: string[] | typeof samples) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId("reselect-files").click();
  await (await chooser).setFiles(files);
}

async function verifyAgain(sender: Page, receiver: Page) {
  await expect(sender.getByTestId("local-device-name")).toHaveText(/\S+/);
  await expect(receiver.getByTestId("local-device-name")).toHaveText(/\S+/);
  const senderName = await sender.getByTestId("local-device-name").innerText();
  const receiverName = await receiver.getByTestId("local-device-name").innerText();
  await expect(sender.getByTestId("peer-device-name")).toHaveText(receiverName, { timeout: 20_000 });
  await expect(receiver.getByTestId("peer-device-name")).toHaveText(senderName, { timeout: 20_000 });
  for (const page of [sender, receiver]) {
    await expect(page.getByText("可以传输文件", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("confirm-peer")).toHaveCount(0);
    await expect(page.getByTestId("verification-code")).toHaveCount(0);
    await expect(page.getByText(/核对两端校验码|重新核对/)).toHaveCount(0);
  }
}

async function saveAndCheck(page: Page, name: string, expected: Buffer, target: string) {
  const link = page.locator(`a[download=${JSON.stringify(name)}]`);
  await expect(link).toBeVisible({ timeout: 45_000 });
  const downloadEvent = page.waitForEvent("download");
  await link.click();
  const download = await downloadEvent;
  const path = join(artifactDirectory, target);
  await download.saveAs(path);
  expect(await download.failure()).toBeNull();
  expect(digest(readFileSync(path))).toBe(digest(expected));
}

function fileRow(page: Page, name: string) {
  return page.locator(`[data-file-name=${JSON.stringify(name)}]`);
}

async function logicalFileId(page: Page, name: string) {
  const value = await fileRow(page, name).getAttribute("data-testid");
  expect(value).toMatch(/^file-row-[a-f0-9]{32}$/);
  return value!.slice("file-row-".length);
}

async function leaveRoom(page: Page, hasReceivedFiles = false) {
  await page.getByTestId("leave-room").click();
  if (hasReceivedFiles) await page.getByTestId("confirm-leave-room").click();
  await expect(page.getByTestId("create-room")).toBeVisible();
  await expect(page).toHaveURL(new URL("/", baseUrl).href);
}

async function expectOldIdentityDenied(page: Page, lease: { code: string; role: string; token: string }) {
  // 测试凭据仅存在脚本内存，不写报告或错误快照。
  const result = await page.evaluate((identity) => new Promise<string>((resolve) => {
    const endpoint = new URL("/api/socket", location.href);
    endpoint.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(endpoint);
    const timer = setTimeout(() => { socket.close(); resolve("TIMEOUT"); }, 5000);
    socket.onopen = () => socket.send(JSON.stringify({ type: "authenticate", code: identity.code, role: identity.role, token: identity.token }));
    socket.onmessage = (event) => {
      const value = JSON.parse(event.data);
      clearTimeout(timer);
      socket.close();
      resolve(value.type === "error" ? value.error : value.type);
    };
    socket.onerror = () => { clearTimeout(timer); socket.close(); resolve("SOCKET_ERROR"); };
  }), lease);
  expect(result).toBe("UNAUTHORIZED");
}

async function memberLease(page: Page): Promise<{ code: string; role: string; token: string }> {
  return page.evaluate(() => JSON.parse(sessionStorage.getItem("quick-transfer.room.v1")!).lease);
}

async function replaceMembers(sender: Page, receiver: Page, address: string, oldSender: { code: string; role: string; token: string }, oldSenderName: string) {
  const replacementSenderContext = await context(true);
  const replacementReceiverContext = await context(true, true);
  const replacementSender = await replacementSenderContext.newPage();
  const replacementReceiver = await replacementReceiverContext.newPage();
  const roomCode = new URL(address).hash.slice("#/room/".length);
  try {
    await expect(receiver.getByTestId("peer-device-name")).toHaveText("等待对方加入");
    // 创建者离开后，下一位补发送槽；创建并不授予永久房主身份。
    await replacementSender.goto(address);
    await expect(replacementSender.getByTestId("room-code-display")).toHaveText(roomCode);
    await expect(replacementSender.getByRole("heading", { name: "发送文件", exact: true })).toBeVisible();
    await expect(replacementSender.getByTestId("file-input")).toHaveCount(1);
    await expectOldIdentityDenied(sender, oldSender);
    await verifyAgain(replacementSender, receiver);
    await expect(fileRow(receiver, samples[0].name)).toContainText(oldSenderName);
    await receiver.getByTestId("clear-received").click();
    await receiver.getByTestId("confirm-clear-received").click();
    await expect(receiver.locator("a[download]")).toHaveCount(0);
    await replacementSender.getByTestId("file-input").setInputFiles([samples[0]]);
    await replacementSender.getByTestId("send-files").click();
    await receiver.getByTestId("accept-transfer").click();
    await saveAndCheck(receiver, samples[0].name, samples[0].buffer, "after-creator-left.txt");
    await screenshot(receiver, "member-replacement-sender-mobile");

    const oldReceiver = await memberLease(receiver);
    await leaveRoom(receiver, true);
    await expect(replacementSender.getByTestId("room-code-display")).toHaveText(roomCode);
    await expect(replacementSender.getByTestId("peer-device-name")).toHaveText("等待对方加入");
    await expect(replacementSender.getByText("房间已结束", { exact: true })).toHaveCount(0);
    // 接收者离开也只释放自身槽位，下一位接收者可以继续使用同一个房间。
    await replacementReceiver.goto(address);
    await expect(replacementReceiver.getByTestId("room-code-display")).toHaveText(roomCode);
    await expect(replacementReceiver.getByRole("heading", { name: "接收文件", exact: true })).toBeVisible();
    await expectOldIdentityDenied(receiver, oldReceiver);
    await verifyAgain(replacementSender, replacementReceiver);
    // 旧成功项不应自动重发给新成员，显式重新选择代表一份新的发送请求。
    await replacementSender.getByTestId("file-input").setInputFiles([samples[0]]);
    await expect(replacementSender.getByTestId("send-files")).toBeEnabled();
    await replacementSender.getByTestId("send-files").click();
    await replacementReceiver.getByTestId("accept-transfer").click();
    await saveAndCheck(replacementReceiver, samples[0].name, samples[0].buffer, "after-receiver-left.txt");
    await leaveRoom(replacementSender);
    await expect(replacementReceiver.getByTestId("room-code-display")).toHaveText(roomCode);
    await expect(replacementReceiver.locator("a[download]")).toHaveCount(1);
    await leaveRoom(replacementReceiver, true);
    const emptyRoom = await receiver.request.post(`${baseUrl}/api/rooms/join`, {
      headers: { Origin: baseUrl }, data: { code: roomCode },
    });
    expect([404, 410]).toContain(emptyRoom.status());
  } finally {
    await replacementSenderContext.close();
    await replacementReceiverContext.close();
  }
}

async function transfer(forceRelay: boolean, mobileReceiver: boolean) {
  const linkEntry = forceRelay && mobileReceiver;
  const paired = await pair(forceRelay, mobileReceiver, samples, false, linkEntry);
  const { sender, receiver } = paired;
  const receivedSamples = forceRelay ? samples : samples.slice(0, 2);
  try {
    await sender.getByTestId("send-files").click();
    await expect(receiver.getByTestId("accept-transfer")).toBeVisible({ timeout: 15_000 });
    await screenshot(receiver, `${forceRelay ? "relay" : "direct"}-offer${mobileReceiver ? "-mobile" : ""}`);
    let skippedId: string | null = null;
    if (!forceRelay) {
      await receiver.setViewportSize({ width: 390, height: 844 });
      const omitted = receiver.locator(`[data-file-name=${JSON.stringify(samples[2].name)}]`);
      skippedId = (await omitted.getAttribute("data-testid"))!.slice("file-row-".length);
      await receiver.getByTestId("select-all-files").uncheck();
      await expect(receiver.getByTestId("accept-transfer")).toBeDisabled();
      await expect(receiver.getByRole("progressbar")).toHaveCount(0);
      for (const sample of receivedSamples) await receiver.getByTestId(`file-select-${await logicalFileId(receiver, sample.name)}`).check();
      await expect(receiver.getByTestId(`file-select-${skippedId}`)).not.toBeChecked();
      await expect(receiver.getByTestId("accept-transfer")).toContainText("2");
      await expect(receiver.getByTestId("receive-selection-summary")).toHaveText('已选 2 / 3 个');
      await expect(receiver.getByTestId("accept-transfer")).toHaveText(/接收 2 个文件.*(?:KB|MB| B)/);
      await paired.receiverContext.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseUrl });
      await receiver.setViewportSize({ width: 320, height: 844 });
      await receiver.getByRole("button", { name: "复制房间码", exact: true }).click();
      await expect(receiver.getByRole("button", { name: "已复制房间码", exact: true })).toBeVisible();
      await screenshot(receiver, "active-room-320-copied");
      await receiver.setViewportSize({ width: 390, height: 844 });
      await screenshot(receiver, "active-room-390-copied");
      await screenshot(receiver, "partial-selection-offer-mobile");
    }
    await receiver.getByTestId("accept-transfer").click();
    await expect(receiver.locator("a[download]")).toHaveCount(receivedSamples.length, { timeout: 45_000 });
    await expect(receiver.getByText("已接收", { exact: true }).first()).toBeVisible();
    if (skippedId) {
      await expect(receiver.getByTestId('transfer-summary')).toContainText('未选择 1');
      for (const page of [sender, receiver]) await expect(page.getByTestId(`file-row-${skippedId}`)).toContainText("未选择");
      await expect(receiver.locator(`a[download=${JSON.stringify(samples[2].name)}]`)).toHaveCount(0);
      const storedNames = await receiver.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle("quick-transfer");
        const names: string[] = [];
        for await (const [name] of directory as unknown as AsyncIterable<[string, FileSystemHandle]>) names.push(name);
        return names;
      });
      expect(storedNames.some(name => name.includes(skippedId!))).toBe(false);
      await screenshot(receiver, "partial-selection-two-of-three");
    }
    if (linkEntry) {
      const originalCode = (await receiver.getByTestId("room-code-display").innerText()).replaceAll(/\s/g, "");
      const originalAddress = new URL(`/#/room/${originalCode}`, baseUrl).href;
      const otherCode = originalCode === "87654321" ? "12345678" : "87654321";
      const otherAddress = new URL(`/#/room/${otherCode}`, baseUrl).href;
      await receiver.evaluate((hash) => { location.hash = hash; }, `/room/${otherCode}`);
      await expect(receiver).toHaveURL(originalAddress);
      await expect(receiver.getByTestId("room-navigation-note")).toContainText("当前仍在房间");
      const newTabLink = receiver.getByTestId("open-room-link");
      await expect(newTabLink).toHaveAttribute("href", otherAddress);
      await expect(newTabLink).toHaveAttribute("target", "_blank");
      await expect(newTabLink).toHaveAttribute("rel", /noopener/);
      await expect(receiver.locator("a[download]")).toHaveCount(samples.length);
      await receiver.getByRole("button", { name: "关闭房间导航提示", exact: true }).click();
      await receiver.evaluate(() => { location.hash = ""; });
      await expect(receiver).toHaveURL(originalAddress);
      await expect(receiver.getByTestId("room-navigation-note")).toContainText("先离开当前房间");
      await receiver.getByRole("button", { name: "关闭房间导航提示", exact: true }).click();
      await receiver.evaluate(() => { location.hash = "/room/invalid"; });
      await expect(receiver).toHaveURL(originalAddress);
      await expect(receiver.getByRole("alert")).toContainText("已保留当前房间");
      await expect(receiver.locator("a[download]")).toHaveCount(samples.length);
      await receiver.getByRole("button", { name: "关闭错误提示", exact: true }).click();
      // 外部链接 B 以整页进入且标签页已有 A 的身份，恢复 A 并保留显式导航提示。
      await receiver.evaluate((address) => { history.replaceState(null, "", address); }, otherAddress);
      await reloadRoom(receiver);
      await expect(receiver).toHaveURL(originalAddress);
      await expect(receiver.getByTestId("room-navigation-note")).toBeVisible();
      await expect(receiver.locator("a[download]")).toHaveCount(samples.length);
      await verifyAgain(sender, receiver);
      await receiver.getByRole("button", { name: "关闭房间导航提示", exact: true }).click();
      await screenshot(receiver, "room-url-navigation-retains-files-mobile");
    }
    const mode = forceRelay ? "relay" : "direct";
    const downloadDirectory = join(artifactDirectory, `${mode}-downloads`);
    mkdirSync(downloadDirectory, { recursive: true });
    for (const sample of receivedSamples) {
      const link = receiver.locator(`a[download=${JSON.stringify(sample.name)}]`);
      const downloadEvent = receiver.waitForEvent("download");
      await link.click();
      const download = await downloadEvent;
      expect(download.suggestedFilename()).toBe(sample.name);
      const destination = join(downloadDirectory, sample.name);
      await download.saveAs(destination);
      expect(await download.failure()).toBeNull();
      expect(digest(readFileSync(destination))).toBe(digest(sample.buffer));
    }
    await screenshot(sender, `${mode}-sender-complete`);
    await screenshot(receiver, `${mode}-receiver-complete${mobileReceiver ? "-mobile" : ""}`);
    // 不能仅凭按钮点击向另一端声称系统已完成落盘。
    await expect(receiver.getByText("已请求保存", { exact: true }).first()).toBeVisible();
    const sharedAddress = receiver.url();
    const roomCode = new URL(sharedAddress).hash.slice("#/room/".length);
    const oldSender = linkEntry ? await memberLease(sender) : null;
    const oldSenderName = await sender.getByTestId("local-device-name").innerText();
    await leaveRoom(sender);
    await expect(receiver.getByTestId("room-code-display")).toHaveText(roomCode);
    await expect(receiver.getByText("房间已结束", { exact: true })).toHaveCount(0);
    await expect(receiver.locator("a[download]")).toHaveCount(receivedSamples.length);
    const afterClose = receiver.waitForEvent("download");
    await receiver.locator(`a[download=${JSON.stringify(samples[0].name)}]`).click();
    const savedAfterClose = await afterClose;
    const afterClosePath = join(downloadDirectory, "after-peer-left.txt");
    await savedAfterClose.saveAs(afterClosePath);
    expect(digest(readFileSync(afterClosePath))).toBe(digest(samples[0].buffer));
    if (linkEntry) {
      await replaceMembers(sender, receiver, sharedAddress, oldSender!, oldSenderName);
      await sender.goto(sharedAddress);
      await expect(sender.getByRole("alert")).toContainText(/不存在|已结束|过期/);
      await expect(sender.getByTestId("room-code-display")).toHaveCount(0);
      await reloadRoom(sender);
      await expect(sender.getByRole("alert")).toContainText(/不存在|已结束|过期/);
      await expect(sender.getByTestId("room-code-display")).toHaveCount(0);
    } else {
      await leaveRoom(receiver, true);
      const emptyRoom = await sender.request.post(`${baseUrl}/api/rooms/join`, {
        headers: { Origin: baseUrl }, data: { code: roomCode },
      });
      expect([404, 410]).toContain(emptyRoom.status());
    }
  } finally {
    await paired.senderContext.close();
    await paired.receiverContext.close();
  }
}

function fixture(name: string, size: number) {
  const path = join(artifactDirectory, name);
  const file = openSync(path, "w");
  const chunk = Buffer.from(Array.from({ length: 1024 * 1024 }, (_, index) => (index * 17 + 19) % 256));
  const hash = createHash("sha256");
  try {
    for (let offset = 0; offset < size; offset += chunk.length) {
      const part = chunk.subarray(0, Math.min(chunk.length, size - offset));
      writeSync(file, part);
      hash.update(part);
    }
  } finally { closeSync(file); }
  return { path, digest: hash.digest("hex") };
}

async function fileDigest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function largeTransfer(size: number, forceRelay: boolean) {
  const name = size === 300_000_000 ? "limit-300MB.bin" : "backpressure-16MiB.bin";
  const source = fixture(name, size);
  const destination = join(artifactDirectory, `received-${name}`);
  const paired = await pair(forceRelay, false, [source.path]);
  try {
    await paired.sender.getByTestId("send-files").click();
    await paired.receiver.getByTestId("accept-transfer").click();
    const link = paired.receiver.locator(`a[download=${JSON.stringify(name)}]`);
    await expect(link).toBeVisible({ timeout: 180_000 });
    const downloadEvent = paired.receiver.waitForEvent("download");
    await link.click();
    const download = await downloadEvent;
    await download.saveAs(destination);
    expect(await download.failure()).toBeNull();
    expect(await fileDigest(destination)).toBe(source.digest);
    writeFileSync(join(artifactDirectory, `${name}.json`), JSON.stringify({ size, sha256: source.digest, mode: forceRelay ? "relay" : "direct" }, null, 2));
    await screenshot(paired.receiver, size === 300_000_000 ? "limit-300MB-complete" : "backpressure-16MiB-complete");
  } finally {
    await paired.senderContext.close();
    await paired.receiverContext.close();
    // 大文件均为本次生成的测试内容，校验后只保留摘要报告和截图。
    unlinkSync(source.path);
    if (existsSync(destination)) unlinkSync(destination);
  }
}

try {
  if (!process.env.QUICK_TRANSFER_E2E_URL) {
    const build = start("cargo", ["build", "-p", "quick-transfer-server"], "build");
    await finished(build.child);
    const server = start(join(root, "target", "debug", "quick-transfer-server"), [], "server", {
      QUICK_TRANSFER_BIND: `127.0.0.1:${apiPort}`,
      QUICK_TRANSFER_ORIGIN: baseUrl,
    });
    await ready(`${apiOrigin}/health`, server.child, server.log);
    const web = start("bun", ["x", "vite", "--config", "web/vite.config.ts", "--host", "127.0.0.1", "--port", String(webPort), "--bypass-lock"], "web", {
      QUICK_TRANSFER_BACKEND: apiOrigin,
    });
    await ready(baseUrl, web.child, web.log);
  }
  const systemChrome = process.platform === "darwin" && existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  browser = await chromium.launch({
    headless: true,
    ...(process.env.QUICK_TRANSFER_E2E_BROWSER === "chrome" || (systemChrome && process.env.QUICK_TRANSFER_E2E_BROWSER !== "bundled") ? { channel: "chrome" } : {}),
  });
  await check("电脑与手机首屏布局及键盘入口", async () => {
    const layoutContext = await context();
    const page = await layoutContext.newPage();
    await page.goto(baseUrl);
    for (const width of [320, 390, 1280, 1440]) {
      await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
      await screenshot(page, `welcome-${width}`);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId("file-input").setInputFiles({
      name: "用于验证手机页面长文件名换行与操作按钮始终可达的中文文件名称-2026-12-13.txt",
      mimeType: "text/plain", buffer: Buffer.from("layout"),
    });
    await screenshot(page, "long-filename-mobile");
    await page.getByTestId("file-input").setInputFiles([]);
    const oversized = join(artifactDirectory, "oversized-sparse.bin");
    writeFileSync(oversized, "");
    truncateSync(oversized, 300_000_001);
    try {
      await page.getByTestId("file-input").setInputFiles(oversized);
      await expect(page.getByRole("alert")).toContainText("不能超过 300 MB");
      await expect(page.locator('[data-file-name="oversized-sparse.bin"]')).toHaveCount(0);
    } finally { unlinkSync(oversized); }
    const input = page.getByTestId("room-code");
    await input.focus();
    await expect(input).toBeFocused();
    await input.pressSequentially("00000000");
    await page.getByTestId("join-room").click();
    await expect(page.getByRole("alert")).toContainText(/房间|无效|过期|不存在/);
    await screenshot(page, "invalid-room");
    await page.goto(new URL("/#/room/invalid", baseUrl).href);
    await expect(page.getByRole("alert")).toContainText("房间链接无效");
    await expect(page.getByTestId("room-code-display")).toHaveCount(0);
    await expect(page.getByTestId("create-room")).toBeVisible();
    await screenshot(page, "invalid-room-url");
    await layoutContext.close();
  });
  await check("自动握手后直连多文件部分接收，未选择文件不传输", () => transfer(false, false));
  await check("房间网址分享、无房主成员替换与空房删除", () => transfer(true, true));
  await check("16 MiB 文件通过直连背压与接收确认后摘要一致", () => largeTransfer(16 * 1024 * 1024, false));
  await check("恰好300 MB文件通过加密中转后摘要一致", () => largeTransfer(300_000_000, true));

  await check("接收方拒收会通知发送方", async () => {
    const paired = await pair(true, false, [samples[0]]);
    try {
      await paired.sender.getByTestId("send-files").click();
      await paired.receiver.getByTestId("reject-transfer").click();
      await expect(paired.sender.getByText(/拒收/).first()).toBeVisible();
      await expect(paired.receiver.locator("a[download]")).toHaveCount(0);
      await screenshot(paired.receiver, "declined");
    } finally {
      await paired.senderContext.close();
      await paired.receiverContext.close();
    }
  });
  await check("发送方取消待接收任务会同步到接收方", async () => {
    const paired = await pair(true, false, [samples[0]]);
    try {
      await paired.sender.getByTestId("send-files").click();
      await expect(paired.receiver.getByTestId("accept-transfer")).toBeVisible();
      await paired.sender.getByTestId("cancel-transfer").click();
      await expect(paired.receiver.getByText(/已取消|对方取消/).first()).toBeVisible();
      await expect(paired.receiver.locator("a[download]")).toHaveCount(0);
      await screenshot(paired.receiver, "cancelled");
    } finally {
      await paired.senderContext.close();
      await paired.receiverContext.close();
    }
  });
  await check("部分成功后取消只重试未完成文件，不离开当前房间", async () => {
    const first = fixture("cancel-kept-first.bin", 8192);
    const second = fixture("cancel-only-second.bin", 16 * 1024 * 1024);
    const destination = join(artifactDirectory, "cancel-second-retried.bin");
    const paired = await pair(true, true, [first.path, second.path], true);
    try {
      const code = await paired.sender.getByTestId("room-code-display").innerText();
      await paired.sender.getByTestId("send-files").click();
      await paired.receiver.getByTestId("accept-transfer").click();
      const firstLink = paired.receiver.locator('a[download="cancel-kept-first.bin"]');
      await expect(firstLink).toBeVisible();
      const firstId = await logicalFileId(paired.receiver, "cancel-kept-first.bin");
      const secondId = await logicalFileId(paired.receiver, "cancel-only-second.bin");
      const firstUrl = await firstLink.getAttribute("href");
      await expect(paired.receiver.getByRole("progressbar", { name: "cancel-only-second.bin传输进度", exact: true })).toBeVisible();
      await paired.receiver.getByTestId("cancel-transfer").click();
      await expect(paired.sender.getByTestId(`file-row-${secondId}`)).toContainText("已取消");
      await expect(firstLink).toHaveAttribute("href", firstUrl!);
      await expect(paired.receiver.locator('a[download="cancel-only-second.bin"]')).toHaveCount(0);
      for (const page of [paired.sender, paired.receiver]) await expect(page.getByTestId("room-code-display")).toHaveText(code);
      await expect(paired.sender.getByTestId(`retry-file-${firstId}`)).toHaveCount(0);
      await paired.sender.getByTestId(`retry-file-${secondId}`).click();
      await expect(paired.receiver.getByTestId(`file-select-${secondId}`)).toBeChecked();
      await expect(paired.receiver.locator('input[data-testid^="file-select-"]')).toHaveCount(1);
      await expect(paired.receiver.getByTestId(`file-select-${firstId}`)).toHaveCount(0);
      await expect(firstLink).toHaveAttribute("href", firstUrl!);
      await paired.receiver.getByTestId("accept-transfer").click();
      const link = paired.receiver.locator('a[download="cancel-only-second.bin"]');
      await expect(link).toBeVisible({ timeout: 45_000 });
      const downloadEvent = paired.receiver.waitForEvent("download");
      await link.click();
      const download = await downloadEvent;
      await download.saveAs(destination);
      expect(await fileDigest(destination)).toBe(second.digest);
      await expect(firstLink).toHaveAttribute("href", firstUrl!);
      await expect(paired.receiver.getByTestId(`file-row-${firstId}`)).toHaveCount(1);
      await expect(paired.receiver.getByTestId(`file-row-${secondId}`)).toHaveCount(1);
      await saveAndCheck(paired.receiver, "cancel-kept-first.bin", readFileSync(first.path), "cancel-first-preserved.bin");
      await screenshot(paired.receiver, "partial-cancel-retry-complete");
    } catch (error) {
      await screenshot(paired.sender, "partial-cancel-failed-sender");
      await screenshot(paired.receiver, "partial-cancel-failed-receiver");
      writeFileSync(join(artifactDirectory, "partial-cancel-failed-sender.txt"), await paired.sender.locator("body").innerText());
      writeFileSync(join(artifactDirectory, "partial-cancel-failed-receiver.txt"), await paired.receiver.locator("body").innerText());
      throw error;
    } finally {
      await paired.senderContext.close();
      await paired.receiverContext.close();
      for (const path of [first.path, second.path, destination]) if (existsSync(path)) unlinkSync(path);
    }
  });
  await check("逐文件失败保留成功结果，单项重试和新批次可与旧文件共存", async () => {
    const files = [
      { ...samples[0], name: "failure-kept-first.txt" },
      { ...samples[2], name: "failure-only-second.bin" },
      { ...samples[0], name: "failure-continued-third.txt", buffer: Buffer.from("第二项失败后仍应继续处理下一项。".repeat(100)) },
    ];
    const paired = await pair(true, true, files, false, false, 2);
    try {
      await paired.sender.getByTestId("send-files").click();
      await paired.receiver.getByTestId("accept-transfer").click();
      const first = paired.receiver.locator('a[download="failure-kept-first.txt"]');
      const third = paired.receiver.locator('a[download="failure-continued-third.txt"]');
      const firstId = await logicalFileId(paired.receiver, files[0].name);
      const secondId = await logicalFileId(paired.receiver, files[1].name);
      const thirdId = await logicalFileId(paired.receiver, files[2].name);
      await expect(first).toBeVisible();
      await expect(third).toBeVisible();
      const firstUrl = await first.getAttribute("href");
      const thirdUrl = await third.getAttribute("href");
      expect(await paired.receiver.evaluate(() => (window as unknown as { __opfsFailureCount: number }).__opfsFailureCount)).toBe(1);
      for (const page of [paired.sender, paired.receiver]) await expect(page.getByTestId(`file-row-${secondId}`)).toContainText("失败");
      await expect(paired.receiver.getByTestId('transfer-summary')).toContainText('失败 1');
      await expect(paired.receiver.getByText('本批已接收 2 个，失败 1 个。', { exact: true })).toHaveCount(0);
      await expect(paired.receiver.locator('a[download="failure-only-second.bin"]')).toHaveCount(0);
      await saveAndCheck(paired.receiver, files[0].name, files[0].buffer, "failure-first-preserved.txt");
      await saveAndCheck(paired.receiver, files[2].name, files[2].buffer, "failure-third-continued.txt");
      await screenshot(paired.receiver, "per-file-failure-keeps-other-results");
      await paired.sender.getByTestId(`retry-file-${secondId}`).click();
      await expect(paired.receiver.getByTestId(`file-select-${secondId}`)).toBeChecked();
      await expect(paired.receiver.locator('input[data-testid^="file-select-"]')).toHaveCount(1);
      await expect(paired.receiver.getByTestId(`file-select-${firstId}`)).toHaveCount(0);
      await expect(paired.receiver.getByTestId(`file-select-${thirdId}`)).toHaveCount(0);
      await expect(first).toHaveAttribute("href", firstUrl!);
      await expect(third).toHaveAttribute("href", thirdUrl!);
      await paired.receiver.getByTestId("accept-transfer").click();
      await saveAndCheck(paired.receiver, files[1].name, files[1].buffer, "failure-second-retried.bin");
      await expect(paired.receiver.getByTestId('transfer-summary')).toHaveCount(0);
      for (const file of files) await expect(fileRow(paired.receiver, file.name)).toHaveCount(1);
      const secondUrl = await paired.receiver.locator('a[download="failure-only-second.bin"]').getAttribute("href");
      // 无需先清理已经成功的三个结果，新offer仅选择新文件。
      const later = { name: "later-offer.txt", mimeType: "text/plain", buffer: Buffer.from("新的文件不应清除已有接收结果。") };
      await paired.sender.getByTestId("file-input").setInputFiles([later]);
      await paired.sender.getByTestId("send-files").click();
      await expect(paired.receiver.getByTestId("accept-transfer")).toBeVisible();
      await expect(paired.receiver.locator('input[data-testid^="file-select-"]')).toHaveCount(1);
      await expect(paired.receiver.locator("a[download]")).toHaveCount(3);
      await paired.receiver.getByTestId("accept-transfer").click();
      await saveAndCheck(paired.receiver, later.name, later.buffer, "later-offer-received.txt");
      await expect(paired.receiver.locator("a[download]")).toHaveCount(4);
      await expect(first).toHaveAttribute("href", firstUrl!);
      await expect(third).toHaveAttribute("href", thirdUrl!);
      await expect(paired.receiver.locator('a[download="failure-only-second.bin"]')).toHaveAttribute("href", secondUrl!);
      // 同名同大小的不同内容是两次新增请求，不能按名称和大小静默替换源文件。
      const duplicateName = "same-name-different-content.bin";
      const duplicateFirst = { name: duplicateName, mimeType: "application/octet-stream", buffer: Buffer.alloc(32, 65) };
      const duplicateSecond = { ...duplicateFirst, buffer: Buffer.alloc(32, 66) };
      await paired.sender.getByTestId("file-input").setInputFiles([duplicateFirst]);
      const duplicateFirstId = await logicalFileId(paired.sender, duplicateName);
      await paired.sender.getByTestId("file-input").setInputFiles([duplicateSecond]);
      await expect(fileRow(paired.sender, duplicateName)).toHaveCount(2);
      const duplicateIds = await fileRow(paired.sender, duplicateName).evaluateAll(rows => rows.map(row => row.getAttribute("data-testid")!.slice("file-row-".length)));
      const duplicateSecondId = duplicateIds.find(id => id !== duplicateFirstId)!;
      expect(duplicateSecondId).toMatch(/^[a-f0-9]{32}$/);
      await paired.sender.getByTestId("send-files").click();
      await expect(paired.receiver.locator('input[data-testid^="file-select-"]')).toHaveCount(2);
      await paired.receiver.getByTestId("accept-transfer").click();
      for (const [logicalId, bytes, name] of [
        [duplicateFirstId, duplicateFirst.buffer, "same-name-first.bin"],
        [duplicateSecondId, duplicateSecond.buffer, "same-name-second.bin"],
      ] as const) {
        const link = paired.receiver.getByTestId(`file-row-${logicalId}`).locator("a[download]");
        await expect(link).toBeVisible();
        const downloadEvent = paired.receiver.waitForEvent("download");
        await link.click();
        const download = await downloadEvent;
        const destination = join(artifactDirectory, name);
        await download.saveAs(destination);
        expect(digest(readFileSync(destination))).toBe(digest(bytes));
      }
      await expect(paired.receiver.locator("a[download]")).toHaveCount(6);
      await screenshot(paired.receiver, "same-name-two-independent-results");
      await paired.receiver.getByTestId("clear-received").click();
      await expect(paired.receiver.getByTestId('confirm-clear-received')).toBeVisible();
      await screenshot(paired.receiver, 'clear-received-cancel-dialog');
      await paired.receiver.getByRole("button", { name: "继续保存", exact: true }).click();
      await expect(paired.receiver.locator("a[download]")).toHaveCount(6);
      await screenshot(paired.receiver, "new-offer-and-old-results-coexist-mobile");
      await paired.receiver.getByTestId("clear-received").click();
      await paired.receiver.getByTestId("confirm-clear-received").click();
      await expect(paired.receiver.locator("a[download]")).toHaveCount(0);
    } catch (error) {
      await screenshot(paired.sender, "per-file-failure-sender");
      await screenshot(paired.receiver, "per-file-failure-receiver");
      writeFileSync(join(artifactDirectory, "per-file-failure-sender.txt"), await paired.sender.locator("body").innerText());
      writeFileSync(join(artifactDirectory, "per-file-failure-receiver.txt"), await paired.receiver.locator("body").innerText());
      throw error;
    } finally {
      await paired.senderContext.close();
      await paired.receiverContext.close();
    }
  });
  await check("等待和配对房间刷新后保留身份，重选文件与主动结束边界正确", async () => {
    const senderContext = await context(true);
    const receiverContext = await context(true, true);
    const sender = await senderContext.newPage();
    const receiver = await receiverContext.newPage();
    let senderSockets = 0, senderPongs = 0;
    sender.on("websocket", socket => {
      if (new URL(socket.url()).pathname !== "/api/socket") return;
      senderSockets++;
      socket.on("framereceived", event => {
        if (typeof event.payload === "string" && JSON.parse(event.payload).type === "pong") senderPongs++;
      });
    });
    try {
      await Promise.all([sender.goto(baseUrl), receiver.goto(baseUrl)]);
      await sender.getByTestId("file-input").setInputFiles([samples[0]]);
      await sender.getByTestId("create-room").click();
      await expect(sender.getByTestId("room-code-display")).toHaveText(/\d{8}/);
      const originalCode = await sender.getByTestId("room-code-display").innerText();
      const senderName = await sender.getByTestId("local-device-name").innerText();
      const originalFileId = await logicalFileId(sender, samples[0].name);
      // 源 File 对象不能凭文件名元数据跨刷新恢复。
      await reloadRoom(sender);
      await expect(sender.getByTestId("room-code-display")).toHaveText(originalCode, { timeout: 20_000 });
      await expect(sender.getByTestId("local-device-name")).toHaveText(senderName);
      await expect(sender.getByText(/重新选择/).first()).toBeVisible();
      await reselectSourceFiles(sender, [samples[0]]);
      await expect(sender.getByTestId(`file-row-${originalFileId}`)).toContainText("待发送");
      await expect(fileRow(sender, samples[0].name)).toHaveCount(1);
      await receiver.getByTestId("room-code").fill(originalCode.replaceAll(/\s/g, ""));
      await receiver.getByTestId("join-room").click();
      await verifyAgain(sender, receiver);
      const receiverName = await receiver.getByTestId("local-device-name").innerText();
      await expect(sender.getByTestId("send-files")).toBeEnabled();
      // 接收端刷新时，对方房间仍存在并回到核对过程。
      await reloadRoom(receiver);
      await expect(receiver.getByTestId("room-code-display")).toHaveText(originalCode, { timeout: 20_000 });
      await expect(receiver.getByTestId("local-device-name")).toHaveText(receiverName);
      await expect(sender.getByTestId("room-code-display")).toHaveText(originalCode);
      await expect(sender.getByTestId("create-room")).toHaveCount(0);
      await verifyAgain(sender, receiver);
      await expect(sender.getByTestId("send-files")).toBeEnabled();
      // 对方暂离时，本页仍正常连接服务端，手动重连不能额外占用第二条身份连接。
      await receiver.goto("about:blank");
      await expect(sender.getByText("对方连接暂时中断，正在等待重新连接。")).toBeVisible();
      const previousSockets = senderSockets, previousPongs = senderPongs;
      await sender.getByTestId("retry-connection").click();
      await expect.poll(() => senderPongs).toBeGreaterThan(previousPongs);
      await expect(sender.getByText("对方连接暂时中断，正在等待重新连接。")).toBeVisible();
      expect(senderSockets).toBe(previousSockets);
      await expect(sender.getByTestId("room-code-display")).toHaveText(originalCode);
      await expect(sender.getByRole("alert")).toHaveCount(0);
      await receiver.goto(baseUrl);
      await expect(receiver.getByTestId("room-code-display")).toHaveText(originalCode);
      await verifyAgain(sender, receiver);
      await expect(sender.getByTestId("send-files")).toBeEnabled();
      await sender.getByTestId("send-files").click();
      await receiver.getByTestId("accept-transfer").click();
      await expect(receiver.locator("a[download]")).toHaveCount(1);
      // 新窗口会复制 sessionStorage，副本不能占用当前身份或删除原页接收缓存。
      const popupEvent = receiver.waitForEvent("popup");
      await receiver.evaluate(() => { window.open(location.href, "_blank"); });
      const duplicate = await popupEvent;
      try {
        await expect(duplicate.getByText(/此房间身份正在其他标签页使用/)).toBeVisible({ timeout: 20_000 });
        await expect(duplicate.locator("a[download]")).toHaveCount(0);
        await expect(duplicate.getByTestId("clear-received")).toHaveCount(0);
        await screenshot(duplicate, "refresh-duplicate-tab-denied");
      } finally { await duplicate.close(); }
      // 已接收的 OPFS 文件在刷新后重新生成保存入口，不把下载点击当作已落盘。
      await reloadRoom(receiver);
      await expect(receiver.getByTestId("room-code-display")).toHaveText(originalCode, { timeout: 20_000 });
      await verifyAgain(sender, receiver);
      await saveAndCheck(receiver, samples[0].name, samples[0].buffer, "refresh-restored.txt");
      await screenshot(receiver, "refresh-restored-receiver-mobile");
      await receiver.getByTestId("clear-received").click();
      await receiver.getByTestId("confirm-clear-received").click();
      await expect(receiver.locator("a[download]")).toHaveCount(0);
      // 已成功项目跨刷新保持完成；另一个尚未发送的源文件必须显式重选。
      await reloadRoom(sender);
      await verifyAgain(sender, receiver);
      await expect(sender.getByTestId(`file-row-${originalFileId}`)).toContainText("已接收");
      await expect(sender.getByTestId("reselect-files")).toHaveText("添加文件");
      await expect(sender.getByRole("button", { name: "重新选择文件", exact: true })).toHaveCount(0);
      await expect(sender.getByTestId(`reselect-file-${originalFileId}`)).toHaveCount(0);
      await expect(sender.getByText("房间已恢复，请重新选择要发送的文件。", { exact: true })).toHaveCount(0);
      await sender.getByTestId("file-input").setInputFiles([samples[2]]);
      const pendingFileId = await logicalFileId(sender, samples[2].name);
      await Promise.all([reloadRoom(sender), reloadRoom(receiver)]);
      await expect(sender.getByTestId("room-code-display")).toHaveText(originalCode, { timeout: 20_000 });
      await expect(sender.getByTestId("local-device-name")).toHaveText(senderName);
      await expect(receiver.getByTestId("local-device-name")).toHaveText(receiverName);
      await expect(sender.getByTestId("send-files")).toBeDisabled();
      await expect(sender.getByTestId(`file-row-${originalFileId}`)).toContainText("已接收");
      await expect(sender.getByTestId(`reselect-file-${originalFileId}`)).toHaveCount(0);
      await expect(sender.getByTestId(`file-row-${pendingFileId}`)).toContainText("重新选择");
      await verifyAgain(sender, receiver);
      await expect(sender.getByTestId("send-files")).toBeDisabled();
      await reselectSourceFiles(sender, [samples[2]]);
      await expect(sender.getByTestId(`file-row-${pendingFileId}`)).toContainText("待发送");
      await expect(fileRow(sender, samples[2].name)).toHaveCount(1);
      await expect(sender.getByTestId(`file-row-${originalFileId}`)).toContainText("已接收");
      await expect(sender.getByTestId("send-files")).toBeEnabled();
      await sender.getByTestId("send-files").click();
      await expect(receiver.getByTestId(`file-select-${pendingFileId}`)).toBeVisible();
      await expect(receiver.getByTestId(`file-select-${originalFileId}`)).toHaveCount(0);
      await receiver.getByTestId("accept-transfer").click();
      await saveAndCheck(receiver, samples[2].name, samples[2].buffer, "refresh-reselected.bin");
      await screenshot(sender, "refresh-restored-sender");
      await sender.getByTestId("leave-room").click();
      await expect(sender.getByTestId("create-room")).toBeVisible();
      await reloadRoom(sender);
      await expect(sender.getByTestId("create-room")).toBeVisible();
      await expect(sender.getByTestId("room-code-display")).toHaveCount(0);
      // 一个成员离开不关闭房间，剩余成员刷新后仍保留身份和接收文件。
      await expect(receiver.getByTestId("room-code-display")).toHaveText(originalCode);
      await expect(receiver.getByText("房间已结束", { exact: true })).toHaveCount(0);
      await reloadRoom(receiver);
      await expect(receiver.getByTestId("room-code-display")).toHaveText(originalCode);
      await expect(receiver.getByText("房间已结束", { exact: true })).toHaveCount(0);
      await expect(receiver.getByTestId("confirm-peer")).toHaveCount(0);
      await saveAndCheck(receiver, samples[2].name, samples[2].buffer, "refresh-after-member-left.bin");
      await leaveRoom(receiver, true);
      const endedRoom = await receiver.request.post(`${baseUrl}/api/rooms/join`, {
        headers: { Origin: baseUrl }, data: { code: originalCode },
      });
      expect([404, 410]).toContain(endedRoom.status());
    } catch (error) {
      await screenshot(sender, "refresh-failed-sender");
      await screenshot(receiver, "refresh-failed-receiver");
      writeFileSync(join(artifactDirectory, "refresh-failed-sender.txt"), await sender.locator("body").innerText());
      writeFileSync(join(artifactDirectory, "refresh-failed-receiver.txt"), await receiver.locator("body").innerText());
      throw error;
    } finally {
      await senderContext.close();
      await receiverContext.close();
    }
  });
  await check("接收中刷新中断当前文件，恢复房间后重新发送摘要一致", async () => {
    const source = fixture("refresh-inflight.bin", 16 * 1024 * 1024);
    const destination = join(artifactDirectory, "refresh-inflight-received.bin");
    const paired = await pair(true, true, [source.path], true);
    try {
      const code = await paired.sender.getByTestId("room-code-display").innerText();
      const fileId = await logicalFileId(paired.sender, "refresh-inflight.bin");
      await paired.sender.getByTestId("send-files").click();
      await paired.receiver.getByTestId("accept-transfer").click();
      await expect(paired.receiver.getByRole("progressbar")).toBeVisible();
      await reloadRoom(paired.receiver);
      await expect(paired.receiver.getByTestId("room-code-display")).toHaveText(code, { timeout: 20_000 });
      await expect(paired.sender.getByTestId("room-code-display")).toHaveText(code);
      await expect(paired.receiver.locator("a[download]")).toHaveCount(0);
      await verifyAgain(paired.sender, paired.receiver);
      await expect(paired.sender.getByTestId(`retry-file-${fileId}`)).toBeEnabled();
      await paired.sender.getByTestId(`retry-file-${fileId}`).click();
      await paired.receiver.getByTestId("accept-transfer").click();
      const link = paired.receiver.locator('a[download="refresh-inflight.bin"]');
      await expect(link).toBeVisible({ timeout: 45_000 });
      const downloadEvent = paired.receiver.waitForEvent("download");
      await link.click();
      const download = await downloadEvent;
      await download.saveAs(destination);
      expect(await fileDigest(destination)).toBe(source.digest);
      await screenshot(paired.receiver, "refresh-inflight-retry-complete");
    } catch (error) {
      await screenshot(paired.sender, "refresh-inflight-failed-sender");
      await screenshot(paired.receiver, "refresh-inflight-failed-receiver");
      writeFileSync(join(artifactDirectory, "refresh-inflight-failed-sender.txt"), await paired.sender.locator("body").innerText());
      writeFileSync(join(artifactDirectory, "refresh-inflight-failed-receiver.txt"), await paired.receiver.locator("body").innerText());
      throw error;
    } finally {
      await paired.senderContext.close();
      await paired.receiverContext.close();
      unlinkSync(source.path);
      if (existsSync(destination)) unlinkSync(destination);
    }
  });
  expect(browserErrors).toEqual([]);
  writeFileSync(join(artifactDirectory, "results.json"), JSON.stringify({ baseUrl, results, browserErrors }, null, 2));
  console.log(`浏览器验收完成：${artifactDirectory}`);
} catch (error) {
  writeFileSync(join(artifactDirectory, "failure.txt"), String(error));
  console.error(`浏览器验收失败，诊断目录：${artifactDirectory}`);
  throw error;
} finally {
  await browser?.close();
  for (const child of [...children].reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
      new Promise<void>((resolve) => setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3_000)),
    ]);
  }
}
