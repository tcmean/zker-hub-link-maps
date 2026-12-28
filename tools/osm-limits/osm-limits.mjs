// Turns Overpass road data into the compact limits.bin the app reads (Singapore and Peninsular Malaysia), and reads it back (for tests).
// Format version 4 is what the app reads. Version 3 (a dense grid, Singapore only) and version 2 (3 without flags bit 0 and
// the names section) can still be written, for the regression tests only. Little-endian:
//   header (48 bytes): magic "SGLM", u16 version, u16 flags (bit 0: names section present), u32 data date (yyyymmdd), u32 ways, u32 records,
//     u32 nodes, i32 grid lat0, i32 grid lon0 (micro-degrees), u32 cell size (micro-degrees), u32 cols, u32 rows,
//     u32 CRC32 of the whole file except these 4 bytes (bytes 0-43, then 48 to the end; the loader refuses the file if it does not match)
//   records, sorted by way id; a long way is cut into records of at most MAX_SEGMENTS segments:
//     varint way id delta, u8 limit km/h (0 = untagged), u8 oneway (0 two-way, 1 forward, 2 reverse; version 4 adds 4 for
//     a Malaysian way, so the byte is oneway + 4 * country; a Malaysian record with limit 0 is a "no limit" record: an untagged
//     Malaysian road, or the part of one within NO_LIMIT_NEAR_M of a tagged Malaysian way, that a lookup must not confuse
//     with the tagged road, DECISIONS S125d), varint node
//     count, then each node as a zigzag varint (lat, lon) delta from the previous node in the file
//   grid, versions 2 and 3: row-major from the south-west cell: per cell a varint count and the ascending record numbers as varint deltas
//   grid, version 4 (sparse; the cell number is row * cols + col, from the south-west cell): varint number of non-empty
//     cells, then per non-empty cell in ascending order a varint cell number delta from the previous (the first from 0),
//     a varint record count (at least 1) and the ascending record numbers as varint deltas. A cell that is not listed is empty.
//     The loader reads the cell numbers into a sorted array and finds a cell by binary search.
//   flags bit 1 (map redesign, M5; version 4 only, off unless the encoder is asked): the "no limit" records are named and in
//     stretches like any other, and an untagged way (every Singapore way without a limit and every Malaysian "no limit" way) is cut
//     into runs at the nodes it shares with another way, one stretch per run; the stretch list below then has an entry for every
//     record (0: in no stretch, a "no limit" remnant; else the zigzag delta from the last stretch id, plus 1), and the name list is per
//     stretch id (after the stretch list) instead of per record.
//   names section (flags bit 0; always present in version 4), after the grid: varint name count, then per name a varint byte length and its UTF-8
//     bytes, most ways first (ties by name); then per record a varint name index + 1 (0 = unnamed); then per record a
//     zigzag varint stretch id delta from the previous record's (the first from 0). Without flags bit 1 a "no limit" record
//     has no entry in either list: it is unnamed and in no stretch.
//   stretch: ways with the same name and the same tagged limit joined end to end (a shared first or last node);
//     an unnamed way is a stretch of its own. Ids count up in order of first appearance. With flags bit 1 an untagged way's stretch is
//     the part between two junctions; two untagged ways of one class and name that end at one node no third way touches go on into
//     one stretch.
// Coordinates are micro-degrees (1e-6 deg, about 0.11 m).

export const MAGIC = 'SGLM';
export const VERSION = 4;
export const MIN_VERSION = 2;
export const MY_FLAG = 4;
export const HEADER_BYTES = 48;
export const CELL_MICRO = 2000;
export const MAX_SEGMENTS = 16;
export const MIN_ZONE_METRES = 30;
/**
 * An untagged Malaysian way is stored as a "no limit" record where it lies within this many metres of a tagged Malaysian
 * way. A lookup takes the nearest road, a road within 10 m of it counting as tied, from the circle max(20 m, accuracy). A fix
 * e metres off an untagged road takes a tagged road only if that one is within min(circle, e + 10 m) of the fix, so the two
 * roads are within e + min(circle, e + 10) of each other: 30 m for a fix 10 m off (twice the 5 m accuracy of a good fix), 40 m
 * for 20 m. 30 m is what the 4 MB target allows (4.00 MB at 30 m, 4.11 MB at 40 m). A worse fix is wrong for tagged roads too.
 */
export const NO_LIMIT_NEAR_M = 30;
/** Segments of an untagged way are tested in pieces of at most this length, so only the near part of a long segment is kept. */
export const NO_LIMIT_PIECE_M = 10;
/** The kept part of an untagged way is simplified to within this many metres (Douglas-Peucker), end nodes kept. */
export const NO_LIMIT_SIMPLIFY_M = 4;
/**
 * An untagged way kept whole as a stretch (map redesign) is simplified to within this many metres where it lies further than
 * NO_LIMIT_NEAR_M from a tagged Malaysian way: it keeps limits.bin under 4.62 MB (M8: 5 MB). Within NO_LIMIT_NEAR_M of one the finer
 * NO_LIMIT_SIMPLIFY_M holds, as it did for the part of any untagged way there before the redesign, so a lookup beside a tagged road
 * finds the untagged road as near as 0.12.5 did (builder 03, M6: at 10 m everywhere 1,192 of 365,441 sampled points beside tagged
 * roads read the tagged limit instead of no limit; the finer line near them costs about 12 KB: M8 caps limits.bin at 5 MB).
 */
export const UNTAGGED_SIMPLIFY_M = 10;
export const HIGHWAYS = [
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'service', 'living_street',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
];

export const SERVICE_CLASSES = ['service', 'living_street'];

/** Untagged Malaysian ways of these classes are kept whole as "no limit" records, wherever they lie (map redesign M3). */
export const UNTAGGED_MY_CLASSES = ['motorway', 'trunk', 'motorway_link', 'trunk_link'];

const MPH = 1.609344;

