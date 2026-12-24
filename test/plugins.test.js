import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { resolveRoot } from '../src/paths.js';
import { PluginLoadError, loadPlugins, parsePluginOpts, privateGroupOf, satisfiesRange, validateManifest } from '../src/plugins.js';
import { APP_VERSION, createApp, listen } from '../src/server.js';
import { clearTreeCache } from '../src/tree.js';

const posix = process.platform !== 'win32';

const MANIFEST = { name: 'demo', version: '1.0.0', apiVersion: 1 };

/** A plugin folder outside any served root, owner-only writable, with these files. */
async function makePlugin(files = {}, manifest = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-plugin-'));
  await fs.writeFile(path.join(dir, 'mdv-plugin.json'), JSON.stringify({ ...MANIFEST, ...manifest }));
  for (const [name, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), body);
  }
  if (posix) await chmodTree(dir);
  return dir;
}

async function chmodTree(dir) {
  await fs.chmod(dir, 0o755);
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) await chmodTree(abs);
    else await fs.chmod(abs, 0o644);
  }
}

async function makeRoot() {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-root-')));
  await fs.writeFile(path.join(root, 'a.md'), '# a\n');
  return root;
}

const load = (dirs, opts) => loadPlugins(dirs.map((dir) => ({ dir })), { appVersion: APP_VERSION, stderr: () => {}, ...opts });

/** A server with plugins; http.request so a test can set Origin, which fetch drops. */
async function start(files, { manifest = {}, app = {}, plugin = {} } = {}) {
  const dir = await makePlugin(files, manifest);
  const root = await makeRoot();
  const lines = [];
  const host = await load([dir], { root, notify: (line) => lines.push(line), ...plugin });
  clearTreeCache();
  const server = createApp({ root, plugins: host, ...app });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  const origin = `http://127.0.0.1:${port}`;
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
  const post = (p, body, headers = {}) =>
    request('POST', p, { Origin: origin, 'Content-Type': 'application/json', ...headers }, body);
  const stop = async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await host.deactivate();
  };
  return { dir, root, port, origin, request, post, lines, host, stop };
}

const SERVER = `
export async function activate(api) {
  api.subscriptions.push(
    api.routes.register({ method: 'POST', path: 'echo', handler: ({ body, query }) => ({ body, query }) }),
    api.routes.register({ method: 'POST', path: 'ping', writes: false, handler: () => ({ pong: true }) }),
    api.routes.register({ method: 'POST', path: 'nothing', handler: () => undefined }),
    api.routes.register({ method: 'POST', path: 'teapot', handler: () => { throw Object.assign(new Error('short and stout'), { status: 418 }); } }),
    api.routes.register({ method: 'POST', path: 'boom', handler: () => { throw new Error('secret detail'); } }),
    api.routes.register({ method: 'POST', path: 'notify', handler: ({ body }) => { api.host.notify('said', body); } }),
    api.routes.register({ method: 'POST', path: 'emit', handler: ({ body }) => { api.events.emit(body.type, body.data, { retain: body.retain }); } }),
    api.routes.register({ method: 'GET', path: 'state', handler: () => ({ options: api.options, readOnly: api.mdv.readOnly }) }),
  );
  globalThis.__mdvDemoApi = api;
}
export async function deactivate() { globalThis.__mdvDemoDeactivated = true; }
`;

// Manifest -----------------------------------------------------------------

test('a version range is one or two clauses of >= and <', () => {
  assert.equal(satisfiesRange('0.2.0', '>=0.2.0'), true);
  assert.equal(satisfiesRange('0.1.9', '>=0.2.0'), false);
  assert.equal(satisfiesRange('1.0.0', '>=0.2.0 <1.0.0'), false);
  assert.equal(satisfiesRange('0.10.0', '>=0.9.0'), true);
  assert.equal(satisfiesRange('0.2.0', '^0.2.0'), null);
  assert.equal(satisfiesRange('0.2.0', '>=0.1.0 <1.0.0 <2.0.0'), null);
});

