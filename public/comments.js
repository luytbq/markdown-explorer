/**
 * Review comments, as text in the document's own source. No DOM in here, so node
 * can test it.
 *
 * A comment is an HTML comment alone on one line:
 *
 *   <!-- [markdown-explorer-comment] on "the selected text": what to change -->
 *
 * The shape is a contract with two outsiders. A person or an agent finds comments
 * by searching for the prefix and resolves one by deleting its line, so a comment
 * never spans two. And md-to-docx drops an ordinary comment only when it starts a
 * line, and reads one whose text starts with @ as a directive, so a comment always
 * has its line to itself and always starts with the bracket.
 */

export const COMMENT_PREFIX = '[markdown-explorer-comment]';

const COMMENT_LINE_RE = /^\s*<!--\s*\[markdown-explorer-comment\]/;
const COMMENT_RE = /^\s*\[markdown-explorer-comment\]\s*(?:on "((?:[^"\\]|\\.)*)":\s*)?([\s\S]*?)\s*$/;

const QUOTE_HEAD = 120;
const QUOTE_TAIL = 60;
export const ELLIPSIS = ' … ';

// Anything that would close the comment early, or open another inside it. An
// entity already in the text is escaped first, so it comes back as it was typed.
const escapeText = (s) =>
  s
    .replace(/&(?=(?:amp|lt|gt);)/g, '&amp;')
    .replace(/<(?=!--)/g, '&lt;')
    .replace(/(--!?)>/g, '$1&gt;');
const unescapeText = (s) => s.replace(/&(amp|lt|gt);/g, (_, name) => ({ amp: '&', lt: '<', gt: '>' })[name]);

/** One line, and short enough to read: a long passage keeps its two ends. */
export function shortenQuote(text) {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  if (chars.length <= QUOTE_HEAD + QUOTE_TAIL) return chars.join('');
  return chars.slice(0, QUOTE_HEAD).join('').trimEnd() + ELLIPSIS + chars.slice(-QUOTE_TAIL).join('').trimStart();
}

export function formatComment({ quote, text }) {
  const on = quote ? ` on "${escapeText(quote).replace(/[\\"]/g, '\\$&')}":` : '';
  const body = escapeText(text.trim()).replace(/\s*(?:\r\n?|\n)\s*/g, '<br>');
  return `<!-- ${COMMENT_PREFIX}${on} ${body} -->`;
}

/** @param {string} data  what is between the delimiters. Null when it is not one of ours. */
export function parseComment(data) {
  const match = COMMENT_RE.exec(data);
  if (!match) return null;
  return {
    quote: unescapeText((match[1] ?? '').replace(/\\(.)/g, '$1')),
    text: unescapeText(match[2].replace(/<br\s*\/?>/gi, '\n')),
  };
}

// The same line endings the parser counted lines in. The server puts the file's
// own back on when it saves.
const toLines = (source) => source.replace(/\r\n/g, '\n').split('\n');

/**
 * md-to-docx reads `<!-- @style … -->` alone on a line, through its closing tag,
 * as one styled paragraph, and the self-closing form as styling the next line. A
 * comment put inside either is printed into the .docx as text, so the line moves
 * out of it.
 */
function clearOfStyle(lines, at) {
  let fence = null;
  for (let i = 0; i < at; i++) {
    const mark = /^\s*(```|~~~)/.exec(lines[i])?.[1];
    if (mark && (fence === null || fence === mark)) {
      fence = fence ? null : mark;
      continue;
    }
    if (fence) continue;

    const open = /^\s*<!--\s*@style\b([^>]*?)-->/i.exec(lines[i]);
    if (!open) continue;
    if (open[1].trimEnd().endsWith('/')) {
      if (i === at - 1 && lines[i].trim() === open[0].trim()) return i;
      continue;
    }

    let end = i;
    while (end < lines.length && !/<!--\s*@?\/style\s*-->/.test(lines[end])) end++;
    if (end === lines.length) return i; // never closed: it swallows the rest of the file
    if (end >= at) return end + 1;
    i = end;
  }
  return at;
}

/**
 * @param {number} at  line to insert before, as render.js worked it out
 * @param {string} indent  keeps the comment inside the list item it belongs to
 */
export function insertComment(source, at, indent, comment) {
  const lines = toLines(source);
  let to = clearOfStyle(lines, at);
  const pad = to === at ? indent : '';
  while (to < lines.length && COMMENT_LINE_RE.test(lines[to])) to++; // after the ones already there
  lines.splice(to, 0, pad + comment);
  return lines.join('\n');
}

/**
 * Swap a comment for another, or with null take it out, line and all.
 *
 * @param {string} raw  the whole comment, delimiters included
 * @param {number} fromLine  where its block starts: the same text can appear twice
 * @returns {string|null} null when the comment is no longer there
 */
export function replaceComment(source, raw, fromLine, replacement) {
  const lines = toLines(source);
  const text = lines.join('\n');
  const offset = lines.slice(0, fromLine).reduce((sum, line) => sum + line.length + 1, 0);
  let start = text.indexOf(raw, offset);
  if (start === -1) start = text.indexOf(raw);
  if (start === -1) return null;
  let end = start + raw.length;

  if (replacement !== null) return text.slice(0, start) + replacement + text.slice(end);

  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const newline = text.indexOf('\n', end);
  const lineEnd = newline === -1 ? text.length : newline;
  if (text.slice(lineStart, start).trim() === '' && text.slice(end, lineEnd).trim() === '') {
    if (newline !== -1) return text.slice(0, lineStart) + text.slice(newline + 1);
    return text.slice(0, Math.max(0, lineStart - 1));
  }
  return text.slice(0, start) + text.slice(end);
}

/**
 * Where a block went when the file changed while a comment on it was being typed.
 * Only an untouched block counts, the nearest one if there are several.
 *
 * @returns {number|null} the new insertion line
 */
export function followBlock(before, after, { line, note }) {
  const old = toLines(before);
  const now = toLines(after);
  const block = old.slice(line, Math.max(note, line + 1));

  let best = null;
  for (let i = 0; i + block.length <= now.length; i++) {
    if (!block.every((text, n) => now[i + n] === text)) continue;
    if (best === null || Math.abs(i - line) < Math.abs(best - line)) best = i;
  }
  return best === null ? null : best + (note - line);
}
