---
name: mdx-watcher-and-eol
description: "markdown-explorer: touching watcher.js, atomic saves, or how a file's line endings survive the editor round trip."
user-invocable: false
metadata:
  internal: true
---

### A textarea rewrites your line endings

The HTML spec has a textarea normalise its API value: CR and CRLF both come back as LF. Read a CRLF file into the editor, read .value back out, write it, and every line of the file has changed while the reader touched one word. On a Windows checkout that is a diff that touches the whole file.

The browser cannot fix this, because by the time the value exists the newlines are already gone. So /api/raw reports the eol it found, the client hands it back on save, and the server puts it on again. detectEol is majority-rules, so one stray CRLF in an LF file does not flip it.

### The watcher watches the directory, never the file

fs.watch on a file stops firing after the first atomic save, and vim and VS Code both save atomically (write a temp file, rename over the target). watcher.js watches the containing directory and re-stats the file on any event.

It also ignores the filename argument entirely, because Node documents it as possibly null depending on the platform. A stat is cheap and always right.

Subscribing to a file that is already gone reports the deletion immediately: no watch event will ever fire for something that already happened.

Saving from the browser goes through the same door: write.js writes a temp file and renames over the target, which is what vim does, which is what the watcher was already built to survive. The temp name starts with a dot so tree.js's dotfile filter keeps it out of the explorer, and the old file's mode is copied onto it before the rename, because rename gives the replacement default permissions and a document that was not group-readable should not become so because someone fixed a typo in it.
