import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("Markdown renders GitHub formatting without active HTML, unsafe links or remote media", async (t) => {
  const server = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    esbuild: { jsx: "automatic" }, optimizeDeps: { noDiscovery: true },
  });
  t.after(() => server.close());
  const { default: Markdown } = await server.ssrLoadModule("/apps/web/src/components/MarkdownBody.tsx");
  const text = [
    "## Problem", "", "- [x] Check `width`", "- **Wrap** text", "",
    "| Size | Result |", "| --- | --- |", "| Small | OK |", "",
    "```js", "const x = 1;", "```", "",
    "<script>bad()</script>", "", "[unsafe](javascript:bad)", "![diagram](https://example.com/image)",
    "[docs](https://example.com/docs)",
  ].join("\n");
  const html = renderToStaticMarkup(createElement(Markdown, { text }));
  for (const expected of ["<h2>Problem</h2>", 'type="checkbox"', "<code>width</code>", "<strong>Wrap</strong>", "<table>", "<pre>", 'href="https://example.com/docs"', 'rel="noopener noreferrer"']) {
    assert.ok(html.includes(expected), expected);
  }
  assert.doesNotMatch(html, /<script|<img|href="javascript:/i);
});
