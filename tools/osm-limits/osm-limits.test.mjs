import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMaxspeed, parseOneway, parseZones, isSchoolZone, encode, decode, cellRecords, crc32, SERVICE_CLASSES, MAX_SEGMENTS, CELL_MICRO } from './osm-limits.mjs';

test('maxspeed values', () => {
  const cases = [
    ['50', 50], ['50 km/h', 50], ['50km/h', 50], ['60 kmh', 60], [' 70 ', 70], ['SG:urban', 50], ['sg:URBAN', 50],
    ['none', 0], ['signals', 0], ['walk', 0], ['', 0], ['30 mph', 48], ['80;60', 80], ['4', 0], ['151', 0],
    ['5', 5], ['150', 150], ['fifty', 0], ['50 knots', 0], [undefined, 0], [50, 0],
  ];
  for (const [input, expected] of cases) assert.equal(parseMaxspeed(input), expected, String(input));
});

test('oneway tags and implied directions', () => {
  assert.equal(parseOneway({ highway: 'primary' }), 0);
  assert.equal(parseOneway({ highway: 'primary', oneway: 'yes' }), 1);
  assert.equal(parseOneway({ highway: 'primary', oneway: '-1' }), 2);
  assert.equal(parseOneway({ highway: 'primary', oneway: 'reverse' }), 2);
  assert.equal(parseOneway({ highway: 'motorway' }), 1);
  assert.equal(parseOneway({ highway: 'motorway', oneway: 'no' }), 0);
  assert.equal(parseOneway({ highway: 'residential', junction: 'roundabout' }), 1);
});

function way(id, highway, maxspeed, points) {
  return { type: 'way', id, tags: { highway, ...(maxspeed ? { maxspeed } : {}) }, geometry: points.map(([lat, lon]) => ({ lat, lon })) };
}

test('encode and decode round trip exactly to 1e-6 degrees', () => {
  const pts = [];
  let lat = 1.29;
  let lon = 103.85;
  for (let i = 0; i < 70; i++) {
    lat += (((i * 37) % 11) - 5) * 0.00007;
    lon += 0.0002 + ((i * 13) % 7) * 0.00001;
    pts.push([Number(lat.toFixed(7)), Number(lon.toFixed(7))]);
  }
  const { buffer, stats } = encode([way(900, 'primary', '60', pts), way(12, 'residential', null, [[1.3, 103.8], [1.3002, 103.8003]])], 20261103);
  assert.equal(stats.ways, 2);
  const d = decode(buffer);
  assert.equal(d.header.dataDate, 20261103);
  assert.equal(d.header.ways, 2);
  assert.equal(d.header.records, d.records.length);
  assert.equal(d.header.nodes, d.records.reduce((n, r) => n + r.nodes.length, 0));
  assert.deepEqual(d.records.map((r) => r.id), [12, 900, 900, 900, 900, 900]);
  const joined = [];
  for (const r of d.records.filter((x) => x.id === 900)) {
    assert.ok(r.nodes.length - 1 <= MAX_SEGMENTS);
    joined.push(...(joined.length ? r.nodes.slice(1) : r.nodes));
  }
  assert.deepEqual(joined, pts.map(([a, o]) => [Math.round(a * 1e6), Math.round(o * 1e6)]));
  assert.equal(d.records[1].limit, 60);
  assert.equal(d.records[0].limit, 0);
});

test('grid lists every record near each segment', () => {
  const { buffer } = encode([way(1, 'primary', '70', [[1.3, 103.8], [1.3, 103.81]])], 20261103);
  const d = decode(buffer);
  const { lat0, lon0, cols } = d.header;
  for (let lon = 103.8; lon <= 103.81; lon += 0.0003) {
    const c = Math.floor((Math.round(lon * 1e6) - lon0) / CELL_MICRO);
    const r = Math.floor((1300000 - lat0) / CELL_MICRO);
    assert.ok(cellRecords(d, r * cols + c).includes(0), `cell ${r},${c}`);
  }
});

test('drops other classes, repeated ids and degenerate geometry', () => {
  const { stats } = encode([
    way(1, 'footway', '50', [[1.3, 103.8], [1.301, 103.8]]),
    way(2, 'primary', '50', [[1.3, 103.8], [1.3, 103.8]]),
    way(3, 'primary', '50', [[1.3, 103.8], [1.301, 103.8]]),
    way(3, 'primary', '50', [[1.3, 103.8], [1.301, 103.8]]),
  ], 0);
  assert.equal(stats.ways, 1);
  assert.equal(stats.droppedClass, 1);
  assert.equal(stats.droppedGeometry, 1);
  assert.equal(stats.droppedDuplicate, 1);
});

test('decode refuses a damaged file', () => {
  const { buffer } = encode([way(1, 'primary', '70', [[1.3, 103.8], [1.3, 103.81]])], 1);
  assert.throws(() => decode(buffer.subarray(0, buffer.length - 1)));
  assert.throws(() => decode(Buffer.from('nope')));
});

function tagged(id, tags) {
  return { type: 'way', id, tags: { highway: 'primary', ...tags }, geometry: [{ lat: 1.3, lon: 103.8 }, { lat: 1.3, lon: 103.81 }] };
}

test('school zone ways are 40 all day', () => {
  const cases = [
    [{ maxspeed: '60', 'maxspeed:conditional': '40 @ (Mo-Su 06:30-07:45, 12:00-14:30; PH off; SH off)' }, 40],
    [{ maxspeed: '60', 'maxspeed:conditional': '40 @ (school hours)' }, 40],
    [{ maxspeed: '60', hazard: 'school_zone' }, 40],
    [{ maxspeed: '60', school_zone: 'yes' }, 40],
    [{ maxspeed: '60', school_zone: 'no' }, 60],
    [{ maxspeed: '30', hazard: 'school_zone' }, 30],
    [{ maxspeed: '30', 'maxspeed:conditional': '40 @ (school hours)' }, 30],
    [{ hazard: 'school_zone' }, 40],
    [{ maxspeed: '60', 'maxspeed:conditional': '40 @ wet' }, 60],
    [{ maxspeed: '60', 'maxspeed:conditional': '30 @ (Mo-Su 06:30-07:45)' }, 60],
    [{ maxspeed: '60', hazard: 'silver_zone' }, 60],
    [{}, 0],
  ];
  for (const [tags, expected] of cases) {
    const d = decode(encode([tagged(1, tags)], 1).buffer);
    assert.equal(d.records[0].limit, expected, JSON.stringify(tags));
  }
});

