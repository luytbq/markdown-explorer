import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { isContained, safeResolve } from './paths.js';

/**
 * Plugins: a folder with mdv-plugin.json, an optional server module that runs
 * in this process and an optional client module the page imports. A plugin is
 * trusted like mdv itself; what this file enforces is who decides to load one,
 * that nobody else can swap its files, and that the routes it adds wear the
 * same locks as mdv's own writes. docs/plugin-design.md is the full contract.
 */

export const API_VERSIONS = [1];

/** Answered true by supports(). Named here, so a plugin probes instead of guessing versions. */
export const FEATURES = [
  'container:dock',
  'document.save',
  'document.open',
  'document.selection',
  'document.isComposing',
  'ui.toast',
];

/** Features that may change in any release; a plugin must name one in its manifest to get it. */
const EXPERIMENTAL = [];

const CONTAINERS = new Set(['dock']);

export const MANIFEST = 'mdv-plugin.json';

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const ROUTE_RE = /^[a-z0-9-]{1,32}$/;
const EVENT_TYPE_RE = /^[a-z][a-z0-9.-]{0,63}$/;
const MODULE_EXT = new Set(['.js', '.mjs']);
const KNOWN_KEYS = new Set([
  'name', 'displayName', 'version', 'apiVersion', 'mdv', 'server', 'client', 'exposure', 'experimental', 'contributes',
]);
const KNOWN_CONTRIBUTES = new Set(['views', 'commands']);

export const ROUTE_BODY_LIMIT = 64 * 1024;
const ACTIVATE_MS = 10_000;
const DEACTIVATE_MS = 3_000;
const KEEPALIVE_MS = 25_000;
const MAX_TREE_ENTRIES = 10_000;

/** Files a plugin folder may serve to the page; anything else is a 404. */
export const PLUGIN_FILE_EXT = new Set(['.js', '.mjs', '.css', '.json', '.svg', '.png', '.webp']);

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

/** Every refusal to load names its plugin first, so a host can tell it from mdv's own errors. */
export class PluginLoadError extends Error {
  constructor(name, message) {
    super(`plugin ${name}: ${message}`);
    this.name = 'PluginLoadError';
  }
}

// Kept from before any plugin is imported, so stdout stays mdv's and the
// host's: a plugin that logs is pointed at stderr by the cli, and this
// reference is what still reaches the real pipe.
const stdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.on('error', () => {}); // a host that stopped reading must not crash mdv

const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const compareVersions = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
};

/** One or two clauses, each >=X.Y.Z or <X.Y.Z. Returns null when the range itself is malformed. */
export function satisfiesRange(version, range) {
  const clauses = range.trim().split(/\s+/);
  if (clauses.length === 0 || clauses.length > 2) return null;
  for (const clause of clauses) {
    const m = /^(>=|<)(\d+\.\d+\.\d+)$/.exec(clause);
    if (!m) return null;
    const cmp = compareVersions(version, m[2]);
    if (m[1] === '>=' ? cmp < 0 : cmp >= 0) return false;
  }
  return true;
}

/**
 * Unknown keys and containers are warnings, not refusals: a plugin written for
 * a later mdv that adds a contribution must still load on this one, which is
 * what "additive changes keep the apiVersion" promises.
 */
