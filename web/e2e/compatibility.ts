/**
 * Local-only browser-engine acceptance; never uses production or user files.
 * bun x playwright install chromium firefox webkit
 * bun web/e2e/compatibility.ts
 * QUICK_TRANSFER_COMPAT_PROJECT=work/compatibility-baseline bun web/e2e/compatibility.ts
 * Optional QUICK_TRANSFER_COMPAT_FILTER=firefox limits engine pairs by name.
 * QUICK_TRANSFER_COMPAT_PAIRS=firefox-to-webkit,webkit-to-webkit selects exact pairs.
 * QUICK_TRANSFER_COMPAT_WEBKIT_CONTEXT=persistent also tests fresh regular WebKit profiles.
 * Default nonpersistent WebKit contexts deliberately retain restricted-storage failures.
 * Artifacts contain synthetic filenames, hashes and masked screenshots, never leases or keys.
 */
import { chromium, firefox, webkit, expect as playwrightExpect, type Browser, type BrowserContext, type BrowserType, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { verifySupport, type SupportResult } from './support-checks';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const project = resolve(root, process.env.QUICK_TRANSFER_COMPAT_PROJECT ?? '.');
const webkitContext = process.env.QUICK_TRANSFER_COMPAT_WEBKIT_CONTEXT ?? 'nonpersistent';
if (!['nonpersistent', 'persistent'].includes(webkitContext)) throw new Error('WebKit 上下文只能是 nonpersistent 或 persistent');
const selectedPairs = process.env.QUICK_TRANSFER_COMPAT_PAIRS?.split(',').map(value => value.trim()).filter(Boolean);
const validPairs = new Set(['chromium-to-firefox', 'firefox-to-webkit', 'webkit-to-chromium', 'chromium-to-chromium', 'firefox-to-firefox', 'webkit-to-webkit']);
if (selectedPairs?.some(pair => !validPairs.has(pair))) throw new Error('存在不支持的精确引擎组合');
const apiPort = Number(process.env.QUICK_TRANSFER_COMPAT_API_PORT ?? '18788');
const webPort = Number(process.env.QUICK_TRANSFER_COMPAT_WEB_PORT ?? '15174');
if (![apiPort, webPort].every(port => Number.isInteger(port) && port > 1024 && port < 65_536) || apiPort === webPort) throw new Error('隔离端口无效');
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const origin = process.env.QUICK_TRANSFER_COMPAT_URL ?? `http://127.0.0.1:${webPort}`;
const parsedOrigin = new URL(origin);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsedOrigin.hostname) || parsedOrigin.pathname !== '/' || parsedOrigin.search || parsedOrigin.hash || parsedOrigin.username || parsedOrigin.password) {
  throw new Error('兼容验收仅允许本机隔离来源，禁止生产或其他远程地址');
}
if (!existsSync(join(project, 'web/vite.config.ts'))) throw new Error('验收项目缺少网页配置');

