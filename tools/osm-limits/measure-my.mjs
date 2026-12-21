// Measures Malaysian OSM maxspeed coverage (by length, per state and per road class) and the size of the encoded file
// with the current encoder. Measuring only: it writes nothing but the cache and the report text, and changes no app file.
//   node --max-old-space-size=6144 tools/osm-limits/measure-my.mjs              download missing states, then measure
//   node ... measure-my.mjs --no-encode                                         coverage tables only
// Download: one Overpass query per state (ISO3166-2 MY-01..MY-16), one at a time with a pause; if a state fails, it is
// retried in pieces by road class. Cached under .cache/my/ (gitignored). Data: (c) OpenStreetMap contributors, ODbL.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode, parseMaxspeed, HIGHWAYS, SERVICE_CLASSES } from './osm-limits.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(here, '.cache', 'my');
const ENDPOINT = 'https://overpass-api.de/api/interpreter';
const USER_AGENT = 'ZkerHubLink-osm-tool/1';
const PAUSE_MS = 30000;

const STATES = {
  'MY-01': 'Johor', 'MY-02': 'Kedah', 'MY-03': 'Kelantan', 'MY-04': 'Melaka', 'MY-05': 'Negeri Sembilan',
  'MY-06': 'Pahang', 'MY-07': 'Penang', 'MY-08': 'Perak', 'MY-09': 'Perlis', 'MY-10': 'Selangor',
  'MY-11': 'Terengganu', 'MY-12': 'Sabah', 'MY-13': 'Sarawak', 'MY-14': 'Kuala Lumpur', 'MY-15': 'Labuan', 'MY-16': 'Putrajaya',
};
const BORNEO = ['MY-12', 'MY-13', 'MY-15'];
const PENINSULAR = Object.keys(STATES).filter((k) => !BORNEO.includes(k));
const SOUTH = ['MY-01', 'MY-04', 'MY-05'];
const PIECES = [
  ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link'],
  ['unclassified'], ['residential'], ['service', 'living_street'],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const query = (iso, classes) => `[out:json][timeout:900];
area["ISO3166-2"="${iso}"]->.a;
way(area.a)["highway"~"^(${classes.join('|')})$"];
out tags geom qt;`;

async function post(q) {
  let res;
  for (let attempt = 0; attempt < 5; attempt++) {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(q),
    });
    if (res.ok || ![429, 502, 503, 504].includes(res.status)) break;
    await sleep(PAUSE_MS * (attempt + 1)); // busy server: wait longer each time
  }
  if (!res.ok) throw new Error(`Overpass answered ${res.status}`);
  const data = JSON.parse(await res.text());
  if (data.remark && /error|timed out|out of memory/i.test(data.remark)) throw new Error(data.remark);
  return data;
}

async function fetchState(iso, file) {
  try {
    const data = await post(query(iso, HIGHWAYS));
    fs.writeFileSync(file, JSON.stringify({ osm3s: data.osm3s, elements: data.elements }));
    return 'whole state';
  } catch (e) {
    console.log(`${iso} whole-state query failed (${e.message}); trying pieces by road class`);
  }
  const elements = [];
  let osm3s;
  for (const classes of PIECES) {
    await sleep(PAUSE_MS);
    const data = await post(query(iso, classes));
    osm3s = data.osm3s;
    for (const e of data.elements) elements.push(e);
  }
  fs.writeFileSync(file, JSON.stringify({ osm3s, elements }));
  return 'pieces by class';
}

function km(geometry) {
  let m = 0;
  for (let i = 0; i < geometry.length - 1; i++) {
    const a = geometry[i], b = geometry[i + 1];
    if (!a || !b) continue;
    const dy = (b.lat - a.lat) * 111195;
    const dx = (b.lon - a.lon) * 111195 * Math.cos((a.lat * Math.PI) / 180);
    m += Math.hypot(dx, dy);
  }
  return m / 1000;
}

const newCell = () => ({ ways: 0, km: 0, anyKm: 0, usableKm: 0 });
function add(cell, length, tag, usable) {
  cell.ways++;
  cell.km += length;
  if (tag) cell.anyKm += length;
  if (usable) cell.usableKm += length;
}
const pct = (a, b) => (b ? ((100 * a) / b).toFixed(1) : '-');

