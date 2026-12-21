// Builds the candidate map background (map-redesign M1): land and sea from the OSM coastline, country borders, city and town
// names and a few landmarks, simplified for a 1 km to 20 m per pixel view, in one small binary. Measuring first: it writes to
// a folder you name, never into app/. Inputs are the Overpass files in .cache/bg/ (coast, border, places, landmarks).
//   node tools/osm-limits/build-background.mjs --out <dir> [--coarse 300] [--fine 15]
// Data: (c) OpenStreetMap contributors, ODbL.
// File (little-endian, then optionally deflated by the caller): magic "SGBG", u8 version 1, u8 layers,
//   per layer: u8 kind (1 land ring, 2 border line), u8 tier (0 coarse, 1 fine), varint ring count, then per ring a varint
//   point count and the points as zigzag varint deltas in 1e-5 degrees (lat, lon; the first from 0,0);
//   then varint name count and per name u8 kind (1 city, 2 town, 3 airport, 4 attraction, 5 border post), zigzag varints lat, lon
//   (1e-5 deg, from the previous name's), varint byte length, UTF-8 name.
// Tier 1 is only drawn inside the fine boxes (FINE_BOXES), where a view at 100 m per pixel or closer wants it: land rings closed
// along the box edge, so the box is painted sea then land, over the coarse tier.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BOX = { south: 1.1, west: 99.6, north: 6.8, east: 104.7 };
/** Where the fine tier is kept: Singapore with the Johor Strait and the Causeway; the app picks the tier by zoom and box. */
export const FINE_BOXES = [{ south: 1.15, west: 103.4, north: 1.75, east: 104.15 }];
const M_PER_DEG = 111195;
const key = (p) => `${Math.round(p[0] * 1e7)},${Math.round(p[1] * 1e7)}`;

/** True when no character is of another script (the app's MapBackground.latin has the same ranges). */
export function isLatin(s) {
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if ((c >= 0x0370 && c <= 0x1dff) || (c >= 0x1f00 && c <= 0x1fff) || c >= 0x2e80) return false;
  }
  return true;
}

/** The name to show (M3, M13): name:en where present, else the name only if it is Latin; otherwise null (not shown). */
export function shownName(tags) {
  const en = tags['name:en'];
  if (en && en.trim()) return en.trim();
  return tags.name && tags.name.trim() && isLatin(tags.name) ? tags.name : null;
}

/** Douglas-Peucker on [lat, lon] points, tolerance in metres; the end points stay. */
export function simplify(points, tolM) {
  if (points.length < 3) return points.slice();
  const k = Math.cos((points[0][0] * Math.PI) / 180);
  const xy = points.map(([la, lo]) => [lo * M_PER_DEG * k, la * M_PER_DEG]);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    let far = -1, best = tolM;
    const [x0, y0] = xy[i], [x1, y1] = xy[j];
    const dx = x1 - x0, dy = y1 - y0, len2 = dx * dx + dy * dy;
    for (let m = i + 1; m < j; m++) {
      const t = len2 ? Math.max(0, Math.min(1, ((xy[m][0] - x0) * dx + (xy[m][1] - y0) * dy) / len2)) : 0;
      const d = Math.hypot(xy[m][0] - (x0 + t * dx), xy[m][1] - (y0 + t * dy));
      if (d > best) { best = d; far = m; }
    }
    if (far >= 0) { keep[far] = 1; stack.push([i, far], [far, j]); }
  }
  return points.filter((_, m) => keep[m]);
}

/** Simplifies a ring (first point = last): split at the point farthest from the start so both ends are not the same point. */
export function simplifyRing(ring, tolM) {
  if (ring.length < 5) return ring.slice();
  let far = 1, best = -1;
  for (let i = 1; i < ring.length - 1; i++) {
    const d = Math.hypot(ring[i][0] - ring[0][0], ring[i][1] - ring[0][1]);
    if (d > best) { best = d; far = i; }
  }
  return simplify(ring.slice(0, far + 1), tolM).concat(simplify(ring.slice(far), tolM).slice(1));
}

/** Joins ways (arrays of [lat, lon]) that share an end node into chains; a chain whose ends meet is closed. */
export function joinChains(ways) {
  const byEnd = new Map();
  ways.forEach((w, i) => { for (const p of [w[0], w[w.length - 1]]) { const k = key(p); (byEnd.get(k) || byEnd.set(k, []).get(k)).push(i); } });
  const used = new Array(ways.length).fill(false);
  const chains = [];
  for (let i = 0; i < ways.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    let chain = ways[i].slice();
    for (const forward of [true, false]) {
      for (;;) {
        if (chain.length > 2 && key(chain[0]) === key(chain[chain.length - 1])) break;
        const end = forward ? chain[chain.length - 1] : chain[0];
        const next = (byEnd.get(key(end)) || []).find((j) => !used[j]);
        if (next === undefined) break;
        used[next] = true;
        const w = ways[next];
        const same = key(w[0]) === key(end); // the way leaves this end in its own direction
        if (forward) chain = chain.concat((same ? w : w.slice().reverse()).slice(1));
        else chain = (same ? w.slice().reverse() : w).slice(0, -1).concat(chain);
      }
    }
    chains.push(chain);
  }
  return chains;
}

