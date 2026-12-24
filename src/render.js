import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js/lib/common';
import { posix } from 'node:path';

export const MARKDOWN_RE = /\.(md|markdown|mdown|mkd)$/i;

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const FRONTMATTER_RE = /^﻿?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;

/**
 * GitHub-compatible heading slug.
 *
 * \p{L}\p{N} with the u flag, not \w: `\w` is ASCII-only and would turn
 * "Café Menu" into "caf-menu". Normalising to NFC here is safe and wanted,
 * because this produces an HTML id, never a filesystem path.
 */
export function slugify(text) {
  const slug = text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-');
  return slug || 'section';
}

export function stripFrontmatter(source) {
  const match = FRONTMATTER_RE.exec(source);
  // The `m` flag the closing `---` needs also lets the opening one match at any
  // line start, so a horizontal rule mid-document opens a block that was never
  // frontmatter. Frontmatter is the first thing in the file or it is not
  // frontmatter, and the slice below trusts that: it cuts match[0].length off
  // the front, which is the match's end only when the match began at 0.
  if (!match || match.index !== 0) return { body: source, data: {} };

  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (kv) data[kv[1]] = kv[2].trim().replace(/^["'](.*)["']$/, '$1');
  }
  return { body: source.slice(match[0].length), data };
}

/** Heading text with the markup taken off, so `## The **fast** path` slugs cleanly. */
function plainText(inline) {
  let out = '';
  const walk = (children) => {
    for (const token of children ?? []) {
      if (token.type === 'text' || token.type === 'code_inline') out += token.content;
      else if (token.children) walk(token.children);
    }
  };
  walk(inline?.children);
  return out.trim();
}

const countNewlines = (s) => (s.match(/\n/g) ?? []).length;

const isExternal = (href) => SCHEME_RE.test(href) || href.startsWith('//');

/** Resolve a document-relative link to a root-relative POSIX path, or null to leave it alone. */
function resolveRel(target, dir) {
  if (!target) return null;
  const rel = target.startsWith('/')
    ? posix.normalize(target.slice(1))
    : posix.normalize(posix.join(dir, target));
  if (rel === '' || rel === '.' || rel === '..' || rel.startsWith('../')) return null;
  return rel;
}

const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');

/**
 * markdown-it runs every href and src through normalizeLink, so by the time a
 * renderer rule sees them they are already percent-encoded. Decode once before
 * resolving, or "./café-menu.png" gets encoded twice and 404s.
 *
 * Decoding first also means an obfuscated "%2e%2e%2f" becomes "../" and is
 * caught by resolveRel rather than being handed to the server still disguised.
 */
const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const splitHash = (href) => {
  const i = href.indexOf('#');
  return i === -1 ? [href, ''] : [href.slice(0, i), href.slice(i)];
};

const isBlank = (line) => line === undefined || line.trim() === '';

/** The whitespace that puts a line at a list item's content column, tabs kept as tabs. */
function itemIndent(line, parentIndent) {
  const marker = /^[ \t]*(?:[-*+]|\d{1,9}[.)])/.exec(line.slice(parentIndent.length))?.[0] ?? '';
  const gap = /^[ \t]*/.exec(line.slice(parentIndent.length + marker.length))[0];
  // An empty item, or one that opens with indented code: content starts one column on.
  const taken = gap === '' || gap.length > 4 ? ' ' : gap;
  return parentIndent + marker.replace(/[^\t]/g, ' ') + taken;
}

/**
 * Where a review comment on each block can go without changing what the document
 * says, to CommonMark or to md-to-docx: the line to insert it before, and the
 * indent that keeps it inside its list item.
 *
 * Never inside a table or a blockquote. A line in the middle of a table ends it,
 * and md-to-docx prints a comment that sits behind a `>` as text. So a block in
 * one of those goes after the outermost of them.
 */
