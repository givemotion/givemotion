// Persistent warm Chrome pool, standby tab pool, HTTP server pool, and live composition sessions.
// Engine modules are lazily imported so cold MCP startup stays minimal, while warm pooled Chrome
// with vsync-free screenshot capture + pre-warmed standby tabs keep open/seek/capture well under 50 ms.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { platform } from 'node:os';
import { parseScale, parseTime } from '../args.js';

const DEFAULT_IDLE_MS = 5 * 60 * 1000;
const DEFAULT_STYLES = ['transform', 'translate', 'scale', 'rotate', 'opacity', 'fontSize', 'fontFamily', 'color', 'backgroundColor', 'display', 'visibility', 'clipPath', 'filter', 'zIndex'];

/** Lazy-load heavy engine modules only when browser sessions are actually created. */
let _depsPromise = null;
function loadDeps() {
  if (!_depsPromise) {
    _depsPromise = Promise.all([
      import('../cdp.js'),
      import('../browser.js'),
      import('../server.js'),
      import('../render.js'),
      import('../machine.js'),
    ]).then(([cdp, browser, server, render, machine]) => ({
      launchChrome: cdp.launchChrome,
      ensureChrome: browser.ensureChrome,
      chromeArgs: browser.chromeArgs,
      FramePage: browser.FramePage,
      startServer: server.startServer,
      resolveInput: render.resolveInput,
      dataFor: render.dataFor,
      hold: machine.hold,
      browserMB: machine.browserMB,
    }));
  }
  return _depsPromise;
}

/**
 * Resolve desired capture mode for a given Chrome binary and platform.
 * @param {{ path: string, kind: string }} chrome
 * @param {string} [capture]
 */
function resolveCaptureMode(chrome, capture = 'auto') {
  if (!['auto', 'beginframe', 'screenshot'].includes(capture)) {
    throw new Error(`Bad capture "${capture}": use auto, beginframe or screenshot.`);
  }
  if (capture === 'beginframe' && platform() === 'darwin') {
    throw new Error('capture "beginframe" does not work on macOS. Use auto or screenshot.');
  }
  if (capture === 'auto') {
    return chrome.kind === 'shell' && platform() !== 'darwin' ? 'beginframe' : 'screenshot';
  }
  return capture;
}

/**
 * Validate fps/width/height overrides just like openComposition.
 * @param {Record<string, any>} opts
 */
function validateOverrides(opts) {
  if (opts.fps != null && !(Number.isFinite(+opts.fps) && +opts.fps >= 1 && +opts.fps <= 240)) {
    throw new Error(`Bad frame rate "${opts.fps}": use a number from 1 to 240.`);
  }
  for (const k of ['width', 'height']) {
    if (opts[k] != null && !(Number.isInteger(+opts[k]) && +opts[k] >= 2 && +opts[k] <= 7680)) {
      throw new Error(`Bad ${k} "${opts[k]}": use a whole number of pixels, 2 to 7680.`);
    }
  }
}

/**
 * Peek `<html data-width="..." data-height="...">` from HTML text so the standby tab
 * starts at the right viewport before navigating (avoids a post-load resize + re-inspect).
 * @param {string | null} html
 * @param {string | null} file
 */
