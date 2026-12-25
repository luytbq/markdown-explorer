import {
  ELLIPSIS,
  followBlock,
  formatComment,
  insertComment,
  parseComment,
  replaceComment,
  shortenQuote,
} from './comments.js';
import { createPluginPage } from './plugins.js';

const explorerEl = document.getElementById('explorer');
const outlineEl = document.getElementById('outline');
const scrimEl = document.getElementById('drawer-scrim');
const openLeftBtn = document.getElementById('open-left');
const openRightBtn = document.getElementById('open-right');

const treeEl = document.getElementById('tree');
const searchEl = document.getElementById('search');
const searchNameBtn = document.getElementById('search-name');
const searchTextBtn = document.getElementById('search-text');
const docEl = document.getElementById('doc');
const tocEl = document.getElementById('toc');
const contentEl = document.getElementById('content');
const tabOutlineBtn = document.getElementById('tab-outline');
const tabCommentsBtn = document.getElementById('tab-comments');
const commentCountEl = document.getElementById('comment-count');
const commentListEl = document.getElementById('comment-list');
const themeBtn = document.getElementById('theme');
const signOutBtn = document.getElementById('sign-out');
const shutdownBtn = document.getElementById('shutdown');
const appVersionEl = document.getElementById('app-version');
const toggleLeftBtn = document.getElementById('toggle-left');
const toggleRightBtn = document.getElementById('toggle-right');

const editorEl = document.getElementById('editor');
const bannerEl = document.getElementById('banner');
const pathEl = document.getElementById('doc-path');
const dirtyEl = document.getElementById('dirty');
const saveStatusEl = document.getElementById('save-status');
const modeViewBtn = document.getElementById('mode-view');
const modeEditBtn = document.getElementById('mode-edit');
const saveBtn = document.getElementById('save');

const SPY_OFFSET = 80;
const TREE_POLL_MS = 10_000;
const MAX_REMEMBERED = 200;
const SAVED_FLASH_MS = 1500;

const state = {
  root: '',
  path: null,
  etag: null,
  activeId: null,
  headings: [],
  tree: null,
  query: '',
  searchMode: 'name', // 'name' filters paths on the client; 'text' searches contents on the server
  searchResults: null, // the last /api/search payload, so the 10s poll can re-render it
  events: null,
  eventsBroken: false,
  suppressSpy: false,

  treeEditing: false, // an inline input is open in the tree; renders are deferred
  renamePending: null, // old path of a rename in flight; its deletion event is ours

  mode: 'view', // 'view' | 'edit'
  readOnly: false,
  appTitle: 'markdown-explorer', // --title, once /api/config has answered
  docTitle: null,
  source: null, // the buffer as last read or written, so dirty is a comparison
  version: null, // content hash of what is on disk, and our optimistic lock
  eol: 'lf',
  saving: false,
  viewStale: false, // the rendered document behind the editor is out of date

  viewVersion: null, // content hash of the document as rendered
  commentWrite: null, // path of a comment being written; its change event is ours
  commentMissed: false, // a change arrived during that write and was not shown
  pluginArgs: [], // the --plugin flags, for the command the offline screen prints
};

let expanded = new Set();

const byId = (id) => docEl.querySelector(`[id="${CSS.escape(id)}"]`);

/**
 * Where this module was loaded from is where the app is mounted. --prefix serves
 * everything under a url path, and index.html is served off disk unchanged, so
 * nothing has told the page about it: static/ sits one level under the mount
 * point, so this module's parent directory is it.
 *
 * Derived rather than fetched on purpose. A mount point that arrived in a
 * response could not be known until that response landed, and the request for it
 * would already need to know it.
 */
const BASE = new URL('..', import.meta.url);
const api = (rel) => new URL(rel, BASE).href;

const pluginPage = createPluginPage({
  api,
  mainEl: document.getElementById('main'),
  contentEl,
  readOnly: () => state.readOnly,
  theme: () => currentTheme(),
  showBanner: (text, actions) => showBanner(text, actions),
  document: {
    path: () => state.path,
    mode: () => state.mode,
    isDirty: () => isDirty(),
    isComposing: () => draft !== null,
    selection() {
      if (state.mode !== 'view') return null;
      const selected = readSelection();
      if (!selected) return null;
      const start = sourceLinesOf(selected.range.startContainer);
      const end = sourceLinesOf(selected.last);
      return { text: selected.text, startLine: start?.line ?? null, endLine: end?.note ?? end?.line ?? null };
    },
    async open(rel, { anchor = null } = {}) {
      if (typeof rel !== 'string' || !mayDiscard()) return false;
      await loadFile(rel, { targetId: anchor });
      return state.path === rel;
    },
    async save() {
      if (!state.path) throw new Error('No document is open');
      if (state.readOnly) throw new Error('markdown-explorer is read-only');
      if (!isDirty()) return;
      await save();
      if (isDirty()) throw new Error('The document could not be saved');
    },
  },
});

// Query-only, so it keeps the mount point it is resolved against. Every route in
// the app is a query and a hash; the path never moves.
const urlFor = (rel, id) => `?path=${encodeURIComponent(rel)}${id ? `#${encodeURIComponent(id)}` : ''}`;
const parentDir = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

// Scroll memory ----------------------------------------------------------

/**
 * Where the reader was in each file, so switching back does not dump them at
 * the top. Keyed by path; insertion order doubles as a recency list.
 */
const positions = new Map();
let positionsLoaded = false;

const positionsKey = () => `mdx:scroll:${state.root}`;

function loadPositions() {
  if (positionsLoaded) return;
  positionsLoaded = true;
  try {
    const raw = sessionStorage.getItem(positionsKey());
    if (raw) for (const [rel, saved] of JSON.parse(raw)) positions.set(rel, saved);
  } catch {
    // Private mode can forbid storage. In-memory is a fine consolation.
  }
}

function savePositions() {
  if (!state.root) return; // no key yet; memory will do until the tree arrives
  try {
    sessionStorage.setItem(positionsKey(), JSON.stringify([...positions]));
  } catch {}
}

/** Snapshot the file we are about to leave. Call before state.path changes. */
function capturePosition() {
  if (!state.path) return;

  // In edit mode the document pane is display:none, so scrollTop and scrollHeight
  // both read 0. Capturing then would overwrite a real reading position with the
  // top of the file. pagehide fires here too: closing the tab mid-edit must not
  // erase where the reader was.
  if (state.mode === 'edit') return;

  positions.delete(state.path); // re-insert to move it to the recent end
  positions.set(state.path, {
    top: contentEl.scrollTop,
    height: contentEl.scrollHeight,
    id: state.activeId,
  });

  while (positions.size > MAX_REMEMBERED) positions.delete(positions.keys().next().value);
  savePositions();
}

// Theme -----------------------------------------------------------------

const currentTheme = () =>
  document.documentElement.dataset.theme ??
  (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');

themeBtn.addEventListener('click', async () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem('mdx:theme', next);
  } catch {}
  // Mermaid bakes its colours into the rendered SVG, so it has to run again. Not
  // while editing though: re-rendering the document would take the buffer with it.
  if (!docEl.querySelector('pre.mermaid, [data-processed]')) return;
  if (state.mode === 'edit') state.viewStale = true;
  else await reloadCurrent();
});

// Session -----------------------------------------------------------------

signOutBtn.addEventListener('click', async () => {
  if (isDirty()) return showBanner('Save or discard your changes before signing out.');
  try {
    await fetch(api('api/logout'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  } catch {
    // the reload below lands on whatever the server says now
  }
  location.reload();
});

/**
 * --password keeps sessions in the server's memory, so a restart, or a sign-out
 * in another tab, ends this one without a word. A clean page reloads onto the
 * sign-in. An unsaved buffer is never thrown away for it: signing in from another
 * tab sets the same cookie, so the save can simply be retried here.
 */
function sessionEnded() {
  if (!isDirty()) return location.reload();
  // Behind a password the session lapsed; with a token the server was restarted
  // with a new one, and only the link it printed brings the cookie back.
  showBanner('Your session has ended. Sign in again, or open the link markdown-explorer printed, in another tab, then save.');
}

// Side drawers ------------------------------------------------------------

const PANE_LABEL = { left: 'explorer', right: 'outline' };
const PANE_KEY = { left: '[', right: ']' };

const readPanes = () => ({
  left: document.documentElement.dataset.left === 'closed' ? 'closed' : 'open',
  right: document.documentElement.dataset.right === 'closed' ? 'closed' : 'open',
});

const PANE_TOGGLE = { left: toggleLeftBtn, right: toggleRightBtn };
const PANE_EL = { left: explorerEl, right: outlineEl };

/**
 * A narrow screen floats the pane over the grid instead of giving it a column,
 * and which of the two it is, is a question for the pane: the media query in
 * style.css is what makes it fixed, so asking keeps the breakpoint in one place
 * and cannot fall out of step with it on a rotation.
 */
const isDrawer = (side) => getComputedStyle(PANE_EL[side]).position === 'fixed';

const openDrawerSide = () => document.documentElement.dataset.drawer ?? null;

/**
 * The same button narrows a column and dismisses a drawer, so what it is called
 * depends on which layout the pane is in. Called on every toggle and on the
 * resize that carries a pane across the breakpoint, where nothing else runs.
 */
function refreshToggleLabels() {
  const panes = readPanes();
  for (const side of ['left', 'right']) {
    const drawer = isDrawer(side);
    const open = drawer ? openDrawerSide() === side : panes[side] === 'open';
    const label = drawer
      ? `${open ? 'Close' : 'Show'} the ${PANE_LABEL[side]}`
      : `${open ? 'Collapse' : 'Expand'} the ${PANE_LABEL[side]}`;

    const button = PANE_TOGGLE[side];
    button.setAttribute('aria-expanded', String(open));
    button.setAttribute('aria-label', label);
    button.title = `${label}  ${PANE_KEY[side]}`;
  }
}

function applyPanes(panes) {
  for (const side of ['left', 'right']) {
    if (panes[side] === 'open') delete document.documentElement.dataset[side];
    else document.documentElement.dataset[side] = 'closed';
  }
  refreshToggleLabels();

  try {
    localStorage.setItem('mdx:panes', JSON.stringify(panes));
  } catch {}
}

/**
 * Escape belongs to whatever is on top. The handler is added on open and removed
 * on close, the way the lightbox does it, so it never joins the registration-order
 * contest the ctx-menu handler documents - but it does have to run before the
 * editor's Escape, which registers later in this file, so it listens on the
 * capture phase. The ctx-menu opens from inside the drawer and sits above it, so
 * while a menu is up the press is the menu's.
 */
function onDrawerEscape(event) {
  if (event.key !== 'Escape' || !menuEl.hidden) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  closeDrawer();
}

function setDrawer(side) {
  const root = document.documentElement;
  if (side) root.dataset.drawer = side;
  else delete root.dataset.drawer;

  if (side) addEventListener('keydown', onDrawerEscape, true);
  else removeEventListener('keydown', onDrawerEscape, true);

  refreshToggleLabels();
}

function closeDrawer() {
  if (openDrawerSide()) setDrawer(null);
}

function togglePane(side) {
  // A drawer is transient, and mdx:panes is not: tapping one shut on a phone must
  // not rewrite the column widths this reader chose at a desk.
  if (isDrawer(side)) return setDrawer(openDrawerSide() === side ? null : side);

  const panes = readPanes();
  panes[side] = panes[side] === 'open' ? 'closed' : 'open';
  applyPanes(panes);

  // The content pane just changed width, and scrollspy only measures on scroll.
  // Nothing would recompute the highlight until the reader moved. A drawer is out
  // of flow and reflows nothing, which is why it returns above this.
  setTimeout(updateSpy, 200);
}

toggleLeftBtn.addEventListener('click', () => togglePane('left'));
toggleRightBtn.addEventListener('click', () => togglePane('right'));
openLeftBtn.addEventListener('click', () => togglePane('left'));
openRightBtn.addEventListener('click', () => togglePane('right'));
scrimEl.addEventListener('click', closeDrawer);

// Widen back past the breakpoint and the pane is a column again, where the
// attribute means nothing. Drop it rather than leave a stale flag behind, and
// relabel either way: the buttons mean something different on each side of it.
addEventListener('resize', () => {
  const side = openDrawerSide();
  if (side && !isDrawer(side)) setDrawer(null);
  else refreshToggleLabels();
});

addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (!lightboxEl.hidden) return; // `e` must not open the editor under the overlay
  if (pluginPage.isFromView(event)) return;
  const el = event.target;
  if (el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;

  if (event.key === '[') togglePane('left');
  else if (event.key === ']') togglePane('right');
  else if (event.key === '/') focusSearch();
  else return;
  event.preventDefault();
});

applyPanes(readPanes()); // sync the buttons with what the inline script decided

// Mermaid ---------------------------------------------------------------

let mermaidLoader = null;

function loadMermaid() {
  mermaidLoader ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = api('static/vendor/mermaid.min.js');
    script.onload = () => resolve(window.mermaid);
    script.onerror = () => reject(new Error('mermaid failed to load'));
    document.head.append(script);
  });
  return mermaidLoader;
}

/** Only fetches the 3.5MB bundle for documents that actually contain a diagram. */
async function renderMermaid() {
  const nodes = docEl.querySelectorAll('pre.mermaid');
  if (nodes.length === 0) return;

  try {
    const mermaid = await loadMermaid();
    mermaid.initialize({
      startOnLoad: false,
      theme: currentTheme() === 'dark' ? 'dark' : 'default',
      securityLevel: 'strict',
    });
    await mermaid.run({ nodes });
  } catch {
    // A diagram that will not parse should not take the document down with it.
  }
}

// Copy buttons -----------------------------------------------------------

const COPIED_FLASH_MS = 1200;
const copyTimers = new WeakMap();

/**
 * A copy button on every code block and every diagram.
 *
 * Two constraints, both measured against the running page, and both the reason
 * this wraps rather than just appending a button to the <pre>.
 *
 * The button cannot live inside the <pre>. The <pre> is the horizontal scroll
 * container, so an absolutely positioned child of it scrolls away with the code
 * the moment the reader drags a long line sideways. And mermaid reads the
 * element's textContent as the diagram definition, so a button in there would
 * put the word "Copy" into the graph.
 *
 * This must run before renderMermaid. mermaid.run replaces the element's content
 * with the rendered SVG and the diagram source is gone for good, so it is taken
 * here, while it is still there. The <pre> itself survives with its attributes,
 * which is why the dataset is a safe place to keep it.
 */
function decorateCodeBlocks() {
  for (const pre of docEl.querySelectorAll('pre')) {
    const isDiagram = pre.classList.contains('mermaid');
    if (isDiagram) pre.dataset.source = pre.textContent;

    const block = document.createElement('div');
    block.className = 'code-block';
    pre.replaceWith(block);
    block.append(pre);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy';
    button.textContent = 'Copy';
    button.setAttribute('aria-label', isDiagram ? 'Copy the diagram source' : 'Copy the code');
    block.append(button);
  }
}