test('checksum covers the header and the payload and the decoder checks it', () => {
  const { buffer } = encode([way(1, 'primary', '70', [[1.3, 103.8], [1.3, 103.81]])], 1);
  assert.equal(decode(buffer).records[0].limit, 70);
  for (const at of [25, 48, 50, buffer.length - 1]) {
    const bad = Buffer.from(buffer);
    bad[at] ^= 1;
    assert.throws(() => decode(bad), /checksum/, `byte ${at}`);
  }
});

test('the encoder never writes a limit above 150', () => {
  const d = decode(encode([tagged(1, { maxspeed: '151' })], 1).buffer);
  assert.equal(d.records[0].limit, 0);
});

function square(w, s, e, n) {
  return [[w, s], [e, s], [e, n], [w, n], [w, s]];
}

function zonesOf(...polygons) {
  return parseZones({
    features: polygons.map((p, i) => ({
      properties: { Description: `<th>SITENAME</th> <td>School ${i}</td>` },
      geometry: { type: 'Polygon', coordinates: p },
    })),
  });
}

/** The limit the file gives at a longitude along a straight east-west way at lat 1.3. */
function limitAtLon(buffer, lon) {
  const x = Math.round(lon * 1e6);
  for (const r of decode(buffer).records) {
    const los = r.nodes.map((n) => n[1]);
    if (Math.min(...los) <= x && x <= Math.max(...los)) {
      const mid = (Math.min(...los) + Math.max(...los)) / 2;
      if (Math.abs(x - mid) <= (Math.max(...los) - Math.min(...los)) / 2 - 1) return r.limit;
    }
  }
  return null;
}

const road = (id, limit) => way(id, 'primary', limit, [[1.3, 103.8], [1.3, 103.805], [1.3, 103.809], [1.3, 103.811], [1.3, 103.815], [1.3, 103.82]]);
const zone = zonesOf([square(103.809, 1.299, 103.811, 1.301)]);

test('a way inside a school-zone polygon becomes 40', () => {
  const small = way(1, 'residential', '60', [[1.3, 103.8095], [1.3, 103.8105]]);
  const { buffer } = encode([small, way(2, 'residential', null, [[1.3, 103.8095], [1.3, 103.8105]])], 1, zone);
  assert.deepEqual(decode(buffer).records.map((r) => r.limit), [40, 40]);
});

test('a long way is 40 only inside the polygon', () => {
  const { buffer, stats } = encode([road(5, '70')], 1, zone);
  assert.equal(limitAtLon(buffer, 103.81), 40);
  assert.equal(limitAtLon(buffer, 103.8095), 40);
  assert.equal(limitAtLon(buffer, 103.8105), 40);
  assert.equal(limitAtLon(buffer, 103.805), 70);
  assert.equal(limitAtLon(buffer, 103.815), 70);
  assert.equal(limitAtLon(buffer, 103.802), 70);
  assert.equal(stats.ways, 1);
  assert.equal(stats.zoneChanged, 1);
});

test('a 30 way inside a polygon stays 30', () => {
  const { buffer } = encode([road(5, '30')], 1, zone);
  assert.equal(limitAtLon(buffer, 103.81), 30);
});

test('a way outside every polygon is unchanged', () => {
  const far = way(6, 'primary', '60', [[1.35, 103.9], [1.35, 103.91]]);
  const withZones = encode([far, road(5, '70')], 1, zone);
  const without = encode([far, road(5, '70')], 1);
  assert.equal(decode(withZones.buffer).records.filter((r) => r.id === 6).length, 1);
  assert.equal(decode(withZones.buffer).records.find((r) => r.id === 6).limit, 60);
  assert.equal(decode(without.buffer).records.length, 2);
  assert.equal(decode(withZones.buffer).records.length, 4);
});

test('a polygon with a hole leaves the hole outside', () => {
  const holed = zonesOf([square(103.805, 1.299, 103.815, 1.301), square(103.809, 1.2995, 103.811, 1.3005)]);
  const { buffer } = encode([road(5, '70')], 1, holed);
  assert.equal(limitAtLon(buffer, 103.807), 40);
  assert.equal(limitAtLon(buffer, 103.813), 40);
  assert.equal(limitAtLon(buffer, 103.81), 70);
});

test('school_zone=No in any case is not a school zone', () => {
  assert.equal(isSchoolZone({ school_zone: 'No' }), false);
  assert.equal(isSchoolZone({ school_zone: 'NO' }), false);
  assert.equal(isSchoolZone({ school_zone: 'yes' }), true);
});

const over = (id, highway, extra) => ({ ...way(id, highway, '70', [[1.3, 103.8095], [1.3, 103.8105]]), tags: { highway, maxspeed: '70', ...extra } });
const limitOf = (w) => decode(encode([w], 1, zone).buffer).records.map((r) => r.limit);

test('a bridge, tunnel, covered or layered way over a polygon is not lowered', () => {
  assert.deepEqual(limitOf(over(1, 'primary', { bridge: 'yes' })), [70]);
  assert.deepEqual(limitOf(over(2, 'primary', { tunnel: 'yes' })), [70]);
  assert.deepEqual(limitOf(over(3, 'primary', { covered: 'yes' })), [70]);
  assert.deepEqual(limitOf(over(4, 'primary', { layer: '1' })), [70]);
  assert.deepEqual(limitOf(over(5, 'primary', { layer: '-1' })), [70]);
  assert.deepEqual(limitOf(over(6, 'primary', { bridge: 'viaduct' })), [70]);
});

test('bridge=no, tunnel=no and layer=0 do not exempt a way', () => {
  assert.deepEqual(limitOf(over(1, 'primary', { bridge: 'no', tunnel: 'no', layer: '0' })), [40]);
});

test('motorway and slip roads over a polygon are not lowered, ground trunk is', () => {
  assert.deepEqual(limitOf(over(1, 'motorway')), [70]);
  assert.deepEqual(limitOf(over(2, 'trunk_link')), [70]);
  assert.deepEqual(limitOf(over(3, 'primary_link')), [70]);
  assert.deepEqual(limitOf(over(4, 'trunk')), [40]);
  assert.deepEqual(limitOf(over(5, 'secondary')), [40]);
});

