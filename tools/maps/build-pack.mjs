// Unified regional map pack builder for Zker Hub Link (Phase 1).
// Reads OPL extracts produced by tools/maps/fetch-extract.sh (Geofabrik + osmium-tool), encodes limits.bin (v4),
// cameras.bin (v2), mapbg.bin (v1), and pack.json into tools/maps/dist/<id>.zip + manifest.json.
// Usage:
//   node --max-old-space-size=8192 tools/maps/build-pack.mjs [region-id ...]
//   node --max-old-space-size=8192 tools/maps/build-pack.mjs --out /path/to/dist [region-id ...]
// Data: (c) OpenStreetMap contributors, ODbL; Singapore parts also data.gov.sg / LTA & SPF (Singapore Open Data Licence 1.0).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encode as encodeLimits, parseZones, parseMaxspeed, HIGHWAYS, SERVICE_CLASSES, UNTAGGED_MY_CLASSES } from '../osm-limits/osm-limits.mjs';
import {
  parseSpeedCsv, parseMobileGeoJson, parseOsm, merge as mergeCams, countByKind,
  encode as encodeCams, dateNumber, SPEED_DATASET, MOBILE_DATASET,
} from '../speed-cameras/cameras.mjs';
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

function posArgs() {
  const out = [];
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i].startsWith('--')) { i++; continue; }
    out.push(process.argv[i]);
  }
  return out;
}

const unesc = (s) => s.replace(/%([0-9a-fA-F]+)%/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
function tagsOf(v) {
  const t = {};
  if (!v) return t;
  for (const kv of v.split(',')) {
    const i = kv.indexOf('=');
    if (i > 0) t[unesc(kv.slice(0, i))] = unesc(kv.slice(i + 1));
  }
  return t;
}

async function* readOpl(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const f = line.split(' ');
    const e = { type: { n: 'node', w: 'way', r: 'relation' }[f[0][0]], id: Number(f[0].slice(1)), tags: {} };
    for (const x of f.slice(1)) {
      const k = x[0];
      const v = x.slice(1);
      if (k === 'T') e.tags = tagsOf(v);
      else if (k === 'x') e.lon = v ? Number(v) : NaN;
      else if (k === 'y') e.lat = v ? Number(v) : NaN;
      else if (k === 'N' && e.type === 'way') {
        e.nodes = [];
        e.geometry = [];
        for (const n of v ? v.split(',') : []) {
          const m = /^n(\d+)(?:x([-\d.]*)y([-\d.]*))?$/.exec(n);
          if (!m) continue;
          e.nodes.push(Number(m[1]));
          e.geometry.push(m[2] && m[3] ? { lat: Number(m[3]), lon: Number(m[2]) } : null);
        }
      }
    }
    yield e;
  }
}

const centerOf = (g) => {
  const p = (g || []).filter(Boolean);
  return p.length ? { lat: p.reduce((s, q) => s + q.lat, 0) / p.length, lon: p.reduce((s, q) => s + q.lon, 0) / p.length } : null;
};

const toBoxObj = ([south, west, north, east]) => ({ south, west, north, east });

/** Ray-casting point-in-polygon check for [lat, lon] rings to separate SG vs MY ways in the border buffer. */
function inRing(ring, lat, lon) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const yi = ring[i][0], xi = ring[i][1];
    const yj = ring[j][0], xj = ring[j][1];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function inAnyRing(rings, lat, lon) {
  for (const r of rings) if (inRing(r, lat, lon)) return true;
  return false;
}

async function fetchJson(url) {
  const delays = [5000, 10000, 15000, 20000, 30000];
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < delays.length) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : delays[attempt];
      console.log(`  HTTP ${res.status} from ${url.split('?')[0]}; retrying in ${Math.round(waitMs / 1000)}s...`);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    throw new Error(`${url.split('?')[0]} answered ${res.status}`);
  }
}

async function ensureDataGov(id, file) {
  if (fs.existsSync(file) && fs.existsSync(file + '.meta.json')) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  console.log(`  Downloading data.gov.sg ${id}...`);
  const poll = await fetchJson(`https://api-open.data.gov.sg/v1/public/api/datasets/${id}/poll-download`);
  const res = await fetch(poll.data.url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`${id} answered ${res.status}`);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const meta = await fetchJson(`https://api-production.data.gov.sg/v2/public/api/datasets/${id}/metadata`);
  fs.writeFileSync(file + '.meta.json', JSON.stringify({ lastUpdatedAt: meta.data.lastUpdatedAt }));
}

