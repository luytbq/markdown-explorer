---
name: mdx-markdown-rendering
description: "markdown-explorer: changing render.js - link and image urls, html: true, raw-text tags, or anything about how markdown becomes the page."
user-invocable: false
metadata:
  internal: true
---

### markdown-it hands you percent-encoded urls

By the time a renderer rule in render.js sees an href or src, markdown-it's normalizeLink has already percent-encoded it. Decode once before resolving, encode once after. Encoding twice turns café-menu.png into caf%25C3%25A9-menu.png and a 404. Decoding first also means an obfuscated %2e%2e%2f becomes ../ and is rejected in render.js rather than reaching the server disguised.

### html: true lets a placeholder hide the rest of the page

render.js keeps html on, because review comments and details/summary need it. The price is that `--title <title>` in plain prose reaches the browser as a real title element, and title, textarea, style, script and the other raw-text elements take every byte up to their own end tag as text: without one, the document after the placeholder is gone from View while Edit shows it all. So an inline raw-text tag is always escaped (html_inline is one tag per token and cannot see a closer later in the paragraph), and in an html block only an unclosed one is, so a real style or script block keeps working.

The same hole has a second door: markdown-it runs an html block that opens with `<!--`, `<script`, `<style`, `<textarea`, `<pre`, `<?` or `<!X` to the end of the file when its closer never comes, and passes it out raw. The wrapped html_block rule refuses such a block, so the line is read as prose and escaped. An unclosed `<!--` inside an html block of another kind is escaped by the renderer. Closed comments are skipped by that scan on purpose, because a review comment's text is read from the comment node and would come back as entities.
