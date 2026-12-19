// Code-mode JavaScript execution runtime for givemotion MCP (`search` and `execute`).
// Zero external dependencies: uses Node's built-in `node:vm`, cross-realm `node:util` types,
// compiled script caching, optional --root path confinement, tracked timers, and MCP image blocks.
import vm from 'node:vm';
import { types as utilTypes } from 'node:util';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { buildCatalog, PKG_ROOT, readBlocks, readSkillDoc, readTemplates } from './catalog.js';
import { parseScale, parseTime } from '../args.js';

const DEFAULT_TRUNCATE_CHARS = 24_000;
const HARD_MAX_CHARS = 4_000_000;
const MAX_INLINE_IMAGES = 16;
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_SEARCH_TIMEOUT_MS = 5_000;
const DEFAULT_EXECUTE_TIMEOUT_MS = 120_000;
const MAX_SCRIPT_CACHE = 256;

/** @type {Map<string, vm.Script>} */
const scriptCache = new Map();

/** Reject dynamic `import()` inside sandboxed scripts cleanly. */
export function blockDynamicImport() {
  throw new Error('Dynamic import() is disabled in code-mode scripts; use the provided `gm` / `catalog` APIs.');
}

/**
 * Compile (and LRU-cache) user-supplied JS code into a vm.Script that both evaluates AND
 * immediately invokes arrow/function expressions INSIDE `runInContext` so V8's sync `timeout`
 * interrupts infinite loops inside arrow functions too.
 * @param {string} code
 * @param {string} filename
 */
function compileCode(code, filename) {
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('`code` must be a non-empty JavaScript string (e.g. `async () => ...`).');
  }
  const key = `${filename}\0${code}`;
  const cached = scriptCache.get(key);
  if (cached) {
    // Refresh LRU order.
    scriptCache.delete(key);
    scriptCache.set(key, cached);
    return cached;
  }

  const trimmed = code.trim();
  const withoutSemi = trimmed.replace(/;\s*(?:\/\/[^\n]*)?$/, '').replace(/;+\s*$/, '');
  const scriptOpts = /** @type {any} */ ({ filename, importModuleDynamically: blockDynamicImport });
  let script;
  try {
    // Validate as expression first, then wrap with immediate invocation inside the VM timeout.
    new vm.Script(`(\n${withoutSemi}\n)`, scriptOpts);
    script = new vm.Script(`(() => { const __gm_v = (\n${withoutSemi}\n); return typeof __gm_v === 'function' ? __gm_v() : __gm_v; })()`, scriptOpts);
  } catch {
    // Fall back to wrapping bare statements inside an async IIFE.
    script = new vm.Script(`(async () => {\n${trimmed}\n})()`, scriptOpts);
  }

  if (scriptCache.size >= MAX_SCRIPT_CACHE) {
    const oldest = scriptCache.keys().next().value;
    if (oldest !== undefined) scriptCache.delete(oldest);
  }
  scriptCache.set(key, script);
  return script;
}

/**
 * Race a promise against a timeout and optional AbortSignal.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {AbortSignal | null} [signal]
 * @returns {Promise<T>}
 */
function withTimeoutAndAbort(promise, timeoutMs, signal) {
  if (signal?.aborted) {
    return Promise.reject(new Error('Execution cancelled.'));
  }
  return new Promise((res, rej) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(val);
    };
    const onAbort = () => finish(rej, new Error('Execution cancelled.'));
    const timer = setTimeout(() => finish(rej, new Error(`Execution timed out after ${timeoutMs} ms.`)), timeoutMs);
    timer.unref?.();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    promise.then((v) => finish(res, v), (e) => finish(rej, e));
  });
}

/**
 * Safely serialize arbitrary JS values across VM realms (including Buffers, TypedArrays,
 * Maps, Sets, BigInts, Errors, Dates, RegExps, SessionHandles, and circular references).
 * @param {any} value
 * @param {{ maxBase64Bytes?: number }} [opts]
 */
