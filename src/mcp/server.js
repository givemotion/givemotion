// Zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 server for givemotion.
// Exposes two Code Mode tools (`search` and `execute`) backed by a deeply-frozen in-memory catalog
// and a persistent warm Chrome / CDP session pool.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildCatalog, PKG_ROOT, readSkillDoc } from './catalog.js';
import { SessionManager } from './sessions.js';
import { runExecute, runSearch } from './runtime.js';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

function buildSearchDescription(catalog) {
  const apiCount = Object.values(catalog.api).reduce((n, list) => n + list.length, 0);
  const blockNames = catalog.blocks.slice(0, 10).map((b) => b.name).join(', ');
  return `Search the givemotion engine catalog in memory (instant, read-only). Covers ${apiCount} API methods, ${catalog.blocks.length} built-in HTML blocks (${blockNames}…), ${catalog.checkCodes.length} check codes, ${catalog.docs.length} skill guides, runtime window.gm APIs, data-* attributes, transitions, easings, and CLI commands.

The code is a JavaScript async arrow function (or expression), and its return value is returned as JSON.

Available in the code:

interface ApiEntry {
  name: string;
  summary: string;
  signature: string;
  params: Record<string, string>;
  returns: string;
  example?: string;
  fast: boolean;
}

declare const catalog: {
  name: string;
  version: string;
  description: string;
  api: {
    sessions: ApiEntry[];
    session: ApiEntry[];
    pipeline: ApiEntry[];
    analysis: ApiEntry[];
    blocks: ApiEntry[];
    templates: ApiEntry[];
    docs: ApiEntry[];
    env: ApiEntry[];
    files: ApiEntry[];
    media: ApiEntry[];
  };
  runtime: {
    htmlAttributes: { document: string[]; timing: string[]; animation: string[]; dataAndChecks: string[] };
    transitions: string[];
    easings: string[];
    builtInFonts: string[];
    windowGm: string[];
  };
  blocks: Array<{ name: string; description: string; params: string; usage: string; bytes: number }>;
  templates: Array<{ name: string; files: string[] }>;
  checkCodes: Array<{ code: string; section: string; description: string }>;
  docs: Array<{ path: string; title: string; summary: string; bytes: number; headings: string[] }>;
  cli: Array<{ command: string; summary: string }>;
};

declare function readDoc(path: string): string; // Read full markdown of any path in catalog.docs (e.g. "SKILL.md", "references/timeline.md")

Examples:

// Find fast session control methods
async () => catalog.api.session.map(m => ({ name: m.name, signature: m.signature }))

// Search check codes mentioning contrast or overlap
async () => catalog.checkCodes.filter(c => /contrast|overlap/i.test(c.code + c.description))

// Read a specific technique guide
async () => readDoc('references/timeline.md')`;
}