function sourceOf(block) {
  const pre = block.querySelector('pre');
  const text = pre.classList.contains('mermaid')
    ? (pre.dataset.source ?? '') // stashed before mermaid ate it
    : (pre.querySelector('code') ?? pre).textContent;

  // A fence always leaves one newline at the end. Nobody wants to paste it.
  return text.replace(/\n$/, '');
}

/**
 * navigator.clipboard exists only in a secure context. localhost is one, so the
 * default setup is fine. The machine on the other side of --host or --allow-host
 * is not, and those flags exist precisely so somebody reads this from another
 * machine. Without the fallback the button would do nothing at all, in silence,
 * for exactly the people who asked for that setup.
 */
async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // no permission; the old way still works
    }
  }

  const staging = document.createElement('textarea');
  staging.value = text;
  staging.setAttribute('readonly', '');
  staging.style.position = 'fixed';
  staging.style.top = '0';
  staging.style.opacity = '0';
  document.body.append(staging);
  staging.select();

  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    staging.remove();
  }
}

async function onCopy(button) {
  const ok = await copyText(sourceOf(button.closest('.code-block')));

  button.textContent = ok ? 'Copied' : 'Failed';
  button.classList.toggle('copied', ok);

  clearTimeout(copyTimers.get(button));
  copyTimers.set(
    button,
    setTimeout(() => {
      button.textContent = 'Copy';
      button.classList.remove('copied');
    }, COPIED_FLASH_MS),
  );
}

// Lightbox ---------------------------------------------------------------

/**
 * The overlay lives outside #doc, so a live reload or theme repaint replacing
 * the document cannot take it down. What it shows is its own copy: a fresh
 * <img> on the same src, or a deep clone of a mermaid SVG. The clone's
 * url(#id) references still resolve against the original SVG's defs, which is
 * fine exactly because the original is still in the DOM behind the overlay.
 *
 * Fit mode scales to ~92% of the viewport: an image never above its natural
 * size (upscaled pixels are just blur), a diagram freely (vectors stay crisp).
 * When the natural size is larger than the fit, a click zooms to natural
 * pixels and the overlay scrolls to pan, centred on the point that was
 * clicked. Otherwise there is nothing to zoom and a click closes.
 */
const lightboxEl = document.createElement('div');
lightboxEl.id = 'lightbox';
lightboxEl.hidden = true;
document.body.append(lightboxEl);

let lightboxFull = { width: 0, height: 0 };

function sizeLightbox() {
  const media = lightboxEl.firstElementChild;
  if (!media) return;
  const { width, height } = lightboxFull;

  let scale = Math.min((innerWidth * 0.92) / width, (innerHeight * 0.92) / height);
  if (!(media instanceof SVGSVGElement)) scale = Math.min(1, scale);
  lightboxEl.classList.toggle('zoomable', scale < 1);

  const zoomed = lightboxEl.classList.contains('zoomed');
  media.style.width = `${zoomed ? width : width * scale}px`;
  media.style.height = `${zoomed ? height : height * scale}px`;
}

function closeLightbox() {
  lightboxEl.hidden = true;
  lightboxEl.classList.remove('zoomed');
  lightboxEl.replaceChildren();
  removeEventListener('keydown', onLightboxKey);
}

function onLightboxKey(event) {
  if (event.key !== 'Escape') return;
  closeLightbox();
  // Scoped: added on open, removed on close, so it never joins the
  // registration-order contest the ctx-menu Escape handler documents.
  event.stopImmediatePropagation();
}

function openLightbox(node) {
  let media;
  if (node instanceof SVGSVGElement) {
    media = node.cloneNode(true);
    media.style.maxWidth = ''; // mermaid pins one; the overlay sizes the clone itself
    const box = node.viewBox.baseVal;
    lightboxFull = box?.width
      ? { width: box.width, height: box.height }
      : { width: node.clientWidth, height: node.clientHeight };
  } else {
    media = document.createElement('img');
    media.src = node.currentSrc || node.src;
    media.alt = node.alt;
    lightboxFull = { width: node.naturalWidth, height: node.naturalHeight };
  }

  lightboxEl.classList.remove('zoomed');
  lightboxEl.replaceChildren(media);
  lightboxEl.hidden = false;
  sizeLightbox();
  addEventListener('keydown', onLightboxKey);
}

lightboxEl.addEventListener('click', (event) => {
  const media = lightboxEl.firstElementChild;
  if (!media || !media.contains(event.target)) return closeLightbox(); // backdrop

  if (lightboxEl.classList.contains('zoomed')) {
    lightboxEl.classList.remove('zoomed');
    sizeLightbox();
    return;
  }
  if (!lightboxEl.classList.contains('zoomable')) return closeLightbox();

  // Zoom to natural pixels, keeping the clicked point in the middle.
  const rect = media.getBoundingClientRect();
  const rx = (event.clientX - rect.left) / rect.width;
  const ry = (event.clientY - rect.top) / rect.height;
  lightboxEl.classList.add('zoomed');
  sizeLightbox();
  lightboxEl.scrollLeft = rx * lightboxFull.width - lightboxEl.clientWidth / 2;
  lightboxEl.scrollTop = ry * lightboxFull.height - lightboxEl.clientHeight / 2;
});

addEventListener('resize', () => {
  if (!lightboxEl.hidden) sizeLightbox();
});

// Filtering the tree -------------------------------------------------------

/**
 * One code point in, one code point out: lower case, and stripped of its accents.
 *
 * The array is the point. Keeping the folded text aligned with the original,
 * character for character, is what lets a match index found in the folded path be
 * used to embolden a letter of the name the reader is actually looking at.
 * NFC first, because a filename read off macOS arrives decomposed, and there "é"
 * is two code points rather than one.
 *
 * Note this is the exact opposite of the rule in paths.js, which must never
 * normalise, because on ext4 the two spellings of café.md are two different
 * files. The difference is that nothing here ever opens anything: it compares
 * text for the reader's eyes, and the path used to fetch the file is untouched.
 * Which is also why someone typing "tai lieu" finds tài-liệu.md, as they should.
 */
const foldChar = (c) => {
  const base = c.normalize('NFD').replace(/\p{Diacritic}/gu, '') || c;
  const lower = base.toLowerCase();
  return [...lower].length === 1 ? lower : base; // İ lowercases to two; keep the count
};

const fold = (text) => [...text.normalize('NFC')].map(foldChar);

/**
 * Folded paths, for the life of one tree.
 *
 * Filtering folds every path in the tree, and it does it again on every
 * keystroke. Measured at the 5000-file cap tree.js allows: 38.7ms a keystroke
 * folding, 0.78ms matching. The fold is the whole cost, and it answers the same
 * thing every time, because a path only changes when a new tree arrives.
 * loadTree drops this the moment one does.
 */
let foldedPaths = new Map();

const clearFoldCache = () => foldedPaths.clear();

function foldPath(path) {
  let folded = foldedPaths.get(path);
  if (!folded) {
    folded = fold(path);
    foldedPaths.set(path, folded);
  }
  return folded;
}

/**
 * Subsequence match, pulled as tight as it will go. The indices it hits, or
 * null for no match at all.
 *
 * Greedy from the left takes the earliest letter, never the best one. Against
 * "…-visa-network-token/task/anhnt/HANDOFF.md" the query "anhnt" eats the a of
 * visa and the n of network, and the run it reports is scattered across half the
 * path even though the directory is spelled out in it. So each hit is then
 * walked back rightwards, from the last, as far as the one before it: where a
 * contiguous run exists, this is the one that finds it.
 */
function fuzzyMatch(query, text) {
  const hits = [];
  let i = 0;
  for (const wanted of query) {
    while (i < text.length && text[i] !== wanted) i++;
    if (i === text.length) return null;
    hits.push(i++);
  }

  for (let k = hits.length - 1; k > 0; k--) {
    let j = hits[k] - 1;
    while (j > hits[k - 1] && text[j] !== query[k - 1]) j--;
    hits[k - 1] = j; // the loop stops on the old hit at the latest, so this only moves right
  }
  return hits;
}

// What a match is worth. Contiguity dominates, then a match that begins where a
// human would begin a word, then the name over an ancestor directory; a segment
// that *is* the query outranks all of it, which is what puts task/anhnt above
// the forty paths that merely contain those five letters in order.
const CONTIGUOUS = 60;
const GAP_PENALTY = 4;
const SCATTERED = 20;
const AT_BOUNDARY = 20;
const IN_NAME = 15;
const SEGMENT_IS_QUERY = 100;
const STEM_IS_QUERY = 90;
const SEGMENT_STARTS = 25;
const LENGTH_WEIGHT = 0.4;
const DEPTH_WEIGHT = 0.5;
const LONGEST_SEGMENT = 40; // past this, a longer name says nothing more

const BOUNDARY = new Set(['/', '-', '_', '.', ' ']);

/** Where the path segment holding `hits` begins and ends. */
function segmentOf(text, from, to) {
  let start = from;
  while (start > 0 && text[start - 1] !== '/') start--;
  let end = to;
  while (end < text.length && text[end] !== '/') end++;
  return text.slice(start, end).join('');
}

/** What `hits` are worth against `query`. Higher sorts nearer the top. */
function scoreMatch(text, query, hits) {
  let gaps = 0;
  for (let k = 1; k < hits.length; k++) if (hits[k] !== hits[k - 1] + 1) gaps++;
  let score = gaps === 0 ? CONTIGUOUS : SCATTERED - gaps * GAP_PENALTY;

  const first = hits[0];
  const last = hits[hits.length - 1];
  if (first === 0 || BOUNDARY.has(text[first - 1])) score += AT_BOUNDARY;
  if (first > text.lastIndexOf('/')) score += IN_NAME;

  const segment = segmentOf(text, first, last + 1);
  const wanted = query.join('');
  if (segment === wanted) score += SEGMENT_IS_QUERY;
  else if (segment.replace(/\.md$/, '') === wanted) score += STEM_IS_QUERY;
  else if (segment.startsWith(wanted)) score += SEGMENT_STARTS;

  // Tie-breaks, small enough that they never outweigh a reason above them: the
  // shorter name is the closer answer, and the shallower path is the likelier one.
  score -= Math.min(segment.length, LONGEST_SEGMENT) * LENGTH_WEIGHT;
  score -= text.reduce((n, c) => (c === '/' ? n + 1 : n), 0) * DEPTH_WEIGHT;
  return score;
}

/**
 * Prune to what matches, keeping the shape of the tree, best first.
 *
 * Matching runs against the whole path, so "dcgui" finds docs/guide.md and
 * "docs" narrows to a directory without either being a special case. A directory
 * survives if anything under it did, which is the same rule tree.js already
 * applies on the server to hide branches with no markdown in them.
 *
 * A subsequence over a whole path is generous to the point of uselessness on a
 * real tree: "anhnt" over 463 files matches 41 of them, and only 2 are the
 * directory of that name. Pruning alone leaves those 2 wherever the alphabet put
 * them, which was last. So every file carries the score of its match, a
 * directory carries its best child's, and siblings sort by it. The sort is
 * stable and the server already sorted by name, so ties keep the alphabet.
 */
function filterNode(node, query) {
  if (node.type === 'file') {
    const text = foldPath(node.path);
    const hits = fuzzyMatch(query, text);
    return hits ? { ...node, hits, score: scoreMatch(text, query, hits) } : null;
  }

  const children = node.children.map((child) => filterNode(child, query)).filter(Boolean);
  if (children.length === 0) return null;
  children.sort((a, b) => b.score - a.score);

  // The row is emboldened by the reason the best thing under it matched, so the
  // hits it inherits are the best child's, and labelFor keeps the ones that fall
  // inside this directory's own segment of that path.
  const best = children[0];
  return { ...node, children, score: best.score, hits: best.hits };
}

/** The name, with the letters that earned the match picked out. */
function labelFor(node) {
  const chars = [...node.name.normalize('NFC')];
  if (!node.hits) return document.createTextNode(node.name);

  // The hits index into the folded *path*, and folding preserved the count. For
  // a file the name is that path's tail; for a directory it is a slice of the
  // best child's path, which is why the window is closed at both ends.
  const start = foldPath(node.path).length - chars.length;
  const inName = new Set(
    node.hits.filter((h) => h >= start && h < start + chars.length).map((h) => h - start),
  );

  const frag = document.createDocumentFragment();
  let run = '';
  let runIsHit = false;

  const flush = () => {
    if (!run) return;
    if (runIsHit) {
      const mark = document.createElement('mark');
      mark.textContent = run; // never innerHTML: a filename is data off the disk
      frag.append(mark);
    } else {
      frag.append(run);
    }
    run = '';
  };

  chars.forEach((char, i) => {
    if (inName.has(i) !== runIsHit) {
      flush();
      runIsHit = !runIsHit;
    }
    run += char;
  });
  flush();

  return frag;
}

// Explorer --------------------------------------------------------------

const expandedKey = () => `mdx:expanded:${state.root}`;

function saveExpanded() {
  try {
    localStorage.setItem(expandedKey(), JSON.stringify([...expanded]));
  } catch {}
}

function loadExpanded(tree) {
  try {
    const raw = localStorage.getItem(expandedKey());
    if (raw) return new Set(JSON.parse(raw));
  } catch {}
  return new Set(tree.children.filter((n) => n.type === 'dir').map((n) => n.path));
}

const holdsComments = (node) =>
  node.type === 'file' ? Boolean(node.comments) : node.children.some(holdsComments);

function treeNode(node, depth, filtering) {
  if (node.type === 'file') {
    const link = document.createElement('a');
    link.className = 'file';
    link.href = urlFor(node.path);
    link.dataset.path = node.path;
    link.draggable = true; // dragged onto a directory to move it there
    link.style.setProperty('--depth', depth);
    link.append(labelFor(node));
    if (node.comments) {
      link.dataset.comments = node.comments;
      link.title = `${node.path} · ${node.comments} comment${node.comments === 1 ? '' : 's'}`;
    }
    return link;
  }

  const details = document.createElement('details');
  details.dataset.path = node.path; // the inline "new file" input finds its directory by this
  details.open = filtering || expanded.has(node.path);

  const summary = document.createElement('summary');
  summary.style.setProperty('--depth', depth);
  summary.append(labelFor(node)); // the letters of its best child's match that fall in this name
  // Shown only while the directory is closed (style.css): open, its files say it.
  if (holdsComments(node)) summary.classList.add('has-comments');
  details.append(summary);

  for (const child of node.children) details.append(treeNode(child, depth + 1, filtering));

  details.addEventListener('toggle', () => {
    // A filtered tree is open because the filter opened it, not because the
    // reader asked for it, and remembering that would be remembering a lie.
    //
    // This guard is not decoration. The toggle event is queued rather than fired
    // in place, so even the `open` set above, before this listener existed, still
    // arrives here. Without it, one keystroke in the filter box would rewrite
    // which directories the reader had open, in localStorage, for good.
    //
    // `filtering` is captured rather than read off state, so the answer cannot
    // change between the render that opened the node and the task that reports it.
    if (filtering) return;

    if (details.open) expanded.add(node.path);
    else expanded.delete(node.path);
    saveExpanded();
  });

  return details;
}

