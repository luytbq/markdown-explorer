import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { clearTreeCache } from '../src/tree.js';
import { launch, files, docsDetails, docsSummary, paneWidth } from './helpers.js';

let root;
let base;
let stop;

test.beforeAll(async () => {
  ({ root, base, stop } = await launch());
});

test.afterAll(() => stop());

test.afterEach(async () => {
  await fs.rm(path.join(root, 'tài-liệu.md'), { force: true });
  await fs.rm(path.join(root, 'docs', 'guidance.md'), { force: true });
  await fs.rm(path.join(root, 'and-here-not-that'), { recursive: true, force: true });
  await fs.rm(path.join(root, 'zeta'), { recursive: true, force: true });
  // The server holds the tree for a second, which is long enough for a file one
  // test made to still be in the tree the next test is handed.
  clearTreeCache();
});

test('explorer lists markdown only and prunes empty branches', async ({ page }) => {
  await page.goto(base);
  await expect(page.locator('#tree summary')).toHaveText(['docs', 'deep']);
  await expect(page.locator('#tree a.file')).toHaveText(['nested.md', 'guide.md', 'links.md', 'README.md']);
  await expect(page.locator('#tree')).not.toContainText('src');
});

/**
 * A directory's disclosure triangle used to occupy 16px inside the summary's own
 * content box, with nothing reserving that space on file rows. Every child file
 * then rendered to the left of the directory containing it, and the tree read as
 * though the nesting ran the other way.
 */
test('the tree indents every node to the right of its parent', async ({ page }) => {
  await page.goto(base);
  await page.waitForSelector('#tree details', { state: 'attached' });
  await page.evaluate(() => {
    for (const details of document.querySelectorAll('#tree details')) details.open = true;
  });

  const rows = await page.evaluate(() => {
    const textLeft = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return Math.round(range.getBoundingClientRect().left);
    };
    const out = [];
    const walk = (el, depth, parentLeft) => {
      for (const child of el.children) {
        if (child.tagName === 'DETAILS') {
          const summary = child.querySelector(':scope > summary');
          const left = textLeft(summary);
          out.push({ name: summary.textContent, depth, left, parentLeft });
          walk(child, depth + 1, left);
        } else if (child.tagName === 'A') {
          out.push({ name: child.textContent, depth, left: textLeft(child), parentLeft });
        }
      }
    };
    walk(document.getElementById('tree'), 0, null);
    return out;
  });

  expect(rows.length).toBeGreaterThan(4);
  expect(rows.some((r) => r.depth === 2)).toBe(true); // the fixture really does nest twice

  for (const row of rows) {
    if (row.parentLeft === null) continue;
    expect(row.left, `${row.name} must sit right of its parent`).toBeGreaterThan(row.parentLeft);
  }

  // Siblings line up whether they are files or directories.
  const leftsByDepth = new Map();
  for (const row of rows) {
    if (!leftsByDepth.has(row.depth)) leftsByDepth.set(row.depth, new Set());
    leftsByDepth.get(row.depth).add(row.left);
  }
  for (const [depth, lefts] of leftsByDepth) {
    expect([...lefts], `everything at depth ${depth} shares one left edge`).toHaveLength(1);
  }
});

// Filtering the tree --------------------------------------------------------

async function filter(page, query) {
  await page.locator('#search').fill(query);
}

test('a filter matches loose letters anywhere along the path', async ({ page }) => {
  await page.goto(base);
  await expect(files(page)).toHaveCount(4);

  // Not a substring of anything: d-c from "docs", g-u-i from "guide".
  await filter(page, 'dcgui');
  await expect(files(page)).toHaveText(['guide.md']);

  // A directory narrows without being a special case, because the whole path matches.
  await filter(page, 'deep');
  await expect(files(page)).toHaveText(['nested.md']);

  await filter(page, '');
  await expect(files(page)).toHaveCount(4);
});

test('the filter prunes the branches that do not match and opens the ones that do', async ({ page }) => {
  await page.goto(base);

  await filter(page, 'nested');
  await expect(files(page)).toHaveText(['nested.md']);

  // Every directory on the way down to a survivor is open, or the match is
  // pruned in name only and the reader still cannot see it.
  for (const details of await page.locator('#tree details').all()) {
    await expect(details).toHaveAttribute('open', '');
  }
  await expect(page.locator('#tree a.file')).toBeVisible();
});