/** The pieces of a polyline inside the box (Liang-Barsky per segment); a piece's cut ends lie on the box edge. */
export function clipPolyline(line, box) {
  const pieces = [];
  let cur = null;
  for (let i = 1; i < line.length; i++) {
    const [la0, lo0] = line[i - 1], [la1, lo1] = line[i];
    const dla = la1 - la0, dlo = lo1 - lo0;
    let t0 = 0, t1 = 1;
    for (const [p, q] of [[-dla, la0 - box.south], [dla, box.north - la0], [-dlo, lo0 - box.west], [dlo, box.east - lo0]]) {
      if (p === 0) { if (q < 0) { t0 = 2; break; } continue; }
      const r = q / p;
      if (p < 0) t0 = Math.max(t0, r); else t1 = Math.min(t1, r);
    }
    if (t0 > t1) { if (cur) { pieces.push(cur); cur = null; } continue; }
    const a = t0 === 0 ? line[i - 1] : [la0 + dla * t0, lo0 + dlo * t0];
    const b = t1 === 1 ? line[i] : [la0 + dla * t1, lo0 + dlo * t1];
    if (!cur || t0 > 0) { if (cur) pieces.push(cur); cur = [a]; }
    cur.push(b);
    if (t1 < 1) { pieces.push(cur); cur = null; }
  }
  if (cur) pieces.push(cur);
  return pieces;
}

/** Position along the box edge, counter-clockwise from the south-west corner, in degrees; null if the point is not on the edge. */
export function edgePos(p, box) {
  const W = box.east - box.west, H = box.north - box.south, eps = 1e-9;
  if (Math.abs(p[0] - box.south) < eps) return p[1] - box.west;
  if (Math.abs(p[1] - box.east) < eps) return W + (p[0] - box.south);
  if (Math.abs(p[0] - box.north) < eps) return W + H + (box.east - p[1]);
  if (Math.abs(p[1] - box.west) < eps) return 2 * W + H + (box.north - p[0]);
  return null;
}

/**
 * Land rings from coastline chains (land on the left of the direction, the OSM rule): closed chains inside the box as they are,
 * open pieces cut by the box closed along the box edge counter-clockwise. Returns { rings, loose } (loose = open pieces whose
 * ends are not on the edge, dropped).
 */
export function landRings(chains, box) {
  const rings = [];
  const pieces = [];
  let loose = 0;
  for (const c of chains) {
    const clipped = clipPolyline(c, box);
    const closed = c.length > 3 && key(c[0]) === key(c[c.length - 1]);
    if (closed && clipped.length === 1 && clipped[0].length === c.length) { rings.push(c); continue; }
    for (const p of clipped) {
      if (p.length < 2) continue;
      if (edgePos(p[0], box) === null || edgePos(p[p.length - 1], box) === null) { loose++; continue; }
      pieces.push(p);
    }
  }
  const W = box.east - box.west, H = box.north - box.south, total = 2 * (W + H);
  const corners = [[box.south, box.east, W], [box.north, box.east, W + H], [box.north, box.west, 2 * W + H], [box.south, box.west, total]];
  const ahead = (from, to) => ((to - from) % total + total) % total; // counter-clockwise distance along the edge
  const startT = pieces.map((p) => edgePos(p[0], box));
  const taken = new Set();
  for (let first = 0; first < pieces.length; first++) {
    if (taken.has(first)) continue;
    const ring = [];
    let cur = first;
    for (;;) {
      taken.add(cur);
      for (const pt of pieces[cur]) ring.push(pt);
      const e = edgePos(pieces[cur][pieces[cur].length - 1], box);
      let next = -1, d = Infinity;
      for (let j = 0; j < pieces.length; j++) {
        if (taken.has(j) && j !== first) continue;
        const dj = ahead(e, startT[j]);
        if (dj < d) { d = dj; next = j; }
      }
      if (next < 0) break;
      for (const [la, lo, t] of corners.slice().sort((a, b) => ahead(e, a[2]) - ahead(e, b[2]))) {
        const dc = ahead(e, t);
        if (dc > 1e-9 && dc < d) ring.push([la, lo]);
      }
      if (next === first) break;
      cur = next;
    }
    ring.push(ring[0]);
    rings.push(ring);
  }
  return { rings, loose };
}