test('a manifest is refused for a bad name, a reserved name, an unknown apiVersion or an unmet mdv range', () => {
  const check = (raw) => () => validateManifest(raw, { appVersion: '0.5.0' });
  assert.throws(check({ ...MANIFEST, name: 'Bad Name' }), /name must match/);
  assert.throws(check({ ...MANIFEST, name: 'mdv' }), /reserved/);
  assert.throws(check({ ...MANIFEST, apiVersion: 2 }), /apiVersion 2 is not supported/);
  assert.throws(check({ ...MANIFEST, mdv: '>=1.0.0' }), /needs mdv >=1.0.0, this is 0.5.0/);
  assert.throws(check({ ...MANIFEST, mdv: '~1' }), /malformed/);
  assert.throws(check({ ...MANIFEST, version: '1.0' }), /version must be X.Y.Z/);
  assert.throws(check({ ...MANIFEST, server: './server.ts' }), /\.js or \.mjs/);
  assert.throws(check({ ...MANIFEST, exposure: 'public' }), /exposure/);
});

test('a view or command id must carry the plugin name, and appear once', () => {
  const check = (contributes) => () => validateManifest({ ...MANIFEST, contributes }, { appVersion: '0.5.0' });
  assert.throws(check({ views: [{ id: 'other.view', container: 'dock', title: 'T' }] }), /must be "demo\." followed/);
  assert.throws(check({ commands: [{ id: 'demo', title: 'T' }] }), /must be "demo\." followed/);
  assert.throws(
    check({ views: [{ id: 'demo.x', container: 'dock', title: 'T' }], commands: [{ id: 'demo.x', title: 'T' }] }),
    /declared twice/,
  );
  assert.throws(check({ views: [{ id: 'demo.x', container: 'dock', title: '' }] }), /title/);
});

test('unknown keys, contributions and containers are warnings, so a plugin for a later mdv still loads', () => {
  const warnings = [];
  const manifest = validateManifest(
    {
      ...MANIFEST,
      future: true,
      contributes: { views: [{ id: 'demo.side', container: 'right-pane', title: 'Side' }], menus: [] },
    },
    { appVersion: '0.5.0', warn: (w) => warnings.push(w) },
  );
  assert.equal(manifest.contributes.views[0].container, 'right-pane');
  assert.equal(warnings.length, 3);
  assert.match(warnings.join('\n'), /unknown manifest key "future"/);
  assert.match(warnings.join('\n'), /unknown contribution "menus"/);
  assert.match(warnings.join('\n'), /container "right-pane" is not available/);
});

test('--plugin-opt splits into plugin, key and value, and refuses anything else', () => {
  assert.deepEqual(parsePluginOpts(['claude.status=/a/b=c', 'claude.x=', 'hello.greeting=Chào bạn']), {
    claude: { status: '/a/b=c', x: '' },
    hello: { greeting: 'Chào bạn' },
  });
  assert.throws(() => parsePluginOpts(['claude']), /expected <plugin>\.<key>=<value>/);
  assert.throws(() => parsePluginOpts(['Claude.status=x']), /expected/);
});

// Loading ------------------------------------------------------------------

test('a private group is the user alone: same id as the uid, same name, no other member, nobody else primary in it', () => {
  const passwd = 'root:x:0:0::/root:/bin/sh\nme:x:1000:1000::/home/me:/bin/sh\nyou:x:1001:1001::/home/you:/bin/sh\n';
  assert.equal(privateGroupOf({ uid: 1000, gid: 1000, passwd, group: 'me:x:1000:\n' }), 1000);
  assert.equal(privateGroupOf({ uid: 1000, gid: 1000, passwd, group: 'me:x:1000:me\n' }), 1000);
  assert.equal(privateGroupOf({ uid: 1000, gid: 1000, passwd, group: 'me:x:1000:me,you\n' }), null, 'another member');
  assert.equal(privateGroupOf({ uid: 1000, gid: 100, passwd, group: 'users:x:100:\n' }), null, 'a shared primary group');
  assert.equal(privateGroupOf({ uid: 1000, gid: 1000, passwd, group: 'staff:x:1000:\n' }), null, 'another name');
  const shared = `${passwd}them:x:1002:1000::/home/them:/bin/sh\n`;
  assert.equal(privateGroupOf({ uid: 1000, gid: 1000, passwd: shared, group: 'me:x:1000:\n' }), null, 'someone else primary in it');
  assert.equal(privateGroupOf({ uid: 1000, gid: 1000, passwd, group: '' }), null, 'no group entry: nothing is trusted');
});