/** The highest believable limit where a region names none (maxLimit in tools/maps/regions.json). */
export const MAX_LIMIT = 150;

/** km/h from an OSM maxspeed tag; 0 means untagged or no usable number ("none", "signals", conditionals, above max). */
export function parseMaxspeed(value, max = MAX_LIMIT) {
  if (typeof value !== 'string') return 0;
  const v = value.trim().toLowerCase();
  if (/^(sg|nl|dk|no|se):urban$/.test(v)) return 50;
  const m = /^(\d{1,3})(?:\s*(km\/h|kmh|kph|mph))?(?:\s*;.*)?$/.exec(v);
  if (!m) return 0;
  let n = Number(m[1]);
  if (m[2] === 'mph') n = Math.round(n * MPH);
  return n >= 5 && n <= max ? n : 0;
}

/**
 * True for a school-zone way: a 40 km/h maxspeed:conditional with a school or time-range condition, or a hazard or
 * school_zone tag (school_zone=No in any case is not one). The owner says school zones are 40 all day (DECISIONS S34), so the bin stores 40 for them.
 */
export function isSchoolZone(tags) {
  if (tags.hazard === 'school_zone' || (tags.school_zone !== undefined && String(tags.school_zone).toLowerCase() !== 'no')) return true;
  const cond = (tags['maxspeed:conditional'] || '').toLowerCase();
  return /(^|;)\s*40\s*(km\/h|kmh|kph)?\s*@/.test(cond) && /school|\d{1,2}:\d{2}/.test(cond);
}

/** 0 two-way, 1 along the way's node order, 2 against it. */
export function parseOneway(tags) {
  const o = (tags.oneway || '').toLowerCase();
  if (o === 'yes' || o === 'true' || o === '1') return 1;
  if (o === '-1' || o === 'reverse') return 2;
  if (o === 'no' || o === 'false' || o === '0') return 0;
  const hw = tags.highway || '';
  if (hw === 'motorway' || hw === 'motorway_link' || tags.junction === 'roundabout') return 1;
  return 0;
}

/** CRC32 (zlib polynomial) of a buffer, as an unsigned number. */
export function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pushVarint(out, n) {
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
}

function zigzag(n) {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

function unzigzag(z) {
  return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
}

/**
 * LTA school-zone polygons from the GeoJSON FeatureCollection: [{ name, polygons: [[ring, hole, ...]], box }], with
 * rings as [lon, lat] degrees. Description holds the SITENAME in an HTML table.
 */
export function parseZones(geojson) {
  const zones = [];
  for (const f of geojson.features || []) {
    const g = f.geometry || {};
    const polygons = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    if (!polygons.length) continue;
    const m = /SITENAME<\/th>\s*<td>([^<]*)</.exec((f.properties || {}).Description || '');
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const poly of polygons) for (const [lo, la] of poly[0]) { w = Math.min(w, lo); e = Math.max(e, lo); s = Math.min(s, la); n = Math.max(n, la); }
    zones.push({ name: m ? m[1].trim() : '', polygons, box: [w, s, e, n] });
  }
  return zones;
}

function inRing(ring, lon, lat) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The zone containing the point (degrees), or null. A point in a hole is outside its polygon. */
export function zoneAt(zones, lat, lon) {
  for (const z of zones) {
    const [w, s, e, n] = z.box;
    if (lon < w || lon > e || lat < s || lat > n) continue;
    for (const poly of z.polygons) {
      if (!inRing(poly[0], lon, lat)) continue;
      if (!poly.slice(1).some((h) => inRing(h, lon, lat))) return z;
    }
  }
  return null;
}

/**
 * True for a way a school-zone polygon never lowers (DECISIONS S41): bridge, tunnel, covered or any layer other than 0
 * (flyovers, underpasses), and motorway and slip roads, which cross a polygon without passing the school.
 */
export function isZoneExempt(tags) {
  const hw = tags.highway || '';
  if (hw === 'motorway' || hw.endsWith('_link')) return true;
  const on = (v) => v !== undefined && String(v).toLowerCase() !== 'no';
  if (on(tags.bridge) || on(tags.tunnel) || String(tags.covered).toLowerCase() === 'yes') return true;
  return tags.layer !== undefined && Number(tags.layer) !== 0;
}

/** Parameters t in (0, 1) where the micro-degree segment p0-p1 crosses an edge of a polygon ring (rings are in degrees). */
function crossings(p0, p1, ring, out) {
  const dx = p1[1] - p0[1];
  const dy = p1[0] - p0[0];
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ax = ring[j][0] * 1e6, ay = ring[j][1] * 1e6;
    const ex = ring[i][0] * 1e6 - ax, ey = ring[i][1] * 1e6 - ay;
    const den = dx * ey - dy * ex;
    if (den === 0) continue;
    const t = ((ax - p0[1]) * ey - (ay - p0[0]) * ex) / den;
    const u = ((ax - p0[1]) * dy - (ay - p0[0]) * dx) / den;
    if (t > 0 && t < 1 && u >= 0 && u <= 1) out.push(t);
  }
}

/**
 * Splits micro-degree nodes into runs that are all inside or all outside a zone. Each segment is cut exactly where it
 * crosses a polygon edge (the cut point is a new node, rounded to a micro-degree) and each piece is judged by its midpoint.
 */