export function validateManifest(raw, { appVersion, warn = () => {} }) {
  if (!isPlainObject(raw)) throw new Error('manifest must be a JSON object');
  const label = typeof raw.name === 'string' ? raw.name : '?';
  const fail = (message) => {
    throw new PluginLoadError(label, message);
  };

  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) fail('name must match ^[a-z][a-z0-9-]{0,31}$');
  if (raw.name === 'mdv') fail('the name "mdv" is reserved');
  const { name } = raw;
  for (const key of Object.keys(raw)) if (!KNOWN_KEYS.has(key)) warn(`unknown manifest key "${key}" ignored`);

  if (typeof raw.version !== 'string' || !VERSION_RE.test(raw.version)) fail('version must be X.Y.Z');
  if (!API_VERSIONS.includes(raw.apiVersion)) {
    fail(`apiVersion ${JSON.stringify(raw.apiVersion)} is not supported (this mdv supports ${API_VERSIONS.join(', ')})`);
  }
  if (raw.mdv !== undefined) {
    if (typeof raw.mdv !== 'string') fail('mdv must be a version range string');
    const ok = satisfiesRange(appVersion, raw.mdv);
    if (ok === null) fail(`mdv range "${raw.mdv}" is malformed: use >=X.Y.Z and/or <X.Y.Z`);
    if (!ok) fail(`needs mdv ${raw.mdv}, this is ${appVersion}`);
  }
  for (const key of ['server', 'client']) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'string' || !MODULE_EXT.has(path.extname(raw[key]).toLowerCase())) {
      fail(`${key} must be the relative path of a .js or .mjs module`);
    }
  }
  const exposure = raw.exposure ?? 'local';
  if (exposure !== 'local' && exposure !== 'network') fail('exposure must be "local" or "network"');
  const experimental = raw.experimental ?? [];
  if (!Array.isArray(experimental) || experimental.some((f) => typeof f !== 'string' || !f.startsWith('experimental.'))) {
    fail('experimental must be a list of names starting with "experimental."');
  }
  if (raw.displayName !== undefined && (typeof raw.displayName !== 'string' || raw.displayName.trim() === '')) {
    fail('displayName must be a non-empty string');
  }

  const contributes = raw.contributes ?? {};
  if (!isPlainObject(contributes)) fail('contributes must be an object');
  for (const key of Object.keys(contributes)) {
    if (!KNOWN_CONTRIBUTES.has(key)) warn(`unknown contribution "${key}" ignored`);
  }
  const ids = new Set();
  const ownId = (id, what) => {
    if (typeof id !== 'string' || !id.startsWith(`${name}.`) || !/^[A-Za-z0-9.-]{1,64}$/.test(id.slice(name.length + 1))) {
      fail(`${what} id ${JSON.stringify(id)} must be "${name}." followed by letters, digits, . or -`);
    }
    if (ids.has(id)) fail(`id ${id} is declared twice`);
    ids.add(id);
  };

  const views = [];
  for (const view of contributes.views ?? []) {
    if (!isPlainObject(view)) fail('every view must be an object');
    ownId(view.id, 'view');
    if (typeof view.container !== 'string' || !NAME_RE.test(view.container)) fail(`view ${view.id}: container must be a name`);
    if (typeof view.title !== 'string' || view.title.trim() === '' || view.title.length > 40) {
      fail(`view ${view.id}: title must be 1 to 40 characters`);
    }
    if (view.order !== undefined && !Number.isFinite(view.order)) fail(`view ${view.id}: order must be a number`);
    // A container this mdv does not have yet is a placeholder: hidden, not an error.
    if (!CONTAINERS.has(view.container)) warn(`view ${view.id}: container "${view.container}" is not available in this mdv, the view is hidden`);
    views.push({ id: view.id, container: view.container, title: view.title, order: view.order ?? 100 });
  }
  const commands = [];
  for (const command of contributes.commands ?? []) {
    if (!isPlainObject(command)) fail('every command must be an object');
    ownId(command.id, 'command');
    if (typeof command.title !== 'string' || command.title.trim() === '') fail(`command ${command.id}: title is required`);
    commands.push({ id: command.id, title: command.title });
  }

  return {
    name,
    displayName: raw.displayName ?? name,
    version: raw.version,
    apiVersion: raw.apiVersion,
    mdv: raw.mdv ?? null,
    server: raw.server ?? null,
    client: raw.client ?? null,
    exposure,
    experimental,
    contributes: { views, commands },
  };
}

function parseColonFile(text) {
  return text
    .split('\n')
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.split(':'));
}

/**
 * Who may own and write the files of a plugin. A group bit is only tolerated
 * for a group that holds this user alone: its gid is the user's uid, it bears
 * the user's name, it lists no other member, and no other account has it as
 * its primary group (/etc/group does not list those). Ubuntu gives every user
 * such a group and a umask of 0002, so refusing every group bit would refuse
 * the plugins in the user's own home.
 */
/** The gid of the user's own private group, by the rule above, or null. */
export function privateGroupOf({ uid, gid, passwd, group }) {
  const users = parseColonFile(passwd);
  const groups = parseColonFile(group);
  const me = users.find((p) => Number(p[2]) === uid);
  const own = groups.find((g) => Number(g[2]) === gid);
  if (!me || !own || gid !== uid || own[0] !== me[0]) return null;
  const members = (own[3] ?? '').split(',').map((m) => m.trim()).filter((m) => m !== '');
  if (members.some((m) => m !== me[0])) return null;
  if (users.some((p) => Number(p[3]) === gid && Number(p[2]) !== uid)) return null;
  return gid;
}

async function readIdentity() {
  const uid = process.getuid();
  const gid = process.getgid();
  let privateGid = null;
  try {
    const [passwd, group] = await Promise.all([fsp.readFile('/etc/passwd', 'utf8'), fsp.readFile('/etc/group', 'utf8')]);
    privateGid = privateGroupOf({ uid, gid, passwd, group });
  } catch {
    // no readable account files: no group bit is trusted
  }
  return { uid, privateGid };
}