function peekHtmlSize(html, file) {
  let head = html ? html.slice(0, 2048) : null;
  if (!head && file && existsSync(file)) {
    try { head = readFileSync(file, 'utf8').slice(0, 2048); } catch {}
  }
  if (!head) return { width: null, height: null };
  const tag = /<html\b[^>]*>/i.exec(head);
  if (!tag) return { width: null, height: null };
  const wm = /\bdata-width\s*=\s*["']?(\d+)["']?/i.exec(tag[0]);
  const hm = /\bdata-height\s*=\s*["']?(\d+)["']?/i.exec(tag[0]);
  const w = wm ? parseInt(wm[1], 10) : null;
  const h = hm ? parseInt(hm[1], 10) : null;
  return {
    width: w && w >= 2 && w <= 7680 ? w : null,
    height: h && h >= 2 && h <= 7680 ? h : null,
  };
}

/**
 * Sanitize an identifier for safe virtual URL keys.
 * @param {string} raw
 */
function safeVirtualKey(raw) {
  const clean = String(raw || 'session').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'session';
  const hash = createHash('sha256').update(String(raw)).digest('hex').slice(0, 8);
  return `${clean}_${hash}.html`;
}

/**
 * Pool of warm headless Chrome processes multiplexed across tabs via CDP Target sessions,
 * with a 1-tab background standby cache so `gm.open()` skips target creation & CDP setup.
 */
export class BrowserPool {
  /** @param {{ idleMs?: number, defaultChrome?: string }} [opts] */
  constructor(opts = {}) {
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.defaultChrome = opts.defaultChrome;
    /** @type {Map<string, any>} */
    this._entries = new Map();
    /** @type {Map<string, Promise<any>>} */
    this._launching = new Map();
    this.hits = 0;
    this.launches = 0;
    this.standbyHits = 0;
    this._closed = false;
    this._sweepTimer = null;
    if (this.idleMs > 0) {
      this._sweepTimer = setInterval(() => { this.sweepIdle().catch(() => {}); }, Math.max(5000, Math.min(60000, Math.floor(this.idleMs / 2))));
      this._sweepTimer.unref();
    }
  }

  /**
   * Acquire (or reuse) a pooled headless Chrome handle and increment its ref count.
   * @param {{ chrome?: string, capture?: string, gl?: string, scale?: number, log?: (msg: string) => void }} [opts]
   */
  async acquire(opts = {}) {
    if (this._closed) throw new Error('BrowserPool is closed.');
    const deps = await loadDeps();
    const chrome = await deps.ensureChrome({ chrome: opts.chrome || this.defaultChrome, log: opts.log });
    if (this._closed) throw new Error('BrowserPool is closed.');
    const mode = resolveCaptureMode(chrome, opts.capture || 'auto');
    const gl = opts.gl || 'auto';
    const scale = opts.scale || 1;
    const key = `${chrome.path}|${mode}|${gl}|${scale}`;

    const existing = this._entries.get(key);
    if (existing) {
      if (!existing.browser.closed) {
        existing.refs++;
        existing.lastUsed = Date.now();
        this.hits++;
        return { entry: existing, reused: true };
      }
      this._entries.delete(key);
      try { existing.release(); } catch {}
    }

    let pending = this._launching.get(key);
    if (!pending) {
      pending = (async () => {
        const args = [
          ...deps.chromeArgs({ kind: chrome.kind, beginFrame: mode === 'beginframe', gl, scale }),
          // Remove headless 60 Hz frame-rate cap in screenshot mode (~4.5x faster capture, identical pixels).
          ...(mode === 'screenshot' ? ['--disable-frame-rate-limit'] : []),
          '--window-size=1920,1080',
          ...(scale !== 1 ? [`--force-device-scale-factor=${scale}`] : []),
          'about:blank',
        ];
        const browser = deps.launchChrome(chrome.path, args);
        const release = deps.hold(1, deps.browserMB(1920 * 1080 * scale * scale));
        const entry = {
          key, chrome, mode, gl, scale, browser, release,
          refs: 0, lastUsed: Date.now(),
          standby: /** @type {any} */ (null),
          standbyPending: /** @type {Promise<any> | null} */ (null),
        };
        browser.exited.then(() => {
          if (this._entries.get(key) === entry) this._entries.delete(key);
          entry.standby = null;
          try { release(); } catch {}
        });
        try {
          await browser.send('Browser.getVersion');
        } catch (e) {
          await browser.close().catch(() => {});
          try { release(); } catch {}
          throw e;
        }
        this._entries.set(key, entry);
        this.launches++;
        return entry;
      })();
      this._launching.set(key, pending);
      pending.finally(() => {
        if (this._launching.get(key) === pending) this._launching.delete(key);
      });
    }

    const entry = await pending;
    if (this._closed || entry.browser.closed) {
      if (!entry.browser.closed) await entry.browser.close().catch(() => {});
      throw new Error('Pooled Chrome process closed during startup.');
    }
    entry.refs++;
    entry.lastUsed = Date.now();
    return { entry, reused: false };
  }

  /**
   * Kick off creating 1 pre-configured standby FramePage for a pooled browser in the background.
   * When `origin` is provided, navigates the standby tab to `${origin}/__gm/blank` so the
   * Chromium renderer process and `/__gm/runtime.js` cache are already hot for that origin.
   * @param {any} entry
   * @param {string | null} [origin]
   */
  _replenishStandby(entry, origin = null) {
    if (this._closed || !entry || entry.browser.closed || entry.standby || entry.standbyPending) return;
    if (this._entries.get(entry.key) !== entry) return;
    const warmOrigin = origin || entry.lastOrigin || null;
    entry.standbyPending = (async () => {
      const deps = await loadDeps();
      const page = new deps.FramePage({
        browser: entry.browser,
        mode: entry.mode,
        chrome: entry.chrome,
        width: 1920,
        height: 1080,
        scale: entry.scale,
        capture: entry.mode,
        gl: entry.gl,
        transparent: false,
      });
      try {
        await page.start();
      } catch {
        await page.close().catch(() => {});
        return null;
      }
      if (this._closed || entry.browser.closed || this._entries.get(entry.key) !== entry) {
        await page.close().catch(() => {});
        return null;
      }
      entry.standby = page;
      return page;
    })().catch(() => null).finally(() => {
      entry.standbyPending = null;
    });
  }

  /**
   * Claim a pre-warmed standby FramePage if available.
   * Cleans up the target cleanly if `start()` or `setViewport()` fails.
   * @param {any} entry
   * @param {{ width: number, height: number, scale: number, transparent?: boolean, timeoutMs?: number, verbose?: boolean, onConsole?: any }} opts
   */
  async takePage(entry, opts) {
    const canUseStandby = !opts.transparent && !opts.verbose && !opts.onConsole;
    let page = null;
    if (canUseStandby) {
      if (entry.standby) {
        page = entry.standby;
        entry.standby = null;
      } else if (entry.standbyPending) {
        const ready = await Promise.race([entry.standbyPending, new Promise((r) => setTimeout(() => r(null), 15))]);
        if (ready && entry.standby === ready) {
          page = entry.standby;
          entry.standby = null;
        }
      }
    }
    if (page && page.browser && !page.browser.closed) {
      this.standbyHits++;
      page.opts.timeoutMs = opts.timeoutMs;
      if (opts.width !== page.opts.width || opts.height !== page.opts.height) {
        page.opts.width = opts.width;
        page.opts.height = opts.height;
        try {
          await page.setViewport(opts.width, opts.height);
        } catch (e) {
          await page.close().catch(() => {});
          throw e;
        }
      }
      return page;
    }

    const deps = await loadDeps();
    page = new deps.FramePage({
      browser: entry.browser,
      mode: entry.mode,
      chrome: entry.chrome,
      width: opts.width,
      height: opts.height,
      scale: opts.scale,
      capture: entry.mode,
      gl: entry.gl,
      transparent: opts.transparent,
      timeoutMs: opts.timeoutMs,
      verbose: opts.verbose,
      onConsole: opts.onConsole,
    });
    try {
      await page.start();
    } catch (e) {
      await page.close().catch(() => {});
      throw e;
    }
    return page;
  }

  /** @param {any} entry */
  release(entry) {
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    entry.lastUsed = Date.now();
  }

  /** Pre-launch a warm Chrome instance AND pre-create its first standby tab so the next open() is ~20 ms. */
  async warmup(opts = {}) {
    const t0 = Date.now();
    const { entry, reused } = await this.acquire(opts);
    this._replenishStandby(entry);
    if (entry.standbyPending) await entry.standbyPending;
    this.release(entry);
    return { chrome: entry.chrome, mode: entry.mode, warmMs: Date.now() - t0, reused, standbyReady: !!entry.standby };
  }

  /** Evict idle browsers with zero active tabs. */
  async sweepIdle() {
    if (this.idleMs <= 0) return 0;
    const now = Date.now();
    let closed = 0;
    for (const [key, entry] of [...this._entries]) {
      if (entry.refs === 0 && now - entry.lastUsed >= this.idleMs) {
        this._entries.delete(key);
        if (entry.standby) { await entry.standby.close().catch(() => {}); entry.standby = null; }
        await entry.browser.close().catch(() => {});
        try { entry.release(); } catch {}
        closed++;
      }
    }
    return closed;
  }

  stats() {
    return {
      active: this._entries.size,
      launching: this._launching.size,
      hits: this.hits,
      launches: this.launches,
      standbyHits: this.standbyHits,
      browsers: [...this._entries.values()].map((e) => ({
        kind: e.chrome.kind,
        mode: e.mode,
        gl: e.gl,
        scale: e.scale,
        refs: e.refs,
        standbyReady: !!e.standby,
        closed: e.browser.closed,
        idleMs: Date.now() - e.lastUsed,
      })),
    };
  }

  async closeAll({ permanent = false } = {}) {
    if (permanent) {
      this._closed = true;
      if (this._sweepTimer) { clearInterval(this._sweepTimer); this._sweepTimer = null; }
    }
    const pending = [...this._launching.values()];
    if (pending.length) await Promise.allSettled(pending);
    const entries = [...this._entries.values()];
    this._entries.clear();
    let count = 0;
    for (const entry of entries) {
      if (entry.standbyPending) await entry.standbyPending.catch(() => {});
      if (entry.standby) { await entry.standby.close().catch(() => {}); entry.standby = null; }
      await entry.browser.close().catch(() => {});
      try { entry.release(); } catch {}
      count++;
    }
    return count;
  }
}

/**
 * Pool of local loopback givemotion HTTP servers keyed by (root, dataHash).
 */
export class ServerPool {
  constructor() {
    /** @type {Map<string, { key: string, root: string, server: import('../types/api.js').Server, virtualPages: Map<string, any>, refs: number, lastUsed: number }>} */
    this._entries = new Map();
    /** @type {Map<string, Promise<any>>} */
    this._starting = new Map();
    this.hits = 0;
    this.starts = 0;
    this._closed = false;
  }

  /**
   * @param {string} root
   * @param {Record<string, any> | null} [data]
   * @param {{ confineRoot?: boolean }} [opts]
   */
  async acquire(root, data = null, opts = {}) {
    if (this._closed) throw new Error('ServerPool is closed.');
    const absRoot = resolve(root);
    const dataHash = createHash('sha256').update(JSON.stringify(data ?? null)).digest('hex').slice(0, 16);
    const confine = !!opts.confineRoot;
    const key = `${absRoot}|${dataHash}|${confine ? '1' : '0'}`;
    const existing = this._entries.get(key);
    if (existing) {
      existing.refs++;
      existing.lastUsed = Date.now();
      this.hits++;
      return existing;
    }
    let pending = this._starting.get(key);
    if (!pending) {
      pending = (async () => {
        const deps = await loadDeps();
        const virtualPages = new Map();
        const server = await deps.startServer({ root: absRoot, maxW: 3840, maxH: 2160, data, virtualPages, confineRoot: confine });
        if (this._closed) {
          await server.close().catch(() => {});
          throw new Error('ServerPool is closed.');
        }
        const entry = { key, root: absRoot, server, virtualPages, refs: 0, lastUsed: Date.now() };
        this._entries.set(key, entry);
        this.starts++;
        return entry;
      })();
      this._starting.set(key, pending);
      pending.finally(() => {
        if (this._starting.get(key) === pending) this._starting.delete(key);
      });
    }
    const entry = await pending;
    if (this._closed) throw new Error('ServerPool is closed.');
    entry.refs++;
    entry.lastUsed = Date.now();
    return entry;
  }

  /** @param {any} entry */
  release(entry) {
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    entry.lastUsed = Date.now();
  }

  stats() {
    return {
      active: this._entries.size,
      hits: this.hits,
      starts: this.starts,
    };
  }

  async closeAll({ permanent = false } = {}) {
    if (permanent) this._closed = true;
    const pending = [...this._starting.values()];
    if (pending.length) await Promise.allSettled(pending);
    const entries = [...this._entries.values()];
    this._entries.clear();
    for (const entry of entries) {
      await entry.server.close().catch(() => {});
    }
    return entries.length;
  }
}

/**
 * Persistent live handle to an open composition tab inside a warm Chrome instance.
 * Every mutating / CDP operation is serialized via an internal async queue so concurrent
 * calls never interleave seek/capture/reload/close.
 */
export class SessionHandle {
  /**
   * @param {{
   *   id: string,
   *   manager: SessionManager,
   *   page: any,
   *   browserEntry: any,
   *   serverEntry: any,
   *   info: import('../types/api.js').CompositionInfo,
   *   url: string,
   *   config: Record<string, any>,
   *   file: string | null,
   *   root: string,
   *   virtualKey: string | null,
   *   fileMtimeMs: number | null,
   *   scale: number,
   * }} state
   */
  constructor(state) {
    this.id = state.id;
    this._manager = state.manager;
    this._page = state.page;
    this._browserEntry = state.browserEntry;
    this._serverEntry = state.serverEntry;
    this._info = state.info;
    this._url = state.url;
    this._config = state.config;
    this._file = state.file;
    this._root = state.root;
    this._virtualKey = state.virtualKey;
    this._fileMtimeMs = state.fileMtimeMs;
    this._scale = state.scale;
    this._currentTime = 0;
    this._lastUsed = Date.now();
    this._closed = false;
    this._closing = false;
    this._released = false;
    this._queue = Promise.resolve();
  }

  get info() { return this._info; }
  get file() { return this._file; }
  get url() { return this._url; }
  get root() { return this._root; }
  get virtual() { return this._virtualKey != null; }
  get mode() { return this._page.mode; }
  get currentTime() { return this._currentTime; }
  get errors() { return [...this._page.errors]; }
  get closed() { return this._closed || this._closing; }

  /** Serialize page operations and enforce lifecycle invariants. */
  _enqueue(fn) {
    if (this._closed || this._closing) {
      return Promise.reject(new Error(`Session "${this.id}" is closed.`));
    }
    const run = this._queue.then(async () => {
      if (this._closed || this._closing) throw new Error(`Session "${this.id}" is closed.`);
      if (!this._page.browser || this._page.browser.closed) {
        this._closed = true;
        if (this._virtualKey && this._serverEntry) this._serverEntry.virtualPages.delete(this._virtualKey);
        this._manager._onSessionClosed(this);
        throw new Error(`Session "${this.id}" lost its Chrome process; call gm.open() again.`);
      }
      this._lastUsed = Date.now();
      return await fn();
    });
    this._queue = run.catch(() => {});
    return run;
  }

  /** @param {number | string} t */
  _resolveTime(t) {
    const fps = this._info?.fps || 30;
    const sec = parseTime(t, fps, 'time');
    if (sec < 0) throw new Error(`Time must be >= 0 (got ${sec}).`);
    return sec;
  }

  /** @param {number | string} t */
  async _seekInternal(t) {
    const sec = this._resolveTime(t);
    const r = await this._page.seek(sec);
    this._currentTime = sec;
    const fps = this._info?.fps || 30;
    return { time: sec, frame: Math.round(sec * fps), ...(r && typeof r === 'object' ? r : {}) };
  }

  /** Seek to time in seconds or time string ("1.5s", "45f", "1:02.5"). */
  seek(t) {
    return this._enqueue(() => this._seekInternal(t));
  }

  /** Seek to an exact 0-based frame index. */
  seekFrame(frame) {
    const n = Number(frame);
    if (!Number.isInteger(n) || n < 0) {
      return Promise.reject(new Error(`Bad frame "${frame}": use a whole frame number >= 0.`));
    }
    return this._enqueue(() => this._seekInternal(n / (this._info?.fps || 30)));
  }

  /**
   * Capture current (or requested) frame as a PNG/JPEG Buffer.
   * Supports preview `scale` (e.g. `0.5` for ~3.5 ms previews), `clip`, CSS `selector` crop,
   * paint reset, file save, and inline MCP image hook.
   * @param {{
   *   t?: number | string,
   *   frame?: number,
   *   format?: 'png' | 'jpeg',
   *   quality?: number,
   *   scale?: number,
   *   clip?: { x: number, y: number, width: number, height: number, scale?: number },
   *   selector?: string,
   *   resetPaint?: boolean,
   *   saveTo?: string,
   *   inline?: boolean,
   *   label?: string,
   *   _onImage?: (buf: Buffer, mimeType: string, label?: string) => void,
   *   _resolvePath?: (p: string) => string,
   * }} [opts]
   */
  capture(opts = {}) {
    return this._enqueue(async () => {
      if (opts.frame != null) {
        const n = Number(opts.frame);
        if (!Number.isInteger(n) || n < 0) throw new Error(`Bad frame "${opts.frame}": use a whole frame number >= 0.`);
        await this._seekInternal(n / (this._info?.fps || 30));
      } else if (opts.t != null) {
        await this._seekInternal(opts.t);
      }
      if (opts.resetPaint) await this._page.resetPaint(false);
      let clip = opts.clip ? { ...opts.clip } : undefined;
      if (opts.selector && !clip) {
        const box = await this._page.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(opts.selector)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: Math.max(0, r.left), y: Math.max(0, r.top), width: Math.max(1, r.width), height: Math.max(1, r.height) };
        })()`);
        if (!box) throw new Error(`Selector "${opts.selector}" matched no element for capture.`);
        clip = { ...box, scale: opts.scale ?? (this._scale || 1) };
      } else if (opts.scale != null && !clip) {
        const sc = Number(opts.scale);
        if (!(sc > 0 && sc <= 4)) throw new Error(`Bad capture scale "${opts.scale}": use a number between 0 and 4.`);
        clip = { x: 0, y: 0, width: this._info.width, height: this._info.height, scale: sc };
      }
      const format = opts.format || (opts.saveTo && /\.jpe?g$/i.test(opts.saveTo) ? 'jpeg' : 'png');
      if (format !== 'png' && format !== 'jpeg') throw new Error(`Bad capture format "${format}": use "png" or "jpeg".`);
      const quality = opts.quality ?? 92;
      const buf = await this._page.capture(format, quality, clip);
      if (opts.saveTo) {
        const dst = opts._resolvePath ? opts._resolvePath(opts.saveTo) : resolve(opts.saveTo);
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(dst, buf);
      }
      if (opts.inline && opts._onImage) {
        opts._onImage(buf, format === 'jpeg' ? 'image/jpeg' : 'image/png', opts.label || `session:${this.id}@${this._currentTime.toFixed(3)}s`);
      }
      return buf;
    });
  }

  /**
   * Batch seek + capture multiple timestamps/frames on this warm tab.
   * @param {(number | string)[]} times
   * @param {{ format?: 'png' | 'jpeg', quality?: number, scale?: number, saveDir?: string, inline?: boolean, resetPaint?: boolean, _onImage?: (buf: Buffer, mimeType: string, label?: string) => void, _resolvePath?: (p: string) => string }} [opts]
   */
  captureMany(times, opts = {}) {
    if (!Array.isArray(times) || times.length === 0) {
      return Promise.reject(new Error('captureMany requires a non-empty array of times.'));
    }
    return this._enqueue(async () => {
      const format = opts.format || 'jpeg';
      if (format !== 'png' && format !== 'jpeg') throw new Error(`Bad capture format "${format}": use "png" or "jpeg".`);
      const quality = opts.quality ?? 88;
      const clip = opts.scale != null ? { x: 0, y: 0, width: this._info.width, height: this._info.height, scale: Number(opts.scale) } : undefined;
      const ext = format === 'jpeg' ? 'jpg' : 'png';
      const saveDir = opts.saveDir ? (opts._resolvePath ? opts._resolvePath(opts.saveDir) : resolve(opts.saveDir)) : null;
      if (saveDir) mkdirSync(saveDir, { recursive: true });
      const results = [];
      for (let i = 0; i < times.length; i++) {
        const s = await this._seekInternal(times[i]);
        if (opts.resetPaint) await this._page.resetPaint(false);
        const buf = await this._page.capture(format, quality, clip);
        let savedTo;
        if (saveDir) {
          savedTo = join(saveDir, `frame-${String(i).padStart(4, '0')}-${s.time.toFixed(3)}s.${ext}`);
          writeFileSync(savedTo, buf);
        }
        if (opts.inline && opts._onImage) {
          opts._onImage(buf, format === 'jpeg' ? 'image/jpeg' : 'image/png', `session:${this.id}@${s.time.toFixed(3)}s`);
        }
        results.push({ time: s.time, frame: s.frame, bytes: buf.length, buffer: buf, ...(savedTo ? { savedTo } : {}) });
      }
      return results;
    });
  }

  /**
   * Evaluate arbitrary JS string or function directly inside the composition page.
   * @param {string | ((...args: any[]) => any)} exprOrFn
   * @param {...any} args
   */
  eval(exprOrFn, ...args) {
    return this._enqueue(async () => {
      let expr;
      if (typeof exprOrFn === 'function') {
        const serializedArgs = args.map((a) => JSON.stringify(a)).join(', ');
        expr = `(${exprOrFn.toString()})(${serializedArgs})`;
      } else if (typeof exprOrFn === 'string') {
        expr = exprOrFn;
      } else {
        throw new Error('session.eval expects a JavaScript expression string or function.');
      }
      return this._page.evaluate(expr);
    });
  }

  /**
   * Inspect element geometry, visibility, transforms, active clips, and gm.log() output
   * at a single moment or across a time range (`to`).
   * @param {{ at?: number | string, to?: number | string, every?: number | string, selector?: string, maxElements?: number, styles?: string[] }} [opts]
   */
  inspect(opts = {}) {
    return this._enqueue(async () => {
      const fps = this._info?.fps || 30;
      const sel = opts.selector || '[data-start],[data-duration],[data-morph],h1,h2,h3,p,svg,canvas';
      const maxElements = Math.min(200, Math.max(1, opts.maxElements || 60));
      const startT = opts.at != null ? this._resolveTime(opts.at) : this._currentTime;

      if (opts.to != null) {
        const endT = this._resolveTime(opts.to);
        if (endT < startT) throw new Error(`inspect: "to" (${endT}) must be >= "at" (${startT}).`);
        const step = opts.every != null ? parseTime(opts.every, fps, 'every') : 1 / fps;
        if (!(step > 0)) throw new Error('inspect: "every" must be > 0.');
        const rows = [];
        for (let t = startT; t <= endT + 1e-9 && rows.length < 400; t += step) {
          const snapped = Math.round(t * fps) / fps;
          await this._seekInternal(snapped);
          const row = await this._page.evaluate(`(() => {
            const e = document.querySelector(${JSON.stringify(sel)});
            if (!e) return null;
            const b = e.getBoundingClientRect();
            const cs = getComputedStyle(e);
            let op = 1, shown = true;
            for (let c = e; c && c.nodeType === 1; c = c.parentElement) {
              const s2 = getComputedStyle(c);
              op *= +s2.opacity;
              if (s2.display === 'none' || s2.visibility === 'hidden') shown = false;
            }
            const r1 = (x) => Math.round(x * 10) / 10;
            return {
              t: ${Math.round(snapped * 1000) / 1000},
              frame: ${Math.round(snapped * fps)},
              visible: shown && op > 0.01 && b.right > 0 && b.bottom > 0 && b.left < gm.width && b.top < gm.height,
              x: r1(b.left), y: r1(b.top), width: r1(b.width), height: r1(b.height),
              opacity: Math.round(op * 1000) / 1000,
              transform: cs.transform,
            };
          })()`);
          rows.push(row);
        }
        return { selector: sel, from: startT, to: endT, step, rows };
      }

      const nLog = await this._page.evaluate('gm.__logCount ? gm.__logCount() : 0');
      if (opts.at != null) await this._seekInternal(startT);
      const logs = await this._page.evaluate(`gm.__logs ? gm.__logs(${nLog}) : []`);
      const extraStyles = Array.isArray(opts.styles) ? opts.styles : null;
      const elements = await this._page.evaluate(`(() => [...document.querySelectorAll(${JSON.stringify(sel)})].slice(0, ${maxElements}).map((e) => {
        const b = e.getBoundingClientRect(), cs = getComputedStyle(e);
        let op = 1, shown = true;
        for (let c = e; c && c.nodeType === 1; c = c.parentElement) {
          const s2 = getComputedStyle(c);
          op *= +s2.opacity;
          if (s2.display === 'none' || s2.visibility === 'hidden') shown = false;
        }
        const r1 = (x) => Math.round(x * 10) / 10;
        const out = {
          selector: gm.__selector ? gm.__selector(e) : e.tagName.toLowerCase(),
          tag: e.tagName.toLowerCase(),
          visible: shown && op > 0.01 && b.right > 0 && b.bottom > 0 && b.left < gm.width && b.top < gm.height,
          x: r1(b.left), y: r1(b.top), width: r1(b.width), height: r1(b.height),
          opacity: Math.round(op * 1000) / 1000,
          transform: cs.transform, translate: cs.translate, scale: cs.scale, rotate: cs.rotate,
          text: (e.textContent || '').trim().slice(0, 80),
        };
        const wanted = ${JSON.stringify(extraStyles)};
        if (wanted) {
          out.styles = {};
          for (const p of wanted) out.styles[p] = cs[p] ?? cs.getPropertyValue(p);
        }
        return out;
      }))()`);
      const T = this._currentTime;
      const r3 = (x) => Math.round(x * 1000) / 1000;
      const clips = (this._info.clips || [])
        .filter((c) => T >= c.start && T < c.end)
        .map((c) => ({ selector: c.selector, start: r3(c.start), end: r3(c.end), local: r3(T - c.start) }));
      return { time: r3(T), frame: Math.round(T * fps), clips, elements, ...(logs.length ? { logs } : {}) };
    });
  }

  /**
   * Read computed CSS styles for elements matching `selector`.
   * @param {string} selector
   * @param {string[]} [props]
   * @param {{ at?: number | string, limit?: number }} [opts]
   */
  computedStyle(selector, props = DEFAULT_STYLES, opts = {}) {
    return this._enqueue(async () => {
      if (opts.at != null) await this._seekInternal(opts.at);
      const limit = Math.min(100, Math.max(1, opts.limit || 25));
      return this._page.evaluate(`(() => {
        const props = ${JSON.stringify(props)};
        return [...document.querySelectorAll(${JSON.stringify(selector)})].slice(0, ${limit}).map((e) => {
          const cs = getComputedStyle(e);
          const styles = {};
          for (const p of props) styles[p] = cs[p] ?? cs.getPropertyValue(p);
          return { selector: gm.__selector ? gm.__selector(e) : e.tagName.toLowerCase(), styles };
        });
      })()`);
    });
  }

  /**
   * Inspect live DOM subtree starting at `selector`.
   * @param {string} [selector]
   * @param {{ maxDepth?: number, maxChildren?: number, at?: number | string }} [opts]
   */
  dom(selector = 'body', opts = {}) {
    return this._enqueue(async () => {
      if (opts.at != null) await this._seekInternal(opts.at);
      const maxDepth = Math.min(10, Math.max(0, opts.maxDepth ?? 4));
      const maxChildren = Math.min(100, Math.max(1, opts.maxChildren ?? 30));
      return this._page.evaluate(`(() => {
        const root = document.querySelector(${JSON.stringify(selector)});
        if (!root) return null;
        const r1 = (x) => Math.round(x * 10) / 10;
        const walk = (el, depth) => {
          const b = el.getBoundingClientRect();
          const attrs = {};
          for (const a of el.attributes) {
            if (a.name === 'id' || a.name === 'class' || a.name.startsWith('data-') || a.name === 'src' || a.name === 'href') {
              attrs[a.name] = a.value.slice(0, 120);
            }
          }
          const node = {
            tag: el.tagName.toLowerCase(),
            ...(Object.keys(attrs).length ? { attrs } : {}),
            rect: { x: r1(b.left), y: r1(b.top), w: r1(b.width), h: r1(b.height) },
          };
          let ownText = '';
          for (const n of el.childNodes) if (n.nodeType === 3) ownText += n.data;
          ownText = ownText.trim();
          if (ownText) node.text = ownText.slice(0, 100);
          if (depth < ${maxDepth} && el.children.length) {
            const kids = [...el.children].slice(0, ${maxChildren}).map((c) => walk(c, depth + 1));
            node.children = kids;
            if (el.children.length > ${maxChildren}) node.truncatedChildren = el.children.length - ${maxChildren};
          } else if (el.children.length) {
            node.childCount = el.children.length;
          }
          return node;
        };
        return walk(root, 0);
      })()`);
    });
  }

  /** Return live timeline metadata + current time + collected errors. */
  timeline() {
    return this._enqueue(async () => {
      const info = await this._page.evaluate('gm.inspect()');
      this._info = info;
      return { ...info, currentTime: this._currentTime, errors: [...this._page.errors] };
    });
  }

  /**
   * Hot-swap composition HTML in memory and reload the warm tab (~15-30 ms).
   * @param {string} html
   * @param {{ data?: Record<string, any> | null, seed?: number, width?: number, height?: number, fps?: number, keepTime?: boolean }} [opts]
   */
  setHtml(html, opts = {}) {
    if (typeof html !== 'string') return Promise.reject(new Error('setHtml expects an HTML string.'));
    validateOverrides(opts);
    return this._enqueue(async () => {
      if (!this._virtualKey) {
        this._virtualKey = safeVirtualKey(this.id);
        this._url = `${this._serverEntry.server.origin}/__gm_virtual/${this._virtualKey}`;
      }
      const nextData = opts.data !== undefined ? opts.data : this._config.data;
      this._serverEntry.virtualPages.set(this._virtualKey, {
        html,
        dir: this._file ? dirname(this._file) : this._root,
        data: nextData,
      });
      this._config = {
        ...this._config,
        data: nextData,
        ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
        ...(opts.width !== undefined ? { width: opts.width } : {}),
        ...(opts.height !== undefined ? { height: opts.height } : {}),
        ...(opts.fps !== undefined ? { fps: opts.fps } : {}),
      };
      const prevTime = this._currentTime;
      this._page.clearErrors();
      let info = await this._page.open(this._url, this._config);
      if (info.width !== this._page.opts.width || info.height !== this._page.opts.height) {
        this._page.opts.width = info.width;
        this._page.opts.height = info.height;
        await this._page.setViewport(info.width, info.height);
        info = await this._page.evaluate('gm.inspect()');
      }
      for (const src of (this._page._installs || new Map()).values()) await this._page.evaluate(src);
      this._info = info;
      this._currentTime = 0;
      if (opts.keepTime && prevTime > 0) await this._seekInternal(Math.min(prevTime, info.duration || prevTime));
      return info;
    });
  }

  /**
   * Reload the composition (from disk or current virtual page) on the warm tab.
   * @param {{ data?: Record<string, any> | null, seed?: number, width?: number, height?: number, fps?: number, keepTime?: boolean }} [opts]
   */
  reload(opts = {}) {
    validateOverrides(opts);
    return this._enqueue(async () => {
      const nextData = opts.data !== undefined ? opts.data : this._config.data;
      if (this._virtualKey && this._serverEntry.virtualPages.has(this._virtualKey)) {
        const cur = this._serverEntry.virtualPages.get(this._virtualKey);
        this._serverEntry.virtualPages.set(this._virtualKey, { ...cur, data: nextData });
      }
      if (this._file && existsSync(this._file)) {
        try { this._fileMtimeMs = statSync(this._file).mtimeMs; } catch {}
      }
      this._config = {
        ...this._config,
        data: nextData,
        ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
        ...(opts.width !== undefined ? { width: opts.width } : {}),
        ...(opts.height !== undefined ? { height: opts.height } : {}),
        ...(opts.fps !== undefined ? { fps: opts.fps } : {}),
      };
      const prevTime = this._currentTime;
      this._page.clearErrors();
      let info = await this._page.open(this._url, this._config);
      if (info.width !== this._page.opts.width || info.height !== this._page.opts.height) {
        this._page.opts.width = info.width;
        this._page.opts.height = info.height;
        await this._page.setViewport(info.width, info.height);
        info = await this._page.evaluate('gm.inspect()');
      }
      for (const src of (this._page._installs || new Map()).values()) await this._page.evaluate(src);
      this._info = info;
      this._currentTime = 0;
      if (opts.keepTime && prevTime > 0) await this._seekInternal(Math.min(prevTime, info.duration || prevTime));
      return info;
    });
  }

  /** Inject or replace a live `<style>` element in the page without reloading. */
  injectCSS(css, id = 'gm-mcp-live-css') {
    return this._enqueue(async () => {
      await this._page.evaluate(`(() => {
        let el = document.getElementById(${JSON.stringify(id)});
        if (!el) { el = document.createElement('style'); el.id = ${JSON.stringify(id)}; document.head.appendChild(el); }
        el.textContent = ${JSON.stringify(String(css))};
      })()`);
      return { id, injected: true };
    });
  }

  /** Resize the live viewport (and optional deviceScaleFactor). */
  setViewport(width, height, scale) {
    validateOverrides({ width, height });
    return this._enqueue(async () => {
      if (scale != null) {
        const s = parseScale(scale);
        this._scale = s || 1;
        this._page.opts.scale = this._scale;
      }
      this._page.opts.width = width;
      this._page.opts.height = height;
      await this._page.setViewport(width, height);
      return { width, height, scale: this._scale };
    });
  }

  /** Install a persistent script into the page (re-runs on reopen/reload). */
  install(name, source) {
    return this._enqueue(() => this._page.install(name, source));
  }

  /** Drop compositor raster state for clean frame parity after big jumps. */
  resetPaint(only = false) {
    return this._enqueue(() => this._page.resetPaint(only));
  }

  /** Direct raw Chrome DevTools Protocol command on this tab session. */
  cdp(method, params = {}) {
    if (!method || typeof method !== 'string') {
      return Promise.reject(new Error('session.cdp(method, params?) requires a CDP method string.'));
    }
    return this._enqueue(() => this._page.s(method, params));
  }

  clearErrors() {
    this._page.clearErrors();
  }

  summary() {
    return {
      id: this.id,
      file: this._file,
      virtual: this.virtual,
      url: this._url,
      mode: this.mode,
      currentTime: this._currentTime,
      info: {
        width: this._info.width,
        height: this._info.height,
        fps: this._info.fps,
        duration: this._info.duration,
        frames: this._info.frames,
        clips: (this._info.clips || []).length,
        media: (this._info.media || []).length,
      },
      errorCount: this._page.errors.length,
      lastUsedMs: Date.now() - this._lastUsed,
    };
  }

  /** Idempotent close: waits for any active operation, closes the CDP tab, and releases pool refs. */
  async close() {
    if (this._closed) return;
    if (this._closePromise) return this._closePromise;
    this._closing = true;
    this._closePromise = (async () => {
      await this._queue.catch(() => {});
      this._closed = true;
      if (this._virtualKey && this._serverEntry) {
        this._serverEntry.virtualPages.delete(this._virtualKey);
      }
      await this._page.close().catch(() => {});
      this._manager._onSessionClosed(this);
    })();
    return this._closePromise;
  }
}

/**
 * Manages live persistent composition sessions backed by pooled warm Chrome + standby tabs + local HTTP servers.
 */
export class SessionManager {
  /** @param {{ idleMs?: number, defaultChrome?: string, defaultCwd?: string }} [opts] */
  constructor(opts = {}) {
    this.browserPool = new BrowserPool({ idleMs: opts.idleMs, defaultChrome: opts.defaultChrome });
    this.serverPool = new ServerPool();
    this.defaultCwd = opts.defaultCwd || process.cwd();
    /** @type {Map<string, SessionHandle>} */
    this._sessions = new Map();
    /** @type {Map<string, Promise<any>>} */
    this._openingById = new Map();
    this._seq = 0;
    this._closed = false;
  }

  /**
   * Open a new persistent session (or reuse an existing one by id).
   * Concurrent opens targeting the same explicit `id` are serialized so tabs never leak.
   * @param {string | Record<string, any>} inputOrOpts
   * @param {Record<string, any>} [extraOpts]
   */
  async open(inputOrOpts, extraOpts = {}) {
    if (this._closed) throw new Error('SessionManager is closed.');
    const isObj = inputOrOpts && typeof inputOrOpts === 'object';
    /** @type {Record<string, any>} */
    const opts = isObj ? { ...inputOrOpts, ...extraOpts } : { ...extraOpts };
    const wantId = opts.id ? String(opts.id) : null;
    if (!wantId) return this._openImpl(inputOrOpts, extraOpts);
    const prev = this._openingById.get(wantId) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => this._openImpl(inputOrOpts, extraOpts));
    const tracked = next.catch(() => {});
    this._openingById.set(wantId, tracked);
    tracked.finally(() => {
      if (this._openingById.get(wantId) === tracked) this._openingById.delete(wantId);
    });
    return next;
  }

  /**
   * @param {string | Record<string, any>} inputOrOpts
   * @param {Record<string, any>} [extraOpts]
   */
  async _openImpl(inputOrOpts, extraOpts = {}) {
    if (this._closed) throw new Error('SessionManager is closed.');
    const isObj = inputOrOpts && typeof inputOrOpts === 'object';
    /** @type {Record<string, any>} */
    const opts = isObj ? { ...inputOrOpts, ...extraOpts } : { ...extraOpts };
    const input = isObj ? (inputOrOpts.file || inputOrOpts.input || null) : String(inputOrOpts || '');
    const html = isObj && typeof inputOrOpts.html === 'string' ? inputOrOpts.html : null;

    if (!input && html == null) {
      throw new Error('gm.open requires a file path (e.g. "video.html") or { html: "<!doctype html>..." }.');
    }

    validateOverrides(opts);
    const scale = parseScale(opts.scale) || 1;
    const wantId = opts.id ? String(opts.id) : null;
    const deps = await loadDeps();

    let file = null, root = resolve(opts.root || this.defaultCwd), rel = null, fileMtimeMs = null;
    let resolvedData = opts.data ?? null;
    if (input) {
      const r = deps.resolveInput(input);
      file = r.file;
      root = opts.root ? resolve(opts.root) : r.root;
      rel = r.rel;
      try { fileMtimeMs = statSync(file).mtimeMs; } catch {}
      resolvedData = deps.dataFor(file, opts.data);
    }

    // Fast reuse path if caller passed an explicit session id that is still open and compatible.
    if (wantId && opts.reuse !== false && this._sessions.has(wantId)) {
      const existing = /** @type {SessionHandle} */ (this._sessions.get(wantId));
      const sameProfile = !existing.closed && existing._page.browser && !existing._page.browser.closed
        && existing._scale === scale
        && Boolean(existing._page.opts.transparent) === Boolean(opts.transparent);
      if (sameProfile) {
        if (html != null && existing.root === root) {
          await existing.setHtml(html, { data: resolvedData, seed: opts.seed, width: opts.width, height: opts.height, fps: opts.fps });
          return existing;
        }
        const sameData = JSON.stringify(existing._config.data ?? null) === JSON.stringify(resolvedData ?? null);
        if (file && existing.file === file && existing.root === root && sameData) {
          if (fileMtimeMs !== existing._fileMtimeMs || opts.reload || opts.width != null || opts.height != null || opts.fps != null || opts.seed != null) {
            await existing.reload({ data: resolvedData, seed: opts.seed, width: opts.width, height: opts.height, fps: opts.fps });
          }
          return existing;
        }
      }
      await existing.close().catch(() => {});
    }

    const id = wantId || `s${++this._seq}`;
    if (this._sessions.has(id)) {
      await /** @type {SessionHandle} */ (this._sessions.get(id)).close().catch(() => {});
    }

    const { entry: browserEntry } = await this.browserPool.acquire({
      chrome: opts.chrome,
      capture: opts.capture,
      gl: opts.gl,
      scale,
      log: opts.log,
    });
    let serverEntry = null;
    let page = null;
    let virtualKey = null;

    try {
      serverEntry = await this.serverPool.acquire(root, resolvedData, { confineRoot: !!opts.confineRoot });
      browserEntry.lastOrigin = serverEntry.server.origin;
      let url;
      if (html != null) {
        virtualKey = safeVirtualKey(id);
        serverEntry.virtualPages.set(virtualKey, {
          html,
          dir: file ? dirname(file) : root,
          data: resolvedData,
        });
        url = `${serverEntry.server.origin}/__gm_virtual/${virtualKey}`;
      } else {
        url = serverEntry.server.url(/** @type {string} */ (rel));
      }

      const config = {
        mode: opts.mode || 'render',
        seed: opts.seed ?? 1,
        data: resolvedData,
        fps: opts.fps,
        width: opts.width,
        height: opts.height,
      };
      const peeked = (opts.width == null || opts.height == null) ? peekHtmlSize(html, file) : { width: null, height: null };
      page = await this.browserPool.takePage(browserEntry, {
        width: opts.width || peeked.width || 1920,
        height: opts.height || peeked.height || 1080,
        scale,
        transparent: opts.transparent,
        timeoutMs: opts.timeoutMs,
        verbose: opts.verbose,
        onConsole: opts.onConsole,
      });

      let info = await page.open(url, config);
      if (info.width !== page.opts.width || info.height !== page.opts.height) {
        page.opts.width = info.width;
        page.opts.height = info.height;
        await page.setViewport(info.width, info.height);
        info = await page.evaluate('gm.inspect()');
      }

      const handle = new SessionHandle({
        id,
        manager: this,
        page,
        browserEntry,
        serverEntry,
        info,
        url,
        config,
        file,
        root,
        virtualKey,
        fileMtimeMs,
        scale,
      });
      if (this._closed) {
        throw new Error('SessionManager closed while opening session.');
      }
      if (this._sessions.has(id)) {
        await /** @type {SessionHandle} */ (this._sessions.get(id)).close().catch(() => {});
      }
      this._sessions.set(id, handle);
      // Replenish background same-origin standby tab after this open() finishes so we don't contend on Chrome's main thread.
      this.browserPool._replenishStandby(browserEntry, serverEntry.server.origin);
      return handle;
    } catch (e) {
      if (virtualKey && serverEntry) serverEntry.virtualPages.delete(virtualKey);
      if (page) await page.close().catch(() => {});
      if (serverEntry) this.serverPool.release(serverEntry);
      this.browserPool.release(browserEntry);
      throw e;
    }
  }

  /** @param {string} id */
  get(id) {
    const s = this._sessions.get(String(id));
    if (!s || s.closed) {
      const openIds = [...this._sessions.keys()];
      throw new Error(`No open session "${id}".${openIds.length ? ` Open sessions: ${openIds.join(', ')}.` : ' Call gm.open() first.'}`);
    }
    return s;
  }

  list() {
    return [...this._sessions.values()].filter((s) => !s.closed).map((s) => s.summary());
  }

  /** @param {string} id */
  async close(id) {
    const s = this._sessions.get(String(id));
    if (!s) return false;
    await s.close();
    return true;
  }

  /** @param {SessionHandle} handle */
  _onSessionClosed(handle) {
    if (this._sessions.get(handle.id) === handle) this._sessions.delete(handle.id);
    if (handle._released) return;
    handle._released = true;
    this.serverPool.release(handle._serverEntry);
    this.browserPool.release(handle._browserEntry);
  }

  poolStats() {
    return {
      sessions: this._sessions.size,
      browsers: this.browserPool.stats(),
      servers: this.serverPool.stats(),
    };
  }

  warmup(opts = {}) {
    return this.browserPool.warmup(opts);
  }

  /**
   * Close all open sessions (and optionally all pooled Chrome processes and servers).
   * @param {{ browsers?: boolean, permanent?: boolean }} [opts]
   */
  async closeAll(opts = {}) {
    if (opts.permanent) this._closed = true;
    const opening = [...this._openingById.values()];
    if (opening.length) await Promise.allSettled(opening);
    const list = [...this._sessions.values()];
    await Promise.allSettled(list.map((s) => s.close()));
    let closedBrowsers = 0;
    if (opts.browsers || opts.permanent) {
      closedBrowsers = await this.browserPool.closeAll({ permanent: !!opts.permanent });
      await this.serverPool.closeAll({ permanent: !!opts.permanent });
    }
    return { closedSessions: list.length, closedBrowsers };
  }
}