function splitByZones(nodes, zones) {
  const runs = [];
  const add = (zone, from, to) => {
    const last = runs[runs.length - 1];
    if (last && last.zone === zone) last.nodes.push(to);
    else runs.push({ zone, nodes: [from, to] });
  };
  for (let i = 0; i < nodes.length - 1; i++) {
    const p0 = nodes[i];
    const p1 = nodes[i + 1];
    const near = zones.filter((z) => {
      const [w, s, e, n] = z.box;
      return Math.max(p0[1], p1[1]) >= w * 1e6 && Math.min(p0[1], p1[1]) <= e * 1e6 && Math.max(p0[0], p1[0]) >= s * 1e6 && Math.min(p0[0], p1[0]) <= n * 1e6;
    });
    const ts = [];
    for (const z of near) for (const poly of z.polygons) for (const ring of poly) crossings(p0, p1, ring, ts);
    ts.sort((x, y) => x - y);
    const pts = [p0];
    for (const t of [...ts, 1]) {
      const p = t === 1 ? p1 : [Math.round(p0[0] + (p1[0] - p0[0]) * t), Math.round(p0[1] + (p1[1] - p0[1]) * t)];
      const prev = pts[pts.length - 1];
      if (p[0] !== prev[0] || p[1] !== prev[1]) pts.push(p);
    }
    if (pts.length < 2) pts.push(p1);
    for (let k = 0; k < pts.length - 1; k++) {
      const z = near.length ? zoneAt(near, (pts[k][0] + pts[k + 1][0]) / 2e6, (pts[k][1] + pts[k + 1][1]) / 2e6) : null;
      add(z, pts[k], pts[k + 1]);
    }
  }
  return runs;
}

/** Length in metres of a micro-degree polyline (equirectangular, fine at city scale). */
function metres(nodes) {
  let m = 0;
  for (let i = 0; i < nodes.length - 1; i++) {
    const dy = (nodes[i + 1][0] - nodes[i][0]) * 0.111195;
    const dx = (nodes[i + 1][1] - nodes[i][1]) * 0.111195 * Math.cos((nodes[i][0] / 1e6) * (Math.PI / 180));
    m += Math.hypot(dx, dy);
  }
  return m;
}

/** Cuts the node list into records that share their boundary node. */
function chunk(nodes) {
  const parts = [];
  for (let i = 0; i < nodes.length - 1; i += MAX_SEGMENTS) {
    parts.push(nodes.slice(i, Math.min(i + MAX_SEGMENTS, nodes.length - 1) + 1));
  }
  return parts;
}

/**
 * ways: [{ id, tags, geometry: [{lat, lon}] }] as Overpass returns them. Returns { buffer, stats }.
 * zones (parseZones): the stretch of a way inside a zone gets min(limit, 40), or 40 if untagged, as its own records.
 * Exempt ways (isZoneExempt) are never lowered. A road (by name, or way id if unnamed) with under MIN_ZONE_METRES
 * inside a polygon is not lowered there (S42).
 * Ways of other highway classes, with under two distinct nodes, or with a repeated id are dropped and counted.
 * A way with my: true is Malaysian (version 4 only): never lowered by a school zone, and flagged in its records. One with
 * a usable maxspeed keeps it. One without (S125a: no limit shown) is kept only where it lies within nearM metres of a tagged
 * Malaysian way, clipped to that part, as a record with limit 0 (S125d); the rest is dropped. keepAllClasses (measuring the
 * map redesign, M1) names highway classes whose untagged Malaysian ways are kept whole, simplified, wherever they lie.
 */
