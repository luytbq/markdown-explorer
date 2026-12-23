import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { launch, menuItem, saveOnDisk, scrollPart, scrollTop, spySettled } from './helpers.js';

let root;
let base;
let stop;

test.beforeAll(async () => {
  ({ root, base, stop } = await launch());
});

test.afterAll(() => stop());

const FILLER = Array.from({ length: 40 }, (_, i) => `Filler ${i + 1}.`).join('\n\n');
const DOC = `# Review

First paragraph with a weak claim in it.

Second paragraph.

\`\`\`html
<!-- [markdown-explorer-comment] only an example -->
\`\`\`

## Long

${FILLER}
`;
const FIRST = 'First paragraph with a weak claim in it.';

const composer = (page) => page.locator('body > #composer');
const cards = (page) => page.locator('#doc .mdx-comment');
const onDisk = () => fs.readFile(path.join(root, 'review.md'), 'utf8');

async function open(page, at = base) {
  await saveOnDisk(root, 'review.md', DOC);
  await page.goto(`${at}/?path=review.md`);
  await expect(page.locator('#doc h1')).toHaveText('Review');
  await expect(page.locator('html[data-live="on"]')).toHaveCount(1);
}

/** Select `text`, which must sit inside one text node. */
const select = (page, text) =>
  page.evaluate((needle) => {
    const walker = document.createTreeWalker(document.getElementById('doc'), NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const at = walker.currentNode.data.indexOf(needle);
      if (at === -1) continue;
      getSelection().setBaseAndExtent(walker.currentNode, at, walker.currentNode, at + needle.length);
      return;
    }
    throw new Error(`not on the page: ${needle}`);
  }, text);

/** Right-click the middle of whatever is selected. */
async function rightClickSelection(page) {
  const { x, y } = await page.evaluate(() => {
    const r = getSelection().getRangeAt(0).getClientRects()[0];
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.click(x, y, { button: 'right' });
}

async function addComment(page) {
  await rightClickSelection(page);
  await menuItem(page, 'Add comment').click();
}

async function comment(page, passage, text) {
  await select(page, passage);
  await addComment(page);
  await composer(page).locator('textarea').fill(text);
  await composer(page).getByRole('button', { name: 'Save' }).click();
  await expect(composer(page)).toBeHidden();
}

test('a comment on a selection is written under its block, shown, and marked', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'cite a source\nor cut it');

  expect(await onDisk()).toBe(
    DOC.replace(FIRST, `${FIRST}\n<!-- [markdown-explorer-comment] on "weak claim": cite a source<br>or cut it -->`),
  );
  await expect(cards(page)).toHaveCount(1); // the one in the code block is an example, not a comment
  await expect(cards(page)).toHaveText('cite a source\nor cut it'); // the remark alone, the passage is marked above it
  expect(await page.evaluate(() => [...CSS.highlights.get('mdx-comment')].map(String))).toEqual(['weak claim']);
});

test('a word repeated in its table is quoted with enough around it to find the one selected', async ({ page }) => {
  await saveOnDisk(root, 'review.md', '| a | b |\n|---|---|\n| lock with CAS here | x |\n| later on, write by CAS, hold it | CAS again |\n');
  await page.goto(`${base}/?path=review.md`);
  await expect(page.locator('#doc table')).toBeVisible();
  await page.evaluate(() => {
    const node = [...document.querySelectorAll('#doc td')][2].firstChild;
    const at = node.data.indexOf('CAS');
    getSelection().setBaseAndExtent(node, at, node, at + 3);
  });
  await addComment(page);
  await composer(page).locator('textarea').fill('spell it out');
  await composer(page).getByRole('button', { name: 'Save' }).click();
  await expect(cards(page)).toHaveCount(1);

  expect(await onDisk()).toContain('<!-- [markdown-explorer-comment] on "by CAS": spell it out -->');
  expect(await page.evaluate(() => [...CSS.highlights.get('mdx-comment')].map(String))).toEqual(['by CAS']);
});

test('a triple click comments on its own paragraph, not the next', async ({ page }) => {
  await open(page);
  await page.locator('#doc p', { hasText: 'First paragraph' }).click({ clickCount: 3 });
  await addComment(page);
  await composer(page).locator('textarea').fill('rewrite');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(cards(page)).toHaveCount(1);
  expect(await onDisk()).toContain(`${FIRST}\n<!-- [markdown-explorer-comment] on "${FIRST}": rewrite -->`);
});

