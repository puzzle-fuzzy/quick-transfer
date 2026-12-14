import { expect as playwrightExpect, type Page } from '@playwright/test';
import { join } from 'node:path';

const expect = playwrightExpect.configure({ timeout: 15_000 });
export interface SupportOptions {
  artifacts: string;
  prefix: string;
  version?: string;
  commit?: string;
  forbidden?: string[];
  deniedClipboard?: boolean;
  onBrowserError?: (message: string) => void;
}
export interface SupportResult { pages: string[]; diagnostics: boolean; copied: boolean; deniedClipboard?: boolean; lateClipboard?: string[]; focusReturned?: boolean; newHttpRequests: number; layoutDeltas?: { state: string; width: number; maxPixels: number }[] }
async function capture(page: Page, options: SupportOptions, state: string) {
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const size = await page.evaluate(() => ({ width: innerWidth, content: document.documentElement.scrollWidth }));
    expect(size.content).toBeLessThanOrEqual(size.width + 1);
    await page.screenshot({ path: join(options.artifacts, `${options.prefix}-${state}-${width}.png`), fullPage: true, style: '[data-testid="room-code-display"] { visibility: hidden !important; }' });
  }
  await page.setViewportSize({ width: 390, height: 844 });
}

async function dialogGeometry(page: Page) {
  const frames: Record<number, number[]> = {};
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    frames[width] = await page.locator('dialog[open]').evaluate(dialog => [dialog, ...dialog.querySelectorAll('.dialog-actions button')].flatMap(element => {
      const bounds = element.getBoundingClientRect(); return [bounds.x, bounds.y, bounds.width, bounds.height];
    }));
  }
  await page.setViewportSize({ width: 390, height: 844 });
  return frames;
}
async function stableFeedback(page: Page, baseline: Record<number, number[]>, result: SupportResult, state: string) {
  const current = await dialogGeometry(page);
  for (const width of [1280, 390, 320]) {
    const delta = Math.max(...current[width].map((value, index) => Math.abs(value - baseline[width][index])));
    result.layoutDeltas ??= [];
    result.layoutDeltas.push({ state, width, maxPixels: Math.round(delta * 100) / 100 });
    expect(delta, `${state}: dialog/buttons must keep their position at ${width}px`).toBeLessThanOrEqual(1);
  }
}

async function informationPage(page: Page, options: SupportOptions, name: string, path: string) {
  const address = page.url(), entry = page.getByRole('link', { name, exact: true });
  await expect(entry).toHaveAttribute('href', path);
  await expect(entry).toHaveAttribute('target', '_blank');
  await expect(entry).toHaveAttribute('rel', /noopener/);
  const opening = page.context().waitForEvent('page');
  await entry.click();
  const popup = await opening;
  popup.on('pageerror', error => options.onBrowserError?.(error.message));
  popup.on('console', message => { if (message.type() === 'error') options.onBrowserError?.(message.text()); });
  try {
    await popup.waitForLoadState('networkidle');
    await expect(popup).toHaveURL(new URL(path, address).href);
    await expect(popup.getByRole('heading', { name, exact: true })).toBeVisible();
    expect(await popup.evaluate(() => opener === null)).toBe(true);
    await capture(popup, options, path.replaceAll(/[/.]/g, '-'));
    await expect(page).toHaveURL(address);
  } finally { await popup.close(); }
}

function validateReport(text: string, forbidden: string[], options: SupportOptions) {
  // Do this before any assertion can print a report containing a forbidden value.
  if (forbidden.some(value => value.length > 3 && text.includes(value)) || /(?:blob:|https?:\/\/|wss?:\/\/)/i.test(text)) throw new Error('排障信息包含禁止的会话、文件或地址内容');
  const value = JSON.parse(text) as Record<string, unknown>;
  expect(Object.keys(value).sort()).toEqual(['app', 'capabilities', 'commit', 'errorCodes', 'mode', 'phase', 'platform', 'results', 'role', 'schemaVersion', 'version'].sort());
  expect(value.schemaVersion).toBe(1); expect(value.app).toBe('quick-transfer');
  if (options.version) expect(value.version).toBe(options.version);
  else expect(value.version).toMatch(/^\d+\.\d+\.\d+$/);
  if (options.commit) expect(value.commit).toBe(options.commit.slice(0, 12));
  else expect(value.commit).toMatch(/^(?:[a-f0-9]{12}|unknown)$/);
  expect(['macOS', 'Windows', 'Linux', 'Android', 'iOS', 'unknown']).toContain(value.platform);
  expect(['idle', 'creating', 'joining', 'restoring', 'reconnecting', 'waiting', 'waiting-peer', 'connecting', 'ready', 'transferring', 'closed', 'error']).toContain(value.phase);
  expect([null, 'sender', 'receiver']).toContain(value.role);
  expect([null, 'connecting', 'direct', 'relay']).toContain(value.mode);
  const counts = value.results as Record<string, unknown>;
  expect(Object.keys(counts).sort()).toEqual(['pending', 'sending', 'receiving', 'received', 'download-requested', 'failed', 'cancelled', 'rejected', 'reselect', 'skipped'].sort());
  for (const count of Object.values(counts)) expect(Number.isSafeInteger(count) && Number(count) >= 0).toBe(true);
  expect(Array.isArray(value.errorCodes)).toBe(true);
  for (const code of value.errorCodes as unknown[]) expect(['FILE_TOO_LARGE', 'TOO_MANY_FILES', 'ALREADY_RECEIVED', 'FILE_READ_FAILED', 'FILE_FAILED', 'INTEGRITY_ERROR', 'SAVE_UNAVAILABLE', 'MEMORY_LIMIT', 'NOT_SELECTED']).toContain(code);
  const capabilities = value.capabilities as Record<string, unknown>;
  expect(Object.keys(capabilities).sort()).toEqual(['secureContext', 'webRtc', 'privateStorageApi', 'clipboardApi'].sort());
  for (const available of Object.values(capabilities)) expect(typeof available).toBe('boolean');
}

