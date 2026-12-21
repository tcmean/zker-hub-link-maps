// Measures what the map redesign (map-redesign M1) costs in data, from the cached Overpass files; writes nothing in the repo.
//   node --max-old-space-size=10240 tools/osm-limits/measure-map.mjs [--out <json>]
// (a) limits.bin size when every untagged Malaysian motorway, trunk, motorway_link and trunk_link way is kept as a "no limit"
//     record (whole, not just near a tagged road), against the build as it is;
// (b) how many stretches the untagged ways (those Malaysian classes plus every untagged Singapore way) cut into at junctions
//     (a node shared with another way of the build), with length stats per country and class.
// Needs the caches that build.mjs reads. Data: (c) OpenStreetMap contributors, ODbL.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode, parseMaxspeed, SERVICE_CLASSES } from './osm-limits.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MY_CLASSES = ['motorway', 'trunk', 'motorway_link', 'trunk_link'];
const PENINSULAR = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '14', '16'].map((n) => `MY-${n}`);

/** One number per coordinate (1e-7 deg), for counting shared nodes: lat 0-90 and lon 90-110 fit under 2^53. */
export const nodeKey = (g) => Math.round(g.lat * 1e7) * 67108864 + (Math.round(g.lon * 1e7) - 900000000);

export function metres(g, i) {
  const a = g[i], b = g[i + 1];
  return Math.hypot((b.lat - a.lat) * 111195, (b.lon - a.lon) * 111195 * Math.cos((a.lat * Math.PI) / 180));
}

/** Lengths in metres of the stretches a way cuts into at the interior nodes whose key is in junctions. */
export function stretchLengths(geometry, junctions) {
  const out = [];
  let run = 0;
  for (let i = 0; i < geometry.length - 1; i++) {
    run += metres(geometry, i);
    if (i + 1 < geometry.length - 1 && junctions.has(nodeKey(geometry[i + 1]))) { out.push(run); run = 0; }
  }
  if (run > 0) out.push(run);
  return out;
}

export function lengthStats(values) {
  const v = [...values].sort((a, b) => a - b);
  const q = (p) => (v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : 0);
  const sum = v.reduce((a, b) => a + b, 0);
  return { stretches: v.length, km: +(sum / 1000).toFixed(1), meanM: v.length ? Math.round(sum / v.length) : 0, minM: Math.round(v[0] || 0), p10M: Math.round(q(0.1)), medianM: Math.round(q(0.5)), p90M: Math.round(q(0.9)), maxM: Math.round(v[v.length - 1] || 0), under20m: v.filter((x) => x < 20).length };
}

function load(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { date: data.osm3s.timestamp_osm_base, ways: data.elements.filter((e) => e.type === 'way' && e.tags && !SERVICE_CLASSES.includes(e.tags.highway)) };
}