export function encode(ways, dataDate, zones = [], { version = VERSION, nearM = NO_LIMIT_NEAR_M, keepAllClasses = [], untaggedStretches = false, simplifyM, maxLimit = MAX_LIMIT } = {}) {
  if (version < MIN_VERSION || version > VERSION) throw new Error(`cannot write version ${version}`);
  if (untaggedStretches && version < 4) throw new Error('untagged stretches need version 4');
  const jn = untaggedStretches ? junctions(ways, maxLimit) : null;
  const stats = { input: ways.length, myWays: 0, noLimitWays: 0, droppedUntaggedMY: 0, ways: 0, records: 0, nodes: 0, tagged: 0, droppedClass: 0, droppedGeometry: 0, droppedDuplicate: 0, zoneWays: 0, osmSchool: 0, osmSchoolInZone: 0, zoneChanged: 0, zoneExempt: 0, zoneClipped: 0, zoneFrom: {}, zoneChangedBy: {}, zoneNames: {} };
  const kept = [];
  const inside = new Map();
  const seen = new Set();
  const untaggedMy = [];
  for (const w of ways) {
    if (!HIGHWAYS.includes((w.tags || {}).highway)) { stats.droppedClass++; continue; }
    if (seen.has(w.id)) { stats.droppedDuplicate++; continue; }
    const my = w.my === true;
    if (my && version < 4) throw new Error('Malaysian ways need version 4');
    if (my && !parseMaxspeed(w.tags.maxspeed, maxLimit)) { seen.add(w.id); untaggedMy.push(w); continue; }
    const nodes = [];
    for (const g of w.geometry || []) {
      if (!g) continue;
      const p = [Math.round(g.lat * 1e6), Math.round(g.lon * 1e6)];
      const last = nodes[nodes.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) nodes.push(p);
    }
    if (nodes.length < 2) { stats.droppedGeometry++; continue; }
    seen.add(w.id);
    // A school zone never raises a limit: the lower of the tagged limit and 40, or 40 when untagged
    const tagged = parseMaxspeed(w.tags.maxspeed, maxLimit);
    const limit = !my && isSchoolZone(w.tags) ? (tagged ? Math.min(tagged, 40) : 40) : tagged;
    if (limit) stats.tagged++;
    if (my) stats.myWays++;
    const exempt = my || isZoneExempt(w.tags);
    if (exempt) stats.zoneExempt++;
    const raw = splitByZones(nodes, exempt ? [] : zones);
    for (const r of raw) {
      if (!r.zone) continue;
      const key = `${w.tags.name || 'way ' + w.id}`;
      let byRoad = inside.get(r.zone);
      if (!byRoad) inside.set(r.zone, (byRoad = new Map()));
      byRoad.set(key, (byRoad.get(key) || 0) + metres(r.nodes));
    }
    kept.push({ id: w.id, my, oneway: parseOneway(w.tags), tags: w.tags, limit, raw, tagged, ends: [nodes[0], nodes[nodes.length - 1]] });
  }
  // A road with under MIN_ZONE_METRES inside a polygon only clips its edge: it is not lowered there (DECISIONS S42)
  for (const w of kept) {
    const key = w.tags.name || 'way ' + w.id;
    const runs = [];
    for (const r of w.raw) {
      const zone = r.zone && inside.get(r.zone).get(key) >= MIN_ZONE_METRES ? r.zone : null;
      if (r.zone && !zone) stats.zoneClipped++;
      const last = runs[runs.length - 1];
      if (last && !last.zone && !zone) { last.nodes.push(...r.nodes.slice(1)); continue; }
      const inZone = zone ? (w.limit ? Math.min(w.limit, 40) : 40) : w.limit;
      if (zone) {
        stats.zoneNames[zone.name] = stats.zoneNames[zone.name] || [];
        stats.zoneNames[zone.name].push({ id: w.id, name: w.tags.name || '', from: w.limit, to: inZone });
      }
      runs.push({ limit: inZone, nodes: r.nodes, zone: !!zone, from: w.limit });
    }
    w.runs = jn && !w.limit ? runs.flatMap((r) => (r.limit === 0 && !r.zone ? cutAtJunctions(r.nodes, jn).map((nodes) => ({ ...r, nodes })) : [r])) : runs;
    if (isSchoolZone(w.tags)) {
      stats.osmSchool++;
      if (runs.some((r) => r.zone)) stats.osmSchoolInZone++;
    }
    if (runs.some((r) => r.zone)) {
      stats.zoneWays++;
      const changed = runs.filter((r) => r.zone && r.limit !== r.from);
      if (changed.length) {
        stats.zoneChanged++;
        stats.zoneFrom[changed[0].from] = (stats.zoneFrom[changed[0].from] || 0) + 1;
        const key2 = `${changed[0].from || 'untagged'} ${w.tags.highway}`;
        stats.zoneChangedBy[key2] = (stats.zoneChangedBy[key2] || 0) + 1;
      }
    }
  }
  if (untaggedMy.length) {
    const near = nearIndex(kept.filter((w) => w.my).flatMap((w) => w.runs.map((r) => r.nodes)), nearM);
    for (const w of untaggedMy) {
      const nodes = [];
      for (const g of w.geometry || []) {
        if (!g) continue;
        const p = [Math.round(g.lat * 1e6), Math.round(g.lon * 1e6)];
        const last = nodes[nodes.length - 1];
        if (!last || last[0] !== p[0] || last[1] !== p[1]) nodes.push(p);
      }
      const all = keepAllClasses.includes(w.tags.highway);
      // With stretches only the ways kept whole are stretches: the part of any other class near a tagged road stays a lookup-only remnant
      const firstClass = !!jn && all;
      const pieces = nodes.length < 2 ? [] : firstClass ? cutAtJunctions(nodes, jn) : [nodes];
      const runs = pieces.flatMap((p) => (all ? [simplifyM === undefined && jn ? simplifyNear(p, near, nearM) : simplify(p, simplifyM ?? NO_LIMIT_SIMPLIFY_M)] : nearRuns(p, near, nearM))).map((n) => ({ limit: 0, nodes: n, zone: false, from: 0 }));
      if (!runs.length) { stats.droppedUntaggedMY++; continue; }
      stats.noLimitWays++;
      kept.push({ id: w.id, my: true, noLimit: true, oneway: parseOneway(w.tags), tags: firstClass ? { name: w.tags.name, highway: w.tags.highway } : {}, limit: 0, firstClass, raw: [], runs, tagged: 0, ends: [nodes[0], nodes[nodes.length - 1]] });
    }
  }
  kept.sort((a, b) => a.id - b.id);

  let minLat = Infinity;
  let minLon = Infinity;
  let maxLat = -Infinity;
  let maxLon = -Infinity;
  for (const w of kept) {
    for (const [la, lo] of w.runs.flatMap((r) => r.nodes)) {
      minLat = Math.min(minLat, la); maxLat = Math.max(maxLat, la);
      minLon = Math.min(minLon, lo); maxLon = Math.max(maxLon, lo);
    }
  }
  if (!kept.length) { minLat = minLon = maxLat = maxLon = 0; }
  const lat0 = Math.floor(minLat / CELL_MICRO) * CELL_MICRO;
  const lon0 = Math.floor(minLon / CELL_MICRO) * CELL_MICRO;
  const cols = Math.floor((maxLon - lon0) / CELL_MICRO) + 1;
  const rows = Math.floor((maxLat - lat0) / CELL_MICRO) + 1;

  const { names, nameOf, stretchOf, runStretch, stretchCount, largest } = version >= 3 ? namesAndStretches(kept, jn) : {};
  const recName = [];
  const recStretch = [];
  const body = [];
  const cells = new Map();
  let prevId = 0;
  let prevLat = lat0;
  let prevLon = lon0;
  let records = 0;
  let nodeTotal = 0;
  for (let k = 0; k < kept.length; k++) {
    const w = kept[k];
    for (const { part, limit, run } of w.runs.flatMap((r, ri) => chunk(r.nodes).map((p) => ({ part: p, limit: r.limit, run: ri })))) {
      if (names && (!w.noLimit || jn)) {
        recName.push(nameOf[k]);
        recStretch.push(runStretch[k] ? runStretch[k][run] : stretchOf[k]);
      }
      pushVarint(body, w.id - prevId);
      prevId = w.id;
      body.push(limit, w.oneway + (w.my ? MY_FLAG : 0));
      pushVarint(body, part.length);
      for (const [la, lo] of part) {
        pushVarint(body, zigzag(la - prevLat));
        pushVarint(body, zigzag(lo - prevLon));
        prevLat = la;
        prevLon = lo;
      }
      nodeTotal += part.length;
      for (const cell of cellsTouched(part, lat0, lon0, cols, rows)) {
        if (!cells.has(cell)) cells.set(cell, []);
        cells.get(cell).push(records);
      }
      records++;
    }
  }
  const grid = [];
  if (version >= 4) {
    const keys = [...cells.keys()].sort((a, b) => a - b);
    pushVarint(grid, keys.length);
    let prevKey = 0;
    for (const key of keys) {
      pushVarint(grid, key - prevKey);
      prevKey = key;
      const list = cells.get(key);
      pushVarint(grid, list.length);
      let prev = 0;
      for (const r of list) {
        pushVarint(grid, r - prev);
        prev = r;
      }
    }
  } else {
    for (let c = 0; c < cols * rows; c++) {
      const list = cells.get(c) || [];
      pushVarint(grid, list.length);
      let prev = 0;
      for (const r of list) {
        pushVarint(grid, r - prev);
        prev = r;
      }
    }
  }

  const tail = [];
  if (names) {
    pushVarint(tail, names.length);
    for (const n of names) {
      const bytes = Buffer.from(n, 'utf8');
      pushVarint(tail, bytes.length);
      for (const b of bytes) tail.push(b);
    }
    if (!jn) for (const n of recName) pushVarint(tail, n);
    let prev = 0;
    for (const s of recStretch) {
      if (jn) {
        // flags bit 1: 0 is no stretch (a remnant), else the delta from the last stretch id, zigzag, plus 1
        if (s < 0) { pushVarint(tail, 0); continue; }
        pushVarint(tail, zigzag(s - prev) + 1);
      } else {
        pushVarint(tail, zigzag(s - prev));
      }
      prev = s;
    }
    if (jn) {
      // flags bit 1: the name belongs to the stretch, so it is listed once per stretch id, not once per record
      const byStretch = [];
      recStretch.forEach((s, i) => { if (s >= 0 && byStretch[s] !== undefined && byStretch[s] !== recName[i]) throw new Error('a stretch has two names'); if (s >= 0) byStretch[s] = recName[i]; });
      for (let s = 0; s < byStretch.length; s++) pushVarint(tail, byStretch[s] || 0);
    }
    stats.names = names.length;
    stats.stretches = stretchCount;
    stats.largestStretchWays = largest;
  }

  const header = Buffer.alloc(HEADER_BYTES);
  header.write(MAGIC, 0, 'latin1');
  header.writeUInt16LE(version, 4);
  header.writeUInt16LE(names ? (jn ? 3 : 1) : 0, 6);
  header.writeUInt32LE(dataDate, 8);
  header.writeUInt32LE(kept.length, 12);
  header.writeUInt32LE(records, 16);
  header.writeUInt32LE(nodeTotal, 20);
  header.writeInt32LE(lat0, 24);
  header.writeInt32LE(lon0, 28);
  header.writeUInt32LE(CELL_MICRO, 32);
  header.writeUInt32LE(cols, 36);
  header.writeUInt32LE(rows, 40);
  const payload = Buffer.concat([Buffer.from(body), Buffer.from(grid), Buffer.from(tail)]);
  header.writeUInt32LE(crc32(Buffer.concat([header.subarray(0, 44), payload])), 44);
  stats.sections = { records: body.length, grid: grid.length, names: tail.length };
  stats.ways = kept.length;
  stats.records = records;
  stats.nodes = nodeTotal;
  stats.cells = version >= 4 ? cells.size : cols * rows;
  return { buffer: Buffer.concat([header, payload]), stats };
}

