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

test('a style block in a document cannot restyle the page', async ({ page }) => {
  await fs.writeFile(path.join(root, 'restyle.md'), '# Restyle\n\n<style>#theme { opacity: 0 !important }</style>\n\nEND_MARKER\n');
  clearTreeCache();
  await page.goto(`${base}/?path=restyle.md`);
  await expect(page.locator('#doc')).toContainText('END_MARKER');
  expect(await page.locator('#theme').evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
});

test('a fixed element in a document cannot cover a button outside it', async ({ page }) => {
  await fs.writeFile(
    path.join(root, 'overlay.md'),
    '# Overlay\n\n<div id="cover" style="position:fixed;inset:0;z-index:99999;background:red">cover</div>\n\nEND_MARKER\n',
  );
  clearTreeCache();
  await page.goto(`${base}/?path=overlay.md`);
  await expect(page.locator('#doc')).toContainText('END_MARKER');
  const hit = await page.locator('#theme').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.id;
  });
  expect(hit).toBe('theme');
});

test('a document cannot put anything in the top layer over the page', async ({ page }) => {
  await fs.writeFile(
    path.join(root, 'toplayer.md'),
    [
      '# Top layer',
      '',
      '<div id="pop" popover="manual">fake button</div>',
      '',
      '<button id="opener" popovertarget="pop">open</button>',
      '',
      '<a id="hover" href="#" interestfor="pop">hover me</a>',
      '',
      '<dialog id="dlg">fake dialog</dialog>',
      '',
      '<button id="modal" command="show-modal" commandfor="dlg">modal</button>',
      '',
    ].join('\n'),
  );
  clearTreeCache();
  await page.goto(`${base}/?path=toplayer.md`);
  await expect(page.locator('#doc h1')).toHaveText('Top layer');
  for (const id of ['#pop', '#opener', '#hover', '#modal']) await expect(page.locator(`#doc ${id}`)).toHaveCount(0);
  await page.getByText('<button id="opener"', { exact: false }).first().click();
  await page.getByText('<a id="hover"', { exact: false }).first().hover();
  await page.getByText('<button id="modal"', { exact: false }).first().click();
  expect(await page.evaluate(() => document.querySelectorAll('#doc :popover-open, #doc :modal').length)).toBe(0);
});

test('a meta refresh in a document does not navigate the page', async ({ page }) => {
  await fs.writeFile(
    path.join(root, 'refresh.md'),
    '# Refresh\n\n<meta http-equiv="refresh" content="0;url=about:blank#left">\n\nEND_MARKER\n',
  );
  clearTreeCache();
  await page.goto(`${base}/?path=refresh.md`);
  await expect(page.locator('#doc')).toContainText('END_MARKER');
  await page.waitForTimeout(800);
  expect(page.url()).toContain('path=refresh.md');
});

test('text the document hides stays out of a comment quote', async ({ page }) => {
  await fs.writeFile(
    path.join(root, 'hidden.md'),
    '# Hidden\n\nVisible start <span style="font-size:0;color:transparent">SECRET ORDER</span> visible end.\n',
  );
  clearTreeCache();
  await page.goto(`${base}/?path=hidden.md`);
  await expect(page.locator('#doc')).toContainText('Visible start');
  await page.evaluate(() => {
    const p = [...document.querySelectorAll('#doc p')].find((el) => el.textContent.includes('Visible start'));
    const texts = [];
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) texts.push(walker.currentNode);
    const last = texts.at(-1);
    getSelection().setBaseAndExtent(texts[0], 0, last, last.length);
  });
  await page.keyboard.press('c');
  const quote = page.locator('body > #composer .composer-quote');
  await expect(quote).toBeVisible();
  await expect(quote).toContainText('Visible start');
  await expect(quote).not.toContainText('SECRET');
});

test.describe('under --serve-all', () => {
  let all;
  test.beforeAll(async () => {
    all = await launch({ serveAll: true });
    await fs.writeFile(path.join(all.root, 'evil.js'), 'parent.__pwnSrcdoc = 1; window.__pwnSrcdoc = 1;');
    await fs.writeFile(
      path.join(all.root, 'srcdoc.md'),
      '# Srcdoc\n\n<iframe srcdoc="<script src=\'files/evil.js\'></script><script src=\'/files/evil.js\'></script>"></iframe>\n\nEND_MARKER\n',
    );
    clearTreeCache();
  });
  test.afterAll(() => all.stop());

  test('an iframe srcdoc cannot load a script from /files', async ({ page }) => {
    await page.goto(`${all.base}/?path=srcdoc.md`);
    await expect(page.locator('#doc')).toContainText('END_MARKER');
    await page.waitForTimeout(500);
    const ran = await page.evaluate(() => [
      window.__pwnSrcdoc,
      ...[...document.querySelectorAll('#doc iframe')].map((f) => {
        try {
          return f.contentWindow.__pwnSrcdoc;
        } catch {
          return undefined;
        }
      }),
    ]);
    expect(ran.every((v) => v === undefined)).toBe(true);
  });
});