function renderTree() {
  // Content search shares this pane, and shares the 10s poll's call into here, so
  // its results re-render harmlessly on a poll just as the tree does.
  if (state.searchMode === 'text') return renderSearchResults();

  const tree = state.tree;
  if (!tree) return;

  const query = fold(state.query.replace(/\s+/g, ''));
  const filtering = query.length > 0;
  const children = filtering
    ? tree.children.map((n) => filterNode(n, query)).filter(Boolean)
    : tree.children;
  if (filtering) children.sort((a, b) => b.score - a.score); // filterNode ranks its own children

  if (children.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'pane-empty';
    empty.textContent = filtering ? 'No files match.' : 'No markdown files here.';
    treeEl.replaceChildren(empty);
    return;
  }

  treeEl.replaceChildren(...children.map((n) => treeNode(n, 0, filtering)));
}

function markActiveFile(rel) {
  // The tab bar highlights the same file the tree does, and this is the one
  // place every load already passes through.
  for (const tab of tabbarEl.querySelectorAll('.tab')) {
    tab.classList.toggle('active', tab.dataset.path === rel);
  }

  for (const link of treeEl.querySelectorAll('a.file')) {
    link.classList.toggle('active', link.dataset.path === rel);
  }
  const active = treeEl.querySelector('a.file.active');
  if (!active) return;

  for (let el = active.parentElement; el && el !== treeEl; el = el.parentElement) {
    if (el.tagName === 'DETAILS') el.open = true;
  }
  active.scrollIntoView({ block: 'nearest' });
}

function filePaths(node, out = new Set()) {
  if (node.type === 'file') out.add(node.path);
  else for (const child of node.children) filePaths(child, out);
  return out;
}

function hasNewFile(before, after) {
  const known = filePaths(before);
  for (const rel of filePaths(after)) if (!known.has(rel)) return true;
  return false;
}

const faviconEl = document.querySelector('link[rel="icon"]');
const FAVICON = faviconEl.href;
const FAVICON_UNREAD = FAVICON.replace(
  '</svg>',
  "<circle cx='12' cy='4' r='3.5' fill='%230969da' stroke='white' stroke-width='1'/></svg>",
);

/** A dot on the tab's icon while new files wait in a tab the reader is not looking at. */
function setUnread(on) {
  const flag = on ? 'on' : 'off';
  if (document.documentElement.dataset.unread === flag) return;
  document.documentElement.dataset.unread = flag;
  faviconEl.href = on ? FAVICON_UNREAD : FAVICON;
}

async function loadTree() {
  const headers = state.etag ? { 'If-None-Match': state.etag } : {};
  let res;
  try {
    res = await fetch(api('api/tree'), { headers });
  } catch {
    checkServer();
    return;
  }
  if (res.status === 401) return sessionEnded();
  if (res.status === 304 || !res.ok) return;

  state.etag = res.headers.get('etag');
  const tree = await res.json();
  if (document.hidden && state.tree && hasNewFile(state.tree, tree)) setUnread(true);
  state.root = tree.root ?? tree.name;
  loadPositions(); // needs state.root for its key
  loadPins(); // same key discipline
  restoreSearch(); // same key discipline
  expanded = loadExpanded(tree);
  state.tree = tree; // kept, so a keystroke in the filter box costs no round trip
  clearFoldCache(); // the paths it answers for are the ones that just went away

  // The tab bar lives outside #tree, so unlike the render below it is safe to
  // refresh even while an inline input holds the tree.
  prunePins(tree);

  // An inline input (new file, rename) lives inside #tree, and renderTree is
  // replaceChildren: applying this poll now would take the caret out from under
  // whoever is typing. The fresh tree is kept; the input's close re-renders it.
  if (state.treeEditing) return tree;

  renderTree();
  markActiveFile(state.path);
  return tree;
}

// Content search -----------------------------------------------------------

const SEARCH_DEBOUNCE_MS = 200;
const MIN_SEARCH = 2; // one folded code point over a whole tree matches nearly everything

let searchGen = 0; // a newer keystroke's response wins; older ones bail, like loadFile
let searchTimer = null;

function showTreeMessage(text) {
  const p = document.createElement('p');
  p.className = 'pane-empty';
  p.textContent = text;
  treeEl.replaceChildren(p);
}

/** The matched line, with each hit range in a <mark>, from data off the disk. */
function appendHighlighted(el, text, ranges) {
  const cps = [...text];
  const hot = new Set();
  for (const [start, end] of ranges) for (let i = start; i < end; i++) hot.add(i);

  let run = '';
  let runIsHit = false;
  const flush = () => {
    if (!run) return;
    if (runIsHit) {
      const mark = document.createElement('mark');
      mark.textContent = run; // never innerHTML: this is file content, not markup
      el.append(mark);
    } else {
      el.append(document.createTextNode(run));
    }
    run = '';
  };

  cps.forEach((char, i) => {
    if (hot.has(i) !== runIsHit) {
      flush();
      runIsHit = !runIsHit;
    }
    run += char;
  });
  flush();
}

function renderSearchResults() {
  const query = searchEl.value.trim();
  if (fold(query).length < MIN_SEARCH) {
    return showTreeMessage('Type at least two characters to search file contents.');
  }
  const data = state.searchResults;
  if (!data) return showTreeMessage('Searching…');
  if (data.results.length === 0) return showTreeMessage('No matches.');

  const container = document.createElement('div');
  container.className = 'search-results';

  for (const file of data.results) {
    const head = document.createElement('a');
    head.className = 'search-file';
    head.href = urlFor(file.path);
    head.dataset.path = file.path;
    head.textContent = file.path;
    container.append(head);

    for (const m of file.matches) {
      const row = document.createElement('a');
      row.className = 'search-line';
      row.href = urlFor(file.path); // a real anchor, so ctrl/cmd-click opens a tab
      row.dataset.path = file.path;
      row.dataset.line = m.line;

      const num = document.createElement('span');
      num.className = 'search-lineno';
      num.textContent = m.line;

      const txt = document.createElement('span');
      txt.className = 'search-linetext';
      appendHighlighted(txt, m.text, m.ranges);

      row.append(num, txt);
      container.append(row);
    }
  }

  if (data.truncated) {
    const note = document.createElement('p');
    note.className = 'pane-empty search-note';
    note.textContent = 'Showing the first matches. Narrow the search to see more.';
    container.append(note);
  }

  treeEl.replaceChildren(container);
}

async function runTextSearch() {
  const query = searchEl.value.trim();
  if (fold(query).length < MIN_SEARCH) {
    state.searchResults = null;
    return renderTree();
  }

  const gen = ++searchGen;
  let data;
  try {
    const res = await fetch(api(`api/search?q=${encodeURIComponent(query)}`));
    if (!res.ok) return;
    data = await res.json();
  } catch {
    return; // server restarting; the next keystroke retries
  }
  if (gen !== searchGen || state.searchMode !== 'text') return;

  state.searchResults = data;
  renderTree();
}

function scheduleTextSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runTextSearch, SEARCH_DEBOUNCE_MS);
}

function showSearchMode(mode) {
  searchNameBtn.setAttribute('aria-pressed', String(mode === 'name'));
  searchTextBtn.setAttribute('aria-pressed', String(mode === 'text'));
  searchEl.placeholder = mode === 'text' ? 'Search text' : 'Filter files';
  searchEl.setAttribute('aria-label', mode === 'text' ? 'Search text' : 'Filter files');
}

function setSearchMode(mode) {
  if (state.searchMode === mode) return;
  state.searchMode = mode;
  showSearchMode(mode);
  state.searchResults = null;
  saveSearch();

  renderTree();
  if (mode === 'text') scheduleTextSearch();
  else markActiveFile(state.path);
}

searchNameBtn.addEventListener('click', () => setSearchMode('name'));
searchTextBtn.addEventListener('click', () => setSearchMode('text'));

/** The nearest heading at or above a source line, so a hit opens on its section. */
function nearestHeadingId(headings, line) {
  let id = null;
  for (const h of headings) {
    if (h.line <= line) id = h.id;
    else break; // collect_headings emits them in document order, so lines ascend
  }
  return id;
}

/**
 * Scroll a content-search hit's source line into view. render.js puts the raw-file
 * line each block starts on in data-line; the target is the innermost block that
 * starts at or above it, so a hit in a list lands on its item, not the list.
 * Returns false when no block qualifies, leaving the section anchor to stand.
 */
function scrollToSourceLine(line) {
  let best = null;
  let bestLine = -1;
  for (const el of docEl.querySelectorAll('[data-line]')) {
    const at = Number(el.dataset.line);
    // >= so that, on a tie, the later and therefore deeper element (li over ul) wins
    if (at <= line && at >= bestLine) {
      best = el;
      bestLine = at;
    }
  }
  if (!best) return false;

  let offset = best.getBoundingClientRect().top - contentEl.getBoundingClientRect().top;
  // Code never soft-wraps, so inside a block of it the line is exactly that many
  // line heights down. A paragraph wraps, and its own top is as close as it gets.
  const code = best.matches('pre:not(.mermaid)') ? best.querySelector('code') : null;
  if (code) {
    // A fence's own line is the ``` above the code; an indented block has none.
    const into = Math.max(0, line - bestLine - (best.hasAttribute('data-fence') ? 1 : 0));
    // The code is inline, so each line box is as tall as the taller of its own
    // line-height and the pre's strut; the code's alone undercounts every line.
    const pitch = (el) => {
      const cs = getComputedStyle(el);
      return parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
    };
    offset += code.getBoundingClientRect().top - best.getBoundingClientRect().top + into * Math.max(pitch(best), pitch(code));
  }
  // Just above scrollspy's line: a little lead-in stays visible, and the heading
  // the hit belongs to is still the one above that line, so the outline and the
  // url name the section the hit is in rather than the one before it.
  contentEl.scrollTop = Math.max(0, Math.min(maxScroll(), contentEl.scrollTop + offset - (SPY_OFFSET - 8)));

  best.classList.remove('line-hit');
  void best.offsetWidth; // restart the animation when the same block is hit twice
  best.classList.add('line-hit');
  best.addEventListener('animationend', () => best.classList.remove('line-hit'), { once: true });
  return true;
}

// The filter box ----------------------------------------------------------

/*
 * The box survives a reload, in sessionStorage keyed by root like the scroll
 * memory: a reload is the reader's own tab carrying on, but a new tab that opened
 * already filtered by yesterday's search would read as a tree missing its files.
 */
const searchKey = () => `mdx:search:${state.root}`;
let searchRestored = false;

function saveSearch() {
  if (!state.root) return;
  try {
    sessionStorage.setItem(searchKey(), JSON.stringify({ mode: state.searchMode, query: state.query }));
  } catch {}
}

/**
 * Runs from the first loadTree, before its renderTree, because the key needs
 * state.root and restoring any later shows the unfiltered tree for a beat.
 */
function restoreSearch() {
  if (searchRestored) return;
  searchRestored = true;
  let saved = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(searchKey()));
  } catch {}
  if (!saved || typeof saved.query !== 'string') return;

  state.query = saved.query;
  searchEl.value = saved.query;
  if (saved.mode === 'text') {
    state.searchMode = 'text';
    showSearchMode('text');
    runTextSearch(); // no debounce: nobody is typing
  }
}

function applyQuery(value) {
  closeTreeInput({ render: false }); // the render two lines down would eat it anyway
  state.query = value;
  searchEl.value = value;
  saveSearch();
  renderTree();
  markActiveFile(state.path);
}

function focusSearch() {
  // The box is display:none behind a collapsed rail and off-canvas inside a closed
  // drawer, and nothing can usefully focus either.
  if (isDrawer('left')) {
    if (openDrawerSide() !== 'left') setDrawer('left');
  } else {
    const panes = readPanes();
    if (panes.left === 'closed') {
      panes.left = 'open';
      applyPanes(panes);
    }
  }
  searchEl.focus();
  searchEl.select();
}

searchEl.addEventListener('input', () => {
  if (state.searchMode === 'text') {
    state.query = searchEl.value;
    saveSearch();
    renderTree(); // reflect the box now (hint, or the previous results while the fetch runs)
    scheduleTextSearch();
    return;
  }
  applyQuery(searchEl.value);
});

searchEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    if (searchEl.value) applyQuery('');
    else searchEl.blur();
    return;
  }

  if (event.key === 'Enter') {
    event.preventDefault();
    openTreeLink(treeEl.querySelector('a.search-line, a.search-file, a.file'));
  }
});

/** Open a tree or search-result anchor, jumping to its line's section when it has one. */
function openTreeLink(link) {
  if (!link) return;
  const rel = link.dataset.path;
  const line = link.dataset.line ? Number(link.dataset.line) : null;
  // A pick is a pick, so the drawer is done even when there is nowhere to go.
  // loadFile closes it too, but never runs for the file already on screen, and on
  // a phone that would leave the drawer sitting over the document it names.
  closeDrawer();
  if (rel === state.path && line === null) return; // already here, nowhere in particular to go
  if (!mayDiscard()) return;
  // dataset.line is 1-based for the reader; heading lines are 0-based file lines.
  loadFile(rel, line === null ? {} : { targetLine: line - 1 });
}

treeEl.addEventListener('click', (event) => {
  // Leave the href alone for modified clicks: open-in-new-tab and copy-link
  // are the reason the tree renders real anchors in the first place.
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

  const link = event.target.closest('a.file, a.search-line, a.search-file');
  if (!link) return;

  event.preventDefault();
  openTreeLink(link);
});

// Pinned files ---------------------------------------------------------------

const tabbarEl = document.getElementById('tabbar');

/**
 * The files the reader asked to keep at hand, as tabs above the mode bar.
 * Order is pin order. The list is a set of bookmarks, not open buffers:
 * unpinning the file on screen removes its tab and nothing else.
 */
let pins = [];
let pinsLoaded = false;

const pinsKey = () => `mdx:pins:${state.root}`;

function loadPins() {
  if (pinsLoaded) return;
  pinsLoaded = true;
  try {
    const raw = localStorage.getItem(pinsKey());
    if (raw) pins = JSON.parse(raw).filter((rel) => typeof rel === 'string');
  } catch {}
}

function savePins() {
  try {
    localStorage.setItem(pinsKey(), JSON.stringify(pins));
  } catch {}
}

const isPinned = (rel) => pins.includes(rel);

function pinFile(rel) {
  if (isPinned(rel)) return;
  pins.push(rel);
  savePins();
  renderTabs();
}

function unpinFile(rel) {
  const at = pins.indexOf(rel);
  if (at === -1) return;
  pins.splice(at, 1);
  savePins();
  renderTabs();
}

/** Basename alone, until two pins share one; then each shows its parent too. */
function tabLabel(rel) {
  const name = rel.split('/').pop();
  if (pins.filter((p) => p.split('/').pop() === name).length === 1) return name;
  const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')).split('/').pop() : '';
  return parent ? `${parent}/${name}` : name;
}