const expect = playwrightExpect.configure({ timeout: 20_000 });
const artifacts = join(root, '.artifacts', 'compatibility', new Date().toISOString().replaceAll(':', '-'));
mkdirSync(artifacts, { recursive: true });
const children: ChildProcess[] = [];
const browsers = new Map<EngineName, Browser>();
const secrets = new Set<string>();
const results: PairResult[] = [];
const consoleErrors: { pair: string; side: string; kind: string; message: string }[] = [];
const engines: Record<EngineName, BrowserType> = { chromium, firefox, webkit };
const versions: Partial<Record<EngineName, string>> = {};
function sourceFingerprint() {
  const source = join(project, 'web/src');
  const hash = createHash('sha256');
  const files = readdirSync(source, { recursive: true, encoding: 'utf8' }).filter(name => /\.(tsx?|css)$/.test(name) && !name.endsWith('.test.ts')).sort();
  for (const name of files) hash.update(name).update(readFileSync(join(source, name)));
  return hash.digest('hex');
}
const sourceBefore = sourceFingerprint();
let sourceAfter = sourceBefore;
type EngineName = 'chromium' | 'firefox' | 'webkit';
interface Sample { name: string; mimeType: string; buffer: Buffer }
interface PairResult {
  pair: string;
  status: 'passed' | 'failed';
  seconds: number;
  receiverCapabilities?: { opfsDirectory: boolean; writableStream: boolean; secureContext: boolean; userAgent: string };
  receiverStorageProbe?: { available: boolean; errorName?: string; errorMessage?: string };
  receiveStorage?: 'opfs' | 'memory' | 'mixed';
  restoredAfterRefresh?: boolean;
  refreshFiles?: { name: string; recoverable: boolean; restored: boolean }[];
  filePayloadBytes?: number;
  downloads?: { name: string; bytes: number; sha256: string; phase: string }[];
  error?: string;
  cleanupErrors?: string[];
  support?: SupportResult;
}
const samples: Sample[] = [
  { name: '兼容验收 中文空格.txt', mimeType: 'text/plain', buffer: Buffer.from('独立浏览器引擎的合成验收文件，不含用户数据。\n'.repeat(160)) },
  { name: '兼容验收-零字节.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(0) },
  { name: '兼容验收-先不选择再单项发送-长中文二进制文件名.bin', mimeType: 'application/octet-stream', buffer: Buffer.from(Array.from({ length: 193_271 }, (_, index) => (index * 31 + 7) % 256)) },
];

function redact(value: unknown) {
  let text = String(value);
  for (const secret of secrets) text = text.replaceAll(secret, '[redacted]');
  return text.replaceAll(/\b\d{8}\b/g, '[room]').replaceAll(/[A-Za-z0-9_-]{43,}/g, '[redacted]');
}
function digest(bytes: Uint8Array) { return createHash('sha256').update(bytes).digest('hex'); }
function row(page: Page, name: string) { return page.locator(`[data-file-name=${JSON.stringify(name)}]`); }
function link(page: Page, name: string) { return page.locator(`a[download=${JSON.stringify(name)}]`); }

function start(command: string, args: string[], name: string, env: Record<string, string | undefined> = {}) {
  const log = join(artifacts, `${name}.log`);
  const descriptor = openSync(log, 'w');
  const child = spawn(command, args, { cwd: project, env: { ...process.env, ...env }, stdio: ['ignore', descriptor, descriptor] });
  closeSync(descriptor);
  children.push(child);
  return { child, log };
}
async function finished(child: ChildProcess) {
  if (child.exitCode !== null) {
    if (child.exitCode !== 0) throw new Error(`子进程退出码 ${child.exitCode}`);
    return;
  }
  await new Promise<void>((success, failure) => {
    child.once('error', failure);
    child.once('exit', code => code === 0 ? success() : failure(new Error(`子进程退出码 ${code}`)));
  });
}
async function ready(url: string, child: ChildProcess, log: string) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(readFileSync(log, 'utf8').slice(-4_000));
    try { if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return; } catch { /* Starting. */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`本机服务未就绪：${url}`);
}
async function requireFreePort(port: number) {
  await new Promise<void>((success, failure) => {
    const server = createServer();
    server.once('error', failure);
    server.listen(port, '127.0.0.1', () => server.close(error => error ? failure(error) : success()));
  });
}

