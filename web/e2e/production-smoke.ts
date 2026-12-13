/**
 * Small, explicitly authorized production acceptance. Never run by test:e2e.
 *
 * QUICK_TRANSFER_PRODUCTION_SMOKE=transfer.yxswy.com \
 * QUICK_TRANSFER_EXPECTED_RELEASE_VERSION=0.1.1 \
 * QUICK_TRANSFER_EXPECTED_RELEASE_COMMIT=<full application commit> bun web/e2e/production-smoke.ts
 * Optional QUICK_TRANSFER_E2E_BROWSER=bundled selects Playwright's Chromium.
 * The origin is deliberately fixed; there is no arbitrary remote URL override.
 * Only synthetic files and rooms created by this invocation are used.
 */
import { chromium, expect as playwrightExpect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySupport, type SupportResult } from './support-checks';

const origin = 'https://transfer.yxswy.com';
if (process.env.QUICK_TRANSFER_PRODUCTION_SMOKE !== 'transfer.yxswy.com') {
  throw new Error('生产冒烟默认禁用；仅在获得部署验收授权且 TLS/服务就绪后，显式设置 QUICK_TRANSFER_PRODUCTION_SMOKE=transfer.yxswy.com');
}
if (process.env.QUICK_TRANSFER_E2E_URL && new URL(process.env.QUICK_TRANSFER_E2E_URL).href !== `${origin}/`) {
  throw new Error('生产冒烟仅允许精确 https://transfer.yxswy.com，不接受其他测试地址');
}
const expectedCommit = process.env.QUICK_TRANSFER_EXPECTED_RELEASE_COMMIT ?? '';
const expectedVersion = process.env.QUICK_TRANSFER_EXPECTED_RELEASE_VERSION ?? '';
if (!/^[a-f0-9]{40}$/.test(expectedCommit) || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(expectedVersion)) {
  throw new Error('发布验收必须显式提供 QUICK_TRANSFER_EXPECTED_RELEASE_COMMIT（完整40位应用提交）和 QUICK_TRANSFER_EXPECTED_RELEASE_VERSION；不能用文档提交推断线上版本');
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const artifacts = join(root, '.artifacts', 'production-smoke', new Date().toISOString().replaceAll(':', '-'));
mkdirSync(artifacts, { recursive: true });
const expect = playwrightExpect.configure({ timeout: 20_000 });
const socketUrl = 'wss://transfer.yxswy.com/api/socket';
const marker = Buffer.from('SYNTHETIC-PRODUCTION-SMOKE-NO-USER-DATA-2026:');
const results: { name: string; seconds: number }[] = [];
const errors: { kind: string; page: string; message: string }[] = [];
const secrets = new Set<string>();
const digests: { name: string; bytes: number; sha256: string; phase: string }[] = [];
const tls: { page: string; protocol: string | null }[] = [];
const contexts: BrowserContext[] = [];
const pages: Page[] = [];
const roomCodes = new Set<string>();
const wire: WireSummary[] = [];
const releases: { stage: string; version: string; commit: string }[] = [];
const queueChecks: string[] = [];
const refreshChecks: string[] = [];
const supportChecks: SupportResult[] = [];
let browser: Browser | undefined;
let completed = false;
let normalConnectionMode = '';

interface Lease { code: string; role: string; token: string }
interface Sample { name: string; mimeType: string; buffer: Buffer }
interface WireSummary {
  page: string;
  connections: number;
  unexpectedSocket: boolean;
  binarySent: number;
  binaryReceived: number;
  fileBytesSent: number;
  fileBytesReceived: number;
  malformedEncryptedFrame: boolean;
  plaintextLeak: boolean;
  textTypes: string[];
}

function digest(bytes: Uint8Array) { return createHash('sha256').update(bytes).digest('hex'); }
function synthetic(size: number) {
  const buffer = Buffer.alloc(size);
  for (let offset = 0; offset < size; offset += marker.length) marker.copy(buffer, offset, 0, Math.min(marker.length, size - offset));
  return buffer;
}

const normalSample: Sample = { name: 'smoke-normal-中文.txt', mimeType: 'text/plain', buffer: synthetic(8_192) };
const relaySamples: Sample[] = [
  { name: 'smoke-部分接收保留.txt', mimeType: 'text/plain', buffer: synthetic(12_345) },
  { name: 'smoke-empty.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) },
  { name: 'smoke-未选择后仅重发此项-手机长文件名校验.bin', mimeType: 'application/octet-stream', buffer: synthetic(1_572_864) },
];
const removedSamples: Sample[] = [
  { name: 'smoke-建房前应移除.bin', mimeType: 'application/octet-stream', buffer: synthetic(512) },
  { name: 'smoke-房内应移除.bin', mimeType: 'application/octet-stream', buffer: synthetic(768) },
];
const allSamples = [normalSample, ...relaySamples, ...removedSamples];
// Keep production traffic small even if somebody later adds fixtures here.
if (allSamples.reduce((total, file) => total + file.buffer.length, 0) > 4 * 1024 * 1024) throw new Error('生产合成文件总量不得超过 4 MiB');

function redact(value: unknown) {
  let text = String(value);
  for (const secret of secrets) text = text.replaceAll(secret, '[redacted]');
  return text.replaceAll(/\b\d{8}\b/g, '[room]').replaceAll(/[A-Za-z0-9_-]{43,}/g, '[redacted]');
}

async function check(name: string, task: () => Promise<void>) {
  const started = performance.now();
  await task();
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  results.push({ name, seconds });
  console.log(`通过：${name}（${seconds}s）`);
}

async function assertRelease(context: BrowserContext, stage: string) {
  const address = `${origin}/release.json`;
  const response = await context.request.get(address, { headers: { 'Cache-Control': 'no-cache' }, maxRedirects: 0 });
  expect(response.status()).toBe(200);
  expect(response.url()).toBe(address);
  const value = await response.json() as { version?: unknown; commit?: unknown };
  expect(value.version).toBe(expectedVersion);
  expect(value.commit).toBe(expectedCommit);
  releases.push({ stage, version: expectedVersion, commit: expectedCommit });
}

async function newContext(forceRelay = false, mobile = false) {
  if (!browser) throw new Error('浏览器尚未启动');
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
    acceptDownloads: true,
    serviceWorkers: 'block',
    // Do not bypass production certificate validation.
    ignoreHTTPSErrors: false,
  });
  contexts.push(context);
  if (forceRelay) {
    await context.addInitScript(() => {
      Object.defineProperty(window, 'RTCPeerConnection', {
        configurable: true,
        value: class { constructor() { throw new Error('Production smoke: exercise encrypted relay'); } },
      });
    });
  }
  return context;
}

