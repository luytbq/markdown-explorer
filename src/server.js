import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAuth, createTokenAuth } from './auth.js';
import { PathError, safeResolve, toNative, toPosix } from './paths.js';
import { ROUTE_BODY_LIMIT } from './plugins.js';
import { MARKDOWN_RE, renderMarkdown } from './render.js';
import { searchContents } from './search.js';
import { clearTreeCache, getTree } from './tree.js';
import { Watcher } from './watcher.js';
import { applyEol, atomicWrite, detectEol, fileVersion, versionOf } from './write.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

// Named appVersion, not version: version is the content hash a save locks against.
export const APP_VERSION = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
).version;

const MAX_MARKDOWN_BYTES = 5 * 1024 * 1024;
const MAX_LOGIN_BYTES = 4096;

const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico', '.bmp']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
};
const mimeFor = (file) => MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

const PLUGIN_ROUTE_RE = /^\/api\/plugin\/([a-z][a-z0-9-]{0,31})\/([a-z0-9-]{1,32})$/;
const PLUGIN_FILE_RE = /^\/plugin\/([a-z][a-z0-9-]{0,31})\/(.+)$/;
// .mjs is not in MIME, and a module script refuses anything but a JavaScript type.
const pluginFileType = (file) => (/\.m?js$/i.test(file) ? {} : { 'Content-Type': mimeFor(file) });

/**
 * Rendered markdown keeps its raw html (render.js), so a document can carry
 * <script>, onerror= or a javascript: link, and the page runs it with every
 * right the page has: saving, deleting, shutting the server down. The policy
 * is what stops that, not a sanitiser, so real documents keep rendering.
 *
 * script-src names the app's own script folder, not 'self'. 'self' trusts
 * every url on the origin, /files included, and an iframe srcdoc in a document
 * inherits the page's policy while frame-src does not stop it: under 'self' it
 * could load a .js out of the served directory and run it here. The page's
 * inline scripts are listed by hash, computed from the bytes on disk, so
 * editing one cannot leave the policy stale. login.html cannot move its
 * scripts into /static: it is served in place of every page to a reader
 * without a session, and /static sits behind the sign-in.
 *
 * frame-src and object-src are 'none' so a document cannot pull an svg or a
 * page from /files into a frame, where its scripts would run on this origin.
 * frame-ancestors 'none' keeps another site from framing the app and steering
 * the reader's clicks.
 */
function inlineScriptHashes(file) {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, body]) => `'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`,
  );
}

const PAGE_SCRIPT_HASHES = { 'index.html': inlineScriptHashes('index.html'), 'login.html': inlineScriptHashes('login.html') };

/**
 * The origin in the source list comes from the request's Host, which
 * hostAllowed has vetted by then. A source with the http scheme also matches
 * https, so a page behind a TLS-terminating proxy still loads its scripts.
 */