async function layout(page: Page, pair: string, state: string) {
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const dimensions = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
    expect(dimensions.content).toBeLessThanOrEqual(dimensions.viewport + 1);
    await page.screenshot({ path: join(artifacts, `${pair}-${state}-${width}.png`), fullPage: true, mask: [page.getByTestId('room-code-display')], maskColor: '#d4d4d4' });
  }
  await page.setViewportSize({ width: 390, height: 844 });
}
async function fileId(page: Page, name: string) {
  const value = await row(page, name).getAttribute('data-testid');
  expect(value).toMatch(/^file-row-[a-f0-9]{32}$/);
  return value!.slice('file-row-'.length);
}
async function connectReady(sender: Page, receiver: Page) {
  for (const page of [sender, receiver]) {
    await expect(page.getByText('可以传输文件', { exact: true })).toBeVisible();
    await expect(page.getByTestId('connection-mode')).toHaveText('加密中转');
    await expect(page.getByTestId('confirm-peer')).toHaveCount(0);
    await expect(page.getByTestId('verification-code')).toHaveCount(0);
  }
}
async function reload(page: Page) {
  const accept = async (dialog: import('@playwright/test').Dialog) => { if (dialog.type() === 'beforeunload') await dialog.accept(); else await dialog.dismiss(); };
  page.on('dialog', accept);
  try { await page.reload(); } finally { page.off('dialog', accept); }
}
async function leave(page: Page) {
  if (page.isClosed() || !(await page.getByTestId('leave-room').isVisible())) return;
  await page.getByTestId('leave-room').click();
  const confirmation = page.getByTestId('confirm-leave-room');
  await expect.poll(async () => await confirmation.isVisible() || await page.getByTestId('create-room').isVisible()).toBe(true);
  if (await confirmation.isVisible()) await confirmation.click();
  await expect(page.getByTestId('create-room')).toBeVisible();
}
async function save(page: Page, sample: Sample, result: PairResult, phase: string) {
  await expect(link(page, sample.name)).toBeVisible({ timeout: 45_000 });
  const downloadEvent = page.waitForEvent('download');
  await link(page, sample.name).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toBe(sample.name);
  const destination = join(artifacts, `${result.pair}-download.bin`);
  try {
    await download.saveAs(destination);
    expect(await download.failure()).toBeNull();
    const bytes = readFileSync(destination);
    expect(bytes.length).toBe(sample.buffer.length);
    expect(digest(bytes)).toBe(digest(sample.buffer));
    result.downloads!.push({ name: sample.name, bytes: bytes.length, sha256: digest(bytes), phase });
  } finally {
    if (existsSync(destination)) unlinkSync(destination);
    await download.delete();
  }
}
async function savedResultFiles(page: Page): Promise<{ id: string; storageKey?: string; status: string }[]> {
  return page.evaluate(() => {
    const saved = JSON.parse(sessionStorage.getItem('quick-transfer.room.v1')!);
    return saved.files.map((file: { id: string; storageKey?: string; status: string }) => ({ id: file.id, storageKey: file.storageKey, status: file.status }));
  });
}