test('a long segment is cut at the polygon edge to within 1 m', () => {
  const long = way(7, 'primary', '70', [[1.3, 103.8], [1.3, 103.82]]);
  const recs = decode(encode([long], 1, zone).buffer).records;
  assert.deepEqual(recs.map((r) => r.limit), [70, 40, 70]);
  assert.ok(Math.abs(recs[0].nodes[recs[0].nodes.length - 1][1] - 103809000) <= 9);
  assert.ok(Math.abs(recs[1].nodes[0][1] - 103809000) <= 9);
  assert.ok(Math.abs(recs[1].nodes[recs[1].nodes.length - 1][1] - 103811000) <= 9);
  assert.equal(recs[2].nodes[0][1], recs[1].nodes[recs[1].nodes.length - 1][1]);
});

const named = (id, name, lon0, lon1) => ({ ...way(id, 'primary', '70', [[1.3, lon0], [1.3, lon1]]), tags: { highway: 'primary', maxspeed: '70', name } });
const limitsOf = (ways) => decode(encode(ways, 1, zone).buffer).records.map((r) => r.limit);

test('a 17 m clip of a polygon edge is not lowered', () => {
  const clip = way(8, 'primary', '70', [[1.3, 103.8], [1.3, 103.809153]]);
  const { buffer, stats } = encode([clip], 1, zone);
  assert.deepEqual(decode(buffer).records.map((r) => r.limit), [70]);
  assert.equal(stats.zoneChanged, 0);
});

test('a 35 m stretch inside a polygon is lowered', () => {
  const stretch = way(8, 'primary', '70', [[1.3, 103.8], [1.3, 103.809315]]);
  assert.deepEqual(limitsOf([stretch]), [70, 40]);
});

test('pieces of one named road add up: 20 m and 15 m make 35 m, so both are lowered', () => {
  const a = named(1, 'Chestnut Drive', 103.80982, 103.81);
  const b = named(2, 'Chestnut Drive', 103.8101, 103.810234);
  assert.deepEqual(limitsOf([a, b]), [40, 40]);
  assert.deepEqual(limitsOf([a, named(2, 'Other Road', 103.8101, 103.810234)]), [70, 70]);
});

test('an unnamed road is counted by way, not pooled with other unnamed ways', () => {
  const a = way(1, 'primary', '70', [[1.3, 103.80982], [1.3, 103.81]]);
  const b = way(2, 'primary', '70', [[1.3, 103.8101], [1.3, 103.810234]]);
  assert.deepEqual(limitsOf([a, b]), [70, 70]);
});

// ---- format version 3: road names and stretch ids ----

const nw = (id, name, limit, a, b) => ({ type: 'way', id, tags: { highway: 'primary', ...(name ? { name } : {}), ...(limit ? { maxspeed: limit } : {}) }, geometry: [a, b].map(([lat, lon]) => ({ lat, lon })) });

/** Named ways in a chain, plus lookalikes that must not join it. */
const chain = () => [
  nw(1, 'Main Road', '60', [1.30, 103.80], [1.30, 103.81]),
  nw(2, 'Main Road', '60', [1.30, 103.81], [1.30, 103.82]),
  nw(3, 'Main Road', '70', [1.30, 103.82], [1.30, 103.83]),
  nw(4, 'Side Road', '60', [1.30, 103.83], [1.30, 103.84]),
  nw(5, 'Main Road', '70', [1.30, 103.83], [1.30, 103.84]),
  nw(6, null, '60', [1.31, 103.80], [1.31, 103.81]),
  nw(7, null, '60', [1.31, 103.81], [1.31, 103.82]),
  nw(8, 'Café 路', '60', [1.32, 103.80], [1.32, 103.81]),
];

test('v3 round trip: names sorted by way count, stretches never mix names or limits', () => {
  const d = decode(encode(chain(), 1, [], { version: 3 }).buffer);
  assert.equal(d.header.version, 3);
  assert.deepEqual(d.names, ['Main Road', 'Café 路', 'Side Road']);
  assert.deepEqual(d.records.map((r) => r.name), ['Main Road', 'Main Road', 'Main Road', 'Side Road', 'Main Road', '', '', 'Café 路']);
  const s = d.records.map((r) => r.stretch);
  assert.equal(s[0], s[1]);
  assert.notEqual(s[1], s[2]);
  assert.equal(s[2], s[4]);
  assert.notEqual(s[2], s[3]);
  assert.notEqual(s[5], s[6]);
  assert.equal(new Set(s).size, 6);
  const limit = new Map();
  const name = new Map();
  for (const r of d.records) {
    assert.equal(limit.get(r.stretch) ?? r.limit, r.limit);
    assert.equal(name.get(r.stretch) ?? r.name, r.name);
    limit.set(r.stretch, r.limit);
    name.set(r.stretch, r.name);
  }
});

test('v3 stats count names and stretches', () => {
  const { stats } = encode(chain(), 1, [], { version: 3 });
  assert.equal(stats.names, 3);
  assert.equal(stats.stretches, 6);
  assert.equal(stats.largestStretchWays, 2);
});

test('v2 can still be written and read, with no names, and holds the same records as v3', () => {
  const d2 = decode(encode(chain(), 1, [], { version: 2 }).buffer);
  const d3 = decode(encode(chain(), 1, [], { version: 3 }).buffer);
  const plain = (d) => d.records.map(({ id, limit, oneway, nodes }) => ({ id, limit, oneway, nodes }));
  assert.equal(d2.header.version, 2);
  assert.equal(d2.names, undefined);
  assert.equal(d2.records[0].name, undefined);
  assert.deepEqual(plain(d2), plain(d3));
  assert.deepEqual(d2.cells, d3.cells);
});

const cacheDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '.cache');
const haveCache = fs.existsSync(path.join(cacheDir, 'singapore-roads.json')) && fs.existsSync(path.join(cacheDir, 'lta-school-zone.geojson'));

