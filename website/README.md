# givemotion.org

The project's landing page: one static page, built with [Astro](https://astro.build) (MIT). It is not part of the
npm package. Everything on it is in the HTML at build time; the only client JavaScript is a ~1 KB click-to-play and
copy-button script.

```bash
cd website
npm install
npm run dev       # http://localhost:4321
npm run build     # static site in dist/, deploy it to any static host
```

## Where things are

| | |
|---|---|
| `src/data/tests.ts` | Every test on the page: date, givemotion version, other tools' versions, scores, report link. Add new rounds here. |
| `src/data/styles.json` | The style gallery under the title: one entry per style (date, engine version and commit, model, effort, tokens, minutes, record link). Written by `bench/styles/export.mjs`; clips and posters in `public/videos/styles/`. |
| `src/data/stars.json`, `scripts/stars.mjs` | The GitHub star chart and the star count in the comparison table: total stars per day, and the script that draws them. See “The star chart” below. |
| `src/data/changes.ts` | “Latest changes”: what a user notices in each npm release. Add an entry with every version, and raise `LATEST_VERSION` in `tests.ts`. |
| `src/data/faq.ts` | The FAQ (also the FAQPage JSON-LD and llms.txt). Each answer starts with a one-sentence direct answer. |
| `src/pages/index.astro` | The page, its meta tags and JSON-LD (SoftwareApplication, FAQPage, a VideoObject per clip). |
| `src/pages/sitemap.xml.ts`, `llms.txt.ts` | Generated at build from the same data, so they never drift from the page. |
| `public/robots.txt` | Allows every crawler, AI answer engines named explicitly. |
| `scripts/build-media.mjs` | `npm run media`: turns `docs/media/*.gif` into MP4 + WebP posters (the site never ships a GIF). Needs ffmpeg and cwebp. |

## Videos and speed

Each video is a WebP poster (4-60 KB, lazy-loaded) with a play button. The MP4 is requested only when someone presses
play, so the first load is about 210 KB with no video bytes.


## The star chart

The chart is in the HTML at build time, from `src/data/stars.json`. On the server, an hourly job runs
`node stars.mjs update stars.json index.html`: it asks GitHub for the current count, adds it to its own copy of
`stars.json`, and redraws the chart inside the deployed page. It needs no token and no rebuild. A deploy shows the
repository's copy until the job's next run.

`node scripts/stars.mjs history src/data/stars.json` rebuilds the file from GitHub's dated list of stars (needs `gh`
logged in).

## Rules for the content

Comparisons follow CONTRIBUTING.md's fair-comparison policy: every claim dated and versioned with its source, losses
shown as clearly as wins, plain names, no other tool's logo, and the not-affiliated line in the footer.
