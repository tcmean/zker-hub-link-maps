// Builds app/res/raw/sg_cameras.bin from the open camera sources, once, offline from then on.
//   node tools/speed-cameras/build.mjs                 use the files in .cache, or download any that are missing
//   node tools/speed-cameras/build.mjs --refresh       download all three again
//   --out <bin>                                        write somewhere else
// Sources (DECISIONS S40, S126, S126f: OSM is merged into data.gov.sg across sources only): data.gov.sg d_983804de... (speed cameras, CSV) and d_e411f01a... (mobile
// sites, GeoJSON), Singapore Open Data Licence; OSM highway=speed_camera (Overpass; Singapore and Peninsular Malaysia, MC1), ODbL. police.gov.sg is never used.
// The app never goes online. Data: (c) OpenStreetMap contributors, ODbL; data.gov.sg / Singapore Police Force.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseSpeedCsv, parseMobileGeoJson, parseOsm, merge, countByKind, sameSourcePairs, encode, dateNumber, SPEED_DATASET as SPEED_SET, MOBILE_DATASET as MOBILE_SET,
} from './cameras.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cache = path.join(here, '.cache');
const USER_AGENT = 'ZkerHubLink-cam-tool/1';
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
// MC1: Singapore plus Peninsular Malaysia, bounded as tools/osm-limits does (ISO 3166-2 MY-01..MY-16 less Sabah MY-12, Sarawak MY-13, Labuan MY-15).
const PENINSULAR = ['MY-01', 'MY-02', 'MY-03', 'MY-04', 'MY-05', 'MY-06', 'MY-07', 'MY-08', 'MY-09', 'MY-10', 'MY-11', 'MY-14', 'MY-16'];
export const QUERY = `[out:json][timeout:180];
(area["ISO3166-1"="SG"][admin_level=2];
${PENINSULAR.map((iso) => `area["ISO3166-2"="${iso}"];`).join('\n')}
)->.a;
nwr(area.a)["highway"="speed_camera"]->.c;
.c out center tags;
way(bn.c)["highway"];
out body geom;`;

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

async function getJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`${url.split('?')[0]} answered ${res.status}`);
  return res.json();
}

async function downloadDataset(id, file) {
  console.log(`Downloading data.gov.sg ${id}...`);
  const poll = await getJson(`https://api-open.data.gov.sg/v1/public/api/datasets/${id}/poll-download`);
  const res = await fetch(poll.data.url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`${id} file answered ${res.status}`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const meta = await getJson(`https://api-production.data.gov.sg/v2/public/api/datasets/${id}/metadata`);
  fs.writeFileSync(file + '.meta.json', JSON.stringify({ lastUpdatedAt: meta.data.lastUpdatedAt }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function askOverpass(url) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'data=' + encodeURIComponent(QUERY),
  });
  if (!res.ok) throw new Error(`Overpass answered ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// The public servers answer 502 at capacity: retry with backoff, then the other public instance.
async function downloadOsm(file) {
  let last;
  for (const url of OVERPASS) {
    for (const wait of [0, 30, 60, 120, 240]) {
      if (wait) await sleep(wait * 1000);
      console.log(`Querying ${new URL(url).host}${wait ? ` (after ${wait} s)` : ''}...`);
      try {
        fs.writeFileSync(file, await askOverpass(url));
        return;
      } catch (e) {
        last = e;
        console.log(e.message);
      }
    }
  }
  throw new Error(`BLOCKED: every Overpass attempt failed (${last.message})`);
}

const row = (c) => `fixed ${c.fixed}, laser ${c.laser}, mobile ${c.mobile}, red-light ${c['red-light']}, total ${c.fixed + c.laser + c.mobile + c['red-light']}`;

async function main() {
  fs.mkdirSync(cache, { recursive: true });
  const speedFile = path.join(cache, SPEED_SET + '.csv');
  const mobileFile = path.join(cache, MOBILE_SET + '.geojson');
  const osmFile = path.join(cache, 'osm-speed-cameras.json');
  const refresh = process.argv.includes('--refresh');
  if (refresh || !fs.existsSync(speedFile)) await downloadDataset(SPEED_SET, speedFile);
  if (refresh || !fs.existsSync(mobileFile)) await downloadDataset(MOBILE_SET, mobileFile);
  if (refresh || !fs.existsSync(osmFile)) await downloadOsm(osmFile);

  const metaDate = (f) => dateNumber(JSON.parse(fs.readFileSync(f + '.meta.json', 'utf8')).lastUpdatedAt);
  const osm = JSON.parse(fs.readFileSync(osmFile, 'utf8'));
  const speed = parseSpeedCsv(fs.readFileSync(speedFile, 'utf8'));
  const mobile = parseMobileGeoJson(JSON.parse(fs.readFileSync(mobileFile, 'utf8')));
  const osmRecs = parseOsm(osm);
  const dates = {
    build: dateNumber(new Date().toISOString()),
    speed: metaDate(speedFile),
    mobile: metaDate(mobileFile),
    osm: dateNumber((osm.osm3s || {}).timestamp_osm_base),
  };

  const all = [...speed, ...mobile, ...osmRecs];
  const merged = merge(all);
  const out = arg('--out', path.resolve(here, '..', '..', 'app', 'res', 'raw', 'sg_cameras.bin'));
  const buffer = encode(merged, dates);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, buffer);

  const bySrc = (list) => `speed list ${list.filter((r) => r.src & 1).length}, mobile sites ${list.filter((r) => r.src & 2).length}, OSM only ${list.filter((r) => r.src === 4).length}, merged ${list.filter((r) => r.src & 4 && r.src !== 4).length}`;
  console.log(`Sources: speed list ${speed.length}, mobile sites ${mobile.length}, OSM ${osmRecs.length}`);
  console.log('Before merge: ' + row(countByKind(all)));
  console.log('After merge:  ' + row(countByKind(merged)) + ' (laser is stored as fixed)');
  console.log('After merge by source: ' + bySrc(merged));
  console.log(`Red-light flag: ${merged.filter((r) => r.red).length} of ${merged.length} (${merged.filter((r) => r.kind === 'red-light').length} red-light only)`);
  const noWays = parseOsm({ elements: osm.elements.filter((e) => e.type !== 'way' || e.tags?.highway === 'speed_camera') });
  console.log(`Unknown direction: before ${all.filter((r) => r.bearing === null).length} of ${all.length}, after ${merged.filter((r) => r.bearing === null).length} of ${merged.length}; OSM without the forward/backward fix ${noWays.filter((r) => r.bearing === null).length} of ${noWays.length}, with it ${osmRecs.filter((r) => r.bearing === null).length}`);
  console.log(`Same-source pairs within 20 m (never merged): speed list ${sameSourcePairs(speed, 20)}, mobile sites ${sameSourcePairs(mobile, 20)}, OSM ${sameSourcePairs(osmRecs, 20)}`);
  console.log('Dates: ' + JSON.stringify(dates));
  console.log(`Wrote ${out}: ${buffer.length} bytes`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