test('the Singapore data decodes to the same records and grid in v2 and v3, and stretches are pure', { skip: !haveCache && 'no .cache' }, () => {
  const data = JSON.parse(fs.readFileSync(path.join(cacheDir, 'singapore-roads.json'), 'utf8'));
  const ways = data.elements.filter((e) => e.type === 'way' && !SERVICE_CLASSES.includes(e.tags.highway));
  const zones = parseZones(JSON.parse(fs.readFileSync(path.join(cacheDir, 'lta-school-zone.geojson'), 'utf8')));
  const v3 = encode(ways, 1, zones, { version: 3 });
  const d3 = decode(v3.buffer);
  const d2 = decode(encode(ways, 1, zones, { version: 2 }).buffer);
  assert.equal(d3.records.length, d2.records.length);
  for (let i = 0; i < d2.records.length; i++) {
    const a = d2.records[i];
    const b = d3.records[i];
    assert.ok(a.id === b.id && a.limit === b.limit && a.oneway === b.oneway && a.nodes.length === b.nodes.length && a.nodes.every((n, k) => n[0] === b.nodes[k][0] && n[1] === b.nodes[k][1]), `record ${i}`);
  }
  assert.deepEqual(d2.cells, d3.cells);
  const names = new Map();
  for (const r of d3.records) {
    assert.equal(names.get(r.stretch) ?? r.name, r.name);
    names.set(r.stretch, r.name);
  }
  console.log(`# ${v3.buffer.length} bytes, ${d3.records.length} records, ${JSON.stringify({ names: v3.stats.names, stretches: v3.stats.stretches, largestStretchWays: v3.stats.largestStretchWays })}`);
});

test('a corrupt v3 names section is refused', () => {
  const good = encode(chain(), 1, [], { version: 3 }).buffer;
  const at = good.indexOf(Buffer.from('Main Road'));
  const refix = (b) => { b.writeUInt32LE(crc32(Buffer.concat([b.subarray(0, 44), b.subarray(48)])), 44); return b; };
  decode(refix(Buffer.from(good)));
  const longLen = Buffer.from(good); longLen[at - 1] = 0x7f;
  assert.throws(() => decode(refix(longLen)));
  const badIdx = Buffer.from(good); badIdx[good.length - 16] = 99; // the first record's name index (8 of them, then 8 stretch deltas)
  assert.throws(() => decode(refix(badIdx)), /name/);
  const badUtf = Buffer.from(good); badUtf[at] = 0xff;
  assert.throws(() => decode(refix(badUtf)), /utf|name/i);
  assert.throws(() => decode(refix(Buffer.from(good.subarray(0, good.length - 3)))));
});

// ---- format version 4: sparse grid, one file for Singapore and Peninsular Malaysia ----

const myWay = (id, highway, maxspeed, points) => ({ ...way(id, highway, maxspeed, points), my: true });

test('v4 is the default version and the grid lists only non-empty cells (case 6)', () => {
  const ways = [way(1, 'primary', '70', [[1.3, 103.8], [1.3, 103.8003]]), way(2, 'primary', '70', [[1.4, 103.9], [1.4, 103.9003]])];
  const e = encode(ways, 1);
  const d = decode(e.buffer);
  assert.equal(d.header.version, 4);
  assert.ok(d.cells instanceof Map);
  assert.ok(d.cells.size > 0 && d.cells.size < 50, `non-empty cells ${d.cells.size}`);
  assert.ok(d.header.cols * d.header.rows > 40 * d.cells.size, 'the bounding box is mostly empty');
  assert.ok(e.buffer.length < 2000, `sparse file is small: ${e.buffer.length}`);
  assert.deepEqual(cellRecords(d, 5), []);
  assert.ok(cellRecords(d, [...d.cells.keys()][0]).length > 0);
});

test('v4 grid keys ascend and every cell has records', () => {
  const d = decode(encode(chain(), 1).buffer);
  let prev = -1;
  for (const [k, list] of d.cells) {
    assert.ok(k > prev);
    assert.ok(list.length > 0);
    prev = k;
  }
});

test('Malaysian ways: tagged and flagged, no zones, far untagged ones dropped; Singapore untagged kept (cases 2, 3)', () => {
  const zone = parseZones({ features: [{ properties: {}, geometry: { type: 'Polygon', coordinates: [[[103.79, 1.29], [103.81, 1.29], [103.81, 1.31], [103.79, 1.31], [103.79, 1.29]]] } }] });
  const ways = [
    way(1, 'residential', null, [[1.2, 103.7], [1.2, 103.701]]),
    myWay(2, 'primary', '90', [[3.1, 101.7], [3.1, 101.701]]),
    myWay(3, 'residential', null, [[3.2, 101.7], [3.2, 101.701]]),
    myWay(4, 'residential', 'none', [[3.3, 101.7], [3.3, 101.701]]),
    myWay(5, 'primary', '90', [[1.3, 103.795], [1.3, 103.805]]),
  ];
  const e = encode(ways, 1, zone);
  const d = decode(e.buffer);
  assert.deepEqual(d.records.map((r) => [r.id, r.limit, r.my]), [[1, 0, false], [2, 90, true], [5, 90, true]]);
  assert.equal(e.stats.droppedUntaggedMY, 2);
  assert.equal(e.stats.myWays, 2);
});

test('a Malaysian way cannot be written into an older format', () => {
  assert.throws(() => encode([myWay(2, 'primary', '90', [[3.1, 101.7], [3.1, 101.701]])], 1, [], { version: 3 }), /Malaysia/);
});

test('a Malaysian record with limit 0 is a no-limit record; its name and stretch entries are not in the file', () => {
  const named = (id, hw, ms, points) => ({ ...myWay(id, hw, ms, points), tags: { highway: hw, name: 'Jalan Satu', ...(ms ? { maxspeed: ms } : {}) } });
  const e = encode([named(2, 'primary', '90', [[3.1, 101.7], [3.1, 101.703]]), named(3, 'residential', null, [[3.10005, 101.7], [3.10005, 101.703]])], 1);
  const d = decode(e.buffer);
  assert.deepEqual(d.records.map((r) => [r.id, r.limit, r.my, r.name, r.stretch]), [[2, 90, true, 'Jalan Satu', 0], [3, 0, true, '', -1]]);
  assert.equal(e.stats.noLimitWays, 1);
  assert.deepEqual(d.names, ['Jalan Satu']);
  // A tagged record zeroed has no name entry any more: the bytes left in the names section are refused
  const b = Buffer.from(e.buffer);
  b[49] = 0; // first record: id delta (1 byte), limit
  b.writeUInt32LE(crc32(Buffer.concat([b.subarray(0, 44), b.subarray(48)])), 44);
  assert.throws(() => decode(b), /trailing|stretch|names/);
});

/** Metres to degrees at 3.1 N, for the near-a-tagged-road fixtures. */
const COS31 = Math.cos((3.1 * Math.PI) / 180);
const dLat = (m) => m / 111195;
const dLon = (m) => m / (111195 * COS31);

