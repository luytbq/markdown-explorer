import { test } from 'node:test';
import assert from 'node:assert/strict';

import { slugify, stripFrontmatter, renderMarkdown } from '../src/render.js';

test('slugify keeps non-ASCII letters', () => {
  assert.equal(slugify('Café Menu'), 'café-menu');
  assert.equal(slugify('Café Menu: Step 1'), 'café-menu-step-1');
  assert.equal(slugify('Приложение'), 'приложение');
  assert.equal(slugify('日本語の見出し'), '日本語の見出し');
});

test('slugify strips punctuation and collapses whitespace', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(slugify('  spaced   out  '), 'spaced-out');
  assert.equal(slugify('a -- b'), 'a-b');
});

test('slugify never returns an empty id', () => {
  assert.equal(slugify('!!!'), 'section');
  assert.equal(slugify(''), 'section');
});

test('duplicate headings get distinct ids', () => {
  const { headings } = renderMarkdown('# Setup\n## Setup\n### Setup\n', 'a.md');
  assert.deepEqual(headings.map((h) => h.id), ['setup', 'setup-1', 'setup-2']);
  assert.deepEqual(headings.map((h) => h.level), [1, 2, 3]);
});

test('heading text drops inline markup', () => {
  const { headings } = renderMarkdown('## The **fast** `path`\n', 'a.md');
  assert.equal(headings[0].text, 'The fast path');
  assert.equal(headings[0].id, 'the-fast-path');
});

test('each heading carries the source line it sits on', () => {
  const { headings } = renderMarkdown('# A\n\ntext\n\n## B\n', 'a.md');
  // Zero-based, no frontmatter to shift over.
  assert.deepEqual(headings.map((h) => h.line), [0, 4]);
});

test('heading lines survive frontmatter and a fenced hash', () => {
  const source = ['---', 'title: X', '---', '', '# One', '', '```', '# not a heading', '```', '', '## Two', ''].join(
    '\n',
  );
  const { headings } = renderMarkdown(source, 'a.md');
  const lines = source.split('\n');

  // The line each heading reports is that heading's own line in the raw file:
  // the frontmatter offset is added back, and the # inside the fence is not a
  // heading and does not throw the count off.
  assert.deepEqual(headings.map((h) => h.id), ['one', 'two']);
  assert.equal(lines[headings[0].line], '# One');
  assert.equal(lines[headings[1].line], '## Two');
});

test('every block carries the raw-file lines it came from, fences included', () => {
  const source = [
    '---', 'title: X', '---', '', // 0-3
    'para one', 'still one', '', // 4-6
    '```js', 'x', '```', '', // 7-10
    '```mermaid', 'graph TD', '```', '', // 11-14
    '- item', // 15
  ].join('\n');
  const { html } = renderMarkdown(source, 'a.md');
  const lines = (tag) => [...html.matchAll(new RegExp(`<${tag} [^>]*data-line="(\\d+)" data-line-end="(\\d+)"`, 'g'))].map((m) => [Number(m[1]), Number(m[2])]);

  // End-exclusive, and shifted over the frontmatter so they index the raw file.
  assert.deepEqual(lines('p'), [[4, 6]]);
  // A highlighted fence and a mermaid one both bypass markdown-it's attribute
  // rendering, so each is checked on its own.
  assert.deepEqual(lines('pre'), [[7, 10], [11, 14]]);
  assert.deepEqual(lines('li'), [[15, 16]]);
});

test('heading ids land in the html', () => {
  const { html } = renderMarkdown('## Café Menu\n', 'a.md');
  assert.match(html, /<h2 id="café-menu"[ >]/);
});

test('stripFrontmatter removes the block and reads the title', () => {
  const { body, data } = stripFrontmatter('---\ntitle: "My Doc"\ntags: a\n---\n# Hi\n');
  assert.equal(body, '# Hi\n');
  assert.equal(data.title, 'My Doc');
  assert.equal(data.tags, 'a');
});

test('stripFrontmatter leaves a document without one alone', () => {
  const src = '# Hi\n\n---\n\nbelow\n';
  assert.equal(stripFrontmatter(src).body, src);
});

test('stripFrontmatter handles an empty block', () => {
  assert.equal(stripFrontmatter('---\n---\n# Hi\n').body, '# Hi\n');
});

// One horizontal rule cannot open a block, so the single-rule case above passes
// even with the anchor gone. Two rules is what it takes: they pair up into a
// block starting mid-document, and the slice then cuts that block's *length*
// off the top of the file, taking the opening prose with it.
test('stripFrontmatter ignores horizontal rules that pair up mid-document', () => {
  const src = '# Hi\n\nopening prose\n\n---\n\nmiddle\n\n---\n\nbelow\n';
  assert.equal(stripFrontmatter(src).body, src);
  assert.deepEqual(stripFrontmatter(src).data, {});
});

