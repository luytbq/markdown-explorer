import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { resolveRoot } from '../src/paths.js';
import { createApp, listen } from '../src/server.js';

/** fetch() drops Origin silently, so the lock is only exercised through http.request. */
function post(port, { headers = {}, body = '{}' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/shutdown',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: `http://127.0.0.1:${port}`,
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function start(t, opts) {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-shutdown-')));
  const calls = [];
  const server = createApp({ root, onShutdown: () => calls.push('stop'), ...opts });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { port, calls };
}

const config = async (port) => (await fetch(`http://127.0.0.1:${port}/api/config`)).json();

test('POST /api/shutdown answers 200 and then calls onShutdown', async (t) => {
  const { port, calls } = await start(t);
  assert.equal((await config(port)).shutdown, true);
  assert.equal(await post(port), 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['stop']);
});

test('shutdown refuses a request with a foreign Origin or none', async (t) => {
  const { port, calls } = await start(t);
  assert.equal(await post(port, { headers: { Origin: 'http://evil.example' } }), 403);
  const req = http.request({ host: '127.0.0.1', port, path: '/api/shutdown', method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const status = await new Promise((resolve) => {
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.end('{}');
  });
  assert.equal(status, 403);
  assert.deepEqual(calls, []);
});

test('shutdown refuses a body that is not json', async (t) => {
  const { port, calls } = await start(t);
  assert.equal(await post(port, { headers: { 'Content-Type': 'text/plain' } }), 415);
  assert.deepEqual(calls, []);
});

test('shutdown is refused under --read-only, and config says so', async (t) => {
  const { port, calls } = await start(t, { readOnly: true });
  assert.equal((await config(port)).shutdown, false);
  assert.equal(await post(port), 403);
  assert.deepEqual(calls, []);
});

test('shutdown is a 404 when nobody owns the process', async (t) => {
  const { port } = await start(t, { onShutdown: null });
  assert.equal((await config(port)).shutdown, false);
  assert.equal(await post(port), 404);
});