function buildExecuteDescription() {
  return `Run JavaScript with maximum control over givemotion: persistent warm headless Chrome sessions (almost instant seek, capture, DOM/CSS/timeline inspection, virtual HTML hot-reload, raw CDP), full render/check/snapshot/review/analyze/audio/words/bundle pipelines, blocks, templates, docs, workspace files, and inline visual frame inspection.

The code is a JavaScript async arrow function, and its return value is serialized as JSON. Pass \`inline: true\` to \`session.capture()\` / \`session.captureMany()\` or call \`gm.image(bufOrPath)\` to return frames directly as native MCP images you can see immediately.

Available in the code:

interface SessionHandle {
  readonly id: string;
  readonly info: CompositionInfo;
  readonly file: string | null;
  readonly url: string;
  readonly virtual: boolean;
  readonly mode: string;
  readonly currentTime: number;
  readonly errors: Array<{ code: string; message: string }>;
  seek(t: number | string): Promise<{ time: number; frame: number }>;
  seekFrame(frame: number): Promise<{ time: number; frame: number }>;
  capture(opts?: { t?: number | string; frame?: number; format?: "png" | "jpeg"; quality?: number; scale?: number; clip?: { x: number; y: number; width: number; height: number; scale?: number }; selector?: string; resetPaint?: boolean; saveTo?: string; inline?: boolean; label?: string }): Promise<Buffer>;
  captureMany(times: Array<number | string>, opts?: { format?: "png" | "jpeg"; quality?: number; scale?: number; saveDir?: string; inline?: boolean; resetPaint?: boolean }): Promise<Array<{ time: number; frame: number; bytes: number; buffer: Buffer; savedTo?: string }>>;
  eval<T = any>(exprOrFn: string | ((...args: any[]) => T), ...args: any[]): Promise<T>;
  inspect(opts?: { at?: number | string; to?: number | string; every?: number | string; selector?: string; maxElements?: number; styles?: string[] }): Promise<any>;
  computedStyle(selector: string, props?: string[], opts?: { at?: number | string; limit?: number }): Promise<any[]>;
  dom(selector?: string, opts?: { maxDepth?: number; maxChildren?: number; at?: number | string }): Promise<any>;
  timeline(): Promise<CompositionInfo & { currentTime: number; errors: any[] }>;
  setHtml(html: string, opts?: { data?: Record<string, any> | null; seed?: number; width?: number; height?: number; fps?: number; keepTime?: boolean }): Promise<CompositionInfo>;
  reload(opts?: { data?: Record<string, any> | null; seed?: number; width?: number; height?: number; fps?: number; keepTime?: boolean }): Promise<CompositionInfo>;
  injectCSS(css: string, id?: string): Promise<{ id: string; injected: boolean }>;
  setViewport(width: number, height: number, scale?: number | string): Promise<{ width: number; height: number; scale: number }>;
  install(name: string, source: string): Promise<any>;
  resetPaint(onlyTextLayers?: boolean): Promise<boolean>;
  cdp(method: string, params?: Record<string, any>): Promise<any>;
  clearErrors(): void;
  close(): Promise<void>;
}

declare const gm: {
  // Warm persistent sessions (~15-40 ms reuse, instant seek/eval/capture)
  open(inputOrOpts: string | { html?: string; file?: string; root?: string; id?: string; reuse?: boolean; data?: any; width?: number; height?: number; fps?: number; scale?: number | string; seed?: number; transparent?: boolean; capture?: string; gl?: string }, opts?: Record<string, any>): Promise<SessionHandle>;
  session(id: string): SessionHandle;
  sessions: { list(): any[]; close(id: string): Promise<boolean>; closeAll(opts?: { browsers?: boolean }): Promise<{ closedSessions: number; closedBrowsers: number }>; poolStats(): any };
  warmup(opts?: { capture?: string; gl?: string; scale?: number }): Promise<{ chrome: any; mode: string; warmMs: number; reused: boolean }>;
  // Engine pipeline
  render(input: string, opts?: Record<string, any>): Promise<any>;
  still(input: string, t?: number, opts?: Record<string, any>): Promise<Buffer>;
  stills(input: string, times: number[], opts?: Record<string, any>): Promise<{ buffers: Buffer[]; info: any; errors: any[] }>;
  check(input: string, opts?: Record<string, any>): Promise<any>;
  formatReport(report: any, opts?: { file?: string }): Promise<string>;
  snapshot(input: string, opts?: Record<string, any>): Promise<any>;
  review(input: string, opts?: Record<string, any>): Promise<any>;
  inspect(input: string, opts?: Record<string, any>): Promise<any>;
  bundle(input: string, opts?: { output?: string; data?: any }): Promise<any>;
  expandIncludes(html: string, fileDir?: string, rootDir?: string): Promise<string>;
  injectRuntime(html: string, opts?: { inlineConfig?: any }): Promise<string>;
  resolveInput(input: string): Promise<{ file: string; root: string; rel: string }>;
  // Video, audio & transcript analysis
  analyze(videoFile: string, opts?: Record<string, any>): Promise<any>;
  compareAnalyses(yours: any, ref: any): Promise<string[]>;
  formatAnalysis(analysis: any): Promise<string>;
  probeVideo(videoFile: string): Promise<any>;
  grabFrames(videoFile: string, times: number[], opts?: { fps?: number; width?: number }): Promise<Map<number, Buffer>>;
  audio(audioFile: string, opts?: { fps?: number }): Promise<any>;
  formatAudio(analysis: any): Promise<string>;
  words(input: string, opts?: { near?: number; span?: number }): Promise<any>;
  // Blocks, templates, docs, env, files, images
  blocks: { list(): any[]; read(name: string): string; add(names: string | string[], dir?: string): string[] };
  templates: { list(): any[]; init(dir: string, opts?: { template?: string; force?: boolean }): { dir: string; files: string[] } };
  docs: { list(): any[]; read(path: string): string };
  env: { doctor(): Promise<any>; findChrome(explicit?: string): Promise<any>; machineLimits(): Promise<any>; parseTime(v: any, fps?: number): number; parseScale(v: any): number | undefined };
  files: { read(p: string, opts?: any): string | Buffer; write(p: string, content: any): { path: string; bytes: number }; exists(p: string): boolean; stat(p: string): any; mkdir(dir: string): string; remove(p: string, opts?: any): boolean; list(dir?: string, opts?: any): any[] };
  image(bufferOrPath: Buffer | Uint8Array | string, opts?: { mimeType?: string; label?: string }): { attached: true; mimeType: string; bytes: number; label?: string };
};

declare const sessions: typeof gm.sessions;
declare const cwd: string;

Examples:

// Open a persistent warm session, inspect layout, and return the frame image inline
async () => {
  const s = await gm.open('index.html', { id: 'main' });
  const layout = await s.inspect({ at: 1.5 });
  await s.capture({ format: 'jpeg', quality: 85, inline: true });
  return { id: s.id, duration: s.info.duration, layout };
}

// Rapidly iterate on HTML in memory without touching disk
async () => {
  const s = await gm.open({ id: 'draft', html: '<!doctype html><html data-width="1280" data-height="720" data-duration="2"><body style="background:#111;color:#fff;display:grid;place-items:center"><h1 style="font-size:96px">Hello</h1></body></html>' });
  await s.capture({ t: 0.5, format: 'jpeg', inline: true });
  return { id: s.id, info: s.info };
}`;
}

