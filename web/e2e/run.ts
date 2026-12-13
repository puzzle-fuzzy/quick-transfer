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
  await assertNoHorizontalOverflow(page);
  await page.screenshot({ path: join(artifactDirectory, `${name}.png`), fullPage: true });
}

async function pair(forceRelay = false, mobileReceiver = false, files: string[] | typeof samples = samples) {
  const senderContext = await context(forceRelay);
  const receiverContext = await context(forceRelay, mobileReceiver);
  const sender = await senderContext.newPage();
  const receiver = await receiverContext.newPage();
  await Promise.all([sender.goto(baseUrl), receiver.goto(baseUrl)]);
  await sender.getByTestId("file-input").setInputFiles(files);
  await sender.getByTestId("create-room").click();
  const code = sender.getByTestId("room-code-display");
  await expect(code).toHaveText(/\d{8}/);
  await receiver.getByTestId("room-code").fill((await code.innerText()).replaceAll(/\s/g, ""));
  await receiver.getByTestId("join-room").click();
  const senderVerification = sender.getByTestId("verification-code");
  const receiverVerification = receiver.getByTestId("verification-code");
  await expect(senderVerification).toHaveText(/\d{6}/, { timeout: 20_000 });
  await expect(receiverVerification).toHaveText(await senderVerification.innerText());
  await screenshot(receiver, `${forceRelay ? "relay" : "direct"}-verification${mobileReceiver ? "-mobile" : ""}`);
  await Promise.all([
    sender.getByTestId("confirm-peer").click(),
    receiver.getByTestId("confirm-peer").click(),
  ]);
  await expect(sender.getByTestId("send-files")).toBeEnabled({ timeout: 20_000 });
  await expect(sender.getByTestId("connection-mode")).toHaveText(forceRelay ? "加密中转" : "直连");
  await expect(receiver.getByTestId("connection-mode")).toHaveText(forceRelay ? "加密中转" : "直连");
  return { sender, receiver, senderContext, receiverContext };
}