/**
 * A subsequence over a whole path is generous past the point of use: on a real
 * tree of 463 files "anhnt" matched 41 of them, and the two that were actually
 * the directory of that name sat last, because the pane was in tree order and
 * tree order is the alphabet. So a match carries a score and siblings sort by it.
 *
 * The decoy here is the shape of all forty: a, n, h, n, t in order along the
 * path and nowhere near each other. It sorts first alphabetically, which is
 * where an unranked filter leaves it: on top of the answer.
 */
test('a name that is the query outranks the paths that merely spell it out', async ({ page }) => {
  await fs.mkdir(path.join(root, 'and-here-not-that'), { recursive: true });
  await fs.writeFile(path.join(root, 'and-here-not-that', 'notes.md'), '# Notes\n');
  await fs.mkdir(path.join(root, 'zeta', 'anhnt'), { recursive: true });
  await fs.writeFile(path.join(root, 'zeta', 'anhnt', 'handoff.md'), '# Handoff\n');
  clearTreeCache();

  await page.goto(base);
  await filter(page, 'anhnt');

  await expect(files(page)).toHaveText(['handoff.md', 'notes.md']);
  await expect(page.locator('#tree summary')).toHaveText(['zeta', 'anhnt', 'and-here-not-that']);
});

/**
 * Greedy from the left takes the earliest letter rather than the best one, so
 * against zeta/anhnt/handoff.md the query "anhnt" spends its a on "zeta" and its
 * first n on nothing better, and the run it reports is scattered over a path
 * whose middle segment is spelled exactly right. Nothing lands in a name, so the
 * reader is shown rows with no letters picked out at all.
 */
test('the match tightens onto the run that spells the query', async ({ page }) => {
  await fs.mkdir(path.join(root, 'zeta', 'anhnt'), { recursive: true });
  await fs.writeFile(path.join(root, 'zeta', 'anhnt', 'handoff.md'), '# Handoff\n');
  clearTreeCache();

  await page.goto(base);
  await filter(page, 'anhnt');

  await expect(page.locator('#tree summary mark')).toHaveText(['anhnt']);
});

test('the letters that earned the match are picked out', async ({ page }) => {
  await page.goto(base);
  await filter(page, 'gd');

  await expect(files(page)).toHaveText(['guide.md']);
  await expect(files(page).locator('mark')).toHaveText(['g', 'd']);
});

/**
 * Typing without accents has to find the file that has them. A Vietnamese or
 * French filename is otherwise unreachable from the keyboard people actually use.
 *
 * This folds, where paths.js must never normalise: on ext4 the two spellings of
 * café.md really are two files. The difference is that nothing here opens
 * anything. It compares text for the reader's eyes, and the path used to fetch
 * the document is the untouched one.
 */
test('a filter without accents finds the file with them', async ({ page }) => {
  await fs.writeFile(path.join(root, 'tài-liệu.md'), '# Tài liệu\n');
  clearTreeCache(); // or the page is served the tree from before the file existed
  await page.goto(base);
  await expect(files(page)).toHaveCount(5);

  await filter(page, 'tailieu');
  await expect(files(page)).toHaveText(['tài-liệu.md']);

  await filter(page, 'TAI LIEU'); // case and spaces are nothing to go on
  await expect(files(page)).toHaveText(['tài-liệu.md']);
});

/**
 * The toggle event of a <details> is queued, not fired in place, so the `open`
 * set while building a filtered tree still reaches the listener that persists
 * which directories the reader had expanded. Without a guard, one keystroke in
 * the filter box rewrites that, in localStorage, permanently: the reader closes
 * a directory, searches for something, clears the search, and it is open again.
 */
test('filtering does not rewrite which directories the reader had open', async ({ page }) => {
  await page.goto(base);

  const docs = docsDetails(page);
  await expect(docs).toHaveAttribute('open', ''); // top-level directories start open

  await docsSummary(page).click();
  await expect(docs).not.toHaveAttribute('open', '');

  await filter(page, 'guide'); // this opens docs, because the filter needs it open
  await expect(files(page)).toHaveText(['guide.md']);
  await expect(docsDetails(page)).toHaveAttribute('open', '');

  await filter(page, '');

  // Back to the tree the reader left, not the one the filter made.
  await expect(files(page)).toHaveCount(4);
  await expect(docsDetails(page)).not.toHaveAttribute('open', '');

  const remembered = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith('mdx:expanded:'));
    return JSON.parse(localStorage.getItem(key) ?? '[]');
  });
  expect(remembered).not.toContain('docs');
});

/**
 * The tree is polled, and a poll that finds a change replaces the whole of #tree.
 * The filter has to be reapplied to what comes back, and the box has to still be
 * there with the caret in it, which is why it lives outside the element that is
 * being replaced.
 */
