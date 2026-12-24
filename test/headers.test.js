import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveRoot } from '../src/paths.js';
import { createApp, listen } from '../src/server.js';
import { clearTreeCache } from '../src/tree.js';

const PUBLIC = new URL('../public/', import.meta.url);

async function inlineScriptHashes(file) {
  const html = await fs.readFile(new URL(file, PUBLIC), 'utf8');
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, body]) => `'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`,
  );
}

async function start(opts = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-headers-'));
  const root = await resolveRoot(tmp);
  await fs.writeFile(path.join(root, 'README.md'), '# Hello\n');
  await fs.writeFile(path.join(root, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  await fs.writeFile(path.join(root, 'doc.pdf'), '%PDF-1.4\n');
  await fs.writeFile(path.join(root, 'page.html'), '<script>1</script>');
  await fs.writeFile(path.join(root, 'notes.txt'), 'plain');
  await fs.writeFile(path.join(root, 'evil.js'), 'window.pwned = 1');
  await fs.symlink('evil.js', path.join(root, 'logo.png'));
  clearTreeCache();
  const server = createApp({ root, ...opts });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  const get = (p) => fetch(`http://127.0.0.1:${port}${p}`);
  return { get, stop: () => new Promise((r) => server.close(r)) };
}

const directives = (csp) => new Map(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));

test('every response carries nosniff, errors included', async () => {
  const { get, stop } = await start();
  try {
    for (const p of ['/', '/api/tree', '/files/pic.svg', '/nope', '/api/file?path=../x.md']) {
      const res = await get(p);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', p);
    }
  } finally {
    await stop();
  }
});

test('the page allows its own inline script by hash and no other inline script', async () => {
  const { get, stop } = await start();
  try {
    const csp = directives((await get('/')).headers.get('content-security-policy'));
    const scripts = csp.get('script-src');
    for (const hash of await inlineScriptHashes('index.html')) assert.ok(scripts.includes(hash), hash);
    assert.ok(!scripts.includes("'unsafe-inline'"));
    assert.ok(!scripts.includes("'unsafe-eval'"));
    // 'self' would trust /files too, which an iframe srcdoc can load a script from.
    assert.ok(!scripts.includes("'self'"));
    assert.ok(scripts.some((s) => /^http:\/\/127\.0\.0\.1:\d+\/static\/$/.test(s)), scripts.join(' '));
    assert.deepEqual(csp.get('frame-src'), ["'none'"]);
    assert.deepEqual(csp.get('object-src'), ["'none'"]);
    assert.deepEqual(csp.get('frame-ancestors'), ["'none'"]);
    assert.deepEqual(csp.get('connect-src'), ["'self'"]);
  } finally {
    await stop();
  }
});

test('under --prefix the script source names the mounted static folder', async () => {
  const { get, stop } = await start({ prefix: 'docs' });
  try {
    const scripts = directives((await get('/docs/')).headers.get('content-security-policy')).get('script-src');
    assert.ok(scripts.some((s) => /^http:\/\/127\.0\.0\.1:\d+\/docs\/static\/$/.test(s)), scripts.join(' '));
  } finally {
    await stop();
  }
});

test('the sign-in page carries a policy that allows both of its inline scripts', async () => {
  const { get, stop } = await start({ password: 'a long enough passphrase' });
  try {
    const res = await get('/');
    assert.equal(res.status, 401);
    const scripts = directives(res.headers.get('content-security-policy')).get('script-src');
    const hashes = await inlineScriptHashes('login.html');
    assert.equal(hashes.length, 2);
    for (const hash of hashes) assert.ok(scripts.includes(hash), hash);
    assert.ok(!scripts.includes("'unsafe-inline'"));
  } finally {
    await stop();
  }
});

test('an svg under /files renders inline but sandboxed', async () => {
  const { get, stop } = await start();
  try {
    const res = await get('/files/pic.svg');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), 'sandbox');
    assert.equal(res.headers.get('content-disposition'), null);
  } finally {
    await stop();
  }
});

test('a pdf under /files is not sandboxed, so the browser can still show it', async () => {
  const { get, stop } = await start({ serveAll: true });
  try {
    const res = await get('/files/doc.pdf');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), null);
    assert.equal(res.headers.get('content-disposition'), null);
  } finally {
    await stop();
  }
});

test('under --serve-all an html file is a sandboxed download and a txt file stays inline', async () => {
  const { get, stop } = await start({ serveAll: true });
  try {
    const html = await get('/files/page.html');
    assert.equal(html.status, 200);
    assert.equal(html.headers.get('content-security-policy'), 'sandbox');
    assert.equal(html.headers.get('content-disposition'), "attachment; filename*=UTF-8''page.html");

    const txt = await get('/files/notes.txt');
    assert.equal(txt.headers.get('content-security-policy'), 'sandbox');
    assert.equal(txt.headers.get('content-disposition'), null);
  } finally {
    await stop();
  }
});

test('an image name that is a symlink to a script is refused without --serve-all', async () => {
  const { get, stop } = await start();
  try {
    const res = await get('/files/logo.png');
    assert.equal(res.status, 403);
  } finally {
    await stop();
  }
});

test('under --serve-all a script is sent as octet-stream, which no script tag will run', async () => {
  const { get, stop } = await start({ serveAll: true });
  try {
    const res = await get('/files/evil.js');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    await stop();
  }
});