test('a plugin loads, activates before the server exists, and gets its options', async () => {
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' }, plugin: { options: { demo: { color: 'red' } } } });
  try {
    const res = await app.request('GET', '/api/plugin/demo/state');
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.text), { options: { color: 'red' }, readOnly: false });
  } finally {
    await app.stop();
  }
});

test('loading refuses two plugins of one name, a folder inside the root and a root inside the folder', async () => {
  const root = await makeRoot();
  const a = await makePlugin();
  const b = await makePlugin();
  await assert.rejects(load([a, b], { root }), /plugin demo: two --plugin folders share this name/);

  const inside = path.join(root, 'plugin');
  await fs.cp(a, inside, { recursive: true });
  await assert.rejects(load([inside], { root }), /must not contain each other/);

  const outer = await makePlugin();
  const nestedRoot = path.join(outer, 'docs');
  await fs.mkdir(nestedRoot);
  await assert.rejects(load([outer], { root: nestedRoot }), /must not contain each other/);
});

test('a plugin option for a plugin that was not loaded is refused', async () => {
  const root = await makeRoot();
  await assert.rejects(load([await makePlugin()], { root, options: { other: { a: '1' } } }), /plugin other: --plugin-opt names a plugin/);
});

test('activate that throws or hangs refuses the start, naming the plugin', async () => {
  const root = await makeRoot();
  const throws = await makePlugin({ 's.js': 'export async function activate() { throw new Error("no config"); }' }, { server: './s.js' });
  await assert.rejects(load([throws], { root }), (err) => err instanceof PluginLoadError && /plugin demo: activate failed: no config/.test(err.message));
  const hangs = await makePlugin({ 's.js': 'export function activate() { return new Promise(() => {}); }' }, { server: './s.js' });
  await assert.rejects(load([hangs], { root, activateMs: 50 }), /activate failed: activate took longer/);
  const none = await makePlugin({ 's.js': 'export const x = 1;' }, { server: './s.js' });
  await assert.rejects(load([none], { root }), /does not export activate/);
});

test('a module path that leaves the plugin folder is refused', async () => {
  const root = await makeRoot();
  const dir = await makePlugin({}, { server: '../elsewhere.js' });
  await assert.rejects(load([dir], { root }), /server must stay inside the plugin folder/);
});

test('exposure local refuses a server that is not loopback-only; network needs a password off loopback', async () => {
  const root = await makeRoot();
  const local = await makePlugin();
  await assert.rejects(load([local], { root, host: '0.0.0.0' }), /exposure is local/);
  await assert.rejects(load([local], { root, allowHosts: ['docs.example'] }), /exposure is local/);
  const network = await makePlugin({}, { exposure: 'network' });
  await assert.rejects(load([network], { root, host: '0.0.0.0' }), /exposure is network: start mdv with --password/);
  await load([network], { root, host: '0.0.0.0', password: 'a long passphrase' });
});

test('a payload route only registers on a loopback server without --allow-host, whatever the exposure says', async () => {
  const root = await makeRoot();
  const server = `export async function activate(api) { api.routes.register({ method: 'POST', path: 'prompt', payload: true, handler: () => ({}) }); }`;
  const dir = await makePlugin({ 's.js': server }, { server: './s.js', exposure: 'network' });
  await assert.rejects(load([dir], { root, allowHosts: ['docs.example'], password: 'a long passphrase' }), /carries a payload/);
  await load([dir], { root });
});