const zig = (n) => (n < 0 ? -2 * n - 1 : 2 * n);
function varint(out, n) { while (n >= 128) { out.push((n % 128) | 128); n = Math.floor(n / 128); } out.push(n); }
function ringBytes(out, ring) {
  varint(out, ring.length);
  let la = 0, lo = 0;
  for (const p of ring) {
    const a = Math.round(p[0] * 1e5), b = Math.round(p[1] * 1e5);
    varint(out, zig(a - la)); varint(out, zig(b - lo));
    la = a; lo = b;
  }
}

/** layers: [{ kind, tier, rings }]; names: [{ kind, lat, lon, name }] */
export function encodeBackground(layers, names) {
  const out = [...Buffer.from('SGBG'), 1, layers.length];
  for (const l of layers) {
    out.push(l.kind, l.tier);
    varint(out, l.rings.length);
    for (const r of l.rings) ringBytes(out, r);
  }
  varint(out, names.length);
  let la = 0, lo = 0;
  for (const n of names) {
    const a = Math.round(n.lat * 1e5), b = Math.round(n.lon * 1e5), s = Buffer.from(n.name, 'utf8');
    out.push(n.kind); varint(out, zig(a - la)); varint(out, zig(b - lo)); varint(out, s.length);
    for (const byte of s) out.push(byte);
    la = a; lo = b;
  }
  return Buffer.from(out);
}

export function decodeBackground(buf) {
  let p = 0;
  const u8 = () => buf[p++];
  const vi = () => { let n = 0, m = 1, b; do { b = buf[p++]; n += (b & 127) * m; m *= 128; } while (b & 128); return n; };
  const un = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);
  if (buf.toString('latin1', 0, 4) !== 'SGBG') throw new Error('not a background file');
  p = 4;
  if (u8() !== 1) throw new Error('unknown version');
  const layers = [];
  for (let n = u8(); n > 0; n--) {
    const kind = u8(), tier = u8(), rings = [];
    for (let r = vi(); r > 0; r--) {
      const ring = [];
      let la = 0, lo = 0;
      for (let k = vi(); k > 0; k--) { la += un(vi()); lo += un(vi()); ring.push([la / 1e5, lo / 1e5]); }
      rings.push(ring);
    }
    layers.push({ kind, tier, rings });
  }
  const names = [];
  let la = 0, lo = 0;
  for (let n = vi(); n > 0; n--) {
    const kind = u8();
    la += un(vi()); lo += un(vi());
    const len = vi();
    names.push({ kind, lat: la / 1e5, lon: lo / 1e5, name: buf.toString('utf8', p, p + len) });
    p += len;
  }
  return { layers, names };
}

/** The parts of lines inside a box, as open pieces (the fine tier). */
export function clipLines(lines, box) {
  return lines.flatMap((r) => clipPolyline(r, box)).filter((p) => p.length >= 2);
}

function main() {
  const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : d; };
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '.cache', 'bg');
  const outDir = arg('--out');
  if (!outDir) throw new Error('--out <dir> is required');
  const coarse = Number(arg('--coarse', 300)), fine = Number(arg('--fine', 15));
  const read = (n) => JSON.parse(fs.readFileSync(path.join(dir, n + '.json'), 'utf8'));
  const geom = (e) => (e.geometry || []).filter(Boolean).map((g) => [g.lat, g.lon]);
  const chains = joinChains(read('coast').elements.map(geom).filter((g) => g.length > 1));
  const { rings, loose } = landRings(chains, BOX);
  const border = read('border').elements.map(geom).filter((g) => g.length > 1);
  const names = [
    ...read('places').elements.filter((e) => shownName(e.tags)).map((e) => ({ kind: e.tags.place === 'city' ? 1 : 2, lat: e.lat, lon: e.lon, name: shownName(e.tags) })),
    ...read('landmarks').elements.filter((e) => shownName(e.tags)).map((e) => {
      const c = e.center || e;
      return { kind: e.tags.aeroway ? 3 : e.tags.barrier ? 5 : 4, lat: c.lat, lon: c.lon, name: shownName(e.tags) };
    }),
  ];
  const simple = (rs, tol) => rs.map((r) => (key(r[0]) === key(r[r.length - 1]) ? simplifyRing(r, tol) : simplify(r, tol)));
  const layers = [
    { kind: 1, tier: 0, rings: simple(rings, coarse).filter((r) => r.length >= 4) },
    { kind: 1, tier: 1, rings: FINE_BOXES.flatMap((b) => landRings(simple(chains, fine), b).rings) },
    { kind: 2, tier: 0, rings: simple(border, coarse).filter((r) => r.length >= 2) },
    { kind: 2, tier: 1, rings: FINE_BOXES.flatMap((b) => clipLines(simple(border, fine), b)) },
  ];
  const buf = encodeBackground(layers, names);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'background.bin'), buf);
  console.log(JSON.stringify({ coarse, fine, bytes: buf.length, loose, chains: chains.length, landRings: rings.length, names: names.length, layers: layers.map((l) => ({ kind: l.kind, tier: l.tier, rings: l.rings.length, points: l.rings.reduce((n, r) => n + r.length, 0) })) }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