test('commenting leaves the page scrolled where it was', async ({ page }) => {
  await open(page);
  const before = await scrollPart(page, 0.5);
  await spySettled(page); // a scroll event still on its way would close the menu
  const passage = await page.evaluate(() => {
    const pane = document.getElementById('content').getBoundingClientRect();
    return [...document.querySelectorAll('#doc p')].find((p) => p.getBoundingClientRect().top > pane.top + 100).textContent;
  });

  // Hold the answer until the watcher has reported the write, so its event cannot
  // win the race and reload to the section heading.
  await page.route('**/api/file?*', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({ response });
  });

  // Every position the pane passes through, because the final one is right either way.
  await page.evaluate(() => {
    window.tops = [];
    const pane = document.getElementById('content');
    pane.addEventListener('scroll', () => window.tops.push(pane.scrollTop));
  });
  await comment(page, passage, 'why?');
  await page.waitForTimeout(400);

  expect(await scrollTop(page)).toBe(before);
  expect((await page.evaluate(() => window.tops)).filter((top) => top !== before)).toEqual([]);
});

test('a comment can be edited and deleted', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'first try');

  await cards(page).click({ button: 'right' });
  await menuItem(page, 'Edit comment').click();
  await expect(composer(page).locator('textarea')).toHaveValue('first try');
  await composer(page).locator('textarea').fill('second try');
  await composer(page).getByRole('button', { name: 'Save' }).click();
  await expect(cards(page)).toContainText('second try');
  expect(await onDisk()).toContain('on "weak claim": second try -->');

  page.once('dialog', (dialog) => dialog.accept());
  // The marked passage answers for its card.
  await page.evaluate(() => getSelection().removeAllRanges());
  const passage = await page.evaluate(() => {
    const r = [...CSS.highlights.get('mdx-comment')][0].getClientRects()[0];
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.click(passage.x, passage.y, { button: 'right' });
  await menuItem(page, 'Delete comment').click();
  await expect(cards(page)).toHaveCount(0);
  expect(await onDisk()).toBe(DOC);
});

test('a comment removed on disk leaves the page', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'cite a source');
  await saveOnDisk(root, 'review.md', DOC.replace('a weak claim', 'a sourced claim'));
  await expect(page.locator('#doc')).toContainText('a sourced claim');
  await expect(cards(page)).toHaveCount(0);
});

test('a comment finds its paragraph again when the file moves underneath it', async ({ page }) => {
  await open(page);
  await select(page, 'weak claim');
  await addComment(page);
  await composer(page).locator('textarea').fill('cite');

  const moved = DOC.replace('# Review\n', '# Review\n\nInserted by somebody else.\n');
  await saveOnDisk(root, 'review.md', moved);
  await expect(page.locator('#doc')).toContainText('Inserted by somebody else.');
  await composer(page).getByRole('button', { name: 'Save' }).click();

  await expect(cards(page)).toHaveCount(1);
  expect(await onDisk()).toBe(moved.replace(FIRST, `${FIRST}\n<!-- [markdown-explorer-comment] on "weak claim": cite -->`));
});

test('a comment whose paragraph was rewritten is refused and kept', async ({ page }) => {
  await open(page);
  await select(page, 'weak claim');
  await addComment(page);
  await composer(page).locator('textarea').fill('cite');

  const rewritten = DOC.replace(FIRST, 'Nothing like it.');
  await saveOnDisk(root, 'review.md', rewritten);
  await expect(page.locator('#doc')).toContainText('Nothing like it.');
  await composer(page).getByRole('button', { name: 'Save' }).click();

  await expect(composer(page).locator('.composer-error')).toContainText('changed on disk');
  await expect(composer(page).locator('textarea')).toHaveValue('cite');
  expect(await onDisk()).toBe(rewritten);
});

test('read-only shows comments and offers no way to write one', async ({ page }) => {
  const other = await launch({ readOnly: true });
  try {
    await saveOnDisk(other.root, 'review.md', `${FIRST}\n<!-- [markdown-explorer-comment] cite -->\n`);
    await page.goto(`${other.base}/?path=review.md`);
    await expect(cards(page)).toContainText('cite');
    await cards(page).click({ button: 'right' });
    await expect(page.locator('#ctx-menu')).toBeHidden();
    await select(page, 'weak claim');
    await rightClickSelection(page);
    await expect(page.locator('#ctx-menu')).toBeHidden();
    await page.keyboard.press('c');
    await expect(composer(page)).toBeHidden();
  } finally {
    await other.stop();
  }
});

