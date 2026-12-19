// Structured, deeply-frozen in-memory catalog for givemotion's code-mode MCP `search` tool.
// Dynamically indexes built-in blocks, templates, check codes, and skill reference docs so it never drifts.
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = resolve(HERE, '..', '..');

/**
 * Recursively freeze an object graph so read-only `search` queries cannot mutate shared state.
 * @template T
 * @param {T} obj
 * @returns {T}
 */
function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  return obj;
}

/** Read metadata from every HTML block in `blocks/`. */
export function readBlocks(pkgRoot = PKG_ROOT) {
  const dir = join(pkgRoot, 'blocks');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.html'))
    .sort()
    .map((f) => {
      const file = join(dir, f);
      const txt = readFileSync(file, 'utf8');
      const meta = /<!--\s*block:\s*([\s\S]*?)-->/.exec(txt);
      /** @type {Record<string, string>} */
      const m = {};
      if (meta) {
        for (const line of meta[1].split('\n')) {
          const i = line.indexOf(':');
          if (i > 0) m[line.slice(0, i).trim()] = line.slice(i + 1).trim();
        }
      }
      return {
        name: f.replace(/\.html$/, ''),
        description: m.description || '',
        params: m.params || '',
        usage: m.usage || `<gm-include src="blocks/${f}"></gm-include>`,
        bytes: Buffer.byteLength(txt, 'utf8'),
      };
    });
}

/** List built-in starter templates in `templates/`. */
export function readTemplates(pkgRoot = PKG_ROOT) {
  const dir = join(pkgRoot, 'templates');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .filter((e) => {
      try { return statSync(join(dir, e)).isDirectory(); } catch { return false; }
    })
    .map((name) => {
      const files = readdirSync(join(dir, name)).sort();
      return { name, files };
    });
}

/** Parse check codes table from `skills/givemotion/references/check-codes.md`. */
function parseCheckCodes(pkgRoot = PKG_ROOT) {
  const file = join(pkgRoot, 'skills', 'givemotion', 'references', 'check-codes.md');
  if (!existsSync(file)) return [];
  const txt = readFileSync(file, 'utf8');
  const out = [];
  let section = '';
  for (const line of txt.split('\n')) {
    const h = /^##\s+(.+)$/.exec(line);
    if (h) { section = h[1].trim(); continue; }
    const row = /^\|\s*(`[^|]+`)\s*\|\s*(.+?)\s*\|$/.exec(line);
    if (!row) continue;
    const codes = [...row[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const description = row[2].trim();
    for (const code of codes) {
      out.push({ code, section, description });
    }
  }
  return out;
}

/** Index every markdown file under `skills/givemotion/`. */
function indexDocs(pkgRoot = PKG_ROOT) {
  const base = join(pkgRoot, 'skills', 'givemotion');
  if (!existsSync(base)) return [];
  /** @type {{ path: string, title: string, summary: string, bytes: number, headings: string[] }[]} */
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir).sort()) {
      const full = join(dir, e);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) { walk(full); continue; }
      if (!e.endsWith('.md')) continue;
      const rel = relative(base, full).split('\\').join('/');
      const txt = readFileSync(full, 'utf8');
      const titleMatch = /^#\s+(.+)$/m.exec(txt);
      const purposeMatch = /^Purpose:\s*(.+)$/m.exec(txt);
      const headings = [...txt.matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => m[1].trim());
      out.push({
        path: rel,
        title: titleMatch ? titleMatch[1].trim() : rel,
        summary: purposeMatch ? purposeMatch[1].trim() : '',
        bytes: Buffer.byteLength(txt, 'utf8'),
        headings,
      });
    }
  };
  walk(base);
  return out;
}

/**
 * Resolve a doc path safely inside `skills/givemotion/`.
 * @param {string} relPath
 * @param {string} [pkgRoot]
 */
export function readSkillDoc(relPath, pkgRoot = PKG_ROOT) {
  const base = join(pkgRoot, 'skills', 'givemotion');
  const clean = String(relPath || '').replace(/^\/+/, '').replace(/\\/g, '/');
  if (!clean || clean.includes('..') || !clean.endsWith('.md')) {
    throw new Error(`Invalid doc path "${relPath}". Use a relative .md path from catalog.docs (e.g. "SKILL.md" or "references/timeline.md").`);
  }
  const full = resolve(base, clean);
  if (!(full.startsWith(base + '/') || full.startsWith(base + '\\')) || !existsSync(full)) {
    throw new Error(`Doc not found: "${relPath}". Check catalog.docs for available paths.`);
  }
  return readFileSync(full, 'utf8');
}

