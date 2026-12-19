// Comprehensive tests for givemotion's zero-dependency Code Mode MCP server (`givemotion mcp`).
// Covers catalog/search sandboxing, JSON-RPC NDJSON & Content-Length framing, cancellation,
// --root path/symlink confinement, serialization, MCP image attachments, warm browser pooling,
// live session control, crash recovery, and concurrency/lifecycle stress.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpServer, buildCatalog, runSearch, runExecute, SessionManager } from '../src/mcp.js';
import { findChrome } from '../src/browser.js';
import { startServer } from '../src/server.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(join(tmpdir(), 'gm-mcp-test-'));
test.after(() => rmSync(TMP, { recursive: true, force: true }));

const CHROME = findChrome();

const SAMPLE_HTML = (title = 'Hello MCP', bg = '#101420', width = 640, height = 360) => `<!doctype html>
<html data-width="${width}" data-height="${height}" data-fps="30" data-duration="2">
<head><style>
  body { margin: 0; background: ${bg}; color: #fff; font-family: Inter, sans-serif; display: grid; place-items: center; }
  h1 { font-size: 64px; margin: 0; }
</style></head>
<body>
  <section class="scene" id="main-scene"><h1 id="title">${title}</h1></section>
  <script>
    gm.timeline('#main-scene').fromTo('#title', { y: 60, opacity: 0 }, { y: 0, opacity: 1, duration: 1.0 }, 0);
  </script>
</body></html>`;

// ---------------------------------------------------------------------------
// 1. Catalog & `search` sandboxing
// ---------------------------------------------------------------------------

test('mcp catalog: dynamically indexes APIs, blocks, templates, check codes, runtime, and skill docs', () => {
  const cat = buildCatalog({ fresh: true });
  assert.equal(cat.name, 'givemotion');
  assert.ok(cat.api.sessions.length >= 6);
  assert.ok(cat.api.session.length >= 15);
  assert.ok(cat.api.pipeline.length >= 10);
  assert.ok(cat.api.analysis.length >= 6);
  assert.ok(cat.blocks.length >= 15);
  assert.ok(cat.blocks.some((b) => b.name === 'captions'));
  assert.ok(cat.templates.some((t) => t.name === 'starter'));
  assert.ok(cat.checkCodes.length >= 25);
  assert.ok(cat.checkCodes.some((c) => c.code === 'low-contrast'));
  assert.ok(cat.docs.some((d) => d.path === 'SKILL.md'));
  assert.ok(cat.docs.some((d) => d.path === 'references/mcp.md'));
  assert.ok(cat.runtime.transitions.includes('morph'));
  assert.ok(cat.runtime.builtInFonts.includes('Inter'));
  assert.ok(Object.isFrozen(cat));
  assert.ok(Object.isFrozen(cat.blocks));
  assert.ok(Object.isFrozen(cat.api.session));
});

test('mcp search: accepts arrow functions, trailing semicolons, bare statements, and readDoc()', async () => {
  const r1 = await runSearch(`async () => catalog.blocks.map(b => b.name);`);
  assert.ok(Array.isArray(r1.result) && r1.result.includes('title-card'));

  const r2 = await runSearch(`() => catalog.runtime.builtInFonts.length`);
  assert.equal(r2.result, 7);

  const r3 = await runSearch(`const hits = catalog.checkCodes.filter(c => c.code === 'text-offscreen'); return hits.length;`);
  assert.equal(r3.result, 1);

  const r4 = await runSearch(`async () => readDoc('references/mcp.md')`);
  assert.match(r4.text, /givemotion mcp/);

  // Trailing single-line comments must not swallow the closing parenthesis
  const r5 = await runSearch(`async () => 42 // trailing comment`);
  assert.equal(r5.result, 42);
  const r6 = await runSearch(`async () => 43; // semi + comment`);
  assert.equal(r6.result, 43);
});

