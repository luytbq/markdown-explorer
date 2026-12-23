---
name: mdx-write-endpoints
description: "markdown-explorer: touching the save/create contracts (PUT vs POST, 409s), a rename's realpath rebuild and version lock, or the explorer's inline name input."
user-invocable: false
metadata:
  internal: true
---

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