function notePlaces(tokens, lines) {
  const places = new Map();
  const stack = [];

  tokens.forEach((token, i) => {
    if (token.nesting === -1) return stack.pop();

    if (token.block && token.map) {
      const entry = { token, indent: '' };
      const parentItem = stack.findLast((e) => e.token.type === 'list_item_open');
      entry.indent = parentItem?.indent ?? '';
      if (token.type === 'list_item_open') {
        const sameLine = parentItem?.token.map[0] === token.map[0];
        entry.indent = itemIndent(lines[token.map[0]], sameLine ? parentItem.indent : '');
      }

      const chain = [...stack, entry];
      const barrier = chain.find((e) => e.token.type === 'table_open' || e.token.type === 'blockquote_open');
      const { token: target, indent } = barrier ?? entry;

      let [from, at] = target.map;
      // A tight item's own text is a hidden paragraph, and stops short of the
      // items nested under it.
      const first = tokens[i + 1];
      if (target.type === 'list_item_open' && first?.type === 'paragraph_open' && first.hidden) at = first.map[1];
      while (at - 1 > from && isBlank(lines[at - 1])) at--;
      // An unclosed fence runs to the end of the file, so after it is still inside.
      if (target.type === 'fence' && !(at - from > 1 && /^[\s>]*(?:`{3,}|~{3,})\s*$/.test(lines[at - 1]))) at = from;

      places.set(token, { at, indent });
      if (token.nesting === 1) stack.push(entry);
    } else if (token.nesting === 1) {
      stack.push({ token, indent: stack.at(-1)?.indent ?? '' });
    }
  });

  return places;
}

/**
 * Elements the HTML parser reads as raw text up to their own end tag. One left
 * open in a document, which `--title <title>` in plain prose does, takes every
 * byte after it into the element and off the page. plaintext has no end tag at
 * all.
 */
const RAW_TEXT_TAGS = ['title', 'textarea', 'style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext'];
const RAW_TAG_RE = new RegExp(`^</?(${RAW_TEXT_TAGS.join('|')})(?=[\\s/>])[^>]*>$`, 'i');
// A closed comment is matched only to be stepped over: a review comment's text
// is read from the comment node, so escaping inside one would show the reader
// entities. An unclosed one would hide the rest of the page, like a raw-text tag.
const RAW_SCAN_RE = new RegExp(`<!--[\\s\\S]*?-->|(<!--)|<(${RAW_TEXT_TAGS.join('|')})(?=[\\s/>])[^>]*>`, 'gi');

/**
 * Escape every raw-text open tag, and every comment opener, in an html block
 * that the block itself does not close. A closed one (a <style> with its </style>) is left to work, and
 * the scan jumps past its contents, which are not markup.
 */
function defuseRawText(html, escape) {
  let out = '';
  let last = 0;
  RAW_SCAN_RE.lastIndex = 0;
  for (let m; (m = RAW_SCAN_RE.exec(html)); ) {
    if (!m[1] && !m[2]) continue;
    const tag = m[2]?.toLowerCase();
    const after = RAW_SCAN_RE.lastIndex;
    const close = !tag || tag === 'plaintext' ? null : new RegExp(`</${tag}[\\s/>]`, 'i').exec(html.slice(after));
    if (close) {
      RAW_SCAN_RE.lastIndex = after + close.index + close[0].length;
      continue;
    }
    out += html.slice(last, m.index) + escape(m[0]);
    last = after;
  }
  return out + html.slice(last);
}

/**
 * Tags whose effect reaches past their own element, to the whole page. A
 * <style> restyles mdv's own buttons, so a document can lay the real stop or
 * delete confirmation under text that asks for a harmless click. A <meta
 * http-equiv="refresh"> navigates the page away even though the policy forbids
 * every script. A <link> pulls a stylesheet or a preload. The policy cannot
 * stop the first two, so they are shown as written instead of taking effect.
 *
 * Any element can do the same through the top layer, which sits above every
 * z-index and outside #doc's paint containment: popover, opened without a
 * script by popovertarget, a hover through interestfor, or a dialog's
 * showModal through command and commandfor. A tag carrying one of those
 * attributes is shown as written too.
 *
 * Comments are stepped over: a review comment's text is read from the comment
 * node, and an escape inside one would show the reader entities. Quoted
 * attribute values are matched whole, so a > inside one neither ends the tag
 * early nor hides an attribute after it.
 */
const TAG_RE = /<!--[\s\S]*?-->|<\/?([a-z][^\s/>]*)(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const PAGE_TAGS = new Set(['style', 'meta', 'link']);
const TOP_LAYER_ATTR_RE = /[\s"'](?:popover|popovertarget|popovertargetaction|interestfor|commandfor|command)(?=[\s=/>]|$)/i;

function defusePageTags(html, escape) {
  return html.replace(TAG_RE, (m, name) => {
    if (m.startsWith('<!--')) return m;
    if (PAGE_TAGS.has(name.toLowerCase())) return escape(m);
    const attrs = m.replace(/"[^"]*"|'[^']*'/g, '""');
    return TOP_LAYER_ATTR_RE.test(attrs) ? escape(m) : m;
  });
}

/**
 * The html block kinds that end only on a closing sequence, mirroring
 * markdown-it's own table. Without the closing sequence markdown-it runs the
 * block to the end of the file and passes it out raw, and the browser then
 * takes the rest of the document into a comment or a raw-text element. Such a
 * line is better read as prose, where the inline rules escape it.
 */
const CLOSED_BLOCKS = [
  [/^<(script|pre|style|textarea)(?=(\s|>|$))/i, /<\/(script|pre|style|textarea)>/i],
  [/^<!--/, /-->/],
  [/^<\?/, /\?>/],
  [/^<![A-Z]/, />/],
  [/^<!\[CDATA\[/, /\]\]>/],
];

function createRenderer() {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    highlight(code, lang) {
      if (lang && hljs.getLanguage(lang)) {
        try {
          const out = hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
          return `<pre><code class="hljs language-${md.utils.escapeHtml(lang)}">${out}</code></pre>`;
        } catch {
          // fall through to the escaped form
        }
      }
      return `<pre><code class="hljs">${md.utils.escapeHtml(code)}</code></pre>`;
    },
  });

  // One pass over the token stream gives both the anchor ids and the outline.
  md.core.ruler.push('collect_headings', (state) => {
    const headings = [];
    const seen = new Map();

    for (let i = 0; i < state.tokens.length; i++) {
      const open = state.tokens[i];
      if (open.type !== 'heading_open') continue;

      const text = plainText(state.tokens[i + 1]);
      const base = slugify(text);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      const id = count === 0 ? base : `${base}-${count}`;

      open.attrSet('id', id);
      // The parser's own line for this heading, taken in the same pass as the id,
      // so the id and the line a search hit jumps to cannot drift apart.
      headings.push({ level: Number(open.tag.slice(1)), text, id, line: (open.map?.[0] ?? 0) + state.env.lineOffset });
    }

    state.env.headings = headings;
  });

  // Every rendered block says which source lines it came from, [data-line,
  // data-line-end) in the raw file, so the editor can open on the line the reader
  // had at the top of the view rather than only on the section's heading. The
  // frontmatter was cut off before parsing, so lineOffset adds it back.
  md.core.ruler.push('source_lines', (state) => {
    const { lineOffset } = state.env;
    const places = notePlaces(state.tokens, state.src.split('\n'));
    for (const [token, { at, indent }] of places) {
      const [line, end] = token.map;
      if (token.type === 'html_block') {
        token.meta = { line: line + lineOffset, note: at + lineOffset, indent };
        continue;
      }
      token.attrSet('data-line', String(line + lineOffset));
      token.attrSet('data-line-end', String(end + lineOffset));
      // Only where they say something data-line-end does not.
      if (at !== end) token.attrSet('data-line-note', String(at + lineOffset));
      if (indent) token.attrSet('data-line-indent', indent);
    }
  });

  // Raw html has no element of ours to carry its lines, and wrapping it would
  // break markup that opens in one block and closes in another. A comment node
  // can sit anywhere, so the lines travel in one just ahead of it.
  md.renderer.rules.html_block = (tokens, idx) =>
    `<!--mdx-lines ${JSON.stringify(tokens[idx].meta)}-->${defuseRawText(defusePageTags(tokens[idx].content, md.utils.escapeHtml), md.utils.escapeHtml)}`;

  // Inline html is one tag per token, so whether a raw-text tag is closed later
  // in the paragraph cannot be seen from here; it is always shown as written.
  md.renderer.rules.html_inline = (tokens, idx) => {
    const content = defusePageTags(tokens[idx].content, md.utils.escapeHtml);
    return RAW_TAG_RE.test(content) ? md.utils.escapeHtml(content) : content;
  };

  // ruler.at resets the rule's alt chains unless they are passed again, and
  // html_block has to keep interrupting paragraphs, references and blockquotes.
  const { fn: htmlBlock, alt } = md.block.ruler.__rules__.find((r) => r.name === 'html_block');
  md.block.ruler.at(
    'html_block',
    (state, startLine, endLine, silent) => {
      const start = state.bMarks[startLine] + state.tShift[startLine];
      const line = state.src.slice(start, state.eMarks[startLine]);
      const kind = CLOSED_BLOCKS.find(([open]) => open.test(line));
      if (kind && !kind[1].test(state.src.slice(start, state.eMarks[endLine - 1]))) return false;
      return htmlBlock(state, startLine, endLine, silent);
    },
    { alt: [...alt] },
  );

  // markdown-it returns a highlighter's <pre> as it is and drops the token's
  // attributes, so a fence has to put its source lines on by hand.
  const lineAttrs = (token) =>
    token.attrs ? token.attrs.filter(([k]) => k.startsWith('data-line')).map(([k, v]) => ` ${k}="${v}"`).join('') : '';

  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const info = tokens[idx].info.trim().split(/\s+/)[0] ?? '';
    if (info.toLowerCase() === 'mermaid') {
      env.hasMermaid = true;
      return `<pre class="mermaid"${lineAttrs(tokens[idx])}>${md.utils.escapeHtml(tokens[idx].content)}</pre>\n`;
    }
    // data-fence: the code starts one line below data-line, under the backticks,
    // where an indented code block's starts on data-line itself.
    return defaultFence(tokens, idx, options, env, self).replace(/^<pre/, `<pre${lineAttrs(tokens[idx])} data-fence`);
  };

  const defaultImage = md.renderer.rules.image;
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const src = tokens[idx].attrGet('src') ?? '';
    if (!isExternal(src)) {
      const rel = resolveRel(safeDecode(src), env.dir);
      if (rel) tokens[idx].attrSet('src', `${env.prefix}/files/${encodePath(rel)}`);
    }
    return defaultImage(tokens, idx, options, env, self);
  };

  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const href = token.attrGet('href') ?? '';

    if (href.startsWith('#')) {
      // A bare fragment already points at one of our heading ids.
    } else if (isExternal(href)) {
      token.attrSet('target', '_blank');
      token.attrSet('rel', 'noopener noreferrer');
    } else {
      const [pathPart, hash] = splitHash(href);
      const rel = resolveRel(safeDecode(pathPart), env.dir);
      if (rel && MARKDOWN_RE.test(rel)) {
        // Real href so middle-click and copy-link work; the app intercepts the
        // click. Query-only, so it keeps whatever path the app is mounted at and
        // needs no prefix of its own.
        token.attrSet('data-md-link', rel);
        token.attrSet('href', `?path=${encodeURIComponent(rel)}${hash}`);
      } else if (rel) {
        token.attrSet('href', `${env.prefix}/files/${encodePath(rel)}${hash}`);
      }
    }
    return self.renderToken(tokens, idx, options);
  };

  return md;
}

const md = createRenderer();

/**
 * @param {string} source  raw markdown
 * @param {string} relPosix  path of the document relative to root, POSIX-style
 * @param {string} prefix  url mount point, normalised: '' or '/docs'. The asset
 *   urls below are rooted at the origin, so they are the one thing in a rendered
 *   document that has to carry it.
 */
export function renderMarkdown(source, relPosix, prefix = '') {
  const { body, data } = stripFrontmatter(source);
  const dir = posix.dirname(relPosix);
  // Lines are counted in the body; lineOffset shifts them over however many
  // lines the frontmatter took, so they index the raw file the editor loads.
  const lineOffset = countNewlines(source.slice(0, source.length - body.length));
  const env = { dir: dir === '.' ? '' : dir, prefix, lineOffset, headings: [], hasMermaid: false };

  const html = md.render(body, env);
  const title =
    data.title ||
    env.headings.find((h) => h.level === 1)?.text ||
    posix.basename(relPosix);

  return { html, headings: env.headings, title, hasMermaid: env.hasMermaid };
}
