/** Local Chromium fault acceptance. No production URLs, user files or mocked engine state.
 * bun web/e2e/network-smoke.ts
 * Optional QUICK_TRANSFER_NETWORK_FILTER=http|websocket|rtc selects a case.
 * HTTP is held by a Playwright route; WS drops real server replies; RTC closes a real PC.
 */
import { chromium, expect as playwrightExpect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const project = resolve(root, process.env.QUICK_TRANSFER_NETWORK_PROJECT ?? '.');
const origin = 'http://127.0.0.1:15175';
const apiOrigin = 'http://127.0.0.1:18789';
// There is intentionally no remote URL override.
const artifacts = join(root, '.artifacts', 'network-smoke', new Date().toISOString().replaceAll(':', '-'));
mkdirSync(artifacts, { recursive: true });
const expect = playwrightExpect.configure({ timeout: 20_000 });
const children: ChildProcess[] = [];
const secrets = new Set<string>();
const results: { name: string; passed: boolean; seconds: number; error?: string; observations: Record<string, unknown> }[] = [];
const errors: { name: string; type: string; message: string }[] = [];
let browser: Browser | undefined;
function fingerprint() {
  const hash = createHash('sha256');
  for (const file of readdirSync(join(project, 'web/src'), { recursive: true, encoding: 'utf8' }).filter(file => /\.(tsx?|css)$/.test(file) && !file.endsWith('.test.ts')).sort()) hash.update(file).update(readFileSync(join(project, 'web/src', file)));
  return hash.digest('hex');
}
const sourceBefore = fingerprint();
let sourceAfter = sourceBefore;
function redact(value: unknown) {
  let text = String(value);
  for (const secret of secrets) text = text.replaceAll(secret, '[redacted]');
  return text.replaceAll(/\b\d{8}\b/g, '[room]').replaceAll(/[A-Za-z0-9_-]{43,}/g, '[redacted]');
}
const sample = { name: '网络故障验收-已完成.txt', mimeType: 'text/plain', buffer: Buffer.from('只用于本机故障验收的合成内容。'.repeat(100)) };
const second = { name: '网络故障验收-中断后重发.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(1024 * 1024, 71) };
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function fileLink(page: Page, name: string) { return page.locator(`a[download=${JSON.stringify(name)}]`); }
function fileRow(page: Page, name: string) { return page.locator(`[data-file-name=${JSON.stringify(name)}]`); }
function start(command: string, args: string[], name: string, env: Record<string, string> = {}) {
  const log = join(artifacts, `${name}.log`), fd = openSync(log, 'w');
  const child = spawn(command, args, { cwd: project, env: { ...process.env, ...env }, stdio: ['ignore', fd, fd] });
  closeSync(fd); children.push(child); return { child, log };
}
async function ready(url: string, child: ChildProcess, log: string) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(readFileSync(log, 'utf8').slice(-4000));
    try { if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return; } catch { /* Starting. */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('本机隔离服务未就绪');
}
async function freePort(port: number) {
  await new Promise<void>((yes, no) => { const server = createServer(); server.once('error', no); server.listen(port, '127.0.0.1', () => server.close(error => error ? no(error) : yes())); });
}
async function screenshot(page: Page, name: string) {
  const size = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
  expect(size.content).toBeLessThanOrEqual(size.viewport + 1);
  await page.screenshot({ path: join(artifacts, `${name}.png`), fullPage: true, mask: [page.getByTestId('room-code-display')], maskColor: '#d4d4d4' });
}
async function leave(page: Page) {
  if (page.isClosed() || !(await page.getByTestId('leave-room').isVisible())) return;
  await page.getByTestId('leave-room').click();
  const confirm = page.getByTestId('confirm-leave-room');
  await expect.poll(async () => await confirm.isVisible() || await page.getByTestId('create-room').isVisible()).toBe(true);
  if (await confirm.isVisible()) await confirm.click();
  await expect(page.getByTestId('create-room')).toBeVisible();
}
async function save(page: Page, file: typeof sample, observations: Record<string, unknown>, label: string) {
  await expect(fileLink(page, file.name)).toBeVisible();
  const downloading = page.waitForEvent('download');
  await fileLink(page, file.name).click();
  const download = await downloading, destination = join(artifacts, 'synthetic-download.bin');
  try {
    await download.saveAs(destination);
    expect(await download.failure()).toBeNull();
    expect(digest(readFileSync(destination))).toBe(digest(file.buffer));
    observations[label] = { bytes: file.buffer.length, sha256: digest(file.buffer) };
  } finally { if (existsSync(destination)) unlinkSync(destination); await download.delete(); }
}
async function connected(sender: Page, receiver: Page, mode: string) {
  for (const page of [sender, receiver]) {
    await expect(page.getByText('可以传输文件', { exact: true })).toBeVisible();
    await expect(page.getByTestId('connection-mode')).toHaveText(mode);
  }
}
async function joinPeer(sender: Page, receiver: Page, mode = '加密中转') {
  await expect(sender.getByTestId('room-code-display')).toHaveText(/^\d{8}$/);
  const code = await sender.getByTestId('room-code-display').innerText(); secrets.add(code);
  await receiver.getByTestId('room-code').fill(code);
  await receiver.getByTestId('join-room').click();
  await connected(sender, receiver, mode);
  for (const page of [sender, receiver]) {
    secrets.add(await page.evaluate(() => JSON.parse(sessionStorage.getItem('quick-transfer.room.v1')!).lease.token as string));
    await expect(page).toHaveURL(`${origin}/#/room/${code}`);
  }
  return code;
}
interface Scope { pages: Page[]; contexts: BrowserContext[]; after: (() => void | Promise<void>)[]; observations: Record<string, unknown> }
async function pageFor(scope: Scope, name: string, relay = true, slow = false) {
  const context = await browser!.newContext({ acceptDownloads: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  scope.contexts.push(context);
  if (relay) await context.addInitScript(() => { Object.defineProperty(window, 'RTCPeerConnection', { configurable: true, value: class { constructor() { throw new Error('Network test: force relay'); } } }); });
  else await context.addInitScript(() => {
    const Original = window.RTCPeerConnection;
    const tracked = window as unknown as { __networkPeers: RTCPeerConnection[] }; tracked.__networkPeers = [];
    Object.defineProperty(window, 'RTCPeerConnection', { configurable: true, value: class extends Original { constructor(config?: RTCConfiguration) { super(config); tracked.__networkPeers.push(this); } } });
  });
  if (slow) await context.addInitScript(() => {
    const prototype = globalThis.FileSystemWritableFileStream?.prototype;
    if (!prototype) return;
    const write = prototype.write;
    prototype.write = async function(data) { await new Promise(resolve => setTimeout(resolve, 100)); return write.call(this, data); };
  });
  const page = await context.newPage(); scope.pages.push(page);
  page.on('pageerror', error => errors.push({ name, type: 'pageerror', message: redact(error.message) }));
  page.on('console', message => { if (message.type() === 'error') errors.push({ name, type: 'console-error', message: redact(`${message.text()} ${message.location().url}`) }); });
  return page;
}
async function check(name: string, work: (scope: Scope) => Promise<void>) {
  if (process.env.QUICK_TRANSFER_NETWORK_FILTER && !name.includes(process.env.QUICK_TRANSFER_NETWORK_FILTER)) return;
  const started = performance.now(), result = { name, passed: false, seconds: 0, observations: {} as Record<string, unknown>, error: undefined as string | undefined };
  results.push(result);
  const scope: Scope = { pages: [], contexts: [], after: [], observations: result.observations };
  try { await work(scope); expect(errors.filter(error => error.name === name)).toEqual([]); result.passed = true; }
  catch (error) {
    result.error = redact(error);
    for (const [index, page] of scope.pages.entries()) {
      try { await screenshot(page, `${name}-failed-${index}`); writeFileSync(join(artifacts, `${name}-failed-${index}.txt`), redact(await page.locator('body').innerText())); } catch { /* Preserve the original failure. */ }
    }
  } finally {
    for (const cleanup of scope.after) await cleanup();
    for (const page of scope.pages) { try { await leave(page); } catch { result.passed = false; result.observations.cleanupFailure = 'UI leave failed; isolated server teardown releases own room'; } }
    for (const context of scope.contexts) await context.close();
    result.seconds = Math.round((performance.now() - started) / 100) / 10;
    console.log(`${result.passed ? '通过' : '失败'}：${name}（${result.seconds}s）`);
  }
}

try {
  await freePort(18789); await freePort(15175);
  const build = start('cargo', ['build', '--locked', '--offline', '-p', 'quick-transfer-server', '--target-dir', join(root, 'target')], 'build');
  await new Promise<void>((yes, no) => { build.child.once('error', no); build.child.once('exit', code => code === 0 ? yes() : no(new Error('本机服务构建失败'))); });
  const api = start(join(root, 'target/debug/quick-transfer-server'), [], 'server', { QUICK_TRANSFER_BIND: '127.0.0.1:18789', QUICK_TRANSFER_ORIGIN: origin, QUICK_TRANSFER_TRUSTED_PROXIES: '' });
  await ready(`${apiOrigin}/health`, api.child, api.log);
  const web = start('bun', ['x', 'vite', '--config', 'web/vite.config.ts', '--host', '127.0.0.1', '--port', '15175', '--bypass-lock'], 'web', { QUICK_TRANSFER_BACKEND: apiOrigin });
  await ready(origin, web.child, web.log);
  browser = await chromium.launch({ headless: true });

  await check('http-config-timeout', async scope => {
    const sender = await pageFor(scope, 'http-config-timeout'), receiver = await pageFor(scope, 'http-config-timeout');
    let release!: () => void, held = 0, creates = 0;
    const gate = new Promise<void>(resolve => { release = resolve; }); scope.after.push(release);
    await sender.route('**/api/config', async route => {
      if (held++ === 0) { await gate; try { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ stunUrls: [], maxFileSize: 300_000_000, maxFiles: 32 }) }); } catch { /* First fetch was deliberately aborted by its deadline. */ } }
      else await route.continue();
    });
    sender.on('request', request => { if (new URL(request.url()).pathname === '/api/rooms' && request.method() === 'POST') creates++; });
    await Promise.all([sender.goto(origin), receiver.goto(origin)]);
    await sender.getByTestId('file-input').setInputFiles([sample]);
    await sender.getByTestId('create-room').click();
    await expect(sender.getByRole('alert')).toContainText('网络请求超时', { timeout: 15_000 });
    await expect(sender.getByTestId('create-room')).toBeEnabled(); expect(creates).toBe(0);
    await screenshot(sender, 'http-timeout-retry-390');
    release();
    await sender.getByTestId('create-room').click();
    await joinPeer(sender, receiver); expect(creates).toBe(1);
    await sender.getByTestId('send-files').click(); await receiver.getByTestId('accept-transfer').click();
    await save(receiver, sample, scope.observations, 'after-timeout-retry');
    scope.observations.heldConfigs = 1; scope.observations.roomCreates = creates;
  });

  await check('websocket-blackhole-recovery', async scope => {
    const sender = await pageFor(scope, 'websocket-blackhole-recovery'), receiver = await pageFor(scope, 'websocket-blackhole-recovery');
    let blackhole = false, connections = 0, droppedPongs = 0, creates = 0;
    await sender.routeWebSocket('**/api/socket', route => {
      const index = ++connections, server = route.connectToServer();
      server.onMessage(message => {
        if (blackhole && index === 1) { if (typeof message === 'string' && JSON.parse(message).type === 'pong') droppedPongs++; return; }
        route.send(message);
      });
    });
    sender.on('request', request => { if (new URL(request.url()).pathname === '/api/rooms' && request.method() === 'POST') creates++; });
    await Promise.all([sender.goto(origin), receiver.goto(origin)]);
    await sender.getByTestId('file-input').setInputFiles([sample]); await sender.getByTestId('create-room').click();
    const code = await joinPeer(sender, receiver);
    await sender.getByTestId('send-files').click(); await receiver.getByTestId('accept-transfer').click();
    await save(receiver, sample, scope.observations, 'before-blackhole');
    await receiver.goto('about:blank');
    await expect(sender.getByTestId('retry-connection')).toBeVisible();
    blackhole = true;
    const probing = Date.now(); await sender.getByTestId('retry-connection').click();
    await expect(sender.getByText('正在确认本页连接。', { exact: true })).toBeVisible();
    await expect.poll(() => droppedPongs).toBeGreaterThan(0);
    await expect.poll(() => connections, { timeout: 25_000 }).toBeGreaterThanOrEqual(2);
    expect(Date.now() - probing).toBeGreaterThanOrEqual(14_000);
    blackhole = false;
    await receiver.goto(origin); await connected(sender, receiver, '加密中转');
    await expect(sender).toHaveURL(`${origin}/#/room/${code}`); await expect(receiver).toHaveURL(`${origin}/#/room/${code}`);
    expect(creates).toBe(1);
    await save(receiver, sample, scope.observations, 'after-blackhole-recovery');
    scope.observations.connections = connections; scope.observations.droppedPongs = droppedPongs; scope.observations.roomCreates = creates;
    await screenshot(receiver, 'websocket-recovered-same-room-390');
  });

  await check('rtc-interruption-preserves-success', async scope => {
    const sender = await pageFor(scope, 'rtc-interruption-preserves-success', false), receiver = await pageFor(scope, 'rtc-interruption-preserves-success', false, true);
    await Promise.all([sender.goto(origin), receiver.goto(origin)]);
    await sender.getByTestId('file-input').setInputFiles([sample, second]); await sender.getByTestId('create-room').click();
    const code = await joinPeer(sender, receiver, '直连');
    await sender.getByTestId('send-files').click(); await receiver.getByTestId('accept-transfer').click();
    await expect(fileLink(receiver, sample.name)).toBeVisible();
    const firstUrl = await fileLink(receiver, sample.name).getAttribute('href');
    await expect(receiver.getByRole('progressbar', { name: `${second.name}传输进度`, exact: true })).toBeVisible();
    const closed = await sender.evaluate(() => { const peers = (window as unknown as { __networkPeers: RTCPeerConnection[] }).__networkPeers; const open = peers.filter(peer => peer.connectionState !== 'closed'); open.forEach(peer => peer.close()); return open.length; });
    expect(closed).toBeGreaterThan(0);
    for (const page of [sender, receiver]) {
      await expect(fileRow(page, second.name)).toContainText('传输失败');
      await expect(fileRow(page, second.name)).toContainText('中断');
      await expect(page.getByTestId('room-code-display')).toHaveText(code);
    }
    await expect(fileLink(receiver, sample.name)).toHaveAttribute('href', firstUrl!);
    await expect(sender.getByTestId('connection-mode')).toHaveText('加密中转');
    await screenshot(receiver, 'rtc-interrupted-first-preserved-390');
    await save(receiver, sample, scope.observations, 'first-preserved');
    const id = (await fileRow(sender, second.name).getAttribute('data-testid'))!.slice('file-row-'.length);
    await sender.getByTestId(`retry-file-${id}`).click();
    await expect(receiver.locator('input[data-testid^="file-select-"]')).toHaveCount(1);
    await receiver.getByTestId('accept-transfer').click(); await save(receiver, second, scope.observations, 'interrupted-retried-over-relay');
    await expect(fileLink(receiver, sample.name)).toHaveAttribute('href', firstUrl!);
    scope.observations.nativePeerConnectionsClosed = closed; scope.observations.retryMode = 'encrypted-relay';
    await screenshot(receiver, 'rtc-retry-complete-390');
  });
} finally {
  await browser?.close();
  for (const child of [...children].reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill('SIGTERM');
    await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), new Promise<void>(resolve => setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000))]);
  }
  sourceAfter = fingerprint();
  writeFileSync(join(artifacts, 'results.json'), JSON.stringify({ origin, project, sourceBefore, sourceAfter, sourceChanged: sourceBefore !== sourceAfter, results, errors, limitations: ['Real Chromium engine on one Mac, not Windows/iPhone hardware.', 'Only local synthetic traffic; faults injected at actual browser network APIs, no private engine state mutation.'] }, null, 2));
}
console.log(`真实浏览器故障报告：${artifacts}`);
if (sourceBefore !== sourceAfter || !results.length || results.some(result => !result.passed)) throw new Error('存在浏览器故障验收失败或运行期间源码变动，详见报告');