function checkMode(stat, abs, id) {
  if (stat.uid !== id.uid && stat.uid !== 0) throw new Error(`${abs} belongs to uid ${stat.uid}, not to you or root`);
  // /tmp and its kind: writable by all, but the sticky bit keeps anyone from
  // renaming or removing an entry they do not own.
  const stickyRoot = stat.isDirectory() && (stat.mode & 0o1000) !== 0 && stat.uid === 0;
  if (stickyRoot) return;
  if (stat.mode & 0o002) throw new Error(`${abs} is writable by other users`);
  if (stat.mode & 0o020 && stat.gid !== id.privateGid) throw new Error(`${abs} is writable by group ${stat.gid}`);
}

/**
 * Every folder from the plugin up to /, and everything inside the plugin. The
 * walk up runs on the realpath, so a symlinked folder is judged where it
 * really is; inside, a symlink is refused outright, since what it points at
 * could be anywhere.
 */
export async function checkPluginFiles(realDir) {
  const id = await readIdentity();
  for (let cur = realDir; ; cur = path.dirname(cur)) {
    checkMode(await fsp.stat(cur), cur, id);
    if (path.dirname(cur) === cur) break;
  }
  let seen = 0;
  const walk = async (dir) => {
    for (const entry of await fsp.readdir(dir)) {
      if (++seen > MAX_TREE_ENTRIES) throw new Error(`more than ${MAX_TREE_ENTRIES} files in the plugin folder`);
      const abs = path.join(dir, entry);
      const stat = await fsp.lstat(abs);
      if (stat.isSymbolicLink()) throw new Error(`${abs} is a symlink; a plugin folder holds real files only`);
      checkMode(stat, abs, id);
      if (stat.isDirectory()) await walk(abs);
    }
  };
  await walk(realDir);
}

/**
 * Plugin events ride the page's one /api/events stream, as named "plugin"
 * events, so a tab never opens a second long-lived connection: browsers allow
 * about six per origin, and a second one per tab would stall the third tab.
 * A retained event is kept per (plugin, type) and handed to every stream that
 * connects later, so a page opened now still learns the current state.
 */
class EventHub {
  #clients = new Set();
  #retained = new Map();
  #seq = 0;
  #keepalive;
  // Tells a page which server sent an event, so after a restart it does not
  // mistake a fresh retained event for a replay of one it has seen.
  instance = crypto.randomBytes(6).toString('base64url');

