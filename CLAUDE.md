# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

markdown-explorer is a zero-build CLI that serves the markdown files under any directory to a browser: file tree on the left, rendered document in the middle, heading outline on the right. The middle pane has two modes, view and edit, and edit can save. It is published to npm, so it must run on Linux, macOS and Windows, on Node 20 through 24.

Two dependencies only: markdown-it and highlight.js. There is no bundler, no transpiler, and no framework. Everything under public/ is served to the browser exactly as it sits on disk.

## Commands

```bash
npm test                                        # node:test, every test/*.test.js
node --test test/paths.test.js                  # one file
node --test --test-name-pattern="slugify"       # one test by name

npx playwright test                             # browser tests in e2e/
npx playwright test -g "prunes empty branches"  # one browser test by name
npx playwright install chromium                 # first time only

node bin/cli.js <dir> --no-open --port 4321     # run it against a directory
npm run dev:link                                # global mdv runs this checkout, anywhere
npm run dev:unlink                              # back to the version published on npm

npm run vendor:mermaid            # refresh public/vendor/mermaid.min.js to latest
npm run vendor:mermaid 11.16.0    # or to a pinned version
```

## Architecture

A request walks bin/cli.js (flags, port, browser launch) into src/server.js, which takes off the --prefix mount point if there is one, turns away a request without a session when --password is set (auth.js), and then routes to exactly one of: tree.js for the file tree, render.js for a document, write.js for the source of a document and for saving it, watcher.js for the live-reload event stream, or a raw file. Everything that takes a path from the network passes through paths.js first.

The browser side is an ESM module, public/app.js, that fetches JSON and drives three panes, plus public/comments.js, the DOM-free half of review comments, and public/plugins.js, the dock and the ctx object plugins get.

Plugins (docs/plugin-design.md) load in src/plugins.js before the server listens: manifest, file permissions, activate. A plugin's routes sit under /api/plugin/<name>/, its POSTs wear the write locks (read-only unless the route says writes: false, then Origin, content type, a 64 KiB body), its files are served from /plugin/<name>/ and script-src names /plugin/ only when a plugin is loaded, and its events ride the one /api/events stream as event: plugin frames. The server never renders a page: it serves public/index.html, and under --password public/login.html, both byte for byte.

Reading is GET. The writes are: PUT /api/file saves, POST /api/file creates an empty document, DELETE /api/file removes one, POST /api/folder creates a directory, POST /api/duplicate copies a document within its directory, POST /api/rename renames one within its directory, POST /api/move carries one into another directory. They all share the same locks, in the same order (read-only, Origin, content type, then the path), and nothing else in the program writes. POST /api/login and /api/logout are the two POSTs that are not writes: they touch sessions, never the disk, and stand outside the Origin lock for a reason given in the mdx-password-sessions skill. POST /api/shutdown touches no file either, but it wears every lock a write does, --read-only included, because one cross-site fetch could otherwise end the reader's server; createApp only offers it when its caller passes onShutdown, since the process is the cli's, not the app's.

## Invariants that span files

These are the things that will bite you. Each was found by running the thing, not by reading it.

### paths.js runs before any other rule

Every path from the network goes through safeResolve before anything reasons about it, including before checking whether it ends in .md. Anything that inspects a path first is a rule the guard has to be reached through. Escapes return 403, never 404, so the response cannot probe for files outside the root.

Containment is a segment comparison after path.relative, not a string prefix and not startsWith("..") on the relative path. A prefix check lets a null byte through; startsWith("..") rejects a file legitimately named ..hidden.md. Both wrong forms are pinned in test/paths.test.js against path.posix and path.win32.

safeResolve deliberately does not Unicode-normalise. On ext4 the NFC and NFD spellings of an accented filename like café.md are two different files, so normalising ENOENTs on exactly the names it looks like it is helping. test/paths.test.js pins this with both spellings of café.md, which is why the fixture cannot be renamed to something plain ASCII: ASCII has no NFC/NFD distinction, and the test would pass with the guard removed.

### The Host check does not stop a write

hostAllowed closes DNS rebinding: a page that points its own hostname at 127.0.0.1 arrives with Host: evil.example and is refused. It does not close CSRF. Any page on the web can PUT straight to http://localhost:4321 with a Host header that is perfectly legitimate. CORS stops it reading the response, which is why the read side was safe without ever thinking about this, but a write lands whether or not the attacker can see the answer.

So handleWrite checks Origin, and refuses a request that has none. The expected origin is derived from the request's own Host, which hostAllowed has already vetted by then, so --allow-host keeps working for free. The Content-Type must also be application/json, which forces a cross-origin caller into a preflight nobody answers. Two locks, one door.

Both are pinned in test/write.test.js, which has to use http.request rather than fetch: fetch treats Origin as a forbidden header and drops it silently, exactly as it does with Host, so a CSRF check tested through fetch is always green and never runs.

The order of the checks inside handleWrite is the shape of the function. Origin and content type are settled before the path is looked at, and safeResolve runs before anything asks whether the path is markdown, which is the same rule the read side follows. handleCreate and handleRename repeat that shape lock for lock, and test/fs-ops.test.js pins them the same way write.test.js pins the save.

Every write invalidates the server's one-second tree cache (clearTreeCache in the handlers), because the client refreshes the explorer immediately after a create or rename, and a refresh inside the cached second would hand back the tree from before the write. The test that pins this has to GET /api/tree once *before* the write, since the cache only holds what has been asked for.

### A watch event carries the version, and that is how a save is told from a stranger

The watcher cannot know who wrote the file, so the browser's own save comes back to it as a change like any other. Without something to tell the two apart, every save would raise "this file changed on disk" against the person who changed it.

