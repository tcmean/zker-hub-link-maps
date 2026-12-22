// Unified regional map pack builder for Zker Hub Link (Phase 1).
// Reads OPL extracts produced by tools/maps/fetch-extract.sh (Geofabrik + osmium-tool), encodes limits.bin (v4),
// cameras.bin (v2), mapbg.bin (v1), and pack.json into tools/maps/dist/<id>.zip + manifest.json.
// Usage:
//   node --max-old-space-size=8192 tools/maps/build-pack.mjs [region-id ...]
//   node --max-old-space-size=8192 tools/maps/build-pack.mjs --out /path/to/dist [region-id ...]
//   --reference <folder>   the last published zips and manifest.json: a pack that loses or changes too many of their limits is held back (compare.mjs)
//   --accept <ids>         skip the comparison with the last good pack for these (R50)
//   --bundle               write the app's bundled SG + Peninsular MY map (into app/res/raw, or --out <folder>)
// A region that fails is held back alone (DECISIONS R32): held.json names it and the exit status is 1.
// Data: (c) OpenStreetMap contributors, ODbL; Singapore parts also data.gov.sg / LTA & SPF (Singapore Open Data Licence 1.0).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encode as encodeLimits, parseZones, parseMaxspeed, HIGHWAYS, SERVICE_CLASSES, UNTAGGED_MY_CLASSES } from '../osm-limits/osm-limits.mjs';
import {
  parseSpeedCsv, parseMobileGeoJson, parseOsm, merge as mergeCams, countByKind,
  encode as encodeCams, dateNumber, SPEED_DATASET, MOBILE_DATASET,
} from '../speed-cameras/cameras.mjs';
import { readOpl, sgOutline } from './outline.mjs';
import { countByCountry, limitFaults } from './compare.mjs';
import { RegionError, retry, reportFailed, reportFallback, reportAccepted, acceptedIds, failureFile, checkIds } from './failures.mjs';
import { joinChains, landRings, simplify, simplifyRing, clipLines, encodeBackground, shownName } from '../osm-limits/build-background.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.join(here, 'regions.json'), 'utf8'));
const cacheDir = path.join(here, '.cache');
const USER_AGENT = 'ZkerHubLink-maps-tool/1';

// Expanded untagged road classes for MY & AU packs so users can edit speed limits on major arterials too
const EXPANDED_UNTAGGED_CLASSES = [
  ...UNTAGGED_MY_CLASSES,
  'primary', 'secondary', 'primary_link', 'secondary_link',
];

const LTA_ZONES_DATASET = 'd_abf023b38d9bc451484e3d67b562bc5c';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const VALUE_FLAGS = ['--out', '--reference', '--accept'];

function posArgs() {
  const out = [];
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i].startsWith('--')) { if (VALUE_FLAGS.includes(process.argv[i])) i++; continue; }
    out.push(process.argv[i]);
  }
  return out;
}

const centerOf = (g) => {
  const p = (g || []).filter(Boolean);
  return p.length ? { lat: p.reduce((s, q) => s + q.lat, 0) / p.length, lon: p.reduce((s, q) => s + q.lon, 0) / p.length } : null;
};

const toBoxObj = ([south, west, north, east]) => ({ south, west, north, east });

/** A data.gov.sg file, three tries; a refusal other than "too many requests" is not tried again. */
async function download(url, read) {
  try {
    return await retry(async () => {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw Object.assign(new Error(`${url.split('?')[0]} answered ${res.status}`), { fatal: res.status < 500 && res.status !== 429 });
      return read(res);
    });
  } catch (e) {
    throw new RegionError('download', `${url.split('?')[0]}: ${e.message}`);
  }
}
const fetchJson = (url) => download(url, (res) => res.json());
const fetchBytes = (url) => download(url, async (res) => Buffer.from(await res.arrayBuffer()));