test('the watcher reporting our comment mid-reload does not start a second reload', async ({ page }) => {
  await open(page);
  let renders = 0;
  await page.route('**/api/file?*', async (route) => {
    if (route.request().method() === 'GET') {
      renders++;
      await new Promise((resolve) => setTimeout(resolve, 500)); // well past the watcher's debounce
    }
    await route.continue();
  });
  await comment(page, 'weak claim', 'cite');
  await expect(cards(page)).toHaveCount(1);
  await page.waitForTimeout(200);
  expect(renders).toBe(1);
});

test('a right click away from the selection keeps the browser menu', async ({ page }) => {
  await open(page);
  // What macOS does on its own: the word under the press is selected before
  // contextmenu fires. Done by hand so it happens on every platform.
  await page.evaluate(() => {
    document.getElementById('doc').addEventListener(
      'mousedown',
      (event) => getSelection().selectAllChildren(event.target),
      true,
    );
  });
  await page.locator('#doc p', { hasText: 'Second paragraph' }).click({ button: 'right', position: { x: 20, y: 10 } });
  expect(await page.evaluate(() => String(getSelection()).trim())).not.toBe('');
  await expect(page.locator('#ctx-menu')).toBeHidden();
});

test('c comments on the selection', async ({ page }) => {
  await open(page);
  await select(page, 'weak claim');
  await page.keyboard.press('c');
  await expect(composer(page).locator('.composer-quote')).toHaveText('weak claim');
  await expect(composer(page).locator('textarea')).toHaveValue('');
});

test('Ctrl+K comments on the selection', async ({ page }) => {
  await open(page);
  await select(page, 'weak claim');
  await page.keyboard.press('Control+k');
  await expect(composer(page).locator('.composer-quote')).toHaveText('weak claim');
  await expect(composer(page).locator('textarea')).toHaveValue('');
});

test('Ctrl+K on a marked passage edits its comment', async ({ page }) => {
  await open(page);
  await saveOnDisk(root, 'review.md', DOC.replace(FIRST, `${FIRST}\n<!-- [markdown-explorer-comment] on "weak claim": cite it -->`));
  await expect(cards(page)).toHaveCount(1);
  await select(page, 'claim');
  await page.evaluate(() => getSelection().collapseToStart()); // where a click on the word leaves it
  await page.keyboard.press('Control+k');
  await expect(composer(page).locator('textarea')).toHaveValue('cite it');
});

test('Ctrl+K with nothing selected does nothing', async ({ page }) => {
  await open(page);
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(200); // the composer opens synchronously, so this is margin, not a race
  await expect(composer(page)).toBeHidden();
});

const THREE = `${DOC.replace(FIRST, `${FIRST}\n<!-- [markdown-explorer-comment] on "weak claim": near the top -->`)
  .replace('Filler 20.', 'Filler 20.\n<!-- [markdown-explorer-comment] on "Filler 20.": in the middle -->')
  .replace('Filler 30.', 'Filler 30.\n<!-- [markdown-explorer-comment] no passage -->')}`;
const items = (page) => page.locator('#comment-list button');

/** Where an element sits in the document pane, 0 at the top and 1 at the foot. */
const placeInPane = (locator) =>
  locator.evaluate((el) => {
    const pane = document.getElementById('content').getBoundingClientRect();
    return (el.getBoundingClientRect().top - pane.top) / pane.height;
  });

test('the Comments tab lists the comments and scrolls to the one clicked', async ({ page }) => {
  await open(page);
  await expect(page.locator('#toc')).toBeVisible(); // the outline is the default
  await expect(page.locator('#comment-count')).toHaveText('');
  await saveOnDisk(root, 'review.md', THREE);
  await expect(page.locator('#comment-count')).toHaveText('3');

  await page.getByRole('button', { name: 'Comments' }).click();
  await expect(page.locator('#toc')).toBeHidden();
  await expect(items(page)).toHaveText(['near the top', 'in the middle', 'no passage']);

  for (const i of [1, 2, 0]) {
    await items(page).nth(i).click();
    await expect.poll(() => placeInPane(cards(page).nth(i))).toBeGreaterThan(0);
    await expect.poll(() => placeInPane(cards(page).nth(i))).toBeLessThan(0.4);
  }

  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.locator('#toc a.active')).toBeVisible();
  await expect(page.locator('#comment-list')).toBeHidden();
});

test('the list follows the document: emptied with the file, and by the agent', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'cite');
  await page.getByRole('button', { name: 'Comments' }).click();
  await expect(items(page)).toHaveText(['cite']);
  await saveOnDisk(root, 'review.md', DOC);
  await expect(page.locator('#comment-list')).toHaveText('No comments.');
});

