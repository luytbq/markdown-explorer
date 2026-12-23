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

The browser side is an ESM module, public/app.js, that fetches JSON and drives three panes, plus public/comments.js, the DOM-free half of review comments. The server never renders a page: it serves public/index.html, and under --password public/login.html, both byte for byte.

Reading is GET. The writes are: PUT /api/file saves, POST /api/file creates an empty document, DELETE /api/file removes one, POST /api/folder creates a directory, POST /api/duplicate copies a document within its directory, POST /api/rename renames one within its directory, POST /api/move carries one into another directory. They all share the same locks, in the same order (read-only, Origin, content type, then the path), and nothing else in the program writes. POST /api/login and /api/logout are the two POSTs that are not writes: they touch sessions, never the disk, and stand outside the Origin lock for a reason given below.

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

### PUT refuses to create, POST refuses to overwrite

A save that races a deletion must land as a 409, never as a quiet resurrection, so PUT demands the file already exist. Creation is therefore its own request, and it holds the mirrored promise: POST /api/file opens with the 'wx' flag, so existence and creation are one syscall and two racing creates cannot both win. Each endpoint's refusal is the other one's contract.

A rename carries the same optimistic lock a save does: the version of the source file rides in the body, and a file that changed since the reader looked at it is a 409, not a move.

### safeResolve canonicalises the one name a rename must keep literal

safeResolve realpaths, and on APFS and NTFS the realpath of "Readme.md" is the on-disk "README.md". Resolve a rename's destination through it and a case-only rename quietly becomes a no-op rename of the file onto itself. So handleRename uses safeResolve on the destination for containment only, and rebuilds the name it actually writes from the literal final segment, joined onto the vetted source directory, with a dirname comparison after the join to catch a segment that smuggled a separator the platform understands.

The "target already exists" check has the same filesystem to survive: stat(readme.md) answers for README.md, so existence alone would refuse the case-only rename against the very file being renamed. The check compares identity instead, dev+ino as bigints, and only a target that is a *different* file is a 409. Both halves fail on a case-insensitive filesystem only, so a green Linux run says nothing about them; macOS CI or a local mac run is what exercises them.

### Our own rename comes back as a deletion

The watcher cannot tell a rename from a deletion: the old name is simply gone. A deletion event carries no version (there is nothing to hash), so the version trick that lets the client ignore its own save cannot work here. Instead the client sets state.renamePending around the rename request and swallows a deletion event for exactly that path.

The flag looks redundant, because state.path is updated as soon as the 200 lands and the stream handler already ignores events for other paths. It is not: the watcher debounces 100ms, and a response slower than that arrives after the deletion event, which then lands on a page that still believes in the old name. The e2e test pins this by holding the 200 in page.route until the watcher has spoken; remove the flag and the reader is told their file was deleted by their own rename.

### The inline input lives inside the tree it cannot survive

The filter box solved "renderTree wipes #tree on every poll" by living outside #tree. The new-file and rename input belongs to a row, so it cannot. The answer is inverted instead: while state.treeEditing is set, loadTree still polls and still stores the fresh tree, but does not render it; closing the input, by commit or by escape, applies the deferred render. Pinned by an e2e test that must wait for the poll's /api/tree response before asserting the input still holds its caret, because an assertion that races the fetch passes with the guard removed, which is how the first version of that test was caught lying.

Every write invalidates the server's one-second tree cache (clearTreeCache in the handlers), because the client refreshes the explorer immediately after a create or rename, and a refresh inside the cached second would hand back the tree from before the write. The test that pins this has to GET /api/tree once *before* the write, since the cache only holds what has been asked for.

A rename of the open file also moves the client state keyed by path: the scroll-memory entry, state.path, the URL (replaceState, the document did not change, only its name), and the event stream. A dirty editor refuses the rename outright, so an unsaved buffer can never point at a path that no longer exists.

### A pinned tab is pruned by the tree, so a rename must move its pin first

The pinned-file tabs (mdx:pins in localStorage, keyed by root like mdx:expanded) are client-only bookmarks: nothing about them touches the server, which is why pinning is the one thing the tree's context menu still offers under --read-only. Every loadTree prunes pins whose file is absent from the tree, so a tab can never point at a 404. That prune is also a trap: renameTo refreshes the tree after a rename, so it must move the pin to the new name *before* that refresh, or the prune reads the old name as a deletion and the pin is not renamed but silently lost. Pinned by an e2e test that goes red if the remap moves below the loadTree.