/** Build the API spec entries describing every method exposed in `execute`. */
function buildApiCatalog() {
  return {
    sessions: [
      {
        name: 'gm.open',
        summary: 'Open or reuse a persistent composition session on a warm headless Chrome tab (almost instant on warm pool).',
        signature: 'gm.open(inputOrOpts, opts?) => Promise<SessionHandle>',
        params: {
          inputOrOpts: 'File path ("video.html"), folder, or { html: string, root?: string, id?: string, data?, width?, height?, fps?, scale?, seed?, transparent?, capture?, gl?, chrome?, timeoutMs?, reuse?: boolean }',
          opts: 'Optional OpenOptions + { id?: string, reuse?: boolean } when first arg is a path',
        },
        returns: 'SessionHandle with id, info, file, url, mode, currentTime, errors, and live control methods',
        example: 'const s = await gm.open("video.html"); await s.seek(1.5); const img = await s.capture({ inline: true });',
        fast: true,
      },
      {
        name: 'gm.session',
        summary: 'Retrieve an already-open persistent SessionHandle by id across execute calls.',
        signature: 'gm.session(id) => SessionHandle',
        params: { id: 'Session id returned by gm.open()' },
        returns: 'SessionHandle (throws if not found or closed)',
        example: 'const s = gm.session("main"); await s.seek(2.0);',
        fast: true,
      },
      {
        name: 'gm.sessions.list',
        summary: 'List all active persistent composition sessions.',
        signature: 'gm.sessions.list() => SessionSummary[]',
        params: {},
        returns: 'Array of { id, file, virtual, url, mode, currentTime, info, errorCount, lastUsedMs }',
        fast: true,
      },
      {
        name: 'gm.sessions.close',
        summary: 'Close a session tab by id (keeps warm browser alive for future tabs).',
        signature: 'gm.sessions.close(id) => Promise<boolean>',
        params: { id: 'Session id' },
        returns: 'true if closed, false if not found',
        fast: true,
      },
      {
        name: 'gm.sessions.closeAll',
        summary: 'Close all active sessions (pass { browsers: true } to also shut down pooled Chrome processes).',
        signature: 'gm.sessions.closeAll(opts?) => Promise<{ closedSessions: number, closedBrowsers: number }>',
        params: { opts: '{ browsers?: boolean }' },
        returns: 'Counts of closed sessions and browsers',
        fast: true,
      },
      {
        name: 'gm.sessions.poolStats',
        summary: 'Inspect warm browser pool, server pool, and cache hit statistics.',
        signature: 'gm.sessions.poolStats() => PoolStats',
        params: {},
        returns: '{ browsers, servers, sessions, hits, launches }',
        fast: true,
      },
      {
        name: 'gm.warmup',
        summary: 'Pre-launch a warm Chrome instance into the pool so the next gm.open() takes ~20 ms.',
        signature: 'gm.warmup(opts?) => Promise<{ chrome, mode, warmMs, reused }>',
        params: { opts: '{ chrome?, capture?, gl?, scale? }' },
        returns: 'Warm browser status and startup duration in ms',
        fast: true,
      },
    ],
    session: [
      {
        name: 'session.seek',
        summary: 'Seek the live composition to a time (seconds or time string like "1.5s", "45f", "0:02.5").',
        signature: 'session.seek(t) => Promise<{ time: number, frame: number, dirty?: boolean, needsReload?: boolean }>',
        params: { t: 'number (seconds) or string ("1.5s", "45f", "1:02.5")' },
        returns: 'Seek status with resolved time and frame index',
        fast: true,
      },
      {
        name: 'session.seekFrame',
        summary: 'Seek to an exact 0-based frame number.',
        signature: 'session.seekFrame(frame) => Promise<{ time: number, frame: number }>',
        params: { frame: 'Whole frame number >= 0' },
        returns: 'Seek status',
        fast: true,
      },
      {
        name: 'session.capture',
        summary: 'Capture the current (or specified) frame as PNG/JPEG Buffer, optionally cropping to a clip/selector, saving to disk, or attaching inline as an MCP image.',
        signature: 'session.capture(opts?) => Promise<Buffer>',
        params: {
          opts: '{ t?: number|string, frame?: number, format?: "png"|"jpeg", quality?: number, clip?: { x, y, width, height, scale? }, selector?: string, resetPaint?: boolean, saveTo?: string, inline?: boolean, label?: string }',
        },
        returns: 'Image Buffer (and attaches an MCP image content item when inline: true)',
        example: 'await s.capture({ t: 1.2, format: "jpeg", quality: 85, inline: true })',
        fast: true,
      },
      {
        name: 'session.captureMany',
        summary: 'Seek and capture multiple timestamps or frame numbers in one batch on the warm tab.',
        signature: 'session.captureMany(times, opts?) => Promise<Array<{ time: number, frame: number, bytes: number, buffer: Buffer, savedTo?: string }>>',
        params: {
          times: 'Array of numbers/time strings (e.g. [0, 0.5, "1.5s", "60f"])',
          opts: '{ format?: "png"|"jpeg", quality?: number, saveDir?: string, inline?: boolean, resetPaint?: boolean }',
        },
        returns: 'Array of captured frame metadata + Buffers',
        fast: true,
      },
      {
        name: 'session.eval',
        summary: 'Run arbitrary JS expression or function directly inside the composition page with full window.gm and DOM access.',
        signature: 'session.eval(exprOrFn, ...args) => Promise<any>',
        params: { exprOrFn: 'JS expression string or function(a, b, ...) serialized with JSON args', args: 'JSON-serializable arguments when passing a function' },
        returns: 'Return value from page evaluation',
        example: 'await s.eval((sel) => document.querySelector(sel)?.textContent, "h1")',
        fast: true,
      },
      {
        name: 'session.inspect',
        summary: 'Inspect element screen boxes, opacity, transforms, visibility, active clips with local times, and gm.log() output at one moment or over a time range.',
        signature: 'session.inspect(opts?) => Promise<object>',
        params: { opts: '{ at?: number|string, to?: number|string, every?: number|string, selector?: string, maxElements?: number, styles?: string[] }' },
        returns: 'Snapshot { time, frame, clips, elements, logs } or time-series rows when `to` is provided',
        fast: true,
      },
      {
        name: 'session.computedStyle',
        summary: 'Read computed CSS properties for matching elements at the current (or specified) time.',
        signature: 'session.computedStyle(selector, props?, opts?) => Promise<Array<{ selector: string, styles: Record<string, string> }>>',
        params: { selector: 'CSS selector', props: 'Array of CSS property names (default: transform, opacity, fontSize, color, backgroundColor, display, visibility, clipPath, filter)', opts: '{ at?: number|string, limit?: number }' },
        returns: 'Computed styles per matched element',
        fast: true,
      },
      {
        name: 'session.dom',
        summary: 'Inspect the live DOM subtree (tag, id, classes, attrs, rect, text, children) up to maxDepth.',
        signature: 'session.dom(selector?, opts?) => Promise<object>',
        params: { selector: 'Root CSS selector (default "body")', opts: '{ maxDepth?: number, maxChildren?: number, at?: number|string }' },
        returns: 'Structured DOM tree snapshot',
        fast: true,
      },
      {
        name: 'session.timeline',
        summary: 'Return full runtime timeline info: width, height, fps, duration, frames, clips, transitions, cameraShots, media, issues, currentTime.',
        signature: 'session.timeline() => Promise<CompositionInfo & { currentTime: number, errors: PageError[] }>',
        params: {},
        returns: 'Live timeline metadata',
        fast: true,
      },
      {
        name: 'session.setHtml',
        summary: 'Hot-swap composition HTML in memory and reload the warm tab (~15-40 ms) without writing to disk. Relative assets in root still resolve.',
        signature: 'session.setHtml(html, opts?) => Promise<CompositionInfo>',
        params: { html: 'Full HTML composition string', opts: '{ data?, seed?, width?, height?, fps?, keepTime?: boolean }' },
        returns: 'Updated CompositionInfo',
        fast: true,
      },
      {
        name: 'session.reload',
        summary: 'Reload the composition from disk (or fresh history) on the warm tab, optionally overriding data/seed/size/fps.',
        signature: 'session.reload(opts?) => Promise<CompositionInfo>',
        params: { opts: '{ data?, seed?, width?, height?, fps?, keepTime?: boolean }' },
        returns: 'Updated CompositionInfo',
        fast: true,
      },
      {
        name: 'session.injectCSS',
        summary: 'Live-inject or replace a <style> sheet in the page without reloading.',
        signature: 'session.injectCSS(css, id?) => Promise<{ id: string, injected: boolean }>',
        params: { css: 'CSS text', id: 'Optional style tag id (default "gm-mcp-live-css")' },
        returns: '{ id, injected }',
        fast: true,
      },
      {
        name: 'session.setViewport',
        summary: 'Resize the live tab viewport (and optional deviceScaleFactor).',
        signature: 'session.setViewport(width, height, scale?) => Promise<{ width, height, scale }>',
        params: { width: 'Pixels', height: 'Pixels', scale: 'Optional device scale factor' },
        returns: 'Applied viewport dimensions',
        fast: true,
      },
      {
        name: 'session.install',
        summary: 'Install a persistent script into the page (re-runs automatically after reload/reopen).',
        signature: 'session.install(name, source) => Promise<any>',
        params: { name: 'Unique helper name', source: 'JavaScript source string' },
        returns: 'Evaluation result',
        fast: true,
      },
      {
        name: 'session.resetPaint',
        summary: 'Drop cached compositor layer raster state (useful after large jumps for exact tile parity).',
        signature: 'session.resetPaint(onlyTextLayers?) => Promise<boolean>',
        params: { onlyTextLayers: 'boolean (default false)' },
        returns: 'true if layers were dropped',
        fast: true,
      },
      {
        name: 'session.cdp',
        summary: 'Direct raw Chrome DevTools Protocol escape hatch on this tab session (DOM.*, CSS.*, Page.*, Emulation.*, Runtime.*, Performance.*, Accessibility.*, Network.*).',
        signature: 'session.cdp(method, params?) => Promise<any>',
        params: { method: 'CDP method string (e.g. "Performance.getMetrics", "DOM.getDocument")', params: 'CDP parameter object' },
        returns: 'Raw CDP result object',
        example: 'await s.cdp("Performance.enable"); const m = await s.cdp("Performance.getMetrics");',
        fast: true,
      },
      {
        name: 'session.clearErrors',
        summary: 'Clear accumulated console/script/network errors on this session.',
        signature: 'session.clearErrors() => void',
        params: {},
        returns: 'void',
        fast: true,
      },
      {
        name: 'session.close',
        summary: 'Close this session tab (keeps the warm Chrome process pooled).',
        signature: 'session.close() => Promise<void>',
        params: {},
        returns: 'void',
        fast: true,
      },
    ],
    pipeline: [
      {
        name: 'gm.render',
        summary: 'Render a composition to MP4, WebM, MOV, GIF, PNG frames, or audio-only with full encoder, part-cache, scale, motion-blur, transparency, and multi-worker controls.',
        signature: 'gm.render(input, opts?) => Promise<RenderResult>',
        params: {
          input: 'HTML file path or folder',
          opts: 'RenderOptions: { output, format, quality, crf, codec, hardware, scale, fps, width, height, frames, redo, cache, cacheDir, cacheKey, workers, transparent, muted, motionBlur, shutter, data, seed, force, lossless, quiet }',
        },
        returns: 'VideoRenderResult or AudioRenderResult',
        fast: false,
      },
      {
        name: 'gm.still',
        summary: 'One-shot render of a single frame at time t (seconds) to a PNG/JPEG Buffer.',
        signature: 'gm.still(input, t?, opts?) => Promise<Buffer>',
        params: { input: 'HTML file', t: 'Seconds (default 0)', opts: 'StillOptions' },
        returns: 'Buffer (PNG/JPEG)',
        fast: false,
      },
      {
        name: 'gm.stills',
        summary: 'Render multiple timestamps of a composition and return image Buffers + info + errors.',
        signature: 'gm.stills(input, times, opts?) => Promise<{ buffers: Buffer[], info: CompositionInfo, errors: PageError[] }>',
        params: { input: 'HTML file', times: 'number[] (seconds)', opts: 'StillOptions' },
        returns: '{ buffers, info, errors }',
        fast: false,
      },
      {
        name: 'gm.check',
        summary: 'Run givemotion layout, readability, contrast, overlap, pacing, motion, asset, and script diagnostics.',
        signature: 'gm.check(input, opts?) => Promise<CheckReport>',
        params: { input: 'HTML file', opts: 'CheckOptions: { at, from, to, fast, contrastSamples, safeZone, pacing, motion, workers, data, seed, transparent }' },
        returns: 'CheckReport { ok, errors, warnings, notes, issues, info, motion, logs }',
        fast: false,
      },
      {
        name: 'gm.formatReport',
        summary: 'Format a CheckReport into human-readable CLI report text.',
        signature: 'gm.formatReport(report, opts?) => string',
        params: { report: 'CheckReport', opts: '{ file?: string }' },
        returns: 'Formatted string',
        fast: true,
      },
      {
        name: 'gm.snapshot',
        summary: 'Render key moments into PNGs, a contact sheet (sheet.png), and optional onion-skin trail (trail.png) or safe-zone grid.',
        signature: 'gm.snapshot(input, opts?) => Promise<SnapshotResult>',
        params: { input: 'HTML file', opts: 'SnapshotOptions: { output, times, every, from, to, transitions, max, sheetOnly, cols, grid, trail, safeZone, transparent }' },
        returns: 'SnapshotResult { sheet, files, times, info, errors, problems, trail? }',
        fast: false,
      },
      {
        name: 'gm.review',
        summary: 'Build a full viewer review folder: overview.png, holds.png, motion strips, beats.png, check report, and REVIEW.md.',
        signature: 'gm.review(input, opts?) => Promise<ReviewResult>',
        params: { input: 'HTML file', opts: 'OpenOptions & { output?, brief? }' },
        returns: '{ dir, review, overview, holds, motion, errors, warnings, report }',
        fast: false,
      },
      {
        name: 'gm.inspect',
        summary: 'One-shot timeline inspection returning CompositionInfo + file + pageErrors.',
        signature: 'gm.inspect(input, opts?) => Promise<InspectResult>',
        params: { input: 'HTML file', opts: 'OpenOptions' },
        returns: 'InspectResult',
        fast: false,
      },
      {
        name: 'gm.bundle',
        summary: 'Create a standalone HTML bundle (runtime & fonts inlined, blocks expanded, assets copied) + <gm-player>.',
        signature: 'gm.bundle(input, opts?) => { outDir, page, player, files, skipped }',
        params: { input: 'HTML file', opts: '{ output?, data? }' },
        returns: 'Bundle output paths and asset counts',
        fast: true,
      },
      {
        name: 'gm.expandIncludes',
        summary: 'Expand <gm-include> tags in an HTML string without opening a browser.',
        signature: 'gm.expandIncludes(html, fileDir, rootDir) => string',
        params: { html: 'HTML source', fileDir: 'Directory of HTML file', rootDir: 'Project root' },
        returns: 'Expanded HTML string',
        fast: true,
      },
      {
        name: 'gm.injectRuntime',
        summary: 'Inject givemotion runtime and preset CSS into an HTML string.',
        signature: 'gm.injectRuntime(html, opts?) => string',
        params: { html: 'HTML source', opts: '{ inlineConfig? }' },
        returns: 'HTML string with runtime injected',
        fast: true,
      },
      {
        name: 'gm.resolveInput',
        summary: 'Resolve a composition file path and its project root.',
        signature: 'gm.resolveInput(input) => { file, root, rel }',
        params: { input: 'Path or directory' },
        returns: '{ file, root, rel }',
        fast: true,
      },
    ],
    analysis: [
      {
        name: 'gm.analyze',
        summary: 'Analyze any MP4/video file: cuts, shot lengths, transitions, camera moves, pacing, palette, beat sync, smoothness score, and contact sheets.',
        signature: 'gm.analyze(videoFile, opts?) => Promise<VideoAnalysis>',
        params: { videoFile: 'Path to video file', opts: '{ output?, every?, sheets?, audio?, motion?, strips?, chrome? }' },
        returns: 'VideoAnalysis report object',
        fast: false,
      },
      {
        name: 'gm.compareAnalyses',
        summary: 'Compare two VideoAnalysis reports (yours vs reference) and list differences.',
        signature: 'gm.compareAnalyses(yours, reference) => string[]',
        params: { yours: 'VideoAnalysis', reference: 'VideoAnalysis' },
        returns: 'Array of difference strings',
        fast: true,
      },
      {
        name: 'gm.formatAnalysis',
        summary: 'Format a VideoAnalysis object into a Markdown report.',
        signature: 'gm.formatAnalysis(analysis) => string',
        params: { analysis: 'VideoAnalysis' },
        returns: 'Markdown text',
        fast: true,
      },
      {
        name: 'gm.probeVideo',
        summary: 'Fast ffprobe metadata check: duration, fps, width, height, hasAudio, codec.',
        signature: 'gm.probeVideo(videoFile) => VideoMeta',
        params: { videoFile: 'Path to video file' },
        returns: '{ duration, fps, width, height, hasAudio, codec }',
        fast: true,
      },
      {
        name: 'gm.grabFrames',
        summary: 'Extract chosen timestamps from any video file as JPEG Buffers in a single ffmpeg pass.',
        signature: 'gm.grabFrames(videoFile, times, opts?) => Promise<Map<number, Buffer>>',
        params: { videoFile: 'Path to video', times: 'number[] (seconds)', opts: '{ fps?, width? }' },
        returns: 'Map of frameIndex -> JPEG Buffer',
        fast: true,
      },
      {
        name: 'gm.audio',
        summary: 'Analyze an audio file: BPM, beat times, downbeats, strong onsets, biggest hits, quiet gaps, loudness per second.',
        signature: 'gm.audio(audioFile, opts?) => Promise<AudioAnalysis>',
        params: { audioFile: 'Path to audio file', opts: '{ fps?, chrome? }' },
        returns: 'AudioAnalysis object',
        fast: false,
      },
      {
        name: 'gm.formatAudio',
        summary: 'Format an AudioAnalysis result into readable text + <html data-bpm> snippet.',
        signature: 'gm.formatAudio(analysis) => string',
        params: { analysis: 'AudioAnalysis' },
        returns: 'Formatted string',
        fast: true,
      },
      {
        name: 'gm.words',
        summary: 'Load a voice-over transcript (or HTML with data-words) and return words with @word / @word#2 tokens.',
        signature: 'gm.words(input, opts?) => { file, words, tokens, formatted }',
        params: { input: '.html page with data-words or .json transcript', opts: '{ near?: number, span?: number }' },
        returns: '{ file, words, tokens, formatted }',
        fast: true,
      },
    ],
    blocks: [
      {
        name: 'gm.blocks.list',
        summary: 'List all built-in HTML blocks (titles, charts, captions, cursor, browser-window, code-window, etc.).',
        signature: 'gm.blocks.list() => BlockMeta[]',
        params: {},
        returns: 'Array of { name, description, params, usage, bytes }',
        fast: true,
      },
      {
        name: 'gm.blocks.read',
        summary: 'Read the full HTML/CSS/JS source of a built-in block.',
        signature: 'gm.blocks.read(name) => string',
        params: { name: 'Block name (e.g. "captions", "bar-chart", "code-window")' },
        returns: 'Block source text',
        fast: true,
      },
      {
        name: 'gm.blocks.add',
        summary: 'Copy one or more built-in blocks into a target folder.',
        signature: 'gm.blocks.add(names, dir?) => string[]',
        params: { names: 'string or string[]', dir: 'Target folder (default "blocks")' },
        returns: 'Array of written file paths',
        fast: true,
      },
    ],
    templates: [
      {
        name: 'gm.templates.list',
        summary: 'List built-in starter project templates.',
        signature: 'gm.templates.list() => Array<{ name: string, files: string[] }>',
        params: {},
        returns: 'Templates metadata',
        fast: true,
      },
      {
        name: 'gm.templates.init',
        summary: 'Scaffold a new givemotion composition directory from a template.',
        signature: 'gm.templates.init(dir, opts?) => { dir: string, files: string[] }',
        params: { dir: 'Destination directory', opts: '{ template?: string, force?: boolean }' },
        returns: 'Created directory and copied file list',
        fast: true,
      },
    ],
    docs: [
      {
        name: 'gm.docs.list',
        summary: 'List all bundled skill docs (SKILL.md + references/**/*.md) with titles, summaries, and headings.',
        signature: 'gm.docs.list() => DocEntry[]',
        params: {},
        returns: 'Array of doc metadata entries',
        fast: true,
      },
      {
        name: 'gm.docs.read',
        summary: 'Read the full markdown content of SKILL.md or any references/*.md guide.',
        signature: 'gm.docs.read(path) => string',
        params: { path: 'Relative path from gm.docs.list() (e.g. "references/timeline.md")' },
        returns: 'Markdown text',
        fast: true,
      },
    ],
    env: [
      {
        name: 'gm.env.doctor',
        summary: 'Inspect environment health: Node version, Chrome binary/kind, ffmpeg encoders, cache dir, machine browser/memory limits.',
        signature: 'gm.env.doctor() => Promise<DoctorInfo>',
        params: {},
        returns: '{ version, node, chrome, ffmpeg, encoders, cacheDir, limits }',
        fast: true,
      },
      {
        name: 'gm.env.findChrome',
        summary: 'Find Chrome / chrome-headless-shell on this machine.',
        signature: 'gm.env.findChrome(explicit?) => Promise<ChromeInfo | null>',
        params: { explicit: 'Optional explicit binary path' },
        returns: '{ path, kind } | null',
        fast: true,
      },
      {
        name: 'gm.env.machineLimits',
        summary: 'Return shared browser/memory limits for this machine.',
        signature: 'gm.env.machineLimits() => Promise<{ browsers, memMB, reserveMB }>',
        params: {},
        returns: 'Machine limits',
        fast: true,
      },
      {
        name: 'gm.env.parseTime',
        summary: 'Parse a givemotion time string ("1.5s", "45f", "1:02.5", 2.5) into seconds.',
        signature: 'gm.env.parseTime(value, fps?) => number',
        params: { value: 'number | string', fps: 'Frames per second (required for "45f")' },
        returns: 'Seconds',
        fast: true,
      },
      {
        name: 'gm.env.parseScale',
        summary: 'Parse a render scale number or fraction ("2", "4/3") into a numeric multiplier.',
        signature: 'gm.env.parseScale(value) => number | undefined',
        params: { value: 'number | string' },
        returns: 'Scale multiplier',
        fast: true,
      },
    ],
    files: [
      {
        name: 'gm.files.read',
        summary: 'Read a UTF-8 text file (or Buffer with { encoding: null }) relative to cwd (respects --root boundary when configured).',
        signature: 'gm.files.read(path, opts?) => string | Buffer',
        params: { path: 'File path', opts: '{ encoding?: BufferEncoding | null }' },
        returns: 'File content',
        fast: true,
      },
      {
        name: 'gm.files.write',
        summary: 'Write a text or Buffer file (creates parent folders automatically; respects --root boundary).',
        signature: 'gm.files.write(path, content) => { path: string, bytes: number }',
        params: { path: 'File path', content: 'string | Buffer | Uint8Array' },
        returns: '{ path, bytes }',
        fast: true,
      },
      {
        name: 'gm.files.exists',
        summary: 'Check whether a file or folder exists.',
        signature: 'gm.files.exists(path) => boolean',
        params: { path: 'Path' },
        returns: 'boolean',
        fast: true,
      },
      {
        name: 'gm.files.list',
        summary: 'List files and subdirectories in a folder (skips hidden files when inside --root unless includeHidden: true).',
        signature: 'gm.files.list(dir?, opts?) => Array<{ name: string, type: "file"|"dir", bytes?: number }>',
        params: { dir: 'Directory (default cwd)', opts: '{ recursive?: boolean, includeHidden?: boolean, maxEntries?: number }' },
        returns: 'Directory entries',
        fast: true,
      },
      {
        name: 'gm.files.stat',
        summary: 'Get file size, type, and mtimeMs.',
        signature: 'gm.files.stat(path) => { path, type, bytes, mtimeMs }',
        params: { path: 'Path' },
        returns: 'Stat summary',
        fast: true,
      },
      {
        name: 'gm.files.mkdir',
        summary: 'Create a directory recursively.',
        signature: 'gm.files.mkdir(dir) => string',
        params: { dir: 'Directory path' },
        returns: 'Resolved directory path',
        fast: true,
      },
      {
        name: 'gm.files.remove',
        summary: 'Remove a file or directory (requires { recursive: true } for non-empty dirs).',
        signature: 'gm.files.remove(path, opts?) => boolean',
        params: { path: 'Path', opts: '{ recursive?: boolean, force?: boolean }' },
        returns: 'true if removed',
        fast: true,
      },
    ],
    media: [
      {
        name: 'gm.image',
        summary: 'Attach a PNG/JPEG/WebP/GIF Buffer or image file directly to the MCP tool response as a native visual image block so the agent can see it immediately.',
        signature: 'gm.image(bufferOrPath, opts?) => { attached: true, mimeType: string, bytes: number, label?: string }',
        params: { bufferOrPath: 'Buffer, Uint8Array, or path to image file', opts: '{ mimeType?: string, label?: string }' },
        returns: 'Attachment summary (image is appended to MCP content blocks)',
        example: 'gm.image(await s.capture({ t: 1.5, format: "jpeg" }), { label: "t=1.5s" })',
        fast: true,
      },
    ],
  };
}

