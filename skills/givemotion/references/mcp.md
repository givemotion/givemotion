# Code-mode MCP server (`givemotion mcp`)

Purpose: how to configure and use `givemotion mcp`, the zero-dependency code-mode MCP server with `search` and `execute` tools and persistent warm Chrome sessions.

## Setup

Run over stdio from any MCP client:

```json
{
  "mcpServers": {
    "givemotion": {
      "command": "npx",
      "args": ["givemotion", "mcp", "--warm"]
    }
  }
}
```

Flags:
- `--root <dir>`: confine file and composition paths to `<dir>` (blocks traversal and symlink escapes)
- `--warm`: pre-launch a headless Chrome process on startup so the first `gm.open()` is immediate
- `--chrome <path>`: explicit Chrome or `chrome-headless-shell` binary
- `--idle-ms <n>`: idle browser eviction timeout in ms (default `300000`, `0` disables)
- `--timeout-ms <n>`: default `execute` timeout in ms (default `120000`)

## Two tools

1. **`search`** — instant, read-only JS query over the deeply-frozen in-memory `catalog` (`catalog.api`, `catalog.runtime`, `catalog.blocks`, `catalog.templates`, `catalog.checkCodes`, `catalog.docs`, `catalog.cli`) plus `readDoc(path)`.
2. **`execute`** — runs an async JS arrow function against `gm` with persistent warm browser sessions, inline visual frame returns (`inline: true` or `gm.image(...)`), and every givemotion pipeline (`render`, `check`, `snapshot`, `review`, `analyze`, `audio`, `words`, `bundle`, `blocks`, `templates`, `docs`, `env`, `files`).

## Warm session loop

Keep a composition open by `id` across tool calls to avoid cold Chrome launches:

```js
// Open (or reuse) a warm tab, inspect layout, and return the rendered frame inline
async () => {
  const s = await gm.open('index.html', { id: 'main' });
  const layout = await s.inspect({ at: 1.5 });
  await s.capture({ format: 'jpeg', quality: 85, inline: true });
  return { id: s.id, duration: s.info.duration, layout };
}
```

Iterate in memory without touching disk using `s.setHtml(html)`, live-patch CSS with `s.injectCSS(css)`, inspect DOM/styles with `s.dom()` / `s.computedStyle()`, batch-capture with `s.captureMany([0, 0.5, 1, 1.5])`, or send raw Chrome DevTools Protocol commands with `s.cdp(method, params)`.