test('a document whose body pairs rules still renders its first heading', () => {
  const src = '# Title\n\nintro\n\n---\n\nmiddle\n\n---\n\nend\n';
  const { html, headings, title } = renderMarkdown(src, 'notes.md');
  assert.match(html, /<h1 id="title"[^>]*>Title<\/h1>/);
  assert.match(html, /intro/);
  assert.equal(title, 'Title');
  assert.equal(headings[0].line, 0);
});

test('title falls back to the first h1, then to the filename', () => {
  assert.equal(renderMarkdown('---\ntitle: From FM\n---\n# From H1\n', 'a.md').title, 'From FM');
  assert.equal(renderMarkdown('# From H1\n', 'a.md').title, 'From H1');
  assert.equal(renderMarkdown('no headings here\n', 'docs/a.md').title, 'a.md');
});

test('mermaid fences are not syntax highlighted', () => {
  const { html, hasMermaid } = renderMarkdown('```mermaid\ngraph TD;\nA-->B;\n```\n', 'a.md');
  assert.equal(hasMermaid, true);
  assert.match(html, /<pre class="mermaid"[^>]*>graph TD;\nA--&gt;B;\n<\/pre>/);
  assert.doesNotMatch(html, /hljs/);
});

test('other fences are syntax highlighted', () => {
  const { html, hasMermaid } = renderMarkdown('```js\nconst a = 1;\n```\n', 'a.md');
  assert.equal(hasMermaid, false);
  assert.match(html, /class="hljs language-js"/);
  assert.match(html, /hljs-keyword/);
});

test('an unknown language is escaped, not highlighted', () => {
  const { html } = renderMarkdown('```nosuchlang\n<script>x</script>\n```\n', 'a.md');
  assert.match(html, /&lt;script&gt;/);
});

test('relative images resolve against the document directory', () => {
  const { html } = renderMarkdown('![a](./img/a.png)\n', 'docs/guide.md');
  assert.match(html, /src="\/files\/docs\/img\/a\.png"/);
});