function nearFixture() {
  return [
    myWay(100, 'primary', '90', [[3.1, 101.7], [3.1, 101.7 + dLon(600)]]),
    myWay(101, 'residential', null, [[3.1 + dLat(15), 101.7], [3.1 + dLat(15), 101.7 + dLon(600)]]), // beside, 15 m north
    myWay(102, 'residential', null, [[3.1 - dLat(200), 101.7 + dLon(300)], [3.1 + dLat(200), 101.7 + dLon(300)]]), // crossing
    myWay(103, 'motorway_link', null, [[3.1, 101.7 + dLon(600)], [3.1 + dLat(10), 101.7 + dLon(700)], [3.1 + dLat(40), 101.7 + dLon(800)], [3.1 + dLat(90), 101.7 + dLon(900)]]), // a ramp joining the end
    myWay(104, 'residential', null, [[3.1 + dLat(500), 101.7], [3.1 + dLat(500), 101.7 + dLon(600)]]), // far
    myWay(105, 'tertiary', 'none', [[3.1 - dLat(25), 101.7], [3.1 - dLat(25), 101.7 + dLon(600)]]), // beside, 25 m south, maxspeed=none
    myWay(106, 'residential', null, [[3.1 + dLat(70), 101.7], [3.1 + dLat(70), 101.7 + dLon(600)]]), // 70 m north: out of reach
  ];
}

test('S125d: untagged Malaysian ways beside, crossing and joining a tagged one are kept as no-limit records, clipped to the near part', () => {
  const e = encode(nearFixture(), 1);
  const d = decode(e.buffer);
  const by = (id) => d.records.filter((r) => r.id === id);
  for (const id of [101, 102, 103, 105]) assert.ok(by(id).length && by(id).every((r) => r.my && r.limit === 0 && r.name === '' && r.stretch === -1), `way ${id}`);
  assert.deepEqual(by(104), []);
  assert.deepEqual(by(106), []);
  assert.equal(e.stats.noLimitWays, 4);
  assert.equal(e.stats.droppedUntaggedMY, 2);
  assert.equal(by(100)[0].limit, 90);
  // The beside way is whole; the crossing way keeps 30 m (plus a piece) each side of the tagged road, the ramp its first 30 m
  assert.equal(by(101).reduce((n, r) => n + r.nodes.length - 1, 0), 1);
  const cross = Math.max(...by(102).flatMap((r) => r.nodes.map(([la]) => Math.abs((la * 1e-6 - 3.1) * 111195))));
  assert.ok(cross > 29 && cross < 41, `crossing reaches ${cross} m`);
  const ramp = Math.max(...by(103).flatMap((r) => r.nodes.map(([, lo]) => Math.max(0, (lo * 1e-6 - (101.7 + dLon(600))) * 111195 * COS31))));
  assert.ok(ramp > 29 && ramp < 41, `ramp reaches ${ramp} m`);
  assert.equal(by(103)[0].oneway, 1); // motorway_link is one way, kept with the Malaysian flag
  // The lookup the app does: a fix on an untagged road beside the tagged one finds the untagged road
  const hit = (lat, lon, r = 5) => nodeLookup(d, lat, lon, r);
  for (const [lat, lon] of [[3.1 + dLat(15), 101.7 + dLon(100)], [3.1 + dLat(12), 101.7 + dLon(100)], [3.1 + dLat(10), 101.7 + dLon(300)], [3.1 + dLat(1.5), 101.7 + dLon(610)]]) {
    const h = hit(lat, lon);
    assert.ok(h && h.rec.my && h.rec.limit === 0, `no limit at ${lat},${lon}`);
  }
  assert.equal(hit(3.1, 101.7 + dLon(100)).rec.id, 100);
  assert.equal(hit(3.1 + dLat(15), 101.7 + dLon(100)).rec.id, 101);
});

test('S125d: the near distance sets how much of an untagged way is kept', () => {
  const kept = (nearM) => decode(encode(nearFixture(), 1, [], { nearM }).buffer).records.filter((r) => r.id === 102).flatMap((r) => r.nodes);
  const span = (n) => Math.max(...n.map(([la]) => la)) - Math.min(...n.map(([la]) => la));
  assert.ok(kept(10).length > 0 && span(kept(60)) > span(kept(10)) * 2.5, `${span(kept(60))} against ${span(kept(10))}`);
});

test('S125d: the grid lists a record in every cell it crosses (a pad of 0 would miss corners)', () => {
  // Slanted segments of 1-3 km that cut cell corners between the 200 micro-degree samples
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const ways = [];
  for (let i = 0; i < 40; i++) {
    const la = 3.0 + rnd() * 0.02, lo = 101.6 + rnd() * 0.02;
    ways.push(myWay(100 + i, 'primary', '90', [[la, lo], [la + (rnd() - 0.5) * 0.03, lo + (rnd() - 0.2) * 0.03]]));
  }
  const d = decode(encode(ways, 1).buffer);
  const { lat0, lon0, cell, cols, rows } = d.header;
  let crossed = 0;
  d.records.forEach((rec, index) => {
    for (let i = 1; i < rec.nodes.length; i++) {
      const [la0, lo0] = rec.nodes[i - 1];
      const [la1, lo1] = rec.nodes[i];
      const dx = lo1 - lo0, dy = la1 - la0;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          // Liang-Barsky: does the segment meet the cell rectangle?
          let t0 = 0, t1 = 1, hit = true;
          for (const [p, q] of [[-dx, lo0 - (lon0 + c * cell)], [dx, lon0 + (c + 1) * cell - lo0], [-dy, la0 - (lat0 + r * cell)], [dy, lat0 + (r + 1) * cell - la0]]) {
            if (p === 0) { if (q < 0) hit = false; } else if (p < 0) t0 = Math.max(t0, q / p); else t1 = Math.min(t1, q / p);
          }
          if (!hit || t0 > t1) continue;
          crossed++;
          assert.ok(cellRecords(d, r * cols + c).includes(index), `record ${rec.id} crosses cell ${r},${c} but is not listed`);
        }
      }
    }
  });
  assert.ok(crossed > 300, `crossed ${crossed}`);
});

test('the country is part of the stretch key: a Singapore and a Malaysian road of one name and limit do not join', () => {
  const named = (w) => ({ ...w, tags: { ...w.tags, name: 'Jalan Besar' } });
  const sgWay = named(way(1, 'primary', '60', [[1.3, 103.8], [1.3, 103.801]]));
  const myJoin = named(myWay(2, 'primary', '60', [[1.3, 103.801], [1.3, 103.802]]));
  const d = decode(encode([sgWay, myJoin], 1).buffer);
  assert.equal(d.records.length, 2);
  assert.notEqual(d.records[0].stretch, d.records[1].stretch);
  // Two Malaysian ways of one name and limit do join
  const e = decode(encode([myJoin, named(myWay(3, 'primary', '60', [[1.3, 103.802], [1.3, 103.803]]))], 1).buffer);
  assert.equal(e.records[0].stretch, e.records[1].stretch);
});