function renderTabs() {
  const wasHidden = tabbarEl.hidden;
  tabbarEl.hidden = pins.length === 0;

  tabbarEl.replaceChildren(
    ...pins.map((rel) => {
      const tab = document.createElement('div');
      tab.className = 'tab';
      tab.dataset.path = rel;
      tab.classList.toggle('active', rel === state.path);

      // A real anchor, same as the tree: open-in-new-tab and copy-link keep working.
      const link = document.createElement('a');
      link.className = 'tab-link';
      link.href = urlFor(rel);
      link.title = rel; // the full path, whatever the label had room for
      link.textContent = tabLabel(rel);

      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'tab-close';
      close.textContent = '×';
      close.title = 'Unpin';
      close.setAttribute('aria-label', `Unpin ${rel}`);

      tab.append(link, close);
      return tab;
    }),
  );

  // The bar appearing or vanishing reflows #content, and no scroll event fires
  // for a reflow. Same rule, same delay, as the drawer toggles.
  if (wasHidden !== tabbarEl.hidden) setTimeout(updateSpy, 200);
}

/**
 * A pin whose file has left the tree (deleted, or renamed by another tool) is
 * dropped, from the bar and from storage, so no tab ever points at a 404. A
 * rename made through this app never gets here: renameTo moves the pin to the
 * new name before it refreshes the tree.
 */
function prunePins(tree) {
  const present = new Set();
  (function visit(node) {
    if (node.type === 'file') present.add(node.path);
    else node.children.forEach(visit);
  })(tree);

  const kept = pins.filter((rel) => present.has(rel));
  if (kept.length !== pins.length) {
    pins = kept;
    savePins();
  }
  renderTabs();
}

tabbarEl.addEventListener('click', (event) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

  const close = event.target.closest('button.tab-close');
  if (close) {
    unpinFile(close.closest('.tab').dataset.path);
    return;
  }

  const link = event.target.closest('a.tab-link');
  if (!link) return;
  event.preventDefault();

  const rel = link.closest('.tab').dataset.path;
  if (rel === state.path || !mayDiscard()) return;
  loadFile(rel);
});

// New file and rename ------------------------------------------------------

/** Client-side copy of the server's MARKDOWN_RE, for appending .md before asking. */
const MD_EXT_RE = /\.(md|markdown|mdown|mkd)$/i;

const menuEl = document.createElement('div');
menuEl.id = 'ctx-menu';
menuEl.hidden = true;
document.body.append(menuEl);

function closeMenu() {
  menuEl.hidden = true;
  menuEl.replaceChildren();
}

function openMenu(x, y, items) {
  menuEl.replaceChildren(
    ...items.map(({ label, run }) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => {
        closeMenu();
        run();
      });
      return button;
    }),
  );
  menuEl.hidden = false;

  // Position after it has a size, so the clamp measures the real thing.
  menuEl.style.left = `${Math.max(0, Math.min(x, innerWidth - menuEl.offsetWidth - 4))}px`;
  menuEl.style.top = `${Math.max(0, Math.min(y, innerHeight - menuEl.offsetHeight - 4))}px`;
}

addEventListener('pointerdown', (event) => {
  if (!menuEl.hidden && !menuEl.contains(event.target)) closeMenu();
});
addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || menuEl.hidden) return;
  closeMenu();
  // Registered before the editor's own Escape handler, so this stops one press
  // from closing the menu and throwing the reader out of edit mode in one go.
  event.stopImmediatePropagation();
});
addEventListener('blur', closeMenu);
addEventListener('scroll', closeMenu, true);
addEventListener('resize', closeMenu);

treeEl.addEventListener('contextmenu', (event) => {
  const link = event.target.closest('a.file');

  // Pinning never writes to the server, so it survives --read-only; the write
  // operations do not. A read-only menu anywhere but a file row would be empty,
  // and there the browser's own menu is more honest.
  if (state.readOnly && !link) return;
  event.preventDefault();

  const summary = event.target.closest('summary');
  const items = [];

  if (link) {
    const rel = link.dataset.path;
    if (!state.readOnly) {
      const dir = parentDir(rel);
      items.push({ label: 'New file', run: () => startCreate(dir) });
      items.push({ label: 'New folder', run: () => startFolder(dir) });
      items.push({ label: 'Rename', run: () => startRename(rel) });
      items.push({ label: 'Duplicate', run: () => startDuplicate(rel) });
      items.push({ label: 'Delete', run: () => startDelete(rel) });
    }
    items.push(
      isPinned(rel)
        ? { label: 'Unpin', run: () => unpinFile(rel) }
        : { label: 'Pin', run: () => pinFile(rel) },
    );
  } else if (summary) {
    const dir = summary.parentElement.dataset.path;
    items.push({ label: 'New file', run: () => startCreate(dir) });
    items.push({ label: 'New folder', run: () => startFolder(dir) });
  } else {
    items.push({ label: 'New file', run: () => startCreate('') });
    items.push({ label: 'New folder', run: () => startFolder('') });
  }

  openMenu(event.clientX, event.clientY, items);
});

/**
 * The inline input lives inside #tree, which renderTree wipes with
 * replaceChildren on every poll that finds a change. While one of these is open,
 * loadTree keeps the fresh tree in state and does not render it; closing the
 * input (either way) is what applies the deferred render. That is the same
 * lesson the filter box learned, answered the other way round: the filter box
 * moved out of #tree, the input here belongs to a row and cannot.
 */
let treeInput = null; // { row, restore }

function closeTreeInput({ render = true } = {}) {
  if (!treeInput) return;
  const { row, restore } = treeInput;
  treeInput = null; // before row.remove(): removal blurs the input, and blur commits
  state.treeEditing = false;
  row.remove();
  restore?.();
  if (render) {
    renderTree(); // apply whatever the poll brought while the input was open
    markActiveFile(state.path);
  }
}

/**
 * One inline input, shared by create and rename.
 *
 * `commit` receives the final name (extension appended) and returns null when it
 * has taken over, or a message to show the reader. Enter shows failures inline;
 * blur treats any failure as a cancel, because holding focus hostage to an error
 * the reader has already clicked away from helps nobody.
 */
function openTreeInput({
  indentDepth,
  initial,
  place,
  commit,
  appendExt = true, // false for a folder name: nothing is appended
  sameIsCancel = true, // false for duplicate, where the prefilled name is the wanted one
  label = 'File name',
}) {
  closeTreeInput({ render: false });
  state.treeEditing = true;

  const row = document.createElement('div');
  row.className = 'tree-input-row';
  row.style.setProperty('--depth', indentDepth);

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'tree-input';
  input.value = initial;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.setAttribute('aria-label', label);

  const error = document.createElement('p');
  error.className = 'tree-input-error';
  error.hidden = true;

  row.append(input, error);
  const restore = place(row);
  treeInput = { row, restore };

  const fail = (message) => {
    error.textContent = message;
    error.hidden = false;
    input.disabled = false;
    input.focus();
  };

  let committing = false;
  const attempt = async (fromBlur = false) => {
    if (committing || treeInput?.row !== row) return;

    const name = input.value.trim();
    if (!name) return closeTreeInput();
    if (sameIsCancel && name === initial) return closeTreeInput();
    if (/[/\\]/.test(name)) {
      return fromBlur ? closeTreeInput() : fail('A name cannot contain slashes.');
    }

    committing = true;
    input.disabled = true; // also drops focus; the blur listener must not re-enter
    const finalName = appendExt && !MD_EXT_RE.test(name) ? `${name}.md` : name;
    const message = await commit(finalName);
    committing = false;

    if (message === null) return closeTreeInput({ render: false });
    if (fromBlur) return closeTreeInput();
    fail(message);
  };

  input.addEventListener('keydown', (event) => {
    event.stopPropagation(); // the app's shortcuts have no business firing from here
    if (event.key === 'Enter') attempt();
    else if (event.key === 'Escape') closeTreeInput();
  });
  input.addEventListener('blur', () => attempt(true));

  input.focus();
  // Renaming, the reader nearly always wants a new stem, not a new extension.
  const stem = initial.search(MD_EXT_RE);
  input.setSelectionRange(0, stem === -1 ? initial.length : stem);
}

/**
 * The <details> for `dir`, synthesizing a transient one under its nearest
 * existing ancestor when the tree has no node for it. A freshly created folder is
 * empty, and the tree prunes empty directories, so it has no node yet; this gives
 * the chained new-file input a home. The next loadTree renders the real
 * folder+file and discards the synthetic node.
 */
function ensureDirNode(dir) {
  if (dir === '') return null;
  const existing = treeEl.querySelector(`details[data-path="${CSS.escape(dir)}"]`);
  if (existing) return existing;

  const parentEl = ensureDirNode(parentDir(dir)); // up to the nearest real ancestor
  const depth = dir.split('/').length - 1;

  const details = document.createElement('details');
  details.dataset.path = dir;
  details.open = true;
  const summary = document.createElement('summary');
  summary.style.setProperty('--depth', depth);
  summary.textContent = dir.split('/').pop();
  details.append(summary);

  if (parentEl) parentEl.querySelector('summary').after(details);
  else treeEl.prepend(details);
  return details;
}

function startCreate(dir) {
  // A filtered tree may not even show the target directory, and the input row
  // should appear where the file will. The filter has done its job by now.
  if (state.query) applyQuery('');

  openTreeInput({
    indentDepth: dir === '' ? 0 : dir.split('/').length,
    initial: '',
    place: (row) => {
      const details = ensureDirNode(dir);
      if (!details) {
        treeEl.prepend(row);
        return null;
      }
      // Deliberately remembered open, the same licence markActiveFile has:
      // asking to create a file in a directory is a reason to keep it open.
      for (let el = details; el && el !== treeEl; el = el.parentElement) {
        if (el.tagName === 'DETAILS') el.open = true;
      }
      details.querySelector('summary').after(row);
      return null;
    },
    commit: async (name) => {
      const rel = dir ? `${dir}/${name}` : name;

      let res;
      try {
        res = await fetch(api(`api/file?path=${encodeURIComponent(rel)}`), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
      } catch {
        return 'Lost the server.';
      }
      if (res.status === 409) return 'A file with this name already exists.';
      if (!res.ok) return `Could not create the file (${res.status}).`;

      closeTreeInput({ render: false });
      await loadTree();
      if (mayDiscard()) {
        await loadFile(rel);
        enterEdit(); // an empty document has nothing worth viewing
      }
      return null;
    },
  });
}

/**
 * Create a directory. Because empty directories are pruned from the tree, a new
 * folder is invisible until it holds a file, so this chains straight into a new
 * file inside it: ensureDirNode synthesizes a home for that input, and the file's
 * creation is what makes the whole thing appear.
 */
function startFolder(dir) {
  if (state.query) applyQuery('');

  openTreeInput({
    indentDepth: dir === '' ? 0 : dir.split('/').length,
    initial: '',
    appendExt: false, // a folder name is not a markdown file
    label: 'Folder name',
    place: (row) => {
      const details = ensureDirNode(dir);
      if (!details) {
        treeEl.prepend(row);
        return null;
      }
      for (let el = details; el && el !== treeEl; el = el.parentElement) {
        if (el.tagName === 'DETAILS') el.open = true;
      }
      details.querySelector('summary').after(row);
      return null;
    },
    commit: async (name) => {
      const rel = dir ? `${dir}/${name}` : name;

      let res;
      try {
        res = await fetch(api(`api/folder?path=${encodeURIComponent(rel)}`), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
      } catch {
        return 'Lost the server.';
      }
      if (res.status === 409) return 'A folder with this name already exists.';
      if (!res.ok) return `Could not create the folder (${res.status}).`;

      // Chain into a new file inside the folder, so the (otherwise invisible)
      // empty folder appears with its first file. A macrotask, so it opens after
      // openTreeInput's own closeTreeInput has torn this input down: opening it
      // inline would have that teardown close the new input straight away.
      setTimeout(() => startCreate(rel), 0);
      return null;
    },
  });
}

/** guide.md -> guide-copy.md, then guide-copy-2.md, avoiding what the folder holds. */
function siblingNames(dir) {
  let node = state.tree;
  if (!node) return new Set();
  if (dir !== '') {
    for (const seg of dir.split('/')) {
      node = node.children?.find((c) => c.type === 'dir' && c.name === seg);
      if (!node) return new Set();
    }
  }
  return new Set((node.children ?? []).map((c) => c.name));
}

function suggestCopyName(name, dir) {
  const ext = (name.match(MD_EXT_RE) ?? ['.md'])[0];
  const stem = name.slice(0, name.length - ext.length);
  const taken = siblingNames(dir);
  let candidate = `${stem}-copy${ext}`;
  for (let n = 2; taken.has(candidate); n++) candidate = `${stem}-copy-${n}${ext}`;
  return candidate;
}

/** Copy a file to a sibling name. The prefilled suggestion is the wanted name, so
 * keeping it commits (sameIsCancel: false), unlike a rename. */
function startDuplicate(rel) {
  const dir = parentDir(rel);
  const link = treeEl.querySelector(`a.file[data-path="${CSS.escape(rel)}"]`);

  openTreeInput({
    indentDepth: dir === '' ? 0 : dir.split('/').length,
    initial: suggestCopyName(rel.split('/').pop(), dir),
    sameIsCancel: false,
    place: (row) => {
      if (link) {
        link.after(row);
        return null;
      }
      treeEl.prepend(row);
      return null;
    },
    commit: async (name) => {
      const to = dir ? `${dir}/${name}` : name;

      let res;
      try {
        res = await fetch(api('api/duplicate'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: rel, to }),
        });
      } catch {
        return 'Lost the server.';
      }
      if (res.status === 409) return 'A file with this name already exists.';
      if (!res.ok) return `Could not duplicate (${res.status}).`;

      closeTreeInput({ render: false });
      await loadTree();
      if (mayDiscard()) await loadFile(to);
      return null;
    },
  });
}

/**
 * Delete a file, behind a confirmation. The pin and the reading position go with
 * it, and if it is the open file the pane is emptied: announcing a file the reader
 * just removed as "deleted" through the live stream would be absurd, so the stream
 * is closed and the path cleared before its own deletion event can arrive.
 */
function startDelete(rel) {
  showBanner(`Delete ${rel.split('/').pop()}? This cannot be undone.`, [
    {
      label: 'Delete',
      run: () => {
        hideBanner();
        deleteFile(rel);
      },
    },
    { label: 'Cancel', run: hideBanner },
  ]);
}