The something is version: a sha256 of the contents, computed in write.js, and the single notion of version in the app. It is the optimistic lock on a save, the receipt a save comes back with, and the field on the watch event. The client ignores an event whose version is the one it just wrote.

It is a content hash rather than an mtime because mtime is one-second granular on some filesystems, so two writes in the same second with the same size are indistinguishable, and that is precisely the case an editor has to get right.

Detection in watcher.js is still a stat, and still cheap. The hash is only paid for once the stat has already said the file really changed.

### Test layout

npm test runs bare `node --test`, with no path argument. Node's discovery treats every .js file inside a directory named test as a test file, which is why the Playwright specs live in e2e/ rather than test/e2e/. Passing a glob breaks on Windows (cmd.exe does not expand it) and passing a directory is read as a module path.

Server-side tests are node:test with no dependencies and run on all three operating systems in CI. Browser tests are Playwright, Linux only, and cover the behaviours node:test cannot reach: scrollspy geometry, live reload with a document that reflows, the drawers, and the phone layout, whose whole mechanism is a media query and would therefore pass at the default 1280px with the feature deleted.

### CLI flags

With a plugin loaded, stdout is a channel to the program that started mdv: the lines mdv prints and the mdv-plugin: lines of host.notify. bin/cli.js keeps its own reference to stdout's write and sends console.log, info and debug to stderr before any plugin code runs, so a plugin's stray log cannot forge a host line. Print through say(), never console.log, in bin/cli.js.

node:util parseArgs has no --no-<flag> support. --no-open is declared as its own boolean option; declaring open and hoping does not work, it throws at startup.

### Security defaults

The server binds loopback and rejects any Host header that is not a loopback name, which is what actually stops DNS rebinding from a page the user visits. /files serves images only. Both open up behind --serve-all and --allow-host. Rendered HTML is deliberately not sanitised: the Content-Security-Policy on index.html and login.html (pageCsp in server.js) is what keeps a document's scripts from running, render.js defuses the three tags that act on the whole page and any tag carrying a top-layer attribute (defusePageTags: style, meta, link, popover, popovertarget, interestfor, command, commandfor), #doc has contain: paint so a document's fixed element cannot cover mdv's buttons, walkProse leaves hidden text out of quotes (isConcealed), and /files responses carry a sandbox policy (assetHeaders). The threat model is documented in README.md.

### An inline script on a page needs no policy change, a new kind of script does

pageCsp hashes every bare script tag in index.html and login.html from the bytes on disk when the module loads, so editing one keeps working. script-src names the mounted /static/ folder, never 'self': 'self' trusts /files too, and an iframe srcdoc inherits the page's policy without frame-src stopping it. A script tag with attributes is not hashed, an inline event handler never runs, and anything that would need 'unsafe-inline' or 'unsafe-eval' in script-src reopens the hole the policy closes. test/headers.test.js pins the hashes and the absence of both keywords; e2e/csp.spec.js pins that a document's scripts stay dead and that mermaid still draws, since mermaid is the dependency most likely to need eval one day.

Without --password, the CLI makes an access token (or takes MDV_TOKEN) and createApp's token option gates every route behind the cookie the printed ?token= link sets (createTokenAuth in auth.js): every user on the machine reaches a loopback port, and a non-browser client forges Origin freely. --no-token turns it off. createApp without token, as the tests and e2e helpers call it, has no gate.

--password replaces the token, gates every route behind a session, sign-in excepted, and changes neither the Host check nor the Origin lock: a tunnel still needs --allow-host, and an https one still cannot save.

Saving is on by default and closes behind --read-only, along with every other write: create, delete, create-folder, duplicate, rename, and move. All are guarded by Origin rather than by Host, all pass safeResolve before they reason about the path, and save itself refuses to create files: a PUT to a path that is not already there is a 409, not a new document. The client asks /api/config once at boot so --read-only takes the Edit button off the bar, and the tree's context menu down to Pin/Unpin alone, instead of leaving either there to earn a 403.

### The update check is the one request that leaves the machine

src/update.js asks registry.npmjs.org for the latest version, at most once a day, cached in the platform's cache directory. Every failure in it is silent, because an offline reader or an unwritable cache must never stop the server or print anything. It answers synchronously from the cache, so the page opened right after startup already knows, and /api/config calls latestVersion() per request rather than reading it once, because the background refresh lands after createApp has returned. It is off under CI, MDV_NO_UPDATE_CHECK and NO_UPDATE_NOTIFIER, and test/cli.test.js sets MDV_NO_UPDATE_CHECK so no spawned test reaches the registry. It never installs anything: the CLI does not know whether it came from npm, pnpm, npx or a project's node_modules, so updating stays the reader's command to run.

## A house rule for tests

When you add a test for a fix, remove the fix and confirm the test goes red. Three tests written in this repository passed with their fix reverted, and were rewritten or deleted. A test that cannot fail is worse than no test, because it claims coverage.

The corollary: when a browser test is flaky, find the race before relaxing the assertion. e2e/helpers.js has a spySettled helper for exactly one such race, where a reload can beat scrollspy's next animation frame.

The browser specs are split by feature (explorer, document, scroll-memory, drawers, editor, copy, comments, fs-ops, pins, prefix, mobile, csp), each launching its own server against its own temp root via launch() in e2e/helpers.js. That file is a module, not a spec, and it lives in e2e/ so node's test discovery never sees it. The isolation is the point: a top-level test.afterEach applies to every test in its file, so cleanup hooks stay scoped to the feature whose files they delete, and the calibrated README fixture (see the comment above it in helpers.js) is shared by reference instead of by copy.
