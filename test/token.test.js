import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { resolveRoot } from '../src/paths.js';
import { createApp, listen } from '../src/server.js';
import { clearTreeCache } from '../src/tree.js';

const TOKEN = 'tok_EN-0123456789abcdef';

async function start(opts = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-token-'));
  const root = await resolveRoot(tmp);
  await fs.writeFile(path.join(root, 'a.md'), '# a\n');
  clearTreeCache();
  const server = createApp({ root, token: TOKEN, ...opts });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  // http.request rather than fetch: fetch will not send an Origin of our choosing,
  // and a client that is not a browser can.
  const request = (method, p, headers = {}, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  const cookie = `mdx-token-${port}=${TOKEN}`;
  return { root, port, request, cookie, stop: () => new Promise((r) => server.close(r)) };
}

test('without the token cookie every request is refused, reads and the page included', async () => {
  const { request, stop } = await start();
  try {
    for (const p of ['/', '/index.html', '/api/tree', '/api/file?path=a.md', '/static/app.js', '/api/config']) {
      assert.equal((await request('GET', p)).status, 401, p);
    }
  } finally {
    await stop();
  }
});

test('a write with a forged Origin and content type but no token is refused and changes nothing', async () => {
  const { root, port, request, stop } = await start();
  try {
    const res = await request(
      'PUT',
      '/api/file?path=a.md',
      { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      JSON.stringify({ source: 'owned\n', version: 'x', eol: 'lf' }),
    );
    assert.equal(res.status, 401);
    assert.equal(await fs.readFile(path.join(root, 'a.md'), 'utf8'), '# a\n');
    const stop2 = await request('POST', '/api/shutdown', { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' }, '{}');
    assert.equal(stop2.status, 401);
  } finally {
    await stop();
  }
});

test('the page asked for with the right token sets the cookie and redirects to itself without it', async () => {
  const { request, port, stop } = await start();
  try {
    const res = await request('GET', `/?path=a.md&token=${TOKEN}`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/?path=a.md');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    const [setCookie] = res.headers['set-cookie'];
    assert.match(setCookie, new RegExp(`^mdx-token-${port}=${TOKEN};`));
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
  } finally {
    await stop();
  }
});

test('a wrong token, or the right one on anything but the page, gets no cookie', async () => {
  const { request, stop } = await start();
  try {
    const wrong = await request('GET', `/?token=${'x'.repeat(TOKEN.length)}`);
    assert.equal(wrong.status, 401);
    assert.equal(wrong.headers['set-cookie'], undefined);
    const api = await request('GET', `/api/tree?token=${TOKEN}`);
    assert.equal(api.status, 401);
    assert.equal(api.headers['set-cookie'], undefined);
  } finally {
    await stop();
  }
});

test('with the cookie the app works as without a token', async () => {
  const { request, cookie, stop } = await start();
  try {
    assert.equal((await request('GET', '/', { Cookie: cookie })).status, 200);
    assert.equal((await request('GET', '/api/tree', { Cookie: cookie })).status, 200);
    assert.equal((await request('GET', '/api/tree', { Cookie: cookie.replace(/.$/, 'z') })).status, 401);
  } finally {
    await stop();
  }
});

test('under a prefix the redirect stays inside the mount point', async () => {
  const { request, stop } = await start({ prefix: 'docs' });
  try {
    const res = await request('GET', `/docs/?token=${TOKEN}`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/docs/');
    assert.match(res.headers['set-cookie'][0], /Path=\/docs\//);
  } finally {
    await stop();
  }
});

test('a password replaces the token', async () => {
  const { request, stop } = await start({ password: 'a long passphrase' });
  try {
    const res = await request('GET', `/?token=${TOKEN}`);
    assert.equal(res.status, 401);
    assert.match(res.text, /password/i);
  } finally {
    await stop();
  }
});

test('a token with characters a cookie cannot carry is refused', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-token-'));
  assert.throws(() => createApp({ root: tmp, token: 'abc;def\r\nX-Evil: 1-long-enough' }));
});
