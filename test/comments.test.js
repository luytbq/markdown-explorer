import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  COMMENT_PREFIX,
  followBlock,
  formatComment,
  insertComment,
  parseComment,
  replaceComment,
  shortenQuote,
} from '../public/comments.js';
import { renderMarkdown } from '../src/render.js';

const dataOf = (comment) => comment.slice('<!--'.length, -'-->'.length);

/** Comment on the block holding `needle`, at the place render.js gives it. */
function commentOn(source, needle, text = 'fix') {
  const { html } = renderMarkdown(source, 'a.md');
  const before = html.slice(0, html.indexOf(needle));
  const tag = [...before.matchAll(/<\w+[^>]* data-line="[^>]*>|<!--mdx-lines .*?-->/g)].at(-1)[0];
  const attr = (name) => new RegExp(` data-line-${name}="([^"]*)"`).exec(tag)?.[1];
  const { note, indent } = tag.startsWith('<!--')
    ? JSON.parse(tag.slice('<!--mdx-lines '.length, -3))
    : { note: Number(attr('note') ?? attr('end')), indent: attr('indent') ?? '' };
  return insertComment(source, note, indent, formatComment({ quote: '', text }));
}

const C = `<!-- ${COMMENT_PREFIX} fix -->`;

test('a comment is one line, opens with the prefix, and reads back as it was typed', () => {
  const comment = formatComment({ quote: 'the old way', text: 'say why' });
  assert.equal(comment, '<!-- [markdown-explorer-comment] on "the old way": say why -->');

  for (const [quote, text] of [
    ['say "hi": now \\ then', 'one\ntwo'],
    ['a --> b', 'ends --> early, --!> too, <!-- nested -->'],
    ['&gt; & &amp;gt;', '&lt;!-- as typed'],
    ['', 'no quote'],
  ]) {
    const full = formatComment({ quote, text });
    assert.equal(full.includes('\n'), false);
    assert.equal(full.indexOf('-->'), full.length - 3);
    assert.equal(full.includes('--!>'), false);
    assert.deepEqual(parseComment(dataOf(full)), { quote, text });
  }
});

test('a comment that is not ours is not parsed as one', () => {
  assert.equal(parseComment(' @config '), null);
  assert.equal(parseComment(' about [markdown-explorer-comment] '), null);
});

test('a long quote keeps both ends and never splits a character', () => {
  const quote = shortenQuote(`start ${'😀'.repeat(300)} end`);
  assert.ok(quote.startsWith('start 😀') && quote.endsWith('😀 end'));
  assert.ok(quote.isWellFormed?.() ?? true);
  assert.ok([...quote].length < 200);
});

test('a comment goes on the line under its block', () => {
  assert.equal(commentOn('# T\n\none\ntwo\n\nthree\n', 'one'), `# T\n\none\ntwo\n${C}\n\nthree\n`);
  assert.equal(commentOn('---\ntitle: x\n---\n\none\n', 'one'), `---\ntitle: x\n---\n\none\n${C}\n`);
  assert.equal(commentOn('last', 'last'), `last\n${C}`);
});

test('a second comment goes after the first', () => {
  const once = commentOn('one\n', 'one', 'first');
  assert.match(commentOn(once, 'one', 'second'), /first -->\n<!-- .*second -->\n$/);
});

test('a comment never lands inside a table or a blockquote', () => {
  assert.equal(commentOn('| a |\n|---|\n| 1 |\n| 2 |\n\nx\n', '1'), `| a |\n|---|\n| 1 |\n| 2 |\n${C}\n\nx\n`);
  assert.equal(commentOn('> - one\n> - two\n\nx\n', 'one'), `> - one\n> - two\n${C}\n\nx\n`);
});

test('a comment on a list item stays in the item and above what is nested under it', () => {
  assert.equal(commentOn('- one\n  - sub\n- two\n', 'one'), `- one\n  ${C}\n  - sub\n- two\n`);
  assert.equal(commentOn('- one\n  - sub\n- two\n', 'sub'), `- one\n  - sub\n    ${C}\n- two\n`);
  assert.equal(commentOn('1. one\n\n2. two\n', 'one'), `1. one\n   ${C}\n\n2. two\n`);
});

test('a comment on code goes after the fence, or before one that never closes', () => {
  assert.equal(commentOn('```\ncode\n```\n', 'code'), `\`\`\`\ncode\n\`\`\`\n${C}\n`);
  assert.equal(commentOn('a\n\n```\ncode\n', 'code'), `a\n\n${C}\n\`\`\`\ncode\n`);
});

test('a comment on raw html goes after that html', () => {
  assert.equal(commentOn('a\n\n<div>\nraw\n</div>\n\nb\n', 'raw'), `a\n\n<div>\nraw\n</div>\n${C}\n\nb\n`);
});

test('a comment stays out of an md-to-docx @style paragraph', () => {
  const styled = '<!-- @style align=center -->\nTitle\n<!-- /style -->\n\nx\n';
  assert.equal(commentOn(styled, 'Title'), `<!-- @style align=center -->\nTitle\n<!-- /style -->\n${C}\n\nx\n`);

  const next = '<!-- @style bold /-->\nTitle\n';
  assert.equal(insertComment(next, 1, '', C), `${C}\n${next}`);

  // Shown as an example in a fence, it styles nothing.
  const fenced = '```\n<!-- @style bold -->\n```\n\npara\n';
  assert.equal(commentOn(fenced, 'para'), `${fenced}${C}\n`);
});

test('deleting a comment leaves the file as it was before it', () => {
  for (const [source, needle] of [['- one\n- two\n', 'one'], ['one\n\ntwo\n', 'one'], ['last', 'last']]) {
    assert.equal(replaceComment(commentOn(source, needle), C, 0, null), source);
  }
  assert.equal(replaceComment(`a ${C} b\n`, C, 0, null), 'a  b\n');
  assert.equal(replaceComment('gone\n', C, 0, null), null);
});

test('of two identical comments, the one at or after the line is the one changed', () => {
  assert.equal(replaceComment(`a\n${C}\n\nb\n${C}\n`, C, 3, null), `a\n${C}\n\nb\n`);
});

test('a block is followed through edits elsewhere, and given up on once it changed', () => {
  const place = { line: 2, note: 3 };
  assert.equal(followBlock('a\n\nb\n', 'a\n\nb\n', place), 3);
  assert.equal(followBlock('a\n\nb\n', 'new\n\na\n\nb\n', place), 5);
  assert.equal(followBlock('a\r\n\r\nb\r\n', 'a\n\nb\n', place), 3);
  assert.equal(followBlock('a\n\nb\n', 'a\n\nB\n', place), null);
});