/**
 * The names table (most ways first) and the stretches of the kept ways, by index into kept. A stretch joins ways with the
 * same name and tagged limit that share a first or last node; unnamed ways stand alone. Stretch ids count up in way order.
 * A "no limit" way has neither a name nor a stretch (-1): the file does not store them for it.
 */
function namesAndStretches(kept, jn) {
  const nameOfWay = kept.map((w) => (typeof w.tags.name === 'string' ? w.tags.name.trim() : ''));
  const counts = new Map();
  for (const n of nameOfWay) if (n) counts.set(n, (counts.get(n) || 0) + 1);
  const names = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || (a < b ? -1 : a > b ? 1 : 0));
  const index = new Map(names.map((n, i) => [n, i + 1]));
  const parent = kept.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const byEnd = new Map();
  kept.forEach((w, i) => {
    if (!nameOfWay[i] || (jn && !w.limit)) return;
    for (const [la, lo] of w.ends) {
      const key = `${nameOfWay[i]}|${w.tagged}|${w.my ? 'my' : 'sg'}|${la},${lo}`;
      const other = byEnd.get(key);
      if (other === undefined) byEnd.set(key, i);
      else parent[find(i)] = find(other);
    }
  });
  const ids = new Map();
  const size = new Map();
  const stretchOf = kept.map((w, i) => {
    if (w.noLimit || (jn && !w.limit)) return -1;
    const root = find(i);
    if (!ids.has(root)) ids.set(root, ids.size);
    size.set(root, (size.get(root) || 0) + 1);
    return ids.get(root);
  });
  let largest = 0;
  for (const n of size.values()) largest = Math.max(largest, n);
  const runStretch = kept.map(() => null);
  if (jn) {
    // an untagged way is cut into runs at its junctions: a run is a stretch, and runs that go on through a join of exactly two
    // ways of one class and name (end to end, no third way) are one
    const flat = [];
    const atJoin = new Map();
    kept.forEach((w, i) => {
      if (w.limit || (w.noLimit && !w.firstClass)) return;
      runStretch[i] = w.runs.map(() => 0);
      w.runs.forEach((run, r) => {
        const at = flat.length;
        flat.push({ i, r, parent: at });
        const group = `${w.tags.highway}|${nameOfWay[i]}|${w.my ? 'my' : 'sg'}`;
        const wayEnds = [[run.nodes[0], r === 0 ? w.ends[0] : null], [run.nodes[run.nodes.length - 1], r === w.runs.length - 1 ? w.ends[1] : null]];
        for (const [p, end] of wayEnds) {
          if (!nameOfWay[i] || run.zone || !end || !same(p, end) || !jn.joins(p)) continue;
          const key = `${group}|${p[0]},${p[1]}`;
          if (atJoin.has(key)) atJoin.get(key).push(at); else atJoin.set(key, [at]);
        }
      });
    });
    const up = (x) => {
      while (flat[x].parent !== x) x = flat[x].parent = flat[flat[x].parent].parent;
      return x;
    };
    for (const list of atJoin.values()) for (let k = 1; k < list.length; k++) flat[up(list[k])].parent = up(list[0]);
    const idOf = new Map();
    flat.forEach((it, at) => {
      const root = up(at);
      if (!idOf.has(root)) idOf.set(root, ids.size + idOf.size);
      runStretch[it.i][it.r] = idOf.get(root);
    });
    for (const [, id] of idOf) ids.set(`run ${id}`, id);
  }
  return { names, nameOf: nameOfWay.map((n) => index.get(n) || 0), stretchOf, runStretch, stretchCount: ids.size, largest };
}

