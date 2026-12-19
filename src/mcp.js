// Public entry point for givemotion's Code Mode MCP server (`givemotion mcp` / `createMcpServer`).
import { createMcpServer } from './mcp/server.js';
import { SessionManager } from './mcp/sessions.js';
import { buildCatalog } from './mcp/catalog.js';
import { runSearch, runExecute } from './mcp/runtime.js';
import { atExit, handleSignals } from './machine.js';

export { createMcpServer, SessionManager, buildCatalog, runSearch, runExecute };

/**
 * Start the givemotion Code Mode MCP server over stdio.
 * Isolates stdout strictly for JSON-RPC frames by routing console.log to stderr.
 * @param {import('./types/api.js').McpOptions} [opts]
 */
export async function startMcpServer(opts = {}) {
  handleSignals();
  const stdout = opts.output || process.stdout;
  const stdin = opts.input || process.stdin;

  // Never let stray console.log calls corrupt the MCP JSON-RPC stream on stdout.
  const origLog = console.log;
  const restoreLog = () => { console.log = origLog; };
  if (stdout === process.stdout) {
    console.log = (...args) => console.error(...args);
  }

  const server = createMcpServer({
    rootDir: opts.root || null,
    cwd: opts.cwd || opts.root || process.cwd(),
    chrome: opts.chrome,
    idleMs: opts.idleMs,
    timeoutMs: opts.timeoutMs,
  });

  const unhook = atExit(() => {
    // Best-effort synchronous cleanup via browserPool's Chrome process kill hooks.
    server.close().catch(() => {});
  });

  if (opts.warm) {
    // Pre-warm Chrome in the background or before accepting the first heavy call without blocking handshake.
    server.sessions.warmup({ chrome: opts.chrome }).catch((e) => {
      console.error(`[givemotion mcp] warmup skipped: ${e && e.message ? e.message : e}`);
    });
  }

  const conn = server.connect(stdin, stdout);
  await conn.done;
  unhook();
  restoreLog();
  return server;
}
