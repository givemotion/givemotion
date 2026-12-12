#!/usr/bin/env node
// A duel: two models get the same story, prompt, docs and tools, each in its own sandboxed CLI session, at the same time.
// The brief must tell the story beat by beat, so the films can be compared (see README.md). Zero dependencies, like the engine. See bench/duel/README.md.
//
//   node bench/duel/run.mjs setup <dir> [--brief f.md]   a frozen engine and one folder per maker (use a dir outside the repo)
//   node bench/duel/run.mjs run <dir> [--only opus,gpt]  run the makers side by side (ELEVENLABS_API_KEY in the environment)
//   node bench/duel/run.mjs broker <dir>                 only the tool server (to try ./gm and ./sfx by hand)
//   node bench/duel/run.mjs render <dir>                 each film again with the frozen engine, cold, one at a time, timed
//   node bench/duel/run.mjs stats <dir>                  tokens, cost, time and code of each maker → <dir>/stats.json
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, cpSync, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const [cmd, dirArg, ...rest] = process.argv.slice(2);
if (!cmd || !dirArg) { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(4, 9).join('\n')); process.exit(1); }
const ROOT = resolve(dirArg);
const only = rest[0] === '--only' ? rest[1].split(',') : null;
const BRIEF = rest[0] === '--brief' ? resolve(rest[1]) : join(HERE, 'brief-story.md');
const sh = (c, a, o = {}) => execFileSync(c, a, { encoding: 'utf8', ...o }).trim();
const CODEX_HOME = process.env.DUEL_CODEX_HOME || join(homedir(), '.codex');
const CLAUDE_HOME = process.env.DUEL_CLAUDE_HOME || join(homedir(), '.claude');

// List prices, USD per million tokens, read on 2026-12-12 from
// platform.claude.com/docs/en/about-claude/pricing and developers.openai.com/api/docs/pricing
const PRICES = {
  'claude-opus-5-5': { input: 4, cacheRead: 0.2, write5m: 5, write1h: 8, output: 20 },
  // OpenAI caches by default and bills what it adds to the cache at the write rate ("not an additive fee", their prompt
  // caching guide), but Codex on a ChatGPT plan logs 0 written tokens. So input that was not cached is priced as written.
  'gpt-6.3-astra': { implicitWrites: true, input: 8, cacheRead: 0.4, write: 10, output: 40, longOver: 272000, long: { input: 16, cacheRead: 0.8, write: 20, output: 60 } },
};

const MAKERS = {
  opus: {
    folder: 'maker-1', name: 'Claude Opus 5.5', model: 'claude-opus-5-5', effort: 'xhigh', cli: 'Claude Code', bin: 'claude',
    env: { CLAUDE_CONFIG_DIR: CLAUDE_HOME, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
    args: (m) => ['-p', '--model', m.model, '--effort', m.effort, '--output-format', 'stream-json', '--verbose',
      '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--permission-mode', 'acceptEdits',
      '--tools', 'Bash,Read,Write,Edit,Glob,Grep',
      '--settings', JSON.stringify({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false } })],
  },
  gpt: {
    folder: 'maker-2', name: 'GPT-6.3 Astra', model: 'gpt-6.3-astra', effort: 'xhigh', cli: 'Codex CLI', bin: 'codex',
    env: { CODEX_HOME },
    args: (m) => ['exec', '--json', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '-c', 'approval_policy="never"', '-s', 'workspace-write',
      '-m', m.model, '-c', `model_reasoning_effort="${m.effort}"`, '-c', 'web_search="disabled"',
      '--disable', 'multi_agent', '--disable', 'apps', '--disable', 'plugins', '--disable', 'browser_use', '--disable', 'computer_use',
      '--disable', 'image_generation', '--disable', 'goals', '-c', 'agents.enabled=false', '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false', '-'],
  },
};
const chosen = () => Object.entries(MAKERS).filter(([id]) => !only || only.includes(id));