const same = (a, b) => a[0] === b[0] && a[1] === b[1];

/** The usable nodes of an Overpass way as micro-degree [lat, lon], consecutive repeats dropped. */
function microNodes(w) {
  const nodes = [];
  for (const g of w.geometry || []) {
    if (!g) continue;
    const p = [Math.round(g.lat * 1e6), Math.round(g.lon * 1e6)];
    const last = nodes[nodes.length - 1];
    if (!last || !same(last, p)) nodes.push(p);
  }
  return nodes;
}

/**
 * The junctions of the untagged ways (map redesign M3, M5): a node an untagged way shares with another way of the build, and the
 * nodes where exactly two ways meet end to end (a join: the road goes on). Only nodes of untagged ways are counted.
 * Returns { cut(p), joins(p) } for a micro-degree [lat, lon].
 */
function junctions(ways, maxLimit) {
  const untagged = (w) => HIGHWAYS.includes((w.tags || {}).highway) && !parseMaxspeed(w.tags.maxspeed, maxLimit);
  const las = [];
  const los = [];
  const first = new Set();
  for (const w of ways) {
    if (!untagged(w) || first.has(w.id)) continue;
    first.add(w.id);
    for (const [la, lo] of microNodes(w)) { las.push(la); los.push(lo); }
  }
  let minLa = Infinity, maxLa = -Infinity, minLo = Infinity, maxLo = -Infinity;
  for (let i = 0; i < las.length; i++) {
    minLa = Math.min(minLa, las[i]); maxLa = Math.max(maxLa, las[i]);
    minLo = Math.min(minLo, los[i]); maxLo = Math.max(maxLo, los[i]);
  }
  const span = maxLo - minLo + 1;
  const keyOf = (p) => (p[0] < minLa || p[0] > maxLa || p[1] < minLo || p[1] > maxLo ? -1 : (p[0] - minLa) * span + (p[1] - minLo));
  const wanted = new Set();
  for (let i = 0; i < las.length; i++) wanted.add(keyOf([las[i], los[i]]));
  const count = new Map();
  const ends = new Map();
  const seen = new Set();
  for (const w of ways) {
    if (!HIGHWAYS.includes((w.tags || {}).highway) || seen.has(w.id)) continue;
    seen.add(w.id);
    const nodes = microNodes(w);
    if (nodes.length < 2) continue;
    const keys = new Set();
    for (const p of nodes) { const k = keyOf(p); if (k >= 0 && wanted.has(k)) keys.add(k); }
    for (const k of keys) count.set(k, (count.get(k) || 0) + 1);
    const endKeys = new Set([keyOf(nodes[0]), keyOf(nodes[nodes.length - 1])]);
    for (const k of endKeys) if (keys.has(k)) ends.set(k, (ends.get(k) || 0) + 1);
  }
  return {
    cut: (p) => (count.get(keyOf(p)) || 0) >= 2,
    joins: (p) => count.get(keyOf(p)) === 2 && ends.get(keyOf(p)) === 2,
  };
}

/** Cuts a polyline at its interior nodes that are junctions; the pieces share their boundary node. */
function cutAtJunctions(nodes, jn) {
  const pieces = [];
  let from = 0;
  for (let i = 1; i < nodes.length - 1; i++) {
    if (jn.cut(nodes[i])) { pieces.push(nodes.slice(from, i + 1)); from = i; }
  }
  pieces.push(nodes.slice(from));
  return pieces;
}

const M_PER_MICRO = 0.111195;
// Peninsular Malaysia lies between 1 and 7 degrees north: one longitude scale (4 degrees) is within 0.5 % everywhere
const LON_SCALE = Math.cos((4 * Math.PI) / 180);

/** Metres from point (px, py) to segment (ax, ay)-(bx, by). */
function pointSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(ax + t * dx - px, ay + t * dy - py);
}

/** Metres between two segments: 0 where they cross, else the least endpoint-to-segment distance. */
function segmentDistance(a, b) {
  const rx = a[2] - a[0], ry = a[3] - a[1], sx = b[2] - b[0], sy = b[3] - b[1];
  const den = rx * sy - ry * sx;
  if (den !== 0) {
    const t = ((b[0] - a[0]) * sy - (b[1] - a[1]) * sx) / den;
    const u = ((b[0] - a[0]) * ry - (b[1] - a[1]) * rx) / den;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
  }
  return Math.min(
    pointSegment(a[0], a[1], b[0], b[1], b[2], b[3]), pointSegment(a[2], a[3], b[0], b[1], b[2], b[3]),
    pointSegment(b[0], b[1], a[0], a[1], a[2], a[3]), pointSegment(b[2], b[3], a[0], a[1], a[2], a[3]));
}

/** A micro-degree [lat, lon] in metres east and north: [x, y]. */
const metric = (p) => [p[1] * M_PER_MICRO * LON_SCALE, p[0] * M_PER_MICRO];

