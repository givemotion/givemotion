#!/usr/bin/env node
// What ./gm and ./sfx run inside a maker's sandbox. A sandboxed process may not start Chrome or use the network, so
// this leaves the command as a file in .queue/ and prints what the broker (run.mjs, outside) answers.
import { existsSync, mkdirSync, openSync, readSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [tool, root, ...args] = process.argv.slice(2);
const q = join(root, '.queue'); mkdirSync(q, { recursive: true });
const id = `${Date.now()}-${process.pid}`;
const out = join(q, id + '.out'); writeFileSync(out, '');
writeFileSync(join(q, id + '.tmp'), JSON.stringify({ tool, args, cwd: process.cwd() }));
renameSync(join(q, id + '.tmp'), join(q, id + '.job'));
const fd = openSync(out, 'r'); const buf = Buffer.alloc(65536);
const drain = () => { let n; while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) process.stdout.write(Buffer.from(buf.subarray(0, n))); };
const t0 = Date.now();
while (!existsSync(join(q, id + '.exit'))) {
  if (!existsSync(join(q, id + '.run')) && Date.now() - t0 > 20000) { console.error(`${tool}: the tool server is not answering`); process.exit(1); }
  drain(); await new Promise((r) => setTimeout(r, 100));
}
drain(); process.exitCode = Number(readFileSync(join(q, id + '.exit'), 'utf8'));