function setup() {
  const engine = join(ROOT, 'engine');
  if (!existsSync(engine)) {
    for (const d of ['src', 'blocks', 'skills', 'templates', 'package.json']) cpSync(join(REPO, d), join(engine, d), { recursive: true });
    symlinkSync(join(REPO, 'node_modules'), join(engine, 'node_modules'));
  }
  for (const m of Object.values(MAKERS)) {
    const dir = join(ROOT, m.folder); if (existsSync(dir)) { console.log(`${m.folder}: exists, kept`); continue; }
    mkdirSync(join(dir, 'out'), { recursive: true });
    cpSync(BRIEF, join(dir, 'brief.md'));
    cpSync(join(engine, 'skills', 'givemotion'), dir, { recursive: true });
    cpSync(join(engine, 'blocks'), join(dir, 'blocks'), { recursive: true });
    cpSync(join(HERE, 'tool.mjs'), join(dir, '.tool.mjs'));
    for (const t of ['gm', 'sfx']) {
      writeFileSync(join(dir, t), `#!/bin/sh\nexec node "${dir}/.tool.mjs" ${t} "${dir}" "$@"\n`); chmodSync(join(dir, t), 0o755);
    }
  }
  cpSync(join(HERE, 'prompt.md'), join(ROOT, 'prompt.md'));
  writeFileSync(join(ROOT, 'round.json'), JSON.stringify({
    date: new Date().toLocaleDateString('sv'),
    engine: { version: JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version, commit: sh('git', ['-C', REPO, 'rev-parse', '--short', 'main']) },
    machine: `${sh('sysctl', ['-n', 'machdep.cpu.brand_string'])}, ${sh('sysctl', ['-n', 'hw.ncpu'])} cores, macOS ${sh('sw_vers', ['-productVersion'])}`,
    makers: Object.fromEntries(Object.entries(MAKERS).map(([id, m]) => [id, { name: m.name, model: m.model, effort: m.effort, cli: m.cli, cliVersion: sh(m.bin, ['--version']) }])),
  }, null, 2));
}

/** Runs the jobs the makers leave in .queue/: givemotion (no dev server) and sfx, with every path inside the maker's folder. */
function broker() {
  const real = realpathSync(ROOT);
  const inside = (base, p) => { const f = resolve(base, p); return f === base || f.startsWith(base + sep); };
  const tick = () => {
    for (const m of Object.values(MAKERS)) {
      const base = join(real, m.folder); const q = join(base, '.queue');
      if (!existsSync(q)) continue;
      for (const f of readdirSync(q).filter((x) => x.endsWith('.job'))) {
        const id = f.slice(0, -4); const at = (e) => join(q, id + e);
        renameSync(at('.job'), at('.run'));
        const job = JSON.parse(readFileSync(at('.run'), 'utf8'));
        const fd = openSync(at('.out'), 'a');
        const end = (code, msg) => { if (msg) writeFileSync(fd, msg + '\n'); writeFileSync(at('.exit'), String(code)); };
        let cwd; try { cwd = realpathSync(job.cwd); } catch { cwd = ''; }
        const values = job.args.flatMap((a) => [a, a.split('=').pop()]);
        if (!cwd || !inside(base, cwd)) { end(1, 'run it from inside your folder'); continue; }
        const unreal = (p) => p.replace(ROOT, real);
        if (job.tool === 'gm' && values.some((v) => /^(\.\.?\/|\/)/.test(v) && !inside(base, resolve(cwd, unreal(v))))) { end(1, 'paths must stay inside your folder'); continue; }
        if (job.tool === 'sfx' && job.args[1] && !inside(base, resolve(cwd, unreal(job.args[1])))) { end(1, 'paths must stay inside your folder'); continue; }
        if (job.tool === 'gm' && ['dev', 'install'].includes(job.args[0])) { end(1, `"${job.args[0]}" is not available here`); continue; }
        const script = job.tool === 'sfx' ? join(HERE, 'sfx.mjs') : join(ROOT, 'engine', 'src', 'cli.js');
        const env = { ...process.env }; if (job.tool !== 'sfx') delete env.ELEVENLABS_API_KEY;
        const p = spawn('node', [script, ...job.args], { cwd, env, stdio: ['ignore', fd, fd] });
        p.on('close', (code) => end(code ?? 1));
      }
    }
  };
  return setInterval(tick, 150);
}

