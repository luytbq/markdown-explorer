---
name: mdx-review-comments
description: "markdown-explorer: touching review comments - the HTML-comment format, where a comment line may go, cards, the composer, or the Comments tab."
user-invocable: false
metadata:
  internal: true
---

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