function main() {
  const cache = path.join(here, '.cache');
  const sg = load(path.join(cache, 'singapore-roads.json'));
  const ways = sg.ways.map((e) => ({ id: e.id, tags: e.tags, geometry: e.geometry || [] }));
  const seen = new Set();
  for (const iso of PENINSULAR) {
    for (const e of load(path.join(cache, 'my', `${iso}.json`)).ways) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      ways.push({ id: e.id, tags: e.tags, geometry: e.geometry || [], my: true });
    }
  }
  const result = { dates: { sg: sg.date }, ways: ways.length };
  const isTarget = (w) => !parseMaxspeed(w.tags.maxspeed) && (w.my ? MY_CLASSES.includes(w.tags.highway) : true);
  const targets = ways.filter(isTarget);

  // (b) pass 1: the nodes of the target ways; pass 2: in how many ways each of them lies
  const wanted = new Set();
  for (const w of targets) for (const g of w.geometry) if (g) wanted.add(nodeKey(g));
  const count = new Map();
  const ends = new Map(); // in how many ways the node is the first or last node
  for (const w of ways) {
    const g = w.geometry.filter(Boolean);
    for (const k of new Set(g.map(nodeKey))) if (wanted.has(k)) count.set(k, (count.get(k) || 0) + 1);
    if (g.length > 1) for (const k of new Set([nodeKey(g[0]), nodeKey(g[g.length - 1])])) if (wanted.has(k)) ends.set(k, (ends.get(k) || 0) + 1);
  }
  // a node where exactly two ways meet end to end is no junction: the road goes on, so its two stretches are one
  const joins = (k) => count.get(k) === 2 && ends.get(k) === 2;
  const junctions = new Set([...count].filter(([, n]) => n >= 2).map(([k]) => k));
  // cut per way: every stretch between junctions, a way's own ends included; merged: stretches that continue through a
  // join (two ways end to end, both untagged targets) counted as one
  const items = []; // { key, length, parent }
  const atJoin = new Map(); // join node key -> stretch indexes of the target ways ending there
  const groups = {};
  for (const w of targets) {
    const g = w.geometry.filter(Boolean);
    const key = `${w.my ? 'MY' : 'SG'} ${w.tags.highway}`;
    const grp = (groups[key] = groups[key] || { ways: 0, wayKm: 0 });
    grp.ways++;
    for (let i = 0; i < g.length - 1; i++) grp.wayKm += metres(g, i) / 1000;
    const first = items.length;
    for (const l of stretchLengths(g, junctions)) items.push({ key, length: l, parent: items.length });
    if (g.length < 2 || items.length === first) continue;
    for (const [k, idx] of [[nodeKey(g[0]), first], [nodeKey(g[g.length - 1]), items.length - 1]]) {
      if (!joins(k)) continue;
      (atJoin.get(k) || atJoin.set(k, []).get(k)).push(idx);
    }
  }
  const find = (i) => { while (items[i].parent !== i) i = items[i].parent = items[items[i].parent].parent; return i; };
  for (const idx of atJoin.values()) if (idx.length === 2 && find(idx[0]) !== find(idx[1])) items[find(idx[0])].parent = find(idx[1]);
  const merged = new Map();
  for (let i = 0; i < items.length; i++) { const r = find(i); merged.set(r, (merged.get(r) || 0) + items[i].length); }
  const lists = {};
  const push = (label, kind, v) => ((lists[label] = lists[label] || { cut: [], merged: [] })[kind].push(v));
  for (let i = 0; i < items.length; i++) {
    for (const label of [items[i].key, items[i].key.slice(0, 2) + ' all']) {
      push(label, 'cut', items[i].length);
      if (find(i) === i) push(label, 'merged', merged.get(i));
    }
  }
  result.stretches = {};
  for (const [label, l] of Object.entries(lists)) {
    const base = groups[label] || { ways: Object.entries(groups).filter(([k]) => k.startsWith(label.slice(0, 2))).reduce((n, [, v]) => n + v.ways, 0) };
    result.stretches[label] = { ways: base.ways, cutPerWay: lengthStats(l.cut), merged: lengthStats(l.merged) };
  }

  if (process.argv.includes('--no-encode')) { const text = JSON.stringify(result, null, 1); if (process.argv.includes('--out')) fs.writeFileSync(process.argv[process.argv.indexOf('--out') + 1], text); console.log(text); return; }
  // (a) the build as it is, then with every untagged Malaysian way of the four classes kept whole
  const date = 20261105;
  const base = encode(ways, date, []);
  const { zoneNames: _a, ...baseStats } = base.stats;
  const all = encode(ways, date, [], { keepAllClasses: MY_CLASSES });
  const { zoneNames: _b, ...allStats } = all.stats;
  result.encode = { today: { bytes: base.buffer.length, ...baseStats }, keepAll: { bytes: all.buffer.length, ...allStats } };
  const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : null;
  const text = JSON.stringify(result, null, 1);
  if (out) fs.writeFileSync(out, text);
  console.log(text);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