async function main() {
  fs.mkdirSync(CACHE, { recursive: true });
  const sources = {};
  let first = true;
  for (const iso of Object.keys(STATES)) {
    const file = path.join(CACHE, `${iso}.json`);
    if (fs.existsSync(file)) { sources[iso] = 'cache'; continue; }
    if (!first) await sleep(PAUSE_MS);
    first = false;
    console.log(`Downloading ${iso} ${STATES[iso]}...`);
    sources[iso] = await fetchState(iso, file);
  }

  const seen = new Set();
  const perState = {};
  const perClass = {};
  const values = {};
  let nonPlainKm = 0, taggedKmAll = 0;
  const forEncode = {}; // iso -> ways, service classes left out as build.mjs does by default
  const doEncode = !process.argv.includes('--no-encode');
  for (const iso of Object.keys(STATES)) {
    const data = JSON.parse(fs.readFileSync(path.join(CACHE, `${iso}.json`), 'utf8'));
    const st = (perState[iso] = { road: newCell(), service: newCell() });
    const keep = [];
    for (const w of data.elements) {
      if (w.type !== 'way' || !w.tags || seen.has(w.id)) continue; // a way on a state border counts in the first state only
      seen.add(w.id);
      const hw = w.tags.highway;
      const isService = SERVICE_CLASSES.includes(hw);
      const length = km(w.geometry || []);
      const raw = w.tags.maxspeed;
      const usable = parseMaxspeed(raw) > 0;
      add(isService ? st.service : st.road, length, raw !== undefined, usable);
      const cls = (perClass[hw] = perClass[hw] || newCell());
      add(cls, length, raw !== undefined, usable);
      if (raw !== undefined && !isService) {
        taggedKmAll += length;
        if (!usable) {
          nonPlainKm += length;
          const key = raw.trim();
          const v = (values[key] = values[key] || { ways: 0, km: 0 });
          v.ways++;
          v.km += length;
        }
      }
      if (doEncode && !isService) keep.push({ id: w.id, tags: w.tags, geometry: (w.geometry || []).map((g) => g && { lat: g.lat, lon: g.lon }) });
    }
    if (doEncode) forEncode[iso] = keep;
    data.elements.length = 0;
    console.log(`measured ${iso}`);
  }

  const out = [];
  out.push('Source per state: ' + Object.entries(sources).map(([k, v]) => `${k}=${v}`).join(', '));
  out.push('\nPer state (public roads, service and living_street left out). usable = a plain number the encoder reads; any = any maxspeed tag.');
  out.push('| State | Ways | km | km any maxspeed | % any | km usable | % usable |\n|---|---|---|---|---|---|---|');
  const tot = newCell();
  for (const [iso, s] of Object.entries(perState)) {
    const c = s.road;
    out.push(`| ${STATES[iso]} | ${c.ways} | ${c.km.toFixed(0)} | ${c.anyKm.toFixed(0)} | ${pct(c.anyKm, c.km)} | ${c.usableKm.toFixed(0)} | ${pct(c.usableKm, c.km)} |`);
    for (const k of ['ways', 'km', 'anyKm', 'usableKm']) tot[k] += c[k];
  }
  out.push(`| **Total** | ${tot.ways} | ${tot.km.toFixed(0)} | ${tot.anyKm.toFixed(0)} | ${pct(tot.anyKm, tot.km)} | ${tot.usableKm.toFixed(0)} | ${pct(tot.usableKm, tot.km)} |`);
  const penin = newCell();
  for (const iso of PENINSULAR) for (const k of ['ways', 'km', 'anyKm', 'usableKm']) penin[k] += perState[iso].road[k];
  out.push(`Peninsular only: ${penin.km.toFixed(0)} km, ${pct(penin.anyKm, penin.km)} % any, ${pct(penin.usableKm, penin.km)} % usable.`);

  out.push('\nPer road class (all of Malaysia; service and living_street shown but not in the totals above)');
  out.push('| Class | Ways | km | km any | % any | km usable | % usable |\n|---|---|---|---|---|---|---|');
  for (const hw of HIGHWAYS) {
    const c = perClass[hw];
    if (c) out.push(`| ${hw} | ${c.ways} | ${c.km.toFixed(0)} | ${c.anyKm.toFixed(0)} | ${pct(c.anyKm, c.km)} | ${c.usableKm.toFixed(0)} | ${pct(c.usableKm, c.km)} |`);
  }

  out.push(`\nmaxspeed values the encoder cannot read (public roads): ${pct(nonPlainKm, taggedKmAll)} % of the length that has any maxspeed (${nonPlainKm.toFixed(0)} of ${taggedKmAll.toFixed(0)} km). Top 10 by length:`);
  for (const [v, s] of Object.entries(values).sort((a, b) => b[1].km - a[1].km).slice(0, 10)) out.push(`- "${v}": ${s.ways} ways, ${s.km.toFixed(0)} km`);

  if (doEncode) {
    out.push('\nEncoded size with the current encoder (format 3, no school zones, service classes left out):');
    const sets = [['Whole of Malaysia', Object.keys(STATES)], ['Peninsular only', PENINSULAR], ['Johor + Melaka + Negeri Sembilan', SOUTH]];
    for (const [label, isos] of sets) {
      try {
        const ways = isos.flatMap((iso) => forEncode[iso]);
        const { buffer, stats } = encode(ways, 20261105, []);
        const tagged = encode(ways.filter((w) => parseMaxspeed(w.tags.maxspeed) > 0), 20261105, []);
        out.push(`- ${label}, tagged ways only: ${tagged.buffer.length} bytes (${(tagged.buffer.length / 1048576).toFixed(2)} MB), ${tagged.stats.ways} ways, ${tagged.stats.records} records (S125a: untagged ways dropped)`);
        out.push(`- ${label}: ${buffer.length} bytes (${(buffer.length / 1048576).toFixed(2)} MB), ${stats.ways} ways, ${stats.records} records, ${stats.nodes} nodes, ${stats.cells} grid cells`);
      } catch (e) {
        out.push(`- ${label}: encode failed: ${e.message}`);
      }
    }
  }
  console.log(out.join('\n'));
}

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