async function run() {
  const timer = broker();
  const prompt = readFileSync(join(ROOT, 'prompt.md'), 'utf8');
  await Promise.all(chosen().map(([id, m]) => new Promise((done) => {
    const started = new Date();
    const env = { ...process.env, ...m.env }; delete env.ELEVENLABS_API_KEY;
    for (const k of Object.keys(env)) if (/^CLAUDE(CODE|_CODE_(?!DISABLE_AUTO))/.test(k)) delete env[k]; // a clean session, even when started from one
    const p = spawn(m.bin, m.args(m), { cwd: join(ROOT, m.folder), env, stdio: ['pipe', 'pipe', 'pipe'] });
    p.stdout.pipe(createWriteStream(join(ROOT, id + '.jsonl'))); p.stderr.pipe(createWriteStream(join(ROOT, id + '.err')));
    p.stdin.end(prompt);
    console.log(`${id}: started`);
    p.on('close', (code) => {
      const finished = new Date();
      writeFileSync(join(ROOT, id + '.time.json'), JSON.stringify({ started, finished, minutes: +((finished - started) / 60000).toFixed(1), exit: code }, null, 2));
      console.log(`${id}: exit ${code}, ${((finished - started) / 60000).toFixed(1)} min, video ${existsSync(join(ROOT, m.folder, 'out', 'video.mp4')) ? 'yes' : 'NO'}`);
      done();
    });
  })));
  clearInterval(timer);
}

function lines(file) { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }); }

function codexSession(id) {
  const thread = lines(join(ROOT, id + '.jsonl')).find((e) => e.type === 'thread.started').thread_id;
  return join(CODEX_HOME, 'sessions', readdirSync(join(CODEX_HOME, 'sessions'), { recursive: true }).find((f) => f.endsWith(thread + '.jsonl')));
}

/** One record per model call: { input (not cached), cacheRead, write5m, write1h, write, output, reasoning }. */
const CALLS = {
  // Claude Code repeats a message's usage on each of its blocks: count every message id once, with its last usage.
  // The streamed blocks carry an unfinished output count, so the session's own total is used for output (see stats).
  opus(id) {
    const by = new Map();
    for (const e of lines(join(ROOT, id + '.jsonl'))) {
      const u = e.type === 'assistant' && e.message?.usage; if (!u) continue;
      by.set(e.message.id, { input: u.input_tokens, cacheRead: u.cache_read_input_tokens, write5m: u.cache_creation?.ephemeral_5m_input_tokens || 0, write1h: u.cache_creation?.ephemeral_1h_input_tokens || 0, output: u.output_tokens });
    }
    return [...by.values()];
  },
  // Codex writes a token_count after every call in its session file; input_tokens includes the cached ones.
  gpt(id) {
    const out = []; let last = '';
    for (const e of lines(codexSession(id))) {
      const info = e.payload?.type === 'token_count' && e.payload.info; if (!info) continue;
      const total = JSON.stringify(info.total_token_usage); if (total === last) continue; last = total;
      const u = info.last_token_usage; const write = u.cache_write_input_tokens || 0;
      out.push({ prompt: u.input_tokens, input: u.input_tokens - u.cached_input_tokens - write, cacheRead: u.cached_input_tokens, write, output: u.output_tokens, reasoning: u.reasoning_output_tokens, total: info.total_token_usage });
    }
    return out;
  },
};

function render() {
  const out = {};
  for (const [id, m] of chosen()) {
    const t0 = Date.now();
    execFileSync('node', [join(ROOT, 'engine', 'src', 'cli.js'), 'render', 'video.html', '-o', join(ROOT, 'timed', id + '.mp4'), '--no-cache'], { cwd: join(ROOT, m.folder), stdio: 'ignore' });
    out[id] = +((Date.now() - t0) / 1000).toFixed(1); console.log(`${id}: ${out[id]} s`);
  }
  writeFileSync(join(ROOT, 'render.json'), JSON.stringify(out));
}

