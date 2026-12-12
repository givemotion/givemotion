# Claude Opus 5.5 against GPT-6.3 Astra, both at xhigh (2026-12-12)

Claude Opus 5.5 and GPT-6.3 Astra each made a 24-second film of the same story with givemotion: a lonely grandfather
learns n8n on his laptop to invite his family to Sunday lunch. They had the same docs, tools, length and sound rules.
Opus came up with the story itself and GPT was given it, as explained in [How it was run](#how-it-was-run). Nobody scored
the films.

<img src="../media/opus-vs-gpt.gif" width="100%" alt="Two films of the same story side by side, a grandfather with a white moustache at his laptop; each film takes a turn, then a scoreboard with $8.13 for Claude Opus 5.5 and $4.72 for GPT-6.3 Astra, then five matching moments from both">

**Tested 12 December 2026** with givemotion 0.1.8 (main at `0be281c`). The full 74-second comparison, with sound, is on
[givemotion.org](https://givemotion.org/#video-opus-vs-gpt).

## Results

| | Claude Opus 5.5 | GPT-6.3 Astra |
|---|---:|---:|
| Effort | xhigh | xhigh |
| CLI | Claude Code 2.1.346 | Codex CLI 0.177.3 |
| Story in the brief | no, Opus wrote it | yes |
| **Cost at API list prices** | $8.13 | **$4.72** |
| Minutes to a finished film | 32.1 | **22.4** |
| Tokens, cache reads included | 9.82M | **5.93M** |
| Input not read from cache | 362k | **95k** |
| Cache reads | 9.29M | **5.80M** |
| Output tokens | 169k | **36k** |
| of which reasoning | 59k | 5k |
| Model calls | 43 | 69 |
| Tool calls | 117 | 68 |
| `check` / `snapshot` / `review` / `still` runs | 2 / 12 / 1 / 2 | 8 / 5 / 2 / 2 |
| Sounds generated | 36 | 25 |
| Lines of code in the film (not empty) | 789 | 1,086 |
| Render time, 24 s at 1080p | 20.6 s | **12.1 s** |
| Artificial Analysis Intelligence Index | 58 | **62** |
| Average cost per Index task | $6.05 | **$2.74** |

Both films are exactly 24.0 s at 1920x1080 and 30 fps with a stereo soundtrack. Each model finished in one session
without a retry.

GPT-6.3 Astra's input and output tokens cost twice as much as Opus 5.5's ($8 and $40 per million in and out, against $4 and $20), but it
wrote about a fifth of the output, so its bill was 42% lower. Part of that gap is the story, which Opus had to invent. On
the Index, GPT costs 55% less per task.

## The two films

The story has seven beats. The grandfather sits alone at a table laid for seven. He joins three nodes, "sunday", "family"
and "lunch?", with red yarn, and the last connection won't hold. Evening falls and the yarn tangles. His cat rolls him the
ball of wool, and picking up a dropped stitch shows him that the thread has to go through the loop. He does the same with
the wire and presses run. The yarn flies over the town from window to window, and the film ends with every chair taken and
"Next run: Sunday" on the tablecloth.

**Claude Opus 5.5** starts close on his face and pulls back to show the empty chairs, then repeats the move at the end
with the family there. The laptop lid turns to glass, so his face and the nodes are in the same shot. The wires tangle
around all three nodes.

**GPT-6.3 Astra** starts on the laid table and cuts to a full view of the laptop screen. The last node has a brass ring,
and the yarn is threaded through it in close-up the way the needle was a moment before. An envelope with a heart leads the
yarn over the rooftops, and the clock on the wall keeps track of the evening.

## How each one worked

Opus wrote a shot list on a 120 bpm grid before any code and drew the film in SVG. It generated single notes (plucked
bass, viola, celesta, accordion) and wrote a small sampler that plays a waltz with them, then mixed everything into
three WAV files. It opened 29 images of its own frames.

GPT also wrote a shot list first, and drew everything on one canvas. It built its score from two generated notes and mixed
the soundtrack into one WAV file with a Python script. Its own reviews caught a moon still showing in the morning sky, a
cropped node label and one frame that blended two scenes, and it fixed all three. It spent 5k tokens on reasoning where
Opus spent 59k.

Neither model listened to its film. Opus said it can't hear audio, and both mixed by measuring levels and timing. Opus's
mix came out slightly louder (-15.7 LUFS against -17.3), and the comparison video leaves
both as they were delivered.

## How it was run

- Opus got an [open brief](../../bench/duel/brief.md): a person learning to use n8n, with a struggle and a payoff. It
  invented the grandfather, the cat and the yarn.
- GPT first got the same open brief and made a different film, about a woman whose kitten learns to order dinner. It cost
  $6.05 and took 21 minutes. The two films told different stories, so they were hard to compare.
- We then wrote Opus's story into the brief as [seven beats](../../bench/duel/brief-story.md) and gave that to GPT in a new
  session. This is the GPT film in the comparison. The look, camera, timing and sound were left to the model, and the rest
  of the brief and the [prompt](../../bench/duel/prompt.md) did not change. Opus's film was not made again.
- GPT was not told that another film existed. The folders with Opus's film were closed to it during the run.
- Each maker got its own folder with the brief, givemotion's agent docs, the blocks, `./gm` (a frozen copy of the
  engine) and `./sfx`, which turns a description into a sound effect through ElevenLabs.
- Each session was fresh: no memory, user settings, skills or MCP servers. Web access, image generation and sub-agents
  were off. Both ran in their CLI's sandbox without network access. We went through both logs for file paths afterwards
  and found no use of another project or the engine's source.
- The two ran one after the other on the same Apple M4 Pro (12 cores, macOS 26.5.2), so neither slowed the other.
- Render time is each film rendered again with the same engine, cold, one at a time, one pass.

## How the cost was worked out

Both models ran on subscription logins, so nobody was billed these amounts. They are the sessions' token counts at each
vendor's list prices, read on 12 December 2026 from [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)
and [OpenAI](https://developers.openai.com/api/docs/pricing).

| USD per million tokens | input | cache write | cache read | output |
|---|---:|---:|---:|---:|
| Claude Opus 5.5 | 4 | 8 (1 hour) | 0.20 | 20 |
| GPT-6.3 Astra, prompts up to 272k tokens | 8 | 10 (30 minutes) | 0.40 | 40 |

- Opus: 361,530 cache writes, 9,294,105 cache reads and 169,025 output tokens come to $8.13. Claude Code reports the same
  figure.
- GPT: 95,346 new input tokens, 5,796,352 cache reads and 36,207 output tokens come to $4.72. OpenAI's API caches by
  default and bills new input at the cache-write rate, but Codex logged zero cache writes. We priced the new input as
  written. Taking the log at its word gives $4.53.
- No GPT request went over 272k tokens, where the price goes up. The largest was 130k.
- The sound effects are not in these figures. Opus made 36 and GPT made 25.

## What to keep in mind

- The briefs were not identical. Opus spent time and tokens on finding a story that GPT was handed, so the cost, time and
  token figures favour GPT by an unknown amount. Future duels give every maker the story from the start
  ([the rule](../../bench/duel/README.md#write-the-story-into-the-brief)).
- One run each on the brief shown. Another run of the same prompt would give another film and another bill.
- The models ran in different CLIs with different system prompts and tools, so this compares model plus CLI.
- The brief was written by Claude (the Opus 5.5 session that ran the test), which may favour Opus's habits. The same
  session wrote this report.
- A tool call in Codex can run several commands, so the two tool-call counts are not quite the same unit.
- The Intelligence Index and its cost per task are Artificial Analysis's published values for the two xhigh settings, as
  seen on 12 December 2026.

## What it means for givemotion

- **Engine.** Chrome can't start inside Codex's default sandbox on macOS (`bootstrap_check_in ... Permission denied`),
  so `render`, `check` and `snapshot` fail there for an ordinary Codex user. The test got around it with a small broker
  outside the sandbox.
- **Engine.** The tiny turn that keeps moving text steady (about 0.04 degrees) is also given to moved elements with no
  text in them. On a 1,560 px grid line it shows as a one-pixel step. The comparison page opts out with `rotate: 0deg`.

Both are in [`docs/NEXT.md`](../NEXT.md).

## Files

- Raw record with the prompt, both briefs, token counts, prices and commands, and GPT's first run on the open brief:
  [`data/2026-12-opus-vs-gpt/stats.json`](data/2026-12-opus-vs-gpt/stats.json).
- Harness and the comparison video's page: [`bench/duel/`](../../bench/duel).
- The films' code, sounds and session logs are in `bench/duel/runs/` (local, not committed).
