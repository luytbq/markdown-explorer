import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';

import { launch } from './helpers.js';
import { createApp, listen } from '../src/server.js';

let root;
let server;
let port;

test.beforeEach(async () => {
  let base;
  ({ root, server, base } = await launch());
  port = Number(new URL(base).port);
});

test.afterEach(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(root, { recursive: true, force: true });
});

async function kill() {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

async function revive() {
  server = createApp({ root });
  await listen(server, { port, host: '127.0.0.1' });
}

test('a stopped server covers the page, and the page comes back when it does', async ({ page }) => {
  await page.goto(`http://127.0.0.1:${port}/?path=docs%2Fguide.md`);
  await expect(page.locator('#doc h1')).toHaveText('Guide');

  await kill();
  await expect(page.locator('#offline')).toBeVisible();
  // Hit-testing, because visibility and viewport checks both ignore what covers an element.
  const covered = await page.evaluate(() => {
    const box = document.querySelector('#doc h1').getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + 5, box.top + box.height / 2);
    return document.getElementById('offline').contains(hit);
  });
  expect(covered).toBe(true);
  await expect(page.locator('#offline-command')).toContainText(`--port ${port}`);
  await expect(page.locator('#offline-keep')).toBeHidden();

  await fs.writeFile(`${root}/docs/guide.md`, '# Guide, revised\n');
  await revive();
  await expect(page.locator('#offline')).toBeHidden();
  await expect(page.locator('#doc h1')).toHaveText('Guide, revised');
});

test('an unsaved buffer can be uncovered, and saves once the server is back', async ({ page }) => {
  await page.goto(`http://127.0.0.1:${port}/?path=docs%2Fguide.md`);
  await expect(page.locator('#doc h1')).toHaveText('Guide');
  await page.keyboard.press('e');
  await expect(page.locator('#editor')).toBeVisible();
  await page.locator('#editor').fill('# Guide\n\nunsaved\n');

  await kill();
  await expect(page.locator('#offline-dirty')).toBeVisible();
  await page.locator('#offline-keep').click();
  await expect(page.locator('#offline')).toBeHidden();
  await expect(page.locator('#editor')).toHaveValue('# Guide\n\nunsaved\n');
  await expect(page.locator('#banner')).toContainText('has stopped');

  await revive();
  await expect(page.locator('#banner')).toBeHidden();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s');
  await expect.poll(() => fs.readFile(`${root}/docs/guide.md`, 'utf8')).toBe('# Guide\n\nunsaved\n');
});
