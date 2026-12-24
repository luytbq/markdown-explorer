#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { parseArgs } from 'node:util';

import { TOKEN_RE } from '../src/auth.js';
import { resolveRoot } from '../src/paths.js';
import { APP_VERSION, createApp, listen, normalizePrefix } from '../src/server.js';
import { createUpdateCheck, updateCheckDisabled } from '../src/update.js';

const MIN_PASSWORD_LENGTH = 12;

const USAGE = `
  mdv [directory] [options]

  Browse the markdown files under a directory in your browser.

  Options
    --port <n>        port to listen on (default 4321; only the default falls back if taken)
    --host <addr>     address to bind (default 127.0.0.1)
    --allow-host <h>  accept requests with this Host header (repeatable)
    --prefix <p>      mount the app under a url path, e.g. --prefix docs
    --serve-all       serve every file under the root, not only images
    --read-only       browse only; disable saving from the editor
    --password <p>    require this password to sign in
    --no-token        serve without the access token in the printed link
    --title <t>       name shown in the browser tab (default markdown-explorer)
    --no-open         do not launch a browser
    -v, --version     print the version
    -h, --help        show this
`;

const isWsl = () => {
  if (process.platform !== 'linux') return false;
  try {
    return fs.readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
  } catch {
    return false;
  }
};

function openBrowser(url) {
  const [command, args] = (() => {
    if (process.env.BROWSER) return [process.env.BROWSER, [url]];
    if (isWsl()) return ['wslview', [url]];
    if (process.platform === 'darwin') return ['open', [url]];
    if (process.platform === 'win32') return ['cmd', ['/c', 'start', '""', url]];
    return ['xdg-open', [url]];
  })();

  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {
    console.error(`Could not open a browser. Visit ${url}`);
  });
  child.unref();
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        'allow-host': { type: 'string', multiple: true, default: [] },
        prefix: { type: 'string' },
        'serve-all': { type: 'boolean', default: false },
        'read-only': { type: 'boolean', default: false },
        password: { type: 'string' },
        'no-token': { type: 'boolean', default: false },
        title: { type: 'string' },
        // parseArgs has no --no-<flag> support, so the negation is its own option.
        'no-open': { type: 'boolean', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    console.error(err.message);
    console.error(USAGE);
    process.exit(2);
  }

  const { values, positionals } = parsed;
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (values.version) {
    console.log(APP_VERSION);
    return;
  }

  const port = values.port === undefined ? 4321 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid port: ${values.port}`);
    process.exit(2);
  }

  // Normalise before anything is started, so a bad mount point fails at the
  // command line rather than as a 404 nobody can explain.
  let prefix;
  try {
    prefix = normalizePrefix(values.prefix);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  if (values.password === '') {
    console.error('--password must not be empty');
    process.exit(2);
  }
  // A guess limit cannot make up for a short password: 30 an hour still gets
  // through a list of common ones in days.
  if (values.password !== undefined && values.password.length < MIN_PASSWORD_LENGTH) {
    console.error(
      `Warning: --password is shorter than ${MIN_PASSWORD_LENGTH} characters. ` +
        'Sign-in allows 30 guesses an hour, so a short or common password can be guessed. Use a long passphrase.',
    );
  }

  // Without a password, the printed link carries a token that every request
  // must have, so another user on this machine cannot use the loopback port.
  // A host that restarts mdv sets MDV_TOKEN to keep one token, and so the tabs
  // it opened, across restarts.
  let token = null;
  if (values.password === undefined && !values['no-token']) {
    token = process.env.MDV_TOKEN || crypto.randomBytes(24).toString('base64url');
    if (!TOKEN_RE.test(token)) {
      console.error('MDV_TOKEN must be 16 to 256 of A-Z a-z 0-9 _ -');
      process.exit(2);
    }
  }

  const title = values.title?.trim();
  if (title === '') {
    console.error('--title must not be empty');
    process.exit(2);
  }

  const host = values.host ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== 'localhost') {
    console.error(`Warning: binding ${host} exposes the contents of this directory to your network.`);
  }

  let root;
  try {
    root = await resolveRoot(positionals[0] ?? process.cwd());
  } catch {
    console.error(`No such directory: ${positionals[0]}`);
    process.exit(1);
  }

  const updates = updateCheckDisabled() ? null : createUpdateCheck({ name: 'markdown-explorer', current: APP_VERSION });

  const server = createApp({
    root,
    serveAll: values['serve-all'],
    allowHosts: values['allow-host'],
    readOnly: values['read-only'],
    prefix,
    password: values.password,
    token,
    title,
    latestVersion: () => updates?.latest() ?? null,
    onShutdown: () => {
      console.log('  Stopped from the browser.');
      shutdown();
    },
  });
  let address;
  try {
    address = await listen(server, { port, host, fallback: values.port === undefined });
  } catch (err) {
    if (err.code === 'EADDRINUSE') console.error(`Port ${port} on ${host} is already in use.`);
    else if (err.code === 'EACCES') console.error(`No permission to listen on port ${port} on ${host}.`);
    else console.error(`Cannot listen on ${host}:${port}: ${err.message}`);
    process.exit(1);
  }

  const shown = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  const url = `http://${shown}:${address.port}${prefix}/${token ? `?token=${token}` : ''}`;

  console.log(`markdown-explorer serving ${root}`);
  console.log(`  ${url}`);
  if (prefix) console.log(`  --prefix: mounted under ${prefix}/, nothing is served outside it`);
  if (values['serve-all']) console.log('  --serve-all: every file under the root is readable over HTTP');
  if (values['read-only']) console.log('  --read-only: the editor cannot save');
  if (values.password !== undefined) console.log('  --password: every request needs a signed-in session');
  if (values['no-token'] && values.password === undefined) {
    console.log('  --no-token: anyone who can reach this port, including other users on this machine, can read and write');
  }

  if (!values['no-open']) openBrowser(url);

  // A pipe or a log file gets no notice; the browser footer still shows it.
  updates?.refresh().then((latest) => {
    if (latest && process.stdout.isTTY) {
      console.log(`\n  markdown-explorer ${latest} is available (running ${APP_VERSION}).`);
      console.log('  Update with: npm i -g markdown-explorer');
    }
  });

  // Open event streams never end on their own, so server.close alone would wait
  // for the timeout below every time a page is still connected.
  function shutdown() {
    server.close(() => process.exit(0));
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 1000).unref();
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