async function exercise(senderName: EngineName, receiverName: EngineName) {
  const pair = `${senderName}-to-${receiverName}`;
  if (selectedPairs && !selectedPairs.includes(pair)) return;
  if (process.env.QUICK_TRANSFER_COMPAT_FILTER && !pair.includes(process.env.QUICK_TRANSFER_COMPAT_FILTER)) return;
  const result: PairResult = { pair, status: 'failed', seconds: 0, downloads: [], cleanupErrors: [] };
  results.push(result);
  const started = performance.now();
  const contexts: BrowserContext[] = [];
  const generatedProfiles: string[] = [];
  const pages: Page[] = [];
  let payloadBytes = 0;
  try {
    for (const [engine, side] of [[senderName, 'sender'], [receiverName, 'receiver']] as const) {
      const browser = browsers.get(engine);
      if (!browser) throw new Error(`浏览器引擎 ${engine} 未能启动`);
      const options = { acceptDownloads: true, viewport: side === 'sender' ? { width: 1280, height: 900 } : { width: 390, height: 844 }, serviceWorkers: 'block' as const };
      let context: BrowserContext;
      if (engine === 'webkit' && webkitContext === 'persistent') {
        const profile = join(artifacts, `${pair}-${side}-profile`);
        generatedProfiles.push(profile);
        context = await webkit.launchPersistentContext(profile, { ...options, headless: true });
      } else context = await browser.newContext(options);
      contexts.push(context);
      await context.addInitScript(() => {
        Object.defineProperty(window, 'RTCPeerConnection', { configurable: true, value: class { constructor() { throw new Error('Compatibility acceptance: force encrypted relay'); } } });
      });
      const page = await context.newPage();
      pages.push(page);
      page.on('pageerror', error => consoleErrors.push({ pair, side, kind: 'pageerror', message: redact(error.message) }));
      page.on('console', message => { if (message.type() === 'error') consoleErrors.push({ pair, side, kind: 'console-error', message: redact(`${message.text()} ${message.location().url}`) }); });
      page.on('websocket', socket => {
        const url = new URL(socket.url());
        if (url.hostname !== parsedOrigin.hostname || url.port !== parsedOrigin.port) throw new Error('出现非本机同源 WebSocket');
        if (side === 'sender' && url.pathname === '/api/socket') socket.on('framesent', event => {
          if (typeof event.payload !== 'string' && event.payload[0] === 1 && event.payload[1] === 1) payloadBytes += event.payload.length - 38;
        });
      });
    }
    const [sender, receiver] = pages;
    await Promise.all([sender.goto(origin), receiver.goto(origin)]);
    result.receiverCapabilities = await receiver.evaluate(() => ({
      opfsDirectory: typeof navigator.storage?.getDirectory === 'function',
      writableStream: typeof globalThis.FileSystemFileHandle?.prototype?.createWritable === 'function',
      secureContext: isSecureContext,
      userAgent: navigator.userAgent,
    }));
    expect(result.receiverCapabilities.secureContext).toBe(true);
    await layout(receiver, pair, 'home');
    await sender.getByTestId('file-input').setInputFiles(samples);
    await sender.getByTestId('create-room').click();
    await expect(sender.getByTestId('room-code-display')).toHaveText(/^\d{8}$/);
    const code = await sender.getByTestId('room-code-display').innerText();
    secrets.add(code);
    // Credentials stay in the page. Only add them to redaction; never print or persist them.
    for (const page of pages) {
      if (page === receiver) {
        await page.getByTestId('room-code').fill(code);
        await page.getByTestId('join-room').click();
      }
      await expect(page.getByTestId('room-code-display')).toHaveText(code);
      const token = await page.evaluate(() => JSON.parse(sessionStorage.getItem('quick-transfer.room.v1')!).lease.token as string);
      secrets.add(token);
      await expect(page).toHaveURL(`${parsedOrigin.origin}/#/room/${code}`);
    }
    await connectReady(sender, receiver);
    await sender.getByTestId('send-files').click();
    await expect(receiver.getByTestId('accept-transfer')).toBeVisible();
    expect(payloadBytes).toBe(0);
    const ids = await Promise.all(samples.map(sample => fileId(receiver, sample.name)));
    await receiver.getByTestId('select-all-files').uncheck();
    await expect(receiver.getByTestId('accept-transfer')).toBeDisabled();
    for (const id of ids.slice(0, 2)) await receiver.getByTestId(`file-select-${id}`).check();
    await layout(receiver, pair, 'partial-offer');
    await receiver.getByTestId('accept-transfer').click();
    await expect(receiver.locator('a[download]')).toHaveCount(2);
    for (const page of pages) await expect(page.getByTestId(`file-row-${ids[2]}`)).toContainText('未选择');
    expect(payloadBytes).toBe(samples[0].buffer.length);
    const initialResults = await savedResultFiles(receiver);
    const stored = initialResults.filter(file => file.storageKey);
    result.receiveStorage = stored.length === 2 ? 'opfs' : stored.length === 0 ? 'memory' : 'mixed';
    expect(initialResults.find(file => file.id === ids[2])?.storageKey).toBeUndefined();
    if (stored.length < 2) await expect(receiver.getByTestId('save-note')).toContainText('内存副本无法跨刷新保留');
    else await expect(receiver.getByTestId('save-note')).not.toContainText('内存副本无法跨刷新保留');
    const originalLinks = await Promise.all(samples.slice(0, 2).map(sample => link(receiver, sample.name).getAttribute('href')));
    for (const sample of samples.slice(0, 2)) await save(receiver, sample, result, 'partial-selection');

    await sender.getByTestId(`retry-file-${ids[2]}`).click();
    await expect(receiver.locator('input[data-testid^="file-select-"]')).toHaveCount(1);
    await expect(receiver.getByTestId(`file-select-${ids[2]}`)).toBeChecked();
    await receiver.getByTestId('accept-transfer').click();
    await save(receiver, samples[2], result, 'retry-omitted-only');
    for (let index = 0; index < 2; index++) await expect(link(receiver, samples[index].name)).toHaveAttribute('href', originalLinks[index]!);
    result.filePayloadBytes = payloadBytes;
    expect(payloadBytes).toBe(samples.reduce((total, file) => total + file.buffer.length, 0));
    await layout(receiver, pair, 'complete');

    // The engine sets recoverable=Boolean(storageKey) for each completed copy. Inspect
    // those persisted results individually; a browser can keep both OPFS and memory files.
    const completed = await savedResultFiles(receiver);
    const recoverableIds = new Set(completed.filter(file => file.storageKey).map(file => file.id));
    result.receiveStorage = recoverableIds.size === samples.length ? 'opfs' : recoverableIds.size === 0 ? 'memory' : 'mixed';
    result.refreshFiles = samples.map((sample, index) => ({ name: sample.name, recoverable: recoverableIds.has(ids[index]), restored: false }));
    if (recoverableIds.size < samples.length) await expect(receiver.getByTestId('save-note')).toContainText('内存副本无法跨刷新保留');
    else await expect(receiver.getByTestId('save-note')).not.toContainText('内存副本无法跨刷新保留');
    if (process.env.QUICK_TRANSFER_COMPAT_SUPPORT === '1') {
      result.support = await verifySupport(receiver, { artifacts, prefix: pair, deniedClipboard: true,
        version: process.env.QUICK_TRANSFER_SUPPORT_VERSION ?? '0.1.1',
        forbidden: samples.map(sample => sample.name),
        onBrowserError: message => consoleErrors.push({ pair, side: 'support', kind: 'browser-error', message: redact(message) }),
      });
    }

    await reload(receiver);
    await expect(receiver.getByTestId('room-code-display')).toHaveText(code);
    await connectReady(sender, receiver);
    await expect(receiver.locator('a[download]')).toHaveCount(recoverableIds.size);
    for (let index = 0; index < samples.length; index++) {
      const status = result.refreshFiles[index];
      if (status.recoverable) {
        await save(receiver, samples[index], result, 'opfs-restored-after-refresh');
        status.restored = true;
      } else {
        // !recoverable memory copies disappear on reload: show an honest failure,
        // retain the logical result and room, and offer no fictitious download.
        await expect(link(receiver, samples[index].name)).toHaveCount(0);
        await expect(receiver.getByTestId(`file-row-${ids[index]}`)).toContainText('未保留完整接收副本');
        await expect(row(receiver, samples[index].name)).toHaveCount(1);
      }
    }
    result.restoredAfterRefresh = result.refreshFiles.every(file => file.restored);
    await layout(receiver, pair, 'after-refresh');
    expect(consoleErrors.filter(error => error.pair === pair)).toEqual([]);
    result.status = 'passed';
  } catch (error) {
    result.error = redact(error);
    if (pages[1]) {
      try {
        result.receiverStorageProbe = await pages[1].evaluate(async () => {
          try {
            if (typeof navigator.storage?.getDirectory !== 'function') return { available: false };
            await navigator.storage.getDirectory();
            return { available: true };
          } catch (error) {
            return { available: false, errorName: error instanceof Error ? error.name : '', errorMessage: String(error) };
          }
        });
      } catch { /* Preserve failures if the page itself is no longer readable. */ }
    }
    for (const [index, page] of pages.entries()) {
      try { await layout(page, pair, `failure-${index}`); } catch { /* Preserve the original failure. */ }
      try { writeFileSync(join(artifacts, `${pair}-failure-${index}.txt`), redact(await page.locator('body').innerText())); } catch { /* Crashed pages may be unavailable. */ }
    }
  } finally {
    for (const [index, page] of pages.entries()) {
      try { await leave(page); } catch { result.cleanupErrors!.push(`page-${index}: leave failed; local server teardown will release room`); }
    }
    for (const context of contexts) {
      try { await context.close(); } catch { result.cleanupErrors!.push('browser context close failed'); }
    }
    for (const profile of generatedProfiles) rmSync(profile, { recursive: true, force: true });
    if (result.cleanupErrors!.length) result.status = 'failed';
    result.seconds = Math.round((performance.now() - started) / 100) / 10;
    console.log(`${result.status === 'passed' ? '通过' : '失败'}：${pair}，存储 ${result.receiveStorage ?? '未到接收阶段'}，${result.seconds}s`);
  }
}