The bar itself (#tabbar) sits outside #content like the mode bar, hidden entirely while nothing is pinned. Appearing or vanishing therefore reflows #content with no scroll event, which is the drawer-toggle problem again, answered the same way: renderTabs calls updateSpy after the same 200ms. Tab labels are basenames until two pins collide, then each shows its parent directory, and the collision is recomputed per render so unpinning one collapses the other back.

### Move is a rename that crosses a directory, and that is why it is a second endpoint

Rename and move are one fs.rename with one optimistic version lock, and refuse to clobber a file that is not the source under another spelling; relocate() in server.js is that shared tail, and handleRename and handleMove differ only in how they build the destination before calling it. They stay two endpoints because /api/rename deliberately refuses to leave a file's directory (a cross-directory rename is a 400), and both that refusal and the within-directory realpath rebuild are pinned. handleMove rebuilds the destination from the literal final segment joined onto the *destination* directory that safeResolve vetted, with the same basename check against a smuggled separator, and leans on relocate turning a rename onto a missing directory into a 404 rather than pre-checking it.

On the client the mirror is applyRelocated: the reading position, the pin, and - if it is the open file - state.path, the url and the event stream all move by path, and rename and move both go through it, so a move updates exactly what a rename does. A move is driven by a drop, not by the inline input, so moveTo raises its own banner on failure instead of returning a message; the dirty-buffer refusal is duplicated onto dragstart *and* moveTo, because a drop can still arrive after a drag the guard let start.

### Delete carries no version, and the open file's own deletion is swallowed

A save and a rename lock against a version; a delete does not. Deleting is "make it gone" whatever the contents now are, and the reader has already confirmed it in a banner, so demanding the on-disk version match would only turn a file that changed underneath into a confusing refusal. handleDelete is files only: it is a plain fs.rm, and a directory's EISDIR/EPERM is the fence, because the tree offers Delete on a file row alone.

Deleting the open file is the one that bites: the watcher reports it as a deletion on that file's own stream, and announcing "this file was deleted" to the reader who just deleted it is absurd. So deleteFile closes the stream and nulls state.path before the event can land, and empties the pane. Pinned by an e2e test that deletes the open file and asserts the pane says "Pick a file", never "was deleted".

### New folder chains into a new file, because an empty directory is invisible

The tree prunes directories whose subtree holds no markdown, so a folder just created is not in it. startFolder therefore creates the directory and then chains straight into startCreate for a file inside it, and that new-file input is hosted by ensureDirNode, which synthesizes a transient <details> for the folder under its nearest real ancestor. The real folder and file arrive together on the loadTree that the file's creation triggers, and the synthetic node is thrown away with the rest of the old tree. The chain is deferred a macrotask (setTimeout 0), because openTreeInput tears its own input down after commit resolves, and opening the next input inline would have that teardown close it immediately. Escaping the file step leaves an empty folder on disk; it stays invisible until any file lands in it, which is honest for a markdown explorer.

### Duplicate keeps its prefilled name, unlike rename

The inline input treats "the name is unchanged" as a cancel, which is right for rename: renaming a file to its own name is a no-op. Duplicate prefills the input with the suggested copy name (guide.md -> guide-copy.md, then -copy-2, skipping what the directory already holds), and there the prefilled name *is* the wanted one, so startDuplicate passes sameIsCancel:false and folders pass appendExt:false so a directory name keeps its bare form. The server copies with the 'wx' flag, so an existing target is a 409 and two racing duplicates cannot both win, exactly as create does.

### A textarea rewrites your line endings

The HTML spec has a textarea normalise its API value: CR and CRLF both come back as LF. Read a CRLF file into the editor, read .value back out, write it, and every line of the file has changed while the reader touched one word. On a Windows checkout that is a diff that touches the whole file.

The browser cannot fix this, because by the time the value exists the newlines are already gone. So /api/raw reports the eol it found, the client hands it back on save, and the server puts it on again. detectEol is majority-rules, so one stray CRLF in an LF file does not flip it.

### markdown-it hands you percent-encoded urls

By the time a renderer rule in render.js sees an href or src, markdown-it's normalizeLink has already percent-encoded it. Decode once before resolving, encode once after. Encoding twice turns café-menu.png into caf%25C3%25A9-menu.png and a 404. Decoding first also means an obfuscated %2e%2e%2f becomes ../ and is rejected in render.js rather than reaching the server disguised.

### html: true lets a placeholder hide the rest of the page

render.js keeps html on, because review comments and details/summary need it. The price is that `--title <title>` in plain prose reaches the browser as a real title element, and title, textarea, style, script and the other raw-text elements take every byte up to their own end tag as text: without one, the document after the placeholder is gone from View while Edit shows it all. So an inline raw-text tag is always escaped (html_inline is one tag per token and cannot see a closer later in the paragraph), and in an html block only an unclosed one is, so a real style or script block keeps working.

The same hole has a second door: markdown-it runs an html block that opens with `<!--`, `<script`, `<style`, `<textarea`, `<pre`, `<?` or `<!X` to the end of the file when its closer never comes, and passes it out raw. The wrapped html_block rule refuses such a block, so the line is read as prose and escaped. An unclosed `<!--` inside an html block of another kind is escaped by the renderer. Closed comments are skipped by that scan on purpose, because a review comment's text is read from the comment node and would come back as entities.

### The watcher watches the directory, never the file

fs.watch on a file stops firing after the first atomic save, and vim and VS Code both save atomically (write a temp file, rename over the target). watcher.js watches the containing directory and re-stats the file on any event.

It also ignores the filename argument entirely, because Node documents it as possibly null depending on the platform. A stat is cheap and always right.

Subscribing to a file that is already gone reports the deletion immediately: no watch event will ever fire for something that already happened.

Saving from the browser goes through the same door: write.js writes a temp file and renames over the target, which is what vim does, which is what the watcher was already built to survive. The temp name starts with a dot so tree.js's dotfile filter keeps it out of the explorer, and the old file's mode is copied onto it before the rename, because rename gives the replacement default permissions and a document that was not group-readable should not become so because someone fixed a typo in it.

### A watch event carries the version, and that is how a save is told from a stranger

The watcher cannot know who wrote the file, so the browser's own save comes back to it as a change like any other. Without something to tell the two apart, every save would raise "this file changed on disk" against the person who changed it.

The something is version: a sha256 of the contents, computed in write.js, and the single notion of version in the app. It is the optimistic lock on a save, the receipt a save comes back with, and the field on the watch event. The client ignores an event whose version is the one it just wrote.

It is a content hash rather than an mtime because mtime is one-second granular on some filesystems, so two writes in the same second with the same size are indistinguishable, and that is precisely the case an editor has to get right.

Detection in watcher.js is still a stat, and still cheap. The hash is only paid for once the stat has already said the file really changed.

### The order inside loadFile in public/app.js is load-bearing

```
capture position --> fetch --> innerHTML --> pushState --> await mermaid --> applyScroll --> updateSpy
```

pushState must come before updateSpy, because updateSpy's replaceState writes the current path into whatever history entry is current, which is otherwise still the previous document's. It must also come before the mermaid await, or a reader who presses back while a diagram renders goes back past an entry that does not exist yet.

applyScroll must come after mermaid, because diagrams render asynchronously and change the page height.

Two loads can be in flight at once (click a file, then another). A generation token makes stragglers bail at each await. Without it the overtaken load's last act, connectEvents, points the live-reload stream at a document that is no longer on screen.

### Scrollspy

It is a rAF-throttled linear scan, not an IntersectionObserver. A final section shorter than the viewport never crosses an observer band, so the last heading would never highlight. The scan needs its own bottom clamp for the same reason.

Two things must recompute it besides scrolling: when the post-outline-click suppression window lifts (a scroll that landed inside the window was swallowed and nothing else will fire), and after a drawer toggle (the content column reflows, and no scroll event fires).

That second claim holds only while the reflow stays inside the viewport. Chrome's scroll anchoring compensates for content that changes height above the viewport top, and the compensation fires a scroll event, which re-runs scrollspy on its own. The e2e fixture keeps every paragraph before the parked heading to a single line so the only paragraph that can rewrap is the one below the fold. Reword that prose so an earlier paragraph gains a line and the drawer-toggle test starts passing with its fix removed, which is how it was caught.

setActive uses replaceState, never pushState. Scrolling one long document would otherwise stack dozens of history entries.

### Scroll memory

positions in app.js remembers scrollTop, scrollHeight and the active heading id per file, in sessionStorage keyed by root. Restoring prefers exact pixels when scrollHeight still matches, and falls back to the heading when it does not. scrollHeight, not mtime, is the signal: it measures the thing that makes scrollTop meaningful, so it also catches a window resize.

An explicit anchor beats the remembered position, but a hash that scrollspy wrote on the way out does not. They are told apart by whether the hash equals the remembered heading id.

### The document pane measures zero while the editor is open

Edit mode hides #content with display:none, and #content is the scroll container everything measures against. A hidden element has no box, so scrollTop reads 0. Measured, in both Chromium and Firefox.

capturePosition therefore returns early in edit mode. It has to: pagehide calls it, so closing or reloading the tab mid-edit would otherwise write "the reader was at the top of the file" into sessionStorage over a perfectly good position. That one is pinned by an e2e test, and removing the guard turns it red.

Coming back the other way, both engines hand the pane its scroll offset back when it stops being display:none. Which means the explicit restore in exitEdit, and the capture: false it passes loadFile, are no-ops in both, and no test in this repo can make them fail. They stay anyway: nothing in the spec promises that restoration (scrollTop is defined to return 0 for an element with no box, and says nothing about what happens when the box returns), and a browser that starts the pane at zero would drop the reader at the top of the document every time they glanced at the source. WebKit could not be measured here; it is a supported platform.

Do not "simplify" those two lines away because the tests stay green. That is what this note is for.

### The editor owns its own reloads

reloadCurrent re-renders the document, and in edit mode that would take the buffer with it. So an open editor intercepts everything that would otherwise re-render: the watch event, the theme toggle's mermaid repaint, and the event-stream reconnect. Each one either updates the buffer, raises a banner, or does nothing, and marks the view behind the editor stale so it is rebuilt on the way out.

An unsaved buffer is never overwritten by anything the reader did not ask for. A save that lands on a file which moved underneath it is a 409, and the 409 carries the version to save against, so "overwrite it" is one click and still an explicit act.

### Entering edit lands on the line you were reading, and neither half is free

The view is rendered HTML and the editor is raw markdown; they share no geometry, because a diagram is tall rendered and three lines in the source, and a paragraph is one long source line that wraps. The active heading alone is not enough of a landmark: deep inside a long section it throws the reader back to where the section began, and in a document with a single title heading that is the top of the file.

So render.js puts the source lines of every block on its element, data-line and data-line-end (end-exclusive), from markdown-it's token.map in a core rule. readingAnchor finds the block the top edge of the view cuts through and how far into it the edge falls, or how far across the margin to the next block, and openAtReadingPosition carries that fraction across to the same lines in the editor. Two places need the lines put on by hand: a fence, because markdown-it returns a highlighter's `<pre>` as it is and drops the token's attributes, and a mermaid block, which our own fence rule renders. render.js parses the frontmatter-stripped body, so lines are body-relative until env.lineOffset adds back the stripped count; forget it and the caret lands in the frontmatter. test/render.test.js pins both. Heading lines come out of the same parse with the same offset, and a search hit still jumps by them.

The editor carries the view's bottom padding (60vh, 40vh on a phone). The view can scroll its last lines to the top of the pane, and an editor that could not would clamp short of the line the reader was on; the e2e test for this goes red on the padding alone.

Scrolling a textarea to a line needs a measuring mirror, a hidden div with the textarea's font, wrapping and content width, because line number times line height drifts the moment a long line soft-wraps, which markdown does constantly. The width is clientWidth minus padding, so it matches the real wrap once a scrollbar has narrowed it. scrollTop is set after focus(), because focusing a textarea whose caret is still at 0 can scroll it back to the top.

### A copy button cannot live inside the pre it copies

Two unrelated reasons, one conclusion, which is why decorateCodeBlocks wraps every pre in a div and makes the button a sibling rather than a child.

The pre is the horizontal scroll container. An absolutely positioned child of a scroll container is positioned against the content and scrolls with it, so the button slides off to the left the moment the reader drags a long line sideways, which is the exact moment they wanted it. Pinned by an e2e test that scrolls the block and asserts the button has not moved.

And mermaid reads the element's textContent as the diagram definition. A button in there puts the word "Copy" into the graph.

decorateCodeBlocks also has to run before renderMermaid, and that is the third thing. mermaid.run replaces the element's content with the rendered SVG, and the diagram source is gone: textContent afterwards is the stylesheet mermaid injects into the SVG, beginning "#mermaid-1784003312619{font-family:". So the source is taken while it still exists and kept in the pre's dataset, which survives because mermaid replaces the content and leaves the element and its attributes alone. A copy button that reads textContent when it is clicked copies that stylesheet, and there is a test that goes red if it does.

The wrapper carries the margin the pre used to have and the pre gives it up, so a decorated document is exactly as tall as an undecorated one. The scrollspy and drawer fixtures are calibrated against that height.

### A review comment is one line of the source, and where that line goes is render.js's decision

public/comments.js owns the text of a comment and is free of DOM so node:test can reach it; app.js owns the selection, the composer and the cards. There is no endpoint for it: a comment is a GET /api/raw, a splice, and the editor's own PUT, so the version lock, the eol round trip and the Origin lock all come for free.

The format answers to md-to-docx as well as to this app. md-to-docx drops an HTML comment only when it *starts a line* (mid-line, or behind a `>`, it is printed into the .docx), and reads one whose text starts with @ as a directive. So a comment is always alone on its line and always starts with the bracket. One line rather than several, because resolving one means deleting a line, and because a blank line inside a multi-line comment in a list item ends the item and leaks the rest as text.

notePlaces in render.js works out, for every block, a line where the comment changes nothing: after the outermost table or blockquote, inside the list item it belongs to (hence the indent; at column 0 it would end the list), above the items nested under it, and before a fence that never closes. clearOfStyle in comments.js then moves it out of an md-to-docx @style paragraph, which would otherwise swallow it as text. To check a change to either, insert a comment at every place of a pile of real documents and compare md-to-docx's parseMarkdown output, and the html with comments stripped, before and after: both must be identical.

Raw html blocks have no element to carry data-line, and cannot be wrapped because `<details>` opens in one block and closes in another. Their lines travel in an `<!--mdx-lines {...}-->` comment node just ahead of them.

Cards are found by walking the rendered DOM for comment nodes, not by searching the source, which is why an example inside a code fence never becomes one. They sit inside #doc and are not prose, so everything that reads the document's text goes through walkProse, which skips them.

Saving a comment reloads the document holding scrollTop, where a live reload goes to the active heading and would throw the reader back to the top of the section after every remark. The watcher's echo of the write must therefore never reach reloadCurrent, and it can arrive in two windows: before the PUT has answered (state.commentWrite) and while the reload's own fetch is out (state.viewVersion, claimed as soon as the PUT answers). Each has its own e2e test.

Adding, editing and deleting are the ctx-menu's, opened from #doc, and it only replaces the browser's menu where it has something to offer: on the selection, on a card, or on a marked passage. The selection is read at pointerdown, not at contextmenu, because macOS selects the word under a right click before contextmenu fires, and reading it then would take the browser's menu away from every word on the page.

Touch cannot use any of that: iOS Safari never fires contextmenu, and on Android the long press that does is how text is selected. There a selection raises #comment-button at the foot of the screen, and a tap on a card or marked passage opens the same menu. Which of the two applies follows the last pointer's type, not the screen width. startComment opens the composer without awaiting anything, because iOS raises the keyboard only for a focus() inside the tap.

The Comments tab of the right pane is built from the same cards renderComments makes, so the list and the page cannot disagree. Which tab is open is deliberately not persisted: the outline is the default.

The composer lives outside #doc and keeps the source it was opened against, so a file that changes while somebody is typing costs them nothing: followBlock finds the same block at its new line, and only a block that was itself rewritten is refused, with the text still in the box.

### The clipboard is not always there

navigator.clipboard exists only in a secure context. localhost and 127.0.0.1 count as one, so the default setup never notices. But --host and --allow-host exist so somebody can read this from another machine, and http://192.168.1.5:4321 is not a secure context: navigator.clipboard is undefined, and a copy button built on it alone does nothing at all, in silence, for exactly the people who asked for that setup.

So copyText falls back to a staging textarea and document.execCommand('copy'). It is deprecated and it works everywhere. Pinned by an e2e test that deletes navigator.clipboard before the app loads.

### An overlay's id is one heading away from being stolen

Heading ids are user content: slugify turns "# Lightbox" into id="lightbox" and "## ctx menu" into id="ctx-menu", the very ids the lightbox overlay and the context menu use. An unscoped `#lightbox { position:fixed; inset:0 }` therefore turns that heading into a fullscreen overlay the moment somebody writes it, which is exactly how the lightbox e2e fixture found it. Both overlays are direct children of body and no rendered heading can be, so every rule is scoped `body > #lightbox` / `body > #ctx-menu`, and the fixture keeps its colliding "# Lightbox" title on purpose: unscope the rules and the whole spec goes red. getElementById lookups are safe the other way round, because document order puts the heading first and the app holds direct references to its own overlays.

The lightbox itself lives outside #doc, so a live reload or theme repaint replacing the document cannot take it down; what it shows is its own copy, and a mermaid clone's url(#id) references resolve against the original SVG's defs, which still exist behind the overlay. Its Escape handler is added on open and removed on close, so it never joins the registration-order contest the ctx-menu handler documents. The `e` shortcut checks the overlay is closed before entering edit, and the test that pins it counts /api/raw fetches through an in-page wrapper rather than asserting the editor stayed hidden: enterEdit awaits the fetch before showing anything, so the hidden-assertion races it and passes even with the guard removed, twice, in two different ways, before the counter version went red honestly.

### Mermaid is vendored, not depended on

Depending on mermaid pulls 111 packages and 154 MB to serve one self-contained 3.5 MB browser bundle. public/vendor/mermaid.min.js is copied out of the tarball by scripts/vendor-mermaid.mjs, which refuses any build containing a dynamic import() because that would mean the bundle needs its 542 sibling chunks. It is loaded lazily, only for documents that actually contain a diagram.

### Test layout

npm test runs bare `node --test`, with no path argument. Node's discovery treats every .js file inside a directory named test as a test file, which is why the Playwright specs live in e2e/ rather than test/e2e/. Passing a glob breaks on Windows (cmd.exe does not expand it) and passing a directory is read as a module path.

Server-side tests are node:test with no dependencies and run on all three operating systems in CI. Browser tests are Playwright, Linux only, and cover the behaviours node:test cannot reach: scrollspy geometry, live reload with a document that reflows, the drawers, and the phone layout, whose whole mechanism is a media query and would therefore pass at the default 1280px with the feature deleted.

### CLI flags

node:util parseArgs has no --no-<flag> support. --no-open is declared as its own boolean option; declaring open and hoping does not work, it throws at startup.

### Security defaults

The server binds loopback and rejects any Host header that is not a loopback name, which is what actually stops DNS rebinding from a page the user visits. /files serves images only. Both open up behind --serve-all and --allow-host. Rendered HTML is deliberately not sanitised; the threat model is documented in README.md.

--password gates every route behind a session, sign-in excepted, and changes neither the Host check nor the Origin lock: a tunnel still needs --allow-host, and an https one still cannot save.

Saving is on by default and closes behind --read-only, along with every other write: create, delete, create-folder, duplicate, rename, and move. All are guarded by Origin rather than by Host, all pass safeResolve before they reason about the path, and save itself refuses to create files: a PUT to a path that is not already there is a 409, not a new document. The client asks /api/config once at boot so --read-only takes the Edit button off the bar, and the tree's context menu down to Pin/Unpin alone, instead of leaving either there to earn a 403.

### The update check is the one request that leaves the machine

src/update.js asks registry.npmjs.org for the latest version, at most once a day, cached in the platform's cache directory. Every failure in it is silent, because an offline reader or an unwritable cache must never stop the server or print anything. It answers synchronously from the cache, so the page opened right after startup already knows, and /api/config calls latestVersion() per request rather than reading it once, because the background refresh lands after createApp has returned. It is off under CI, MDV_NO_UPDATE_CHECK and NO_UPDATE_NOTIFIER, and test/cli.test.js sets MDV_NO_UPDATE_CHECK so no spawned test reaches the registry. It never installs anything: the CLI does not know whether it came from npm, pnpm, npx or a project's node_modules, so updating stays the reader's command to run.

### --prefix is a url namespace, and it must never become a path

--prefix mounts the whole app under a url path, for reverse proxies that give this
one a subpath instead of a subdomain. normalizePrefix lives in server.js and not in
paths.js, and that placement is the whole idea: the mount point is only ever
compared against a request's pathname and printed, and nothing joins it onto
anything on disk. It is stripped at the top of the request handler, before any
routing, so every rule below it sees the pathname it would see unmounted, and the
`path` query parameter that safeResolve vets is untouched by it. An escape under a
mount point is still safeResolve's 403, not the router's 404, and there is a test
for exactly that.

It is restricted to unreserved url characters so it needs no escaping wherever it
is compared, printed, or put in a Location header, and an all-dots segment is
refused - harmless, since it never reaches the filesystem, but a mount point that
reads like a traversal is only ever a confusion. The cli normalises before starting
anything, so a bad mount point is exit 2 rather than a 404 the reader cannot
explain, and createApp normalises again because normalizePrefix is idempotent and
one door is better than two.

The strip requires the separator (`startsWith(mount + '/')`) as a statement of
intent, not as a fix: every route below it begins with a slash, so a strip that
forgot the separator would land on a remainder that starts with some other
character and 404 anyway. No test can pin it, and the one that looks like it does
says so in a comment.

### Nothing tells the browser where the app is mounted

public/index.html is served byte for byte off disk, so it cannot be told the mount
point, and templating it would end "the server never renders a page". So the two
directions are answered separately.

index.html reaches style.css and app.js with *relative* urls, which resolve against
the document's own url. That works from `/docs/` and not from `/docs`, which is why
the server redirects the bare mount point to its trailing slash. Delete that
redirect and the mount point still serves a page, silently unstyled and dead,
because both assets resolved one level too high.

app.js then derives everything else from import.meta.url: static/ sits one level
under the mount point, so `new URL('..', import.meta.url)` is it, and api() places
every request against that. Derived rather than fetched, because a mount point that
arrived in a response could not be known until that response landed, and the
request for it would already need to know it - /api/config cannot bootstrap the
prefix it is itself fetched through.

Every route in the app is a query and a hash: urlFor returns `?path=...`, and every
pushState and replaceState goes through it, so the path never moves off the mount
point once the page is loaded. render.js relies on the same thing - the `?path=`
href it gives a markdown link is query-only and must *not* be prefixed. The /files
urls it emits for images and non-markdown links are the one thing in a rendered
document rooted at the origin, so they are the one thing that takes env.prefix.

The e2e spec for this watches the network rather than the screen: a call site in
app.js that kept its rooted url is a request for the unmounted spelling, which is a
404 by construction, so asserting no response was >= 400 catches a missed one even
where the feature it belongs to has no assertion of its own. That is what caught
each of the thirteen while they were being moved.

### A mounted app is usually a proxied one, and Origin does not know about proxies

originAllowed derives the origin it expects from the request's own Host with the
scheme hard-coded to http, because that is what this server speaks. Terminate TLS in
front of it and a browser at https://docs.example.com sends that as its Origin,
which does not match http://docs.example.com, so reading works and every write is a
403. --prefix does not cause this - it is --allow-host's, and it predates the flag -
but --prefix makes it near certain to be met, because a mount point is what you use
when something is in front. It is documented in README.md rather than worked around:
trusting X-Forwarded-Proto would reopen the door the Origin lock closes, so the fix,
if it is wanted, is an explicit flag naming the public origin.

### --password is a gate in front of the router, and sign-in stands outside the Origin lock

src/auth.js owns sessions; server.js asks it one question per request. The order in the request handler is Host check, mount strip, the gate, then routing. The gate runs before the write routes, so a write without a session is a 401 before originAllowed has looked at it. test/auth.test.js pins that with a PUT carrying no Origin, which would be the lock's 403 if the gate ran later.

The sign-in page is answered in place, a 401 with public/login.html at / and /index.html, rather than a redirect to a url of its own, so the ?path= and the anchor the reader arrived with are still in the address bar when location.reload() lands them on the app. login.html inlines its style and script because /static/ is behind the gate too.

POST /api/login and /api/logout deliberately skip originAllowed. That lock guards a credential the browser attaches on its own, and a sign-in brings its own, so forging one needs the password it would be guessing. The lock's origin is also hard-coded http, so it would refuse every sign-in through an https tunnel, which is the setup this flag exists for. The json content type still applies to both.

The guess limit is global, not per address, because behind a tunnel every request comes from loopback. auth.attempt checks the limit, compares, and counts a failure in one synchronous call, and handleLogin calls it only after the body has been read. Nothing may await between the check and the count: every request waiting at that await passes a check made before its own failure is counted, so a client that sends its headers, holds a thousand bodies back and releases them together gets a thousand guesses answered. That is why auth.js exports attempt and not the check and the compare separately. test/auth.test.js holds bodies back exactly that way; the green tests beside it send headers and body in one packet and pass with the race wide open. A limited attempt is neither compared nor counted, and the limit never looks at an existing session, so spending the budget locks out new sign-ins, never the owner's open tab.

The cookie name carries the listening port, because cookies ignore ports and two instances on one machine under one name would sign each other out. Its Path is the mount point. Sessions are in memory, so a restart signs everyone out.

On the client a 401 from the tree poll or a save goes to sessionEnded: a clean page reloads onto the sign-in, a dirty buffer gets a banner instead, because a reload would throw the buffer away. The e2e specs end the session through page.request, which shares the page's cookies, and fire a focus event to run loadTree rather than wait out the ten-second poll.

### The toggle event of a details is queued, and the tree filter has to know that

Filtering opens every directory on the way down to a match. Measured: the toggle event of a details is queued rather than fired in place, so even setting open while building the node, before the listener exists, still reaches that listener afterwards.

The listener is the one that persists which directories the reader had expanded. So without a guard, one keystroke in the filter box writes the filter's own expansion into localStorage, permanently: close a directory, search for something, clear the search, and it is open again, for good.

treeNode captures `filtering` in the closure rather than reading state.query inside the listener, so the answer cannot change between the render that opened the node and the task that reports it. Pinned by an e2e test that closes a directory, filters, clears, and demands the directory still be closed.

markActiveFile opens the ancestors of the current file, and lands in the same listener. That one is deliberate: navigating into a directory is a reason to remember it open.

### The filter box lives outside the tree it filters

renderTree calls replaceChildren on #tree, and loadTree polls every ten seconds. An input inside #tree would lose its focus and its caret out from under whoever was typing into it, every ten seconds, but only when the tree actually changed, which is exactly the sort of thing that survives review and shows up as a bug report about "the search box eats letters".

renderTree also reads state.query rather than being handed a tree, so a rebuild reapplies the filter instead of dropping it.

### The search box survives a reload, and only a reload

The box's query and its mode (Name or Text) are kept in sessionStorage under mdx:search:<root>, the scroll memory's storage and key discipline. sessionStorage rather than localStorage because a reload is the reader's own tab carrying on, while a new tab that opened already filtered by an old search would read as a tree missing its files; there is an e2e test that goes red on localStorage. Not the url either: every keystroke would be a pushState or a replaceState through urlFor, for the sake of sharing a link nobody asked to share.

restoreSearch runs inside the first loadTree, right after state.root is known and before that call's renderTree. Restoring in init, after loadTree returns, shows the unfiltered tree for a beat first. A restored Text search runs immediately rather than through the debounce, since nobody is typing.

Escape clears through applyQuery, which saves the empty query. The test for it searches in Text mode on purpose: a name filter saves through applyQuery too, so a test that typed one would pass with the save on clear removed, because nothing would have been stored to clear.

### A subsequence over a whole path matches nearly everything, so it has to be ranked

Matching the query as a subsequence of the whole path is what makes "dcgui" find docs/guide.md, and on a real tree it is generous past the point of use. Measured against ~/projects/onepay, 463 markdown files: "anhnt" matches 41 of them, and 2 are the directory actually called anhnt. Pruning alone left those 2 exactly where the alphabet put them, which was last, under thirty-nine paths that merely happen to spell a-n-h-n-t along their length.

So a match carries a score. Contiguity dominates it, then a hit that begins where a human would begin a word (start of a segment, or after one of `/ - _ .` or a space), then the name over an ancestor directory; a path segment that *is* the query outranks all of it, and length and depth are tie-breaks small enough never to outweigh a reason above them. A directory takes its best child's score, siblings sort by it, and the sort is stable over a tree the server already sorted by name, so ties keep the alphabet. The shape of the tree is untouched: this reorders siblings, it never flattens.

fuzzyMatch also had to stop being greedy. Leftmost-greedy takes the earliest letter rather than the best one, so against `…-visa-network-token/task/anhnt/HANDOFF.md` it spends the a on "visa" and the n on "network" and reports a run scattered over the path, with nothing landing in the basename at all - which is a row the reader is shown with no letters picked out and no way to tell why it matched. Each hit is therefore walked back rightwards from the last, as far as the one before it, which finds the contiguous run wherever one exists. The two are separate fixes with separate e2e tests, and each test goes red on its own when its half is reverted.

Directory rows are emboldened now, by the hits of their best child that fall inside their own segment of that child's path. They could not be before, because a directory had no match of its own, only children that did.

### The filter folds accents, where paths.js must not

fold() strips diacritics and lowercases so that typing tai lieu finds tài-liệu.md, which is the only way anyone actually types a Vietnamese filename.

That is the exact opposite of the rule in paths.js, and the difference is what the string is for. paths.js resolves a name to a file on disk, where the NFC and NFD spellings of café.md are two different files, so normalising there ENOENTs on the names it looks like it is helping. Nothing in the filter ever opens anything: it compares text for the reader's eyes, and node.path, untouched, is still what fetches the document. Same licence slugify has in render.js, for the same reason.

fold returns an array of code points, one out for each one in, and normalises to NFC first. That is what keeps a match index found in the folded path usable as an index into the name being displayed, which is how the matched letters get emboldened. A filename off macOS arrives decomposed, and there é is two code points, so without the NFC the highlight lands on the wrong letter.

The fold is also the entire cost of filtering, and it is cached for the life of one tree. Measured at the 5000-file cap tree.js allows: 38.7ms a keystroke folding, 0.78ms matching. A path only changes when a new tree arrives, so loadTree drops the cache when one does, and nothing else may.

### Content search is the tree, read, and folded the same way

The Text mode of the search box searches file contents, in src/search.js behind GET /api/search. It does not walk the disk: it flattens the cached tree from getTree, so IGNORED_DIRS, dotfiles, symlink containment and the depth and file caps are the tree's, and the search set can never drift from what the reader sees or reach a file outside the root. No path from the network touches the filesystem here; the paths come from that vetted walk. It is a read, so unlike a save it carries no Origin lock, exactly as /api/tree does not.

search.js has its own copy of the browser's fold(), and the two must stay in step: typing ca phe finds a line that says cà phê only because the server folds contents the same way the filter folds names. It is the same licence, and the same opposite-of-paths.js rule: nothing here opens a file by the folded text. The match ranges are code-point offsets into the NFC line, which is the unit the client slices with, so a highlight lands right even past an astral character. A test pins fold on both sides against a Vietnamese example, because a server that folded differently would answer with matches the client cannot embolden.

Results are ranked too, and on document-shaped signals rather than line-shaped ones, because the reader is after a document: the file's own path saying the word, the word standing as a heading, the word standing on its own rather than buried inside a longer one, and then how many lines matched. This orders what was scanned, not the whole tree - the MAX_TOTAL_LINES budget breaks out of the file loop, so a query common enough to spend it leaves the rest unread, and `truncated` is how the reader is told. A query rare enough to be worth ranking never spends it, because a file with no match costs a read and no budget. The score is stripped before the response goes out: it is a rank, not payload.

Results render inside #tree, so renderTree branches on state.searchMode: the ten-second poll re-renders the stored results harmlessly, and the box keeps its caret because it already lives outside #tree. A hit opens on its own line, not just its section. It rides on the same data-line every block carries for the editor jump: scrollToSourceLine in app.js scrolls to the innermost block starting at or above the hit. A fence's <pre> also carries data-fence, because its code starts one line below the backticks where an indented block's starts on data-line itself. Inside a code block the line is counted down in line boxes, and the pitch is the larger of the pre's and the code's line-height, because the code is inline and the pre's strut sets the box: the code's own value is 3px a line short, which 45 lines down is off the screen. The hit is parked just above scrollspy's line rather than lower, so the heading above it is still the active one and the url hash, which loadFile takes from the nearest heading at or above the line, agrees with the outline. The e2e tests pin each of these, and each goes red when its piece is removed.

### A pane too narrow to fit floats over the grid instead of vanishing

The first answer to a phone was display:none on the two side panes, which left the
reader with one document and no way to reach another: the explorer's own toggle is
inside the explorer, so hiding the pane hides the way back into it. So a pane that
will not fit leaves the grid and becomes a fixed overlay drawer, off-canvas until
asked for. The outline goes first, at 1100px, and the explorer at 760px, because
between those two widths there is room for one and not the other.

The trigger therefore cannot live in the pane. #modebar is the only bar always on
screen, so the two triggers live there, and CSS alone decides whether they show - a
rotation can never leave them out of step with the layout. The scrim is modal: while
a drawer is up the mode bar is behind it, so the way out is the scrim, the pane's own
toggle (which reads × at these widths) or Escape, not the trigger. The e2e spec had
to learn that twice.

data-drawer on the root is the state, and it is one attribute rather than two
because two drawers would share one screen and one scrim. It is deliberately not
persisted: mdx:panes is the reader's column-width preference, made at a desk, and
tapping a drawer shut says nothing about it. togglePane returns before ever reaching
applyPanes for that reason, and before the setTimeout(updateSpy, 200) too, because an
overlay is out of flow and reflows nothing - that call exists for a column that
changed width.

app.js asks the pane whether it is a drawer (getComputedStyle().position === 'fixed')
rather than repeating the breakpoints, so moving one in style.css needs no matching
edit in the JS. The numbers still appear twice inside style.css, as max-width for the
drawer and min-width+1 for the rail rules, and those two have to move together: the
rail is a column idea, and every rule behind data-left='closed' hides the filter box
and the tree, so left applying at phone width it would open an empty drawer for any
reader whose desktop session had collapsed the pane. Scoping that block once, as a
min-width, beats restating each of its values a second time in the drawer block.

Closing on a pick happens in two places and neither is redundant. loadFile covers
every navigation, and openTreeLink covers the one that is not a navigation: it
returns early for the file already on screen, so on a phone a tap on the file you
are reading would answer with nothing at all while the drawer kept covering it. The
only navigation that can reach loadFile with a drawer open is the phone's back
button - everything else the reader could tap is behind the scrim - and that is what
the test for it uses.

Escape is added on open and removed on close, the way the lightbox does it, so it
stays out of the registration-order contest the ctx-menu handler documents. It does
have to beat the editor's Escape, which registers later in the file, so it listens
on the capture phase, and it bails while the ctx-menu is up because the menu opens
from inside the drawer and sits above it.

### Tree indentation

Rows in the explorer indent by depth, but a directory's disclosure triangle occupies about 16px inside the summary's own content box. File rows reserve an empty gutter of the same width, otherwise every child file renders to the left of the directory containing it and the nesting reads backwards.

## A house rule for tests

When you add a test for a fix, remove the fix and confirm the test goes red. Three tests written in this repository passed with their fix reverted, and were rewritten or deleted. A test that cannot fail is worse than no test, because it claims coverage.

The corollary: when a browser test is flaky, find the race before relaxing the assertion. e2e/helpers.js has a spySettled helper for exactly one such race, where a reload can beat scrollspy's next animation frame.

The browser specs are split by feature (explorer, document, scroll-memory, drawers, editor, copy, comments, fs-ops, pins, prefix, mobile), each launching its own server against its own temp root via launch() in e2e/helpers.js. That file is a module, not a spec, and it lives in e2e/ so node's test discovery never sees it. The isolation is the point: a top-level test.afterEach applies to every test in its file, so cleanup hooks stay scoped to the feature whose files they delete, and the calibrated README fixture (see the comment above it in helpers.js) is shared by reference instead of by copy.
