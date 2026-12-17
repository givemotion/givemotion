// "Latest changes" on the site and in llms.txt: what a user notices in each npm release, newest first. Text may use `code`.
export const changes: { version: string; date: string; items: string[] }[] = [
  {
    version: '0.1.9',
    date: '2026-12-16',
    items: [
      'Transparent videos now keep your exact colors. Up to 0.1.8, a transparent `.mov` or `.webm` played back with its colors slightly off: a pink `#FF8FA3` showed as `#FF9BA2`. Videos with a background were not affected. If you have a transparent video where the color matters, render it again with 0.1.9.',
      'Transparent `.mov` files can be much smaller on a Mac. Add `--codec h265` to a transparent render and it is saved as HEVC instead of ProRes 4444. Six seconds of our data-story example at 4K went from 301 MB to 12 MB. ProRes is still the default, because video editors on every system can read it.',
    ],
  },
];