async function ensureSgZones() {
  const file = path.join(here, '..', 'osm-limits', '.cache', 'lta-school-zone.geojson');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    console.log('  Downloading LTA School Zone GeoJSON...');
    const poll = await fetchJson(`https://api-open.data.gov.sg/v1/public/api/datasets/${LTA_ZONES_DATASET}/poll-download`);
    const res = await fetch(poll.data.url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) throw new Error(`LTA zones answered ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return parseZones(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

async function buildRegion(reg, distDir) {
  const osmDir = path.join(cacheDir, 'osm-' + reg.id);
  const selFile = path.join(osmDir, 'sel.opl');
  if (!fs.existsSync(selFile)) {
    throw new Error(`Missing ${selFile}. Run: bash tools/maps/fetch-extract.sh ${reg.id}`);
  }
  const osmDateStr = fs.readFileSync(path.join(osmDir, 'osm-date.txt'), 'utf8').trim();
  const osmDate = dateNumber(osmDateStr);
  console.log(`\n=== Building pack: ${reg.id} (${reg.name}, OSM ${osmDateStr}) ===`);

  // Read boundary rings (for SG border buffer classification and mapbg borders)
  const borderLines = [];
  for await (const e of readOpl(path.join(osmDir, 'boundary.opl'))) {
    if (e.type === 'way' && e.tags.natural !== 'coastline' && e.tags.maritime !== 'yes') {
      const pts = (e.geometry || []).filter(Boolean).map((g) => [g.lat, g.lon]);
      if (pts.length > 1) borderLines.push(pts);
    }
  }
  const sgPolyRings = reg.defaultLimit50 ? joinChains(borderLines).filter((r) => r.length >= 4) : [];

  const classes = HIGHWAYS.filter((h) => !SERVICE_CLASSES.includes(h));
  const ways = [];
  const camNodes = [];
  const placeNodes = [];
  const airports = [];

  for await (const e of readOpl(selFile)) {
    const t = e.tags;
    if (t.highway === 'speed_camera') {
      if (e.type === 'node' && Number.isFinite(e.lat)) camNodes.push({ type: 'node', id: e.id, lat: e.lat, lon: e.lon, tags: t });
      else if (e.type === 'way' && centerOf(e.geometry)) camNodes.push({ type: 'way', id: e.id, center: centerOf(e.geometry), tags: t });
    }
    if (e.type === 'way' && classes.includes(t.highway)) {
      let isMy = !reg.defaultLimit50;
      if (reg.defaultLimit50 && sgPolyRings.length) {
        // Inside Singapore pack's 3 km overlap buffer: only ways inside SG get default 50; Johor ways get my: true
        const c = centerOf(e.geometry);
        if (c && !inAnyRing(sgPolyRings, c.lat, c.lon)) isMy = true;
      }
      ways.push({ id: e.id, tags: t, geometry: e.geometry, nodes: e.nodes, my: isMy });
    }
    if (e.type === 'node' && (t.place === 'city' || t.place === 'town') && Number.isFinite(e.lat)) placeNodes.push(e);
    if (t.aeroway === 'aerodrome' && t.iata) {
      const c = e.type === 'node' ? (Number.isFinite(e.lat) ? { lat: e.lat, lon: e.lon } : null) : centerOf(e.geometry);
      if (c) airports.push({ tags: t, ...c });
    }
  }

  // 1. Speed limits (limits.bin v4)
  const zones = reg.schoolZones === 'sg-lta' ? await ensureSgZones() : [];
  const keepUntagged = reg.defaultLimit50 ? UNTAGGED_MY_CLASSES : EXPANDED_UNTAGGED_CLASSES;
  const { buffer: limitsBuf, stats } = encodeLimits(ways, osmDate, zones, {
    keepAllClasses: keepUntagged,
    untaggedStretches: true,
  });
  const taggedCount = ways.filter((w) => parseMaxspeed(w.tags.maxspeed)).length;
  console.log(`  limits.bin: ${(limitsBuf.length / 1048576).toFixed(2)} MB (${stats.records} records, ${taggedCount}/${ways.length} ways tagged)`);

  // 2. Speed cameras (cameras.bin v2)
  const camIds = new Set(camNodes.filter((c) => c.type === 'node').map((c) => c.id));
  const parents = ways
    .filter((w) => w.nodes && w.nodes.some((n) => camIds.has(n)))
    .map((w) => ({ type: 'way', id: w.id, tags: w.tags, nodes: w.nodes, geometry: w.geometry }));
  let allCams = parseOsm({ elements: [...camNodes, ...parents] });
  let speedDate = 0;
  let mobileDate = 0;
  if ((reg.cameraSources || []).includes('sg-lta')) {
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
  const mergedCams = mergeCams(allCams);
  const camsBuf = encodeCams(mergedCams, {
    build: dateNumber(new Date().toISOString()),
    speed: speedDate,
    mobile: mobileDate,
    osm: osmDate,
  });
  console.log(`  cameras.bin: ${(camsBuf.length / 1024).toFixed(1)} KB (${mergedCams.length} cameras: ${JSON.stringify(countByKind(mergedCams))})`);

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

async function main() {
  const distDir = path.resolve(arg('--out', path.join(here, 'dist')));
  fs.mkdirSync(distDir, { recursive: true });
  const want = posArgs();
  const regs = want.length ? cfg.regions.filter((r) => want.includes(r.id)) : cfg.regions;
  if (!regs.length) throw new Error('No matching region IDs in regions.json');

  // Preserve existing entries in manifest.json (and backfill from any already-built <id>.zip in dist/)
  const manifestPath = path.join(distDir, 'manifest.json');
  const existing = new Map();
  if (fs.existsSync(manifestPath)) {
    try {
      const old = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      for (const p of old.packs || []) existing.set(p.id, p);
    } catch { /* rewrite fresh */ }
  }
  for (const r of cfg.regions) {
    if (!existing.has(r.id) && !regs.some((x) => x.id === r.id)) {
      const recovered = entryFromExistingZip(r, distDir);
      if (recovered) existing.set(r.id, recovered);
    }
  }

  for (const reg of regs) {
    const entry = await buildRegion(reg, distDir);
    existing.set(entry.id, entry);
    writeManifest(distDir, existing);
  }

  const { count } = writeManifest(distDir, existing);
  console.log(`\nWrote ${manifestPath} (${count} pack(s))`);
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