  constructor() {
    this.#keepalive = setInterval(() => {
      for (const res of this.#clients) res.write(': keepalive\n\n');
    }, KEEPALIVE_MS);
    this.#keepalive.unref?.();
  }

  emit(plugin, type, data, retain) {
    const payload = JSON.stringify({ plugin, type, data, seq: ++this.#seq, instance: this.instance, retained: retain });
    if (payload === undefined) throw new TypeError('event data must be JSON');
    const frame = `event: plugin\ndata: ${payload}\n\n`;
    if (retain) this.#retained.set(`${plugin}\0${type}`, frame);
    for (const res of this.#clients) res.write(frame);
  }

  attach(res) {
    for (const frame of this.#retained.values()) res.write(frame);
    this.#clients.add(res);
    return () => this.#clients.delete(res);
  }

  close() {
    clearInterval(this.#keepalive);
    this.#clients.clear();
  }
}

const disposable = (fn) => {
  let done = false;
  return {
    dispose() {
      if (done) return;
      done = true;
      fn();
    },
  };
};

export class PluginHost {
  plugins = [];
  hub = new EventHub();
  /** The --plugin and --plugin-opt flags, so the offline screen can print the whole command. */
  args = [];

  /** What /api/config tells the page. */
  describe() {
    return this.plugins.map((p) => ({
      name: p.manifest.name,
      displayName: p.manifest.displayName,
      version: p.manifest.version,
      apiVersion: p.manifest.apiVersion,
      contributes: p.manifest.contributes,
      client: p.manifest.client ? `plugin/${p.manifest.name}/${toUrlPath(p.manifest.client)}` : null,
    }));
  }

  findRoute(name, method, routePath) {
    const plugin = this.plugins.find((p) => p.manifest.name === name);
    if (!plugin) return { route: null, other: false };
    const route = plugin.routes.get(`${method} ${routePath}`) ?? null;
    const other = !route && [...plugin.routes.keys()].some((k) => k.endsWith(` ${routePath}`));
    return { route, other, plugin };
  }

  /** The absolute path of a servable file in a plugin's folder, or null. */
  async resolveFile(name, rel) {
    const plugin = this.plugins.find((p) => p.manifest.name === name);
    if (!plugin || !PLUGIN_FILE_EXT.has(path.extname(rel).toLowerCase())) return null;
    const abs = await safeResolve(plugin.realDir, rel);
    return PLUGIN_FILE_EXT.has(path.extname(abs).toLowerCase()) ? abs : null;
  }

  async deactivate() {
    for (const plugin of [...this.plugins].reverse()) {
      try {
        if (typeof plugin.module?.deactivate === 'function') {
          await withTimeout(Promise.resolve(plugin.module.deactivate()), DEACTIVATE_MS, 'deactivate took longer than 3 seconds');
        }
      } catch (err) {
        plugin.log.error(`deactivate failed: ${err?.message ?? err}`);
      }
      for (const sub of [...plugin.subscriptions].reverse()) {
        try {
          sub?.dispose?.();
        } catch (err) {
          plugin.log.error(`dispose failed: ${err?.message ?? err}`);
        }
      }
      plugin.subscriptions.length = 0;
    }
    this.hub.close();
  }
}

const toUrlPath = (rel) => rel.replace(/^\.\//, '').split(/[\\/]/).map(encodeURIComponent).join('/');

/**
 * Load every --plugin in order, refusing the whole start on the first problem:
 * a host relies on its plugin, and an mdv that silently ran without it would
 * look fine and do nothing. Activation runs before the server listens, so no
 * page ever sees a plugin half started.
 *
 * specs: [{ dir, options }]. options maps plugin name to { key: value }.
 */
export async function loadPlugins(specs, {
  root,
  appVersion,
  host = '127.0.0.1',
  allowHosts = [],
  password = null,
  readOnly = false,
  mount = '',
  options = {},
  notify = (line) => stdoutWrite(line),
  stderr = (line) => process.stderr.write(line),
  checkPermissions = process.platform !== 'win32',
  activateMs = ACTIVATE_MS,
}) {
  const pluginHost = new PluginHost();
  const loopback = LOOPBACK.has(host) && allowHosts.length === 0;
  const hasPassword = password !== null && password !== undefined;

  for (const { dir } of specs) {
    let realDir;
    try {
      realDir = await fsp.realpath(path.resolve(dir));
    } catch {
      throw new PluginLoadError(path.basename(dir), `no such folder: ${dir}`);
    }
    const label = path.basename(realDir);
    // Either way round: a plugin folder holding the served directory would
    // serve the documents' own .js files from /plugin/, which script-src trusts.
    if (isContained(path, root, realDir) || isContained(path, realDir, root)) {
      throw new PluginLoadError(label, 'the plugin folder and the directory mdv serves must not contain each other');
    }

    let raw;
    try {
      raw = JSON.parse(await fsp.readFile(path.join(realDir, MANIFEST), 'utf8'));
    } catch (err) {
      throw new PluginLoadError(label, err.code === 'ENOENT' ? `no ${MANIFEST} in ${realDir}` : `${MANIFEST} is not valid JSON`);
    }
    const warn = (message) => stderr(`plugin ${typeof raw?.name === 'string' ? raw.name : label}: warning: ${message}\n`);
    let manifest;
    try {
      manifest = validateManifest(raw, { appVersion, warn });
    } catch (err) {
      if (err instanceof PluginLoadError) throw err;
      throw new PluginLoadError(label, err.message);
    }
    const { name } = manifest;
    const fail = (message) => {
      throw new PluginLoadError(name, message);
    };
    if (pluginHost.plugins.some((p) => p.manifest.name === name)) fail('two --plugin folders share this name');

    if (checkPermissions) {
      try {
        await checkPluginFiles(realDir);
      } catch (err) {
        fail(err.message);
      }
    }
    if (manifest.exposure === 'local' && !loopback) {
      fail('exposure is local: mdv must bind 127.0.0.1, ::1 or localhost, without --allow-host');
    }
    if (manifest.exposure === 'network' && !loopback && !hasPassword) fail('exposure is network: start mdv with --password');

    const moduleFile = async (key) => {
      try {
        return await safeResolve(realDir, manifest[key].replace(/^\.\//, ''));
      } catch {
        return fail(`${key} must stay inside the plugin folder`);
      }
    };
    if (manifest.client) {
      const abs = await moduleFile('client');
      if (!fs.existsSync(abs)) fail(`client module ${manifest.client} does not exist`);
    }

    const plugin = {
      manifest,
      dir,
      realDir,
      routes: new Map(),
      subscriptions: [],
      module: null,
      log: {
        info: (...a) => stderr(`plugin ${name}: ${a.join(' ')}\n`),
        warn: (...a) => stderr(`plugin ${name}: warning: ${a.join(' ')}\n`),
        error: (...a) => stderr(`plugin ${name}: error: ${a.join(' ')}\n`),
      },
    };

    const supports = (feature) =>
      feature.startsWith('experimental.')
        ? manifest.experimental.includes(feature) && EXPERIMENTAL.includes(feature)
        : FEATURES.includes(feature);

    const api = Object.freeze({
      manifest: Object.freeze(structuredClone(manifest)),
      options: Object.freeze({ ...(options[name] ?? {}) }),
      mdv: Object.freeze({ version: appVersion, apiVersion: manifest.apiVersion, root, readOnly, mount, supports }),
      subscriptions: plugin.subscriptions,
      routes: Object.freeze({
        register({ method, path: routePath, payload = false, writes = true, handler }) {
          if (method !== 'GET' && method !== 'POST') throw new Error('route method must be GET or POST');
          if (typeof routePath !== 'string' || !ROUTE_RE.test(routePath)) throw new Error('route path must match ^[a-z0-9-]{1,32}$');
          if (typeof handler !== 'function') throw new Error('route handler must be a function');
          const key = `${method} ${routePath}`;
          if (plugin.routes.has(key)) throw new Error(`route ${key} is already registered`);
          // A route whose body goes straight to an agent or a command only
          // exists on a server nobody but this machine reaches.
          if (payload && !loopback) {
            throw new Error(`route ${routePath} carries a payload: mdv must bind loopback without --allow-host`);
          }
          const route = { method, path: routePath, payload: payload === true, writes: writes !== false, handler };
          plugin.routes.set(key, route);
          return disposable(() => {
            if (plugin.routes.get(key) === route) plugin.routes.delete(key);
          });
        },
      }),
      events: Object.freeze({
        emit(type, data, { retain = false } = {}) {
          if (typeof type !== 'string' || !EVENT_TYPE_RE.test(type)) throw new Error('event type must match ^[a-z][a-z0-9.-]{0,63}$');
          if (type.startsWith('mdv.')) throw new Error('event types starting with "mdv." are reserved');
          pluginHost.hub.emit(name, type, data, retain === true);
        },
      }),
      host: Object.freeze({
        notify(type, data) {
          if (typeof type !== 'string' || !EVENT_TYPE_RE.test(type)) throw new Error('notify type must match ^[a-z][a-z0-9.-]{0,63}$');
          const line = JSON.stringify({ plugin: name, type, data });
          if (line === undefined) throw new TypeError('notify data must be JSON');
          try {
            notify(`mdv-plugin: ${line}\n`);
          } catch {
            // stdout closed: nobody is listening, which the host's own liveness check reports
          }
        },
      }),
      files: Object.freeze({ resolve: (rel) => safeResolve(root, rel) }),
      log: Object.freeze(plugin.log),
    });

    if (manifest.server) {
      const abs = await moduleFile('server');
      try {
        plugin.module = await import(pathToFileURL(abs).href);
      } catch (err) {
        fail(`cannot import ${manifest.server}: ${err.message}`);
      }
      if (typeof plugin.module.activate !== 'function') fail(`${manifest.server} does not export activate`);
      try {
        await withTimeout(Promise.resolve(plugin.module.activate(api)), activateMs, 'activate took longer than 10 seconds');
      } catch (err) {
        fail(`activate failed: ${err?.message ?? err}`);
      }
    }
    pluginHost.plugins.push(plugin);
  }

  const known = new Set(pluginHost.plugins.map((p) => p.manifest.name));
  for (const optName of Object.keys(options)) {
    if (!known.has(optName)) throw new PluginLoadError(optName, '--plugin-opt names a plugin that was not loaded');
  }
  return pluginHost;
}

/** --plugin-opt claude.status=/path: name, key, value. Throws on a malformed one. */
export function parsePluginOpts(list) {
  const options = {};
  for (const item of list) {
    const m = /^([a-z][a-z0-9-]{0,31})\.([A-Za-z0-9_.-]+)=([\s\S]*)$/.exec(item);
    if (!m) throw new Error(`--plugin-opt ${item}: expected <plugin>.<key>=<value>`);
    (options[m[1]] ??= {})[m[2]] = m[3];
  }
  return options;
}
