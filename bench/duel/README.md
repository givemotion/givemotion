# Duel: two models, one story

Two models film the same story with givemotion, each in its own CLI session, and a comparison video shows both. The first
one is [Claude Opus 5.5 against GPT-6.3 Astra](../../docs/experiments/2026-12-opus-vs-gpt.md) (2026-12-12).

## Write the story into the brief

Every maker in a comparison gets one brief that already tells the story: who it is about, where, what goes wrong, how it
is solved and how it ends, as numbered beats. Leave the look, the camera, the timing and the sound to the model. The films
then show the same thing and a viewer can compare them scene by scene.

In the first duel the brief only gave a subject ("a person learning to use n8n"). One model made a film about a
grandfather, the other about a woman and her kitten, and nobody watching could tell they came from the same prompt. GPT's
film had to be made again. `brief-story.md` is the pattern to copy. Before a run, ask: would two people who read this
brief describe the same film?

## How the comparison video is built

`compare/index.html` has the order to reuse:

1. Both films side by side, already playing, under a short title. No chart or intro before them.
2. One solo turn each, large and with its own sound, while the other film is small, dark and blurred.
3. The table: cost first, then tokens, time and the rest.
4. Both films side by side again, cut to the same moments of the story. The video ends here.

The model names with their effort and the givemotion logo stay visible. Caveats go in the report, not on screen.

## Files

```
bench/duel/
  brief-story.md        the brief, with the story in beats (the default)
  brief.md              the open brief of the first duel's first round, kept for the record
  prompt.md             the instructions around the brief, the same for every maker
  run.mjs               setup, run, timed render, token and cost accounting (prices at the top, with their date)
  tool.mjs, sfx.mjs     ./gm and ./sfx as the makers see them, and the ElevenLabs call behind ./sfx
  compare/              the comparison video: index.html, numbers.js and media/ (not committed)
  runs/                 finished rounds (not committed)
```

```bash
export ELEVENLABS_API_KEY=...            # stays with the tool server, the makers never see it
node bench/duel/run.mjs setup /tmp/duel  # outside the repo, so no CLI picks up this repo's AGENTS.md
node bench/duel/run.mjs run /tmp/duel --only opus
node bench/duel/run.mjs run /tmp/duel --only gpt
node bench/duel/run.mjs render /tmp/duel
node bench/duel/run.mjs stats /tmp/duel
```

Set `DUEL_CLAUDE_HOME` and `DUEL_CODEX_HOME` to use a login other than `~/.claude` and `~/.codex`. Move the first maker's
folder away before the second one runs: the sandboxes stop writes outside the folder, not reads.

Both makers run in their CLI's own sandbox without network access. Chrome can't start in there on macOS, so `./gm` and
`./sfx` leave each command as a file in `.queue/`, and `run.mjs` runs it outside after checking that its paths stay in the
maker's folder.

For the comparison video, put `opus.mp4`, `gpt.mp4`, their first and last frames (`opus-first.jpg`, `opus-last.jpg`, ...)
and the linking sounds (`sfx/*.mp3`) in `compare/media/`, copy the figures from `stats.json` into `numbers.js`, and render
`compare/index.html`.