function pageCsp(file, req, mount, withPlugins = false) {
  // Plugin clients are served from their own folder under /plugin/, never from
  // the documents, so trusting that path does not trust anything a document brings.
  const scripts = `http://${req.headers.host}${mount}/static/${withPlugins ? ` http://${req.headers.host}${mount}/plugin/` : ''}`;
  return [
    "default-src 'self'",
    `script-src ${scripts} ${PAGE_SCRIPT_HASHES[file].join(' ')}`.trim(),
    // mermaid writes <style> into every diagram it draws.
    "style-src 'self' 'unsafe-inline'",
    // Documents link remote images; refusing them would break real documents.
    "img-src 'self' data: http: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}


/** Served under /files, these render inline; anything else is a download. */
const INLINE_EXT = new Set([...IMAGE_EXT, '.pdf', '.txt']);

/**
 * Headers for a file out of the served directory. Opened on its own, an svg or
 * an html page would run its scripts on this origin and reach every endpoint,
 * so it gets a sandbox: an opaque origin with no scripts. PDF is the exception,
 * because Chrome refuses to show a pdf under a sandbox, and the viewer runs a
 * pdf's scripts apart from the page anyway.
 */
function assetHeaders(file) {
  const ext = path.extname(file).toLowerCase();
  const headers = ext === '.pdf' ? {} : { 'Content-Security-Policy': 'sandbox' };
  if (!INLINE_EXT.has(ext)) {
    // A download never needs its real type, and with nosniff a script or a
    // stylesheet tag refuses octet-stream, so a .js or .css under /files can
    // never be pulled into a page as code.
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`;
  }
  return headers;
}

const sendJson = (res, code, body) => {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
};

const sendText = (res, code, message) => {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(message);
};

const PREFIX_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

/**
 * A mount point, not a path. It is only ever compared against a request's
 * pathname and printed; nothing joins it onto anything on disk, which is why it
 * lives here and not in paths.js. Normalised to a leading slash and no trailing
 * one, the shape the router strips with.
 *
 * Restricted to unreserved url characters, so it needs no escaping wherever it
 * is compared, printed, or put in a Location header. An all-dots segment is
 * refused: harmless, since the prefix never reaches the filesystem, but a mount
 * point that reads like a traversal is only ever a confusion.
 */
export function normalizePrefix(raw) {
  const segments = String(raw ?? '').split('/').filter((s) => s !== '');
  for (const segment of segments) {
    if (/^\.+$/.test(segment)) throw new Error(`Invalid --prefix segment: ${segment}`);
    if (!PREFIX_SEGMENT_RE.test(segment)) {
      throw new Error(`Invalid --prefix segment: ${segment} (use letters, digits, . _ ~ -)`);
    }
  }
  return segments.length === 0 ? '' : `/${segments.join('/')}`;
}

/**
 * Bind to loopback and this is still reachable: a page you visit can point its
 * own hostname at 127.0.0.1 (DNS rebinding) and the browser will treat the
 * response as same-origin. Checking Host is what actually closes that.
 */
function hostAllowed(host, allowHosts) {
  if (!host) return false;
  if (LOOPBACK_HOST_RE.test(host)) return true;
  const bare = host.replace(/:\d+$/, '').toLowerCase();
  return allowHosts.some((h) => h.toLowerCase() === bare || h.toLowerCase() === host.toLowerCase());
}

/**
 * The Host check above does not stop this, and a write endpoint is where that
 * starts to matter. Any page on the web can POST to http://localhost:4321 with
 * a perfectly legitimate Host header; CORS stops it reading the response, but
 * the write still happens. That is plain CSRF, and Origin is what closes it.
 *
 * Host has already been vetted by the time we get here, so deriving the origin
 * we expect from it is safe, and it stays correct under --allow-host for free.
 *
 * A missing Origin is a refusal, not a pass. Browsers always send one on a
 * write; a tool that does not is a tool that can set the header.
 */
const originAllowed = (req) => req.headers.origin === `http://${req.headers.host}`;

const isJson = (req) =>
  (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() === 'application/json';

class BodyTooLarge extends Error {}

/** Buffer the request body, refusing to grow past `limit` bytes. */
async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function serveStatic(res, absFile, status = 200, headers = {}) {
  let stat;
  try {
    stat = await fsp.stat(absFile);
  } catch {
    return sendText(res, 404, 'Not found');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Not found');

  res.writeHead(status, {
    'Content-Type': mimeFor(absFile),
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    ...headers,
  });
  fs.createReadStream(absFile).pipe(res);
}

export function createApp({
  root,
  serveAll = false,
  allowHosts = [],
  readOnly = false,
  prefix = '',
  password = null,
  // The access token of a server without a password: see createTokenAuth.
  token = null,
  title = null,
  latestVersion = () => null,
  // The process belongs to whoever called createApp, so stopping it is theirs too.
  onShutdown = null,
  // A PluginHost from loadPlugins: plugins activate before the server exists.
  plugins = null,
}) {
  const hasPlugins = plugins !== null && plugins.plugins.length > 0;
  // A change reported to the page makes it refresh the explorer, which marks the
  // files holding comments; inside the cached second it would get the old answer.
  const watcher = new Watcher({ onChange: clearTreeCache });
  const mount = normalizePrefix(prefix);
  const auth = password === null || password === undefined ? null : createAuth({ password, mount });
  const tokenAuth = auth || token === null || token === undefined ? null : createTokenAuth({ token, mount });

  async function handleTree(req, res) {
    const { json, etag } = await getTree(root);
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      return res.end();
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(json),
      ETag: etag,
      'Cache-Control': 'no-cache',
    });
    res.end(json);
  }

  /** Content search over the files the tree shows. A read, so no Origin lock. */
  async function handleSearch(res, query) {
    sendJson(res, 200, await searchContents(root, query));
  }

  async function handleFile(res, relPosix) {
    // Containment first, always. Anything that reasons about the path before
    // vetting it is a rule the guard has to be reached through.
    const abs = await safeResolve(root, relPosix);
    if (!MARKDOWN_RE.test(relPosix)) return sendText(res, 400, 'Not a markdown file');

    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      return sendText(res, 404, 'Not found');
    }
    if (!stat.isFile()) return sendText(res, 404, 'Not found');
    if (stat.size > MAX_MARKDOWN_BYTES) return sendText(res, 413, 'File too large');

    // The version is of the bytes rendered here: the line numbers in the html are
    // only good against a source with the same one.
    const buf = await fsp.readFile(abs);
    const { html, headings, title, hasMermaid } = renderMarkdown(buf.toString('utf8'), relPosix, mount);
    sendJson(res, 200, {
      path: relPosix,
      html,
      headings,
      title,
      hasMermaid,
      mtime: stat.mtimeMs,
      version: versionOf(buf),
    });
  }

  /** The document exactly as it sits on disk: frontmatter, HTML comments, all of it. */
  async function handleRaw(res, relPosix) {
    const abs = await safeResolve(root, relPosix);
    if (!MARKDOWN_RE.test(relPosix)) return sendText(res, 400, 'Not a markdown file');

    let buf;
    try {
      buf = await fsp.readFile(abs);
    } catch {
      return sendText(res, 404, 'Not found');
    }
    if (buf.length > MAX_MARKDOWN_BYTES) return sendText(res, 413, 'File too large');

    // Hash the same bytes we are about to hand out, rather than re-reading: the
    // source and the version the editor saves against must describe one file.
    const source = buf.toString('utf8');
    sendJson(res, 200, { path: relPosix, source, version: versionOf(buf), eol: detectEol(source) });
  }

  /**
   * Save a document. The order of the checks below is the point of the function.
   *
   * Origin and content type are settled before the path is even looked at, and
   * the path is resolved before anything asks what kind of file it names, which
   * is the same rule the read side follows: containment is not something other
   * rules get to be reached through.
   */
  async function handleWrite(req, res, relPosix) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    const abs = await safeResolve(root, relPosix);
    if (!MARKDOWN_RE.test(relPosix)) return sendText(res, 400, 'Not a markdown file');

    let body;
    try {
      body = JSON.parse(await readBody(req, MAX_MARKDOWN_BYTES));
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request');
      sendText(res, 413, 'File too large');
      return req.resume(); // drain what is still coming, so the refusal gets out cleanly
    }

    const { source, version, eol } = body ?? {};
    if (typeof source !== 'string' || typeof version !== 'string') {
      return sendText(res, 400, 'Expected { source, version, eol }');
    }
    if (eol !== 'lf' && eol !== 'crlf') return sendText(res, 400, 'eol must be "lf" or "crlf"');

    // Optimistic lock. A file that has gone missing has no version either, so
    // "deleted under the editor" lands here too rather than being recreated.
    const current = await fileVersion(abs);
    if (current !== version) {
      return sendJson(res, 409, { error: current === null ? 'missing' : 'conflict', version: current });
    }

    const text = applyEol(source, eol);
    try {
      await atomicWrite(abs, text);
    } catch (err) {
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot write this file');
      throw err;
    }

    clearTreeCache(); // a save can add or resolve a comment, and the explorer marks those
    sendJson(res, 200, { path: relPosix, version: versionOf(Buffer.from(text, 'utf8')) });
  }

  /**
   * Create an empty document. Its own endpoint, because PUT deliberately refuses
   * to bring files into existence: a save that raced a deletion must land as a
   * 409, never as a quiet resurrection. Creation is asked for by name instead.
   *
   * Same locks as handleWrite, same order: read-only, Origin, content type, and
   * only then the path.
   */
  async function handleCreate(req, res, relPosix) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    const abs = await safeResolve(root, relPosix);
    if (!MARKDOWN_RE.test(relPosix)) return sendText(res, 400, 'Not a markdown file');

    try {
      await readBody(req, 4096); // the body carries nothing yet; drain it anyway
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) throw err;
      sendText(res, 413, 'Body too large');
      return req.resume();
    }

    try {
      // 'wx' makes existence and creation one syscall, so two racing creates
      // cannot both win: the second gets EEXIST rather than a truncated file.
      await fsp.writeFile(abs, '', { flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') return sendJson(res, 409, { error: 'exists' });
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendText(res, 404, 'No such directory');
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot write here');
      throw err;
    }

    clearTreeCache(); // the explorer refreshes right after; it must not see the old second
    sendJson(res, 201, { path: relPosix, version: versionOf(Buffer.alloc(0)) });
  }

  /**
   * The shared body of rename and move: both are an fs.rename carrying the same
   * optimistic version lock a save uses, and both must refuse to clobber a file
   * that is not the source under another spelling. The two differ only in how the
   * destination is built (rename keeps the directory, move changes it), so that is
   * the caller's job and this is everything after it.
   *
   * "The target exists" must not block a case-only rename. On APFS and NTFS,
   * stat(README.md) and stat(readme.md) answer for the same file, so the check
   * compares identity, not presence: the same dev+ino is the source itself under
   * its other spelling, and the rename may proceed. On ext4 those are two real
   * files and the 409 stands. bigint, because Windows file ids do not fit safely
   * in a double.
   */
  async function relocate(res, absFrom, absTo, version) {
    const current = await fileVersion(absFrom);
    if (current !== version) {
      return sendJson(res, 409, { error: current === null ? 'missing' : 'conflict', version: current });
    }

    let fromStat;
    try {
      fromStat = await fsp.stat(absFrom, { bigint: true });
    } catch {
      return sendJson(res, 409, { error: 'missing', version: null });
    }
    const toStat = await fsp.stat(absTo, { bigint: true }).catch(() => null);
    if (toStat && !(toStat.dev === fromStat.dev && toStat.ino === fromStat.ino)) {
      return sendJson(res, 409, { error: 'exists' });
    }

    try {
      await fsp.rename(absFrom, absTo);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendText(res, 404, 'No such directory');
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot move this file');
      throw err;
    }

    clearTreeCache();
    sendJson(res, 200, { path: toPosix(path.relative(root, absTo)), version: current });
  }

  /** Read, guard, and validate a { from, to, version } move/rename body. */
  async function readRelocateBody(req, res) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.'), null;
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin'), null;
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json'), null;

    let body;
    try {
      body = JSON.parse(await readBody(req, 4096));
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request'), null;
      sendText(res, 413, 'Body too large');
      req.resume();
      return null;
    }

    const { from, to, version } = body ?? {};
    if (typeof from !== 'string' || typeof to !== 'string' || typeof version !== 'string') {
      return sendText(res, 400, 'Expected { from, to, version }'), null;
    }
    return { from, to, version };
  }

  /**
   * Rename a document, within its own directory. Both names pass safeResolve and
   * the markdown check, and the version is the same optimistic lock a save uses,
   * so a rename cannot land on a file that changed since the reader looked at it.
   */
  async function handleRename(req, res) {
    const body = await readRelocateBody(req, res);
    if (!body) return;
    const { from, to, version } = body;

    // Containment before anything reasons about either name, as always.
    const absFrom = await safeResolve(root, from);
    const vettedTo = await safeResolve(root, to);
    if (!MARKDOWN_RE.test(from) || !MARKDOWN_RE.test(to)) return sendText(res, 400, 'Not a markdown file');
    if (path.dirname(absFrom) !== path.dirname(vettedTo)) {
      return sendText(res, 400, 'Rename stays within its directory');
    }

    // vettedTo proved the destination is contained, but it cannot be the name we
    // write: safeResolve realpaths, and on a case-insensitive filesystem the
    // realpath of "Readme.md" is the on-disk "README.md", which would quietly
    // turn a case-only rename into a no-op. The destination is rebuilt from the
    // literal final segment instead, joined onto the vetted source directory,
    // and the dirname comparison below pins it to that directory even if the
    // segment smuggled a separator this platform understands and POSIX does not.
    const toName = toNative(to.slice(to.lastIndexOf('/') + 1));
    const absTo = path.join(path.dirname(absFrom), toName);
    if (path.dirname(absTo) !== path.dirname(absFrom) || path.basename(absTo) !== toName) {
      return sendText(res, 403, 'Forbidden');
    }

    return relocate(res, absFrom, absTo, version);
  }

  /**
   * Move a document into another directory, keeping its name. It is a rename that
   * crosses directories, so it is its own endpoint: /api/rename deliberately
   * refuses to leave a file's directory, and that refusal is pinned. The
   * destination directory must already exist; relocate turns a rename onto a
   * missing directory into a 404.
   */
  async function handleMove(req, res) {
    const body = await readRelocateBody(req, res);
    if (!body) return;
    const { from, to, version } = body;

    const absFrom = await safeResolve(root, from);
    const vettedTo = await safeResolve(root, to);
    if (!MARKDOWN_RE.test(from) || !MARKDOWN_RE.test(to)) return sendText(res, 400, 'Not a markdown file');

    // Same realpath caution as rename: rebuild the destination from the literal
    // final segment joined onto the vetted destination directory, then pin the
    // basename so a smuggled separator cannot redirect the write.
    const toName = toNative(to.slice(to.lastIndexOf('/') + 1));
    const absTo = path.join(path.dirname(vettedTo), toName);
    if (path.basename(absTo) !== toName) return sendText(res, 403, 'Forbidden');

    return relocate(res, absFrom, absTo, version);
  }

  /**
   * Delete a document. Files only; the tree offers this on a file row alone.
   *
   * No version lock: unlike a save or a rename, a delete is "make it gone"
   * whatever the current contents are, and the reader has already confirmed it on
   * the client. Same three locks the other writes wear, in the same order.
   */
  /**
   * Stop the server from the page. It touches no file, but it wears the same
   * locks as a write: without Origin, any site the reader visits could end their
   * session with one fetch, and --read-only is how a server is shared with people
   * who should not be able to switch it off.
   */
  function handleShutdown(req, res) {
    if (!onShutdown) return sendText(res, 404, 'Not found');
    if (readOnly) return sendText(res, 403, 'Read-only. Stop the server where it was started.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    // After the response is out, or the page cannot tell a stop from a crash.
    res.once('finish', () => onShutdown());
    sendJson(res, 200, { stopped: true });
  }

  async function handleDelete(req, res, relPosix) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    const abs = await safeResolve(root, relPosix);
    if (!MARKDOWN_RE.test(relPosix)) return sendText(res, 400, 'Not a markdown file');

    try {
      // A directory would take fs.rm({recursive}); we serve files, so a plain rm
      // that refuses a directory (EISDIR/EPERM) is exactly the fence we want.
      await fsp.rm(abs);
    } catch (err) {
      if (err.code === 'ENOENT') return sendText(res, 404, 'Not found');
      if (err.code === 'EISDIR' || err.code === 'EPERM' || err.code === 'EACCES') {
        return sendText(res, 403, 'Cannot delete this');
      }
      throw err;
    }

    clearTreeCache();
    sendJson(res, 200, { path: relPosix });
  }

  /**
   * Create an empty directory. Not markdown, so no MARKDOWN_RE; safeResolve is
   * still what keeps the name inside root. Non-recursive on purpose, so it mirrors
   * handleCreate: an existing name is a 409, and a missing parent is a 404 rather
   * than mkdir -p silently building the whole chain.
   */
  async function handleCreateFolder(req, res, relPosix) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    const abs = await safeResolve(root, relPosix);

    try {
      await readBody(req, 4096); // no body yet; drain it anyway
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) throw err;
      sendText(res, 413, 'Body too large');
      return req.resume();
    }

    try {
      await fsp.mkdir(abs);
    } catch (err) {
      if (err.code === 'EEXIST') return sendJson(res, 409, { error: 'exists' });
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendText(res, 404, 'No such directory');
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot create here');
      throw err;
    }

    clearTreeCache();
    sendJson(res, 201, { path: relPosix });
  }

  /**
   * Duplicate a document within its own directory. No version lock: the source is
   * only read, never touched, and the copy is opened with 'wx' so existence and
   * creation are one syscall and an existing target is a 409, never an overwrite.
   * The source's mode is carried onto the copy, the way atomicWrite carries it on
   * a save.
   */
  async function handleDuplicate(req, res) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    let body;
    try {
      body = JSON.parse(await readBody(req, 4096));
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request');
      sendText(res, 413, 'Body too large');
      return req.resume();
    }

    const { from, to } = body ?? {};
    if (typeof from !== 'string' || typeof to !== 'string') {
      return sendText(res, 400, 'Expected { from, to }');
    }

    const absFrom = await safeResolve(root, from);
    const vettedTo = await safeResolve(root, to);
    if (!MARKDOWN_RE.test(from) || !MARKDOWN_RE.test(to)) return sendText(res, 400, 'Not a markdown file');
    if (path.dirname(absFrom) !== path.dirname(vettedTo)) {
      return sendText(res, 400, 'Duplicate stays within its directory');
    }

    // Same realpath caution as rename: the write name is the literal final
    // segment, joined onto the vetted source directory and pinned by basename.
    const toName = toNative(to.slice(to.lastIndexOf('/') + 1));
    const absTo = path.join(path.dirname(absFrom), toName);
    if (path.dirname(absTo) !== path.dirname(absFrom) || path.basename(absTo) !== toName) {
      return sendText(res, 403, 'Forbidden');
    }

    let buf;
    try {
      buf = await fsp.readFile(absFrom);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR') return sendText(res, 404, 'Not found');
      throw err;
    }

    try {
      await fsp.writeFile(absTo, buf, { flag: 'wx' });
      const stat = await fsp.stat(absFrom).catch(() => null);
      if (stat) await fsp.chmod(absTo, stat.mode & 0o777);
    } catch (err) {
      if (err.code === 'EEXIST') return sendJson(res, 409, { error: 'exists' });
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendText(res, 404, 'No such directory');
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot write here');
      throw err;
    }

    clearTreeCache();
    sendJson(res, 201, { path: toPosix(path.relative(root, absTo)), version: versionOf(buf) });
  }

  async function handleAsset(res, relPosix) {
    const abs = await safeResolve(root, relPosix);
    // Judged on the file the link lands on as well as the name asked for: a
    // logo.png that is a symlink to a .js would otherwise pass as an image and
    // be served as the script it really is.
    const isImage = IMAGE_EXT.has(path.extname(relPosix).toLowerCase()) && IMAGE_EXT.has(path.extname(abs).toLowerCase());
    if (!serveAll && !isImage) {
      return sendText(res, 403, 'Only images are served. Restart with --serve-all to allow every file.');
    }
    await serveStatic(res, abs, 200, assetHeaders(abs));
  }

  /**
   * One stream per page. Without a path it only carries plugin events, for a
   * page with no document open; with one it also carries that file's changes.
   */
  async function handleEvents(req, res, relPosix) {
    const abs = relPosix === null ? null : await safeResolve(root, relPosix);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const detach = plugins ? plugins.hub.attach(res) : () => {};
    if (abs === null) return req.on('close', detach);
    const client = await watcher.subscribe(res, { absPath: abs, relPath: relPosix });
    req.on('close', () => {
      detach();
      watcher.unsubscribe(client);
    });
  }

  /**
   * A plugin's route, under the same locks as a write and in the same order:
   * read-only (unless the route writes nothing of mdv's), Origin, content type,
   * then the body. The session and token gates ran before the router got here.
   * The handler never sees req or res, so every route passes through this one
   * place.
   */
  async function handlePluginRoute(req, res, url, name, routePath) {
    const { route, other, plugin } = plugins.findRoute(name, req.method, routePath);
    if (!route) return other ? sendText(res, 405, 'Method not allowed') : sendText(res, 404, 'Not found');

    let body = {};
    if (req.method === 'POST') {
      if (readOnly && route.writes) return sendJson(res, 403, { error: 'Read-only. Restart without --read-only.' });
      if (!originAllowed(req)) return sendJson(res, 403, { error: 'Forbidden origin' });
      if (!isJson(req)) return sendJson(res, 415, { error: 'Expected application/json' });
      let text;
      try {
        text = await readBody(req, ROUTE_BODY_LIMIT);
      } catch (err) {
        if (!(err instanceof BodyTooLarge)) throw err;
        sendJson(res, 413, { error: 'Body too large' });
        return req.resume();
      }
      if (text.trim() !== '') {
        try {
          body = JSON.parse(text);
        } catch {
          return sendJson(res, 400, { error: 'Bad request' });
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { error: 'The body must be a JSON object' });
        }
      }
    }
    // A repeated key keeps its last value.
    const query = Object.fromEntries(url.searchParams);

    let result;
    try {
      result = await route.handler({ body, query });
    } catch (err) {
      if (Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599) {
        return sendJson(res, err.status, { error: String(err.message ?? '') });
      }
      plugin.log.error(`route ${req.method} ${routePath}: ${err?.stack ?? err}`);
      return sendJson(res, 500, { error: 'Plugin error' });
    }
    if (result === undefined) {
      res.writeHead(204);
      return res.end();
    }
    let payload;
    try {
      payload = JSON.stringify(result);
    } catch {
      payload = undefined;
    }
    if (payload === undefined) {
      plugin.log.error(`route ${req.method} ${routePath}: the handler returned something that is not JSON`);
      return sendJson(res, 500, { error: 'Plugin error' });
    }
    sendJson(res, 200, payload);
  }

  /** A file of a plugin's own folder, which is where its client and assets live. */
  async function handlePluginFile(res, name, rel) {
    const abs = await plugins.resolveFile(name, rel);
    if (!abs) return sendText(res, 404, 'Not found');
    await serveStatic(res, abs, 200, { 'Content-Type': 'text/javascript; charset=utf-8', ...pluginFileType(abs) });
  }

  /**
   * Deliberately outside the Origin lock every write carries. That lock guards a
   * credential the browser attaches on its own, and a sign-in brings its own, so
   * forging one needs the very password it would be guessing. The origin that
   * lock expects is also hard-coded http, which would refuse every sign-in made
   * through an https tunnel. The content type still forces a cross-origin caller
   * into a preflight nobody answers.
   */
  async function handleLogin(req, res) {
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    // The limit is asked about only once the body is in hand, by the same call
    // that compares and counts; auth.attempt says what an await in between
    // would give away.
    let body;
    try {
      body = JSON.parse(await readBody(req, MAX_LOGIN_BYTES));
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request');
      sendText(res, 413, 'Too large');
      return req.resume();
    }
    if (typeof body?.password !== 'string') return sendText(res, 400, 'Expected { password }');

    const result = auth.attempt(req, body.password);
    if (result.retryAfter) {
      res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': String(result.retryAfter) });
      return res.end('Too many attempts');
    }
    if (!result.cookie) return sendText(res, 401, 'Wrong password');
    res.writeHead(204, { 'Set-Cookie': result.cookie, 'Cache-Control': 'no-store' });
    res.end();
  }

  /** The same content-type lock as a sign-in, and for the same reason no Origin. */
  async function handleLogout(req, res) {
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');
    req.resume();
    res.writeHead(204, { 'Set-Cookie': auth.logout(req), 'Cache-Control': 'no-store' });
    res.end();
  }

  const server = http.createServer(async (req, res) => {
    // Without it a browser may sniff a file from --serve-all into a script or a
    // page, whatever Content-Type said.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      if (!hostAllowed(req.headers.host, allowHosts)) {
        return sendText(res, 403, 'Forbidden host');
      }
      const url = new URL(req.url, 'http://localhost');
      const requested = decodeURIComponent(url.pathname);

      // The mount point is a url namespace and nothing more: it is taken off here,
      // before any routing, and every rule below sees the same pathname it would
      // see unmounted. It never reaches the filesystem, and the `path` query
      // parameter safeResolve vets is untouched by it.
      let pathname = requested;
      if (mount) {
        if (requested === mount) {
          // index.html reaches its two assets with relative urls, so the trailing
          // slash is the only spelling they resolve from under a mount point.
          // url.search is safe in a header: the url parser drops raw CR and LF,
          // and leaves an encoded one encoded.
          if (req.method === 'GET' || req.method === 'HEAD') {
            res.writeHead(302, { Location: `${mount}/${url.search}` });
            return res.end();
          }
          pathname = '/';
        } else if (requested.startsWith(`${mount}/`)) {
          pathname = requested.slice(mount.length);
        } else {
          return sendText(res, 404, 'Not found');
        }
      }

      if (auth && req.method === 'POST' && pathname === '/api/login') return await handleLogin(req, res);

      // Behind --password, a request without a session is shown the way to get one
      // and nothing else, writes included, so a write is refused here before its
      // Origin is ever looked at. The Host check above still comes first.
      if (auth && !auth.authenticated(req)) {
        if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '/index.html')) {
          // In place of the page asked for, not a redirect to another url, so the
          // ?path= and anchor the reader arrived with are still there once the
          // sign-in reloads it.
          return await serveStatic(res, path.join(PUBLIC_DIR, 'login.html'), 401, {
            'Content-Security-Policy': pageCsp('login.html', req, mount),
          });
        }
        return sendText(res, 401, 'Sign in required');
      }

      if (tokenAuth && !tokenAuth.authenticated(req)) {
        const candidate = url.searchParams.get('token');
        const isPage = (req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '/index.html');
        const cookie = isPage && candidate !== null ? tokenAuth.exchange(req, candidate) : null;
        if (cookie) {
          // Back to the same page without the token, so it never sits in the
          // address bar, in history, or in a Referer the document's links send.
          url.searchParams.delete('token');
          res.writeHead(302, {
            'Set-Cookie': cookie,
            Location: `${mount}${pathname}${url.search}`,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          });
          return res.end();
        }
        return sendText(res, 401, 'Open the link markdown-explorer printed when it started: it carries the access token.');
      }

      if (auth && req.method === 'POST' && pathname === '/api/logout') return await handleLogout(req, res);

      // The writes in the app: save, create, delete, folder, duplicate, rename,
      // move. Everything else is read-only.
      if (req.method === 'PUT') {
        if (pathname !== '/api/file') return sendText(res, 405, 'Method not allowed');
        const rel = url.searchParams.get('path');
        if (rel === null) return sendText(res, 400, 'Missing path');
        return await handleWrite(req, res, rel);
      }
      if (req.method === 'DELETE') {
        if (pathname !== '/api/file') return sendText(res, 405, 'Method not allowed');
        const rel = url.searchParams.get('path');
        if (rel === null) return sendText(res, 400, 'Missing path');
        return await handleDelete(req, res, rel);
      }
      if (req.method === 'POST') {
        if (pathname === '/api/file') {
          const rel = url.searchParams.get('path');
          if (rel === null) return sendText(res, 400, 'Missing path');
          return await handleCreate(req, res, rel);
        }
        if (pathname === '/api/folder') {
          const rel = url.searchParams.get('path');
          if (rel === null) return sendText(res, 400, 'Missing path');
          return await handleCreateFolder(req, res, rel);
        }
        if (pathname === '/api/duplicate') return await handleDuplicate(req, res);
        if (pathname === '/api/rename') return await handleRename(req, res);
        if (pathname === '/api/move') return await handleMove(req, res);
        if (pathname === '/api/shutdown') return handleShutdown(req, res);
        const pluginRoute = hasPlugins && PLUGIN_ROUTE_RE.exec(pathname);
        if (pluginRoute) return await handlePluginRoute(req, res, url, pluginRoute[1], pluginRoute[2]);
        return sendText(res, 405, 'Method not allowed');
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendText(res, 405, 'Method not allowed');
      }

      if (pathname === '/' || pathname === '/index.html') {
        return await serveStatic(res, path.join(PUBLIC_DIR, 'index.html'), 200, {
          'Content-Security-Policy': pageCsp('index.html', req, mount, hasPlugins),
        });
      }

      if (hasPlugins && req.method === 'GET') {
        const pluginRoute = PLUGIN_ROUTE_RE.exec(pathname);
        if (pluginRoute) return await handlePluginRoute(req, res, url, pluginRoute[1], pluginRoute[2]);
        const pluginFile = PLUGIN_FILE_RE.exec(pathname);
        if (pluginFile) return await handlePluginFile(res, pluginFile[1], pluginFile[2]);
      }

      if (pathname.startsWith('/static/')) {
        const rel = pathname.slice('/static/'.length);
        const abs = path.resolve(PUBLIC_DIR, rel);
        // PUBLIC_DIR is ours, but the path still arrives from the network.
        if (abs !== PUBLIC_DIR && !abs.startsWith(PUBLIC_DIR + path.sep)) {
          return sendText(res, 403, 'Forbidden');
        }
        return await serveStatic(res, abs);
      }

      if (pathname === '/api/tree') return await handleTree(req, res);

      if (pathname === '/api/search') return await handleSearch(res, url.searchParams.get('q') ?? '');

      if (pathname === '/api/config') return sendJson(res, 200, {
          readOnly,
          auth: auth !== null,
          title: title ?? null,
          appVersion: APP_VERSION,
          latestVersion: latestVersion(),
          shutdown: onShutdown !== null && !readOnly,
          plugins: plugins ? plugins.describe() : [],
          pluginArgs: plugins ? plugins.args : [],
        });

      if (pathname === '/api/file') {
        const rel = url.searchParams.get('path');
        if (rel === null) return sendText(res, 400, 'Missing path');
        return await handleFile(res, rel);
      }

      if (pathname === '/api/raw') {
        const rel = url.searchParams.get('path');
        if (rel === null) return sendText(res, 400, 'Missing path');
        return await handleRaw(res, rel);
      }

      if (pathname === '/api/events') return await handleEvents(req, res, url.searchParams.get('path'));

      if (pathname.startsWith('/files/')) {
        return await handleAsset(res, pathname.slice('/files/'.length));
      }

      sendText(res, 404, 'Not found');
    } catch (err) {
      if (err instanceof PathError) return sendText(res, 403, 'Forbidden');
      if (err instanceof URIError) return sendText(res, 400, 'Bad request');
      sendText(res, 500, 'Internal error');
    }
  });

  server.on('close', () => watcher.close());
  return server;
}

/** Listen on `port`, falling back to an ephemeral port if it is taken. */
// fallback: a taken port moves to a random one. Only for a port nobody asked
// for; a port the user named is a promise to whatever will connect to it.
export function listen(server, { port, host, fallback = false }) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      if (fallback && err.code === 'EADDRINUSE' && port !== 0) {
        server.removeListener('error', onError);
        server.listen(0, host, () => resolve(server.address()));
        return;
      }
      reject(err);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve(server.address());
    });
  });
}

export { toPosix };