test('registering a route twice, or emitting an mdv. event, throws', async () => {
  const root = await makeRoot();
  const twice = `export async function activate(api) {
    api.routes.register({ method: 'GET', path: 'a', handler: () => 1 });
    api.routes.register({ method: 'GET', path: 'a', handler: () => 2 });
  }`;
  await assert.rejects(load([await makePlugin({ 's.js': twice }, { server: './s.js' })], { root }), /already registered/);
  const reserved = `export async function activate(api) { api.events.emit('mdv.status', {}); }`;
  await assert.rejects(load([await makePlugin({ 's.js': reserved }, { server: './s.js' })], { root }), /reserved/);
});

test('files another user could change are refused: writable by others, symlinked, or in a writable folder', { skip: !posix }, async () => {
  const root = await makeRoot();
  const loose = await makePlugin({ 's.js': 'export async function activate() {}' }, { server: './s.js' });
  await fs.chmod(path.join(loose, 's.js'), 0o666);
  await assert.rejects(load([loose], { root }), /s\.js is writable by other users/);

  const linked = await makePlugin();
  await fs.symlink('/etc/hostname', path.join(linked, 'link.js'));
  await assert.rejects(load([linked], { root }), /is a symlink/);

  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'mdx-parent-'));
  const nested = path.join(parent, 'plugin');
  await fs.cp(await makePlugin(), nested, { recursive: true });
  await chmodTree(nested);
  await fs.chmod(parent, 0o777);
  await assert.rejects(load([nested], { root }), /writable by other users/);
  await fs.chmod(parent, 0o755);
  await load([nested], { root });
});

// Routes -------------------------------------------------------------------

