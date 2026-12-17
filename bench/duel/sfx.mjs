#!/usr/bin/env node
// Sound effects for the duel's makers: text in, MP3 out, through ElevenLabs' sound-generation API.
// The key comes from the environment or from the file named in SFX_ENV, so it never appears in a maker's folder.
//   sfx "a soft click" audio/click.mp3 [--seconds 0.5] [--influence 0.3] [--loop]
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const pos = []; const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--loop') opt.loop = true;
  else if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
  else pos.push(argv[i]);
}
const [text, out] = pos;
if (!text || !out) { console.error('usage: ./sfx "description" audio/name.mp3 [--seconds 0.5-30] [--influence 0-1] [--loop]'); process.exit(1); }
const key = process.env.ELEVENLABS_API_KEY
  || (process.env.SFX_ENV && /ELEVENLABS_API_KEY=(\S+)/.exec(readFileSync(process.env.SFX_ENV, 'utf8'))?.[1]);
if (!key) { console.error('sfx: no API key'); process.exit(1); }
const body = { text, model_id: 'eleven_text_to_sound_v2' };
if (opt.seconds) body.duration_seconds = Math.min(30, Math.max(0.5, Number(opt.seconds)));
if (opt.influence) body.prompt_influence = Math.min(1, Math.max(0, Number(opt.influence)));
if (opt.loop) body.loop = true;
for (let tries = 1; ; tries++) {
  const r = await fetch('https://api.elevenlabs.io/v1/sound-generation', {
    method: 'POST', headers: { 'xi-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (r.ok) {
    const file = resolve(out); mkdirSync(dirname(file), { recursive: true });
    const buf = Buffer.from(await r.arrayBuffer()); writeFileSync(file, buf);
    appendFileSync('sfx-log.jsonl', JSON.stringify({ out, ...body, bytes: buf.length }) + '\n');
    console.log(`${out}: ${(buf.length / 16000).toFixed(1)} s`); // 128 kbps MP3
    break;
  }
  if (tries < 5 && (r.status === 429 || r.status >= 500)) { await new Promise((d) => setTimeout(d, 3000 * tries)); continue; }
  console.error(`sfx: ${r.status} ${(await r.text()).slice(0, 300)}`); process.exit(1);
}
