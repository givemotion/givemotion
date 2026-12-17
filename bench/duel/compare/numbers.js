// From stats.json (docs/experiments/data/2026-12-opus-vs-gpt/stats.json). Last value: who is ahead (0 Opus, 1 GPT, null neither).
const N = {
  cost: ['$8.13', '$4.72'],
  rows: [
    ['Tokens, with cache', '9.8M', '5.9M', 1],
    ['Output tokens', '169k', '36k', 1],
    ['Minutes to finish', '32', '22', 1],
    ['Tool calls', '117', '68', null],
    ['Lines of code', '789', '1,086', null],
    ['Sounds made', '36', '25', null],
    ['Render time', '20.6 s', '12.1 s', 1],
    ['Intelligence Index', '58', '62', 1],
    ['Index cost per task', '$6.05', '$2.74', 1],
  ],
};