async function transfer(forceRelay: boolean, mobileReceiver: boolean) {
  const paired = await pair(forceRelay, mobileReceiver);
  const { sender, receiver } = paired;
  try {
    await sender.getByTestId("send-files").click();
    await expect(receiver.getByTestId("accept-transfer")).toBeVisible({ timeout: 15_000 });
    await screenshot(receiver, `${forceRelay ? "relay" : "direct"}-offer${mobileReceiver ? "-mobile" : ""}`);
    await receiver.getByTestId("accept-transfer").click();
    await expect(receiver.locator("a[download]")).toHaveCount(samples.length, { timeout: 45_000 });
    await expect(receiver.getByText("已接收", { exact: true }).first()).toBeVisible();
    const mode = forceRelay ? "relay" : "direct";
    const downloadDirectory = join(artifactDirectory, `${mode}-downloads`);
    mkdirSync(downloadDirectory, { recursive: true });
    for (const sample of samples) {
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
    await sender.getByTestId("leave-room").click();
    await expect(receiver.getByText("房间已结束", { exact: true })).toBeVisible();
    await expect(receiver.locator("a[download]")).toHaveCount(samples.length);
    const afterClose = receiver.waitForEvent("download");
    await receiver.locator(`a[download=${JSON.stringify(samples[0].name)}]`).click();
    const savedAfterClose = await afterClose;
    const afterClosePath = join(downloadDirectory, "after-peer-left.txt");
    await savedAfterClose.saveAs(afterClosePath);
    expect(digest(readFileSync(afterClosePath))).toBe(digest(samples[0].buffer));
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
    const web = start("bun", ["x", "vite", "--config", "web/vite.config.ts", "--host", "127.0.0.1", "--port", String(webPort)], "web", {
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
      await expect(page.locator("[data-file-name]")).toHaveCount(0);
    } finally { unlinkSync(oversized); }
    const input = page.getByTestId("room-code");
    await input.focus();
    await expect(input).toBeFocused();
    await input.pressSequentially("00000000");
    await page.getByTestId("join-room").click();
    await expect(page.getByRole("alert")).toContainText(/房间|无效|过期|不存在/);
    await screenshot(page, "invalid-room");
    await layoutContext.close();
  });
  await check("WebRTC 直连多文件、空文件与逐文件下载摘要", () => transfer(false, false));
  await check("强制加密中转与手机尺寸多文件下载摘要", () => transfer(true, true));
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
  await check("接收中取消不会发布半个文件，重新发送后可完整保存", async () => {
    const source = fixture("cancel-and-retry.bin", 16 * 1024 * 1024);
    const destination = join(artifactDirectory, "retry-received.bin");
    const paired = await pair(true, false, [source.path]);
    try {
      await paired.sender.getByTestId("send-files").click();
      await paired.receiver.getByTestId("accept-transfer").click();
      await expect(paired.receiver.getByRole("progressbar")).toBeVisible();
      await paired.receiver.getByTestId("cancel-transfer").click();
      await expect(paired.sender.getByText("已取消", { exact: true })).toBeVisible();
      await expect(paired.receiver.locator("a[download]")).toHaveCount(0);
      await paired.sender.getByTestId("send-files").click();
      await paired.receiver.getByTestId("accept-transfer").click();
      const link = paired.receiver.locator('a[download="cancel-and-retry.bin"]');
      await expect(link).toBeVisible({ timeout: 45_000 });
      const downloadEvent = paired.receiver.waitForEvent("download");
      await link.click();
      const download = await downloadEvent;
      await download.saveAs(destination);
      expect(await fileDigest(destination)).toBe(source.digest);
      await screenshot(paired.receiver, "cancel-and-retry-complete");
    } catch (error) {
      await screenshot(paired.sender, "cancel-and-retry-failed-sender");
      await screenshot(paired.receiver, "cancel-and-retry-failed-receiver");
      writeFileSync(join(artifactDirectory, "cancel-and-retry-failed-sender.txt"), await paired.sender.locator("body").innerText());
      writeFileSync(join(artifactDirectory, "cancel-and-retry-failed-receiver.txt"), await paired.receiver.locator("body").innerText());
      throw error;
    } finally {
      await paired.senderContext.close();
      await paired.receiverContext.close();
      unlinkSync(source.path);
      if (existsSync(destination)) unlinkSync(destination);
    }
  });
  await check("保存请求不自动清理文件，确认清理后才能接收下一批", async () => {
    const paired = await pair(true, true, [samples[0]]);
    try {
      await paired.sender.getByTestId("send-files").click();
      await paired.receiver.getByTestId("accept-transfer").click();
      const link = paired.receiver.locator(`a[download=${JSON.stringify(samples[0].name)}]`);
      await expect(link).toBeVisible();
      const firstDownload = paired.receiver.waitForEvent("download");
      await link.click();
      await firstDownload;
      await expect(link).toBeVisible();
      await paired.receiver.getByTestId("clear-received").click();
      await expect(paired.receiver.getByRole("dialog", { name: "清除本页接收文件？" })).toBeVisible();
      await paired.receiver.getByRole("button", { name: "继续保存", exact: true }).click();
      await expect(link).toBeVisible();
      await paired.sender.getByTestId("send-files").click();
      await expect(paired.sender.getByText("对方尚有未保存文件，请稍后重新发送。", { exact: true })).toBeVisible();
      await expect(link).toBeVisible();
      await expect(paired.receiver.getByTestId("accept-transfer")).toHaveCount(0);
      await paired.receiver.getByTestId("clear-received").click();
      await paired.receiver.getByTestId("confirm-clear-received").click();
      await expect(paired.receiver.locator("a[download]")).toHaveCount(0);
      await paired.sender.getByTestId("send-files").click();
      await paired.receiver.getByTestId("accept-transfer").click();
      await expect(link).toBeVisible();
      const finalDownload = paired.receiver.waitForEvent("download");
      await link.click();
      const saved = await finalDownload;
      const destination = join(artifactDirectory, "second-batch.txt");
      await saved.saveAs(destination);
      expect(digest(readFileSync(destination))).toBe(digest(samples[0].buffer));
      await screenshot(paired.receiver, "second-batch-mobile");
    } finally {
      await paired.senderContext.close();
      await paired.receiverContext.close();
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