async function newPage(context: BrowserContext, label: string) {
  const page = await context.newPage();
  pages.push(page);
  const summary: WireSummary = {
    page: label, connections: 0, unexpectedSocket: false, binarySent: 0, binaryReceived: 0,
    fileBytesSent: 0, fileBytesReceived: 0, malformedEncryptedFrame: false, plaintextLeak: false, textTypes: [],
  };
  wire.push(summary);
  // Record counts and types only. Never write authentication frames, tokens, keys or room codes.
  page.on('console', message => { if (message.type() === 'error') errors.push({ kind: 'console-error', page: label, message: redact(`${message.text()} ${message.location().url}`) }); });
  page.on('pageerror', error => errors.push({ kind: 'pageerror', page: label, message: redact(error.message) }));
  page.on('websocket', socket => {
    summary.connections++;
    if (socket.url() !== socketUrl) summary.unexpectedSocket = true;
    const inspect = (payload: string | Buffer, direction: 'Sent' | 'Received') => {
      if (typeof payload === 'string') {
        let type = 'invalid-json';
        try { type = String(JSON.parse(payload).type ?? 'unknown'); } catch { /* Report only the frame type. */ }
        if (!summary.textTypes.includes(type)) summary.textTypes.push(type);
        if (payload.includes(marker.toString()) || allSamples.some(file => payload.includes(file.name))) summary.plaintextLeak = true;
        return;
      }
      summary[`binary${direction}`]++;
      if (payload.length < 38 || payload.length > 65_536 || payload[0] !== 1 || payload[1] > 1) summary.malformedEncryptedFrame = true;
      if (payload[1] === 1) summary[`fileBytes${direction}`] += Math.max(0, payload.length - 38);
      if (payload.includes(marker) || allSamples.some(file => payload.includes(Buffer.from(file.name)))) summary.plaintextLeak = true;
    };
    socket.on('framesent', event => inspect(event.payload, 'Sent'));
    socket.on('framereceived', event => inspect(event.payload, 'Received'));
  });
  return page;
}