async function ensureDataGov(id, file) {
  if (fs.existsSync(file) && fs.existsSync(file + '.meta.json')) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  console.log(`  Downloading data.gov.sg ${id}...`);
  const poll = await fetchJson(`https://api-open.data.gov.sg/v1/public/api/datasets/${id}/poll-download`);
  fs.writeFileSync(file, await fetchBytes(poll.data.url));
  const meta = await fetchJson(`https://api-production.data.gov.sg/v2/public/api/datasets/${id}/metadata`);
  fs.writeFileSync(file + '.meta.json', JSON.stringify({ lastUpdatedAt: meta.data.lastUpdatedAt }));
}

async function ensureSgZones() {
  const file = path.join(here, '..', 'osm-limits', '.cache', 'lta-school-zone.geojson');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    console.log('  Downloading LTA School Zone GeoJSON...');
    const poll = await fetchJson(`https://api-open.data.gov.sg/v1/public/api/datasets/${LTA_ZONES_DATASET}/poll-download`);
    fs.writeFileSync(file, await fetchBytes(poll.data.url));
  }
  return parseZones(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

/** The tags the encoder and the camera parser read; the rest is dropped to save memory. */
const WAY_TAGS = ['highway', 'maxspeed', 'maxspeed:conditional', 'name', 'oneway', 'junction', 'bridge', 'tunnel', 'covered', 'layer', 'hazard', 'school_zone'];

/**
 * Streams a sel.opl: calls onWay for every road (its node ids kept only where a camera node needs them), and collects cameras,
 * places and airports. OPL lists nodes before ways, so the camera ids are known when the ways come.
 */
async function readSelection(selFile, onWay) {
  const classes = new Set(HIGHWAYS.filter((h) => !SERVICE_CLASSES.includes(h)));
  const camNodes = [];
  const camIds = new Set();
  const placeNodes = [];
  const airports = [];
  for await (const e of readOpl(selFile)) {
    const t = e.tags;
    if (t.highway === 'speed_camera') {
      if (e.type === 'node' && Number.isFinite(e.lat)) { camNodes.push({ type: 'node', id: e.id, lat: e.lat, lon: e.lon, tags: t }); camIds.add(e.id); }
      else if (e.type === 'way' && centerOf(e.geometry)) camNodes.push({ type: 'way', id: e.id, center: centerOf(e.geometry), tags: t });
    }
    if (e.type === 'way' && classes.has(t.highway)) {
      const tags = {};
      for (const k of WAY_TAGS) if (t[k] !== undefined) tags[k] = t[k];
      onWay({ id: e.id, tags, geometry: e.geometry, nodes: e.nodes.some((n) => camIds.has(n)) ? e.nodes : undefined });
    }
    if (e.type === 'node' && (t.place === 'city' || t.place === 'town') && Number.isFinite(e.lat)) placeNodes.push(e);
    if (t.aeroway === 'aerodrome' && t.iata) {
      const c = e.type === 'node' ? (Number.isFinite(e.lat) ? { lat: e.lat, lon: e.lon } : null) : centerOf(e.geometry);
      if (c) airports.push({ tags: t, ...c });
    }
  }
  return { camNodes, placeNodes, airports };
}

async function buildCameras(camNodes, ways, withSgLists, osmDate) {
  const parents = ways
    .filter((w) => w.nodes)
    .map((w) => ({ type: 'way', id: w.id, tags: w.tags, nodes: w.nodes, geometry: w.geometry }));
  let allCams = parseOsm({ elements: [...camNodes, ...parents] });
  let speedDate = 0;
  let mobileDate = 0;
  if (withSgLists) {
    const camCache = path.join(here, '..', 'speed-cameras', '.cache');
    const speedFile = path.join(camCache, SPEED_DATASET + '.csv');
    const mobileFile = path.join(camCache, MOBILE_DATASET + '.geojson');
    await ensureDataGov(SPEED_DATASET, speedFile);
    await ensureDataGov(MOBILE_DATASET, mobileFile);
    speedDate = dateNumber(JSON.parse(fs.readFileSync(speedFile + '.meta.json', 'utf8')).lastUpdatedAt);
    mobileDate = dateNumber(JSON.parse(fs.readFileSync(mobileFile + '.meta.json', 'utf8')).lastUpdatedAt);
    allCams = [
      ...parseSpeedCsv(fs.readFileSync(speedFile, 'utf8')),
      ...parseMobileGeoJson(JSON.parse(fs.readFileSync(mobileFile, 'utf8'))),
      ...allCams,
    ];
  }
  const cameras = mergeCams(allCams);
  const buffer = encodeCams(cameras, {
    build: dateNumber(new Date().toISOString()),
    speed: speedDate,
    mobile: mobileDate,
    osm: osmDate,
  });
  console.log(`  cameras.bin: ${(buffer.length / 1024).toFixed(1)} KB (${cameras.length} cameras: ${JSON.stringify(countByKind(cameras))})`);
  return { buffer, cameras };
}

function encodeRoads(ways, osmDate, zones, keepAllClasses) {
  const { buffer, stats } = encodeLimits(ways, osmDate, zones, { keepAllClasses, untaggedStretches: true });
  const taggedCount = ways.filter((w) => parseMaxspeed(w.tags.maxspeed)).length;
  console.log(`  limits.bin: ${(buffer.length / 1048576).toFixed(2)} MB (${stats.records} records, ${taggedCount}/${ways.length} ways tagged)`);
  return { buffer, stats };
}

/** Throws when the new limits lose or change too much of the reference's (R32, R41); regs name the must-have roads and places. */
function checkLimits(refBuf, limitsBuf, what, regs) {
  const mustHave = regs.flatMap((r) => r.mustHave || []);
  const places = regs.flatMap((r) => r.landmarks || []);
  const { points, lost, changed, examples, changedExamples, faults } = limitFaults(refBuf, limitsBuf, { mustHave, places });
  const share = (n) => (points ? (100 * n) / points : 0).toFixed(2);
  console.log(`  Limit check against ${what}: ${lost} of ${points} points lost their limit (${share(lost)}%), ${changed} changed (${share(changed)}%)`);
  if (faults.length) {
    throw new RegionError('check', `${faults.join('; ')} (against ${what})`, { examples: examples.length ? examples : changedExamples });
  }
}

/** The published pack's limits.bin. One that cannot be read holds the region back, or counts as none if accepted (R51). */
function publishedLimits(zip, id, accepted) {
  try {
    const limits = execFileSync('unzip', ['-p', zip, 'limits.bin'], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
    countByCountry(limits); // throws on a damaged file
    return limits;
  } catch (e) {
    if (accepted.includes(id)) return null;
    throw new RegionError('reference', `the published ${id}.zip cannot be read (${String(e.message).split('\n')[0]}); to build without comparing with it, run again with accept: ${id}`);
  }
}

async function buildRegion(reg, distDir, refDir, { accepted, fallbacks }) {
  const osmDir = path.join(cacheDir, 'osm-' + reg.id);
  const selFile = path.join(osmDir, 'sel.opl');
  const extractFailure = failureFile(cacheDir, reg.id);
  if (fs.existsSync(extractFailure)) {
    const { type, message } = JSON.parse(fs.readFileSync(extractFailure, 'utf8'));
    throw new RegionError(type, message);
  }
  if (!fs.existsSync(selFile)) {
    throw new Error(`Missing ${selFile}. Run: bash tools/maps/fetch-extract.sh ${reg.id}`);
  }
  const osmDateStr = fs.readFileSync(path.join(osmDir, 'osm-date.txt'), 'utf8').trim();
  const osmDate = dateNumber(osmDateStr);
  console.log(`\n=== Building pack: ${reg.id} (${reg.name}, OSM ${osmDateStr}) ===`);

  // Border lines for the drawn background only: maritime pieces are left out so no border is drawn across the sea. The test of
  // which roads are in Singapore uses the whole border (outline.mjs).
  const borderLines = [];
  for await (const e of readOpl(path.join(osmDir, 'boundary.opl'))) {
    if (e.type === 'way' && e.tags.natural !== 'coastline' && e.tags.maritime !== 'yes') {
      const pts = (e.geometry || []).filter(Boolean).map((g) => [g.lat, g.lon]);
      if (pts.length > 1) borderLines.push(pts);
    }
  }
  const refZip = refDir && path.join(refDir, reg.id + '.zip');
  const refBuf = refZip && fs.existsSync(refZip) ? publishedLimits(refZip, reg.id, accepted) : null;
  // Singapore roads in a pack (its own, or those in Peninsular Malaysia's box, R4) are not Malaysian
  let outline = null;
  if (reg.sgOutline) {
    try {
      outline = await sgOutline(path.join(osmDir, 'sg-outline.opl'), { refBuf });
    } catch (e) {
      throw new RegionError('outline', e.message);
    }
    if (outline.step > 1) fallbacks.set(reg.id, outline);
  }

  const ways = [];
  const { camNodes, placeNodes, airports } = await readSelection(selFile, (w) => {
    const c = outline && centerOf(w.geometry);
    w.my = !(c && outline.contains(c.lat, c.lon));
    ways.push(w);
  });

  // 1. Speed limits (limits.bin v4)
  const zones = reg.schoolZones === 'sg-lta' ? await ensureSgZones() : [];
  const keepUntagged = reg.defaultLimit50 ? UNTAGGED_MY_CLASSES : EXPANDED_UNTAGGED_CLASSES;
  const { buffer: limitsBuf, stats } = encodeRoads(ways, osmDate, zones, keepUntagged);
  if (accepted.includes(reg.id)) {
    reportAccepted(reg.id);
  } else if (refBuf) {
    checkLimits(refBuf, limitsBuf, 'the last published pack', [reg]);
  } else {
    console.log(`  Limit check SKIPPED: no reference pack for ${reg.id}`);
  }

  // 2. Speed cameras (cameras.bin v2)
  const { buffer: camsBuf, cameras: mergedCams } = await buildCameras(camNodes, ways, (reg.cameraSources || []).includes('sg-lta'), osmDate);
  let home = {};
  if (outline) {
    const inSg = reg.iso.includes('SG');
    home = {
      homeRoadCount: countByCountry(limitsBuf)[inSg ? 'sg' : 'my'],
      homeCameraCount: mergedCams.filter((c) => outline.contains(c.lat, c.lon) === inSg).length,
    };
  }

  // 3. Map background (mapbg.bin v1)
  const coastLines = [];
  for await (const e of readOpl(path.join(osmDir, 'coast.opl'))) {
    if (e.type === 'way') {
      const pts = (e.geometry || []).filter(Boolean).map((g) => [g.lat, g.lon]);
      if (pts.length > 1) coastLines.push(pts);
    }
  }
  const chains = joinChains(coastLines);
  const simple = (rs, tol) => rs.map((r) => (String(r[0]) === String(r[r.length - 1]) ? simplifyRing(r, tol) : simplify(r, tol)));
  const bgNames = [
    ...placeNodes.filter((e) => shownName(e.tags)).map((e) => ({ kind: e.tags.place === 'city' ? 1 : 2, lat: e.lat, lon: e.lon, name: shownName(e.tags) })),
    ...airports.filter((e) => shownName(e.tags)).map((e) => ({ kind: 3, lat: e.lat, lon: e.lon, name: shownName(e.tags) })),
  ];
  const bgBoxObj = toBoxObj(reg.bgBox);
  const fineBoxObj = toBoxObj(reg.fineBox);
  const land = landRings(chains, bgBoxObj);
  let coarse = 300;
  let bgBuf;
  for (;;) {
    bgBuf = encodeBackground([
      { kind: 1, tier: 0, rings: simple(land.rings, coarse).filter((r) => r.length >= 4) },
      { kind: 1, tier: 1, rings: landRings(simple(chains, 15), fineBoxObj).rings },
      { kind: 2, tier: 0, rings: simple(borderLines, coarse).filter((r) => r.length >= 2) },
      { kind: 2, tier: 1, rings: clipLines(simple(borderLines, 15), fineBoxObj) },
    ], bgNames);
    if (bgBuf.length <= 290000 || coarse >= 1500) break;
    coarse += 200;
  }
  console.log(`  mapbg.bin: ${(bgBuf.length / 1024).toFixed(1)} KB (coarse ${coarse} m, ${bgNames.length} places)`);

  // 4. Write pack staging folder + pack.json + <id>.zip
  const stageDir = path.join(distDir, '.stage-' + reg.id);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  fs.writeFileSync(path.join(stageDir, 'limits.bin'), limitsBuf);
  fs.writeFileSync(path.join(stageDir, 'cameras.bin'), camsBuf);
  fs.writeFileSync(path.join(stageDir, 'mapbg.bin'), bgBuf);

  const packMeta = {
    schemaVersion: cfg.schemaVersion,
    id: reg.id,
    name: reg.name,
    country: reg.country,
    dataDate: osmDate,
    limitsFormat: 4,
    camerasFormat: 2,
    bgFormat: 1,
    roadCount: stats.records,
    cameraCount: mergedCams.length,
    ...home,
    coreBounds: reg.coreBounds,
    bounds: reg.bounds,
    coarseBox: reg.bgBox,
    fineBox: reg.fineBox,
    credits: reg.credits,
    landmarks: reg.landmarks || [],
  };
  const packJsonBuf = Buffer.from(JSON.stringify(packMeta, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(stageDir, 'pack.json'), packJsonBuf);

  const zipPath = path.join(distDir, `${reg.id}.zip`);
  fs.rmSync(zipPath, { force: true });
  execFileSync('zip', ['-j', '-9', zipPath,
    path.join(stageDir, 'pack.json'),
    path.join(stageDir, 'limits.bin'),
    path.join(stageDir, 'cameras.bin'),
    path.join(stageDir, 'mapbg.bin'),
  ], { stdio: 'pipe' });
  fs.rmSync(stageDir, { recursive: true, force: true });

  const downloadBytes = fs.statSync(zipPath).size;
  const installedBytes = limitsBuf.length + camsBuf.length + bgBuf.length + packJsonBuf.length;
  const sha256 = sha256File(zipPath);
  console.log(`  ${reg.id}.zip: ${(downloadBytes / 1048576).toFixed(2)} MB compressed, ${(installedBytes / 1048576).toFixed(2)} MB installed, sha256 ${sha256.slice(0, 12)}...`);

  return {
    id: reg.id,
    name: reg.name,
    country: reg.country,
    dataDate: osmDate,
    limitsFormat: 4,
    camerasFormat: 2,
    bgFormat: 1,
    roadCount: stats.records,
    cameraCount: mergedCams.length,
    ...home,
    downloadBytes,
    installedBytes,
    sha256,
    url: `${cfg.releaseBaseUrl}/${reg.id}.zip`,
    coreBounds: reg.coreBounds,
    bounds: reg.bounds,
    credits: reg.credits,
  };
}

function entryFromExistingZip(reg, distDir) {
  const zipPath = path.join(distDir, reg.id + '.zip');
  if (!fs.existsSync(zipPath)) return null;
  const packJson = JSON.parse(execFileSync('unzip', ['-p', zipPath, 'pack.json'], { encoding: 'utf8' }));
  const listing = execFileSync('unzip', ['-l', zipPath], { encoding: 'utf8' });
  let installedBytes = 0;
  for (const line of listing.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(limits\.bin|cameras\.bin|mapbg\.bin|pack\.json)\s*$/);
    if (m) installedBytes += Number(m[1]);
  }
  const downloadBytes = fs.statSync(zipPath).size;
  const sha256 = sha256File(zipPath);
  return {
    id: packJson.id,
    name: packJson.name,
    country: packJson.country,
    dataDate: packJson.dataDate,
    limitsFormat: packJson.limitsFormat,
    camerasFormat: packJson.camerasFormat,
    bgFormat: packJson.bgFormat,
    roadCount: packJson.roadCount,
    cameraCount: packJson.cameraCount,
    ...(packJson.homeRoadCount !== undefined && { homeRoadCount: packJson.homeRoadCount, homeCameraCount: packJson.homeCameraCount }),
    downloadBytes,
    installedBytes,
    sha256,
    url: `${cfg.releaseBaseUrl}/${reg.id}.zip`,
    coreBounds: packJson.coreBounds || reg.coreBounds,
    bounds: packJson.bounds || reg.bounds,
    credits: packJson.credits || reg.credits,
  };
}

function writeManifest(distDir, existing) {
  const ordered = [];
  for (const r of cfg.regions) if (existing.has(r.id)) ordered.push(existing.get(r.id));
  const manifest = {
    schemaVersion: cfg.schemaVersion,
    generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    packs: ordered,
  };
  const manifestPath = path.join(distDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return { manifestPath, count: ordered.length };
}

const rawDir = path.resolve(here, '..', '..', 'app', 'res', 'raw');

/**
 * The map inside the APK: Singapore and Peninsular Malaysia, each way once, from the two regions' extracts, by the packs' rule
 * (R40): Singapore by outline, every other way of the Peninsular box is Malaysian, wherever its centre lies. mapbg.bin is left
 * as it is: these extracts have no Indonesian or far Thai places and coast, which today's has.
 */
async function buildBundle(outDir, refFile) {
  const my = cfg.regions.find((r) => r.id === 'my-peninsular');
  const sg = cfg.regions.find((r) => r.id === 'sg');
  const myDir = path.join(cacheDir, 'osm-' + my.id);
  const sgDir = path.join(cacheDir, 'osm-' + sg.id);
  const dateStr = fs.readFileSync(path.join(myDir, 'osm-date.txt'), 'utf8').trim();
  const osmDate = dateNumber(dateStr);
  console.log(`\n=== Building the bundled map (OSM ${dateStr}) ===`);
  const refBuf = refFile && fs.existsSync(refFile) ? fs.readFileSync(refFile) : null;
  const outline = await sgOutline(path.join(myDir, 'sg-outline.opl'), { refBuf });
  const inSg = (p) => outline.contains(p.lat, p.lon);
  const [south, west, north, east] = my.bounds;
  const inBox = (p) => p.lat >= south && p.lat <= north && p.lon >= west && p.lon <= east;

  const ways = [];
  const seenWays = new Set();
  const cams = new Map();
  for (const dir of [myDir, sgDir]) {
    // The Peninsular extract is its box already; of Singapore's only what lies in Singapore or in that box is taken
    const taken = (p) => dir === myDir || inSg(p) || inBox(p);
    const { camNodes } = await readSelection(path.join(dir, 'sel.opl'), (w) => {
      const c = !seenWays.has(w.id) && centerOf(w.geometry);
      if (!c || !taken(c)) return;
      const sgWay = inSg(c);
      seenWays.add(w.id);
      w.my = !sgWay;
      ways.push(w);
    });
    for (const n of camNodes) {
      const p = n.center || n;
      if (taken(p)) cams.set(n.type + n.id, n);
    }
  }
  const zones = await ensureSgZones();
  const { buffer: limitsBuf, stats } = encodeRoads(ways, osmDate, zones, EXPANDED_UNTAGGED_CLASSES);
  if (refBuf) checkLimits(refBuf, limitsBuf, refFile, [sg, my]);
  else console.log('  Limit check SKIPPED: no reference limits.bin');
  const { buffer: camsBuf, cameras } = await buildCameras([...cams.values()], ways, true, osmDate);

  const roads = countByCountry(limitsBuf);
  const sgCameras = cameras.filter((c) => outline.contains(c.lat, c.lon)).length;
  const part = (reg, roadCount, cameraCount) => ({ id: reg.id, name: reg.name, dataDate: osmDate, roadCount, cameraCount });
  const bundled = { schemaVersion: 1, parts: [part(sg, roads.sg, sgCameras), part(my, roads.my, cameras.length - sgCameras)] };
  if (roads.sg + roads.my !== stats.records) throw new Error('road counts do not add up');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'limits.bin'), limitsBuf);
  fs.writeFileSync(path.join(outDir, 'sg_cameras.bin'), camsBuf);
  fs.writeFileSync(path.join(outDir, 'bundled_maps.json'), JSON.stringify(bundled) + '\n');
  console.log(`  bundled_maps.json: ${JSON.stringify(bundled.parts)}`);
  console.log(`Wrote ${outDir}. mapbg.bin was not changed (see tools/maps/README.md).`);
}

const readManifest = (dir) => {
  try {
    return new Map((JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).packs || []).map((p) => [p.id, p]));
  } catch {
    return new Map();
  }
};

