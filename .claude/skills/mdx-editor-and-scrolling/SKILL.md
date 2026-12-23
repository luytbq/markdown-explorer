---
name: mdx-editor-and-scrolling
description: "markdown-explorer: touching the editor pane, the view/edit handoff, reloads behind an open buffer, scrollspy, scroll memory, or the order inside loadFile."
user-invocable: false
metadata:
  internal: true
---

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
