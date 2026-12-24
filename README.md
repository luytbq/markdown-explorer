# markdown-explorer

[![npm](https://img.shields.io/npm/v/markdown-explorer)](https://www.npmjs.com/package/markdown-explorer)
[![ci](https://github.com/luytbq/markdown-explorer/actions/workflows/ci.yml/badge.svg)](https://github.com/luytbq/markdown-explorer/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/markdown-explorer)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/markdown-explorer)](LICENSE)

Browse the markdown files under any directory, in your browser. Three panes: a file tree on the left, the rendered document in the middle, and a clickable heading outline on the right.

```bash
npx markdown-explorer
```

That serves the current directory and opens a tab. Nothing to configure.

![markdown-explorer: outline, mermaid lightbox, accent-insensitive search, in-place editing, dark mode](docs/demo.gif)

## What you get

- A file tree of markdown only. Directories whose subtree contains no markdown are hidden, so you never click into a dead end.
- A filter box over the tree, on `/`. It matches loose letters anywhere along the path, so `dcgui` finds `docs/guide.md`, and it ignores accents, so `tailieu` finds `tài-liệu.md`. Clearing it puts the tree back exactly as you had it.
- The same box searches file contents, not just names: a Name / Text toggle switches it. Text mode lists the matching lines under each file, ignoring accents the same way, so `ca phe` finds a line that says `cà phê`. Clicking a hit opens the file on the section that holds it.
- Two modes for the document: read it, or edit it. Edit shows the file exactly as it sits on disk, frontmatter and HTML comments included, and saves it back. It opens on the section you were reading, with the cursor already there.
- Review comments: select a passage, right-click it, and the remark is saved into the file as an HTML comment under that passage, ready for a person or an AI agent to act on.
- Switching between files puts you back where you stopped reading, down to the pixel. If the file changed while you were away, you land on the heading you were on instead.
- Live reload. Save in your editor, the document updates, and you stay on the heading you were reading rather than being thrown back to the top.
- An outline that tracks your scroll position, including the last section of a document even when it is too short to fill the screen.
- Mermaid diagrams, syntax highlighting, tables, and GitHub-compatible heading anchors, including non-ASCII ones. A heading of `## Café Menu` gets the id `café-menu`, the same one GitHub would give it.
- A copy button on every code block and every diagram. The diagram copies its source, not the SVG it turned into.
- A lightbox on every image and diagram: click to fit it to the screen, click again for full size, panning by scroll. Images inside links stay links.
- Both side panes collapse to a rail, with `[` and `]`, or the chevron in each header. The way back stays on screen, and the choice is remembered.
- It works on a phone. Where a column no longer fits, that pane slides in over the document instead of disappearing: the document keeps the whole width, and `☰` and `≡` in the bar above it reach the tree and the outline. Picking a file or a heading gets the drawer out of the way, and your desktop column widths are left alone.
- Dark mode, following your system preference until you override it.
- Shareable URLs. `?path=docs/guide.md#setup` restores the file and the scroll position.
- Links between markdown files open in the app instead of navigating away.
- File management from the tree's right-click menu: new file, new folder, rename, duplicate, and delete (behind a confirmation). Drag a file onto a directory to move it there. All of it is off under `--read-only`, which leaves only Pin/Unpin.

## Editing

The bar above the document has two modes. **Edit** replaces the rendered page with the raw file in a plain textarea: no preview, no rich text, no markdown swallowed. What you see is what is on disk, which is the point, because that is what you are about to write back.

`Ctrl+S` (`Cmd+S` on a Mac) saves. `e` opens the editor, `Escape` closes it. Saving writes through a temporary file and a rename, the same way vim and VS Code do, so a reader on another tab never catches the document half-written.

If the file changes on disk while you have it open, the editor says so rather than choosing for you. An untouched buffer just picks the new content up. A buffer with unsaved work in it is left exactly as you typed it, and you decide whether to keep yours or take theirs. Saving on top of a file that moved underneath you is a conflict, not a silent overwrite.

`--read-only` takes the editor away entirely and gives you back the viewer.

## Review comments

Select text in the rendered document, right-click the selection and pick **Add comment** (or press `c`, or Ctrl+K, which on a passage that already has a comment edits that comment instead). What you type is written into the file, on a line of its own right under the block you selected from:

```markdown
The refund is processed quickly.
<!-- [markdown-explorer-comment] on "processed quickly": how quickly? state the SLA -->
```

The app shows each one as a card and marks the passage it quotes. Right-click either to edit or delete the comment. The **Comments** tab of the right pane lists them all; click one to scroll to it. On a touchscreen, select text and tap the **Add comment** button, or tap a card for the same menu. Shift with a right click still gives you the browser's own menu. Everywhere else it is an ordinary HTML comment, so it renders to nothing.

Every comment is one line and starts with `[markdown-explorer-comment]`, so the whole review is one search away. To have an AI agent work through it:

> Find every `[markdown-explorer-comment]` in docs/, make the change each one asks for, then delete that comment's line.

The page reloads as the agent saves, and the cards disappear as it resolves them. A line break in a comment is stored as `<br>`, and `--&gt;` stands for a literal `-->`.

Comments are safe around [md-to-docx](https://www.npmjs.com/package/@luytbq43/md-to-docx): they never reach the .docx, and they are kept out of its `@style` blocks, tables and quotes, where an extra line would change the output. `--read-only` shows comments and cannot add them.

## Usage

```
mdv [directory] [options]

  --port <n>        port to listen on (default 4321; only the default falls back if taken)
  --host <addr>     address to bind (default 127.0.0.1)
  --allow-host <h>  accept requests carrying this Host header (repeatable)
  --prefix <p>      mount the app under a url path, e.g. --prefix docs
  --serve-all       serve every file under the root, not only images
  --read-only       browse only; disable saving from the editor
  --password <p>    require this password to sign in
  --title <t>       name shown in the browser tab (default markdown-explorer)
  --no-open         do not launch a browser
  --plugin <dir>    load the plugin in this folder (repeatable, experimental)
  --plugin-opt <n.k=v>  pass an option to plugin n (repeatable)
  --plugin-api      print the plugin API versions this mdv supports, as JSON
  -v, --version     print the version
  -h, --help        show this
```

### Plugins

Plugins are experimental: the interface may change before 1.0. A plugin is a folder with an mdv-plugin.json manifest and optional server and page modules, and it runs with your full rights, so mdv loads only what you name with --plugin, and refuses a folder that another user can write to. Its views live in a dock along the bottom of the page. The interface and the rules a plugin must meet are in docs/plugin-design.md; examples/plugins/hello is a small working one.

### Update check

Once a day at most, mdv asks the npm registry for the latest published version, in the background and with a three second timeout. It is the only request the program makes off your machine, and it sends nothing but the package name. When a newer release exists, the terminal says so on startup and the footer of the explorer pane names it. It never installs anything; updating stays yours to run with npm i -g markdown-explorer.

The answer is cached in your platform's cache directory (XDG_CACHE_HOME or ~/.cache on Linux, ~/Library/Caches on macOS, %LOCALAPPDATA% on Windows). The check is skipped when CI is set, and you can turn it off with either variable:

```bash
MDV_NO_UPDATE_CHECK=1 mdv
NO_UPDATE_NOTIFIER=1 mdv
```

### Mounting under a url path

`--prefix docs` moves the whole app to `http://127.0.0.1:4321/docs/`, and nothing is served outside it. It exists for reverse proxies, where a single hostname carries several apps and this one gets a subpath rather than a subdomain:

```nginx
location /docs/ {
    proxy_pass http://127.0.0.1:4321/docs/;
    proxy_set_header Host $host;
    proxy_set_header Connection '';   # /api/events is a long-lived event stream
    proxy_buffering off;              # or live reload arrives in batches
}
```

The prefix is passed through rather than stripped, so what the browser asks for and what this server routes are the same path. Nested prefixes work: `--prefix team/docs`.

Note that a mounted app is usually a remote one, which is where `--allow-host` and the caveat below come in.

### Behind a password

`--password` puts the whole app behind a sign-in page, for when it is reachable from somewhere you do not control, such as a tunnel:

```
mdv --password 'a long passphrase' --allow-host abc.trycloudflare.com --read-only
cloudflared tunnel --url http://127.0.0.1:4321
```

A request without a session gets the sign-in page or a `401`, and that includes the scripts, the images and the live-reload stream. Signing in sets an `HttpOnly`, `SameSite=Lax` cookie that lasts a week. Sessions live in the server's memory, so restarting it signs everyone out, and the ⏻ button in the explorer signs you out yourself.

Wrong guesses are limited to 5 a minute and 30 an hour across all clients, not per address, because behind a tunnel every request arrives from the same local connection. While the limit holds new sign-ins are refused, but a tab that is already signed in keeps working, so an attacker spending the budget cannot lock you out of a page you already have open.

The limit slows guessing down; it does not make a weak password safe. Thirty guesses an hour is more than seven hundred a day, which gets through a list of common passwords in days, so use a long passphrase. `mdv` warns about a password shorter than 12 characters.

Two things from the section below still apply. Most tunnels pass their public hostname through as the `Host` header, so it needs `--allow-host`. And a tunnel serves https, where saving meets the `Origin` caveat, which is why the example above is `--read-only`.

A password on the command line can be read from the process list by other users of the machine, and it lands in your shell history.

## Security

This is a web server that reads files out of whatever directory you point it at, so the defaults matter.

It binds to `127.0.0.1` and refuses any request whose `Host` header is not a loopback name. That second check is not decoration. Binding to loopback alone does not stop a page you visit from pointing its own hostname at `127.0.0.1` and reading the responses as same-origin, which is how local dev servers have historically leaked files. Use `--allow-host` if you genuinely need another name.

Loopback is not private to you: every user on the machine can connect to `127.0.0.1`, and a client that is not a browser sends whatever `Host`, `Origin` and content type it likes. So without `--password`, the link mdv prints carries a random token (`?token=...`). Opening it trades the token for a cookie and reloads the page without it, and every request without that cookie, reads included, gets a `401`. Restarting mdv makes a new token, and the page asks for the new link. A program that runs mdv for you and restarts it can set `MDV_TOKEN` to keep one token, and so the tabs it opened, across restarts. `--no-token` turns this off, for a machine nobody else logs into.

`/files/` serves images only. `--serve-all` opens it to every file under the root, which also means `.env` and `.git/config` become readable over HTTP. Turn it on when you know why you want it.

Every path from the browser is resolved and then checked for containment by path segment, after `realpath`, so neither `../` nor a symlink pointing outside the root will escape. Requests that try get a `403`, never a `404`, so the response cannot be used to probe for files outside the tree.

Saving is not the only write: creating, deleting, creating a folder, duplicating, renaming, and moving are writes too, and the `Host` check above protects none of them. Any page on the web can `PUT` or `POST` to `http://localhost:4321` with a Host header that is entirely legitimate; CORS stops it reading the answer, but the write would still land. So every write is refused unless its `Origin` is this server's own, and unless its content type is `application/json`, which forces a cross-origin caller into a preflight that is never answered. Every one resolves its path inside the root first, the file operations require a markdown extension, and a save refuses to create a file the way create refuses to overwrite one. `--read-only` turns all of them off, and the tree's menu falls back to Pin/Unpin, which never touch the server.

That `Origin` check is also the thing to know before putting this behind an HTTPS reverse proxy. The origin it expects is derived from the request's own `Host`, with the scheme hard-coded to `http`, because that is what this server speaks. A browser at `https://docs.example.com` sends `Origin: https://docs.example.com`, which does not match, so reading works and every write returns `403`. Terminate TLS in front of a `--prefix` mount and the editor stops saving. Reading is unaffected, and `--read-only` is the honest configuration for that setup today.

`--password` is not encryption. Over plain http the password and the session cookie cross the network in the clear, so put it behind something that terminates https, which a tunnel does.

Rendered HTML is not sanitised, because `html: true` is what makes real documents render correctly. Scripts are what a Content-Security-Policy is for: the page runs only scripts from its own `/static/` folder and its own inline scripts, by hash, so a `<script>`, an `onerror=` or a `javascript:` link in a document shows up and does nothing, and so does an `<iframe srcdoc>` that tries to load a script from `/files/`. The page refuses frames and embedded objects, and refuses to be framed. Three tags reach past their own element to the whole page and are shown as written instead of taking effect: `<style>` (it could restyle mdv's own buttons), `<meta>` (a refresh would navigate the page away) and `<link>`. The document's box clips what it paints, so a `position: fixed` element in it cannot sit over a button outside it, and a tag that would reach the top layer above every other element (`popover`, `popovertarget`, `interestfor`, `command`, `commandfor`) is shown as written. Text a document hides with `style=` (zero size, transparent, off the page) is left out of a comment's quote. Files under `/files/` come with `Content-Security-Policy: sandbox`, so an svg or, under `--serve-all`, an html file opened on its own runs with no scripts and no access to this server; PDFs are the one exception, since Chrome will not show a sandboxed pdf. An image name that is a symlink to another kind of file is refused without `--serve-all`. Under `--serve-all`, anything that is not an image, a pdf or a `.txt` is sent as an `application/octet-stream` download. Every response carries `X-Content-Type-Options: nosniff`. What a hostile document can still do is plain html and `style=`: show remote images, which tells their host the document was opened, colour text like the background, and lay out content that imitates the interface inside the document's own box.

## Requirements

Node 20 or newer. Linux, macOS and Windows.

## Development

```bash
npm install
npm test              # unit and server tests, no browser needed
npx playwright test   # browser tests: scrollspy, live reload, mermaid
```

Mermaid is vendored as a single self-contained 3.4 MB file under `public/vendor/`, rather than taken as a dependency. Depending on it would pull 111 packages and 154 MB onto every user of a CLI that needs exactly one browser bundle. To update it:

```bash
npm run vendor:mermaid          # latest
npm run vendor:mermaid 11.16.0  # a specific version
```

The script refuses to vendor a build that contains a dynamic `import()`, since that would mean the bundle is no longer self-contained.

## License

MIT. Bundled mermaid is MIT too; its license travels with it in `public/vendor/mermaid.LICENSE`.