test('a Malaysian one-way byte decodes to the one-way code and the flag, not the raw byte', () => {
  const oneway = (w, o) => ({ ...w, tags: { ...w.tags, oneway: o } });
  const ways = [
    oneway(myWay(1, 'primary', '60', [[3.1, 101.7], [3.1, 101.701]]), 'yes'),
    oneway(myWay(2, 'primary', '60', [[3.2, 101.7], [3.2, 101.701]]), '-1'),
    oneway(myWay(3, 'primary', '60', [[3.3, 101.7], [3.3, 101.701]]), 'no'),
    oneway(way(4, 'primary', '60', [[1.3, 103.7], [1.3, 103.701]]), 'yes'),
  ];
  const d = decode(encode(ways, 1).buffer);
  assert.deepEqual(d.records.map((r) => [r.id, r.oneway, r.my]), [[1, 1, true], [2, 2, true], [3, 0, true], [4, 1, false]]);
});

test('v4 refuses damage: bad version, truncation, flipped bytes (cases 9, 10)', () => {
  const good = encode(chain(), 1).buffer;
  decode(good);
  const old = Buffer.from(good); old.writeUInt16LE(5, 4);
  assert.throws(() => decode(old), /version/);
  for (let cut = 1; cut < 40; cut += 7) assert.throws(() => decode(good.subarray(0, good.length - cut)));
  for (const at of [10, 60, 100, good.length - 1]) { const bad = Buffer.from(good); bad[at] ^= 1; assert.throws(() => decode(bad), /checksum/); }
});

/** Nearest road to a point by plain scan of the cells covering the circle; ties go to the lower way id. */
function nodeLookup(d, lat, lon, radiusM) {
  const { lat0, lon0, cell, cols, rows } = d.header;
  const mLon = 111195 * Math.cos((lat * Math.PI) / 180);
  const rLat = (radiusM / 111195) * 1e6;
  const rLon = (radiusM / mLon) * 1e6;
  const rowLo = Math.max(Math.floor((lat * 1e6 - rLat - lat0) / cell), 0);
  const rowHi = Math.min(Math.floor((lat * 1e6 + rLat - lat0) / cell), rows - 1);
  const colLo = Math.max(Math.floor((lon * 1e6 - rLon - lon0) / cell), 0);
  const colHi = Math.min(Math.floor((lon * 1e6 + rLon - lon0) / cell), cols - 1);
  const seen = new Set();
  let best = null;
  for (let row = rowLo; row <= rowHi; row++) {
    for (let col = colLo; col <= colHi; col++) {
      for (const r of cellRecords(d, row * cols + col)) {
        if (seen.has(r)) continue;
        seen.add(r);
        const rec = d.records[r];
        for (let i = 1; i < rec.nodes.length; i++) {
          const x0 = (rec.nodes[i - 1][1] * 1e-6 - lon) * mLon, y0 = (rec.nodes[i - 1][0] * 1e-6 - lat) * 111195;
          const x1 = (rec.nodes[i][1] * 1e-6 - lon) * mLon, y1 = (rec.nodes[i][0] * 1e-6 - lat) * 111195;
          const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy;
          const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, -(x0 * dx + y0 * dy) / l2));
          const dist = Math.hypot(x0 + t * dx, y0 + t * dy);
          if (dist <= radiusM && (!best || dist < best.dist - 1e-9 || (Math.abs(dist - best.dist) <= 1e-9 && rec.id < best.rec.id))) best = { dist, rec, r };
        }
      }
    }
  }
  return best;
}

/** The answer in terms that must not change between formats: way, limit (0 = default 50), name, and the stretch as its set of way ids. */
function answer(hit, stretchWays) {
  if (!hit) return null;
  return `${hit.rec.id}|${hit.rec.limit}|${hit.rec.name}|${stretchWays.get(hit.rec.stretch)}`;
}

function stretchMembers(d, keep = () => true) {
  const m = new Map();
  for (const r of d.records) if (keep(r)) m.set(r.stretch, [...(m.get(r.stretch) || []), r.id]);
  for (const [k, v] of m) m.set(k, [...new Set(v)].join(','));
  return m;
}

const singapore = () => {
  const data = JSON.parse(fs.readFileSync(path.join(cacheDir, 'singapore-roads.json'), 'utf8'));
  const ways = data.elements.filter((e) => e.type === 'way' && !SERVICE_CLASSES.includes(e.tags.highway));
  const zones = parseZones(JSON.parse(fs.readFileSync(path.join(cacheDir, 'lta-school-zone.geojson'), 'utf8')));
  return { ways, zones };
};

test('case 1: v4 of the Singapore data answers like v3 at every 200 m over the island', { skip: !haveCache && 'no .cache' }, () => {
  const { ways, zones } = singapore();
  const d3 = decode(encode(ways, 1, zones, { version: 3 }).buffer);
  const e4 = encode(ways, 1, zones);
  const d4 = decode(e4.buffer);
  assert.equal(d3.records.length, d4.records.length);
  for (let i = 0; i < d3.records.length; i++) {
    const a = d3.records[i], b = d4.records[i];
    assert.ok(a.id === b.id && a.limit === b.limit && a.oneway === b.oneway && a.name === b.name && !b.my && JSON.stringify(a.nodes) === JSON.stringify(b.nodes), `record ${i}`);
  }
  // Same records and bounds, so the non-empty cells of v3 are exactly the cells of v4
  const nonEmpty = new Map();
  d3.cells.forEach((l, c) => { if (l.length) nonEmpty.set(c, l); });
  assert.deepEqual(d4.cells, nonEmpty);
  const s3 = stretchMembers(d3), s4 = stretchMembers(d4);
  assert.equal(new Set(s3.values()).size, new Set(s4.values()).size);
  let points = 0, hits = 0;
  for (let lat = 1.158; lat <= 1.482; lat += 200 / 111195) {
    for (let lon = 103.60; lon <= 104.09; lon += 200 / 111195 / Math.cos(1.3 * Math.PI / 180)) {
      for (const radius of [20, 60]) {
        const h3 = nodeLookup(d3, lat, lon, radius), h4 = nodeLookup(d4, lat, lon, radius);
        assert.equal(answer(h4, s4), answer(h3, s3), `${lat},${lon} r${radius}`);
        points++;
        if (h3) hits++;
      }
    }
  }
  console.log(`# case 1: compared ${points} lookups (${hits} on a road), ${d3.records.length} records, v4 ${e4.buffer.length} bytes`);
});