test('root-relative and absolute image sources', () => {
  assert.match(renderMarkdown('![a](/img/a.png)\n', 'docs/g.md').html, /src="\/files\/img\/a\.png"/);
  assert.match(renderMarkdown('![a](https://x/a.png)\n', 'a.md').html, /src="https:\/\/x\/a\.png"/);
  assert.match(renderMarkdown('![a](data:image/gif;base64,R0lGOD)\n', 'a.md').html, /src="data:image/);
});

test('an image escaping root is left untouched', () => {
  assert.match(renderMarkdown('![a](../../secret.png)\n', 'a.md').html, /src="\.\.\/\.\.\/secret\.png"/);
});

// markdown-it percent-encodes src/href before a renderer rule ever sees them.
// These pin the round-trip so a future edit cannot reintroduce double encoding.
test('unicode image paths are encoded exactly once', () => {
  const { html } = renderMarkdown('![a](./café-menu.png)\n', 'docs/g.md');
  assert.match(html, /src="\/files\/docs\/caf%C3%A9-menu\.png"/);
  assert.doesNotMatch(html, /%25/);
});

test('image paths with spaces are encoded exactly once', () => {
  const { html } = renderMarkdown('![a](<./café menu.png>)\n', 'docs/g.md');
  assert.match(html, /src="\/files\/docs\/caf%C3%A9%20menu\.png"/);
  assert.doesNotMatch(html, /%25/);
});

test('unicode markdown links carry a decoded data-md-link', () => {
  const { html } = renderMarkdown('[x](./café.md)\n', 'docs/g.md');
  assert.match(html, /data-md-link="docs\/café\.md"/);
  assert.doesNotMatch(html, /%25/);
});

test('percent-encoded traversal is caught before it reaches a url', () => {
  const { html } = renderMarkdown('![a](%2e%2e%2f%2e%2e%2fsecret.png)\n', 'docs/g.md');
  assert.doesNotMatch(html, /\/files\//);
});

test('markdown links become in-app navigations', () => {
  const { html } = renderMarkdown('[x](./other.md)\n', 'docs/g.md');
  assert.match(html, /data-md-link="docs\/other\.md"/);
  assert.match(html, /href="\?path=docs%2Fother\.md"/);
});

test('a markdown link keeps its fragment', () => {
  const { html } = renderMarkdown('[x](./other.md#usage)\n', 'docs/g.md');
  assert.match(html, /href="\?path=docs%2Fother\.md#usage"/);
});

test('bare fragments are left alone', () => {
  const { html } = renderMarkdown('[x](#usage)\n', 'a.md');
  assert.match(html, /href="#usage"/);
  assert.doesNotMatch(html, /data-md-link/);
});

test('external links open in a new tab, safely', () => {
  const { html } = renderMarkdown('[x](https://example.com)\n', 'a.md');
  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noopener noreferrer"/);
});

test('relative non-markdown links go through /files', () => {
  const { html } = renderMarkdown('[x](./report.pdf)\n', 'docs/g.md');
  assert.match(html, /href="\/files\/docs\/report\.pdf"/);
});

// The /files urls are rooted at the origin, so a mounted app has to move them.
test('a mount point moves the asset urls', () => {
  const img = renderMarkdown('![a](./img/a.png)\n', 'docs/g.md', '/docs-site');
  assert.match(img.html, /src="\/docs-site\/files\/docs\/img\/a\.png"/);

  const pdf = renderMarkdown('[x](./report.pdf#p2)\n', 'docs/g.md', '/docs-site');
  assert.match(pdf.html, /href="\/docs-site\/files\/docs\/report\.pdf#p2"/);

  const encoded = renderMarkdown('![a](./café-menu.png)\n', 'docs/g.md', '/docs-site');
  assert.match(encoded.html, /src="\/docs-site\/files\/docs\/caf%C3%A9-menu\.png"/);
  assert.doesNotMatch(encoded.html, /%25/);
});

// A query-only href keeps whatever path the app is mounted at, so prefixing it
// would be wrong twice: it would leave the mount point and drop the query.
test('a mount point leaves an in-app navigation alone', () => {
  const { html } = renderMarkdown('[x](./other.md#usage)\n', 'docs/g.md', '/docs-site');
  assert.match(html, /href="\?path=docs%2Fother\.md#usage"/);
  assert.match(html, /data-md-link="docs\/other\.md"/);
});

test('an escaping asset is left untouched, mount point or not', () => {
  const { html } = renderMarkdown('![a](../../secret.png)\n', 'a.md', '/docs-site');
  assert.match(html, /src="\.\.\/\.\.\/secret\.png"/);
  assert.doesNotMatch(html, /docs-site/);
});

test('tables and strikethrough are on', () => {
  const { html } = renderMarkdown('| a |\n|---|\n| 1 |\n\n~~gone~~\n', 'a.md');
  assert.match(html, /<table[ >]/);
  assert.match(html, /<s>gone<\/s>/);
});

test('a fence says its code starts below the backticks, an indented block does not', () => {
  const { html } = renderMarkdown('```js\nlet a\n```\n\n    plain\n\n```mermaid\ngraph TD;\n```\n', 'a.md');
  assert.match(html, /<pre data-line="0" data-line-end="3" data-fence><code class="hljs language-js">/);
  assert.match(html, /<pre data-line="4" data-line-end="5"><code/);
  assert.match(html, /<pre class="mermaid" data-line="6" data-line-end="9">/);
});

const RAW_TEXT_TAGS = ['title', 'textarea', 'style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext'];

// The browser reads everything after one of these as its text, up to its own end
// tag; left open, it takes the rest of the document off the page. The string
// still holds the paragraph after it either way, so what is asserted is that no
// open tag is left for the browser to read.
for (const tag of RAW_TEXT_TAGS) {
  test(`a <${tag}> in prose is shown as written and swallows nothing`, () => {
    const inline = renderMarkdown(`Run it with --opt <${tag}> if supported.\n\nThe paragraph after.\n`, 'a.md').html;
    assert.match(inline, new RegExp(`--opt &lt;${tag}&gt; if supported`));
    assert.doesNotMatch(inline, new RegExp(`<${tag}`, 'i'));
    assert.match(inline, /<p data-line="2" data-line-end="3">The paragraph after\.<\/p>/);

    const block = renderMarkdown(`<${tag}>\nfirst line\n\nThe paragraph after.\n`, 'a.md').html;
    assert.match(block, new RegExp(`&lt;${tag}&gt;`));
    assert.doesNotMatch(block, new RegExp(`<${tag}`, 'i'));
    assert.match(block, /<p data-line="3" data-line-end="4">The paragraph after\.<\/p>/);
  });
}

test('a raw-text tag inside an html block is escaped only when the block leaves it open', () => {
  const { html } = renderMarkdown('<div>\n<title> x\n<xmp>p{}</xmp>\n</div>\n\nAfter.\n', 'a.md');
  assert.match(html, /<div>\n&lt;title&gt; x\n<xmp>p\{\}<\/xmp>\n<\/div>/);
  assert.match(html, /<p data-line="5" data-line-end="6">After\.<\/p>/);
});

test('a closed script block is passed through for the page policy to refuse, a closed style block is shown as text', () => {
  const { html } = renderMarkdown('<style>\np { color: red }\n</style>\n\n<script>let a = 1;</script>\n\nAfter.\n', 'a.md');
  assert.match(html, /&lt;style&gt;\np \{ color: red \}\n&lt;\/style&gt;/);
  assert.match(html, /<script>let a = 1;<\/script>/);
});

test('an unclosed comment opener is prose, not a comment over the rest of the file', () => {
  for (const source of ['<!-- never closed\n\nAfter.\n', 'text <!-- never closed\n\nAfter.\n', '> <!-- quoted\n\nAfter.\n']) {
    const { html } = renderMarkdown(source, 'a.md');
    assert.match(html, /&lt;!-- /, source);
    assert.doesNotMatch(html, /<!-- (never|quoted)/, source);
    assert.match(html, /<p data-line="2" data-line-end="3">After\.<\/p>/, source);
  }
});

test('an unclosed comment inside an html block is escaped there', () => {
  const { html } = renderMarkdown('<div>\n<!-- open\n</div>\n\nAfter.\n', 'a.md');
  assert.match(html, /<div>\n&lt;!-- open\n<\/div>/);
});

test('a review comment keeps its raw text, a raw-text tag in it included', () => {
  const note = '<!-- [markdown-explorer-comment] on "x": use --title <title> -->';
  const block = renderMarkdown(`${note}\n\nAfter.\n`, 'a.md').html;
  assert.ok(block.includes(`-->${note}\n`), block);
  const inline = renderMarkdown(`Text ${note}\n`, 'a.md').html;
  assert.ok(inline.includes(`Text ${note}`), inline);
});

test('ordinary inline and block html is untouched', () => {
  const { html } = renderMarkdown('a<br>b <span class="k">c</span> <img src="https://x/y.png">\n\n<details><summary>s</summary>\n\nbody\n\n</details>\n', 'a.md');
  assert.match(html, /a<br>b <span class="k">c<\/span> <img src="https:\/\/x\/y\.png">/);
  assert.match(html, /<details><summary>s<\/summary>/);
  assert.match(html, /<\/details>/);
});

test('a style block is shown as written, never applied to the page', () => {
  const { html } = renderMarkdown('<style>#shutdown { opacity: 0 }</style>\n\ntext\n', 'a.md');
  assert.ok(!/<style/i.test(html), html);
  assert.ok(html.includes('&lt;style&gt;'), html);
});

test('a style tag inside inline svg or a paragraph is defused too', () => {
  const { html } = renderMarkdown('<svg><style>a{}</style></svg>\n\nword <STYLE >b{}</STYLE> word\n', 'a.md');
  assert.ok(!/<style/i.test(html), html);
});

test('a meta refresh and a link tag are shown as written', () => {
  const { html } = renderMarkdown(
    '<meta http-equiv="refresh" content="0;url=http://evil.example/">\n\n<link rel="stylesheet" href="x.css">\n',
    'a.md',
  );
  assert.ok(!/<meta/i.test(html), html);
  assert.ok(!/<link/i.test(html), html);
});

test('a review comment that quotes a style tag keeps its text untouched', () => {
  const { html } = renderMarkdown('text\n\n<!-- [markdown-explorer-comment] on "<style>": why -->\n', 'a.md');
  assert.ok(html.includes('<!-- [markdown-explorer-comment] on "<style>": why -->'), html);
});

test('a tag that reaches the top layer is shown as written, in a block or inline', () => {
  for (const src of [
    '<div popover id="x">over everything</div>\n',
    'see <button popovertarget="x">this</button> here\n',
    'hover <a href="#" interestfor="x">me</a>\n',
    '<button command="show-modal" commandfor="d">open</button>\n',
    '<div POPOVER=manual>upper case</div>\n',
  ]) {
    const { html } = renderMarkdown(src, 'a.md');
    assert.ok(!/<(div|button|a)\b[^>]*\b(popover|popovertarget|interestfor|command|commandfor)\b/i.test(html), html);
  }
});

test('a > inside a quoted value neither ends the tag nor hides a popover after it', () => {
  const { html } = renderMarkdown('<div title="a>b" popover>z</div>\n', 'a.md');
  assert.ok(!/<div\b/.test(html), html);
});

test('an attribute or value that only contains the word popover is left alone', () => {
  const { html } = renderMarkdown('<p data-popover="1" title="popover">ok</p>\n', 'a.md');
  assert.ok(html.includes('<p data-popover="1" title="popover">ok</p>'), html);
});
