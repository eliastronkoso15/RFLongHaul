// Merge per-origin collector outputs (one GitHub Actions job per origin) into one publishable set.
//
//   node merge.mjs <parts-dir> <data-dir> <out-dir>
//
// parts-dir/part-XXX/{v2/feed.json, v2/list-XXX.json, names.json, history-entry.json, cache/legs-XXX.json}
// An origin whose job produced nothing — or a near-empty list (fewer than MIN_ROWS rows,
// e.g. every Google call of that job failed) — keeps its previously published entry and
// list (from data-dir/v2) while that list is under CARRY_MAX_HOURS old, so one bad night
// no longer blanks the origin on the site (ATH + STN published 0 rows on 2026-12-13).
// Older than that, the origin is published as it came (or dropped): the site hides it.
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { ORIGINS } from './config.mjs';
import { MIN_ROWS } from './validate.mjs';

export const CARRY_MAX_HOURS = 48;   // = the site's freshness limit for a list

const [partsDir, dataDir, outDir] = process.argv.slice(2);
const read = p => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null);
mkdirSync(join(outDir, 'v2'), { recursive: true });
mkdirSync(join(outDir, 'cache'), { recursive: true });

const parts = existsSync(partsDir) ? readdirSync(partsDir).map(d => join(partsDir, d)).filter(d => existsSync(join(d, 'v2/feed.json'))) : [];
const previous = read(join(dataDir, 'v2/feed.json'));
const feed = { schemaVersion: 2, generatedAt: null, source: 'google-flights-rpc', months: [], regions: [], origins: {}, stats: {} };
const names = read(join(dataDir, 'names.json')) ?? {};
const history = { v: 2, date: new Date().toISOString().slice(0, 10), origins: {} };
const fresh = new Set();

const nowMs = Date.now();
// The last published list of an origin, if it is recent enough to stand in for a bad run.
function lastGood(o) {
  const listPath = join(dataDir, `v2/list-${o}.json`);
  const list = read(listPath);
  const entry = previous?.origins?.[o];
  if (!entry || !list || !(list.rows?.length >= MIN_ROWS)) return null;
  const age = nowMs - Date.parse(list.generatedAt ?? '');
  return Number.isFinite(age) && age <= CARRY_MAX_HOURS * 3600e3 ? { entry, listPath } : null;
}
const carried = {};   // origin → reason

for (const dir of parts) {
  const f = read(join(dir, 'v2/feed.json'));
  for (const [o, info] of Object.entries(f.origins ?? {})) {
    const rows = read(join(dir, `v2/list-${o}.json`))?.rows?.length ?? 0;
    const good = rows < MIN_ROWS ? lastGood(o) : null;
    if (good) {
      // Near-empty run: keep yesterday's entry and list (and itinerary cache); record the run's stats.
      feed.origins[o] = { ...good.entry, carriedOver: true };
      copyFileSync(good.listPath, join(outDir, `v2/list-${o}.json`));
      feed.stats[o] = f.stats;
      carried[o] = `near-empty run (${rows} rows)`;
      continue;
    }
    feed.origins[o] = info;
    fresh.add(o);
    copyFileSync(join(dir, `v2/list-${o}.json`), join(outDir, `v2/list-${o}.json`));
    // Itinerary cache: only fresh origins replace theirs; others keep the one in the data branch.
    if (existsSync(join(dir, `cache/legs-${o}.json`))) copyFileSync(join(dir, `cache/legs-${o}.json`), join(outDir, `cache/legs-${o}.json`));
    feed.stats[o] = f.stats;
  }
  feed.months = [...new Set([...feed.months, ...(f.months ?? [])])].sort();
  feed.regions = [...new Set([...feed.regions, ...(f.regions ?? [])])];
  if (!feed.generatedAt || f.generatedAt > feed.generatedAt) feed.generatedAt = f.generatedAt;
  for (const [iata, n] of Object.entries(read(join(dir, 'names.json')) ?? {})) {
    names[iata] = { ...names[iata], ...n, city: { ...names[iata]?.city, ...n.city }, country: { ...names[iata]?.country, ...n.country } };
  }
  Object.assign(history.origins, read(join(dir, 'history-entry.json'))?.origins ?? {});
}

// Origins without any part: carry the last published entry and list over, unchanged
// (only while that list is recent enough — see lastGood).
for (const o of Object.keys(ORIGINS)) {
  if (fresh.has(o) || carried[o]) continue;
  const good = lastGood(o);
  if (!good) continue;
  feed.origins[o] = { ...good.entry, carriedOver: true };
  copyFileSync(good.listPath, join(outDir, `v2/list-${o}.json`));
  carried[o] = 'no output';
}

writeFileSync(join(outDir, 'v2/feed.json'), JSON.stringify(feed, null, 1));
writeFileSync(join(outDir, 'names.json'), JSON.stringify(names, null, 1));
writeFileSync(join(outDir, 'history-entry.json'), JSON.stringify(history));
console.log(`merged: fresh ${[...fresh].join(', ') || 'none'} · carried over ${Object.entries(carried).map(([o, why]) => `${o} (${why})`).join(', ') || 'none'}`);
if (!fresh.size) process.exit(1);   // nothing new → publish nothing; the site keeps the last good files