async function navigate(page: Page, label: string, address = origin) {
  const response = await page.goto(address, { waitUntil: 'networkidle' });
  expect(response?.status()).toBe(200);
  const details = await response!.securityDetails();
  tls.push({ page: label, protocol: details?.protocol ?? null });
  expect(details?.protocol).toMatch(/^TLS/);
  expect(await page.evaluate(() => location.origin === 'https://transfer.yxswy.com' && isSecureContext && Boolean(crypto.subtle))).toBe(true);
}

async function layout(page: Page, name: string) {
  const size = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
  expect(size.content).toBeLessThanOrEqual(size.viewport + 1);
  await page.screenshot({
    path: join(artifacts, `${name}.png`), fullPage: true,
    mask: [page.getByTestId('room-code-display')],
    maskColor: '#d4d4d4',
  });
}

async function rememberLease(page: Page): Promise<Lease> {
  await expect.poll(() => page.evaluate(() => Boolean(sessionStorage.getItem('quick-transfer.room.v1')))).toBe(true);
  const lease = await page.evaluate(() => JSON.parse(sessionStorage.getItem('quick-transfer.room.v1')!).lease as Lease);
  secrets.add(lease.code);
  secrets.add(lease.token);
  roomCodes.add(lease.code);
  return lease;
}

async function ready(sender: Page, receiver: Page, forcedRelay: boolean) {
  const senderName = await sender.getByTestId('local-device-name').innerText();
  const receiverName = await receiver.getByTestId('local-device-name').innerText();
  expect(senderName.trim()).not.toBe('');
  expect(receiverName.trim()).not.toBe('');
  await expect(sender.getByTestId('peer-device-name')).toHaveText(receiverName);
  await expect(receiver.getByTestId('peer-device-name')).toHaveText(senderName);
  for (const page of [sender, receiver]) {
    await expect(page.getByText('可以传输文件', { exact: true })).toBeVisible();
    await expect(page.getByTestId('confirm-peer')).toHaveCount(0);
    await expect(page.getByTestId('verification-code')).toHaveCount(0);
    await expect(page.getByTestId('connection-mode')).toHaveText(forcedRelay ? '加密中转' : /直连|加密中转/);
  }
}

async function pair(files: Sample[], forcedRelay: boolean, linkEntry: boolean) {
  const prefix = forcedRelay ? 'relay' : 'normal';
  const senderContext = await newContext(forcedRelay);
  const receiverContext = await newContext(forcedRelay, true);
  const sender = await newPage(senderContext, `${prefix}-sender`);
  const receiver = await newPage(receiverContext, `${prefix}-receiver`);
  await Promise.all([navigate(sender, `${prefix}-sender`), navigate(receiver, `${prefix}-receiver`)]);
  await layout(receiver, `${prefix}-home-390`);
  await sender.getByTestId('file-input').setInputFiles(forcedRelay ? files : [...files, removedSamples[0]]);
  if (!forcedRelay) await removeQueued(sender, removedSamples[0], 'before-room');
  await sender.getByTestId('create-room').click();
  await expect(sender.getByTestId('room-code-display')).toHaveText(/^\d{8}$/);
  const { code } = await rememberLease(sender);
  const address = `${origin}/#/room/${code}`;
  await expect(sender).toHaveURL(address);
  if (linkEntry) {
    await senderContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await sender.getByTestId('copy-room-link').click();
    expect(await sender.evaluate(() => navigator.clipboard.readText())).toBe(address);
    await receiver.goto(address);
  } else {
    await receiver.getByTestId('room-code').fill(code);
    await receiver.getByTestId('join-room').click();
  }
  await expect(receiver).toHaveURL(address);
  await expect(receiver.getByTestId('room-code-display')).toHaveText(code);
  await rememberLease(receiver);
  await ready(sender, receiver, forcedRelay);
  await expect(sender.getByTestId('send-files')).toBeEnabled();
  return { sender, receiver, senderContext, receiverContext, code };
}

