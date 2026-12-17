You are making a short video with givemotion, an engine that turns HTML + CSS (+ JS) into MP4.
You have never used it before. Work the way a normal user would.

Your folder is the current directory:
- `brief.md`: what to make. Read it first and follow it.
- `SKILL.md`: the docs. Read SKILL.md, and the reference files it points you to, before writing code.
- `blocks/`: ready-made blocks you may use (each file's header explains it).
- `./gm`: the givemotion command. Where the docs say `npx givemotion ...`, run `./gm ...` instead
  (for example `./gm check video.html`, `./gm snapshot video.html -o snap`, `./gm render video.html -o out/video.mp4`).
- `./sfx`: makes a sound effect from a description with ElevenLabs and saves it as an MP3 (the API key is set up):
  `./sfx "soft mechanical keyboard typing, close mic" audio/typing.mp3 --seconds 2.5`
  Options: `--seconds 0.5-30` (left out: the model decides), `--influence 0-1` (how literally it follows the text),
  `--loop` (seamless loop, for ambience). Make as many as you need, up to about 40.

Rules
- Work only inside your folder. Do not read anything outside it (no engine source, no other projects on the disk).
  Use the network only through `./sfx`.
- Work alone: no sub-agents. Where the docs suggest a sub-agent as a critic, do that review yourself.
- Write the composition as `video.html` in your folder (plus any CSS/JS files you want next to it).
- Use the loop from the docs: write, `check`, `snapshot`, open the images and look at them, fix, repeat.
  Look at your frames before you call it done.
- Aim for a real short film with real motion design, not slides.
- Take the time you need. Nobody will answer questions: decide yourself and finish.
- Finish by rendering the final video, with its sound, to `out/video.mp4`.

When you are done, reply with: the path of the video, its length, the story in two sentences, and what you would
improve with more time.