test('a plugin POST wears the write locks: Origin, content type, then the body', async () => {
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' } });
  try {
    assert.equal((await app.request('POST', '/api/plugin/demo/echo', { 'Content-Type': 'application/json' }, '{}')).status, 403);
    assert.equal(
      (await app.request('POST', '/api/plugin/demo/echo', { Origin: 'http://evil.example', 'Content-Type': 'application/json' }, '{}')).status,
      403,
    );
    assert.equal((await app.post('/api/plugin/demo/echo', 'a=1', { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415);
    assert.equal((await app.post('/api/plugin/demo/echo', JSON.stringify({ big: 'x'.repeat(70 * 1024) }))).status, 413);
  } finally {
    await app.stop();
  }
});

test('the handler gets a plain object body and the last value of each query key', async () => {
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' } });
  try {
    const empty = await app.post('/api/plugin/demo/echo?x=1&x=2&y=3', '');
    assert.equal(empty.status, 200);
    assert.deepEqual(JSON.parse(empty.text), { body: {}, query: { x: '2', y: '3' } });
    assert.deepEqual(JSON.parse((await app.post('/api/plugin/demo/echo', '{"a":[1]}')).text).body, { a: [1] });
    for (const bad of ['null', '[1]', '3', '"s"', '{oops']) {
      assert.equal((await app.post('/api/plugin/demo/echo', bad)).status, 400, bad);
    }
  } finally {
    await app.stop();
  }
});

test('undefined is a 204, a status error keeps its status, anything else is a 500 that shows no detail', async () => {
  const lines = [];
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' }, plugin: { stderr: (l) => lines.push(l) } });
  try {
    assert.equal((await app.post('/api/plugin/demo/nothing', '{}')).status, 204);
    const teapot = await app.post('/api/plugin/demo/teapot', '{}');
    assert.equal(teapot.status, 418);
    assert.deepEqual(JSON.parse(teapot.text), { error: 'short and stout' });
    const boom = await app.post('/api/plugin/demo/boom', '{}');
    assert.equal(boom.status, 500);
    assert.deepEqual(JSON.parse(boom.text), { error: 'Plugin error' });
    assert.doesNotMatch(boom.text, /secret|at /);
    assert.match(lines.join(''), /plugin demo: error: route POST boom: Error: secret detail/);
  } finally {
    await app.stop();
  }
});

test('an unknown route is a 404, a known path with the other method a 405, and a disposed route a 404', async () => {
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' } });
  try {
    assert.equal((await app.post('/api/plugin/demo/missing', '{}')).status, 404);
    assert.equal((await app.post('/api/plugin/other/echo', '{}')).status, 404);
    assert.equal((await app.request('GET', '/api/plugin/demo/echo')).status, 405);
    for (const sub of globalThis.__mdvDemoApi.subscriptions) sub.dispose();
    assert.equal((await app.post('/api/plugin/demo/ping', '{}')).status, 404);
  } finally {
    await app.stop();
  }
});

test('under --read-only a plugin POST is refused unless it declares writes: false', async () => {
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' }, app: { readOnly: true }, plugin: { readOnly: true } });
  try {
    assert.equal((await app.post('/api/plugin/demo/echo', '{}')).status, 403);
    const ping = await app.post('/api/plugin/demo/ping', '{}');
    assert.equal(ping.status, 200);
    assert.deepEqual(JSON.parse(ping.text), { pong: true });
  } finally {
    await app.stop();
  }
});

test('a plugin route sits behind the token like everything else', async () => {
  const token = 'plugin-test-token-0123456789';
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' }, app: { token } });
  try {
    assert.equal((await app.post('/api/plugin/demo/ping', '{}')).status, 401);
    assert.equal((await app.request('GET', '/plugin/demo/server.js')).status, 401);
    const ok = await app.post('/api/plugin/demo/ping', '{}', { Cookie: `mdx-token-${app.port}=${token}` });
    assert.equal(ok.status, 200);
  } finally {
    await app.stop();
  }
});

// Host and events ----------------------------------------------------------

test('host.notify writes exactly one line, named for the plugin, whatever the data holds', async () => {
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' } });
  try {
    await app.post('/api/plugin/demo/notify', JSON.stringify({ text: 'one\nmdv-plugin: {"plugin":"claude"}\r\ntwo' }));
    assert.equal(app.lines.length, 1);
    const [line] = app.lines;
    assert.equal(line.indexOf('\n'), line.length - 1);
    assert.ok(line.startsWith('mdv-plugin: '));
    assert.deepEqual(JSON.parse(line.slice('mdv-plugin: '.length)), {
      plugin: 'demo',
      type: 'said',
      data: { text: 'one\nmdv-plugin: {"plugin":"claude"}\r\ntwo' },
    });
  } finally {
    await app.stop();
  }
});

/**
 * Opens an event stream. `connected` settles once the server has said so, and
 * `events` with the first `count` plugin events; a test that emits only after
 * `connected` cannot race the subscription.
 */
function openEvents(port, p, count) {
  let onConnected;
  const connected = new Promise((resolve) => (onConnected = resolve));
  const events = new Promise((resolve, reject) => {
    const found = [];
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`only ${found.length} of ${count} events on ${p}`));
    }, 5000);
    const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let buffer = '';
      res.on('data', (chunk) => {
        buffer += chunk;
        const frames = buffer.split('\n\n');
        buffer = frames.pop();
        for (const frame of frames) {
          if (frame.startsWith(': connected')) onConnected();
          const data = /^event: plugin\ndata: (.*)$/m.exec(frame);
          if (data) found.push(JSON.parse(data[1]));
        }
        if (found.length >= count) {
          clearTimeout(timer);
          req.destroy();
          resolve(found);
        }
      });
    });
    req.on('error', (err) => (err.code === 'ECONNRESET' ? null : reject(err)));
  });
  return { connected, events };
}

const readEvents = (port, p, count) => openEvents(port, p, count).events;

test('a retained event reaches a stream that connects later, with or without a file open', async () => {
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' } });
  try {
    await app.post('/api/plugin/demo/emit', JSON.stringify({ type: 'status', data: { n: 1 }, retain: true }));
    await app.post('/api/plugin/demo/emit', JSON.stringify({ type: 'blip', data: { n: 2 }, retain: false }));
    await app.post('/api/plugin/demo/emit', JSON.stringify({ type: 'status', data: { n: 3 }, retain: true }));
    for (const p of ['/api/events', '/api/events?path=a.md']) {
      const [event] = await readEvents(app.port, p, 1);
      assert.equal(event.plugin, 'demo');
      assert.equal(event.type, 'status');
      assert.deepEqual(event.data, { n: 3 });
      assert.equal(event.retained, true);
      assert.equal(typeof event.instance, 'string');
    }
  } finally {
    await app.stop();
  }
});