/** A hash of the segments of the given micro-degree polylines (in metres), to find those near a box. */
function nearIndex(lines, nearM) {
  const cell = Math.max(2 * nearM, 100);
  const cells = new Map();
  for (const nodes of lines) {
    for (let i = 1; i < nodes.length; i++) {
      const [x0, y0] = metric(nodes[i - 1]);
      const [x1, y1] = metric(nodes[i]);
      const seg = [x0, y0, x1, y1];
      for (let cx = Math.floor(Math.min(x0, x1) / cell); cx <= Math.floor(Math.max(x0, x1) / cell); cx++) {
        for (let cy = Math.floor(Math.min(y0, y1) / cell); cy <= Math.floor(Math.max(y0, y1) / cell); cy++) {
          const key = cx * 1048576 + cy;
          const list = cells.get(key);
          if (list) list.push(seg); else cells.set(key, [seg]);
        }
      }
    }
  }
  return { cell, cells };
}

/** The indexed segments in the cells within nearM of a box (metres). */
function segmentsNear(index, x0, y0, x1, y1, nearM) {
  const out = new Set();
  const { cell, cells } = index;
  for (let cx = Math.floor((Math.min(x0, x1) - nearM) / cell); cx <= Math.floor((Math.max(x0, x1) + nearM) / cell); cx++) {
    for (let cy = Math.floor((Math.min(y0, y1) - nearM) / cell); cy <= Math.floor((Math.max(y0, y1) + nearM) / cell); cy++) {
      for (const s of cells.get(cx * 1048576 + cy) || []) out.add(s);
    }
  }
  return [...out];
}

/** Douglas-Peucker: the micro-degree polyline without the nodes that lie within tolM of the line between kept ones. */
function simplify(nodes, tolM) {
  const m = nodes.map(metric);
  const keep = new Array(nodes.length).fill(false);
  keep[0] = keep[nodes.length - 1] = true;
  const stack = [[0, nodes.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    let far = -1;
    let worst = tolM;
    for (let k = i + 1; k < j; k++) {
      const d = pointSegment(m[k][0], m[k][1], m[i][0], m[i][1], m[j][0], m[j][1]);
      if (d > worst) { worst = d; far = k; }
    }
    if (far >= 0) {
      keep[far] = true;
      stack.push([i, far], [far, j]);
    }
  }
  return nodes.filter((_, k) => keep[k]);
}

/**
 * Douglas-Peucker with a tolerance per node: NO_LIMIT_SIMPLIFY_M for a node within nearM metres of an indexed (tagged) segment,
 * UNTAGGED_SIMPLIFY_M for the rest. The worst node is the one furthest beyond its own tolerance.
 */
function simplifyNear(nodes, index, nearM) {
  const m = nodes.map(metric);
  const tol = m.map(([x, y]) => (segmentsNear(index, x, y, x, y, nearM).some((s) => pointSegment(x, y, s[0], s[1], s[2], s[3]) <= nearM) ? NO_LIMIT_SIMPLIFY_M : UNTAGGED_SIMPLIFY_M));
  const keep = new Array(nodes.length).fill(false);
  keep[0] = keep[nodes.length - 1] = true;
  const stack = [[0, nodes.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    let far = -1;
    let worst = 0;
    for (let k = i + 1; k < j; k++) {
      const over = pointSegment(m[k][0], m[k][1], m[i][0], m[i][1], m[j][0], m[j][1]) - tol[k];
      if (over > worst) { worst = over; far = k; }
    }
    if (far >= 0) {
      keep[far] = true;
      stack.push([i, far], [far, j]);
    }
  }
  return nodes.filter((_, k) => keep[k]);
}

/**
 * The parts of a micro-degree polyline that lie within nearM metres of an indexed segment, as polylines. A segment is
 * tested in pieces of at most NO_LIMIT_PIECE_M, a part ends at the end of its last near piece (a new node, rounded to a
 * micro-degree), and the nodes the encoder made between its ends are not kept.
 */
function nearRuns(nodes, index, nearM) {
  const runs = [];
  let run = null;
  let tail = null;
  const close = () => {
    if (run) {
      if (tail) run.push(tail);
      if (run.length >= 2) runs.push(simplify(run, NO_LIMIT_SIMPLIFY_M));
    }
    run = null;
    tail = null;
  };
  for (let i = 1; i < nodes.length; i++) {
    const p = nodes[i - 1];
    const q = nodes[i];
    const [x0, y0] = metric(p);
    const [x1, y1] = metric(q);
    const around = segmentsNear(index, x0, y0, x1, y1, nearM);
    const pieces = around.length ? Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / NO_LIMIT_PIECE_M)) : 1;
    let from = p;
    for (let k = 1; k <= pieces; k++) {
      const to = k === pieces ? q : [Math.round(p[0] + ((q[0] - p[0]) * k) / pieces), Math.round(p[1] + ((q[1] - p[1]) * k) / pieces)];
      if (from[0] === to[0] && from[1] === to[1]) continue;
      const a = metric(from);
      const b = metric(to);
      const seg = [a[0], a[1], b[0], b[1]];
      if (around.some((s) => segmentDistance(seg, s) <= nearM)) {
        if (!run) run = [from];
        if (k === pieces) { run.push(to); tail = null; } else tail = to;
      } else {
        close();
      }
      from = to;
    }
  }
  close();
  return runs;
}

/**
 * Every grid cell within half a sample step of the polyline, so a lookup that reads the cells covering its search
 * circle finds every segment inside the circle.
 */
