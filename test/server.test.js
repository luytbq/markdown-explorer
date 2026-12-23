import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { resolveRoot } from '../src/paths.js';
import { createApp, listen, normalizePrefix } from '../src/server.js';
import { clearTreeCache } from '../src/tree.js';

/**
 * fetch() treats Host as a forbidden header and drops it silently, so a Host
 * check tested through fetch is always green and never exercised. Go raw.
 */
function rawGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method: 'GET', headers },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function fixture() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-server-'));
  const root = await resolveRoot(tmp);
  await fs.mkdir(path.join(root, 'docs', 'img'), { recursive: true });
  await fs.writeFile(path.join(root, 'README.md'), '# Hello\n\n## Café\n');
  await fs.writeFile(path.join(root, 'docs', 'guide.md'), '# Guide\n');
  await fs.writeFile(path.join(root, 'notes.txt'), 'plain');
  await fs.writeFile(path.join(root, '.env'), 'SECRET=hunter2');
  await fs.writeFile(path.join(root, 'docs', 'img', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return root;
}

async function start(root, opts = {}) {
  clearTreeCache();
  const server = createApp({ root, ...opts });
  const address = await listen(server, { port: 0, host: '127.0.0.1' });
  // Carries the mount point, so a test reaches `${base}/api/tree` either way.
  const base = `http://127.0.0.1:${address.port}${normalizePrefix(opts.prefix)}`;
  const stop = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
  return { base, port: address.port, stop };
}

test('server', async (t) => {
  const root = await fixture();
  const { base, port, stop } = await start(root);
  t.after(async () => {
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  await t.test('serves the tree with an etag, then a 304', async () => {
    const first = await fetch(`${base}/api/tree`);
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag);

    const tree = await first.json();
    assert.deepEqual(tree.children.map((n) => n.name), ['docs', 'README.md']);

    const second = await fetch(`${base}/api/tree`, { headers: { 'If-None-Match': etag } });
    assert.equal(second.status, 304);
  });

  await t.test('renders a markdown file', async () => {
    const res = await fetch(`${base}/api/file?path=README.md`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.title, 'Hello');
    assert.deepEqual(body.headings.map((h) => h.id), ['hello', 'café']);
    assert.match(body.html, /<h2 id="café"[ >]/);
  });

  await t.test('404 for a missing file, 400 for a non-markdown one', async () => {
    assert.equal((await fetch(`${base}/api/file?path=nope.md`)).status, 404);
    assert.equal((await fetch(`${base}/api/file?path=notes.txt`)).status, 400);
    assert.equal((await fetch(`${base}/api/file`)).status, 400);
  });

  // 403 not 400: the guard runs before the "is it markdown" rule, so an escape
  // is reported as an escape even when it does not look like a document.
  await t.test('rejects path traversal', async () => {
    assert.equal((await fetch(`${base}/api/file?path=../../../etc/passwd`)).status, 403);
    assert.equal((await fetch(`${base}/api/file?path=..%2f..%2f..%2fetc%2fpasswd`)).status, 403);
    assert.equal((await fetch(`${base}/api/file?path=/etc/passwd`)).status, 403);
    assert.equal((await fetch(`${base}/api/file?path=../outside.md`)).status, 403);
  });

  await t.test('rejects a symlink escaping root', async (st) => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-out-'));
    await fs.writeFile(path.join(outside, 'secret.md'), '# leak');
    st.after(() => fs.rm(outside, { recursive: true, force: true }));

    try {
      await fs.symlink(path.join(outside, 'secret.md'), path.join(root, 'escape.md'));
    } catch (err) {
      if (err.code === 'EPERM') return st.skip('symlinks need privileges here');
      throw err;
    }
    assert.equal((await fetch(`${base}/api/file?path=escape.md`)).status, 403);
    await fs.rm(path.join(root, 'escape.md'));
  });

  await t.test('rejects an unexpected Host header', async () => {
    assert.equal(await rawGet(port, '/api/tree', { Host: 'evil.com' }), 403);
    assert.equal(await rawGet(port, '/api/tree', { Host: 'attacker.test:4321' }), 403);
    // And the loopback names still work.
    assert.equal(await rawGet(port, '/api/tree', { Host: `localhost:${port}` }), 200);
    assert.equal(await rawGet(port, '/api/tree', { Host: `127.0.0.1:${port}` }), 200);
  });

  await t.test('serves images through /files', async () => {
    const res = await fetch(`${base}/files/docs/img/a.png`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
  });

  await t.test('refuses non-images through /files by default', async () => {
    assert.equal((await fetch(`${base}/files/.env`)).status, 403);
    assert.equal((await fetch(`${base}/files/notes.txt`)).status, 403);
  });

  await t.test('refuses traversal through /files', async () => {
    assert.equal((await fetch(`${base}/files/%2e%2e%2fpackage.json`)).status, 403);
  });

  await t.test('refuses non-GET methods', async () => {
    assert.equal((await fetch(`${base}/api/tree`, { method: 'POST' })).status, 405);
  });
});

test('server with --allow-host', async (t) => {
  const root = await fixture();
  const { port, stop } = await start(root, { allowHosts: ['dev.local'] });
  t.after(async () => {
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  assert.equal(await rawGet(port, '/api/tree', { Host: 'dev.local' }), 200);
  assert.equal(await rawGet(port, '/api/tree', { Host: 'dev.local:8080' }), 200);
  assert.equal(await rawGet(port, '/api/tree', { Host: 'other.local' }), 403);
});

test('server with --serve-all', async (t) => {
  const root = await fixture();
  const { base, stop } = await start(root, { serveAll: true });
  t.after(async () => {
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  assert.equal((await fetch(`${base}/files/.env`)).status, 200);
  // Opening the allowlist must not open the root.
  assert.equal((await fetch(`${base}/files/%2e%2e%2fpackage.json`)).status, 403);
});

test('server with --prefix', async (t) => {
  const root = await fixture();
  const { base, stop } = await start(root, { prefix: 'docs-site' });
  t.after(async () => {
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  await t.test('every route moves under the mount point', async () => {
    assert.equal((await fetch(`${base}/api/tree`)).status, 200);
    assert.equal((await fetch(`${base}/api/config`)).status, 200);
    assert.equal((await fetch(`${base}/api/file?path=README.md`)).status, 200);
    assert.equal((await fetch(`${base}/files/docs/img/a.png`)).status, 200);
    assert.equal((await fetch(`${base}/static/app.js`)).status, 200);
    assert.equal((await fetch(`${base}/`)).status, 200);
  });

  await t.test('and nothing is left outside it', async () => {
    const origin = base.slice(0, base.lastIndexOf('/'));
    assert.equal((await fetch(`${origin}/api/tree`)).status, 404);
    assert.equal((await fetch(`${origin}/static/app.js`)).status, 404);
    assert.equal((await fetch(`${origin}/`)).status, 404);
    // A sibling whose name merely starts with the mount point is not it. Note
    // this one cannot fail on the separator alone: every route below the strip
    // begins with a slash, so a strip that forgot the separator lands on
    // '-other/api/tree' and 404s anyway. It pins the refusal, not the separator.
    assert.equal((await fetch(`${origin}/docs-site-other/api/tree`)).status, 404);
  });

  await t.test('the bare mount point redirects to its trailing slash', async () => {
    // index.html reaches style.css and app.js relatively, and from /docs-site
    // those would resolve to /static/*, outside the mount.
    const res = await fetch(base, { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/docs-site/');

    const withQuery = await fetch(`${base}?path=README.md`, { redirect: 'manual' });
    assert.equal(withQuery.headers.get('location'), '/docs-site/?path=README.md');
  });

  await t.test('a write to the bare mount point is a 405, not a redirect', async () => {
    const res = await fetch(base, {
      method: 'PUT',
      headers: { Origin: new URL(base).origin, 'Content-Type': 'application/json' },
      body: '{}',
      redirect: 'manual',
    });
    assert.equal(res.status, 405);
  });

  await t.test('stripping the mount point does not reach past the path guard', async () => {
    // The escape must still be a 403 from safeResolve, never a 404 that could
    // report on what does and does not exist outside the root.
    assert.equal((await fetch(`${base}/api/file?path=../package.json`)).status, 403);
    assert.equal((await fetch(`${base}/files/%2e%2e%2fpackage.json`)).status, 403);
  });

  await t.test('rendered asset urls carry the mount point', async () => {
    await fs.writeFile(path.join(root, 'docs', 'pic.md'), '![a](img/a.png)\n\n[t](../notes.txt)\n');
    const { html } = await (await fetch(`${base}/api/file?path=docs/pic.md`)).json();
    assert.match(html, /src="\/docs-site\/files\/docs\/img\/a\.png"/);
    assert.match(html, /href="\/docs-site\/files\/notes\.txt"/);
  });

  await t.test('an encoded mount point still matches', async () => {
    // The router compares the decoded pathname, as every other rule here does.
    const origin = base.slice(0, base.lastIndexOf('/'));
    assert.equal((await fetch(`${origin}/docs%2Dsite/api/tree`)).status, 200);
  });
});

test('normalizePrefix', async (t) => {
  await t.test('normalises to a leading slash and no trailing one', () => {
    assert.equal(normalizePrefix('docs'), '/docs');
    assert.equal(normalizePrefix('/docs'), '/docs');
    assert.equal(normalizePrefix('/docs/'), '/docs');
    assert.equal(normalizePrefix('///docs///'), '/docs');
    assert.equal(normalizePrefix('a/b/c'), '/a/b/c');
    // Idempotent, because the cli normalises and then createApp normalises again.
    assert.equal(normalizePrefix(normalizePrefix('docs/')), '/docs');
  });

  await t.test('an empty mount point is no mount point', () => {
    assert.equal(normalizePrefix(undefined), '');
    assert.equal(normalizePrefix(''), '');
    assert.equal(normalizePrefix('/'), '');
  });

  await t.test('refuses anything that would need escaping, or reads as a traversal', () => {
    for (const bad of ['a b', 'a?b', 'a#b', 'a%2fb', '..', '.', 'a/../b', 'tài-liệu', 'a\\b']) {
      assert.throws(() => normalizePrefix(bad), /Invalid --prefix/, `should refuse ${bad}`);
    }
  });
});

test('live reload survives three consecutive atomic saves', async (t) => {
  const root = await fixture();
  const { base, stop } = await start(root);
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  const res = await fetch(`${base}/api/events?path=README.md`, { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events = [];

  const pump = (async () => {
    let buffer = '';
    while (events.length < 3) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (const line of buffer.split('\n')) {
        if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
      }
      buffer = '';
    }
  })();

  // Exactly how vim and VS Code save: write a temp file, rename over the target.
  const target = path.join(root, 'README.md');
  for (let i = 1; i <= 3; i++) {
    await new Promise((r) => setTimeout(r, 150));
    const tmp = path.join(root, `.README.md.${i}.tmp`);
    await fs.writeFile(tmp, `# Hello\n\n## Café ${i}\n`);
    await fs.rename(tmp, target);
  }

  await Promise.race([pump, new Promise((r) => setTimeout(r, 4000))]);

  assert.equal(events.length, 3, `expected 3 change events, got ${events.length}`);
  assert.ok(events.every((e) => e.type === 'file-changed' && e.path === 'README.md'));

  // The version is what an open editor compares against to know whether the save
  // it is hearing about was its own. A constant, or a stale one, would make every
  // save look like someone else's.
  assert.ok(events.every((e) => /^[0-9a-f]{64}$/.test(e.version)));
  assert.equal(new Set(events.map((e) => e.version)).size, 3, 'each save has its own version');
});

test('subscribing to an already-missing file reports it immediately', async (t) => {
  const root = await fixture();
  const { base, stop } = await start(root);
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  // No watch event can ever fire for a deletion that already happened.
  const res = await fetch(`${base}/api/events?path=docs/never.md`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  const deadline = Date.now() + 3000;
  let seen = null;
  while (!seen && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    for (const line of decoder.decode(value, { stream: true }).split('\n')) {
      if (line.startsWith('data: ')) seen = JSON.parse(line.slice(6));
    }
  }
  assert.deepEqual(seen, { type: 'file-deleted', path: 'docs/never.md', version: null });
});

test('deleting the open file emits file-deleted', async (t) => {
  const root = await fixture();
  const { base, stop } = await start(root);
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  const res = await fetch(`${base}/api/events?path=docs/guide.md`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  setTimeout(() => fs.rm(path.join(root, 'docs', 'guide.md')), 150);

  const deadline = Date.now() + 4000;
  let seen = null;
  while (!seen && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    for (const line of decoder.decode(value, { stream: true }).split('\n')) {
      if (line.startsWith('data: ')) seen = JSON.parse(line.slice(6));
    }
  }
  assert.deepEqual(seen, { type: 'file-deleted', path: 'docs/guide.md', version: null });
});

test('listen moves off a taken port only when told it may', async (t) => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address();
  const servers = [];
  t.after(async () => {
    for (const s of servers) if (s.listening) await new Promise((r) => s.close(r));
    await new Promise((r) => blocker.close(r));
  });

  const strict = http.createServer();
  servers.push(strict);
  await assert.rejects(listen(strict, { port, host: '127.0.0.1' }), { code: 'EADDRINUSE' });

  const lenient = http.createServer();
  servers.push(lenient);
  const address = await listen(lenient, { port, host: '127.0.0.1', fallback: true });
  assert.notEqual(address.port, port);
});

test('/api/config asks latestVersion on every request rather than once at startup', async (t) => {
  const root = await fixture();
  let latest = null;
  const { base, stop } = await start(root, { latestVersion: () => latest });
  t.after(async () => {
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  assert.equal((await (await fetch(`${base}/api/config`)).json()).latestVersion, null);
  latest = '9.9.9';
  assert.equal((await (await fetch(`${base}/api/config`)).json()).latestVersion, '9.9.9');
});

test('/api/config carries --title, and null without it', async (t) => {
  const root = await fixture();
  const titled = await start(root, { title: 'Team docs' });
  const plain = await start(root);
  t.after(async () => {
    await titled.stop();
    await plain.stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  assert.equal((await (await fetch(`${titled.base}/api/config`)).json()).title, 'Team docs');
  assert.equal((await (await fetch(`${plain.base}/api/config`)).json()).title, null);
});