/** Browser-side runtime reference (`window.gm`, HTML attributes, transitions, easings, bundled fonts). */
function buildRuntimeCatalog() {
  return {
    htmlAttributes: {
      document: ['data-width', 'data-height', 'data-fps', 'data-duration', 'data-background', 'data-safe-zone', 'data-words', 'data-bpm', 'data-beat-offset', 'data-bar-offset', 'data-beats-per-bar', 'data-motion'],
      timing: ['data-start', 'data-duration', 'data-end', 'data-sequence', 'data-cuts', 'data-cut-align', 'data-gap', 'data-transition'],
      animation: ['data-enter', 'data-exit', 'data-split', 'data-stagger', 'data-count', 'data-count-roll', 'data-roll', 'data-type', 'data-scramble', 'data-camera', 'data-parallax', 'data-morph', 'data-fit', 'data-pulse', 'data-sketch', 'data-anchor'],
      dataAndChecks: ['data-bind', 'data-bind-*', 'data-expect', 'data-check'],
    },
    transitions: [
      'fade', 'fade-up', 'dip', 'blur', 'zoom', 'zoom-through', 'flip', 'diagonal', 'clock', 'iris', 'morph',
      'push-left', 'push-right', 'push-up', 'push-down',
      'cover-left', 'cover-right', 'cover-up', 'cover-down',
      'whip-left', 'whip-right', 'whip-up', 'whip-down',
      'wipe-left', 'wipe-right', 'wipe-up', 'wipe-down',
    ],
    easings: [
      'linear', 'power1.in', 'power1.out', 'power1.inOut', 'power2.in', 'power2.out', 'power2.inOut',
      'power3.in', 'power3.out', 'power3.inOut', 'power4.in', 'power4.out', 'power4.inOut',
      'sine.in', 'sine.out', 'sine.inOut', 'expo.in', 'expo.out', 'expo.inOut',
      'circ.in', 'circ.out', 'circ.inOut', 'back.in', 'back.out', 'back.inOut', 'elastic.out', 'bounce.out',
      'spring', 'steps(n)', 'cubic-bezier(x1,y1,x2,y2)',
    ],
    builtInFonts: ['Inter', 'JetBrains Mono', 'Playfair Display', 'Space Grotesk', 'Bebas Neue', 'Nunito', 'Caveat'],
    windowGm: [
      'gm.timeline(scope?)', 'gm.set(target, vars)', 'gm.fly(target, opts)', 'gm.camera(worldSel, opts)',
      'gm.path.travel(el, path, opts)', 'gm.shape', 'gm.sketch', 'gm.connect(from, to, opts)', 'gm.rect(el, opts)',
      'gm.chart.line(el, opts)', 'gm.audio(src)', 'gm.burst(target, opts)', 'gm.onFrame(scopeOrFn, fn?)',
      'gm.onLayout(scopeOrFn, fn?)', 'gm.word(token)', 'gm.beat(n)', 'gm.bar(n)', 'gm.spring(opts)',
      'gm.noise(x, y?)', 'gm.random()', 'gm.log(...args)', 'gm.data', 'gm.time', 'gm.frame', 'gm.fps',
      'gm.width', 'gm.height', 'gm.duration', 'gm.seek(t)', 'gm.ready()',
    ],
  };
}

