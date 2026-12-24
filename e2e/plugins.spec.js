import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadPlugins } from '../src/plugins.js';
import { APP_VERSION, createApp, listen } from '../src/server.js';
import { HELLO_PLUGIN, launch } from './helpers.js';

const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'plugins');
const PROBE = path.join(FIXTURES, 'probe');
const BROKEN = path.join(FIXTURES, 'broken');

const dock = (page) => page.locator('body > .mdx-dock');
const tab = (page, name) => dock(page).getByRole('tab', { name: new RegExp(`^${name}`) });
const probe = (page) => page.evaluate(() => window.__probe);
const panelText = (page) => dock(page).locator('.mdx-dock-panel:not([hidden])').innerText();
const shadowOf = (page, id) =>
  dock(page)
    .locator('.mdx-dock-panel:not([hidden]) .mdx-dock-host')
    .evaluateHandle((host, sel) => host.shadowRoot.querySelector(sel), id);

let app;
test.afterEach(async () => {
  await app?.stop();
  app = null;
});

test('without a plugin there is no dock and the page is unchanged', async ({ page }) => {
  app = await launch();
  await page.goto(`${app.base}/`);
  await expect(page.locator('#doc h1')).toHaveText('Application Design');
  await expect(dock(page)).toHaveCount(0);
});

test('the tabs come from the manifest before the client module has loaded', async ({ page }) => {
  app = await launch({ plugins: [{ dir: HELLO_PLUGIN }] });
  let release;
  const held = new Promise((r) => (release = r));
  await page.route('**/plugin/hello/client.js', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`${app.base}/`);
  await expect(tab(page, 'Hello')).toBeVisible();
  await expect(dock(page).locator('.mdx-dock-message')).toHaveText('Loading…');
  release();
  await expect(dock(page).locator('.mdx-dock-summary')).toHaveText('0');
});

test('views resolve lazily unless they ask to resolve early; a throwing view breaks only itself', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/`);
  await expect.poll(async () => (await probe(page))?.resolved).toEqual(['probe.early']);
  await expect(tab(page, 'Early')).toContainText('ready');

  await tab(page, 'Lazy').click();
  await expect.poll(async () => (await probe(page)).resolved).toEqual(['probe.early', 'probe.lazy']);

  await tab(page, 'Broken').click();
  await expect(dock(page).locator('.mdx-dock-panel:not([hidden])')).toContainText('The view could not be drawn: cannot draw');
  await expect(tab(page, 'Broken').locator('.mdx-dock-mark')).toHaveClass(/critical/);

  await tab(page, 'None').click();
  await expect(dock(page).locator('.mdx-dock-panel:not([hidden])')).toContainText('The plugin does not provide this view', {
    timeout: 8000,
  });
  // A view for a container this mdv does not have yet is simply not there.
  await expect(tab(page, 'Side')).toHaveCount(0);
  await tab(page, 'Lazy').click();
  await expect(dock(page).locator('.mdx-dock-panel:not([hidden])')).toContainText('lazy content');
});

test('a command runs at once from its own activate, and a late listener still gets the retained event', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/`);
  await expect.poll(async () => (await probe(page))?.self).toBe('ran');
  await expect.poll(async () => (await probe(page)).late.length).toBe(1);
  const state = await probe(page);
  expect(state.events).toEqual([{ n: 0, version: '1.0.0' }]);
  expect(state.late).toEqual([{ n: 0, version: '1.0.0' }]);
  expect(await page.evaluate(() => window.__probeCtx.commands.execute('probe.echo', 1, 'a'))).toEqual([1, 'a']);
  const missing = await page.evaluate(() => window.__probeCtx.commands.execute('probe.nope').catch((e) => e.name));
  expect(missing).toBe('CommandNotFound');
});

