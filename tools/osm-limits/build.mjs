// Builds app/res/raw/limits.bin from Singapore and Peninsular Malaysia OSM road data (Overpass), once, offline from then on.
//   node --max-old-space-size=6144 tools/osm-limits/build.mjs   use .cache/singapore-roads.json (or download it, 1 query) and the
//     Peninsular states in .cache/my/MY-01..MY-16.json (ISO 3166-2 MY, Sabah MY-12, Sarawak MY-13 and Labuan MY-15 left out;
//     download them with: node tools/osm-limits/measure-my.mjs --no-encode). Untagged Malaysian ways are kept as "no limit" records only near a tagged one (S125a, S125d).
//   --from <json> uses that file as the Singapore data and then adds no Malaysia unless --my-dir <dir> or --my-from <json> is given
//   --no-my builds Singapore alone
//   --redesign (map redesign M3, M5) keeps every untagged Malaysian motorway, trunk and slip way whole and writes the untagged ways as stretches
//     (flags bit 1). It is the default for the full build (no --from, no --format); --no-redesign turns it off. It is what the app reads now:
//     node --max-old-space-size=10240 tools/osm-limits/build.mjs
//   add --include-service to also keep service and living_street ways (left out by default: the 78,706 count in
//   DECISIONS S4 excludes them, and car-park aisles and driveways would show a false default 50)
//   node tools/osm-limits/build.mjs --from <json> --out <bin>   encode a saved Overpass response, no network
//   --format 3 or 2 writes the older Singapore-only files, for the regression tests (the default is version 4, the only one the app reads)
//   LTA School Zone polygons (data.gov.sg, Singapore Open Data Licence) are downloaded once to
//   .cache/lta-school-zone.geojson; the stretch of a way inside one is capped at 40 (DECISIONS S38). --no-zones skips them.
//   S41: bridges, tunnels, covered ways, layer other than 0, motorways and *_link slip roads are never lowered, and a
//   way is cut exactly where it crosses a polygon edge, so only the part inside is lowered.
//   S42: a road (by name, or way id if unnamed) with under 30 m inside a polygon only clips its edge and is not lowered there.
// The app never calls Overpass. Data: (c) OpenStreetMap contributors, ODbL.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode, parseZones, parseMaxspeed, HIGHWAYS, SERVICE_CLASSES, UNTAGGED_MY_CLASSES } from './osm-limits.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENDPOINT = 'https://overpass-api.de/api/interpreter';
const USER_AGENT = 'ZkerHubLink-osm-tool/1';