export function toSerializable(value, opts = {}) {
  const maxB64 = opts.maxBase64Bytes ?? 64 * 1024;
  const seen = new WeakSet();

  const walk = (v, depth) => {
    if (depth > 32) return '[MaxDepth]';
    if (v === null || v === undefined) return null;
    const t = typeof v;
    if (t === 'boolean' || t === 'string') return v;
    if (t === 'number') return Number.isFinite(v) ? v : String(v);
    if (t === 'bigint') return v.toString();
    if (t === 'symbol') return v.toString();
    if (t === 'function') return `[Function${v.name ? ': ' + v.name : ''}]`;

    if (Buffer.isBuffer(v) || utilTypes.isArrayBufferView(v)) {
      const buf = Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
      if (buf.length > maxB64) {
        return {
          byteLength: buf.length,
          truncated: true,
          hint: 'Binary exceeds inline JSON limit; pass { inline: true } or gm.image(buf) to return it as an MCP image, or { saveTo } / truncate: false.',
        };
      }
      return { base64: buf.toString('base64'), byteLength: buf.length };
    }
    if (utilTypes.isAnyArrayBuffer(v)) {
      return walk(Buffer.from(/** @type {ArrayBuffer} */ (v)), depth + 1);
    }
    if (utilTypes.isDate(v)) return v.toISOString();
    if (utilTypes.isRegExp(v)) return v.toString();
    if (utilTypes.isNativeError(v)) {
      return { name: v.name, message: v.message, ...(/** @type {any} */ (v).code ? { code: /** @type {any} */ (v).code } : {}) };
    }

    if (seen.has(v)) return '[Circular]';
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1));
      if (utilTypes.isSet(v)) return [...v].map((item) => walk(item, depth + 1));
      if (utilTypes.isMap(v)) {
        /** @type {Record<string, any>} */
        const obj = {};
        for (const [k, val] of v.entries()) obj[String(k)] = walk(val, depth + 1);
        return obj;
      }
      // If a SessionHandle is returned directly, serialize its summary cleanly instead of internals.
      if (typeof v.summary === 'function' && typeof v.seek === 'function' && typeof v.capture === 'function') {
        return v.summary();
      }
      /** @type {Record<string, any>} */
      const out = {};
      for (const k of Object.keys(v)) {
        const val = v[k];
        if (val !== undefined) out[k] = walk(val, depth + 1);
      }
      return out;
    } finally {
      seen.delete(v);
    }
  };

  return walk(value, 0);
}

/**
 * Format serialized value as JSON text with optional truncation.
 * @param {any} value
 * @param {{ truncate?: boolean, maxChars?: number }} [opts]
 */
export function formatResultText(value, opts = {}) {
  const truncate = opts.truncate !== false;
  const maxChars = truncate ? (opts.maxChars || DEFAULT_TRUNCATE_CHARS) : HARD_MAX_CHARS;
  const data = toSerializable(value, { maxBase64Bytes: truncate ? 48 * 1024 : 2 * 1024 * 1024 });
  let text = typeof value === 'string' ? value : JSON.stringify(data, null, 2);
  if (text == null) text = 'null';
  let truncated = false;
  if (text.length > maxChars) {
    truncated = true;
    const omitted = text.length - maxChars;
    text = text.slice(0, maxChars) + `\n... [truncated ${omitted} chars; narrow your query or pass truncate: false]`;
  }
  return { text, truncated };
}

/**
 * Create a path resolver that optionally confines all paths inside `rootDir` (including existing AND dangling symlink escape checks).
 * @param {string} cwd
 * @param {string | null} rootDir
 */