test('switching files keeps the plugin connected and does not replay events it already heard', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/`);
  await expect.poll(async () => (await probe(page))?.events.length).toBe(1);
  await page.locator('#tree a.file', { hasText: 'guide.md' }).click();
  await expect(page.locator('#doc h1')).toHaveText('Guide');
  await page.waitForTimeout(500);
  const state = await probe(page);
  expect(state.events.length).toBe(1);
  expect(state.states).toEqual(['connected']);

  const bump = await shadowOf(page, 'button');
  await bump.click();
  await expect.poll(async () => (await probe(page)).events.at(-1)).toEqual({ n: 1, version: '1.0.0' });
});

test('typing in a view triggers none of mdv\'s shortcuts', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/`);
  const input = await shadowOf(page, '#probe-input');
  await input.click();
  await page.keyboard.type('e[/c]`');
  await page.keyboard.press('Control+k');
  expect(await input.evaluate((el) => el.value)).toBe('e[/c]`');
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'view');
  await expect(page.locator('#explorer')).toBeVisible();
  await expect(page.locator('#search')).not.toBeFocused();
  await expect(dock(page)).toHaveAttribute('data-collapsed', 'false');

  await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'view');
});

test('a view does not leave edit mode on Escape, and Ctrl+S in it saves nothing', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/?path=docs%2Fguide.md`);
  await page.locator('#mode-edit').click();
  await page.locator('#editor').fill('# Guide changed\n');
  const input = await shadowOf(page, '#probe-input');
  await input.click();
  await page.keyboard.press('Control+s');
  await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'edit');
  expect(await fs.readFile(path.join(app.root, 'docs', 'guide.md'), 'utf8')).toBe('# Guide\n\n## Install\n\nhello\n');
});

test('the backtick opens and collapses the dock, which remembers it', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/`);
  await expect(dock(page)).toHaveAttribute('data-collapsed', 'false');
  await page.locator('#doc').click();
  await page.keyboard.press('`');
  await expect(dock(page)).toHaveAttribute('data-collapsed', 'true');
  await expect(dock(page).locator('.mdx-dock-panels')).toBeHidden();
  await expect(tab(page, 'Early')).toContainText('ready'); // the label stays while collapsed
  await page.reload();
  await expect(dock(page)).toHaveAttribute('data-collapsed', 'true');
  await page.keyboard.press('`');
  await expect(dock(page)).toHaveAttribute('data-collapsed', 'false');
  await expect(dock(page).locator('.mdx-dock-panel:not([hidden])')).toBeFocused();
});

test('the document keeps its last line clear of the dock', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/`);
  await expect(dock(page)).toBeVisible();
  const [padding, height] = await page.evaluate(() => [
    parseFloat(getComputedStyle(document.querySelector('#doc')).paddingBottom),
    document.querySelector('body > .mdx-dock').offsetHeight,
  ]);
  expect(padding).toBeGreaterThanOrEqual(height);
});

test('the tokens follow the theme inside a view', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/`);
  const input = await shadowOf(page, '#probe-input');
  const bg = () => input.evaluate((el) => getComputedStyle(el).backgroundColor);
  const before = await bg();
  await page.locator('#theme').click();
  await expect.poll(bg).not.toBe(before);
});

test('a plugin that fails to start shows why in its view, and the others run', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }, { dir: BROKEN }] });
  await page.goto(`${app.base}/`);
  await tab(page, 'Broken plugin').click();
  await expect(dock(page).locator('.mdx-dock-panel:not([hidden])')).toContainText('Plugin Broken failed to start: missing setting');
  await expect(tab(page, 'Broken plugin').locator('.mdx-dock-mark')).toHaveClass(/critical/);
  await expect.poll(async () => (await probe(page))?.self).toBe('ran');
});