test.describe('on a touchscreen', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a selection offers a button, and a tap on the card edits it', async ({ page }) => {
    await open(page);
    await select(page, 'weak claim');
    await page.locator('body > #comment-button').tap();
    await expect(composer(page).locator('textarea')).toBeFocused();
    await composer(page).locator('textarea').fill('cite');
    await composer(page).getByRole('button', { name: 'Save' }).tap();
    await expect(composer(page)).toBeHidden();
    expect(await onDisk()).toContain('on "weak claim": cite -->');

    await cards(page).tap();
    await menuItem(page, 'Edit comment').tap();
    await composer(page).locator('textarea').fill('cite it');
    await composer(page).getByRole('button', { name: 'Save' }).tap();
    await expect(cards(page)).toContainText('cite it');
  });

  test('picking from the list closes the drawer over the comment', async ({ page }) => {
    await open(page);
    await saveOnDisk(root, 'review.md', THREE);
    await expect(cards(page)).toHaveCount(3);
    await page.locator('#open-right').tap();
    await page.getByRole('button', { name: 'Comments' }).tap();
    await items(page).nth(1).tap();
    await expect(page.locator('html[data-drawer]')).toHaveCount(0);
    await expect.poll(() => placeInPane(cards(page).nth(1))).toBeLessThan(0.4);
  });

  test('the button survives the tap that drops the selection, then goes', async ({ page }) => {
    await open(page);
    const offer = page.locator('body > #comment-button');
    await select(page, 'weak claim');
    await expect(offer).toBeVisible();
    // iOS collapses the selection between touchstart and click.
    await page.evaluate(async () => {
      getSelection().removeAllRanges();
      await new Promise((resolve) => setTimeout(resolve, 100));
      document.getElementById('comment-button').click();
    });
    await expect(composer(page).locator('.composer-quote')).toHaveText('weak claim');

    await composer(page).getByRole('button', { name: 'Cancel' }).tap();
    await select(page, 'weak claim');
    await expect(offer).toBeVisible();
    await page.evaluate(() => getSelection().removeAllRanges());
    await expect(offer).toBeHidden();
  });
});

test('a mouse selection raises no button', async ({ page }) => {
  await open(page);
  await page.mouse.click(600, 400);
  await select(page, 'weak claim');
  await page.waitForTimeout(100);
  await expect(page.locator('body > #comment-button')).toBeHidden();
});

test('the explorer marks a file once it holds a comment, and unmarks it when resolved', async ({ page }) => {
  const row = page.locator('#tree a.file[data-path="review.md"]');
  await open(page);
  await expect(row).not.toHaveAttribute('data-comments'); // the fenced example is not a comment

  await comment(page, 'weak claim', 'cite a source');
  await expect(row).toHaveAttribute('data-comments', '1');

  // An agent resolving it on disk reaches the explorer through the open file's stream.
  await saveOnDisk(root, 'review.md', DOC);
  await expect(row).not.toHaveAttribute('data-comments');
});

test('a closed directory hints at the comments inside it, an open one leaves that to its files', async ({ page }) => {
  await fs.mkdir(path.join(root, 'drafts'), { recursive: true });
  await saveOnDisk(root, 'drafts/plan.md', '# Plan\n\nStep.\n<!-- [markdown-explorer-comment] on "Step": which? -->\n');
  try {
    await open(page);
    const summary = page.locator('#tree details[data-path="drafts"] > summary');
    const ring = () => summary.evaluate((el) => getComputedStyle(el, '::after').content);

    // The server may still hold the previous test's tree for its cached second,
    // from before drafts/ existed; focus runs loadTree again until it lets go.
    const plan = page.locator('#tree a.file[data-path="drafts/plan.md"]');
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(plan).toHaveAttribute('data-comments', '1', { timeout: 300 });
    }).toPass();
    await expect(summary).toHaveClass(/has-comments/);

    // A directory that appeared after the expanded set was saved arrives closed.
    const details = page.locator('#tree details[data-path="drafts"]');
    await expect(details).not.toHaveAttribute('open');
    expect(await ring()).not.toBe('none');

    await summary.click();
    await expect(details).toHaveAttribute('open');
    expect(await ring()).toBe('none'); // open: the file's own dot is on screen
  } finally {
    await fs.rm(path.join(root, 'drafts'), { recursive: true, force: true });
  }
});