/** CLI commands summary for quick discovery. */
function buildCliCatalog() {
  return [
    { command: 'givemotion mcp', summary: 'Run the code-mode MCP server over stdio (--root, --warm, --chrome, --idle-ms, --timeout-ms).' },
    { command: 'givemotion render [file] -o out.mp4', summary: 'Render composition to mp4/webm/mov/gif/png frames or audio.' },
    { command: 'givemotion still [file] -t 2.5 -o a.png', summary: 'Render one frame.' },
    { command: 'givemotion check [file]', summary: 'Find layout, readability, contrast, pacing, motion, script, and asset problems.' },
    { command: 'givemotion snapshot [file] -o dir', summary: 'Key moments as PNGs + contact sheet (sheet.png) + optional trail/grid.' },
    { command: 'givemotion review [file] -o dir', summary: 'Viewer review folder: overview, holds, motion strips, beats, check report, REVIEW.md.' },
    { command: 'givemotion inspect [file]', summary: 'Timeline JSON or element geometry at --at / across --to.' },
    { command: 'givemotion analyze <video.mp4>', summary: 'Analyze cuts, shots, transitions, camera, pacing, colors, beat sync, smoothness.' },
    { command: 'givemotion audio <file>', summary: 'Tempo, beats, downbeats, onsets, loudness.' },
    { command: 'givemotion words <page.html|voice.json>', summary: 'Word timings and @token names.' },
    { command: 'givemotion captions <file.json|.srt>', summary: 'Preview caption block paging.' },
    { command: 'givemotion bundle [file] -o dir', summary: 'Standalone HTML + <gm-player> bundle.' },
    { command: 'givemotion dev [file]', summary: 'Live preview studio in the browser.' },
    { command: 'givemotion blocks / add <block>', summary: 'List or copy ready-made HTML blocks.' },
    { command: 'givemotion init / skill / install / doctor / bench / clean', summary: 'Setup, skill pack, diagnostics, benchmarks, cache cleanup.' },
  ];
}

let cachedCatalog = null;

/**
 * Build (and cache) the deeply-frozen Code Mode catalog.
 * @param {{ fresh?: boolean, pkgRoot?: string }} [opts]
 */
export function buildCatalog(opts = {}) {
  const pkgRoot = opts.pkgRoot || PKG_ROOT;
  if (!opts.fresh && pkgRoot === PKG_ROOT && cachedCatalog) return cachedCatalog;
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
  const api = buildApiCatalog();
  const catalog = deepFreeze({
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    api,
    runtime: buildRuntimeCatalog(),
    blocks: readBlocks(pkgRoot),
    templates: readTemplates(pkgRoot),
    checkCodes: parseCheckCodes(pkgRoot),
    docs: indexDocs(pkgRoot),
    cli: buildCliCatalog(),
  });
  if (pkgRoot === PKG_ROOT) cachedCatalog = catalog;
  return catalog;
}