export function createPathResolver(cwd, rootDir) {
  const lexRoot = rootDir ? resolve(rootDir) : null;
  const absRoot = lexRoot ? realpathSync(lexRoot) : null;
  // Normalize cwd through realpath when it exists so symlinked parent dirs (e.g. /tmp -> /private/tmp) match absRoot.
  const normCwd = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd);

  const isInsideRoot = (candidate) => {
    if (!absRoot) return true;
    const rel = relative(absRoot, candidate);
    return !(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel));
  };

  /** Rebase an absolute path that enters via the lexical root alias onto `absRoot`. */
  const rebaseLexRoot = (p) => {
    if (!lexRoot || !absRoot || lexRoot === absRoot) return p;
    if (p === lexRoot) return absRoot;
    if (p.startsWith(lexRoot + sep)) return absRoot + p.slice(lexRoot.length);
    return p;
  };

  /**
   * Resolve a path relative to `cwd` and verify every lexical component and symlink target stays inside `absRoot`.
   * Handles dangling symlinks (where `existsSync` returns false) via `lstatSync` + `readlinkSync`.
   * @param {string} p
   * @param {number} [depth]
   */
  const resolveSafe = (p, depth = 0) => {
    if (depth > 16) throw new Error(`Too many symlink levels resolving "${p}".`);
    const raw = String(p || '.');
    const rawAbs = isAbsolute(raw) ? resolve(raw) : resolve(normCwd, raw);
    const target = rebaseLexRoot(rawAbs);
    if (!absRoot) return target;
    if (!isInsideRoot(target)) {
      throw new Error(`Path "${p}" is outside the allowed --root directory (${absRoot}).`);
    }
    // Walk ancestors from target upward using lstatSync so dangling symlinks are detected.
    let cur = target;
    for (;;) {
      let lst = null;
      try { lst = lstatSync(cur); } catch {}
      if (lst) {
        if (lst.isSymbolicLink()) {
          const linkTarget = readlinkSync(cur);
          const resolvedLink = rebaseLexRoot(isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(cur), linkTarget));
          const tail = relative(cur, target);
          const finalTarget = tail ? resolve(resolvedLink, tail) : resolvedLink;
          if (!isInsideRoot(resolvedLink) || !isInsideRoot(finalTarget)) {
            throw new Error(`Path "${p}" resolves via symlink outside the allowed --root directory (${absRoot}).`);
          }
          // Recursively verify the resolved symlink target as well.
          resolveSafe(finalTarget, depth + 1);
          return target;
        }
        const real = realpathSync(cur);
        if (!isInsideRoot(real)) {
          throw new Error(`Path "${p}" resolves via symlink outside the allowed --root directory (${absRoot}).`);
        }
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return target;
  };

  if (absRoot) resolveSafe(normCwd);

  return { resolveSafe, absRoot, isInsideRoot };
}

/**
 * Detect MIME type from image magic bytes or file extension.
 * @param {Buffer} buf
 * @param {string} [hintPath]
 */
function detectImageMime(buf, hintPath) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) return 'image/gif';
  const ext = hintPath ? extname(hintPath).toLowerCase() : '';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

/** @type {Map<string, vm.Context>} */
const searchContextCache = new Map();
const SEARCH_BOOTSTRAP = new vm.Script(`(() => {
  const bridge = __gm_readDocBridge;
  const raw = __gm_catalogJson;
  delete globalThis.__gm_readDocBridge;
  delete globalThis.__gm_catalogJson;
  const freeze = (o) => {
    if (!o || typeof o !== 'object' || Object.isFrozen(o)) return o;
    Object.freeze(o);
    for (const k of Object.keys(o)) freeze(o[k]);
    return o;
  };
  globalThis.catalog = freeze(JSON.parse(raw));
  globalThis.readDoc = Object.freeze((p) => {
    const r = bridge(String(p));
    if (r.startsWith('0:')) return r.slice(2);
    throw new Error(r.slice(2));
  });
  for (const obj of [
    Object, Object.prototype, Array, Array.prototype, Function, Function.prototype,
    String, String.prototype, Number, Number.prototype, Boolean, Boolean.prototype,
    RegExp, RegExp.prototype, Date, Date.prototype, Map, Map.prototype, Set, Set.prototype,
    Promise, Promise.prototype, Error, Error.prototype, TypeError, TypeError.prototype,
    JSON, Math, Reflect, Symbol, Symbol.prototype, globalThis,
  ]) {
    try { Object.freeze(obj); } catch {}
  }
})();`, { filename: 'givemotion-search-bootstrap.js' });

function getSearchContext(pkgRoot) {
  const cached = searchContextCache.get(pkgRoot);
  if (cached) return cached;
  const catalogJson = JSON.stringify(buildCatalog({ pkgRoot }));
  const sandbox = Object.create(null);
  sandbox.__gm_catalogJson = catalogJson;
  // Return primitive strings only so no host Error/Object prototype ever enters the VM realm.
  sandbox.__gm_readDocBridge = (/** @type {string} */ p) => {
    try { return '0:' + readSkillDoc(p, pkgRoot); }
    catch (e) { return '1:' + (e && typeof e === 'object' && 'message' in e ? String(/** @type {any} */ (e).message) : String(e)); }
  };
  const context = vm.createContext(sandbox, {
    name: 'givemotion-mcp-search',
    codeGeneration: { strings: false, wasm: false },
  });
  SEARCH_BOOTSTRAP.runInContext(context, { timeout: 5000, breakOnSigint: false });
  searchContextCache.set(pkgRoot, context);
  return context;
}