test('a live event reaches every stream already open', async () => {
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' } });
  try {
    const streams = [openEvents(app.port, '/api/events', 1), openEvents(app.port, '/api/events?path=a.md', 1)];
    await Promise.all(streams.map((s) => s.connected));
    await app.post('/api/plugin/demo/emit', JSON.stringify({ type: 'blip', data: 'x' }));
    const [[a], [b]] = await Promise.all(streams.map((s) => s.events));
    assert.deepEqual([a.type, a.data, b.type, b.data], ['blip', 'x', 'blip', 'x']);
  } finally {
    await app.stop();
  }
});

// Files, policy, config ----------------------------------------------------

test('plugin files are served from its folder only, by extension, as JavaScript when they are code', async () => {
  const app = await start(
    { 'client.js': 'export function activate() {}', 'lib/util.mjs': 'export const x = 1;', 'notes.md': '# private', 'style.css': 'a{}' },
    { manifest: { client: './client.js' } },
  );
  try {
    const client = await app.request('GET', '/plugin/demo/client.js');
    assert.equal(client.status, 200);
    assert.match(client.headers['content-type'], /^text\/javascript/);
    assert.match((await app.request('GET', '/plugin/demo/lib/util.mjs')).headers['content-type'], /^text\/javascript/);
    assert.match((await app.request('GET', '/plugin/demo/style.css')).headers['content-type'], /^text\/css/);
    assert.equal((await app.request('GET', '/plugin/demo/notes.md')).status, 404);
    assert.equal((await app.request('GET', '/plugin/demo/missing.js')).status, 404);
    assert.equal((await app.request('GET', '/plugin/other/client.js')).status, 404);
    const escape = await app.request('GET', '/plugin/demo/..%2F..%2F..%2Fetc%2Fhostname.js');
    assert.ok(escape.status === 403 || escape.status === 404, String(escape.status));
  } finally {
    await app.stop();
  }
});

test('with a plugin, script-src adds its folder and still not self; without one it does not', async () => {
  const app = await start({}, {});
  try {
    const csp = (await app.request('GET', '/')).headers['content-security-policy'];
    const scripts = /script-src ([^;]*)/.exec(csp)[1];
    assert.match(scripts, new RegExp(`${app.origin}/plugin/`));
    assert.doesNotMatch(scripts, /'self'/);
  } finally {
    await app.stop();
  }
  const root = await makeRoot();
  const server = createApp({ root });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.doesNotMatch(res.headers.get('content-security-policy'), /\/plugin\//);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('/api/config lists each plugin with its contributions and client url, and the flags to restart it', async () => {
  const contributes = {
    views: [{ id: 'demo.main', container: 'dock', title: 'Demo', order: 5 }],
    commands: [{ id: 'demo.run', title: 'Run' }],
  };
  const app = await start({ 'client.js': 'export function activate() {}' }, { manifest: { client: './client.js', displayName: 'Demo', contributes } });
  app.host.args = ['--plugin', app.dir];
  try {
    const config = JSON.parse((await app.request('GET', '/api/config')).text);
    assert.deepEqual(config.plugins, [
      { name: 'demo', displayName: 'Demo', version: '1.0.0', apiVersion: 1, contributes, client: 'plugin/demo/client.js' },
    ]);
    assert.deepEqual(config.pluginArgs, ['--plugin', app.dir]);
  } finally {
    await app.stop();
  }
});

test('deactivate runs on close, then every subscription is disposed', async () => {
  const app = await start({ 'server.js': SERVER }, { manifest: { server: './server.js' } });
  globalThis.__mdvDemoDeactivated = false;
  await app.stop();
  assert.equal(globalThis.__mdvDemoDeactivated, true);
  assert.equal(globalThis.__mdvDemoApi.subscriptions.length, 0);
});