function stats() {
  const round = JSON.parse(readFileSync(join(ROOT, 'round.json'), 'utf8')); const all = { ...round, prices: PRICES, runs: {} };
  for (const [id, m] of chosen()) {
    if (!existsSync(join(ROOT, id + '.time.json'))) continue;
    const price = PRICES[m.model]; const calls = CALLS[id](id); const ev = lines(join(ROOT, id + '.jsonl'));
    const t = { input: 0, cacheRead: 0, write5m: 0, write1h: 0, write: 0, output: 0, reasoning: 0 }; let cost = 0, asLogged = 0, longCalls = 0;
    for (const c of calls) {
      const long = price.longOver && c.prompt > price.longOver; if (long) longCalls++;
      const p = long ? price.long : price;
      for (const k of Object.keys(t)) { t[k] += c[k] || 0; if (k !== 'reasoning') { asLogged += (c[k] || 0) * (p[k] || 0) / 1e6; cost += (c[k] || 0) * ((k === 'input' && price.implicitWrites ? p.write : p[k]) || 0) / 1e6; } }
    }
    const result = ev.findLast((e) => e.type === 'result'); let cliCost = null;
    if (result) { // Claude Code: its own totals for the session
      const u = Object.values(result.modelUsage).reduce((a, x) => ({ input: a.input + x.inputTokens, output: a.output + x.outputTokens, cacheRead: a.cacheRead + x.cacheReadInputTokens, w5: a.w5 + (x.cacheCreationEphemeral5mInputTokens || 0), w1: a.w1 + (x.cacheCreationEphemeral1hInputTokens || 0), think: a.think + (x.thinkingTokens || 0) }), { input: 0, output: 0, cacheRead: 0, w5: 0, w1: 0, think: 0 });
      Object.assign(t, { input: u.input, output: u.output, cacheRead: u.cacheRead, write5m: u.w5, write1h: u.w1, reasoning: u.think });
      cost = (t.input * price.input + t.cacheRead * price.cacheRead + t.write5m * price.write5m + t.write1h * price.write1h + t.output * price.output) / 1e6;
      asLogged = cost; cliCost = result.total_cost_usd;
    }
    const dir = join(ROOT, m.folder); const sum = t.input + t.cacheRead + t.write5m + t.write1h + t.write + t.output;
    const cmds = readdirSync(join(dir, '.queue')).filter((f) => f.endsWith('.run')).map((f) => JSON.parse(readFileSync(join(dir, '.queue', f), 'utf8')));
    const gm = {}; for (const c of cmds) { const k = c.tool === 'sfx' ? 'sfx' : c.args[0]; gm[k] = (gm[k] || 0) + 1; }
    const tools = id === 'opus'
      ? ev.filter((e) => e.type === 'assistant').flatMap((e) => e.message.content).filter((c) => c.type === 'tool_use').length
      : lines(codexSession(id)).filter((e) => ['custom_tool_call', 'function_call'].includes(e.payload?.type)).length; // one call may run several commands
    // the composition: video.html and the local files it loads, directly or through each other (no helper scripts)
    const code = []; const seen = new Set(); const visit = (f) => {
      if (seen.has(f) || !existsSync(f) || !/\.(html|m?js|css|json)$/.test(f)) return; seen.add(f); const text = readFileSync(f, 'utf8');
      code.push([f.slice(dir.length + 1), text.split('\n').filter((l) => l.trim()).length]);
      for (const x of text.matchAll(/['"(]([\w./-]+\.(?:html|m?js|css|json))['")]/g)) visit(resolve(dirname(f), x[1]));
    }; visit(join(dir, 'video.html'));
    const probe = JSON.parse(sh('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', join(dir, 'out', 'video.mp4')]));
    const v = probe.streams.find((s) => s.codec_type === 'video');
    all.runs[id] = {
      ...round.makers[id], ...JSON.parse(readFileSync(join(ROOT, id + '.time.json'), 'utf8')), modelCalls: calls.length, tokens: { ...t, total: sum },
      costUSD: +cost.toFixed(2), costWithLoggedWrites: +asLogged.toFixed(2), costReportedByCLI: cliCost && +cliCost.toFixed(2), callsOver272k: longCalls, toolCalls: tools, commands: gm, code: Object.fromEntries(code), codeLines: code.reduce((a, [, n]) => a + n, 0),
      renderSeconds: existsSync(join(ROOT, 'render.json')) ? JSON.parse(readFileSync(join(ROOT, 'render.json'), 'utf8'))[id] : null,
      video: { seconds: +(+probe.format.duration).toFixed(2), width: v.width, height: v.height, fps: v.r_frame_rate, audio: probe.streams.some((s) => s.codec_type === 'audio'), bytes: +probe.format.size },
    };
  }
  writeFileSync(join(ROOT, 'stats.json'), JSON.stringify(all, null, 2)); console.log(JSON.stringify(all.runs, null, 2));
}

if (cmd === 'setup') setup();
else if (cmd === 'broker') { broker(); console.log('tool server up'); }
else if (cmd === 'run') await run();
else if (cmd === 'render') render();
else if (cmd === 'stats') stats();
else { console.error('unknown command ' + cmd); process.exit(1); }