/**
 * Execute a read-only JS query against a reusable, deeply-frozen VM-realm catalog context.
 * Zero host-realm objects or prototypes cross into the VM context, and all VM intrinsics + globalThis
 * are frozen once at bootstrap so repeated queries run in microseconds with zero state leakage.
 * @param {string} code
 * @param {{ truncate?: boolean, timeoutMs?: number, signal?: AbortSignal | null, pkgRoot?: string }} [opts]
 */
export async function runSearch(code, opts = {}) {
  if (opts.signal?.aborted) throw new Error('Execution cancelled.');
  const t0 = Date.now();
  const timeoutMs = Math.min(30_000, Math.max(50, opts.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS));
  const pkgRoot = opts.pkgRoot || PKG_ROOT;
  const script = compileCode(code, 'givemotion-search.js');
  const context = getSearchContext(pkgRoot);

  let evaluated;
  try {
    evaluated = script.runInContext(context, { timeout: timeoutMs, breakOnSigint: false });
  } catch (e) {
    // Evict cached context if V8 terminated it due to timeout.
    if (e && /timed out/i.test(String(/** @type {any} */ (e).message || ''))) searchContextCache.delete(pkgRoot);
    throw e;
  }
  const result = await withTimeoutAndAbort(Promise.resolve(evaluated), timeoutMs, opts.signal);
  const { text, truncated } = formatResultText(result, { truncate: opts.truncate });
  return { result, text, truncated, durationMs: Date.now() - t0 };
}

/**
 * Wrap a SessionHandle so `capture({ inline: true })` and `captureMany(..., { inline: true })`
 * seamlessly attach MCP image blocks and respect path resolution for `saveTo` / `saveDir`.
 * @param {import('./sessions.js').SessionHandle} session
 * @param {(buf: Buffer, mimeType: string, label?: string) => void} attachImage
 * @param {(p: string) => string} resolveSafe
 */