test('mcp search: deeply frozen catalog and strict sandbox block mutation, host escapes, prototype pollution, and microtask DoS', async () => {
  const beforeLen = buildCatalog().blocks.length;
  await assert.rejects(() => runSearch(`async () => { 'use strict'; catalog.blocks.push({ name: 'evil' }); }`));
  assert.equal(buildCatalog().blocks.length, beforeLen, 'catalog unchanged after mutation attempt');

  // Host prototype pollution cannot leak to host Object.prototype
  await runSearch(`async () => { try { catalog.__proto__.gmPolluted = 123; } catch {} return true; }`);
  assert.equal(/** @type {any} */ ({}).gmPolluted, undefined, 'host Object.prototype not polluted');

  // Host Function constructor cannot be reached via readDoc or catalog
  await assert.rejects(() => runSearch(`async () => eval('1 + 1')`), /Code generation from strings disallowed/);
  await assert.rejects(() => runSearch(`async () => new Function('return 1')()`), /Code generation from strings disallowed/);
  await assert.rejects(() => runSearch(`async () => ({}).constructor.constructor('return process')()`), /Code generation from strings disallowed/);
  await assert.rejects(() => runSearch(`async () => readDoc.constructor('return process')()`), /Code generation from strings disallowed/);
  await assert.rejects(() => runSearch(`async () => catalog.constructor.constructor('return process')()`), /Code generation from strings disallowed/);
  await assert.rejects(() => runSearch(`async () => await import('node:fs')`), /Dynamic import|dynamic import callback|ERR_VM_DYNAMIC_IMPORT/i);
  await assert.rejects(() => runSearch(`async () => readDoc('../../package.json')`), /Invalid doc path/);
  await assert.rejects(() => runSearch(`async () => process.env`), /process is not defined/);

  // Sync infinite loop inside async arrow and unresolved Promise both time out cleanly
  await assert.rejects(() => runSearch(`async () => { while (true) {} }`, { timeoutMs: 120 }), /timed out/i);
  await assert.rejects(() => runSearch(`async () => new Promise(() => {})`, { timeoutMs: 120 }), /timed out/i);
});

test('mcp search: enforces sync timeout and truncation flag', async () => {
  await assert.rejects(() => runSearch(`() => { while (true) {} }`, { timeoutMs: 150 }), /timed out/i);

  const trunc = await runSearch(`async () => 'x'.repeat(40000)`, { truncate: true });
  assert.equal(trunc.truncated, true);
  assert.match(trunc.text, /\[truncated \d+ chars/);

  const full = await runSearch(`async () => 'x'.repeat(30000)`, { truncate: false });
  assert.equal(full.truncated, false);
  assert.equal(full.text.length, 30000);
});

// ---------------------------------------------------------------------------
// 2. JSON-RPC 2.0 MCP Server & Transport Framing
// ---------------------------------------------------------------------------

test('mcp protocol: initialize, ping, tools/list, tools/call, resources, batch, and error codes', async () => {
  const srv = createMcpServer({ rootDir: TMP });
  try {
    const init = await srv.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'givemotion');
    assert.ok(init.result.capabilities.tools);

    assert.equal(await srv.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    assert.deepEqual((await srv.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })).result, {});

    const tl = await srv.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.deepEqual(tl.result.tools.map((t) => t.name), ['search', 'execute']);

    const sc = await srv.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search', arguments: { code: 'async () => catalog.name' } } });
    assert.equal(sc.result.isError, false);
    assert.equal(sc.result.content[0].text, 'givemotion');

    const rl = await srv.handleMessage({ jsonrpc: '2.0', id: 5, method: 'resources/list' });
    assert.ok(rl.result.resources.some((r) => r.uri === 'givemotion://catalog'));
    const rr = await srv.handleMessage({ jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: 'givemotion://docs/references/mcp.md' } });
    assert.match(rr.result.contents[0].text, /givemotion mcp/);

    // Batch request
    const batch = await srv.handleMessage([
      { jsonrpc: '2.0', id: 10, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'execute', arguments: { code: 'async () => 2 + 2' } } },
    ]);
    assert.equal(batch.length, 2);
    assert.equal(batch[1].result.content[0].text, '4');

    // Error codes
    assert.equal((await srv.handleMessage({ jsonrpc: '2.0', id: 20, method: 'nope' })).error.code, -32601);
    assert.equal((await srv.handleMessage({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'nope', arguments: { code: '1' } } })).error.code, -32602);
    assert.equal((await srv.handleMessage({ jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'search', arguments: { code: '' } } })).error.code, -32602);
    assert.equal((await srv.handleMessage([])).error.code, -32600);

    // User script error returns isError: true inside result
    const errRes = await srv.handleMessage({ jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'execute', arguments: { code: 'async () => { throw new Error("boom"); }' } } });
    assert.equal(errRes.result.isError, true);
    assert.match(errRes.result.content[0].text, /boom/);
  } finally {
    await srv.close();
  }
});