const limitsBin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'app', 'res', 'raw', 'limits.bin');
const haveBin = fs.existsSync(limitsBin);

test('case 1: the shipped limits.bin answers like v3 at every 200 m over Singapore, except where a Malaysian road is nearer', { skip: (!haveCache || !haveBin) && 'no .cache or limits.bin' }, () => {
  const { ways, zones } = singapore();
  const d3 = decode(encode(ways, 1, zones, { version: 3 }).buffer);
  const d4 = decode(fs.readFileSync(limitsBin));
  const s3 = stretchMembers(d3);
  const s4 = stretchMembers(d4, (r) => !r.my);
  // The shipped file cuts the untagged Singapore ways at their junctions (map redesign), so it has a few more records, never fewer
  const sgRecords = d4.records.filter((r) => !r.my).length;
  assert.ok(sgRecords >= d3.records.length && sgRecords - d3.records.length < 2000, `Singapore records ${sgRecords} against ${d3.records.length}`);
  // An untagged stretch is the part between junctions now, so its answer is the way, limit and name; the stretch members are compared for tagged roads
  const plain = (h) => (h ? `${h.rec.id}|${h.rec.limit}|${h.rec.name}` : null);
  const same = (h4, h3) => (h4 && h4.rec.limit === 0 ? plain(h4) === plain(h3) : answer(h4, s4) === answer(h3, s3));
  let points = 0, malaysian = 0, contested = 0;
  for (let lat = 1.158; lat <= 1.482; lat += 200 / 111195) {
    for (let lon = 103.60; lon <= 104.09; lon += 200 / 111195 / Math.cos(1.3 * Math.PI / 180)) {
      const h3 = nodeLookup(d3, lat, lon, 20), h4 = nodeLookup(d4, lat, lon, 20);
      points++;
      if (h4 && h4.rec.my) {
        // The box takes in a corner of Johor; where a Malaysian road is the nearest one (tagged, or a no-limit record near
        // one), only a point that also had a Singapore road within 20 m is a changed answer
        malaysian++;
        if (h3) { contested++; assert.ok(h3.dist > h4.dist); }
        continue;
      }
      assert.ok(same(h4, h3), `${lat},${lon}`);
    }
  }
  console.log(`# case 1 on limits.bin: ${points} points, ${malaysian} on a Malaysian road, ${contested} of them also within 20 m of a Singapore road`);
  assert.ok(contested <= 5, `contested ${contested}`);
});

test('case 4, 5: border points get the right country; points outside both give nothing', { skip: !haveBin && 'no limits.bin' }, () => {
  const d = decode(fs.readFileSync(limitsBin));
  const at = (lat, lon, r = 5) => nodeLookup(d, lat, lon, r);
  // The Johor-Singapore Causeway, untagged: Singapore's class default. Its Singapore way is 25 m long and starts at the border node, where the
  // Malaysian causeway (an untagged trunk, kept whole since the map redesign) meets it, so the point is the middle of the Singapore way
  const sg = at(1.452526, 103.76928);
  assert.ok(sg && !sg.rec.my && sg.rec.limit === 0);
  const sgLink = at(1.350663, 103.633203); // Tuas, Second Link, Singapore side
  assert.ok(sgLink && !sgLink.rec.my && sgLink.rec.limit === 0);
  const myLink = at(1.363107, 103.616824); // Lebuhraya Hubungan Kedua, Malaysian side
  assert.ok(myLink && myLink.rec.my && myLink.rec.limit === 110 && myLink.rec.id === 32877162);
  const jb = at(1.469201, 103.772186); // Jalan Stulang Darat, Johor Bahru
  assert.ok(jb && jb.rec.my && jb.rec.limit === 60 && jb.rec.id === 759972734);
  assert.equal(at(1.4632, 103.7646, 20), null); // the Johor Bahru CIQ: no tagged road within 20 m
  for (const [lat, lon] of [[1.5535, 110.3593], [7.0086, 100.4747], [1.20, 104.30], [0, 0]]) assert.equal(at(lat, lon, 200), null, `${lat},${lon}`);
  assert.ok(d.records.filter((r) => r.my && r.limit > 0).length > 20000, 'tagged Malaysian records');
  // A remnant (the part of an untagged road beside a tagged one) has no name or stretch; an untagged stretch of the kept classes has a stretch
  assert.equal(d.header.flags, 3);
  assert.ok(d.records.filter((r) => r.my && r.limit === 0).every((r) => (r.stretch === -1 ? r.name === '' : r.stretch >= 0)), 'a no-limit record is a remnant or a stretch');
  assert.ok(d.records.filter((r) => r.my && r.limit === 0 && r.stretch >= 0).length > 20000, 'untagged Malaysian stretches');
  assert.ok(d.records.filter((r) => !r.my).every((r) => r.stretch >= 0));
  const ramp = at(1.60674, 103.615043, 5); // refuter 02: an untagged ramp beside a 110 road
  assert.ok(ramp && ramp.rec.my && ramp.rec.limit === 0, 'the untagged ramp is a no-limit record');
});

test('map-redesign: keepAllClasses keeps every untagged Malaysian way of those classes whole, wherever it lies', () => {
  const far = myWay(107, 'trunk', null, [[3.1 + dLat(900), 101.7], [3.1 + dLat(900), 101.7 + dLon(300)], [3.1 + dLat(900), 101.7 + dLon(600)]]); // 900 m from any tagged road
  const farRes = myWay(108, 'residential', null, [[3.1 + dLat(900), 101.7], [3.1 + dLat(900), 101.7 + dLon(600)]]);
  const records = (opts) => decode(encode([...nearFixture(), far, farRes], 1, [], opts).buffer).records;
  assert.deepEqual(records({}).filter((r) => r.id === 107 || r.id === 108), [], 'dropped by default');
  const kept = records({ keepAllClasses: ['motorway', 'trunk'] });
  assert.ok(kept.some((r) => r.id === 107));
  assert.ok(kept.filter((r) => r.id === 107).every((r) => r.my && r.limit === 0 && r.stretch === -1));
  const span = kept.filter((r) => r.id === 107).flatMap((r) => r.nodes.map(([, lo]) => lo));
  assert.ok((Math.max(...span) - Math.min(...span)) * 111195 * COS31 * 1e-6 > 590, 'whole way kept');
  assert.deepEqual(kept.filter((r) => r.id === 108), [], 'other classes still follow the near rule');
});

