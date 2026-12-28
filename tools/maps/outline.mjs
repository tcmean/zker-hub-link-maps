// Country outlines from OSM admin relations, with the fallbacks for the Singapore outline (DECISIONS R31, R33) and the OPL
// reader build-pack.mjs shares. The kept outlines of the countries the camera rules need (more-regions N18) go the same way.
// The monthly build never writes a file in tools/maps/outlines/; these commands do, on request:
//   node tools/maps/outline.mjs --refresh tools/maps/.cache/osm-sg/sg-outline.opl <OSM date>
//   node tools/maps/outline.mjs --keep <code> <countries.opl> <OSM date>     the file must already hold its control points
// Data: (c) OpenStreetMap contributors, ODbL.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { joinChains, simplifyRing } from '../osm-limits/build-background.mjs';
import { eachRecord } from './compare.mjs';

export const KEPT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'outlines', 'sg.json');
/** Gaps up to this wide are joined in a relation that does not close by itself (step 2). */
export const MAX_GAP_M = 500;
/** An outline passes when its area is within this share of the kept one's ... */
export const AREA_TOLERANCE = 0.05;
/** ... and at least this share of the kept control points is on the right side of it. */
export const CONTROL_SHARE = 0.98;
/** At most this share of the reference's roads may change country with an outline (R44). */
export const MAX_CHANGED_COUNTRY = 0.002;
/** The countries with a kept outline besides Singapore (more-regions N18). */
export const KEPT_CODES = ['AE', 'BE', 'DK', 'MY', 'NL', 'SE'];
export const keptPath = (code) => path.join(path.dirname(KEPT_FILE), `${code.toLowerCase()}.json`);
/** [south, west, north, east] of a country with parts overseas: a piece of its border wholly outside is left out (N18.4). */
const HOME = { NL: [49, 1, 57, 9] };
/** A kept outline is simplified to this: under the 10 m within which a camera counts as on the border. */
const KEPT_SIMPLIFY_M = 5;

const M_PER_DEG = 111195;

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

export async function* readOpl(file) {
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
      else if (k === 'M' && e.type === 'relation') {
        e.members = [];
        for (const m of v ? v.split(',') : []) {
          const p = /^([nwr])(\d+)@(.*)$/.exec(m);
          if (p) e.members.push({ type: p[1], ref: Number(p[2]), role: unesc(p[3]) });
        }
      } else if (k === 'N' && e.type === 'way') {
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

/** The border ways ([lat, lon] points) of each relation whose tag is one of the values: Map value -> ways. */
export async function relationWays(oplFile, tag, values) {
  const ways = new Map();
  const out = new Map();
  for await (const e of readOpl(oplFile)) {
    if (e.type === 'way') {
      const pts = (e.geometry || []).filter(Boolean).map((g) => [g.lat, g.lon]);
      if (pts.length > 1) ways.set(e.id, pts);
    } else if (e.type === 'relation' && values.includes(e.tags[tag]) && e.tags.boundary === 'administrative') {
      // Every border piece counts, maritime ones too: most of Singapore's border is at sea
      out.set(e.tags[tag], (e.members || []).filter((m) => m.type === 'w' && ['outer', 'inner', ''].includes(m.role)).map((m) => m.ref));
    }
  }
  for (const [value, refs] of out) out.set(value, refs.map((r) => ways.get(r)).filter(Boolean));
  return out;
}

const isClosed = (c) => c.length >= 4 && c[0][0] === c[c.length - 1][0] && c[0][1] === c[c.length - 1][1];

const gapM = (a, b) => Math.hypot((b[0] - a[0]) * M_PER_DEG, (b[1] - a[1]) * M_PER_DEG * Math.cos((a[0] * Math.PI) / 180));

/** Joins the loose ends of open chains, nearest pair first, while a pair is at most maxM apart. */
export function joinGaps(chains, maxM = MAX_GAP_M) {
  const done = chains.filter(isClosed);
  const open = chains.filter((c) => !isClosed(c)).map((c) => c.slice());
  for (;;) {
    let best = null;
    for (let i = 0; i < open.length; i++) {
      for (let j = i; j < open.length; j++) {
        for (const a of [0, 1]) {
          for (const b of [0, 1]) {
            if (i === j && !(a === 0 && b === 1)) continue;
            const d = gapM(open[i][a ? open[i].length - 1 : 0], open[j][b ? open[j].length - 1 : 0]);
            if (d <= maxM && (!best || d < best.d)) best = { d, i, j, a, b };
          }
        }
      }
    }
    if (!best) return done.concat(open);
    const { i, j, a, b } = best;
    if (i === j) {
      done.push([...open[i], open[i][0]]);
      open.splice(i, 1);
    } else {
      const head = a ? open[i] : open[i].slice().reverse(); // ends at the gap
      const tail = b ? open[j].slice().reverse() : open[j]; // starts at the gap
      open[i] = head.concat(tail);
      open.splice(j, 1);
      if (isClosed(open[i])) done.push(...open.splice(i, 1));
    }
  }
}

const boxes = new WeakMap();
function boxOf(ring) {
  let b = boxes.get(ring);
  if (!b) {
    b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [la, lo] of ring) {
      b[0] = Math.min(b[0], la); b[1] = Math.min(b[1], lo); b[2] = Math.max(b[2], la); b[3] = Math.max(b[3], lo);
    }
    boxes.set(ring, b);
  }
  return b;
}

/** Edges of a ring by latitude band, so a test reads only the few that can cross its ray. */
const BAND = 0.02;
const bands = new WeakMap();
function edgesAt(ring, lat) {
  let m = bands.get(ring);
  if (!m) {
    m = new Map();
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const lo = Math.floor(Math.min(ring[i][0], ring[j][0]) / BAND);
      const hi = Math.floor(Math.max(ring[i][0], ring[j][0]) / BAND);
      for (let k = lo; k <= hi; k++) {
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(i, j);
      }
    }
    bands.set(ring, m);
  }
  return m.get(Math.floor(lat / BAND)) || [];
}