export async function verifySupport(page: Page, options: SupportOptions): Promise<SupportResult> {
  const address = page.url();
  const forbidden = await page.evaluate(() => {
    const saved = JSON.parse(sessionStorage.getItem('quick-transfer.room.v1') ?? 'null');
    return [saved?.lease?.code, saved?.lease?.token, saved?.localDeviceName, saved?.peerDeviceName,
      ...(saved?.files ?? []).map((file: { name: string }) => file.name),
      ...Array.from(document.querySelectorAll('a[download]'), element => element.getAttribute('href'))].filter(value => typeof value === 'string') as string[];
  });
  forbidden.push(...options.forbidden ?? []);
  await informationPage(page, options, '隐私说明', '/privacy.html');
  await informationPage(page, options, '使用帮助', '/help.html');
  const result: SupportResult = { pages: ['privacy', 'help'], diagnostics: false, copied: false, newHttpRequests: 0 };
  const observe = () => { result.newHttpRequests++; };
  page.on('request', observe);
  try {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(address).origin });
    await page.getByTestId('open-diagnostics').click();
    const report = page.getByTestId('diagnostics-report');
    await expect(report).toBeVisible();
    const beforeSuccess = await dialogGeometry(page);
    const text = await report.inputValue(); validateReport(text, forbidden, options);
    await page.getByTestId('copy-diagnostics').click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
    await expect(page.locator('dialog[open]').getByRole('status')).toContainText('已复制');
    await stableFeedback(page, beforeSuccess, result, 'copy-success');
    result.copied = true;
    await capture(page, options, 'diagnostics');
    await page.keyboard.press('Escape'); await expect(report).not.toBeVisible();
    await expect(page.getByTestId('open-diagnostics')).toBeFocused();
    result.focusReturned = true;
    await expect(page).toHaveURL(address);

    await page.getByTestId('open-diagnostics').click(); await expect(report).toBeVisible();
    if (options.deniedClipboard) {
      const beforeDenied = await dialogGeometry(page);
      await page.evaluate(() => {
        const original = navigator.clipboard.writeText;
        const test = window as unknown as { __restoreSupportClipboard: () => void };
        test.__restoreSupportClipboard = () => { navigator.clipboard.writeText = original; };
        navigator.clipboard.writeText = async () => { throw new DOMException('Support acceptance: permission denied', 'NotAllowedError'); };
      });
      try {
        await page.getByTestId('copy-diagnostics').click();
        await expect(page.getByText(/手动复制/).last()).toBeVisible();
        await stableFeedback(page, beforeDenied, result, 'copy-denied');
        await expect(report).toBeVisible();
        await report.selectText();
        expect(await report.evaluate(element => (element as HTMLTextAreaElement).selectionEnd - (element as HTMLTextAreaElement).selectionStart)).toBe((await report.inputValue()).length);
        await capture(page, options, 'clipboard-denied');
        result.deniedClipboard = true;
      } finally { await page.evaluate(() => (window as unknown as { __restoreSupportClipboard: () => void }).__restoreSupportClipboard()); }
    }
    await page.locator('dialog[open]').getByRole('button', { name: /关闭/ }).click();
    await expect(report).not.toBeVisible(); await expect(page).toHaveURL(address);
    await expect(page.getByTestId('open-diagnostics')).toBeFocused();
    if (options.deniedClipboard) {
      result.lateClipboard = [];
      for (const outcome of ['resolve', 'reject'] as const) {
        await page.evaluate(() => {
          const original = navigator.clipboard.writeText;
          const test = window as unknown as { __restoreSupportClipboard: () => void; __settleSupportCopy: (reject: boolean) => void };
          test.__restoreSupportClipboard = () => { navigator.clipboard.writeText = original; };
          navigator.clipboard.writeText = () => new Promise<void>((resolve, reject) => { test.__settleSupportCopy = fail => fail ? reject(new DOMException('Support acceptance: delayed denial', 'NotAllowedError')) : resolve(); });
        });
        try {
          await page.getByTestId('open-diagnostics').click(); await expect(report).toBeVisible();
          await page.getByTestId('copy-diagnostics').click();
          await expect(page.getByTestId('copy-diagnostics')).toBeDisabled();
          await page.keyboard.press('Escape'); await expect(report).not.toBeVisible();
          await expect(page.getByTestId('open-diagnostics')).toBeFocused();
          await page.getByTestId('open-diagnostics').click(); await expect(report).toBeVisible();
          await page.evaluate(fail => (window as unknown as { __settleSupportCopy: (reject: boolean) => void }).__settleSupportCopy(fail), outcome === 'reject');
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await expect(report).toBeVisible();
          await expect(page.getByTestId('copy-diagnostics')).toBeEnabled();
          await expect(page.getByTestId('copy-diagnostics')).toHaveText('复制排障信息');
          await expect(page.locator('dialog[open]').getByRole('status')).toBeEmpty();
          validateReport(await report.inputValue(), forbidden, options);
          result.lateClipboard.push(outcome);
          await page.keyboard.press('Escape'); await expect(report).not.toBeVisible();
        } finally { await page.evaluate(() => (window as unknown as { __restoreSupportClipboard: () => void }).__restoreSupportClipboard()); }
      }
    }
    expect(result.newHttpRequests).toBe(0);
    result.diagnostics = true;
    return result;
  } finally { page.off('request', observe); }
}
