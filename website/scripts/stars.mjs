// The GitHub star chart on givemotion.org: plain HTML and CSS, no client JavaScript.
//
//   node stars.mjs history <stars.json>               rebuild the whole history (needs a logged-in `gh`)
//   node stars.mjs update <stars.json> [index.html]   add today's count; redraw the chart inside a built page
//
// index.astro imports the two render functions, so a build and an hourly `update` on the server draw the same thing.
// `update` needs no token: GitHub gives the count to anyone, but the dated list of stars only to logged-in users.
import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const REPO = 'givemotion/givemotion';
const DAY = 864e5;
const today = () => new Date().toISOString().slice(0, 10);
const time = (day) => Date.parse(`${day}T00:00:00Z`);
const num = (n) => n.toLocaleString('en-US');
const date = (t, opts) => new Date(t).toLocaleDateString('en-GB', { timeZone: 'UTC', ...opts });
const long = (day) => date(time(day), { day: 'numeric', month: 'long', year: 'numeric' });

/** At most `max` items, evenly picked, always with the first and the last. */
const thin = (list, max) =>
  list.length <= max ? list : Array.from({ length: max }, (_, i) => list[Math.round((i * (list.length - 1)) / (max - 1))]);

/** A round step that gives at most 5 grid lines above zero. */
function niceStep(max) {
  const pow = 10 ** Math.floor(Math.log10(Math.max(max, 5) / 5));
  return [1, 2, 5, 10].map((m) => m * pow).find((s) => max / s <= 5);
}

const region = (name, html) => `<!--stars:${name}-->${html}<!--/stars:${name}-->`;

export function countHtml({ days }) {
  const [day, stars] = days.at(-1);
  return region('count', `${num(stars)} (${date(time(day), { day: 'numeric', month: 'short', year: 'numeric' })})`);
}

export function chartHtml({ listed, days }) {
  const [firstDay] = days[0];
  const [lastDay, total] = days.at(-1);
  const t0 = time(firstDay);
  const span = Math.max(time(lastDay) - t0, DAY);
  const step = niceStep(Math.max(...days.map(([, n]) => n)));
  const top = Math.max(1, Math.ceil(Math.max(...days.map(([, n]) => n)) / step)) * step;
  const x = (day) => +(((time(day) - t0) / span) * 100).toFixed(2);
  const y = (n) => +(100 - (n / top) * 100).toFixed(2);

  const pts = thin(days, 180).map(([day, n]) => [x(day), y(n)]);
  const edge = pts.map(([px, py]) => `${px}% ${py}%`);
  // The line is a thin shape: the same points out, and back shifted up and left, so it sits on top of the area.
  const back = pts.map(([px, py]) => `calc(${px}% - 1.5px) calc(${py}% - 1.5px)`).reverse();
  const grid = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  const dates = [0, 1 / 3, 2 / 3, 1].map((f) =>
    date(t0 + Math.round((f * span) / DAY) * DAY, span > 300 * DAY ? { month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' }));

  // One hover area per day (at most 60), each reaching halfway to its neighbours.
  const hits = thin(days, 60).map(([day, n]) => ({ day, n, x: x(day) }));
  const hover = hits.map((h, i) => {
    const from = i ? (hits[i - 1].x + h.x) / 2 : 0;
    const to = i < hits.length - 1 ? (h.x + hits[i + 1].x) / 2 : 100;
    const side = h.x > 70 ? ' class="l"' : '';
    return `<i${side} style="left:${from.toFixed(2)}%;width:${(to - from).toFixed(2)}%;--x:${(((h.x - from) / (to - from || 1)) * 100).toFixed(1)}%;--y:${y(h.n)}%" data-t="${date(time(h.day), { day: 'numeric', month: 'short', year: 'numeric' })}: ${num(h.n)}"></i>`;
  }).join('');

  return region('chart',
    `<p>givemotion has <strong>${num(total)} stars</strong> on GitHub.</p>` +
    `<figure class="stars"><div class="st-plot" role="img" aria-label="Line chart of total GitHub stars, from ${num(days[0][1])} on ${long(firstDay)} to ${num(total)} on ${long(lastDay)}.">` +
    grid.map((n) => `<span class="st-y" style="top:${y(n)}%">${num(n)}</span>`).join('') +
    `<div class="st-area" style="clip-path:polygon(${edge.join(',')},100% 100%,0% 100%)"></div>` +
    `<div class="st-line" style="clip-path:polygon(${edge.join(',')},${back.join(',')})"></div>` +
    `<div class="st-hover" aria-hidden="true">${hover}</div></div>` +
    `<div class="st-x" aria-hidden="true">${dates.map((d) => `<span>${d}</span>`).join('')}</div>` +
    `<figcaption>Total stars by day since the first one on ${long(firstDay)}. Days before ${long(listed)} leave out people who have since removed their star. ` +
    `<span class="cap-meta">Updated <time datetime="${lastDay}">${long(lastDay)}</time></span></figcaption></figure>`);
}

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
/** Write next to the file, then swap, so a visitor never gets half a page. */
function write(file, text) {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}
const save = (file, { listed, days }) =>
  write(file, `{\n  "listed": "${listed}",\n  "days": [\n${days.map((d) => `    ${JSON.stringify(d)}`).join(',\n')}\n  ]\n}\n`);

function history(file) {
  const out = execFileSync('gh', ['api', '--paginate', '-H', 'Accept: application/vnd.github.star+json',
    `repos/${REPO}/stargazers?per_page=100`, '--jq', '.[].starred_at'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  const perDay = new Map();
  for (const at of out.trim().split('\n').sort()) perDay.set(at.slice(0, 10), (perDay.get(at.slice(0, 10)) ?? 0) + 1);
  let total = 0;
  const days = [...perDay].map(([day, n]) => [day, (total += n)]);
  save(file, { listed: today(), days });
  console.log(`${total} stars over ${days.length} days`);
}

async function update(file, page) {
  const res = await fetch(`https://api.github.com/repos/${REPO}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'star-chart' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const stars = (await res.json()).stargazers_count;
  if (!Number.isInteger(stars) || stars < 1) throw new Error(`unexpected star count: ${stars}`);

  const data = read(file);
  const day = today();
  if (data.days.at(-1)[0] === day) data.days.at(-1)[1] = stars;
  else data.days.push([day, stars]);
  save(file, data);

  if (page) {
    const old = readFileSync(page, 'utf8');
    let html = old;
    for (const [name, fresh] of [['chart', chartHtml(data)], ['count', countHtml(data)]]) {
      const found = new RegExp(`<!--stars:${name}-->[\\s\\S]*?<!--/stars:${name}-->`);
      if (!found.test(html)) throw new Error(`${page} has no stars:${name} part; left as it was`);
      html = html.replace(found, () => fresh);
    }
    if (html !== old) write(page, html);
  }
  console.log(`${new Date().toISOString()} ${stars} stars`);
}

if (process.argv[1]?.endsWith('stars.mjs')) {
  const [cmd, file, page] = process.argv.slice(2);
  if (cmd === 'history' && file) history(file);
  else if (cmd === 'update' && file) await update(file, page);
  else { console.error('usage: stars.mjs history <stars.json> | update <stars.json> [index.html]'); process.exit(2); }
}