try {
  if (!process.env.QUICK_TRANSFER_COMPAT_URL) {
    await requireFreePort(apiPort);
    await requireFreePort(webPort);
    const build = start('cargo', ['build', '--locked', '--offline', '-p', 'quick-transfer-server', '--target-dir', join(root, 'target')], 'build');
    await finished(build.child);
    const api = start(join(root, 'target/debug/quick-transfer-server'), [], 'server', { QUICK_TRANSFER_BIND: `127.0.0.1:${apiPort}`, QUICK_TRANSFER_ORIGIN: origin, QUICK_TRANSFER_TRUSTED_PROXIES: '' });
    await ready(`${apiOrigin}/health`, api.child, api.log);
    const web = start('bun', ['x', 'vite', '--config', 'web/vite.config.ts', '--host', '127.0.0.1', '--port', String(webPort), '--bypass-lock'], 'web', { QUICK_TRANSFER_BACKEND: apiOrigin });
    await ready(origin, web.child, web.log);
  }
  for (const name of Object.keys(engines) as EngineName[]) {
    try {
      const browser = await engines[name].launch({ headless: true });
      browsers.set(name, browser);
      versions[name] = browser.version();
    } catch (error) { writeFileSync(join(artifacts, `${name}-launch-failure.txt`), redact(error)); }
  }
  for (const [sender, receiver] of [['chromium', 'firefox'], ['firefox', 'webkit'], ['webkit', 'chromium']] as const) await exercise(sender, receiver);
  for (const name of Object.keys(engines) as EngineName[]) await exercise(name, name);
} finally {
  for (const browser of browsers.values()) await browser.close();
  for (const child of [...children].reverse()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill('SIGTERM');
    await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), new Promise<void>(resolve => setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000))]);
  }
  sourceAfter = sourceFingerprint();
  writeFileSync(join(artifacts, 'results.json'), JSON.stringify({
    origin, project, baselineCommit: existsSync(join(project, 'BASELINE_COMMIT')) ? readFileSync(join(project, 'BASELINE_COMMIT'), 'utf8').trim() : null,
    versions, webkitContext, sourceBefore, sourceAfter, sourceChanged: sourceBefore !== sourceAfter, results, consoleErrors,
    limitations: ['Desktop browser engines on one Mac; not iPhone/Android hardware or cross-network acceptance.', 'Only small synthetic files over local encrypted relay; no production traffic or 300 MB test.'],
  }, null, 2));
}
console.log(`兼容验收报告：${artifacts}`);
if (sourceBefore !== sourceAfter) throw new Error('验收期间网页源码发生变化，不能把这轮结果作为稳定版本的验收');
if (!results.length || results.some(result => result.status !== 'passed')) throw new Error('存在真实浏览器兼容验收失败，详见报告；未隐藏或跳过失败');
