// Parses the open camera sources, merges them, and encodes the compact sg_cameras.bin the app reads (and reads it back,
// for tests). Format version 2, little-endian:
//   header (32 bytes): magic "SGCM", u16 version, u16 flags (0), u32 build date, u32 data.gov.sg speed-camera list date,
//     u32 data.gov.sg mobile-site list date, u32 OSM date (all yyyymmdd, 0 = source missing), u32 records,
//     u32 CRC32 of the whole file except these 4 bytes (bytes 0-27, then 32 to the end; the loader refuses a mismatch)
//   records, sorted by latitude, longitude, then id, 20 bytes each (S126f: records of one source are never merged; an OSM
//     record is merged into the nearest data.gov.sg record within 50 m unless both bearings are known and over 45 apart):
//     i32 lat, i32 lon (micro-degrees, 1e-6 deg, about 0.11 m),
//     u8 type: bits 0-6 the type (0 fixed, 1 mobile, 2 red-light; a red-light camera warns like fixed, S126a), bit 7 the
//       red-light flag (set on a data.gov.sg camera that absorbed a red-light OSM record; always set on type 2),
//     u8 source bitmask (1 data.gov.sg speed list, 2 data.gov.sg mobile sites, 4 OSM; a merged camera has both),
//     u16 bearing in degrees 0-359 (0xFFFF = unknown): the direction of travel of the cars the camera enforces (S126g), not
//       the way the camera faces; it comes only from the road (S126h), so a numeric OSM tag without a one-way parent is unknown,
//     u64 camera id, the key for the per-camera mute. Bit 63 set: data.gov.sg, the low 62 bits are the first 8 bytes of
//       SHA-256 over "dataset id|row key|description|latitude|longitude", the coordinates rounded to 5 decimals (S126g; a repeated identical row gets "#n"
//       appended). Bit 63 clear: OSM, the low 62 bits are the OSM id and bit 62 is set for a way (not a node).
// "Police Speed Laser" cameras are stored as fixed. Version 1 had no id and no flag, and merged records of any source.

import crypto from 'node:crypto';

export const MAGIC = 'SGCM';
export const VERSION = 2;
export const HEADER_BYTES = 32;
export const RECORD_BYTES = 20;
export const BEARING_UNKNOWN = 0xffff;
export const SRC_SPEED = 1;
export const SRC_MOBILE = 2;
export const SRC_OSM = 4;
export const SPEED_DATASET = 'd_983804de2bc016f53e44031d85d1ec8a';
export const MOBILE_DATASET = 'd_e411f01a5ac504f88434d7a02388c9ce';

export const RED_FLAG = 0x80;
export const MERGE_METRES = 50;
export const CONFLICT_DEGREES = 45;
const DATAGOV_BIT = 1n << 63n;
const WAY_BIT = 1n << 62n;
const ID_MASK = WAY_BIT - 1n;

/** Id of a data.gov.sg record; `seen` counts repeats of an identical key so every id is unique. */
export function dataGovId(dataset, rowKey, description, rawLat, rawLon, seen) {
  const key = [dataset, rowKey, description, Number(rawLat).toFixed(5), Number(rawLon).toFixed(5)].join('|');
  const n = seen.get(key) || 0;
  seen.set(key, n + 1);
  const h = crypto.createHash('sha256').update(n ? `${key}#${n}` : key).digest();
  return DATAGOV_BIT | (h.readBigUInt64BE(0) & ID_MASK);
}

// Stored types: fixed 0, mobile 1, red-light 2 (laser is stored as fixed).
export const STORED_TYPE = { fixed: 0, laser: 0, mobile: 1, 'red-light': 2 };
export const TYPE_NAMES = ['fixed', 'mobile', 'red-light'];

const CARDINALS = {
  n: 0, nne: 22.5, ne: 45, ene: 67.5, e: 90, ese: 112.5, se: 135, sse: 157.5,
  s: 180, ssw: 202.5, sw: 225, wsw: 247.5, w: 270, wnw: 292.5, nw: 315, nnw: 337.5,
  north: 0, northeast: 45, east: 90, southeast: 135, south: 180, southwest: 225, west: 270, northwest: 315,
};