function cellsTouched(part, lat0, lon0, cols, rows) {
  const step = 200;
  const pad = 100;
  const out = new Set();
  const add = (la, lo) => {
    for (const dla of [-pad, pad]) {
      for (const dlo of [-pad, pad]) {
        const r = Math.floor((la + dla - lat0) / CELL_MICRO);
        const c = Math.floor((lo + dlo - lon0) / CELL_MICRO);
        if (r >= 0 && r < rows && c >= 0 && c < cols) out.add(r * cols + c);
      }
    }
  };
  for (let i = 0; i < part.length; i++) {
    add(part[i][0], part[i][1]);
    if (i === 0) continue;
    const [la0, lo0] = part[i - 1];
    const [la1, lo1] = part[i];
    const n = Math.ceil(Math.max(Math.abs(la1 - la0), Math.abs(lo1 - lo0)) / step);
    for (let k = 1; k < n; k++) add(la0 + ((la1 - la0) * k) / n, lo0 + ((lo1 - lo0) * k) / n);
  }
  return out;
}

/** The record numbers in a grid cell of a decoded file (a Map in version 4, an array before), empty if the cell is not listed. */
export function cellRecords(decoded, cell) {
  return (decoded.cells instanceof Map ? decoded.cells.get(cell) : decoded.cells[cell]) || [];
}

/**
 * Reads the file back: { header, records: [{ id, limit, oneway, my, nodes: [[lat, lon]] }], cells, names }. cells is
 * [[record]] in versions 2 and 3, and a Map of cell number to records (non-empty cells only) in version 4.
 */
export function decode(buf) {
  if (buf.length < HEADER_BYTES || buf.toString('latin1', 0, 4) !== MAGIC) throw new Error('not a limits file');
  const version = buf.readUInt16LE(4);
  if (version < MIN_VERSION || version > VERSION) throw new Error('unsupported version');
  const flags = buf.readUInt16LE(6);
  if (version >= 3 && (flags & ~(version >= 4 ? 3 : 1)) !== 0) throw new Error('unknown flags');
  if (crc32(Buffer.concat([buf.subarray(0, 44), buf.subarray(HEADER_BYTES)])) !== buf.readUInt32LE(44)) throw new Error('checksum mismatch');
  const header = {
    version, flags,
    dataDate: buf.readUInt32LE(8), ways: buf.readUInt32LE(12), records: buf.readUInt32LE(16), nodes: buf.readUInt32LE(20),
    lat0: buf.readInt32LE(24), lon0: buf.readInt32LE(28), cell: buf.readUInt32LE(32), cols: buf.readUInt32LE(36), rows: buf.readUInt32LE(40),
  };
  let pos = HEADER_BYTES;
  const varint = () => {
    let n = 0;
    let mul = 1;
    for (;;) {
      const b = buf[pos++];
      if (b === undefined) throw new Error('truncated');
      n += (b & 0x7f) * mul;
      if (b < 0x80) return n;
      mul *= 128;
    }
  };
  const records = [];
  let id = 0;
  let lat = header.lat0;
  let lon = header.lon0;
  for (let r = 0; r < header.records; r++) {
    id += varint();
    const limit = buf[pos++];
    const flag = buf[pos++];
    if (version < 4 ? flag > 2 : (flag & 3) === 3 || flag > 6) throw new Error('bad oneway byte');
    const oneway = flag & 3;
    const my = flag >= MY_FLAG;
    const count = varint();
    const nodes = [];
    for (let i = 0; i < count; i++) {
      lat += unzigzag(varint());
      lon += unzigzag(varint());
      nodes.push([lat, lon]);
    }
    records.push({ id, limit, oneway, my, nodes });
  }
  const readList = () => {
    const n = varint();
    const list = [];
    let prev = 0;
    for (let i = 0; i < n; i++) {
      prev += varint();
      if (prev >= records.length) throw new Error('corrupt grid');
      list.push(prev);
    }
    return list;
  };
  let cells;
  if (version >= 4) {
    cells = new Map();
    const n = varint();
    let key = 0;
    for (let i = 0; i < n; i++) {
      key += varint();
      if (key >= header.cols * header.rows || (i > 0 && cells.has(key))) throw new Error('corrupt grid');
      const list = readList();
      if (!list.length) throw new Error('corrupt grid: empty cell listed');
      cells.set(key, list);
    }
  } else {
    cells = [];
    for (let c = 0; c < header.cols * header.rows; c++) cells.push(readList());
  }
  let names;
  if (version >= 4 && !(flags & 1)) throw new Error('version 4 needs the names section');
  if (version >= 3 && (flags & 1)) {
    names = [];
    const nameCount = varint();
    if (nameCount > buf.length) throw new Error('corrupt names');
    for (let i = 0; i < nameCount; i++) {
      const len = varint();
      if (pos + len > buf.length) throw new Error('corrupt names');
      try {
        names.push(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(pos, pos + len)));
      } catch {
        throw new Error('corrupt names: not utf-8');
      }
      pos += len;
    }
    const real = flags & 2 ? records : records.filter((r) => !(r.my && !r.limit));
    if (!(flags & 2)) {
      for (const r of real) {
        const n = varint();
        if (n > names.length) throw new Error('corrupt names: index out of range');
        r.name = n ? names[n - 1] : '';
      }
      for (const r of records) if (r.my && !r.limit) { r.name = ''; r.stretch = -1; }
    }
    let stretch = 0;
    for (const r of real) {
      let v = varint();
      if (flags & 2) {
        if (v === 0) { r.stretch = -1; continue; }
        v--;
      }
      stretch += unzigzag(v);
      if (stretch < 0 || stretch >= records.length) throw new Error('corrupt stretch id');
      r.stretch = stretch;
    }
    if (flags & 2) {
      let top = -1;
      for (const r of records) top = Math.max(top, r.stretch);
      const byStretch = [];
      for (let s = 0; s <= top; s++) {
        const n = varint();
        if (n > names.length) throw new Error('corrupt names: index out of range');
        byStretch.push(n ? names[n - 1] : '');
      }
      for (const r of records) r.name = r.stretch < 0 ? '' : byStretch[r.stretch];
    }
  }
  if (pos !== buf.length) throw new Error('trailing bytes');
  return { header, records, cells, names };
}
