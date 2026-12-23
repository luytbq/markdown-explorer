import { test, expect } from '@playwright/test';

import { launch } from './helpers.js';

let base;
let stop;
let stopped;

test.beforeEach(async () => {
  stopped = 0;
  ({ base, stop } = await launch({ onShutdown: () => (stopped += 1) }));
});

test.afterEach(() => stop());

test('stopping from the page asks first, and Cancel leaves the server alone', async ({ page }) => {
  await page.goto(`${base}/?path=docs%2Fguide.md`);
  await expect(page.locator('#doc h1')).toHaveText('Guide');
  await page.locator('#shutdown').click();
  await expect(page.locator('#banner')).toContainText('Stop markdown-explorer?');
  await page.locator('#banner button', { hasText: 'Cancel' }).click();
  await expect(page.locator('#banner')).toBeHidden();
  expect(stopped).toBe(0);
});

test('a tab that has navigated cannot close itself, so it says the server was stopped', async ({ page }) => {
  await page.goto(`${base}/?path=docs%2Fguide.md`);
  await page.locator('#tree a.file', { hasText: 'README.md' }).click();
  await expect(page).toHaveURL(/README\.md/);

  await page.locator('#shutdown').click();
  await page.locator('#banner button', { hasText: /^Stop$/ }).click();
  await expect(page.locator('#offline-title')).toHaveText('markdown-explorer was stopped');
  expect(stopped).toBe(1);
});

// A Playwright page always starts on about:blank, so it already has two history
// entries by the time the app loads; a tab a script opened is closable regardless.
test('a tab the browser lets a script close closes itself', async ({ page }) => {
  await page.goto(`${base}/static/style.css`);
  const [tab] = await Promise.all([
    page.waitForEvent('popup'),
    page.evaluate((url) => window.open(url), `${base}/?path=docs%2Fguide.md`),
  ]);
  await expect(tab.locator('#doc h1')).toHaveText('Guide');
  const closed = tab.waitForEvent('close');
  await tab.locator('#shutdown').click();
  await tab.locator('#banner button', { hasText: /^Stop$/ }).click();
  await closed;
  expect(stopped).toBe(1);
});

test('an unsaved buffer refuses the stop', async ({ page }) => {
  await page.goto(`${base}/?path=docs%2Fguide.md`);
  await expect(page.locator('#doc h1')).toHaveText('Guide');
  await page.keyboard.press('e');
  await page.locator('#editor').fill('# Guide\n\nunsaved\n');
  await page.locator('#shutdown').click();
  await expect(page.locator('#banner')).toContainText('Save or discard');
  expect(stopped).toBe(0);
});

test('read-only takes the button away', async ({ page }) => {
  const ro = await launch({ readOnly: true, onShutdown: () => {} });
  try {
    await page.goto(`${ro.base}/?path=docs%2Fguide.md`);
    await expect(page.locator('#doc h1')).toHaveText('Guide');
    await expect(page.locator('#shutdown')).toBeHidden();
  } finally {
    await ro.stop();
  }
});