async function deleteFile(rel) {
  let res;
  try {
    res = await fetch(api(`api/file?path=${encodeURIComponent(rel)}`), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    return showBanner('Lost the server.', [{ label: 'OK', run: hideBanner }]);
  }
  if (!res.ok) {
    return showBanner(`Could not delete (${res.status}).`, [{ label: 'OK', run: hideBanner }]);
  }

  positions.delete(rel);
  savePositions();
  const pinAt = pins.indexOf(rel);
  if (pinAt !== -1) {
    pins.splice(pinAt, 1);
    savePins();
  }

  if (state.path === rel) {
    state.events?.close();
    state.events = null;
    state.path = null;
    if (state.mode === 'edit') {
      state.mode = 'view';
      applyMode();
    }
    history.replaceState({}, '', location.pathname);
    refreshModebar();
    showNotice('<p>Pick a file on the left.</p>');
  }

  await loadTree();
}

function startRename(rel) {
  // A dirty buffer must never end up pointed at a path that no longer exists,
  // so the one file that cannot be renamed is the one with unsaved changes.
  if (rel === state.path && isDirty()) {
    return showBanner('Save or discard your changes before renaming this file.', [
      { label: 'OK', run: hideBanner },
    ]);
  }

  const link = treeEl.querySelector(`a.file[data-path="${CSS.escape(rel)}"]`);
  if (!link) return;

  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';

  openTreeInput({
    indentDepth: dir === '' ? 0 : dir.split('/').length,
    initial: rel.split('/').pop(),
    place: (row) => {
      // style.display, not hidden: the stylesheet's display:block wins over [hidden]
      link.style.display = 'none';
      link.before(row);
      return () => {
        link.style.display = '';
      };
    },
    commit: (name) => renameTo(rel, dir ? `${dir}/${name}` : name),
  });
}

/**
 * Move the client state a file carries when it changes name or directory: its
 * reading position, its pin, and - if it is the open file - the path, the url and
 * the live stream. Shared by rename and move, which differ only in how the server
 * builds the destination.
 */
function applyRelocated(from, newRel) {
  // The reading position belongs to the document, and the document just moved.
  const saved = positions.get(from);
  if (saved) {
    positions.delete(from);
    positions.set(newRel, saved);
    savePositions();
  }

  // So does its pin, and it has to move before the loadTree that follows: the
  // prune there drops any pin absent from the tree, which the old name now is.
  const pinAt = pins.indexOf(from);
  if (pinAt !== -1) {
    pins[pinAt] = newRel;
    savePins();
  }

  if (state.path === from) {
    state.path = newRel;
    history.replaceState({ path: newRel }, '', urlFor(newRel, state.activeId));
    refreshModebar(); // the path label on the mode bar
    connectEvents(newRel); // and only now is the old stream, still named `from`, let go
  }
}

/**
 * POST a rename or a move: both send { from, to, version } and both come back as
 * a deletion of the old name on the live stream, which renamePending swallows.
 *
 * @param {string} endpoint  mount-relative, so api() can place it: 'api/rename'
 * @returns {Promise<{ newRel: string } | { error: string }>}
 */
async function relocate(from, to, endpoint) {
  // The same optimistic lock a save uses. The editor already holds the version
  // it is editing against; for everything else, ask.
  let version;
  if (from === state.path && state.mode === 'edit') {
    version = state.version;
  } else {
    try {
      version = (await fetchRaw(from)).version;
    } catch {
      return { error: 'This file is gone from disk.' };
    }
  }

  state.renamePending = from; // the old stream will report this as a deletion
  let res;
  try {
    res = await fetch(api(endpoint), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to, version }),
    });
  } catch {
    state.renamePending = null;
    return { error: 'Lost the server.' };
  }

  if (!res.ok) {
    state.renamePending = null;
    const verb = endpoint === 'api/move' ? 'move' : 'rename';
    if (res.status !== 409) return { error: `Could not ${verb} (${res.status}).` };
    const { error } = await res.json();
    if (error === 'exists') return { error: 'A file with this name already exists.' };
    if (error === 'missing') return { error: 'This file is gone from disk.' };
    return { error: 'This file changed on disk. Close and try again.' };
  }

  const { path: newRel } = await res.json();
  applyRelocated(from, newRel);
  state.renamePending = null;
  return { newRel };
}

/** @returns {Promise<string|null>} null on success, a message for the reader otherwise */
async function renameTo(from, to) {
  const result = await relocate(from, to, 'api/rename');
  if (result.error) return result.error;

  closeTreeInput({ render: false });
  await loadTree();
  return null;
}

/** Move a file into another directory, keeping its name. Driven by a drop, not an
 * inline input, so it raises its own banner on failure. */
async function moveTo(from, destDir) {
  // A dirty buffer must never end up pointed at a path that moved, the same rule
  // rename holds. dragstart already refuses, but a drop can still arrive.
  if (from === state.path && isDirty()) {
    return showBanner('Save or discard your changes before moving this file.', [
      { label: 'OK', run: hideBanner },
    ]);
  }

  const to = destDir ? `${destDir}/${from.split('/').pop()}` : from.split('/').pop();
  const result = await relocate(from, to, 'api/move');
  if (result.error) {
    return showBanner(result.error, [{ label: 'OK', run: hideBanner }]);
  }
  await loadTree();
}

// Move a file by dragging it onto a directory --------------------------------

let dragSrc = null; // path of the file being dragged, or null
let dropTargetEl = null; // the summary/tree element currently highlighted

function clearDropTarget() {
  dropTargetEl?.classList.remove('drop-target');
  dropTargetEl = null;
}

/** The directory a drop at `target` lands in: a summary's own, a file row's
 * parent, or the root for the tree background. */
function dropDir(target) {
  const summary = target.closest('summary');
  if (summary) return summary.parentElement.dataset.path;
  const link = target.closest('a.file');
  if (link) return parentDir(link.dataset.path);
  return '';
}

treeEl.addEventListener('dragstart', (event) => {
  const link = event.target.closest('a.file');
  if (!link || state.readOnly) return;
  const rel = link.dataset.path;
  if (rel === state.path && isDirty()) {
    event.preventDefault(); // no dragging a file whose buffer would be orphaned
    return;
  }
  dragSrc = rel;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', rel); // some engines refuse a drag with no data
});

treeEl.addEventListener('dragend', () => {
  dragSrc = null;
  clearDropTarget();
});

treeEl.addEventListener('dragover', (event) => {
  if (dragSrc === null) return;
  const dest = dropDir(event.target);
  if (dest === parentDir(dragSrc)) return clearDropTarget(); // a no-op move: no drop here

  event.preventDefault(); // this is what makes the element a drop target
  event.dataTransfer.dropEffect = 'move';

  const el = dest === '' ? treeEl : treeEl.querySelector(`details[data-path="${CSS.escape(dest)}"] > summary`);
  if (el !== dropTargetEl) {
    clearDropTarget();
    dropTargetEl = el;
    el?.classList.add('drop-target');
  }
});

treeEl.addEventListener('dragleave', (event) => {
  // Only when the pointer leaves the tree, not when it crosses between rows.
  if (event.target === treeEl && !treeEl.contains(event.relatedTarget)) clearDropTarget();
});

treeEl.addEventListener('drop', (event) => {
  if (dragSrc === null) return;
  const from = dragSrc;
  const dest = dropDir(event.target);
  dragSrc = null;
  clearDropTarget();
  if (dest === parentDir(from)) return; // dropped back where it started

  event.preventDefault();
  moveTo(from, dest);
});

// Outline and scrollspy --------------------------------------------------

function renderOutline(headings) {
  if (headings.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'pane-empty';
    empty.textContent = 'No headings.';
    tocEl.replaceChildren(empty);
    return;
  }

  tocEl.replaceChildren(
    ...headings.map((h) => {
      const link = document.createElement('a');
      link.href = `#${encodeURIComponent(h.id)}`;
      link.dataset.id = h.id;
      link.style.paddingLeft = `${8 + (h.level - 1) * 12}px`;
      link.textContent = h.text;
      return link;
    }),
  );
}

function setActive(id) {
  if (state.activeId === id) return;
  state.activeId = id;

  for (const link of tocEl.children) {
    link.classList?.toggle('active', link.dataset.id === id);
  }
  tocEl.querySelector('.active')?.scrollIntoView({ block: 'nearest' });

  // replaceState, never pushState: scrolling one long document would otherwise
  // stack dozens of history entries and make the back button useless.
  if (state.path) history.replaceState(history.state, '', urlFor(state.path, id));
}

function updateSpy() {
  const headings = docEl.querySelectorAll('h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]');
  if (headings.length === 0) return;

  const line = contentEl.getBoundingClientRect().top + SPY_OFFSET;
  let active = headings[0];
  for (const heading of headings) {
    if (heading.getBoundingClientRect().top > line) break;
    active = heading;
  }

  // A final section shorter than the viewport can never reach the line. Once the
  // pane is scrolled to the bottom, the last heading is the honest answer.
  const atBottom = contentEl.scrollTop + contentEl.clientHeight >= contentEl.scrollHeight - 2;
  if (atBottom) active = headings[headings.length - 1];

  setActive(active.id);
}

let spyQueued = false;
contentEl.addEventListener('scroll', () => {
  if (state.suppressSpy || spyQueued) return;
  spyQueued = true;
  requestAnimationFrame(() => {
    spyQueued = false;
    updateSpy();
  });
});

/** Resolve once the smooth scroll settles, whether or not `scrollend` exists. */
function onScrollSettled(callback) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    contentEl.removeEventListener('scrollend', finish);
    callback();
  };
  const timer = setTimeout(finish, 800);
  contentEl.addEventListener('scrollend', finish, { once: true });
}

function jumpTo(id) {
  const target = byId(id);
  if (!target) return;

  // Without this the outline flickers through every heading the smooth scroll
  // passes over on its way down.
  state.suppressSpy = true;
  setActive(id);
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  onScrollSettled(() => {
    state.suppressSpy = false;
    // Any scroll that happened inside the suppression window was swallowed, and
    // nothing else will fire to reconcile it. Recompute once, here.
    updateSpy();
  });
}

tocEl.addEventListener('click', (event) => {
  const link = event.target.closest('a[data-id]');
  if (!link) return;
  event.preventDefault();
  closeDrawer(); // on a phone the outline is over the heading it is jumping to
  jumpTo(link.dataset.id);
});

// Document ---------------------------------------------------------------

function showNotice(html) {
  docEl.innerHTML = `<div class="notice">${html}</div>`;
  tocEl.replaceChildren();
  renderCommentList([]);
  state.activeId = null;
  state.viewVersion = null; // nothing rendered, so no change event is old news
}

docEl.addEventListener('click', (event) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

  const copy = event.target.closest('button.copy');
  if (copy) {
    onCopy(copy);
    return;
  }

  if (touching && canComment() && getSelection().isCollapsed && !event.target.closest('a')) {
    const card = cardAt(event);
    if (card) return openMenu(event.clientX, event.clientY, cardItems(card));
  }

  // A linked image belongs to its link; a broken one has nothing to show.
  const img = event.target.closest('img');
  if (img && !img.closest('a') && img.naturalWidth) {
    openLightbox(img);
    return;
  }

  const diagram = event.target.closest('pre.mermaid');
  const svg = diagram?.hasAttribute('data-processed') && diagram.querySelector(':scope > svg');
  if (svg) {
    openLightbox(svg);
    return;
  }

  const internal = event.target.closest('a[data-md-link]');
  if (internal) {
    event.preventDefault();
    const url = new URL(internal.href, location.href);
    const rel = url.searchParams.get('path');
    const id = url.hash ? decodeURIComponent(url.hash.slice(1)) : null;
    if (rel) loadFile(rel, { targetId: id });
    return;
  }

  const anchor = event.target.closest('a[href^="#"]');
  if (anchor) {
    event.preventDefault();
    jumpTo(decodeURIComponent(anchor.getAttribute('href').slice(1)));
  }
});

const maxScroll = () => Math.max(0, contentEl.scrollHeight - contentEl.clientHeight);

/**
 * Where to land, in order of how much we trust the source.
 *
 * A live reload (restoreRatio set) is a document that just changed under the
 * reader, so it keeps its own rule and the remembered position stays out of it.
 */
function applyScroll(rel, targetId, restoreRatio) {
  const target = targetId ? byId(targetId) : null;

  if (restoreRatio !== null) {
    if (target) target.scrollIntoView({ block: 'start' });
    else contentEl.scrollTop = restoreRatio * contentEl.scrollHeight;
    return;
  }

  const saved = positions.get(rel);
  // A hash we wrote ourselves on the way out agrees with what we remembered. An
  // anchor the reader actually asked for does not, and it wins.
  const trustSaved = saved && (!targetId || saved.id === targetId);

  if (trustSaved && saved.height === contentEl.scrollHeight) {
    contentEl.scrollTop = saved.top; // document unchanged: exact pixels
  } else if (target) {
    target.scrollIntoView({ block: 'start' });
  } else if (trustSaved && saved.id && byId(saved.id)) {
    byId(saved.id).scrollIntoView({ block: 'start' }); // document changed: the heading
  } else if (trustSaved) {
    contentEl.scrollTop = Math.min(saved.top, maxScroll());
  } else {
    contentEl.scrollTop = 0;
  }
}

/**
 * Two loads can be in flight at once: click a file, then click another before
 * the first one's fetch or mermaid render has finished. Whoever started last
 * owns the page, and the stragglers bail at their next checkpoint rather than
 * writing their document, their history entry and their scroll over the winner.
 */
let loadToken = 0;

/**
 * The order below is load-bearing.
 *
 * Mermaid renders asynchronously and changes the page height, so scrolling
 * before it finishes lands in the wrong place.
 *
 * pushState sits between them, and both sides matter. It has to come before
 * updateSpy, whose replaceState writes state.path into whatever entry is
 * current, which is otherwise still the previous document's. And it has to come
 * before the mermaid await, or a reader who hits back while a diagram is still
 * rendering goes back past the entry we had not created yet.
 *
 * decorateCodeBlocks also has to be on the near side of mermaid, for a different
 * reason: it is the last moment a diagram's source text still exists.
 */
async function loadFile(
  rel,
  { push = true, targetId = null, targetLine = null, restoreRatio = null, restoreTop = null, capture = true } = {},
) {
  const token = ++loadToken;
  // Whoever picked a file is done with the drawer they picked it from, and on a
  // phone it covers the document they just asked for. Out of flow, so it moves no
  // geometry and the capture below is unaffected.
  closeDrawer();
  if (capture) capturePosition(); // snapshot the file we are leaving, while state.path still names it

  // Opening a document is always a return to view mode. Note this runs after the
  // capture above, which the guard inside capturePosition depends on.
  if (state.mode === 'edit') {
    state.mode = 'view';
    applyMode();
  }

  let res;
  try {
    res = await fetch(api(`api/file?path=${encodeURIComponent(rel)}`));
  } catch {
    return showNotice('<p>Lost the server.</p>');
  }
  if (token !== loadToken) return;

  if (!res.ok) {
    const message =
      res.status === 404
        ? `<p>${escapeHtml(rel)} is gone.</p>`
        : `<p>Could not open ${escapeHtml(rel)} (${res.status}).</p>`;
    return showNotice(message);
  }

  const data = await res.json();
  if (token !== loadToken) return;

  // A content-search hit names its section in the url by the source line each
  // heading already carries; the scroll itself goes to the line, after mermaid.
  if (targetId === null && targetLine !== null) targetId = nearestHeadingId(data.headings, targetLine);

  state.path = rel;
  state.viewStale = false;
  state.viewVersion = data.version;
  state.docTitle = data.title;
  applyTitle();
  refreshModebar();

  docEl.innerHTML = data.html; // 1. content in
  decorateCodeBlocks(); // 2. before mermaid, while the diagram source still exists
  renderComments(); // also before anything measures: a card has a height
  state.headings = data.headings; // each carries its source line, for the jump into edit
  renderOutline(data.headings);
  markActiveFile(rel);

  if (push) history.pushState({ path: rel }, '', urlFor(rel, targetId)); // 3. own the entry

  if (data.hasMermaid) await renderMermaid(); // 4. heights settle
  if (token !== loadToken) return;

  highlightComments(); // paints ranges, moves nothing

  // 5. only now, scroll
  if (restoreTop !== null) contentEl.scrollTop = restoreTop;
  else applyScroll(rel, targetId, restoreRatio);
  if (targetLine !== null) scrollToSourceLine(targetLine); // a search hit: its line, not just its section

  state.activeId = null; // 6. and recompute the outline highlight
  updateSpy();

  connectEvents(rel);
}