/** Bearing in whole degrees 0-359 from an OSM direction value (degrees or cardinal), or null when unknown. */
export function parseDirection(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (/^\d{1,3}(\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    return n > 360 ? null : Math.round(n) % 360;
  }
  const v = raw.replace(/[\s_-]/g, '');
  if (Object.hasOwn(CARDINALS, v)) return Math.round(CARDINALS[v]) % 360;
  return null; // "forward", "both", lists and anything else: not guessed
}

/** Minimal CSV line split with double-quote support. */
function splitCsv(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

/** data.gov.sg speed-camera CSV -> records. The direction is free text ("towards X"), so it is always unknown. */
export function parseSpeedCsv(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const head = splitCsv(lines[0]).map((h) => h.trim());
  const iType = head.indexOf('type_of_speed_camera');
  const iLat = head.indexOf('location_latitude');
  const iLon = head.indexOf('location_longitude');
  if (iType < 0 || iLat < 0 || iLon < 0) throw new Error('Speed camera CSV: columns not found');
  const iLoc = head.indexOf('location');
  const seen = new Map();
  const out = [];
  for (const line of lines.slice(1)) {
    const f = splitCsv(line);
    if (!f[iLat] || !f[iLon]) continue;
    const lat = Number(f[iLat]);
    const lon = Number(f[iLon]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const t = f[iType].toLowerCase();
    const kind = t.includes('laser') ? 'laser' : t.includes('mobile') ? 'mobile' : 'fixed';
    // The CSV has no row id, so the row key is the camera type text and the coordinates stand in for it.
    const id = dataGovId(SPEED_DATASET, f[iType], iLoc >= 0 ? f[iLoc] : '', f[iLat], f[iLon], seen);
    out.push({ lat, lon, kind, bearing: null, src: SRC_SPEED, id });
  }
  return out;
}

/** data.gov.sg mobile camera sites (GeoJSON points) -> records. Direction text is not used. */
export function parseMobileGeoJson(json) {
  const seen = new Map();
  const out = [];
  for (const f of json.features || []) {
    const c = f.geometry && f.geometry.type === 'Point' ? f.geometry.coordinates : null;
    if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) continue;
    const p = f.properties || {};
    const description = [p.ROAD_NAME, p.DIRECTION, p.DESCP].filter(Boolean).join(' / ');
    const id = dataGovId(MOBILE_DATASET, String(p.OBJECTID ?? p.ID ?? ''), description, String(c[1]), String(c[0]), seen);
    out.push({ lat: c[1], lon: c[0], kind: 'mobile', bearing: null, src: SRC_MOBILE, id });
  }
  return out;
}

/** Compass bearing in whole degrees 0-359 from a to b. */
export function bearingDegrees(a, b) {
  const k = Math.PI / 180;
  const y = (b.lon - a.lon) * Math.cos(((a.lat + b.lat) / 2) * k);
  const x = b.lat - a.lat;
  return (Math.round(Math.atan2(y, x) / k) + 360) % 360;
}

/** Bearing of the way at node index i, in the order of its nodes (S126b item 5), or null. */
function wayBearingAt(way, i) {
  const g = way.geometry;
  if (!g || g.length < 2 || !g[i]) return null;
  const from = g[Math.max(0, i - 1)];
  const to = g[Math.min(g.length - 1, i + 1)];
  return from && to && (from.lat !== to.lat || from.lon !== to.lon) ? bearingDegrees(from, to) : null;
}

/** 1 if a way's traffic runs along its node order, -1 against it, 0 if it is two-way (S126g: implied one-ways count). */
function oneWay(tags) {
  const o = String(tags.oneway ?? '').toLowerCase();
  if (['no', 'false', '0', 'reversible', 'alternating'].includes(o)) return 0; // S126h: these also stop an implied one-way
  if (o === '-1' || o === 'reverse') return -1;
  if (o === 'yes' || o === 'true' || o === '1') return 1;
  return tags.highway === 'motorway' || tags.highway === 'motorway_link' || tags.junction === 'roundabout' ? 1 : 0;
}

/**
 * Overpass response of highway=speed_camera (nodes, or ways with a centre) -> records. Parent ways in the same response
 * (with nodes and geometry) give the travel direction. The stored bearing is the direction of travel and comes only from
 * the road (S126g table, amended by S126h): a one-way parent decides it; on a two-way parent forward/backward use the
 * way's bearing (backward +180); a number on a two-way road or with no parent, and everything else, is unknown.
 */
export function parseOsm(json) {
  const parents = new Map(); // node id -> [{ way, index }]
  for (const e of json.elements || []) {
    if (e.type !== 'way' || !Array.isArray(e.nodes) || !e.geometry) continue;
    e.nodes.forEach((id, index) => {
      if (!parents.has(id)) parents.set(id, []);
      parents.get(id).push({ way: e, index });
    });
  }
  const out = [];
  for (const e of json.elements || []) {
    const t = e.tags || {};
    if (t.highway !== 'speed_camera') continue;
    const lat = e.lat ?? (e.center && e.center.lat);
    const lon = e.lon ?? (e.center && e.center.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const red = t.enforcement === 'red_light_camera' || t.enforcement === 'traffic_signals' || t.speed_camera === 'traffic_signals';
    const mobile = /mobile/i.test(t.description || '') || /mobile/i.test(t.name || '');
    // S126h row 10: the first tag present decides alone; the second is never consulted.
    const first = [t['camera:direction'], t.direction].find((v) => typeof v === 'string' && v.trim() !== '');
    const tag = parseDirection(first);
    const word = typeof first === 'string' ? first.trim().toLowerCase() : '';
    const isWord = word === 'forward' || word === 'backward';
    let bearing = null;
    if (tag !== null || isWord) {
      const parent = e.type === 'node' ? (parents.get(e.id) || []).sort((a, b) => a.way.id - b.way.id)[0] : null;
      const wb = parent ? wayBearingAt(parent.way, parent.index) : null;
      const dir = parent && wb !== null ? oneWay(parent.way.tags || {}) : 0;
      if (dir !== 0) bearing = dir === 1 ? wb : (wb + 180) % 360; // rows 1 and 4
      else if (isWord && wb !== null) bearing = word === 'forward' ? wb : (wb + 180) % 360; // rows 5 and 6
      // rows 2 and 3 (a number, no one-way parent) and row 7 stay unknown (S126h)
    }
    const id = (BigInt(e.id) & ID_MASK) | (e.type === 'node' ? 0n : WAY_BIT);
    out.push({ lat, lon, kind: red ? 'red-light' : mobile ? 'mobile' : 'fixed', bearing, src: SRC_OSM, id });
  }
  return out;
}

/** Distance in metres (equirectangular; good to centimetres over 50 m). */
export function distanceMetres(a, b) {
  const R = 6371008.8;
  const k = Math.PI / 180;
  const dy = (b.lat - a.lat) * k * R;
  const dx = (b.lon - a.lon) * k * R * Math.cos(((a.lat + b.lat) / 2) * k);
  return Math.hypot(dx, dy);
}

export function countByKind(records) {
  const c = { fixed: 0, laser: 0, mobile: 0, 'red-light': 0 };
  for (const r of records) c[r.kind]++;
  return c;
}

/**
 * Puts the records in the file order (latitude, longitude, then id) and checks the ids are unique. The order does not
 * depend on the input order.
 */
export function arrange(records) {
  const micro = (r) => [Math.round(r.lat * 1e6), Math.round(r.lon * 1e6)];
  const sorted = [...records].sort((a, b) => {
    const [la, oa] = micro(a);
    const [lb, ob] = micro(b);
    return la - lb || oa - ob || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  const ids = new Set();
  for (const r of sorted) {
    if (ids.has(r.id)) throw new Error(`Duplicate camera id ${r.id}`);
    ids.add(r.id);
  }
  return sorted;
}

/** Pairs of records from the same source within `metres`. They are never merged; the user can mute them. */
export function sameSourcePairs(records, metres) {
  let n = 0;
  for (let i = 0; i < records.length; i++) {
    for (let j = i + 1; j < records.length; j++) {
      if (records[i].src === records[j].src && distanceMetres(records[i], records[j]) <= metres) n++;
    }
  }
  return n;
}

const angleBetween = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};
/** True unless both bearings are known and more than CONFLICT_DEGREES apart. */
const compatible = (a, b) => a === null || b === null || angleBetween(a, b) <= CONFLICT_DEGREES;
const idOrder = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Merges across sources only (S126f). Records of one source are never merged, and the two data.gov.sg datasets do not
 * merge with each other. An OSM record merges into a data.gov.sg record within `metres` unless both bearings are known and
 * over CONFLICT_DEGREES apart. Candidate pairs are taken nearest first (ties by id), so the result does not depend on the
 * input order. Each data.gov.sg record takes at most one OSM record and each OSM record merges at most once; an OSM record
 * that loses its candidate goes to its next candidate within `metres`, or stands alone, so both directions of a road
 * survive (S126f, S126g). A merged camera keeps the data.gov.sg type, id and position, takes the OSM bearing if its own is
 * unknown, ORs the sources, and gets `red` if the OSM member is red-light. Every record comes back with a `red` field.
 */
export function merge(records, metres = MERGE_METRES) {
  const gov = records.filter((r) => r.src & (SRC_SPEED | SRC_MOBILE)).map((r) => ({ ...r, red: false }));
  const osm = records.filter((r) => !(r.src & (SRC_SPEED | SRC_MOBILE)));
  const pairs = [];
  for (const o of osm) {
    for (const g of gov) {
      const d = distanceMetres(g, o);
      if (d <= metres && compatible(g.bearing, o.bearing)) pairs.push({ d, o, g });
    }
  }
  pairs.sort((a, b) => a.d - b.d || idOrder(a.o.id, b.o.id) || idOrder(a.g.id, b.g.id));
  const merged = new Set();
  const taken = new Set();
  for (const { o, g } of pairs) {
    if (merged.has(o) || taken.has(g)) continue;
    g.src |= o.src;
    if (g.bearing === null) g.bearing = o.bearing;
    if (o.kind === 'red-light') g.red = true;
    merged.add(o);
    taken.add(g);
  }
  const alone = osm.filter((o) => !merged.has(o)).map((o) => ({ ...o, red: o.kind === 'red-light' }));
  return [...gov, ...alone];
}

/** yyyymmdd number from an ISO timestamp, or 0. */
export function dateNumber(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? Number(m[1] + m[2] + m[3]) : 0;
}

let crcTable;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
      crcTable[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const fileCrc = (buf) => crc32(Buffer.concat([buf.subarray(0, 28), buf.subarray(HEADER_BYTES)]));

/** dates: { build, speed, mobile, osm } as yyyymmdd numbers. */
export function encode(records, dates) {
  const sorted = arrange(records);
  const buf = Buffer.alloc(HEADER_BYTES + sorted.length * RECORD_BYTES);
  buf.write(MAGIC, 0, 'latin1');
  buf.writeUInt16LE(VERSION, 4);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt32LE(dates.build, 8);
  buf.writeUInt32LE(dates.speed || 0, 12);
  buf.writeUInt32LE(dates.mobile || 0, 16);
  buf.writeUInt32LE(dates.osm || 0, 20);
  buf.writeUInt32LE(sorted.length, 24);
  let o = HEADER_BYTES;
  for (const r of sorted) {
    buf.writeInt32LE(Math.round(r.lat * 1e6), o);
    buf.writeInt32LE(Math.round(r.lon * 1e6), o + 4);
    buf.writeUInt8(STORED_TYPE[r.kind] | (r.red || r.kind === 'red-light' ? RED_FLAG : 0), o + 8);
    buf.writeUInt8(r.src, o + 9);
    buf.writeUInt16LE(r.bearing === null ? BEARING_UNKNOWN : r.bearing, o + 10);
    buf.writeBigUInt64LE(r.id, o + 12);
    o += RECORD_BYTES;
  }
  buf.writeUInt32LE(fileCrc(buf), 28);
  return buf;
}

export function decode(buf) {
  if (buf.length < HEADER_BYTES || buf.toString('latin1', 0, 4) !== MAGIC) throw new Error('Not a camera file');
  const version = buf.readUInt16LE(4);
  if (version !== VERSION) throw new Error(`Camera file version ${version} not supported`);
  const count = buf.readUInt32LE(24);
  if (buf.length !== HEADER_BYTES + count * RECORD_BYTES) throw new Error('Camera file length does not match');
  if (fileCrc(buf) !== buf.readUInt32LE(28)) throw new Error('Camera file CRC does not match');
  const dates = { build: buf.readUInt32LE(8), speed: buf.readUInt32LE(12), mobile: buf.readUInt32LE(16), osm: buf.readUInt32LE(20) };
  const records = [];
  for (let i = 0, o = HEADER_BYTES; i < count; i++, o += RECORD_BYTES) {
    const b = buf.readUInt16LE(o + 10);
    records.push({
      lat: buf.readInt32LE(o) / 1e6,
      lon: buf.readInt32LE(o + 4) / 1e6,
      type: TYPE_NAMES[buf.readUInt8(o + 8) & 0x7f],
      red: (buf.readUInt8(o + 8) & RED_FLAG) !== 0,
      src: buf.readUInt8(o + 9),
      bearing: b === BEARING_UNKNOWN ? null : b,
      id: buf.readBigUInt64LE(o + 12),
    });
  }
  return { version, dates, records };
}
