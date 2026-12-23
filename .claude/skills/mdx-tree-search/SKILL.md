---
name: mdx-tree-search
description: "markdown-explorer: touching the explorer filter box, fuzzy name matching and ranking, accent folding, or content search (src/search.js, /api/search)."
user-invocable: false
metadata:
  internal: true
---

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