/** Live reload: keep the reader where they were reading, not where they had scrolled. */
async function reloadCurrent() {
  if (!state.path) return;
  const anchor = state.activeId;
  const ratio = contentEl.scrollHeight > 0 ? contentEl.scrollTop / contentEl.scrollHeight : 0;
  await loadFile(state.path, { push: false, targetId: anchor, restoreRatio: ratio });
}

const escapeHtml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Editing ------------------------------------------------------------------

const isDirty = () => state.mode === 'edit' && editorEl.value !== state.source;

function applyMode() {
  const editing = state.mode === 'edit';
  contentEl.hidden = editing;
  editorEl.hidden = !editing;
  saveBtn.hidden = !editing;
  document.documentElement.dataset.mode = state.mode;
  hideCommentButton();
  refreshModebar();
}

function refreshModebar() {
  const editing = state.mode === 'edit';
  const dirty = isDirty();

  pathEl.textContent = state.path ?? '';
  dirtyEl.hidden = !dirty;
  saveBtn.disabled = !dirty || state.saving;

  modeViewBtn.setAttribute('aria-pressed', String(!editing));
  modeEditBtn.setAttribute('aria-pressed', String(editing));
  modeViewBtn.disabled = !state.path;
  modeEditBtn.disabled = !state.path || state.readOnly;
  modeEditBtn.hidden = state.readOnly;
  pluginPage.documentChanged();
}

/** Everything that leaves the current buffer behind goes through here first. */
function mayDiscard() {
  return !isDirty() || confirm('Discard unsaved changes?');
}

function showBanner(text, actions = []) {
  const paragraph = document.createElement('p');
  paragraph.textContent = text;

  bannerEl.replaceChildren(
    paragraph,
    ...actions.map(({ label, run }) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', run);
      return button;
    }),
  );
  bannerEl.hidden = false;
}

function hideBanner() {
  bannerEl.hidden = true;
  bannerEl.replaceChildren();
}

function setBuffer({ source, version, eol }) {
  state.source = source;
  state.version = version;
  state.eol = eol;
  editorEl.value = source;
  refreshModebar();
}

async function fetchRaw(rel) {
  const res = await fetch(api(`api/raw?path=${encodeURIComponent(rel)}`));
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

async function enterEdit() {
  if (state.readOnly || !state.path || state.mode === 'edit') return;

  const rel = state.path;
  capturePosition(); // while the document pane can still be measured
  const anchor = readingAnchor(); // likewise, before the pane is hidden
  const token = ++loadToken; // an in-flight load must not paint over the editor

  let data;
  try {
    data = await fetchRaw(rel);
  } catch (err) {
    return showBanner(`Could not open ${rel} for editing (${err.message}).`);
  }
  if (token !== loadToken) return;

  hideBanner();
  setBuffer(data);
  state.mode = 'edit';
  applyMode();
  editorEl.focus();
  openAtReadingPosition(anchor);
}

/**
 * Where in the source the top edge of the view falls, as a fraction of the way
 * from line `from` to line `to`.
 *
 * The view and the source share no geometry: a diagram is tall rendered and three
 * lines in the source, a paragraph is one long line that wraps. So the edge is
 * placed inside the rendered block it cuts through, and that fraction is carried
 * across to the same block's source lines, which render.js puts on every block as
 * [data-line, data-line-end). An edge in the margin between two blocks is placed
 * in the blank lines between them the same way. Anchoring on the section heading
 * alone lands a reader deep in a long section back at its start, which in a
 * document with one heading is the top of the file.
 *
 * At the top of the document the edge is above every block, and the first block
 * is the answer, so the frontmatter scrolls out of the way as it always has.
 */
function readingAnchor() {
  const blocks = [...docEl.querySelectorAll('[data-line]')];
  if (blocks.length === 0) return null;

  const edge = contentEl.getBoundingClientRect().top;
  const lineOf = (el, attr) => Number(el.dataset[attr]);

  // Document order is top-down order, and a nested block comes after its parent,
  // so the last block starting above the edge is the innermost one it cuts.
  let at = -1;
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].getBoundingClientRect().top <= edge) at = i;
  }
  if (at === -1) {
    const first = lineOf(blocks[0], 'line');
    return { from: first, to: first, f: 0 };
  }

  const block = blocks[at];
  const box = block.getBoundingClientRect();
  if (edge < box.bottom) {
    return { from: lineOf(block, 'line'), to: lineOf(block, 'lineEnd'), f: (edge - box.top) / box.height };
  }

  const next = blocks.slice(at + 1).find((el) => el.getBoundingClientRect().top > edge);
  const end = lineOf(block, 'lineEnd');
  if (!next) return { from: end, to: end, f: 0 };
  const gap = next.getBoundingClientRect().top - box.bottom;
  return { from: end, to: lineOf(next, 'line'), f: gap > 0 ? (edge - box.bottom) / gap : 0 };
}

/**
 * Open the editor where readingAnchor says the reader was: that point of the
 * source goes to the top of the editor, and the caret to the first line with text
 * on it at or below it, so typing begins on something the reader can see.
 *
 * scrollTop is set last: focusing a textarea whose caret is at 0 can scroll it
 * back up.
 */
function openAtReadingPosition(anchor) {
  const text = editorEl.value;
  let top = 0;
  let caret = 0;

  if (anchor) {
    const from = editorTopForOffset(lineOffset(text, anchor.from));
    const to = editorTopForOffset(lineOffset(text, anchor.to));
    top = from + anchor.f * (to - from);

    const lines = text.split('\n');
    let line = Math.min(anchor.from + Math.ceil(anchor.f * (anchor.to - anchor.from)), anchor.to);
    while (line < lines.length - 1 && lines[line].trim() === '') line++;
    caret = lineOffset(text, line);
  }

  editorEl.setSelectionRange(caret, caret);
  const max = editorEl.scrollHeight - editorEl.clientHeight;
  editorEl.scrollTop = Math.max(0, Math.min(top, max));
}

/** Character index where line `n` (zero-based, LF) starts. */
function lineOffset(text, n) {
  let at = 0;
  for (let i = 0; i < n; i++) {
    const nl = text.indexOf('\n', at);
    if (nl === -1) return text.length;
    at = nl + 1;
  }
  return at;
}

/**
 * The pixel height of the text above `offset` in the editor, and so the scrollTop
 * that brings that line to the top. A hidden div mirrors the textarea's font,
 * wrapping and content width, because line number times line height drifts the
 * moment a long line soft-wraps, which markdown does constantly. The width comes
 * from clientWidth minus padding, so it matches the real wrap even once a
 * scrollbar has narrowed it.
 */
function editorTopForOffset(offset) {
  const cs = getComputedStyle(editorEl);
  const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);

  const mirror = document.createElement('div');
  Object.assign(mirror.style, {
    position: 'absolute',
    top: '0',
    left: '-9999px',
    visibility: 'hidden',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
    boxSizing: 'content-box',
    width: `${editorEl.clientWidth - padX}px`,
    font: cs.font,
    fontFamily: cs.fontFamily,
    fontSize: cs.fontSize,
    lineHeight: cs.lineHeight,
    letterSpacing: cs.letterSpacing,
    tabSize: cs.tabSize,
  });

  mirror.textContent = editorEl.value.slice(0, offset);
  const marker = document.createElement('span');
  marker.textContent = '\u200b'; // a box on the target line, to read its offsetTop
  mirror.append(marker);

  document.body.append(mirror);
  const top = marker.offsetTop;
  mirror.remove();
  return top;
}

/**
 * Back to the rendered document.
 *
 * The pane has to be visible before anything measures it, so the mode flips
 * first, and the position enterEdit saved on the way in is what we come back to.
 *
 * Chromium and Firefox both hand a pane its scroll offset back when it returns
 * from display:none, so in those two the restore below is a no-op and no test in
 * this repo can turn it red. It stays because nothing promises that: a browser
 * that starts the pane at zero would otherwise drop the reader at the top of the
 * file every time they looked at the source. capture: false is there for the same
 * reason, so the reload cannot write that zero over the entry it is about to read.
 */
function exitEdit() {
  if (state.mode !== 'edit' || !mayDiscard()) return false;

  state.mode = 'view';
  applyMode();
  hideBanner();

  const rel = state.path;
  if (state.viewStale) {
    state.viewStale = false;
    loadFile(rel, { push: false, capture: false });
  } else {
    applyScroll(rel, null, null);
    updateSpy();
  }
  return true;
}

async function reloadBuffer() {
  if (!state.path) return;
  const rel = state.path;

  let data;
  try {
    data = await fetchRaw(rel);
  } catch (err) {
    return showBanner(`Could not reload ${rel} (${err.message}).`);
  }
  if (rel !== state.path) return;

  hideBanner();
  setBuffer(data);
  state.viewStale = true;
}

function flashSaved() {
  saveStatusEl.textContent = 'Saved';
  clearTimeout(flashSaved.timer);
  flashSaved.timer = setTimeout(() => {
    saveStatusEl.textContent = '';
  }, SAVED_FLASH_MS);
}