test('a filter survives the tree being rebuilt underneath it', async ({ page }) => {
  await page.goto(base);

  await page.locator('#search').focus();
  await filter(page, 'guid');
  await expect(files(page)).toHaveText(['guide.md']);

  // A file appears on disk, and it happens to match what is being typed.
  await fs.writeFile(path.join(root, 'docs', 'guidance.md'), '# Guidance\n');
  await page.waitForTimeout(1200); // the server caches the tree for a second
  await page.evaluate(() => dispatchEvent(new Event('focus')));

  // Ranked, not alphabetical: both names open with the query, and the shorter one
  // is the closer answer to it.
  await expect(files(page)).toHaveText(['guide.md', 'guidance.md']);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('search');
});

test('a filter that matches nothing says so', async ({ page }) => {
  await page.goto(base);
  await filter(page, 'zzzz');

  await expect(files(page)).toHaveCount(0);
  await expect(page.locator('#tree .pane-empty')).toHaveText('No files match.');
});

test('slash focuses the filter, escape clears it', async ({ page }) => {
  await page.goto(base);
  await expect(page.locator('#doc h1')).toHaveText('Application Design');

  await page.keyboard.press('/');
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('search');

  await page.keyboard.type('guide');
  await expect(files(page)).toHaveText(['guide.md']);

  await page.keyboard.press('Escape');
  await expect(page.locator('#search')).toHaveValue('');
  await expect(files(page)).toHaveCount(4);
});

test('slash opens the explorer if it was collapsed, since a hidden box cannot take focus', async ({ page }) => {
  await page.goto(base);
  await page.locator('#toggle-left').click();
  await expect.poll(() => paneWidth(page, 'explorer')).toBeLessThan(40);

  await page.keyboard.press('/');

  await expect.poll(() => paneWidth(page, 'explorer')).toBeGreaterThan(200);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('search');
});

test('explorer footer shows the package version and folds away with the pane', async ({ page }) => {
  const { version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  await page.goto(base);
  const footer = page.locator('#app-version');
  await expect(footer).toHaveText(`markdown-explorer v${version}`);

  await page.click('#toggle-left');
  await expect(footer).toBeHidden();
  await page.click('#toggle-left');
  await expect(footer).toBeVisible();
});

test('explorer footer names a newer version when the server knows of one', async ({ page }) => {
  await page.route('**/api/config', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), latestVersion: '99.0.0' } });
  });
  await page.goto(base);
  const footer = page.locator('#app-version');
  await expect(footer.locator('.update')).toHaveText(' · v99.0.0 available');
  await expect(footer).toHaveAttribute('title', 'Update with: npm i -g markdown-explorer');
});

/**
 * Playwright's page never goes to the background on its own, so the test fakes
 * document.hidden and stands in for the poll with the focus handler, which runs
 * the same loadTree.
 */
const setHidden = (page, hidden) =>
  page.evaluate((value) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

const favicon = (page) => page.evaluate(() => document.querySelector('link[rel="icon"]').href);

test('a new file badges the favicon of a background tab until the tab is shown', async ({ page }) => {
  await page.goto(base);
  await expect(files(page)).toHaveText(['nested.md', 'guide.md', 'links.md', 'README.md']);
  const plain = await favicon(page);

  await setHidden(page, true);
  await fs.writeFile(path.join(root, 'tài-liệu.md'), '# New\n');
  clearTreeCache();
  await page.evaluate(() => dispatchEvent(new Event('focus')));

  await expect(page.locator('html')).toHaveAttribute('data-unread', 'on');
  expect(await favicon(page)).not.toBe(plain);
  expect(await favicon(page)).toContain('circle');

  await setHidden(page, false);
  await expect(page.locator('html')).toHaveAttribute('data-unread', 'off');
  expect(await favicon(page)).toBe(plain);
});

test('a file going away does not badge the favicon', async ({ page }) => {
  await fs.writeFile(path.join(root, 'tài-liệu.md'), '# New\n');
  await page.goto(base);
  await expect(files(page)).toContainText(['tài-liệu.md']);

  await setHidden(page, true);
  await fs.rm(path.join(root, 'tài-liệu.md'));
  clearTreeCache();
  await page.evaluate(() => dispatchEvent(new Event('focus')));

  await expect(files(page)).not.toContainText(['tài-liệu.md']);
  await expect(page.locator('html')).not.toHaveAttribute('data-unread', 'on');
});