test('the document api: open, dirty, save and composing, with a change event for each', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/`);
  await expect.poll(async () => (await probe(page))?.self).toBe('ran');

  expect(await page.evaluate(() => window.__probeCtx.document.open('docs/guide.md'))).toBe(true);
  await expect(page.locator('#doc h1')).toHaveText('Guide');
  expect(await page.evaluate(() => window.__probeCtx.document.path)).toBe('docs/guide.md');

  await page.locator('#mode-edit').click();
  await page.locator('#editor').fill('# Guide\n\nsaved by a plugin\n');
  expect(await page.evaluate(() => window.__probeCtx.document.isDirty)).toBe(true);
  await page.evaluate(() => window.__probeCtx.document.save());
  expect(await fs.readFile(path.join(app.root, 'docs', 'guide.md'), 'utf8')).toBe('# Guide\n\nsaved by a plugin\n');
  expect(await page.evaluate(() => window.__probeCtx.document.isDirty)).toBe(false);

  const docs = (await probe(page)).docs;
  expect(docs.some((d) => d.path === 'docs/guide.md' && d.mode === 'edit' && d.isDirty)).toBe(true);
  expect(docs.at(-1)).toEqual({ path: 'docs/guide.md', mode: 'edit', isDirty: false, isComposing: false });
});

test('selection() gives the selected text and its source lines', async ({ page }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  await page.goto(`${app.base}/?path=docs%2Fguide.md`);
  await expect(page.locator('#doc p')).toHaveText('hello');
  await page.locator('#doc p').selectText();
  const selection = await page.evaluate(() => window.__probeCtx.document.selection());
  expect(selection.text).toBe('hello');
  expect(selection.startLine).toBe(4);
});

test('three tabs at once each keep one stream, and a request in the third does not hang', async ({ context }) => {
  app = await launch({ plugins: [{ dir: PROBE }] });
  const pages = [];
  for (let i = 0; i < 3; i++) {
    const p = await context.newPage();
    await p.goto(`${app.base}/`);
    await expect(p.locator('#doc h1')).toHaveText('Application Design');
    pages.push(p);
  }
  const status = await pages[2].evaluate(async () => {
    const res = await Promise.race([fetch('api/tree'), new Promise((_, reject) => setTimeout(() => reject(new Error('hung')), 3000))]);
    return res.status;
  });
  expect(status).toBe(200);
});

test('after the server comes back the plugin reconnects, and a changed plugin list asks for a reload', async ({ page }) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-e2e-'));
  await fs.writeFile(path.join(tmp, 'README.md'), '# Back\n');
  const copy = async (version) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-plugin-'));
    await fs.cp(PROBE, dir, { recursive: true });
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'mdv-plugin.json'), 'utf8'));
    await fs.writeFile(path.join(dir, 'mdv-plugin.json'), JSON.stringify({ ...manifest, version }));
    return dir;
  };
  const serve = async (version, port) => {
    const host = await loadPlugins([{ dir: await copy(version) }], { root: tmp, appVersion: APP_VERSION, checkPermissions: false });
    const server = createApp({ root: tmp, plugins: host });
    const address = await listen(server, { port, host: '127.0.0.1' });
    return { server, host, port: address.port };
  };
  let running = await serve('1.0.0', 0);
  const close = async ({ server, host }) => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await host.deactivate();
  };
  try {
    await page.goto(`http://127.0.0.1:${running.port}/`);
    await expect.poll(async () => (await probe(page))?.events.length).toBe(1);
    const state = await shadowOf(page, '#probe-state');
    await expect.poll(() => state.evaluate((el) => el.textContent)).toBe('connected');

    await close(running);
    await expect.poll(() => state.evaluate((el) => el.textContent)).toBe('disconnected');

    running = await serve('1.0.1', running.port);
    await expect.poll(() => state.evaluate((el) => el.textContent), { timeout: 10_000 }).toBe('connected');
    await expect.poll(async () => (await probe(page)).events.at(-1), { timeout: 10_000 }).toEqual({ n: 0, version: '1.0.1' });
    await expect(page.locator('#banner')).toContainText('The plugins of markdown-explorer changed');
  } finally {
    await close(running);
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