/** @param {string|null} version  the lock to save against; null forces an overwrite. */
async function save(version = state.version) {
  if (state.mode !== 'edit' || !state.path || state.saving) return;

  const rel = state.path;
  const source = editorEl.value; // what we send is what we will call saved
  state.saving = true;
  refreshModebar();

  let res;
  try {
    res = await fetch(api(`api/file?path=${encodeURIComponent(rel)}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, version, eol: state.eol }),
    });
  } catch {
    state.saving = false;
    refreshModebar();
    return showBanner('Lost the server.');
  }

  state.saving = false;
  // The reader may have moved on while the write was in flight. It landed on
  // disk either way, but this buffer is no longer the one it belongs to.
  if (rel !== state.path || state.mode !== 'edit') return;
  refreshModebar();

  if (res.status === 409) {
    const { error, version: current } = await res.json();
    return error === 'missing'
      ? showBanner(`${rel} was deleted on disk.`, [
          { label: 'Discard mine and reload', run: reloadBuffer },
        ])
      : showBanner('This file changed on disk since you started editing.', [
          { label: 'Overwrite it', run: () => save(current) },
          { label: 'Discard mine and reload', run: reloadBuffer },
        ]);
  }

  if (res.status === 401) return sessionEnded();
  if (!res.ok) return showBanner(`Could not save ${rel} (${res.status}).`);

  const data = await res.json();
  state.source = source;
  state.version = data.version;
  state.viewStale = true; // the render behind the editor is a document ago
  refreshModebar();
  hideBanner();
  flashSaved();
  loadTree(); // the buffer may have added or resolved a comment
}

/**
 * A change on disk while the editor is open. Our own save arrives here too: the
 * watcher cannot know who wrote the file, but the version says whether it was us.
 */
function onDiskChangeWhileEditing(message) {
  if (message.version === state.version) return; // our own save, coming back to us

  state.viewStale = true;

  if (message.type === 'file-deleted') {
    return showBanner(`${state.path} was deleted on disk.`);
  }
  if (!isDirty()) return reloadBuffer(); // nothing of the reader's to lose

  showBanner('This file changed on disk. Your unsaved changes are still here.', [
    { label: 'Keep mine', run: hideBanner },
    { label: 'Discard mine and reload', run: reloadBuffer },
  ]);
}

editorEl.addEventListener('input', refreshModebar);
saveBtn.addEventListener('click', () => save());
modeEditBtn.addEventListener('click', enterEdit);
modeViewBtn.addEventListener('click', exitEdit);

addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault(); // or the browser offers to save the page itself
    if (state.mode === 'edit' && !pluginPage.isFromView(event)) save();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (pluginPage.isFromView(event)) return;

  if (event.key === 'Escape' && state.mode === 'edit') {
    event.preventDefault();
    exitEdit();
    return;
  }

  const el = event.target;
  if (el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;

  if (event.key === 'e' && state.mode === 'view' && lightboxEl.hidden) {
    event.preventDefault();
    enterEdit();
  }
});

// A tab closed mid-edit is the one case the in-app guards cannot cover.
addEventListener('beforeunload', (event) => {
  if (!isDirty() && !draftChanged()) return;
  event.preventDefault();
  event.returnValue = '';
});

// Review comments ---------------------------------------------------------

/*
 * Select a passage, say what is wrong with it, and the remark is written into the
 * file as an HTML comment under that block. comments.js owns the text of one;
 * render.js says where it can go. The save is the editor's own PUT, so there is
 * no second way to write a document.
 */

const composerEl = document.createElement('form');
composerEl.id = 'composer';
composerEl.hidden = true;
composerEl.setAttribute('aria-label', 'Comment');
composerEl.innerHTML = `
  <p class="composer-quote"></p>
  <textarea rows="4" aria-label="Comment" placeholder="What should change?"></textarea>
  <p class="composer-error" role="alert" hidden></p>
  <div class="composer-actions">
    <button type="button">Cancel</button>
    <button type="submit" title="Ctrl+Enter">Save</button>
  </div>`;
const composerQuote = composerEl.querySelector('.composer-quote');
const composerText = composerEl.querySelector('textarea');
const composerError = composerEl.querySelector('.composer-error');
const [composerCancel, composerSave] = composerEl.querySelectorAll('button');

document.body.append(composerEl);

/** The comment being typed: { rel, quote, initial, write }, or null. */
let draft = null;
const draftChanged = () => draft !== null && composerText.value !== draft.initial;

// What is on the page but not in the document: our own cards, the copy buttons, and
// the stylesheet mermaid puts inside every diagram.
const NOT_PROSE = '.mdx-comment, button, style, script';

/** Visits the document's text, and each comment card as a whole, in order. */
function walkProse(root, { onText, onCard = () => {} }) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
    if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
    if (node.matches('.mdx-comment')) onCard(node);
    if (isConcealed(node)) return NodeFilter.FILTER_REJECT;
    return node.matches(NOT_PROSE) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
  });
  while (walker.nextNode()) onText(walker.currentNode);
}

/**
 * Text a document hides from the reader while leaving it in the DOM. A
 * selection runs straight through it, so without this a quote would carry
 * words the reader never saw into the comment, and from there into whatever
 * the comment is sent to. Only elements the document styled itself are
 * looked at: a document's <style> is defused at render, so style=, hidden and
 * <font> are the ways it has left. Text coloured like the background is not
 * caught; the composer shows the quote before it is saved for that reason.
 */
function isConcealed(el) {
  if (!el.hasAttribute('style') && !el.hasAttribute('hidden') && el.localName !== 'font') return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
  if (Number(cs.opacity) < 0.1 || parseFloat(cs.fontSize) < 4) return true;
  if (/rgba\([^)]*,\s*0(\.0+)?\)$|^transparent$/.test(cs.color)) return true;
  if (cs.clipPath !== 'none' || (cs.clip !== 'auto' && cs.position === 'absolute')) return true;
  const box = el.getBoundingClientRect();
  if ((box.width < 1 || box.height < 1) && cs.overflow !== 'visible') return true;
  // #doc clips what it paints, so a box pushed outside it is never seen.
  const doc = docEl.getBoundingClientRect();
  return box.right <= doc.left || box.left >= doc.right || box.bottom <= doc.top || box.top >= doc.bottom;
}

/**
 * The selected prose, and the last node that really holds some of it. A triple
 * click ends its range at the start of the next block, so the range's own end
 * would put the comment under the wrong paragraph.
 */
function readSelection() {
  const selection = getSelection();
  if (selection.rangeCount === 0 || selection.isCollapsed) return null;

  const range = selection.getRangeAt(0);
  if (!docEl.contains(range.startContainer)) return null;
  const common = range.commonAncestorContainer;
  const root = common.nodeType === Node.ELEMENT_NODE ? common : common.parentElement;
  if (docEl.contains(root) && root.closest(NOT_PROSE)) return null;

  let text = '';
  let last = null;
  walkProse(docEl.contains(root) ? root : docEl, {
    onText(node) {
      if (!range.intersectsNode(node)) return;
      const from = node === range.startContainer ? range.startOffset : 0;
      const to = node === range.endContainer ? range.endOffset : node.length;
      const part = node.data.slice(from, to);
      text += part;
      if (part.trim() !== '') last = node;
    },
  });
  return last && { range, last, text, quote: shortenQuote(uniqueQuote(range, root) ?? text) };
}

const TEXT_BLOCK = 'p, li, td, th, h1, h2, h3, h4, h5, h6, dt, dd, summary, figcaption';

/**
 * The selection widened word by word until it occurs once in its block, or null
 * when it already does. A word like "CAS" said four times in one table is a quote
 * that points nowhere: highlightComments refuses to guess, and neither can whoever
 * reads the comment in the source. The block is the outermost one, because every
 * comment on a table lands after the whole table. Widening stays inside the cell
 * or paragraph, where neighbouring text nodes really are neighbouring words.
 */
function uniqueQuote(range, root) {
  const unit = docEl.contains(root) ? root.closest(TEXT_BLOCK) : null;
  if (!unit) return null;
  let block = unit;
  while (block.parentElement !== docEl) block = block.parentElement;

  const squash = (s) => s.replace(/\s+/g, '');
  let blockText = '';
  walkProse(block, { onText: (node) => (blockText += squash(node.data)) });
  const once = (s) => squash(s) !== '' && blockText.split(squash(s)).length === 2;

  let text = '';
  let from = null;
  let to = null;
  walkProse(unit, {
    onText(node) {
      if (range.intersectsNode(node)) {
        from ??= text.length + (node === range.startContainer ? range.startOffset : 0);
        to = text.length + (node === range.endContainer ? range.endOffset : node.length);
      }
      text += node.data;
    },
  });
  if (from === null || once(text.slice(from, to))) return null;

  const wordBefore = (i) => {
    while (i > 0 && /\s/.test(text[i - 1])) i--;
    while (i > 0 && !/\s/.test(text[i - 1])) i--;
    return i;
  };
  const wordAfter = (i) => {
    while (i < text.length && /\s/.test(text[i])) i++;
    while (i < text.length && !/\s/.test(text[i])) i++;
    return i;
  };
  for (let left = true; from > 0 || to < text.length; left = !left) {
    if (left && from > 0) from = wordBefore(from);
    else if (to < text.length) to = wordAfter(to);
    else from = wordBefore(from);
    if (once(text.slice(from, to))) return text.slice(from, to);
  }
  return null; // the whole cell repeats elsewhere in the block: nothing narrower will do
}

/**
 * The source lines of the block a node was rendered from. Its closest element
 * with lines on it, unless raw html began between that element and the node, in
 * which case the html's own marker is nearer.
 */
function sourceLinesOf(node) {
  const block = (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement).closest('[data-line]');
  const within = block ?? docEl;

  let marker = null;
  const walker = document.createTreeWalker(within, NodeFilter.SHOW_COMMENT);
  while (walker.nextNode()) {
    const comment = walker.currentNode;
    if (!(comment.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
    if (comment.data.startsWith('mdx-lines ')) marker = comment;
  }
  if (marker) return JSON.parse(marker.data.slice('mdx-lines '.length));
  if (!block) return null;

  const { line, lineEnd, lineNote = lineEnd, lineIndent = '' } = block.dataset;
  return { line: Number(line), note: Number(lineNote), indent: lineIndent };
}

// The menu ---

const endRect = (range) => [...range.getClientRects()].at(-1) ?? range.getBoundingClientRect();

const rangeHolds = (range, x, y) =>
  [...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);

const canComment = () => !state.readOnly && state.mode === 'view' && state.path !== null;

/**
 * The selection as it stood when the press began. On a Mac the browser selects
 * the word under a right click by itself, so by the time contextmenu fires every
 * word on the page looks like something the reader had selected.
 */
let pressed = null;

const cardAt = ({ target, clientX, clientY }) =>
  target.closest('.mdx-comment') ?? marked.find(({ range }) => rangeHolds(range, clientX, clientY))?.card;

const cardItems = (card) => [
  { label: 'Edit comment', run: () => editComment(card) },
  { label: 'Delete comment', run: () => deleteComment(card) },
];

docEl.addEventListener('pointerdown', () => (pressed = readSelection()), true);

docEl.addEventListener('contextmenu', (event) => {
  const selected = pressed;
  pressed = null;
  // Shift asks for the browser's own menu, as it already does in Firefox.
  if (!canComment() || event.shiftKey || touching) return;

  const { clientX: x, clientY: y } = event;
  const items = [];

  if (selected && selected.last.isConnected && rangeHolds(selected.range, x, y)) {
    const text = selected.range.toString();
    items.push({ label: 'Add comment', run: () => startComment(selected) });
    items.push({ label: 'Copy', run: () => copyText(text) }); // the one thing the browser's menu was good for here
  }

  const card = cardAt(event);
  if (card) items.push(...cardItems(card));

  if (items.length === 0) return; // nothing of ours here, so the browser's menu it is
  event.preventDefault();
  openMenu(x, y, items);
});

addEventListener('keydown', (event) => {
  if (event.key !== 'c' || event.metaKey || event.ctrlKey || event.altKey) return;
  if (pluginPage.isFromView(event)) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) || !lightboxEl.hidden || !canComment()) return;
  const selected = readSelection();
  if (!selected) return;
  event.preventDefault();
  startComment(selected);
});

/**
 * The comment the selection is on: inside its card, or touching its marked
 * passage. A click on a marked word leaves a collapsed selection there, so that
 * counts too.
 */
function cardAtSelection() {
  const selection = getSelection();
  if (selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!docEl.contains(range.startContainer)) return null;
  const node = range.startContainer;
  const card = (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement).closest('.mdx-comment');
  if (card) return card;
  return (
    marked.find(
      (m) => m.range.compareBoundaryPoints(Range.START_TO_END, range) >= 0 && m.range.compareBoundaryPoints(Range.END_TO_START, range) <= 0,
    )?.card ?? null
  );
}

// Ctrl+K: edit the comment under the selection, else comment on the selection,
// else nothing. It also takes the key from the browser, which would otherwise
// jump to its own search bar.
addEventListener('keydown', (event) => {
  if (event.key.toLowerCase() !== 'k' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
  if (pluginPage.isFromView(event)) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName) || !lightboxEl.hidden || !canComment()) return;
  const card = cardAtSelection();
  const selected = card ? null : readSelection();
  if (!card && !selected) return;
  event.preventDefault();
  if (card) editComment(card);
  else startComment(selected);
});

/*
 * Touch has no right click. Safari on iOS never fires contextmenu, and a long
 * press on Android is how text gets selected in the first place. So there the
 * selection brings up a button, and a tap on a card or a marked passage opens
 * the menu. The button sits at the foot of the screen, away from the selection
 * handles and the system's own callout, which stay with the text.
 */
let touching = matchMedia('(hover: none)').matches;
addEventListener('pointerdown', (event) => (touching = event.pointerType === 'touch'), true);

const commentBtn = document.createElement('button');
commentBtn.id = 'comment-button';
commentBtn.type = 'button';
commentBtn.hidden = true;
commentBtn.textContent = 'Add comment';
document.body.append(commentBtn);

let offered = null; // what the button would comment on

function hideCommentButton() {
  clearTimeout(hideCommentButton.timer);
  commentBtn.hidden = true;
  offered = null;
}

document.addEventListener('selectionchange', () => {
  const selected = touching && canComment() && !draft ? readSelection() : null;
  clearTimeout(hideCommentButton.timer);
  if (selected) {
    offered = selected;
    commentBtn.hidden = false;
  } else {
    // Tapping the button can drop the selection before the tap becomes a click,
    // so the button outlives it by long enough to be pressed.
    hideCommentButton.timer = setTimeout(hideCommentButton, 400);
  }
});

commentBtn.addEventListener('click', () => {
  const selected = offered;
  hideCommentButton();
  if (selected) startComment(selected);
});

// The composer ---

function placeNear(el, rect) {
  // The on-screen keyboard takes the bottom half, so touch gets the top.
  if (touching) {
    el.style.left = `${(innerWidth - el.offsetWidth) / 2}px`;
    el.style.top = '8px';
    return;
  }
  el.style.left = `${Math.max(8, Math.min(rect.right - 20, innerWidth - el.offsetWidth - 8))}px`;
  el.style.top = `${Math.max(8, Math.min(rect.bottom + 6, innerHeight - el.offsetHeight - 8))}px`;
}

function openComposer(next, rect) {
  draft = next;
  composerQuote.textContent = next.quote;
  composerQuote.hidden = !next.quote;
  composerText.value = next.initial;
  composerError.hidden = true;
  composerSave.disabled = false;
  composerEl.hidden = false;
  placeNear(composerEl, rect);
  composerText.focus();
  pluginPage.documentChanged();
}

function closeComposer() {
  draft = null;
  composerEl.hidden = true;
  pluginPage.documentChanged();
}

const mayDropDraft = () => !draftChanged() || confirm('Discard this comment?');

function showComposerError(message) {
  composerError.textContent = message;
  composerError.hidden = false;
  composerSave.disabled = false;
}

function startComment(selected) {
  // A live reload while the menu was up replaces the nodes that were selected.
  const place = selected.last.isConnected ? sourceLinesOf(selected.last) : null;
  if (!place || !mayDropDraft()) return;
  closeComposer();

  const rel = state.path;
  const rect = endRect(selected.range);
  const viewVersion = state.viewVersion;

  // The source as rendered, kept so the block can be found again if somebody
  // else writes the file while this is being typed. Not awaited here: iOS only
  // raises the keyboard for a focus() made inside the tap itself.
  const before = fetchRaw(rel);
  before.catch(() => {}); // reported by the save that needs it

  openComposer(
    {
      rel,
      quote: selected.quote,
      initial: '',
      async write(source, text) {
        const { source: rendered, version } = await before;
        if (version !== viewVersion) return null; // the page was already behind the file
        const at = followBlock(rendered, source, place);
        if (at === null) return null;
        return insertComment(source, at, place.indent, formatComment({ quote: selected.quote, text }));
      },
    },
    rect,
  );
}

/**
 * Read, change, save against the version just read.
 *
 * @param {(source: string) => string|null|Promise<string|null>} change  null when its place is gone
 * @returns {Promise<string|null>} what went wrong, or null
 */
async function writeComment(rel, change) {
  const missing = 'That passage has changed on disk since. Copy your comment, close this, and select it again.';
  const signedOut = 'Your session has ended. Sign in again in another tab, then retry.';

  state.commentWrite = rel;
  state.commentMissed = false;
  let error = null;
  try {
    const raw = await fetchRaw(rel);
    const source = await change(raw.source);
    if (source === null) {
      error = missing;
    } else {
      const res = await fetch(api(`api/file?path=${encodeURIComponent(rel)}`), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source, version: raw.version, eol: raw.eol }),
      });
      if (res.status === 409) error = 'This file changed on disk just now. Try again.';
      else if (res.status === 401) error = signedOut;
      else if (!res.ok) error = `Could not save (${res.status}).`;
      // Claimed before the reload below has fetched it, because the watcher can
      // report this write while that fetch is still out.
      else if (rel === state.path) state.viewVersion = (await res.json()).version;
    }
  } catch (err) {
    if (err.message === '401') error = signedOut;
    else error = /^\d+$/.test(err.message) ? `Could not read ${rel} (${err.message}).` : 'Lost the server.';
  }
  state.commentWrite = null;
  if (error === null) loadTree(); // the explorer marks files that hold comments

  if (rel === state.path && state.mode === 'view') {
    // To the pixel, not to the heading: the reader is in the middle of a page and
    // the only thing that changed is a card beside the passage they picked.
    if (error === null) await loadFile(rel, { push: false, restoreTop: contentEl.scrollTop });
    else if (state.commentMissed) await reloadCurrent();
  }
  return error;
}

composerEl.addEventListener('submit', async (event) => {
  event.preventDefault();
  const current = draft;
  const text = composerText.value.trim();
  if (!current || composerSave.disabled) return;
  if (text === '') return composerText.focus();

  composerSave.disabled = true;
  composerError.hidden = true;
  const error = await writeComment(current.rel, (source) => current.write(source, text));
  if (draft !== current) return;
  if (error) showComposerError(error);
  else closeComposer();
});

composerCancel.addEventListener('click', () => {
  if (mayDropDraft()) closeComposer();
});

composerEl.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    if (mayDropDraft()) closeComposer();
  } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    composerEl.requestSubmit();
  }
});

// The cards ---

/** Card --> { raw, line }, which is what finds its comment in the source again. */
const cardSource = new WeakMap();

/**
 * A comment renders to nothing, so each of ours is given a card where it stands.
 * Read off the rendered DOM rather than the source: one quoted inside a code block
 * is text there, not a comment, and needs no rule to be left alone.
 */
function renderComments() {
  const found = [];
  const cards = [];
  const walker = document.createTreeWalker(docEl, NodeFilter.SHOW_COMMENT);
  while (walker.nextNode()) {
    const comment = parseComment(walker.currentNode.data);
    if (comment) found.push([walker.currentNode, comment]);
  }

  for (const [node, { quote, text }] of found) {
    const card = document.createElement('aside');
    card.className = 'mdx-comment';
    card.setAttribute('aria-label', 'Review comment');
    cardSource.set(card, { raw: `<!--${node.data}-->`, line: sourceLinesOf(node)?.line ?? 0, quote, text });

    const body = document.createElement('div');
    body.className = 'mdx-comment-text';
    body.textContent = text;
    card.append(body);

    if (!state.readOnly) card.title = 'Right-click to edit or delete';
    node.replaceWith(card);
    cards.push(card);
  }
  renderCommentList(cards);
}

let marked = []; // { card, range } for each passage on the page that is marked

/**
 * Mark the passages the cards quote. The Custom Highlight API paints a range
 * without touching the DOM; a browser without it shows the card and no mark.
 *
 * Matching ignores whitespace, because a quote was collapsed to one line. A quote
 * that occurs twice in its block is left unmarked rather than marked in the wrong
 * place.
 */
function highlightComments() {
  marked = [];
  if (!globalThis.CSS?.highlights) return;
  CSS.highlights.delete('mdx-comment');
  const cards = docEl.querySelectorAll('.mdx-comment');
  if (cards.length === 0) return;

  let prose = '';
  const at = []; // for each character of prose, the text node and offset it came from
  const before = new Map(); // card --> how much prose precedes it
  walkProse(docEl, {
    onCard: (card) => before.set(card, prose.length),
    onText(node) {
      for (let i = 0; i < node.length; i++) {
        if (/\s/.test(node.data[i])) continue;
        prose += node.data[i];
        at.push([node, i]);
      }
    },
  });

  const squash = (s) => s.replace(/\s+/g, '');
  for (const card of cards) {
    const { quote } = cardSource.get(card);
    if (!quote) continue;
    const parts = quote.split(ELLIPSIS);
    const head = squash(parts[0]);
    const tail = squash(parts.at(-1));

    const tailAt = prose.lastIndexOf(tail, before.get(card) - tail.length);
    const headAt = parts.length === 1 ? tailAt : prose.lastIndexOf(head, tailAt);
    if (tail === '' || tailAt === -1 || headAt === -1) continue;

    let block = card.previousElementSibling;
    while (block?.matches('.mdx-comment')) block = block.previousElementSibling;
    let blockText = '';
    walkProse(block ?? card.parentElement, { onText: (node) => (blockText += squash(node.data)) });
    if (blockText.split(head).length > 2) continue;

    const range = new Range();
    range.setStart(...at[headAt]);
    const [endNode, endOffset] = at[tailAt + tail.length - 1];
    range.setEnd(endNode, endOffset + 1);
    marked.push({ card, range });
  }
  CSS.highlights.set('mdx-comment', new Highlight(...marked.map(({ range }) => range)));
}

// The list in the right pane ---

function showOutlineTab(name) {
  const comments = name === 'comments';
  tocEl.hidden = comments;
  commentListEl.hidden = !comments;
  tabOutlineBtn.setAttribute('aria-pressed', String(!comments));
  tabCommentsBtn.setAttribute('aria-pressed', String(comments));
  // Scrollspy kept the highlight up to date while the outline was hidden, but
  // could not scroll to it.
  if (!comments) tocEl.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}

tabOutlineBtn.addEventListener('click', () => showOutlineTab('outline'));
tabCommentsBtn.addEventListener('click', () => showOutlineTab('comments'));

function renderCommentList(cards) {
  commentCountEl.textContent = cards.length || '';

  if (cards.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'pane-empty';
    empty.textContent = 'No comments.';
    commentListEl.replaceChildren(empty);
    return;
  }

  commentListEl.replaceChildren(
    ...cards.map((card) => {
      const item = document.createElement('button');
      item.type = 'button';
      const text = document.createElement('span'); // a button will not clamp its own lines
      text.textContent = cardSource.get(card).text;
      item.append(text);
      item.addEventListener('click', () => {
        closeDrawer(); // on a phone the list is over the comment it is jumping to
        jumpToComment(card);
      });
      return item;
    }),
  );
}

/** To the passage, with its card right below; to the card when nothing is marked. */
function jumpToComment(card) {
  for (let el = card.closest('details'); el; el = el.parentElement.closest('details')) el.open = true;

  const target = marked.find((m) => m.card === card)?.range ?? card;
  const offset = target.getBoundingClientRect().top - contentEl.getBoundingClientRect().top;

  // Same bargain as jumpTo: no flicker on the way, one recompute on arrival.
  state.suppressSpy = true;
  contentEl.scrollTo({ top: contentEl.scrollTop + offset - SPY_OFFSET, behavior: 'smooth' });
  onScrollSettled(() => {
    state.suppressSpy = false;
    updateSpy();
  });

  card.classList.remove('line-hit');
  void card.offsetWidth; // restart the animation when the same comment is picked twice
  card.classList.add('line-hit');
  card.addEventListener('animationend', () => card.classList.remove('line-hit'), { once: true });
}

function editComment(card) {
  if (!mayDropDraft()) return;
  const { raw, line, quote, text } = cardSource.get(card);
  openComposer(
    {
      rel: state.path,
      quote,
      initial: text,
      write: (source, edited) => replaceComment(source, raw, line, formatComment({ quote, text: edited })),
    },
    card.getBoundingClientRect(),
  );
}

async function deleteComment(card) {
  if (!confirm('Delete this comment?')) return;
  const { raw, line } = cardSource.get(card);
  const rel = state.path;
  let gone = false;
  const error = await writeComment(rel, (source) => {
    const next = replaceComment(source, raw, line, null);
    gone = next === null;
    return next;
  });
  if (gone) return reloadCurrent(); // somebody else resolved it first
  if (error) showBanner(error, [{ label: 'Dismiss', run: hideBanner }]);
}

// Live reload -------------------------------------------------------------

/**
 * The page's one event stream: the open file's changes, and the plugins'
 * events. With no file open it still runs, for the plugins. Following another
 * file closes it and opens the next; only a stream that fails tells the
 * plugins the connection was lost.
 */
function connectEvents(rel) {
  state.events?.close();
  const events = new EventSource(api(rel === null ? 'api/events' : `api/events?path=${encodeURIComponent(rel)}`));
  state.events = events;

  events.addEventListener('plugin', (event) => {
    if (state.events !== events) return;
    try {
      pluginPage.event(JSON.parse(event.data));
    } catch {
      // a malformed frame carries nothing a plugin could use
    }
  });

  events.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.path !== state.path) return;

    // A rename is a deletion as far as the watcher can tell, and our own rename
    // comes back to this stream as one before the 200 has told us to move over.
    // The deletion event carries no version (there is no content to hash), so
    // the version trick a save uses cannot work here; a flag set around the
    // request is what tells our rename from somebody really deleting the file.
    if (message.type === 'file-deleted' && message.path === state.renamePending) return;

    // reloadCurrent re-renders the document and would throw the editor away with
    // it, so an open editor handles its own changes.
    if (state.mode === 'edit') return onDiskChangeWhileEditing(message);

    // A comment written from this page reloads the document itself, holding the
    // scroll still, which the reload below would not.
    if (message.type === 'file-changed' && state.commentWrite === message.path) {
      state.commentMissed = true;
      return;
    }
    if (message.type === 'file-changed' && message.version === state.viewVersion) return;

    if (message.type === 'file-changed') {
      reloadCurrent();
      loadTree(); // somebody else may have resolved its comments, or left one
    } else if (message.type === 'file-deleted') showNotice(`<p>${escapeHtml(rel)} was deleted.</p>`);
  };

  events.onerror = () => {
    if (state.events !== events) return;
    pluginPage.streamFailed();
    state.eventsBroken = true;
    document.documentElement.dataset.live = 'off';
    checkServer();
  };

  // EventSource reconnects on its own. Whatever changed while we were away is
  // invisible to us, so resync both panes.
  events.onopen = () => {
    document.documentElement.dataset.live = 'on';
    pluginPage.streamOpened();
    if (!state.eventsBroken) return;
    state.eventsBroken = false;
    loadTree();
    if (state.mode === 'edit') resyncEditor();
    else reloadCurrent();
  };
}

/**
 * The stream was down, so whatever happened to the file while we were away never
 * reached us. Ask once, and route the answer through the same handler a live
 * event would have taken.
 */
async function resyncEditor() {
  if (state.mode !== 'edit' || !state.path) return;

  let data = null;
  try {
    data = await fetchRaw(state.path);
  } catch {
    // gone, or no longer readable
  }
  if (state.mode !== 'edit') return;

  onDiskChangeWhileEditing(
    data ? { type: 'file-changed', version: data.version } : { type: 'file-deleted', version: null },
  );
}

// Server reachability ----------------------------------------------------

const PROBE_MS = 2000;

const offlineEl = document.getElementById('offline');
const offlineDirtyEl = document.getElementById('offline-dirty');
const offlineKeepBtn = document.getElementById('offline-keep');
let probeTimer = null;
let offline = false;

/** Shell-quoted only when it has to be, so the common case reads as typed. */
const shellArg = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

function offlineCommand() {
  const args = ['mdv'];
  if (state.root) args.push(shellArg(state.root));
  args.push('--port', location.port || (location.protocol === 'https:' ? '443' : '80'));
  const mount = new URL(BASE).pathname.replace(/\/$/, '');
  if (mount) args.push('--prefix', mount);
  for (const arg of state.pluginArgs) args.push(shellArg(arg));
  return args.join(' ');
}

/**
 * The tree poll and the event stream both notice a dead server, but the page
 * would otherwise go on showing the last document as if it were current. The
 * overlay covers it without touching the DOM underneath, so an unsaved buffer
 * survives and can be saved once the server is back.
 */
function serverLost({ stopped = false } = {}) {
  if (offline) return;
  offline = true;
  document.getElementById('offline-title').textContent = stopped
    ? 'markdown-explorer was stopped'
    : 'markdown-explorer has stopped';
  document.getElementById('offline-reason').textContent = stopped
    ? 'You stopped the server from this page. This tab can be closed.'
    : 'The server behind this page is not running, so what was on screen may no longer match the files.';
  // The browser's own EventSource retry would race the probe; the probe reopens it.
  state.events?.close();
  state.eventsBroken = true;
  document.documentElement.dataset.live = 'off';

  document.getElementById('offline-command').textContent = offlineCommand();
  const dirty = isDirty();
  offlineDirtyEl.hidden = !dirty;
  offlineKeepBtn.hidden = !dirty;
  offlineEl.hidden = false;
  probeTimer = setInterval(probeServer, PROBE_MS);
}

offlineKeepBtn.addEventListener('click', () => {
  offlineEl.hidden = true;
  showBanner('markdown-explorer has stopped. Start it again to save your changes.');
});

/** Any answer at all means the server is up; a 401 is loadTree's to handle. */
async function probeServer() {
  try {
    await fetch(api('api/config'), { cache: 'no-store' });
  } catch {
    return;
  }
  if (!offline) return;
  offline = false;
  clearInterval(probeTimer);
  offlineEl.hidden = true;
  if (!offlineKeepBtn.hidden) hideBanner();

  state.etag = null; // a restarted server may hold a different tree under the same etag
  loadTree();
  // onopen sees eventsBroken and resyncs the document or the editor.
  connectEvents(state.path ?? null);
}

shutdownBtn.addEventListener('click', () => {
  if (isDirty()) return showBanner('Save or discard your changes before stopping markdown-explorer.');
  showBanner('Stop markdown-explorer? Every open tab of it loses the server.', [
    { label: 'Stop', run: stopServer },
    { label: 'Cancel', run: hideBanner },
  ]);
});

async function stopServer() {
  hideBanner();
  let res;
  try {
    res = await fetch(api('api/shutdown'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  } catch {
    return serverLost();
  }
  if (res.status === 401) return sessionEnded();
  if (!res.ok) return showBanner(`Could not stop markdown-explorer (${res.status}).`, [{ label: 'OK', run: hideBanner }]);

  serverLost({ stopped: true });
  // Browsers only let a script close a tab that a script opened, or one that has
  // never navigated; otherwise this does nothing and the overlay above stays.
  window.close();
}

/** One failure may be a blip; a probe that also fails is a server that is gone. */
async function checkServer() {
  if (offline || unloading) return;
  try {
    await fetch(api('api/config'), { cache: 'no-store' });
  } catch {
    if (!unloading) serverLost();
  }
}

// Leaving the page aborts its fetches and its stream, which reads exactly like a
// dead server and would flash the overlay on every reload.
let unloading = false;
addEventListener('pagehide', () => {
  unloading = true;
});
addEventListener('pageshow', () => {
  unloading = false;
});

// Tree freshness ----------------------------------------------------------

addEventListener('focus', loadTree);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  setUnread(false);
  loadTree();
});
// The poll keeps running in a background tab, since that is when a new file has
// to raise the favicon badge. The browser throttles it there, so the badge can
// arrive up to a minute late; a 304 is all an unchanged tree costs.
setInterval(loadTree, TREE_POLL_MS);

// A refresh should come back to the same place, so snapshot on the way out.
addEventListener('pagehide', capturePosition);

// Routing -----------------------------------------------------------------

function routeFromUrl() {
  const params = new URLSearchParams(location.search);
  return {
    rel: params.get('path'),
    id: location.hash ? decodeURIComponent(location.hash.slice(1)) : null,
  };
}

addEventListener('popstate', () => {
  const { rel, id } = routeFromUrl();
  if (!rel) return;

  // The entry has already moved by the time we hear about it, so declining to
  // leave means putting it back.
  if (!mayDiscard()) {
    history.pushState({ path: state.path }, '', urlFor(state.path, state.activeId));
    return;
  }
  loadFile(rel, { push: false, targetId: id });
});

function findReadme(tree) {
  return tree.children.find((n) => n.type === 'file' && /^readme\.(md|markdown)$/i.test(n.name))?.path;
}

function showAppVersion(current, latest) {
  appVersionEl.textContent = `markdown-explorer v${current}`;
  if (typeof latest !== 'string') return;
  const hint = document.createElement('span');
  hint.className = 'update';
  hint.textContent = ` · v${latest} available`;
  appVersionEl.append(hint);
  appVersionEl.title = 'Update with: npm i -g markdown-explorer';
}

function applyTitle() {
  document.title = state.docTitle ? `${state.appTitle} · ${state.docTitle}` : state.appTitle;
}

/**
 * --read-only takes the Edit button off the bar rather than letting it 403, and
 * the sign-out button only exists for a server that has a sign-in.
 */
async function loadConfig() {
  try {
    const res = await fetch(api('api/config'));
    if (res.ok) {
      const config = await res.json();
      state.readOnly = config.readOnly === true;
      signOutBtn.hidden = config.auth !== true;
      shutdownBtn.hidden = config.shutdown !== true;
      if (typeof config.title === 'string' && config.title) {
        state.appTitle = config.title;
        applyTitle();
      }
      if (typeof config.appVersion === 'string') showAppVersion(config.appVersion, config.latestVersion);
      state.pluginArgs = Array.isArray(config.pluginArgs) ? config.pluginArgs.filter((a) => typeof a === 'string') : [];
      pluginPage.load(config);
    }
  } catch {
    // the server will be back; the button is only a shortcut to a 403 anyway
  }
  refreshModebar();
}

async function init() {
  applyMode();
  const [tree] = await Promise.all([loadTree(), loadConfig()]);
  const { rel, id } = routeFromUrl();

  const readme = tree ? findReadme(tree) : null;
  if (rel) await loadFile(rel, { push: false, targetId: id });
  else if (readme) await loadFile(readme, { push: false });
  else {
    showNotice(
      tree && tree.children.length > 0
        ? '<p>Pick a file on the left.</p>'
        : '<p>No markdown files under this directory.</p>',
    );
  }
  // A document that failed to open opened no stream, and the plugins need one.
  if (!state.events) connectEvents(null);
}

init();