/** The published entries. A folder that cannot vouch for them stops the build: a manifest without them would drop regions. */
function readPublished(refDir) {
  const file = path.join(refDir, 'manifest.json');
  if (!fs.existsSync(refDir) || (!fs.existsSync(file) && fs.readdirSync(refDir).some((f) => f.endsWith('.zip')))) {
    throw new Error(`No published manifest in ${refDir}. Run: bash tools/maps/fetch-published.sh`);
  }
  if (!fs.existsSync(file)) return new Map(); // nothing published yet
  return new Map(JSON.parse(fs.readFileSync(file, 'utf8')).packs.map((p) => [p.id, p]));
}

async function main() {
  if (process.argv.includes('--bundle')) {
    const out = path.resolve(arg('--out', rawDir));
    await buildBundle(out, path.resolve(arg('--reference', out), 'limits.bin'));
    return;
  }
  const distDir = path.resolve(arg('--out', path.join(here, 'dist')));
  const refArg = arg('--reference', '');
  const refDir = refArg ? path.resolve(refArg) : null;
  if (refDir === distDir) throw new Error('--reference must not be the output folder');
  fs.mkdirSync(distDir, { recursive: true });
  const heldFile = path.join(distDir, 'held.json');
  fs.rmSync(heldFile, { force: true });
  const want = checkIds(posArgs());
  const regs = want.length ? cfg.regions.filter((r) => want.includes(r.id)) : cfg.regions;

  // With --reference every region this run does not build keeps its published entry (R42): nothing older from this folder is
  // offered. Without it, this folder's manifest.json (backfilled from any already-built <id>.zip in it)
  const manifestPath = path.join(distDir, 'manifest.json');
  const existing = refDir ? readPublished(refDir) : readManifest(distDir);
  const published = refDir ? new Map(existing) : new Map();
  for (const r of cfg.regions) {
    if (!refDir && !existing.has(r.id) && !regs.some((x) => x.id === r.id)) {
      const recovered = entryFromExistingZip(r, distDir);
      if (recovered) existing.set(r.id, recovered);
    }
  }

  const accepted = acceptedIds(arg('--accept', ''));
  const fallbacks = new Map();
  const held = [];
  const built = new Set();
  for (const reg of regs) {
    try {
      const entry = await buildRegion(reg, distDir, refDir, { accepted, fallbacks });
      existing.set(entry.id, entry);
      built.add(entry.id);
      // only now: a region held back after its outline has one state, not published (R49)
      const fallback = fallbacks.get(reg.id);
      if (fallback) reportFallback(reg.id, fallback.step, fallback.faults);
    } catch (e) {
      console.error(`  HELD BACK ${reg.id}: ${e.message || e}`);
      held.push({ id: reg.id, type: e.type || 'other', message: String(e.message || e), examples: e.examples });
      // The published entry and zip stay; a zip of this run or an older one must not be uploaded in its place
      if (refDir) {
        if (published.has(reg.id)) existing.set(reg.id, published.get(reg.id));
        else existing.delete(reg.id);
        fs.rmSync(path.join(distDir, reg.id + '.zip'), { force: true });
      }
      held[held.length - 1].publishedKept = published.has(reg.id);
      fs.rmSync(path.join(distDir, '.stage-' + reg.id), { recursive: true, force: true });
    }
    writeManifest(distDir, existing);
  }

  const { count } = writeManifest(distDir, existing);
  // kept: published entries this run did not build; publish-maps.sh uploads nothing for them
  const kept = [...existing.values()].filter((p) => !built.has(p.id) && published.get(p.id)?.sha256 === p.sha256).map((p) => p.id);
  fs.writeFileSync(heldFile, JSON.stringify({ held, kept }, null, 2) + '\n');
  console.log(`\nWrote ${manifestPath} (${count} pack(s))`);
  if (held.length) {
    console.error(`FAILED: ${held.length} region(s) held back, ${regs.length - held.length} built.`);
    reportFailed(held.map((h) => ({ ...h, publishedKept: refDir ? h.publishedKept : undefined })));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