/**
 * Create a givemotion Code Mode MCP server instance.
 * Can be driven in-process via `handleMessage(msg)` or attached to stdio via `connect(stdin, stdout)`.
 * @param {{
 *   rootDir?: string | null,
 *   cwd?: string,
 *   chrome?: string,
 *   idleMs?: number,
 *   timeoutMs?: number,
 *   pkgRoot?: string,
 *   sessions?: SessionManager,
 * }} [opts]
 */
export function createMcpServer(opts = {}) {
  const pkgRoot = opts.pkgRoot || PKG_ROOT;
  const rootDir = opts.rootDir ? opts.rootDir : null;
  const defaultCwd = opts.cwd || rootDir || process.cwd();
  const defaultTimeoutMs = opts.timeoutMs ?? 120_000;
  const pkgVersion = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version;
  let _catalog = null;
  let _tools = null;
  const getCatalog = () => (_catalog || (_catalog = buildCatalog({ pkgRoot })));
  const getTools = () => {
    if (_tools) return _tools;
    const cat = getCatalog();
    _tools = [
      {
        name: 'search',
        description: buildSearchDescription(cat),
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {
            code: {
              type: 'string',
              description: 'JavaScript async arrow function (or expression) to query the in-memory givemotion catalog.',
            },
            truncate: {
              type: 'boolean',
              description: 'Cap text output at ~24,000 chars (~6,000 tokens). Default true; pass false for full output.',
            },
          },
          required: ['code'],
        },
      },
      {
        name: 'execute',
        description: buildExecuteDescription(),
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {
            code: {
              type: 'string',
              description: 'JavaScript async arrow function to execute against the givemotion `gm` runtime and persistent warm sessions.',
            },
            cwd: {
              type: 'string',
              description: 'Optional working directory for relative paths (must stay inside --root when configured).',
            },
            timeoutMs: {
              type: 'number',
              description: 'Execution timeout in milliseconds (default 120000, max 600000).',
            },
            truncate: {
              type: 'boolean',
              description: 'Cap JSON text output at ~24,000 chars (~6,000 tokens). Default true; pass false for full output.',
            },
          },
          required: ['code'],
        },
      },
    ];
    return _tools;
  };
  const sessions = opts.sessions || new SessionManager({
    idleMs: opts.idleMs,
    defaultChrome: opts.chrome,
    defaultCwd,
  });

  const resources = [
    {
      uri: 'givemotion://catalog',
      name: 'givemotion catalog',
      description: 'Complete structured JSON catalog of givemotion APIs, blocks, templates, check codes, runtime reference, and docs.',
      mimeType: 'application/json',
    },
    {
      uri: 'givemotion://skill',
      name: 'givemotion SKILL.md',
      description: 'Core givemotion authoring guide, timing model, choreography rules, and reference index.',
      mimeType: 'text/markdown',
    },
  ];

  /** @type {Map<string | number, AbortController>} */
  const inFlight = new Map();
  let closed = false;

  const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
  const err = (id, code, message, data) => ({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });

  /**
   * Handle one parsed JSON-RPC 2.0 message object. Returns response object(s) or null for notifications.
   * @param {any} msg
   * @returns {Promise<any>}
   */
  async function handleMessage(msg) {
    if (Array.isArray(msg)) {
      if (msg.length === 0) return err(null, -32600, 'Invalid Request: empty batch.');
      const res = (await Promise.all(msg.map((item) => handleMessage(item)))).filter((r) => r != null);
      return res.length ? res : null;
    }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return err(msg && typeof msg === 'object' ? msg.id : null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object with method.');
    }

    const isNotification = msg.id === undefined;
    const { id, method, params = {} } = msg;

    if (method === 'notifications/initialized') return null;
    if (method === 'notifications/cancelled') {
      const reqId = params && params.requestId;
      if (reqId !== undefined && inFlight.has(reqId)) {
        try { /** @type {AbortController} */ (inFlight.get(reqId)).abort(); } catch {}
      }
      return null;
    }
    if (isNotification) return null;

    if (method === 'initialize') {
      const proto = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
        ? params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      return ok(id, {
        protocolVersion: proto,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: {
          name: 'givemotion',
          version: pkgVersion,
        },
        instructions: 'Use `search` to query the in-memory givemotion catalog (APIs, blocks, check codes, runtime reference, docs) in <1ms, and `execute` to run JavaScript against `gm` with persistent warm Chrome sessions (`gm.open`, `s.seek`, `s.capture({ inline: true })`, `s.inspect`, `s.eval`, `s.setHtml`, `s.cdp`, plus full `gm.render`, `gm.check`, `gm.snapshot`, `gm.review`, `gm.analyze`, `gm.audio`, `gm.words`, `gm.bundle`).',
      });
    }

    if (method === 'ping') return ok(id, {});
    if (method === 'tools/list') return ok(id, { tools: getTools() });
    if (method === 'resources/list') return ok(id, { resources });

    if (method === 'resources/read') {
      const uri = params && params.uri;
      if (typeof uri !== 'string') return err(id, -32602, 'resources/read requires a string `uri`.');
      if (uri === 'givemotion://catalog') {
        return ok(id, { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(getCatalog(), null, 2) }] });
      }
      if (uri === 'givemotion://skill') {
        return ok(id, { contents: [{ uri, mimeType: 'text/markdown', text: readSkillDoc('SKILL.md', pkgRoot) }] });
      }
      if (uri.startsWith('givemotion://docs/')) {
        try {
          const text = readSkillDoc(uri.slice('givemotion://docs/'.length), pkgRoot);
          return ok(id, { contents: [{ uri, mimeType: 'text/markdown', text }] });
        } catch (e) {
          return err(id, -32602, /** @type {Error} */ (e).message);
        }
      }
      return err(id, -32602, `Unknown resource URI: ${uri}`);
    }

    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      if (name !== 'search' && name !== 'execute') {
        return err(id, -32602, `Unknown tool "${name}". Available tools: search, execute.`);
      }
      if (typeof args.code !== 'string' || !args.code.trim()) {
        return err(id, -32602, `Tool "${name}" requires a non-empty string argument \`code\`.`);
      }

      const controller = new AbortController();
      inFlight.set(id, controller);
      try {
        if (name === 'search') {
          const r = await runSearch(args.code, {
            truncate: args.truncate,
            signal: controller.signal,
            pkgRoot,
          });
          return ok(id, {
            content: [{ type: 'text', text: r.text }],
            isError: false,
          });
        }
        const r = await runExecute(args.code, {
          sessions,
          cwd: args.cwd ? resolve(defaultCwd, String(args.cwd)) : defaultCwd,
          rootDir,
          defaultChrome: opts.chrome,
          pkgRoot,
          timeoutMs: args.timeoutMs != null ? Number(args.timeoutMs) : defaultTimeoutMs,
          truncate: args.truncate,
          signal: controller.signal,
        });
        /** @type {Array<{ type: string, text?: string, data?: string, mimeType?: string }>} */
        const content = [{ type: 'text', text: r.text }];
        for (const img of r.images) {
          if (img.label) content.push({ type: 'text', text: `[image: ${img.label}]` });
          content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        }
        return ok(id, { content, isError: false });
      } catch (e) {
        const message = e && typeof e === 'object' && 'message' in e ? String(/** @type {any} */ (e).message) : String(e);
        return ok(id, {
          content: [{ type: 'text', text: `Error: ${message}` }],
          isError: true,
        });
      } finally {
        inFlight.delete(id);
      }
    }

    return err(id, -32601, `Method not found: ${method}`);
  }

  /**
   * Connect this MCP server to a Readable/Writable stdio stream pair.
   * Auto-detects both newline-delimited JSON-RPC (standard MCP stdio) and Content-Length framing.
   * @param {NodeJS.ReadableStream} [input]
   * @param {NodeJS.WritableStream} [output]
   */
  function connect(input = process.stdin, output = process.stdout) {
    /** @type {'ndjson' | 'content-length'} */
    let framing = 'ndjson';
    /** @type {Buffer} */
    let buf = Buffer.alloc(0);
    let pendingCount = 0;
    let stdinEnded = false;
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });

    const writeMsg = (payload) => {
      if (!payload || closed) return;
      const body = JSON.stringify(payload);
      if (framing === 'content-length') {
        const len = Buffer.byteLength(body, 'utf8');
        output.write(`Content-Length: ${len}\r\n\r\n${body}`);
      } else {
        output.write(body + '\n');
      }
    };

    const maybeFinish = async () => {
      if (stdinEnded && pendingCount === 0) {
        await close();
        resolveDone();
      }
    };

    const dispatchRaw = (rawText) => {
      let msg;
      try {
        msg = JSON.parse(rawText);
      } catch (e) {
        writeMsg(err(null, -32700, `Parse error: ${/** @type {Error} */ (e).message}`));
        return;
      }
      pendingCount++;
      handleMessage(msg)
        .then((response) => { if (response != null) writeMsg(response); })
        .catch((e) => {
          const id = msg && typeof msg === 'object' && !Array.isArray(msg) ? msg.id : null;
          writeMsg(err(id, -32603, `Internal error: ${e && e.message ? e.message : String(e)}`));
        })
        .finally(() => {
          pendingCount--;
          maybeFinish().catch(() => {});
        });
    };

    const drainBuffer = () => {
      for (;;) {
        // Trim leading blank lines / whitespace before checking framing.
        let i = 0;
        while (i < buf.length && (buf[i] === 0x0d || buf[i] === 0x0a)) i++;
        if (i > 0) buf = buf.subarray(i);
        if (buf.length === 0) return;

        // Check for LSP/HTTP-style header framing (Content-Length or Content-Type before Content-Length).
        const firstByte = buf[0];
        if (firstByte !== 0x7b && firstByte !== 0x5b) {
          const preview = buf.subarray(0, Math.min(buf.length, 64)).toString('ascii');
          if (/^[A-Za-z][A-Za-z0-9-]*:\s/.test(preview)) {
            const sepCRLF = buf.indexOf('\r\n\r\n');
            const sepLF = buf.indexOf('\n\n');
            const sepIdx = sepCRLF !== -1 && (sepLF === -1 || sepCRLF < sepLF) ? sepCRLF : sepLF;
            const sepLen = sepIdx === sepCRLF && sepCRLF !== -1 ? 4 : 2;
            if (sepIdx === -1) return; // Wait for full headers
            const header = buf.subarray(0, sepIdx).toString('ascii');
            const m = /(?:^|\r?\n)content-length:\s*(\d+)\s*(?:\r?$|\n)/im.exec(header);
            if (!m) {
              writeMsg(err(null, -32700, 'Parse error: missing or malformed Content-Length header.'));
              buf = buf.subarray(sepIdx + sepLen);
              continue;
            }
            const bodyLen = parseInt(m[1], 10);
            if (!Number.isFinite(bodyLen) || bodyLen < 0 || bodyLen > 50 * 1024 * 1024) {
              writeMsg(err(null, -32600, 'Invalid Request: Content-Length out of range.'));
              buf = Buffer.alloc(0);
              return;
            }
            const totalLen = sepIdx + sepLen + bodyLen;
            if (buf.length < totalLen) return; // Wait for full body
            framing = 'content-length';
            const body = buf.subarray(sepIdx + sepLen, totalLen).toString('utf8');
            buf = buf.subarray(totalLen);
            dispatchRaw(body);
            continue;
          }
        }

        // Standard MCP newline-delimited JSON-RPC.
        const nl = buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
        buf = buf.subarray(nl + 1);
        if (!line) continue;
        framing = 'ndjson';
        dispatchRaw(line);
      }
    };

    const onData = (chunk) => {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      buf = buf.length ? Buffer.concat([buf, b]) : b;
      drainBuffer();
    };
    const onEnd = () => {
      if (stdinEnded) return;
      stdinEnded = true;
      // Flush any trailing line without newline.
      const tail = buf.toString('utf8').trim();
      buf = Buffer.alloc(0);
      if (tail && !/^[A-Za-z][A-Za-z0-9-]*:\s/.test(tail)) dispatchRaw(tail);
      maybeFinish().catch(() => {});
    };

    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onEnd);

    return {
      done,
      disconnect: () => {
        input.off('data', onData);
        input.off('end', onEnd);
        input.off('close', onEnd);
      },
    };
  }

  /** Shut down all in-flight tasks, open sessions, warm browsers, and pooled servers. */
  async function close() {
    if (closed) return;
    closed = true;
    for (const c of inFlight.values()) { try { c.abort(); } catch {} }
    inFlight.clear();
    await sessions.closeAll({ browsers: true, permanent: true });
  }

  return {
    get catalog() { return getCatalog(); },
    sessions,
    get tools() { return getTools(); },
    resources,
    handleMessage,
    connect,
    close,
  };
}
