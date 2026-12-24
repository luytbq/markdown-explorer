import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { clearTreeCache } from '../src/tree.js';
import { launch } from './helpers.js';

let root;
let base;
let stop;

test.beforeAll(async () => {
  ({ root, base, stop } = await launch());
  // Each payload sets a global of its own, so a test can tell which one ran.
  await fs.writeFile(
    path.join(root, 'hostile.md'),
    [
      '# Hostile',
      '',
      '<script>window.__pwnScript = 1</script>',
      '',
      '<img src="x" onerror="window.__pwnOnerror = 1">',
      '',
      '<a id="js-link" href="javascript:window.__pwnLink = 1">click</a>',
      '',
      '<iframe id="frame" src="files/evil.svg"></iframe>',
      '',
      'END_MARKER',
      '',
    ].join('\n'),
  );
  await fs.writeFile(
    path.join(root, 'evil.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"><script>try { parent.__pwnFrame = 1 } catch {} ' +
      "fetch('/api/tree').then(() => { document.title = 'reached' })</script></svg>",
  );
  clearTreeCache();
});

test.afterAll(() => stop());

test('scripts carried by a document do not run', async ({ page }) => {
  await page.goto(`${base}/?path=hostile.md`);
  await expect(page.locator('#doc')).toContainText('END_MARKER');
  await page.locator('#js-link').click();
  await page.waitForTimeout(300);
  const ran = await page.evaluate(() => [
    window.__pwnScript,
    window.__pwnOnerror,
    window.__pwnLink,
    window.__pwnFrame,
  ]);
  expect(ran).toEqual([undefined, undefined, undefined, undefined]);
});

test('an svg opened straight from /files cannot run a script on this origin', async ({ page }) => {
  await page.goto(`${base}/files/evil.svg`);
  await page.waitForTimeout(300);
  expect(await page.title()).not.toBe('reached');
});

test('the page still draws mermaid and keeps its theme under the policy', async ({ page }) => {
  await page.goto(`${base}/`);
  await page.evaluate(() => localStorage.setItem('mdx:theme', 'dark'));
  await page.goto(`${base}/?path=README.md#diagram`);
  await expect(page.locator('#doc pre.mermaid svg')).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
});