function row(page: Page, name: string) { return page.locator(`[data-file-name=${JSON.stringify(name)}]`); }
function link(page: Page, name: string) { return page.locator(`a[download=${JSON.stringify(name)}]`); }
async function fileId(page: Page, name: string) {
  const id = await row(page, name).getAttribute('data-testid');
  expect(id).toMatch(/^file-row-[a-f0-9]{32}$/);
  return id!.slice('file-row-'.length);
}

async function removeQueued(page: Page, sample: Sample, stage: string) {
  const id = await fileId(page, sample.name);
  const remove = page.getByTestId(`remove-file-${id}`);
  await expect(remove).toBeEnabled();
  await remove.click();
  await expect(row(page, sample.name)).toHaveCount(0);
  queueChecks.push(stage);
}

async function refreshSender(sender: Page, receiver: Page, code: string) {
  const identity = await rememberLease(sender);
  const deviceName = await sender.getByTestId('local-device-name').innerText();
  const id = await fileId(sender, normalSample.name);
  await reload(sender);
  await expect(sender).toHaveURL(`${origin}/#/room/${code}`);
  await expect(sender.getByTestId('local-device-name')).toHaveText(deviceName);
  const restored = await rememberLease(sender);
  expect(restored.code).toBe(identity.code);
  expect(restored.role).toBe(identity.role);
  expect(restored.token).toBe(identity.token);
  await ready(sender, receiver, false);
  await expect(sender.getByTestId(`file-row-${id}`)).toContainText('重新选择');
  const choosing = sender.waitForEvent('filechooser');
  await sender.getByTestId('reselect-files').click();
  await (await choosing).setFiles([normalSample]);
  await expect(sender.getByTestId(`file-row-${id}`)).toContainText('待发送');
  await expect(row(sender, normalSample.name)).toHaveCount(1);
  for (const sample of removedSamples) await expect(row(sender, sample.name)).toHaveCount(0);
  await expect(sender.getByTestId('send-files')).toBeEnabled();
  refreshChecks.push('sender-pending-source-reselected-same-identity');
}

async function save(page: Page, sample: Sample, phase: string) {
  await expect(link(page, sample.name)).toBeVisible({ timeout: 60_000 });
  const downloading = page.waitForEvent('download');
  await link(page, sample.name).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(sample.name);
  const path = join(artifacts, `download-${digests.length}.bin`);
  try {
    await download.saveAs(path);
    expect(await download.failure()).toBeNull();
    const bytes = readFileSync(path);
    expect(bytes.length).toBe(sample.buffer.length);
    const sha256 = digest(bytes);
    expect(sha256).toBe(digest(sample.buffer));
    digests.push({ name: sample.name, bytes: bytes.length, sha256, phase });
  } finally {
    if (existsSync(path)) unlinkSync(path);
    await download.delete();
  }
}

async function storedNames(page: Page) {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const directory = await root.getDirectoryHandle('quick-transfer', { create: true });
    const names: string[] = [];
    for await (const [name] of directory as unknown as AsyncIterable<[string, FileSystemHandle]>) names.push(name);
    return names;
  });
}