test('map-redesign M6: an untagged way kept whole is simplified to 4 m beside a tagged road and to 10 m far from one', () => {
  // A trunk with a 7 m bend at its middle node: beside a tagged road (20 m north of it) the bend stays, 900 m away it is straightened
  const bent = (id, yM) => myWay(id, 'trunk', null, [atM(0, yM), atM(150, yM + 7), atM(300, yM)]);
  const fixture = [myWay(300, 'primary', '90', [atM(0, 0), atM(300, 0)]), bent(301, 20), bent(302, 900)];
  const d = decode(encode(fixture, 1, [], { keepAllClasses: ['trunk'], untaggedStretches: true }).buffer);
  const nodes = (id) => d.records.filter((r) => r.id === id).flatMap((r) => r.nodes);
  assert.equal(nodes(301).length, 3, 'the bend is kept within 30 m of the tagged road');
  assert.equal(nodes(302).length, 2, 'the bend is dropped far from it');
  // A 14 m bend far away is more than 10 m: kept
  const wide = [myWay(300, 'primary', '90', [atM(0, 0), atM(300, 0)]), myWay(303, 'trunk', null, [atM(0, 900), atM(150, 914), atM(300, 900)])];
  const w = decode(encode(wide, 1, [], { keepAllClasses: ['trunk'], untaggedStretches: true }).buffer);
  assert.equal(w.records.filter((r) => r.id === 303).flatMap((r) => r.nodes).length, 3);
});

test('map-redesign: measure-map cuts a way into stretches at shared nodes only', async () => {
  const { stretchLengths, nodeKey, lengthStats } = await import('./measure-map.mjs');
  const g = [0, 1, 2, 3, 4].map((i) => ({ lat: 1.3, lon: 103.8 + i * 0.0009 })); // 4 x about 100 m
  assert.equal(stretchLengths(g, new Set()).length, 1);
  const two = stretchLengths(g, new Set([nodeKey(g[2])]));
  assert.equal(two.length, 2);
  assert.ok(two.every((m) => m > 195 && m < 205), `${two}`);
  assert.equal(stretchLengths(g, new Set([nodeKey(g[0]), nodeKey(g[4])])).length, 1, 'the ends are not cuts');
  assert.equal(lengthStats([10, 30, 50]).medianM, 30);
});

/** Map redesign M5: untagged stretches (flags bit 1). Named untagged ways, in metres from 3.1 N, 101.7 E. */
const withName = (w, name) => ({ ...w, tags: { ...w.tags, name } });
const atM = (xM, yM) => [3.1 + dLat(yM), 101.7 + dLon(xM)];
const stretchFixture = () => [
  withName(myWay(200, 'trunk', null, [atM(0, 0), atM(100, 0), atM(200, 0), atM(300, 0)]), 'Federal Route'), // cut at x=200 by 201
  myWay(201, 'residential', '50', [atM(200, -100), atM(200, 0), atM(200, 100)]),
  withName(myWay(202, 'trunk', null, [atM(300, 0), atM(400, 0)]), 'Federal Route'), // joins 200 at x=300, nothing else there
  withName(myWay(203, 'trunk', null, [atM(400, 0), atM(500, 0)]), 'Federal Route'), // joins 202 at x=400 ...
  myWay(204, 'residential', '50', [atM(400, 0), atM(400, 100)]), // ... but 204 also touches x=400: a junction
];

test('map-redesign M5: untagged stretches are off unless asked, and the old file is unchanged', () => {
  const d = decode(encode(stretchFixture(), 1).buffer);
  assert.equal(d.header.flags, 1);
  assert.ok(d.records.filter((r) => r.limit === 0).every((r) => r.stretch === -1 && r.name === ''), 'no-limit records unnamed');
  assert.throws(() => encode(stretchFixture(), 1, [], { version: 3, untaggedStretches: true }), /version 4/);
});

test('map-redesign M5: an untagged way is cut at junctions, each cut a stretch with the way name', () => {
  const d = decode(encode(stretchFixture(), 1, [], { keepAllClasses: ['trunk'], untaggedStretches: true }).buffer);
  assert.equal(d.header.flags, 3);
  const w200 = d.records.filter((r) => r.id === 200);
  assert.equal(w200.length, 2, 'cut at the node 201 shares');
  assert.ok(w200.every((r) => r.my && r.limit === 0 && r.name === 'Federal Route' && r.stretch >= 0));
  assert.notEqual(w200[0].stretch, w200[1].stretch);
  assert.deepEqual(w200[0].nodes[w200[0].nodes.length - 1], w200[1].nodes[0], 'the pieces share the cut node');
});

test('map-redesign M5: two untagged ways of one name that only meet each other end to end are one stretch; a third way makes a junction', () => {
  const d = decode(encode(stretchFixture(), 1, [], { keepAllClasses: ['trunk'], untaggedStretches: true }).buffer);
  const s = (id) => d.records.filter((r) => r.id === id).map((r) => r.stretch);
  assert.equal(s(200)[1], s(202)[0], '200 and 202 go on through x=300');
  assert.notEqual(s(202)[0], s(203)[0], 'x=400 is a junction with 204');
});

test('map-redesign M5: untagged Singapore ways are cut and named too; tagged ways keep their own stretches', () => {
  const sg = [
    withName(way(300, 'residential', null, [[1.3, 103.8], [1.3, 103.801], [1.3, 103.802]]), 'Lorong A'),
    way(301, 'residential', '50', [[1.2995, 103.801], [1.3, 103.801], [1.3005, 103.801]]),
    withName(way(302, 'primary', '70', [[1.31, 103.8], [1.31, 103.801]]), 'Main Road'),
  ];
  const d = decode(encode(sg, 1, [], { untaggedStretches: true }).buffer);
  const a = d.records.filter((r) => r.id === 300);
  assert.equal(a.length, 2);
  assert.ok(a.every((r) => !r.my && r.limit === 0 && r.name === 'Lorong A') && a[0].stretch !== a[1].stretch);
  assert.equal(d.records.filter((r) => r.id === 302).length, 1);
});