test('mcp transport: auto-detects Content-Length framing with multi-byte UTF-8 and chunked delivery', async () => {
  const srv = createMcpServer({ rootDir: TMP });
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (d) => chunks.push(d));
  const conn = srv.connect(input, output);

  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: { name: 'execute', arguments: { code: 'async () => "olá — 🎬"' } },
  });
  // Include a preceding Content-Type header to verify multi-header LSP/MCP framing works.
  const framed = Buffer.from(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`, 'utf8');
  // Drip-feed 7 bytes at a time to stress header + body reassembly.
  for (let i = 0; i < framed.length; i += 7) input.write(framed.subarray(i, i + 7));
  input.end();
  await conn.done;

  const raw = Buffer.concat(chunks);
  const sepIdx = raw.indexOf('\r\n\r\n');
  assert.ok(sepIdx > 0, 'replied using Content-Length framing');
  const header = raw.subarray(0, sepIdx).toString('ascii');
  const len = parseInt(/Content-Length:\s*(\d+)/i.exec(header)[1], 10);
  const bodyBuf = raw.subarray(sepIdx + 4);
  assert.equal(bodyBuf.length, len, 'Content-Length matches exact UTF-8 byte length');
  const parsed = JSON.parse(bodyBuf.toString('utf8'));
  assert.equal(parsed.id, 42);
  assert.equal(parsed.result.content[0].text, 'olá — 🎬');
});

test('mcp transport: notifications/cancelled aborts in-flight execute call cleanly', async () => {
  const srv = createMcpServer({ rootDir: TMP });
  try {
    const p = srv.handleMessage({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'execute', arguments: { code: 'async () => new Promise((r) => setTimeout(r, 10000))', timeoutMs: 15000 } },
    });
    await new Promise((r) => setTimeout(r, 30));
    await srv.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99 } });
    const res = await p;
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /cancelled/i);
  } finally {
    await srv.close();
  }
});

test('mcp CLI stdio: spawned `givemotion mcp` keeps stdout clean JSON-RPC and exits cleanly on stdin EOF', async () => {
  const proc = spawn(process.execPath, [join(ROOT, 'src', 'cli.js'), 'mcp', '--root', TMP], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: proc.stdout });
  const responses = [];
  rl.on('line', (line) => responses.push(JSON.parse(line)));

  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'execute', arguments: { code: 'async () => { console.log("hi"); return gm.env.parseTime("45f", 30); }' } } }) + '\n');
  proc.stdin.end();

  const code = await new Promise((r) => proc.on('exit', r));
  assert.equal(code, 0);
  assert.equal(responses.length, 2);
  assert.equal(responses[0].result.serverInfo.name, 'givemotion');
  const parsed = JSON.parse(responses[1].result.content[0].text);
  assert.equal(parsed.result, 1.5);
  assert.deepEqual(parsed.logs, ['hi']);
});

// ---------------------------------------------------------------------------
// 3. Security (--root confinement, symlinks, server virtualPages) & Serialization
// ---------------------------------------------------------------------------

test('mcp security: --root blocks traversal, existing & dangling symlinks, gm-include escapes, data-words escapes, and deleting root', async () => {
  const parent = mkdtempSync(join(TMP, 'parent-'));
  writeFileSync(join(parent, 'package.json'), '{"name":"outer"}');
  const sandbox = join(parent, 'subroot');
  mkdirSync(sandbox, { recursive: true });
  const outside = mkdtempSync(join(TMP, 'outside-'));
  writeFileSync(join(outside, 'secret.txt'), 'top-secret');
  writeFileSync(join(outside, 'secret.html'), '<p>secret-html</p>');
  writeFileSync(join(outside, 'voice.json'), JSON.stringify([{ word: 'secret', start: 0, end: 1 }]));
  symlinkSync(outside, join(sandbox, 'link-dir'));
  symlinkSync(join(outside, 'secret.txt'), join(sandbox, 'link-file.txt'));
  symlinkSync(join(outside, 'dangling-new.txt'), join(sandbox, 'dangling.txt'));
  // Also test accessing --root through a symlinked parent path (e.g. macOS /tmp -> /private/tmp)
  const rootAlias = join(TMP, 'alias-subroot');
  symlinkSync(sandbox, rootAlias);
  writeFileSync(join(sandbox, 'page.html'), `<!doctype html><html data-words="${join(outside, 'voice.json')}"><body></body></html>`);

  const sessions = new SessionManager({ defaultCwd: sandbox });
  try {
    // Accessing root via its symlink alias works while still confining escapes
    const viaAlias = await runExecute(`async () => gm.files.exists('page.html')`, { sessions, cwd: rootAlias, rootDir: rootAlias });
    assert.equal(viaAlias.result, true);
    await assert.rejects(() => runExecute(`async () => gm.files.read('link-file.txt')`, { sessions, cwd: rootAlias, rootDir: rootAlias }), /symlink outside the allowed --root/);
    // Inside root works & resolveInput clamps root inside --root despite parent package.json
    const w = await runExecute(`async () => {
      gm.files.write('ok.txt', 'hello');
      const r = await gm.resolveInput('page.html');
      const listed = gm.files.list('.', { recursive: true });
      const inc = await gm.expandIncludes('<gm-include src="${join(outside, 'secret.html').replace(/\\/g, '/')}"></gm-include>', '.', '.');
      return { txt: gm.files.read('ok.txt'), resolvedRoot: r.root, listedNames: listed.map(x => x.name), inc };
    }`, { sessions, cwd: sandbox, rootDir: sandbox });
    assert.equal(w.result.txt, 'hello');
    assert.equal(w.result.resolvedRoot, sandbox);
    assert.ok(!w.result.listedNames.some((n) => n.includes('secret.txt')), 'recursive list skips symlink outside root');
    assert.match(w.result.inc, /blocked outside root/);
    assert.doesNotMatch(w.result.inc, /secret-html/);

    // Traversal blocked
    await assert.rejects(() => runExecute(`async () => gm.files.read('../outside-x')`, { sessions, cwd: sandbox, rootDir: sandbox }), /outside the allowed --root/);
    await assert.rejects(() => runExecute(`async () => gm.files.write('../escape.txt', 'x')`, { sessions, cwd: sandbox, rootDir: sandbox }), /outside the allowed --root/);

    // Existing & dangling symlink escapes blocked
    await assert.rejects(() => runExecute(`async () => gm.files.read('link-file.txt')`, { sessions, cwd: sandbox, rootDir: sandbox }), /symlink outside the allowed --root/);
    await assert.rejects(() => runExecute(`async () => gm.files.write('link-dir/new.txt', 'x')`, { sessions, cwd: sandbox, rootDir: sandbox }), /symlink outside the allowed --root/);
    await assert.rejects(() => runExecute(`async () => gm.files.write('dangling.txt', 'pwn')`, { sessions, cwd: sandbox, rootDir: sandbox }), /symlink outside the allowed --root/);
    assert.equal(existsSync(join(outside, 'dangling-new.txt')), false, 'dangling symlink target was not created');

    // <html data-words> pointing outside --root blocked
    await assert.rejects(() => runExecute(`async () => gm.words('page.html')`, { sessions, cwd: sandbox, rootDir: sandbox }), /outside the allowed --root/);

    // Removing root itself blocked
    await assert.rejects(() => runExecute(`async () => gm.files.remove('.', { recursive: true })`, { sessions, cwd: sandbox, rootDir: sandbox }), /Refusing to remove the --root/);
  } finally {
    await sessions.closeAll({ browsers: true, permanent: true });
  }
});

test('mcp server virtualPages: serves valid virtual HTML and enforces Host / Sec-Fetch-Site / key validation', async () => {
  const dir = mkdtempSync(join(TMP, 'vserver-'));
  const virtualPages = new Map([['test_1.html', { html: SAMPLE_HTML('Virtual Page'), dir }]]);
  const server = await startServer({ root: dir, virtualPages });
  try {
    const ok = await fetch(`${server.origin}/__gm_virtual/test_1.html`);
    assert.equal(ok.status, 200);
    const body = await ok.text();
    assert.match(body, /Virtual Page/);
    assert.match(body, /__gm\/runtime\.js/);

    const src = await fetch(`${server.origin}/__gm_virtual/test_1.html?source=1`);
    assert.equal(src.status, 200);
    assert.doesNotMatch(await src.text(), /__gm\/runtime\.js/);

    // Traversal & bad keys rejected
    assert.equal((await fetch(`${server.origin}/__gm_virtual/..%2F.env`)).status, 404);
    assert.equal((await fetch(`${server.origin}/__gm_virtual/missing.html`)).status, 404);

    // Cross-site blocked
    const cross = await fetch(`${server.origin}/__gm_virtual/test_1.html`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(cross.status, 403);
  } finally {
    await server.close();
  }
});

test('mcp execute: serialization handles cycles, Map/Set/BigInt/Error/Buffer and native MCP image blocks', async () => {
  const srv = createMcpServer({ rootDir: TMP });
  try {
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    writeFileSync(join(TMP, 'tiny.png'), pngMagic);

    const res = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'execute',
        arguments: {
          code: `async () => {
            const cyc = { name: 'a' }; cyc.self = cyc;
            const img = gm.image('tiny.png', { label: 'preview' });
            return {
              cyc,
              map: new Map([['k', 1]]),
              set: new Set([1, 2]),
              big: 12345678901234567890n,
              err: new Error('sample'),
              smallBuf: Buffer.from('hi'),
              hugeBuf: Buffer.alloc(70000),
              img,
            };
          }`,
        },
      },
    });
    assert.equal(res.result.isError, false);
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.cyc.self, '[Circular]');
    assert.deepEqual(data.map, { k: 1 });
    assert.deepEqual(data.set, [1, 2]);
    assert.equal(data.big, '12345678901234567890');
    assert.equal(data.err.message, 'sample');
    assert.equal(data.smallBuf.byteLength, 2);
    assert.equal(data.hugeBuf.truncated, true);
    assert.equal(data.img.mimeType, 'image/png');
    // Verify native MCP image content item was appended
    const imgBlock = res.result.content.find((c) => c.type === 'image');
    assert.ok(imgBlock, 'MCP image block attached');
    assert.equal(imgBlock.mimeType, 'image/png');
    assert.equal(Buffer.from(imgBlock.data, 'base64').compare(pngMagic), 0);
  } finally {
    await srv.close();
  }
});

test('mcp execute: blocks, templates, docs, words, bundle, and doctor APIs work cleanly', async () => {
  const dir = mkdtempSync(join(TMP, 'apis-'));
  writeFileSync(join(dir, 'voice.json'), JSON.stringify([{ word: 'Hello', start: 0.2, end: 0.5 }, { word: 'world', start: 0.6, end: 1.0 }, { word: 'hello', start: 1.5, end: 1.9 }]));
  const sessions = new SessionManager({ defaultCwd: dir });
  try {
    const r = await runExecute(`async () => {
      const init = gm.templates.init('proj');
      const added = gm.blocks.add(['title-card', 'stat'], 'proj/blocks');
      const blockSrc = gm.blocks.read('title-card');
      const bundled = await gm.bundle('proj/index.html', { output: 'proj/dist' });
      const words = await gm.words('voice.json');
      const doc = await gm.env.doctor();
      const guide = gm.docs.read('references/mcp.md');
      return {
        initCount: init.files.length,
        addedCount: added.length,
        hasBlockHtml: blockSrc.length > 50,
        bundleExists: gm.files.exists(bundled.page),
        wordTokens: words.tokens.map(w => w.token),
        node: doc.node,
        guideHasSearch: /search/.test(guide),
      };
    }`, { sessions, cwd: dir, rootDir: dir });
    assert.ok(r.result.initCount >= 1);
    assert.equal(r.result.addedCount, 2);
    assert.equal(r.result.hasBlockHtml, true);
    assert.equal(r.result.bundleExists, true);
    assert.deepEqual(r.result.wordTokens, ['@hello', '@world', '@hello#2']);
    assert.equal(r.result.node, process.version);
    assert.equal(r.result.guideHasSearch, true);
  } finally {
    await sessions.closeAll({ browsers: true, permanent: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Live Warm Chrome Sessions, Maximum Control, Concurrency & Crash Recovery
// ---------------------------------------------------------------------------

test('mcp live sessions: warm pool reuse, full DOM/timeline/CDP/capture control, hot-reload, and inline MCP images', { skip: !CHROME }, async () => {
  const dir = mkdtempSync(join(TMP, 'live-'));
  const htmlPath = join(dir, 'video.html');
  const htmlPath2 = join(dir, 'video2.html');
  writeFileSync(htmlPath, SAMPLE_HTML('First Title', '#112233'));
  writeFileSync(htmlPath2, SAMPLE_HTML('Second File', '#332211'));
  const srv = createMcpServer({ rootDir: dir, chrome: CHROME.path });

  try {
    // 1. Warmup + open + full live control in one execute call
    const res1 = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'execute',
        arguments: {
          code: `async () => {
            const warm = await gm.warmup();
            const s = await gm.open('video.html', { id: 'main' });
            await s.install('helper', 'window.__helperLoaded = 42;');
            const seek0 = await s.seek(0);
            const seek1 = await s.seek('30f');
            const evalVal = await s.eval((mult) => ({ t: gm.time, h: window.__helperLoaded * mult, text: document.querySelector('#title').textContent }), 2);
            const inspected = await s.inspect({ at: 1.0, selector: '#title', styles: ['fontSize'] });
            const series = await s.inspect({ at: 0, to: 0.3, every: 0.1, selector: '#title' });
            const css = await s.computedStyle('#title', ['fontSize', 'opacity']);
            const dom = await s.dom('#main-scene', { maxDepth: 2 });
            await s.injectCSS('#title { letter-spacing: 8px; }');
            const afterCss = await s.computedStyle('#title', ['letterSpacing']);
            const vp = await s.setViewport(800, 450);
            await s.setViewport(640, 360);
            await s.cdp('Performance.enable');
            const metrics = await s.cdp('Performance.getMetrics');
            const png = await s.capture({ t: 1.0, format: 'png', saveTo: 'out/f1.png', inline: true, label: 't=1.0s' });
            const crop = await s.capture({ t: 1.0, selector: '#title', format: 'jpeg', quality: 80 });
            const batch = await s.captureMany([0, 0.5, 1.0], { format: 'jpeg', saveDir: 'out/batch' });
            return {
              warmMode: warm.mode,
              id: s.id,
              seek0,
              seek1,
              evalVal,
              inspectedVisible: inspected.elements[0]?.visible,
              inspectedFont: inspected.elements[0]?.styles?.fontSize,
              seriesLen: series.rows.length,
              cssOpacity: css[0]?.styles?.opacity,
              domTag: dom.tag,
              afterLetterSpacing: afterCss[0]?.styles?.letterSpacing,
              vp,
              metricCount: metrics.metrics.length,
              pngMagic: png.subarray(0, 4).toString('hex'),
              cropMagic: crop.subarray(0, 3).toString('hex'),
              batchCount: batch.length,
              savedExists: gm.files.exists('out/f1.png'),
            };
          }`,
        },
      },
    });
    assert.equal(res1.result.isError, false, res1.result.content[0].text);
    const d1 = JSON.parse(res1.result.content[0].text);
    assert.equal(d1.id, 'main');
    assert.equal(d1.seek0.frame, 0);
    assert.equal(d1.seek1.frame, 30);
    assert.equal(d1.evalVal.h, 84);
    assert.equal(d1.evalVal.text, 'First Title');
    assert.equal(d1.inspectedVisible, true);
    assert.equal(d1.inspectedFont, '64px');
    assert.equal(d1.seriesLen, 4);
    assert.equal(d1.domTag, 'section');
    assert.equal(d1.afterLetterSpacing, '8px');
    assert.deepEqual(d1.vp, { width: 800, height: 450, scale: 1 });
    assert.ok(d1.metricCount > 0);
    assert.equal(d1.pngMagic, '89504e47');
    assert.equal(d1.cropMagic, 'ffd8ff');
    assert.equal(d1.batchCount, 3);
    assert.equal(d1.savedExists, true);
    assert.ok(res1.result.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'), 'inline PNG attached');

    // 2. Reuse persisted session across a SECOND execute call + virtual HTML hot-reload + keepTime
    const res2 = await srv.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'execute',
        arguments: {
          code: `async () => {
            const s = gm.session('main');
            await s.seek(1.25);
            const info2 = await s.setHtml(${JSON.stringify(SAMPLE_HTML('Hot Swapped', '#221133', 800, 450))}, { keepTime: true });
            const state = await s.eval(() => ({ text: document.querySelector('#title').textContent, helper: window.__helperLoaded, t: gm.time }));
            return { info2: { w: info2.width, h: info2.height }, state, pool: gm.sessions.poolStats() };
          }`,
        },
      },
    });
    assert.equal(res2.result.isError, false, res2.result.content[0].text);
    const d2 = JSON.parse(res2.result.content[0].text);
    assert.deepEqual(d2.info2, { w: 800, h: 450 });
    assert.equal(d2.state.text, 'Hot Swapped');
    assert.equal(d2.state.helper, 42, 'installed helper survived setHtml reload');
    assert.ok(Math.abs(d2.state.t - 1.25) < 0.05, 'keepTime preserved seek position');
    assert.equal(d2.pool.browsers.launches, 1, 'still only 1 pooled Chrome launched');

    // 3. File mtime auto-reload + opening a different file with the same id replaces the session cleanly
    const sDisk = await srv.sessions.open(htmlPath, { id: 'disk' });
    assert.equal(await sDisk.eval('document.querySelector("#title").textContent'), 'First Title');
    writeFileSync(htmlPath, SAMPLE_HTML('Updated On Disk', '#112233'));
    const future = new Date(Date.now() + 5000);
    utimesSync(htmlPath, future, future);
    const sDisk2 = await srv.sessions.open(htmlPath, { id: 'disk' });
    assert.equal(sDisk2, sDisk, 'reused same handle for updated file');
    assert.equal(await sDisk2.eval('document.querySelector("#title").textContent'), 'Updated On Disk');

    const sOther = await srv.sessions.open(htmlPath2, { id: 'disk' });
    assert.notEqual(sOther, sDisk, 'different file with same id opens fresh session instead of stale reuse');
    assert.equal(await sOther.eval('document.querySelector("#title").textContent'), 'Second File');
    assert.equal(srv.sessions.poolStats().browsers.launches, 1, 'all tabs shared 1 warm Chrome process');
  } finally {
    await srv.close();
  }
});

test('mcp concurrency & crash recovery: concurrent cold opens deduplicate, per-session mutex serializes ops, and Chrome crash recovers cleanly', { skip: !CHROME }, async () => {
  const dir = mkdtempSync(join(TMP, 'stress-'));
  const sessions = new SessionManager({ defaultChrome: CHROME.path, defaultCwd: dir });

  try {
    // 1. Concurrent cold opens must launch only ONE shared Chrome process
    const [a, b, c] = await Promise.all([
      sessions.open({ id: 'c1', html: SAMPLE_HTML('Tab A'), root: dir }),
      sessions.open({ id: 'c2', html: SAMPLE_HTML('Tab B'), root: dir }),
      sessions.open({ id: 'c3', html: SAMPLE_HTML('Tab C'), root: dir }),
    ]);
    assert.equal(sessions.poolStats().browsers.launches, 1, 'concurrent cold opens launched exactly 1 Chrome');
    assert.equal(await a.eval('document.querySelector("#title").textContent'), 'Tab A');
    assert.equal(await b.eval('document.querySelector("#title").textContent'), 'Tab B');
    assert.equal(await c.eval('document.querySelector("#title").textContent'), 'Tab C');

    // 2. Concurrent operations on ONE session serialize cleanly via mutex without interleaving,
    // and rapid mixed 1x/0.5x/PNG captures with other tabs + standby open never stall
    const ops = await Promise.all([
      a.seek(0.2),
      a.capture({ format: 'jpeg', quality: 60 }),
      a.seek(0.8),
      a.eval('gm.time'),
      a.inspect({ at: 1.0 }),
    ]);
    assert.equal(ops[0].time, 0.2);
    assert.ok(Buffer.isBuffer(ops[1]) && ops[1].length > 100);
    assert.equal(ops[2].time, 0.8);
    assert.ok(Math.abs(ops[3] - 0.8) < 0.01, 'eval saw time from preceding queued seek');
    assert.equal(ops[4].time, 1.0);
    for (let i = 0; i < 6; i++) {
      const f1 = await a.capture({ t: i * 0.1, format: 'jpeg', quality: 80 });
      const f2 = await a.capture({ t: i * 0.1, format: 'jpeg', quality: 80, scale: 0.5 });
      const f3 = await a.capture({ t: i * 0.1, format: 'png' });
      assert.ok(f1.length > 100 && f2.length > 50 && f3.length > 100);
    }

    // 2b. Concurrent opens with the SAME explicit id serialize cleanly without leaking handles/refs
    const [same1, same2] = await Promise.all([
      sessions.open({ id: 'shared-id', html: SAMPLE_HTML('First'), root: dir }),
      sessions.open({ id: 'shared-id', html: SAMPLE_HTML('Second'), root: dir }),
    ]);
    assert.equal(same1, same2, 'serialized concurrent opens reused the same handle cleanly');
    assert.equal(await same2.eval('document.querySelector("#title").textContent'), 'Second');
    await same2.close();

    // 3. Concurrent close + post-close operations fail cleanly and idempotently
    await Promise.all([a.close(), a.close()]);
    assert.equal(a.closed, true);
    await assert.rejects(() => a.seek(0.5), /is closed/);

    // 4. Crash recovery: kill the underlying pooled Chrome process forcibly, then open a new session
    const chromeProc = b._browserEntry.browser.proc;
    chromeProc.kill('SIGKILL');
    await b._browserEntry.browser.exited;
    await assert.rejects(() => b.seek(0.5), /lost its Chrome|closed/i);

    const recovered = await sessions.open({ id: 'recovered', html: SAMPLE_HTML('Recovered'), root: dir });
    assert.equal(await recovered.eval('document.querySelector("#title").textContent'), 'Recovered');
    assert.equal(sessions.poolStats().browsers.launches, 2, 'transparently launched fresh Chrome after crash');

    await sessions.closeAll({ browsers: true });
    assert.equal(sessions.poolStats().browsers.active, 0);
    assert.equal(sessions.poolStats().sessions, 0);
  } finally {
    await sessions.closeAll({ browsers: true, permanent: true });
  }
});

test('mcp live pipeline: check + render short MP4 + probeVideo via execute', { skip: !CHROME }, async () => {
  const dir = mkdtempSync(join(TMP, 'pipe-'));
  writeFileSync(join(dir, 'clip.html'), SAMPLE_HTML('Pipeline OK', '#0f172a', 320, 180));
  const sessions = new SessionManager({ defaultChrome: CHROME.path, defaultCwd: dir });
  try {
    const r = await runExecute(`async () => {
      const rep = await gm.check('clip.html', { at: 1.0 });
      const vid = await gm.render('clip.html', { output: 'out.mp4', frames: '0-10', workers: 1, quality: 'draft', cache: false });
      const meta = await gm.probeVideo('out.mp4');
      return { ok: rep.ok, errors: rep.errors, renderedFrames: vid.frames, width: meta.width, height: meta.height };
    }`, { sessions, cwd: dir, rootDir: dir });
    assert.equal(r.result.ok, true);
    assert.equal(r.result.errors, 0);
    assert.equal(r.result.renderedFrames, 10);
    assert.equal(r.result.width, 320);
    assert.equal(r.result.height, 180);
  } finally {
    await sessions.closeAll({ browsers: true, permanent: true });
  }
});