async function storedLogicalIds(page: Page) {
  // OPFS names contain batch wire IDs, while UI rows use stable logical IDs.
  // Verify the actual stored key referenced by each logical result instead of equating the IDs.
  const names = await storedNames(page);
  return page.evaluate(stored => {
    const saved = JSON.parse(sessionStorage.getItem('quick-transfer.room.v1')!);
    return (saved.files as { id: string; storageKey?: string }[])
      .filter(file => file.storageKey && stored.includes(file.storageKey)).map(file => file.id);
  }, names);
}

async function reload(page: Page) {
  const accept = async (dialog: import('@playwright/test').Dialog) => {
    if (dialog.type() === 'beforeunload') await dialog.accept();
    else await dialog.dismiss();
  };
  page.on('dialog', accept);
  try { await page.reload(); }
  finally { page.off('dialog', accept); }
}

async function leave(page: Page) {
  if (page.isClosed() || !(await page.getByTestId('leave-room').isVisible())) return;
  await page.getByTestId('leave-room').click();
  const confirmation = page.getByTestId('confirm-leave-room');
  await expect.poll(async () => await confirmation.isVisible() || await page.getByTestId('create-room').isVisible()).toBe(true);
  if (await confirmation.isVisible()) await confirmation.click();
  await expect(page.getByTestId('create-room')).toBeVisible();
  await expect(page).toHaveURL(`${origin}/`);
}

async function cleanProbeLease(page: Page, lease: Lease) {
  secrets.add(lease.code);
  secrets.add(lease.token);
  // A failed deletion assertion can itself claim a vacant slot. Release only that own lease.
  await page.evaluate(identity => new Promise<void>((resolve, reject) => {
    const socket = new WebSocket('wss://transfer.yxswy.com/api/socket');
    const timer = setTimeout(() => { socket.close(); reject(new Error('Own probe lease cleanup timed out')); }, 10_000);
    socket.onopen = () => socket.send(JSON.stringify({ type: 'authenticate', ...identity }));
    socket.onmessage = event => {
      if (typeof event.data !== 'string') return;
      const value = JSON.parse(event.data);
      if (value.type === 'ready') socket.send(JSON.stringify({ type: 'leave' }));
      if (value.type === 'room-closed' || value.type === 'error') socket.close();
    };
    socket.onclose = () => { clearTimeout(timer); resolve(); };
    socket.onerror = () => { clearTimeout(timer); socket.close(); reject(new Error('Own probe lease cleanup failed')); };
  }), lease);
}

async function assertDeleted(page: Page, code: string) {
  if (!roomCodes.has(code)) throw new Error('禁止探测本次验收以外的房间');
  const response = await page.request.post(`${origin}/api/rooms/join`, { headers: { Origin: origin }, data: { code } });
  if (response.ok()) await cleanProbeLease(page, await response.json() as Lease);
  expect(response.status()).toBe(404);
}

async function finishRoom(sender: Page, receiver: Page, code: string) {
  await leave(sender);
  await expect(receiver.getByTestId('room-code-display')).toHaveText(code);
  await expect(receiver.getByTestId('peer-device-name')).toHaveText('等待对方加入');
  await expect(receiver.getByText('房间已结束', { exact: true })).toHaveCount(0);
  await leave(receiver);
  await assertDeleted(receiver, code);
  await expect.poll(() => storedNames(receiver)).toEqual([]);
}