function inRing(ring, lat, lon) {
  const box = boxOf(ring);
  if (lat < box[0] || lat > box[2] || lon < box[1] || lon > box[3]) return false;
  let inside = false;
  const edges = edgesAt(ring, lat);
  for (let e = 0; e < edges.length; e += 2) {
    const [yi, xi] = ring[edges[e]];
    const [yj, xj] = ring[edges[e + 1]];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** A point is inside when an odd number of rings hold it, so a ring within a ring is a hole. */
export function containsPoint(rings, lat, lon) {
  let n = 0;
  for (const r of rings) if (inRing(r, lat, lon)) n++;
  return n % 2 === 1;
}

/** Area in km2 of closed rings, holes taken off. */
export function areaKm2(rings) {
  let total = 0;
  for (const ring of rings) {
    const k = Math.cos((ring[0][0] * Math.PI) / 180);
    let a = 0;
    for (let i = 1; i < ring.length; i++) a += ring[i - 1][1] * ring[i][0] - ring[i][1] * ring[i - 1][0];
    const hole = rings.filter((o) => o !== ring && inRing(o, ring[0][0], ring[0][1])).length % 2 === 1;
    total += (hole ? -1 : 1) * Math.abs(a / 2) * k * (M_PER_DEG / 1000) ** 2;
  }
  return total;
}

/** Why the rings are not good enough, or null. */
export function outlineFault(rings, kept) {
  if (!rings.length) return 'no border pieces';
  const open = rings.filter((r) => !isClosed(r)).length;
  if (open) return `${open} ring(s) are open`;
  const area = areaKm2(rings);
  if (Math.abs(area - kept.areaKm2) > AREA_TOLERANCE * kept.areaKm2) return `area ${area.toFixed(0)} km2, the kept outline has ${kept.areaKm2.toFixed(0)}`;
  const right = kept.control.filter(([, lat, lon, inside]) => containsPoint(rings, lat, lon) === inside).length;
  if (right < CONTROL_SHARE * kept.control.length) return `only ${right} of ${kept.control.length} control points are on the right side`;
  return null;
}

/** The middle of every road of a limits file and whether it is marked Malaysian. */
function countryMarks(limitsBuf) {
  const marks = [];
  eachRecord(limitsBuf, (limit, my, nodes) => {
    const [a, b] = [nodes[(nodes.length - 1) >> 1], nodes[nodes.length >> 1]];
    marks.push([(a[0] + b[0]) / 2e6, (a[1] + b[1]) / 2e6, my]);
  });
  return marks;
}

const changedShare = (marks, rings) =>
  marks.reduce((n, [lat, lon, my]) => n + (containsPoint(rings, lat, lon) === my), 0) / Math.max(1, marks.length);

/**
 * What the outlines are compared with besides the kept points (R44): the country marks of the reference limits. A reference
 * whose marks disagree with the kept outline (a pack from before the outline) cannot judge: the kept outline's marks are used.
 */
function referenceMarks(refBuf, kept, log) {
  const marks = countryMarks(refBuf);
  const off = changedShare(marks, kept.rings || []);
  if (off <= MAX_CHANGED_COUNTRY) return marks;
  log(`  The reference marks ${(off * 100).toFixed(1)}% of its roads unlike the kept outline: the kept outline is compared instead`);
  return marks.map(([lat, lon]) => [lat, lon, !containsPoint(kept.rings || [], lat, lon)]);
}

/**
 * The Singapore outline from the first of these that passes the check (R31): the relation in oplFile; the same with gaps of
 * at most 500 m joined; the last good outline kept in the repo. With refBuf, the reference limits, an outline that moves more
 * than 0.2% of their roads to the other country fails too. Returns { step, rings, contains }, or throws.
 */
export async function sgOutline(oplFile, { refBuf = null, keptFile = KEPT_FILE, log = console.log } = {}) {
  let kept;
  try {
    kept = JSON.parse(fs.readFileSync(keptFile, 'utf8'));
    if (!(kept.areaKm2 > 0) || !kept.control?.length) throw new Error('no area or control points');
  } catch (e) {
    throw new Error(`Singapore outline cannot be checked: ${keptFile} is unusable (${e.message})`);
  }
  const found = fs.existsSync(oplFile) ? (await relationWays(oplFile, 'ISO3166-1', ['SG'])).get('SG') || [] : [];
  const chains = found.length ? joinChains(found) : [];
  const tries = [
    ['this run\'s OSM relation', () => chains],
    [`this run's OSM relation with gaps up to ${MAX_GAP_M} m joined`, () => joinGaps(chains)],
    [`the kept outline of ${kept.date}`, () => kept.rings || []],
  ];
  const marks = refBuf && referenceMarks(refBuf, kept, log);
  const faults = [];
  for (let i = 0; i < tries.length; i++) {
    const [name, make] = tries[i];
    const rings = make();
    let fault = outlineFault(rings, kept);
    const share = !fault && marks ? changedShare(marks, rings) : 0;
    if (share > MAX_CHANGED_COUNTRY) fault = `${(share * 100).toFixed(2)}% of the roads change country against the reference`;
    if (!fault) {
      log(`  Singapore outline: step ${i + 1}, ${name} (${rings.length} rings)`);
      return { step: i + 1, faults: faults.join('; '), rings, contains: (lat, lon) => containsPoint(rings, lat, lon) };
    }
    faults.push(`step ${i + 1}: ${fault}`);
    log(`  Singapore outline: step ${i + 1} not used: ${fault}`);
  }
  throw new Error(`no usable Singapore outline (${faults.join('; ')})`);
}

function readKept(file) {
  const kept = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!(kept.areaKm2 > 0) || !kept.control?.length || !kept.rings?.length) throw new Error('no area, control points or rings');
  return kept;
}

/** The border of a country as chains, without the parts overseas. */
async function countryChains(code, oplFile) {
  const found = fs.existsSync(oplFile) ? (await relationWays(oplFile, 'ISO3166-1', [code])).get(code) || [] : [];
  const home = HOME[code];
  const chains = found.length ? joinChains(found) : [];
  return home ? chains.filter((c) => c.some(([la, lo]) => la >= home[0] && lo >= home[1] && la <= home[2] && lo <= home[3])) : chains;
}

const landmarkFault = (rings, landmarks) => {
  const missed = landmarks.filter((l) => !containsPoint(rings, l.lat, l.lon));
  return missed.length ? `does not hold ${missed.map((l) => l.name).join(', ')}` : null;
};

/**
 * A country's outline (N18): this run's relation; the same with gaps up to 500 m joined; the kept outline. The first two must
 * pass the check against the kept one. A country without a kept outline, or whose file cannot be used, has its relation with
 * gaps joined, checked for being closed and holding the landmarks. Returns { rings, step, faults, unusable } (unusable: why
 * a kept file that should be there is not; kept: the rings of a usable kept outline), or throws.
 */
export async function keptOutline(code, oplFile, landmarks = []) {
  const chains = await countryChains(code, oplFile);
  let kept = null;
  let unusable = null;
  if (KEPT_CODES.includes(code)) {
    try {
      kept = readKept(keptPath(code));
    } catch (e) {
      unusable = `outlines/${path.basename(keptPath(code))} cannot be used (${e.code === 'ENOENT' ? 'it is missing' : 'it is damaged'})`;
    }
  }
  if (!kept) {
    const rings = joinGaps(chains);
    const open = !rings.length || !rings.every(isClosed);
    const fault = open ? 'is missing or does not close' : landmarkFault(rings, landmarks);
    if (fault) throw new Error(`the outline of ${code} ${fault}${unusable ? `, and ${unusable}` : ''}`);
    return { rings, step: 1, faults: '', unusable };
  }
  const tries = [() => chains, () => joinGaps(chains), () => kept.rings];
  const faults = [];
  for (let i = 0; i < tries.length; i++) {
    const rings = tries[i]();
    const fault = outlineFault(rings, kept) || landmarkFault(rings, landmarks);
    if (!fault) return { rings, step: i + 1, faults: faults.join('; '), unusable, kept: kept.rings };
    faults.push(`step ${i + 1}: ${fault}`);
  }
  throw new Error(`the outline of ${code} cannot be used (${faults.join('; ')})`);
}

/** Writes a country's kept outline from a relation that closes by itself; the control points in the file stay and must pass. */
async function keep(code, oplFile, date) {
  if (!KEPT_CODES.includes(code)) throw new Error(`no kept outline for ${code}: ${KEPT_CODES.join(', ')} have one`);
  const file = keptPath(code);
  const { control } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!control?.length) throw new Error(`${file} holds no control points`);
  const chains = await countryChains(code, oplFile);
  if (!chains.length || !chains.every(isClosed)) throw new Error('the relation does not close: the kept outline stays');
  const rings = chains.map((r) => simplifyRing(r, KEPT_SIMPLIFY_M));
  const next = { date, areaKm2: Math.round(areaKm2(rings) * 10) / 10, control, rings };
  const wrong = control.filter(([, lat, lon, inside]) => containsPoint(rings, lat, lon) !== inside).map((c) => c[0]);
  if (wrong.length) throw new Error(`control points on the wrong side: ${wrong.join(', ')}: the kept outline stays`);
  writeKept(next, file);
  console.log(`Wrote ${file}: ${rings.length} rings, ${next.areaKm2} km2`);
}