export const QUERY = `[out:json][timeout:300];
area["ISO3166-1"="SG"][admin_level=2]->.sg;
way(area.sg)["highway"~"^(${HIGHWAYS.join('|')})$"];
out tags geom qt;`;

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function download(file) {
  console.log('Querying Overpass (one query)...');
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'data=' + encodeURIComponent(QUERY),
  });
  if (!res.ok) throw new Error(`Overpass answered ${res.status}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

const LTA_DATASET = 'd_abf023b38d9bc451484e3d67b562bc5c';

async function downloadZones(file) {
  console.log('Downloading LTA School Zone from data.gov.sg...');
  const headers = { 'User-Agent': USER_AGENT };
  const poll = await fetch(`https://api-open.data.gov.sg/v1/public/api/datasets/${LTA_DATASET}/poll-download`, { headers });
  if (!poll.ok) throw new Error(`data.gov.sg answered ${poll.status}`);
  const url = (await poll.json()).data.url;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`LTA file answered ${res.status}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

// ISO 3166-2 MY-01..MY-16 less Sabah (MY-12), Sarawak (MY-13) and Labuan (MY-15): the Peninsula, with Kuala Lumpur and Putrajaya
const PENINSULAR = ['MY-01', 'MY-02', 'MY-03', 'MY-04', 'MY-05', 'MY-06', 'MY-07', 'MY-08', 'MY-09', 'MY-10', 'MY-11', 'MY-14', 'MY-16'];

/** Malaysian ways (flagged my: true), tagged or not, from the given Overpass files; the latest data date is returned too. */
function readMalaysia(files) {
  const ways = [];
  let date = 0;
  const seen = new Set();
  for (const file of files) {
    if (!fs.existsSync(file)) throw new Error(`${file} is missing: run node tools/osm-limits/measure-my.mjs --no-encode to download the states`);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    date = Math.max(date, dataDate(data.osm3s));
    for (const e of data.elements) {
      if (e.type !== 'way' || !e.tags || seen.has(e.id)) continue; // a way on a state border is in the first state only
      seen.add(e.id);
      if (SERVICE_CLASSES.includes(e.tags.highway)) continue;
      ways.push({ id: e.id, tags: e.tags, geometry: e.geometry || [], my: true });
    }
    data.elements.length = 0;
  }
  return { ways, date };
}

function dataDate(osm3s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec((osm3s || {}).timestamp_osm_base || '');
  return m ? Number(m[1] + m[2] + m[3]) : 0;
}

async function main() {
  const from = arg('--from', path.join(here, '.cache', 'singapore-roads.json'));
  const out = arg('--out', path.resolve(here, '..', '..', 'app', 'res', 'raw', 'limits.bin'));
  if (!fs.existsSync(from)) await download(from);
  const data = JSON.parse(fs.readFileSync(from, 'utf8'));
  const includeService = process.argv.includes('--include-service');
  const sgWays = data.elements.filter((e) => e.type === 'way' && (includeService || !SERVICE_CLASSES.includes(e.tags.highway)));
  let zones = [];
  if (!process.argv.includes('--no-zones')) {
    const zoneFile = path.join(here, '.cache', 'lta-school-zone.geojson');
    if (!fs.existsSync(zoneFile)) await downloadZones(zoneFile);
    zones = parseZones(JSON.parse(fs.readFileSync(zoneFile, 'utf8')));
  }
  console.log(`School-zone polygons: ${zones.length}`);
  let my = { ways: [], date: 0 };
  if (!process.argv.includes('--no-my')) {
    const explicit = process.argv.includes('--my-dir') || process.argv.includes('--my-from');
    if (explicit || !process.argv.includes('--from')) {
      const dir = arg('--my-dir', path.join(here, '.cache', 'my'));
      my = readMalaysia(process.argv.includes('--my-from') ? [arg('--my-from')] : PENINSULAR.map((iso) => path.join(dir, `${iso}.json`)));
    }
  }
  console.log(`Malaysian ways: ${my.ways.length}, ${my.ways.filter((w) => parseMaxspeed(w.tags.maxspeed)).length} tagged`);
  const ways = [...sgWays, ...my.ways];
  const redesign = !process.argv.includes('--no-redesign') && (process.argv.includes('--redesign') || (!process.argv.includes('--from') && !process.argv.includes('--format')));
  const { buffer, stats } = encode(ways, Math.max(dataDate(data.osm3s), my.date), zones, { ...(process.argv.includes('--format') ? { version: Number(arg('--format')) } : {}), ...(redesign ? { keepAllClasses: UNTAGGED_MY_CLASSES, untaggedStretches: true } : {}) });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buffer);
  const byClass = {};
  for (const w of ways) byClass[w.tags.highway] = (byClass[w.tags.highway] || 0) + 1;
  console.log(`Wrote ${out}: ${buffer.length} bytes (${(buffer.length / 1048576).toFixed(2)} MB)`);
  const { zoneNames, ...plain } = stats;
  console.log(JSON.stringify(plain));
  if (process.argv.includes('--zone-names')) console.log(JSON.stringify(zoneNames));
  console.log('Ways by class: ' + JSON.stringify(byClass));
  console.log(`Tagged with a usable maxspeed: ${stats.tagged} of ${stats.ways} (${((100 * stats.tagged) / stats.ways).toFixed(1)} %)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