try {
  const systemChrome = process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  browser = await chromium.launch({
    headless: true,
    ...(process.env.QUICK_TRANSFER_E2E_BROWSER === 'chrome' || (systemChrome && process.env.QUICK_TRANSFER_E2E_BROWSER !== 'bundled') ? { channel: 'chrome' } : {}),
  });
  const releaseContext = await newContext();
  await check('建房前精确核对目标应用版本与源码提交', () => assertRelease(releaseContext, 'before-rooms'));

  await check('待发逐项移除、发送端刷新保房、自动加密连接及真实小文件下载', async () => {
    const { sender, receiver, code } = await pair([normalSample], false, false);
    await sender.getByTestId('file-input').setInputFiles([removedSamples[1]]);
    await removeQueued(sender, removedSamples[1], 'inside-room');
    await refreshSender(sender, receiver, code);
    normalConnectionMode = await sender.getByTestId('connection-mode').innerText();
    await sender.getByTestId('send-files').click();
    await expect(receiver.getByTestId('accept-transfer')).toBeVisible();
    await expect(receiver.locator('input[data-testid^="file-select-"]')).toHaveCount(1);
    for (const sample of removedSamples) await expect(row(receiver, sample.name)).toHaveCount(0);
    await expect(receiver.locator('a[download]')).toHaveCount(0);
    await receiver.getByTestId('accept-transfer').click();
    await save(receiver, normalSample, 'normal-connection');
    await layout(receiver, 'normal-completed-390');
    supportChecks.push(await verifySupport(receiver, { artifacts, prefix: 'production-support', version: expectedVersion, commit: expectedCommit,
      forbidden: [...allSamples.map(file => file.name), marker.toString()],
      onBrowserError: message => errors.push({ kind: 'browser-error', page: 'support', message: redact(message) }),
    }));
    await finishRoom(sender, receiver, code);
  });

  await check('复制房间链接、同源 WSS 密文中转、部分接收后仅重发未选项', async () => {
    const { sender, receiver, receiverContext, code } = await pair(relaySamples, true, true);
    const selected = relaySamples.slice(0, 2);
    const omitted = relaySamples[2];
    await sender.getByTestId('send-files').click();
    await expect(receiver.getByTestId('accept-transfer')).toBeVisible();
    const ids = await Promise.all(relaySamples.map(sample => fileId(receiver, sample.name)));
    await receiver.getByTestId('select-all-files').uncheck();
    await expect(receiver.getByTestId('accept-transfer')).toBeDisabled();
    for (const id of ids.slice(0, 2)) await receiver.getByTestId(`file-select-${id}`).check();
    await expect(receiver.getByTestId(`file-select-${ids[2]}`)).not.toBeChecked();
    await receiverContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await receiver.getByRole('button', { name: '复制房间码', exact: true }).click();
    expect(await receiver.evaluate(() => navigator.clipboard.readText())).toBe(code);
    await layout(receiver, 'relay-partial-offer-390');
    await receiver.getByTestId('accept-transfer').click();
    await expect(receiver.locator('a[download]')).toHaveCount(2, { timeout: 60_000 });
    for (const page of [sender, receiver]) await expect(page.getByTestId(`file-row-${ids[2]}`)).toContainText('未选择');
    expect(await storedNames(receiver)).toHaveLength(2);
    expect(await storedLogicalIds(receiver)).toEqual(expect.arrayContaining(ids.slice(0, 2)));
    expect(await storedLogicalIds(receiver)).not.toContain(ids[2]);
    const relaySender = wire.find(value => value.page === 'relay-sender')!;
    expect(relaySender.fileBytesSent).toBe(selected.reduce((total, file) => total + file.buffer.length, 0));
    const keptUrls = await Promise.all(selected.map(sample => link(receiver, sample.name).getAttribute('href')));
    for (const sample of selected) await save(receiver, sample, 'partial-selection');
    await layout(receiver, 'relay-partial-complete-390');

    // Retry only the omitted logical item. Existing successful files keep their URL and row.
    await sender.getByTestId(`retry-file-${ids[2]}`).click();
    await expect(receiver.locator('input[data-testid^="file-select-"]')).toHaveCount(1);
    await expect(receiver.getByTestId(`file-select-${ids[2]}`)).toBeChecked();
    for (const id of ids.slice(0, 2)) await expect(receiver.getByTestId(`file-select-${id}`)).toHaveCount(0);
    await receiver.getByTestId('accept-transfer').click();
    await save(receiver, omitted, 'retry-omitted-only');
    for (let index = 0; index < selected.length; index++) await expect(link(receiver, selected[index].name)).toHaveAttribute('href', keptUrls[index]!);
    for (const sample of relaySamples) await expect(row(receiver, sample.name)).toHaveCount(1);
    expect(relaySender.fileBytesSent).toBe(relaySamples.reduce((total, file) => total + file.buffer.length, 0));
    expect(await storedNames(receiver)).toHaveLength(3);
    expect(await storedLogicalIds(receiver)).toEqual(expect.arrayContaining(ids));
    await layout(receiver, 'relay-retry-completed-390');

    await reload(receiver);
    await expect(receiver.getByTestId('room-code-display')).toHaveText(code);
    await ready(sender, receiver, true);
    await expect(receiver.locator('a[download]')).toHaveCount(3);
    await save(receiver, omitted, 'opfs-restored-after-refresh');
    refreshChecks.push('receiver-opfs-restored-same-room');
    await expect(receiver.getByText('已请求保存', { exact: true }).first()).toBeVisible();
    await layout(receiver, 'relay-opfs-restored-390');

    // Sender leave preserves the receiver's room and received files, including after refresh.
    await leave(sender);
    await expect(receiver.getByTestId('peer-device-name')).toHaveText('等待对方加入');
    await expect(receiver.getByTestId('room-code-display')).toHaveText(code);
    await reload(receiver);
    await expect(receiver.getByTestId('room-code-display')).toHaveText(code);
    await expect(receiver.getByText('房间已结束', { exact: true })).toHaveCount(0);
    await save(receiver, selected[0], 'after-peer-left-and-refresh');
    refreshChecks.push('receiver-after-peer-left-same-room');
    await leave(receiver);
    await assertDeleted(receiver, code);
    await expect.poll(() => storedNames(receiver)).toEqual([]);
  });

  await check('无页面/控制台错误，WSS 帧符合加密协议且无合成明文外泄', async () => {
    expect(errors).toEqual([]);
    for (const value of wire) {
      expect(value.connections).toBeGreaterThan(0);
      expect(value.unexpectedSocket).toBe(false);
      expect(value.malformedEncryptedFrame).toBe(false);
      expect(value.plaintextLeak).toBe(false);
      expect(value.binarySent).toBeGreaterThan(0);
      expect(value.binaryReceived).toBeGreaterThan(0);
    }
    expect(wire.find(value => value.page === 'relay-sender')!.fileBytesSent).toBeGreaterThan(1024 * 1024);
  });
  await check('验收结束后仍为同一目标发布', () => assertRelease(releaseContext, 'after-rooms'));
  completed = true;
} catch (error) {
  writeFileSync(join(artifacts, 'failure.txt'), redact(error));
  console.error(`生产冒烟失败，诊断目录：${artifacts}`);
  throw new Error(redact(error));
} finally {
  const cleanupFailures: string[] = [];
  for (const [index, page] of pages.entries()) {
    try { await leave(page); }
    catch { cleanupFailures.push(`page-${index}: UI leave failed; disconnect grace expiry required`); }
  }
  for (const context of contexts) {
    try { await context.close(); } catch { cleanupFailures.push('context-close failed'); }
  }
  await browser?.close();
  writeFileSync(join(artifacts, 'results.json'), JSON.stringify({
    origin, completed, expectedVersion, expectedCommit, releases, queueChecks, refreshChecks, supportChecks, normalConnectionMode, results, tls, digests, wire, errors,
    syntheticSourceBytes: allSamples.reduce((total, file) => total + file.buffer.length, 0),
    roomsCreated: roomCodes.size, cleanupFailures,
    limitations: [
      '390 CSS px Chromium simulation is not a physical mobile device test.',
      'Both peers run on one test host; cross-device and cross-network traversal remain unverified.',
      'Normal connection mode is observed, not forced; relay is explicitly forced.',
      'No 300 MB public-network test.',
    ],
  }, null, 2));
  if (cleanupFailures.length && completed) throw new Error('验收流程通过，但自建房间清理需检查 results.json');
}
console.log(`生产浏览器冒烟完成：${artifacts}`);