/** Rewrites the kept outline from a relation that closes by itself; the control points stay and must still pass. */
async function refresh(oplFile, date) {
  const kept = JSON.parse(fs.readFileSync(KEPT_FILE, 'utf8'));
  const rings = joinChains((await relationWays(oplFile, 'ISO3166-1', ['SG'])).get('SG') || []);
  if (!rings.length || !rings.every(isClosed)) throw new Error('the relation does not close: the kept outline stays');
  const next = { ...kept, date, areaKm2: Math.round(areaKm2(rings) * 10) / 10, rings };
  const fault = outlineFault(rings, next);
  if (fault) throw new Error(`${fault}: the kept outline stays`);
  writeKept(next);
  console.log(`Wrote ${KEPT_FILE}: ${rings.length} rings, ${next.areaKm2} km2, area was ${kept.areaKm2}`);
}

/** One ring or control point to a line, so a refresh reads as a diff. */
export function writeKept({ control, rings, ...head }, file = KEPT_FILE) {
  const lines = (list) => list.map((x) => '    ' + JSON.stringify(x)).join(',\n');
  const top = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join('\n');
  fs.writeFileSync(file, `{\n${top}\n  "control": [\n${lines(control)}\n  ],\n  "rings": [\n${lines(rings)}\n  ]\n}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [flag, ...args] = process.argv.slice(2);
  const run = flag === '--refresh' && args.length === 2 ? () => refresh(...args) : flag === '--keep' && args.length === 3 ? () => keep(...args) : null;
  if (!run) {
    console.error('Usage: node tools/maps/outline.mjs --refresh <sg-outline.opl> <OSM date> | --keep <code> <countries.opl> <OSM date>');
    process.exit(2);
  }
  run().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