function wrapSession(session, attachImage, resolveSafe) {
  return new Proxy(session, {
    get(target, prop, receiver) {
      if (prop === 'capture') {
        return (opts = {}) => target.capture({ ...opts, _onImage: attachImage, _resolvePath: resolveSafe });
      }
      if (prop === 'captureMany') {
        return (times, opts = {}) => target.captureMany(times, { ...opts, _onImage: attachImage, _resolvePath: resolveSafe });
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

/**
 * Build the `gm` API namespace injected into `execute` scripts.
 * Engine-heavy modules are dynamically imported on demand so cold startup stays minimal.
 * @param {{
 *   sessions: import('./sessions.js').SessionManager,
 *   cwd: string,
 *   rootDir: string | null,
 *   defaultChrome?: string,
 *   pkgRoot?: string,
 *   attachImage: (buf: Buffer, mimeType: string, label?: string) => void,
 *   logs: string[],
 * }} env
 */
function buildExecuteApi(env) {
  const { sessions, cwd, rootDir, defaultChrome, pkgRoot = PKG_ROOT, attachImage, logs } = env;
  const { resolveSafe, absRoot, isInsideRoot } = createPathResolver(cwd, rootDir);

  const withDefaults = (opts = {}) => ({
    ...opts,
    chrome: opts.chrome || defaultChrome,
    quiet: opts.quiet !== false,
    log: opts.log || ((m) => logs.push(String(m))),
  });

  const resolveInputSafe = (input) => resolveSafe(input || 'index.html');

  const gm = {
    // --- Persistent warm sessions ("almost instant" interactive control) ---
    async open(inputOrOpts, extraOpts = {}) {
      const confine = !!absRoot;
      if (typeof inputOrOpts === 'string') {
        const file = resolveInputSafe(inputOrOpts);
        const o = {
          ...withDefaults(extraOpts),
          confineRoot: confine,
          ...(extraOpts.root ? { root: resolveSafe(extraOpts.root) } : absRoot ? { root: absRoot } : {}),
        };
        const s = await sessions.open(file, o);
        return wrapSession(s, attachImage, resolveSafe);
      }
      if (inputOrOpts && typeof inputOrOpts === 'object') {
        /** @type {Record<string, any>} */
        const o = { ...withDefaults(inputOrOpts), ...extraOpts, confineRoot: confine };
        if (o.file) o.file = resolveInputSafe(o.file);
        if (o.input) o.input = resolveInputSafe(o.input);
        o.root = resolveSafe(o.root || cwd);
        const s = await sessions.open(o);
        return wrapSession(s, attachImage, resolveSafe);
      }
      throw new Error('gm.open expects a file path or { html, root?, id?, ... }.');
    },

    session(id) {
      return wrapSession(sessions.get(id), attachImage, resolveSafe);
    },

    sessions: {
      list: () => sessions.list(),
      close: (id) => sessions.close(id),
      closeAll: (opts) => sessions.closeAll(opts),
      poolStats: () => sessions.poolStats(),
    },

    warmup: (opts = {}) => sessions.warmup({ ...opts, chrome: opts.chrome || defaultChrome }),

    // --- Full engine pipeline APIs ---
    async render(input, opts = {}) {
      const { render } = await import('../render.js');
      const file = resolveInputSafe(input);
      const o = {
        ...withDefaults(opts),
        output: resolveSafe(opts.output || 'out.mp4'),
        ...(opts.cacheDir ? { cacheDir: resolveSafe(opts.cacheDir) } : {}),
        ...(opts.tmpdir ? { tmpdir: resolveSafe(opts.tmpdir) } : {}),
      };
      return render(file, o);
    },

    async still(input, t = 0, opts = {}) {
      const { still } = await import('../api.js');
      return still(resolveInputSafe(input), t, withDefaults(opts));
    },

    async stills(input, times, opts = {}) {
      const { stills } = await import('../render.js');
      return stills(resolveInputSafe(input), times, withDefaults(opts));
    },

    async check(input, opts = {}) {
      const { check } = await import('../check.js');
      return check(resolveInputSafe(input), withDefaults(opts));
    },

    async formatReport(report, opts = {}) {
      const { formatReport } = await import('../check.js');
      return formatReport(report, opts);
    },

    async snapshot(input, opts = {}) {
      const { snapshot } = await import('../check.js');
      const o = { ...withDefaults(opts), ...(opts.output ? { output: resolveSafe(opts.output) } : {}) };
      return snapshot(resolveInputSafe(input), o);
    },

    async review(input, opts = {}) {
      const { review } = await import('../review.js');
      const o = {
        ...withDefaults(opts),
        ...(opts.output ? { output: resolveSafe(opts.output) } : {}),
        ...(opts.brief ? { brief: resolveSafe(opts.brief) } : {}),
      };
      return review(resolveInputSafe(input), o);
    },

    async inspect(input, opts = {}) {
      const { inspect } = await import('../api.js');
      return inspect(resolveInputSafe(input), withDefaults(opts));
    },

    async bundle(input, opts = {}) {
      const { bundle } = await import('../bundle.js');
      const o = { ...opts, ...(opts.output ? { output: resolveSafe(opts.output) } : {}) };
      return bundle(resolveInputSafe(input), o);
    },

    async expandIncludes(html, fileDir, rootDirArg) {
      const { expandIncludes } = await import('../server.js');
      return expandIncludes(html, resolveSafe(fileDir || cwd), resolveSafe(rootDirArg || cwd), 0, [], { n: 0 }, !!absRoot);
    },

    async injectRuntime(html, opts) {
      const { injectRuntime } = await import('../server.js');
      return injectRuntime(html, opts);
    },

    async resolveInput(input) {
      const { resolveInput } = await import('../render.js');
      const r = resolveInput(resolveInputSafe(input));
      if (absRoot && !isInsideRoot(r.root)) {
        return { file: r.file, root: absRoot, rel: relative(absRoot, r.file) };
      }
      return r;
    },

    // --- Analysis (video, audio, voice-over words) ---
    async analyze(videoFile, opts = {}) {
      const { analyzeVideo } = await import('../analyze.js');
      const o = {
        ...opts,
        chrome: opts.chrome || defaultChrome,
        ...(opts.output ? { output: resolveSafe(opts.output) } : {}),
      };
      return analyzeVideo(resolveSafe(videoFile), o);
    },

    async compareAnalyses(a, b) {
      const { compareAnalyses } = await import('../analyze.js');
      return compareAnalyses(a, b);
    },

    async formatAnalysis(r) {
      const { formatAnalysis } = await import('../analyze.js');
      return formatAnalysis(r);
    },

    async probeVideo(videoFile) {
      const { probeVideo } = await import('../analyze.js');
      return probeVideo(resolveSafe(videoFile));
    },

    async grabFrames(videoFile, times, opts = {}) {
      const { grabFrames } = await import('../analyze.js');
      return grabFrames(resolveSafe(videoFile), times, opts);
    },

    async audio(audioFile, opts = {}) {
      const { analyzeAudio } = await import('../audio-cli.js');
      return analyzeAudio(resolveSafe(audioFile), { ...opts, chrome: opts.chrome || defaultChrome });
    },

    async formatAudio(r) {
      const { formatAudio } = await import('../audio-cli.js');
      return formatAudio(r);
    },

    async words(input, opts = {}) {
      const { loadWords, wordTokens, formatWords } = await import('../words.js');
      const resolved = resolveSafe(input);
      // When --root is set, verify <html data-words="..."> stays inside root before reading it.
      if (absRoot && /\.html?$/i.test(resolved) && existsSync(resolved)) {
        const m = /<html\b[^>]*\bdata-words\s*=\s*["']([^"']+)["']/i.exec(readFileSync(resolved, 'utf8'));
        if (m) resolveSafe(resolve(dirname(resolved), m[1]));
      }
      const t = loadWords(resolved);
      if (absRoot) resolveSafe(t.file);
      const all = wordTokens(t.words);
      const near = opts.near != null ? Number(opts.near) : undefined;
      const span = opts.span != null ? Number(opts.span) : undefined;
      const tokens = near == null ? all : all.filter((w) => Math.abs(w.start - near) <= (span ?? 5));
      return { file: t.file, words: t.words, tokens, formatted: formatWords(t, { near, span }) };
    },

    // --- Blocks, templates, docs, environment ---
    blocks: {
      list: () => readBlocks(pkgRoot),
      read(name) {
        const clean = String(name || '').replace(/\.html$/i, '');
        if (!/^[\w-]+$/.test(clean)) throw new Error(`Invalid block name "${name}".`);
        const file = join(pkgRoot, 'blocks', `${clean}.html`);
        if (!existsSync(file)) throw new Error(`Block not found: "${clean}". Call gm.blocks.list() for available blocks.`);
        return readFileSync(file, 'utf8');
      },
      add(names, dir = 'blocks') {
        const list = Array.isArray(names) ? names : [names];
        const dstDir = resolveSafe(dir);
        mkdirSync(dstDir, { recursive: true });
        const written = [];
        for (const raw of list) {
          const clean = String(raw || '').replace(/\.html$/i, '');
          if (!/^[\w-]+$/.test(clean)) throw new Error(`Invalid block name "${raw}".`);
          const src = join(pkgRoot, 'blocks', `${clean}.html`);
          if (!existsSync(src)) throw new Error(`Block not found: "${clean}".`);
          const dst = resolveSafe(join(dstDir, `${clean}.html`));
          copyFileSync(src, dst);
          written.push(dst);
        }
        return written;
      },
    },

    templates: {
      list: () => readTemplates(pkgRoot),
      init(dir, opts = {}) {
        const tplName = String(opts.template || 'starter');
        if (!/^[\w-]+$/.test(tplName)) throw new Error(`Invalid template name "${tplName}".`);
        const srcDir = join(pkgRoot, 'templates', tplName);
        if (!existsSync(srcDir)) throw new Error(`Template not found: "${tplName}".`);
        const dstDir = resolveSafe(dir);
        mkdirSync(dstDir, { recursive: true });
        const copied = [];
        const walk = (s, d) => {
          mkdirSync(d, { recursive: true });
          for (const e of readdirSync(s)) {
            const sf = join(s, e), df = resolveSafe(join(d, e));
            if (statSync(sf).isDirectory()) walk(sf, df);
            else if (!existsSync(df) || opts.force) { copyFileSync(sf, df); copied.push(df); }
          }
        };
        walk(srcDir, dstDir);
        return { dir: dstDir, files: copied };
      },
    },

    docs: {
      list: () => buildCatalog({ pkgRoot }).docs,
      read: (p) => readSkillDoc(p, pkgRoot),
    },

    env: {
      async doctor() {
        const [{ CACHE_DIR, findChrome, chromeVersion }, { machineLimits }, { ffmpegInfo }] = await Promise.all([
          import('../browser.js'),
          import('../machine.js'),
          import('../ffmpeg.js'),
        ]);
        const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
        const chrome = findChrome(defaultChrome);
        const ff = ffmpegInfo();
        return {
          version: pkg.version,
          node: process.version,
          chrome: chrome ? { ...chrome, version: chromeVersion(chrome.path) } : null,
          ffmpeg: ff ? ff.version : null,
          encoders: ff ? Object.entries(ff.encoders).filter(([, v]) => v).map(([k]) => k) : [],
          cacheDir: CACHE_DIR,
          limits: machineLimits(),
          cwd,
          root: absRoot,
        };
      },
      async findChrome(explicit) {
        const { findChrome } = await import('../browser.js');
        return findChrome(explicit || defaultChrome);
      },
      async machineLimits() {
        const { machineLimits } = await import('../machine.js');
        return machineLimits();
      },
      parseTime: (value, fps, flag = 'time') => parseTime(value, fps, flag),
      parseScale: (value) => parseScale(value),
    },

    // --- Workspace files (scoped to --root when configured) ---
    files: {
      read(p, opts = {}) {
        const f = resolveSafe(p);
        const enc = opts.encoding === undefined ? 'utf8' : opts.encoding;
        return enc === null ? readFileSync(f) : readFileSync(f, enc);
      },
      write(p, content) {
        const f = resolveSafe(p);
        mkdirSync(dirname(f), { recursive: true });
        writeFileSync(f, content);
        const bytes = Buffer.isBuffer(content) || content instanceof Uint8Array ? content.byteLength : Buffer.byteLength(String(content), 'utf8');
        return { path: f, bytes };
      },
      exists(p) {
        try { return existsSync(resolveSafe(p)); } catch { return false; }
      },
      stat(p) {
        const f = resolveSafe(p);
        const st = statSync(f);
        return { path: f, type: st.isDirectory() ? 'dir' : 'file', bytes: st.size, mtimeMs: st.mtimeMs };
      },
      mkdir(dir) {
        const d = resolveSafe(dir);
        mkdirSync(d, { recursive: true });
        return d;
      },
      remove(p, opts = {}) {
        const f = resolveSafe(p);
        if (absRoot && f === absRoot) throw new Error('Refusing to remove the --root directory itself.');
        if (!existsSync(f)) return false;
        rmSync(f, { recursive: !!opts.recursive, force: !!opts.force });
        return true;
      },
      list(dir = '.', opts = {}) {
        const root = resolveSafe(dir);
        const maxEntries = Math.min(2000, Math.max(1, opts.maxEntries || 200));
        const includeHidden = !!opts.includeHidden;
        const recursive = !!opts.recursive;
        /** @type {Array<{ name: string, type: 'file' | 'dir', bytes?: number }>} */
        const out = [];
        const walk = (d, prefix) => {
          for (const e of readdirSync(d).sort()) {
            if (out.length >= maxEntries) return;
            if (!includeHidden && e.startsWith('.')) continue;
            const full = join(d, e);
            let lst;
            try { lst = lstatSync(full); } catch { continue; }
            if (absRoot && lst.isSymbolicLink()) {
              try { resolveSafe(full); } catch { continue; }
            }
            let st;
            try { st = statSync(full); } catch { continue; }
            const relName = prefix ? `${prefix}/${e}` : e;
            if (st.isDirectory()) {
              out.push({ name: relName, type: 'dir' });
              if (recursive && out.length < maxEntries) walk(full, relName);
            } else {
              out.push({ name: relName, type: 'file', bytes: st.size });
            }
          }
        };
        walk(root, '');
        return out;
      },
    },

    // --- Native MCP visual image attachment ---
    image(bufferOrPath, opts = {}) {
      let buf;
      let hintPath;
      if (typeof bufferOrPath === 'string') {
        const f = resolveSafe(bufferOrPath);
        buf = readFileSync(f);
        hintPath = f;
      } else if (Buffer.isBuffer(bufferOrPath) || utilTypes.isArrayBufferView(bufferOrPath)) {
        buf = Buffer.isBuffer(bufferOrPath)
          ? bufferOrPath
          : Buffer.from(bufferOrPath.buffer, bufferOrPath.byteOffset, bufferOrPath.byteLength);
      } else {
        throw new Error('gm.image expects a Buffer, Uint8Array, or image file path.');
      }
      const mimeType = opts.mimeType || detectImageMime(buf, hintPath);
      attachImage(buf, mimeType, opts.label);
      return { attached: true, mimeType, bytes: buf.length, ...(opts.label ? { label: opts.label } : {}) };
    },
  };

  return gm;
}

/**
 * Execute user-supplied async JS code with full access to the `gm` Code Mode runtime.
 * @param {string} code
 * @param {{
 *   sessions: import('./sessions.js').SessionManager,
 *   cwd?: string,
 *   rootDir?: string | null,
 *   defaultChrome?: string,
 *   pkgRoot?: string,
 *   timeoutMs?: number,
 *   truncate?: boolean,
 *   signal?: AbortSignal | null,
 * }} opts
 */
export async function runExecute(code, opts) {
  const t0 = Date.now();
  const timeoutMs = Math.min(600_000, Math.max(50, opts.timeoutMs ?? DEFAULT_EXECUTE_TIMEOUT_MS));
  const cwd = resolve(opts.cwd || opts.rootDir || process.cwd());
  const rootDir = opts.rootDir ? resolve(opts.rootDir) : null;
  const logs = [];
  /** @type {Array<{ data: string, mimeType: string, label?: string, bytes: number }>} */
  const images = [];
  let imageBytes = 0;

  const attachImage = (buf, mimeType, label) => {
    if (images.length >= MAX_INLINE_IMAGES) {
      throw new Error(`Exceeded max ${MAX_INLINE_IMAGES} inline MCP images per execute call; save extra frames to disk with saveTo/saveDir.`);
    }
    if (imageBytes + buf.length > MAX_INLINE_IMAGE_BYTES) {
      throw new Error(`Exceeded max ${Math.round(MAX_INLINE_IMAGE_BYTES / (1024 * 1024))} MB of inline MCP images per execute call; use JPEG or save frames to disk.`);
    }
    imageBytes += buf.length;
    images.push({ data: buf.toString('base64'), mimeType, label, bytes: buf.length });
  };

  const gm = buildExecuteApi({
    sessions: opts.sessions,
    cwd,
    rootDir,
    defaultChrome: opts.defaultChrome,
    pkgRoot: opts.pkgRoot,
    attachImage,
    logs,
  });

  // Track every timer created by user code so cancellation/timeout/exit never leaks live handles.
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const timers = new Set();
  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout((...a) => {
      timers.delete(id);
      fn(...a);
    }, ms, ...args);
    timers.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => {
    timers.delete(id);
    clearTimeout(id);
  };

  const formatLogArgs = (args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(toSerializable(a)))).join(' ');
  const sandboxConsole = {
    log: (...a) => logs.push(formatLogArgs(a)),
    info: (...a) => logs.push(formatLogArgs(a)),
    warn: (...a) => logs.push('[warn] ' + formatLogArgs(a)),
    error: (...a) => logs.push('[error] ' + formatLogArgs(a)),
  };

  const script = compileCode(code, 'givemotion-execute.js');
  const sandbox = {
    gm,
    sessions: gm.sessions,
    cwd,
    console: sandboxConsole,
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    queueMicrotask,
    structuredClone,
  };
  const context = vm.createContext(sandbox, { name: 'givemotion-mcp-execute' });

  try {
    const evaluated = script.runInContext(context, { timeout: Math.min(timeoutMs, 30_000) });
    const result = await withTimeoutAndAbort(Promise.resolve(evaluated), timeoutMs, opts.signal);
    const payload = logs.length ? { result, logs } : result;
    const { text, truncated } = formatResultText(payload, { truncate: opts.truncate });
    return { result, text, truncated, logs, images, durationMs: Date.now() - t0 };
  } finally {
    for (const id of timers) clearTimeout(id);
    timers.clear();
  }
}
