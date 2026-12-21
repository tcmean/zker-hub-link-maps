import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseDirection, parseSpeedCsv, parseMobileGeoJson, parseOsm, arrange, merge, sameSourcePairs, distanceMetres, encode, decode,
  dateNumber, bearingDegrees, dataGovId, SPEED_DATASET, MOBILE_DATASET, BEARING_UNKNOWN, HEADER_BYTES, RECORD_BYTES, SRC_SPEED, SRC_MOBILE, SRC_OSM,
} from './cameras.mjs';
import { QUERY } from './build.mjs';

const M = 1 / 111194.93; // degrees of latitude per metre
let nextId = 1n;
const cam = (kind, metresNorth = 0, extra = {}) => ({ lat: 1.3 + metresNorth * M, lon: 103.8, kind, bearing: null, src: SRC_SPEED, id: nextId++, ...extra });

const CSV = 'type_of_speed_camera,location,location_latitude,location_longitude\n'
  + 'Fixed Speed Camera,"Road, towards X",1.29,103.78\n'
  + 'Police Speed Laser Cameras,Y towards Z,1.30,103.79\n'
  + 'Mobile Speed Camera,W,1.31,103.80\n'
  + 'Fixed Speed Camera,no coords,,\n';
const GEO = { features: [
  { geometry: { type: 'Point', coordinates: [103.88, 1.40] }, properties: { OBJECTID: 1, ROAD_NAME: 'A', DIRECTION: 'B', DESCP: 'lamp post 3' } },
  { geometry: { type: 'Point', coordinates: [103.70, 1.39] }, properties: { OBJECTID: 2, ROAD_NAME: 'C', DIRECTION: 'D', DESCP: '' } },
] };

test('distanceMetres is right', () => {
  assert.ok(Math.abs(distanceMetres(cam('fixed'), cam('fixed', 50)) - 50) < 0.01);
});

const gov = (kind, m = 0, extra = {}) => cam(kind, m, { src: SRC_SPEED, ...extra });
const osm = (kind, m = 0, extra = {}) => cam(kind, m, { src: SRC_OSM, ...extra });

test('records of one source are never merged: 5 m apart stay 2', () => {
  assert.equal(merge([gov('fixed', 0), gov('fixed', 5)]).length, 2);
  assert.equal(merge([osm('fixed', 0), osm('fixed', 5)]).length, 2);
  assert.equal(merge([osm('fixed', 0, { bearing: 90 }), osm('fixed', 5, { bearing: 90 })]).length, 2);
});

test('the two data.gov.sg datasets do not merge with each other', () => {
  assert.equal(merge([gov('fixed', 0), cam('mobile', 5, { src: SRC_MOBILE })]).length, 2);
});

test('OSM and data.gov.sg at 30 m: 90 and 100 degrees merge, 90 and 270 do not', () => {
  const near = merge([gov('fixed', 0), osm('fixed', 30, { bearing: 90 })]);
  assert.equal(near.length, 1);
  const g2 = gov('fixed', 0, { bearing: 90 });
  assert.equal(merge([g2, osm('fixed', 30, { bearing: 100 })]).length, 1);
  assert.equal(merge([g2, osm('fixed', 30, { bearing: 270 })]).length, 2);
  assert.equal(merge([g2, osm('fixed', 30, { bearing: 135 })]).length, 1); // exactly 45 is not a conflict
  assert.equal(merge([g2, osm('fixed', 30, { bearing: 136 })]).length, 2);
});

test('an OSM record with an unknown bearing merges at 30 m, not at 51 m; the OSM bearing is taken', () => {
  const m = merge([gov('fixed', 0), osm('fixed', 30, { bearing: 200 })]);
  assert.equal(m[0].bearing, 200);
  assert.equal(merge([gov('fixed', 0, { bearing: 90 }), osm('fixed', 30)]).length, 1);
  assert.equal(merge([gov('fixed', 0), osm('fixed', 51)]).length, 2);
  assert.equal(merge([gov('fixed', 0), osm('fixed', 49)]).length, 1);
});

test('a merged camera keeps the data.gov.sg type, id and position and ORs the sources', () => {
  const g = cam('mobile', 0, { src: SRC_MOBILE });
  const [m] = merge([g, osm('fixed', 30, { bearing: 10 })]);
  assert.equal(m.kind, 'mobile');
  assert.equal(m.id, g.id);
  assert.equal(m.lat, g.lat);
  assert.equal(m.src, SRC_MOBILE | SRC_OSM);
  assert.equal(m.red, false);
});

test('a red-light OSM node merges into a data.gov.sg speed record and sets the flag; alone it stays red-light', () => {
  const [m] = merge([gov('fixed', 0), osm('red-light', 30)]);
  assert.equal(merge([gov('fixed', 0), osm('red-light', 30)]).length, 1);
  assert.equal(m.kind, 'fixed');
  assert.equal(m.red, true);
  const alone = merge([osm('red-light', 0)]);
  assert.equal(alone[0].kind, 'red-light');
  assert.equal(alone[0].red, true);
});

test('two OSM candidates: the nearest merges, the other stays alone', () => {
  const far = osm('fixed', 30, { bearing: 90 });
  const near = osm('fixed', 10, { bearing: 90 });
  const m = merge([gov('fixed', 0), far, near]);
  assert.equal(m.length, 2);
  assert.ok(m.some((r) => r.src === SRC_OSM && r.id === far.id));
  assert.ok(m.some((r) => r.src === (SRC_SPEED | SRC_OSM)));
});

test('an OSM record merges at most once: it goes to the nearest of two data.gov.sg records', () => {
  const g2 = gov('fixed', 20);
  const g1 = gov('fixed', 0);
  const m = merge([g1, g2, osm('fixed', 8)]);
  assert.equal(m.length, 2);
  assert.equal(m.find((r) => r.id === g1.id).src, SRC_SPEED | SRC_OSM);
  assert.equal(m.find((r) => r.id === g2.id).src, SRC_SPEED);
});

test('paired towards/towards cameras: each OSM direction goes to its own data.gov.sg record', () => {
  const a = gov('fixed', 0);
  const b = gov('fixed', 5);
  const o1 = osm('fixed', 1, { bearing: 90 });
  const o2 = osm('fixed', 2, { bearing: 270 });
  const m = merge([a, b, o1, o2]);
  assert.equal(m.length, 2);
  assert.deepEqual(m.map((r) => r.src), [SRC_SPEED | SRC_OSM, SRC_SPEED | SRC_OSM]);
  assert.deepEqual(m.map((r) => r.bearing).sort(), [270, 90]);
});

test('one data.gov.sg record takes one OSM record; a second one, in any direction, stands alone', () => {
  const g = gov('fixed', 0);
  assert.equal(merge([g, osm('fixed', 10, { bearing: 90 }), osm('fixed', 20, { bearing: 100 })]).length, 2);
  assert.equal(merge([g, osm('fixed', 10, { bearing: 90 }), osm('fixed', 20, { bearing: 270 }), osm('fixed', 25, { bearing: 100 })]).length, 3);
  assert.equal(merge([g, osm('fixed', 10, { bearing: 90 }), osm('fixed', 20, { bearing: 270 })]).length, 2); // never one record for both ways
});

test('equally near OSM candidates: the lower id merges, whatever the input order', () => {
  const g = gov('fixed', 0);
  const o1 = osm('fixed', 20, { bearing: 90 });
  const o2 = osm('fixed', 20, { bearing: 90 });
  const a = merge([g, o1, o2]);
  assert.deepEqual(merge([g, o2, o1]), a);
  assert.ok(a.some((r) => r.id === o2.id) && !a.some((r) => r.id === o1.id));
});

test('merge does not depend on input order', () => {
  const recs = [gov('fixed', 0), gov('fixed', 5), gov('fixed', 70), osm('fixed', 1, { bearing: 90 }), osm('fixed', 2, { bearing: 270 }), osm('red-light', 60), osm('fixed', 90)];
  const ref = encode(merge(recs), { build: 1 });
  assert.ok(encode(merge([...recs].reverse()), { build: 1 }).equals(ref));
  assert.ok(encode(merge([recs[3], recs[6], recs[0], recs[5], recs[2], recs[4], recs[1]]), { build: 1 }).equals(ref));
});

test('arrange sorts by position then id, whatever the input order', () => {
  const a = cam('fixed', 0);
  const b = cam('fixed', 40);
  const c = cam('fixed', 80);
  const same = cam('fixed', 40);
  const ref = arrange([a, b, same, c]);
  assert.deepEqual(arrange([c, same, b, a]), ref);
  assert.deepEqual(arrange([b, c, a, same]), ref);
  assert.deepEqual(ref.map((r) => r.id), [a.id, b.id, same.id, c.id]);
});

test('arrange refuses a repeated id', () => {
  assert.throws(() => arrange([cam('fixed', 0, { id: 7n }), cam('fixed', 9, { id: 7n })]), /Duplicate/);
});

test('encoded bytes do not depend on input order', () => {
  const recs = [cam('fixed', 0), cam('mobile', 40), cam('red-light', 80), cam('fixed', 80)];
  const dates = { build: 20261105 };
  assert.ok(encode(recs, dates).equals(encode([...recs].reverse(), dates)));
});

test('parseDirection: degrees, cardinals, and no guessing', () => {
  assert.equal(parseDirection('105'), 105);
  assert.equal(parseDirection('360'), 0);
  assert.equal(parseDirection('NE'), 45);
  assert.equal(parseDirection('sse'), 158);
  assert.equal(parseDirection('North'), 0);
  assert.equal(parseDirection('forward'), null);
  assert.equal(parseDirection('both'), null);
  assert.equal(parseDirection('90;270'), null);
  assert.equal(parseDirection('400'), null);
  assert.equal(parseDirection(undefined), null);
});

test('parseSpeedCsv: types and unknown direction', () => {
  const r = parseSpeedCsv(CSV);
  assert.deepEqual(r.map((x) => x.kind), ['fixed', 'laser', 'mobile']);
  assert.ok(r.every((x) => x.bearing === null && x.src === SRC_SPEED));
  assert.throws(() => parseSpeedCsv('a,b\n1,2'));
});

test('parseMobileGeoJson reads points as lon,lat', () => {
  const r = parseMobileGeoJson({ features: [GEO.features[0], { geometry: null }] });
  assert.equal(r.length, 1);
  assert.deepEqual([r[0].lat, r[0].lon, r[0].kind, r[0].bearing, r[0].src], [1.40, 103.88, 'mobile', null, SRC_MOBILE]);
});

test('data.gov.sg ids: unique, stable across parses, top bit set, and change with the record', () => {
  const ids = [...parseSpeedCsv(CSV), ...parseMobileGeoJson(GEO)].map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...parseSpeedCsv(CSV), ...parseMobileGeoJson(GEO)].map((r) => r.id), ids);
  assert.ok(ids.every((id) => id >> 63n === 1n));
  const moved = parseSpeedCsv(CSV.replace('1.29,103.78', '1.29,103.781'));
  assert.notEqual(moved[0].id, ids[0]);
  assert.equal(moved[1].id, ids[1]);
  const edited = parseMobileGeoJson({ features: [{ ...GEO.features[0], properties: { ...GEO.features[0].properties, DESCP: 'lamp post 4' } }] });
  assert.notEqual(edited[0].id, ids[3]);
});

test('identical rows still get distinct, stable ids', () => {
  const twice = CSV.replace('Mobile Speed Camera', 'Fixed Speed Camera,"Road, towards X",1.29,103.78\nMobile Speed Camera');
  const a = parseSpeedCsv(twice).map((r) => r.id);
  assert.equal(new Set(a).size, a.length);
  assert.deepEqual(parseSpeedCsv(twice).map((r) => r.id), a);
});

test('parseOsm: red-light, direction tags, way centres, ids', () => {
  const r = parseOsm({ elements: [
    { type: 'node', id: 11, lat: 1.3, lon: 103.8, tags: { highway: 'speed_camera', enforcement: 'red_light_camera', direction: '120' } },
    { type: 'node', id: 12, lat: 1.31, lon: 103.8, tags: { highway: 'speed_camera', 'camera:direction': 'N', direction: '90' } },
    { type: 'node', id: 13, lat: 1.32, lon: 103.8, tags: { highway: 'speed_camera', direction: 'forward' } },
    { type: 'way', id: 11, center: { lat: 1.33, lon: 103.8 }, tags: { highway: 'speed_camera' } },
  ] });
  assert.deepEqual(r.map((x) => x.kind), ['red-light', 'fixed', 'fixed', 'fixed']);
  assert.deepEqual(r.map((x) => x.bearing), [null, null, null, null]); // no parent way: nothing to decide from (S126h)
  assert.ok(r.every((x) => x.src === SRC_OSM));
  assert.deepEqual(r.slice(0, 3).map((x) => x.id), [11n, 12n, 13n]);
  assert.notEqual(r[3].id, r[0].id); // a way and a node with the same number differ
  assert.ok(r.every((x) => x.id >> 63n === 0n));
});

test('parseOsm: an OSM node described or named mobile is mobile', () => {
  const node = (id, tags) => ({ type: 'node', id, lat: 1.3, lon: 103.8, tags: { highway: 'speed_camera', ...tags } });
  const r = parseOsm({ elements: [
    node(1, { description: 'Mobile speed camera' }), node(2, { name: 'mobile camera site' }), node(3, {}), node(4, { description: 'fixed' }),
  ] });
  assert.deepEqual(r.map((x) => x.kind), ['mobile', 'mobile', 'fixed', 'fixed']);
});

test('parseOsm: forward and backward bearings come from the parent way', () => {
  // The way runs north then turns east; node 2 is mid-way (bearing 45 from 1 to 3), node 1 is the start, node 3 the end.
  const way = { type: 'way', id: 900, nodes: [1, 2, 3], tags: { highway: 'primary' }, geometry: [
    { lat: 1.300, lon: 103.800 }, { lat: 1.301, lon: 103.800 }, { lat: 1.301, lon: 103.801 },
  ] };
  const node = (id, lat, lon, direction) => ({ type: 'node', id, lat, lon, tags: { highway: 'speed_camera', direction } });
  const r = parseOsm({ elements: [
    way, node(1, 1.300, 103.800, 'forward'), node(2, 1.301, 103.800, 'forward'), node(3, 1.301, 103.801, 'backward'),
    node(2, 1.301, 103.800, 'backward'), node(99, 1.5, 103.9, 'forward'),
  ] });
  assert.equal(r[0].bearing, 0); // start node: the first segment, due north
  assert.equal(r[1].bearing, bearingDegrees({ lat: 1.300, lon: 103.800 }, { lat: 1.301, lon: 103.801 }));
  assert.equal(r[2].bearing, 270); // end node: the last segment is due east (90), backward is the reverse
  assert.equal(r[3].bearing, (r[1].bearing + 180) % 360);
  assert.equal(r[4].bearing, null); // no parent way
});

test('parseOsm: a numeric direction on a two-way parent is unknown, and parent ways are not cameras', () => {
  const way = { type: 'way', id: 5, nodes: [1, 2], tags: { highway: 'primary' }, geometry: [{ lat: 1.3, lon: 103.8 }, { lat: 1.4, lon: 103.8 }] };
  const r = parseOsm({ elements: [way, { type: 'node', id: 1, lat: 1.3, lon: 103.8, tags: { highway: 'speed_camera', 'camera:direction': '200', direction: 'forward' } }] });
  assert.equal(r.length, 1);
  assert.equal(r[0].bearing, null);
});

// S126g case table, one test per row. The test way runs due north (travel bearing 0) unless a test says otherwise.
const northWay = (id, tags, nodes = [1, 2]) => ({ type: 'way', id, nodes, tags: { highway: 'primary', ...tags }, geometry: [{ lat: 1.300, lon: 103.8 }, { lat: 1.301, lon: 103.8 }] });
const camNode = (id, tags, lat = 1.300) => ({ type: 'node', id, lat, lon: 103.8, tags: { highway: 'speed_camera', ...tags } });
const bearingOf = (elements) => parseOsm({ elements })[0].bearing;

test('S126g row 1: a numeric tag on a one-way parent is ignored; travel direction is stored', () => {
  assert.equal(bearingOf([northWay(5, { oneway: 'yes' }), camNode(1, { direction: '90' })]), 0);
  assert.equal(bearingOf([northWay(5, { oneway: 'yes' }), camNode(1, { direction: '10' })]), 0);
  assert.equal(bearingOf([northWay(5, { oneway: '-1' }), camNode(1, { direction: '90' })]), 180); // against the node order
  assert.equal(bearingOf([northWay(5, { highway: 'motorway' }), camNode(1, { direction: '90' })]), 0); // implied one-way
  assert.equal(bearingOf([northWay(5, { highway: 'motorway_link' }), camNode(1, { direction: '90' })]), 0);
  assert.equal(bearingOf([northWay(5, { junction: 'roundabout' }), camNode(1, { direction: '90' })]), 0);
  assert.equal(bearingOf([northWay(5, { highway: 'motorway', oneway: '-1' }), camNode(1, { direction: '90' })]), 180);
});

test('S126g row 1: oneway=no on a motorway is a two-way road (rows 2 and 6)', () => {
  assert.equal(bearingOf([northWay(5, { highway: 'motorway', oneway: 'no' }), camNode(1, { direction: '90' })]), null);
  assert.equal(bearingOf([northWay(5, { junction: 'roundabout', oneway: 'no' }), camNode(1, { direction: 'backward' })]), 180);
});

test('S126h row 2: a numeric tag on a two-way parent is unknown', () => {
  assert.equal(bearingOf([northWay(5, {}), camNode(1, { direction: '90' })]), null);
  assert.equal(bearingOf([northWay(5, { oneway: 'no' }), camNode(1, { 'camera:direction': '300' })]), null);
});

test('S126h row 3: a numeric tag with no parent is unknown; a way-type camera has no parent', () => {
  assert.equal(bearingOf([camNode(1, { direction: '90' })]), null);
  assert.equal(bearingOf([camNode(1, { direction: '270' })]), null);
  assert.equal(parseOsm({ elements: [{ type: 'way', id: 7, center: { lat: 1.3, lon: 103.8 }, tags: { highway: 'speed_camera', direction: '30' } }] })[0].bearing, null);
});

test('S126g row 4: forward or backward on a one-way parent is the way\'s travel direction', () => {
  assert.equal(bearingOf([northWay(5, { oneway: 'yes' }), camNode(1, { direction: 'forward' })]), 0);
  assert.equal(bearingOf([northWay(5, { oneway: 'yes' }), camNode(1, { direction: 'backward' })]), 0);
  assert.equal(bearingOf([northWay(5, { oneway: '-1' }), camNode(1, { direction: 'forward' })]), 180);
  assert.equal(bearingOf([northWay(5, { oneway: '-1' }), camNode(1, { direction: 'backward' })]), 180);
  assert.equal(bearingOf([northWay(5, { highway: 'motorway' }), camNode(1, { 'camera:direction': 'backward' })]), 0);
});

test('S126g row 5: forward on a two-way parent is the way\'s bearing', () => {
  assert.equal(bearingOf([northWay(5, {}), camNode(1, { direction: 'forward' })]), 0);
});

test('S126g row 6: backward on a two-way parent is the way\'s bearing + 180', () => {
  assert.equal(bearingOf([northWay(5, {}), camNode(1, { direction: 'backward' })]), 180);
});

test('S126g row 7: forward or backward with no parent is unknown', () => {
  assert.equal(bearingOf([camNode(1, { direction: 'forward' })]), null);
  assert.equal(bearingOf([camNode(1, { direction: 'backward' })]), null);
});

test('S126g row 8: no tag or an unparseable tag is unknown, even on a one-way road', () => {
  const oneway = northWay(5, { oneway: 'yes' });
  assert.equal(bearingOf([oneway, camNode(1, {})]), null);
  assert.equal(bearingOf([oneway, camNode(1, { direction: 'both' })]), null);
  assert.equal(bearingOf([oneway, camNode(1, { direction: '90;270' })]), null);
  assert.equal(bearingOf([camNode(1, { direction: 'sideways' })]), null);
});

test('S126g row 9: with two or more parents the lowest way id is used, whatever the order', () => {
  const south = { ...northWay(3, { oneway: 'yes' }), geometry: [{ lat: 1.301, lon: 103.8 }, { lat: 1.300, lon: 103.8 }] }; // travels south
  const north = northWay(9, { oneway: 'yes' });
  assert.equal(bearingOf([north, south, camNode(1, { direction: '90' })]), 180);
  assert.equal(bearingOf([south, north, camNode(1, { direction: '90' })]), 180);
  const lowNorth = { ...north, id: 2 };
  assert.equal(bearingOf([south, lowNorth, camNode(1, { direction: '90' })]), 0);
  assert.equal(bearingOf([lowNorth, south, camNode(1, { direction: '90' })]), 0);
});

test('S126h row 10: the first tag present decides alone, with no falling through', () => {
  const ow = northWay(5, { oneway: 'yes' });
  const two = northWay(5, {});
  assert.equal(bearingOf([ow, camNode(1, { 'camera:direction': 'backward', direction: '90' })]), 0);
  assert.equal(bearingOf([camNode(1, { 'camera:direction': '90', direction: '200' })]), null);
  assert.equal(bearingOf([two, camNode(1, { 'camera:direction': 'forward', direction: '90' })]), 0); // the word only
  assert.equal(bearingOf([two, camNode(1, { 'camera:direction': 'backward', direction: '90' })]), 180);
  assert.equal(bearingOf([two, camNode(1, { 'camera:direction': '90', direction: 'forward' })]), null); // the number decides: unknown
  assert.equal(bearingOf([two, camNode(1, { 'camera:direction': 'both', direction: 'forward' })]), null);
  assert.equal(bearingOf([two, camNode(1, { 'camera:direction': 'both', direction: '90' })]), null);
  assert.equal(bearingOf([two, camNode(1, { direction: 'both' })]), null);
  assert.equal(bearingOf([ow, camNode(1, { 'camera:direction': 'both', direction: 'forward' })]), null); // junk, even on a one-way road
});

test('S126g: travel direction wraps past 360 (west-running ways)', () => {
  const westWay = (tags) => ({ type: 'way', id: 5, nodes: [1, 2], tags: { highway: 'primary', ...tags }, geometry: [{ lat: 1.3, lon: 103.801 }, { lat: 1.3, lon: 103.800 }] });
  const at = (tags, dir) => bearingOf([westWay(tags), camNode(1, { direction: dir }, 1.3)]);
  assert.equal(at({ oneway: 'yes' }, '90'), 270);
  assert.equal(at({ oneway: '-1' }, '90'), 90); // 270 + 180 wraps to 90
  assert.equal(at({}, 'backward'), 90); // row 6 wraps
  assert.equal(at({}, 'forward'), 270);
});

test('S126h one-way values: yes, true and 1 with the node order; -1 and reverse against it; the rest are two-way', () => {
  const at = (extra) => bearingOf([northWay(5, extra), camNode(1, { direction: '90' })]);
  for (const v of ['yes', 'true', '1', 'YES']) assert.equal(at({ oneway: v }), 0, v);
  for (const v of ['-1', 'reverse']) assert.equal(at({ oneway: v }), 180, v);
  for (const v of ['no', 'false', '0', 'reversible', 'alternating']) {
    assert.equal(at({ oneway: v }), null, v);
    assert.equal(at({ highway: 'motorway', oneway: v }), null, v); // also stops an implied one-way
  }
});

test('merge: a data.gov.sg record\'s known bearing is never overwritten by the OSM bearing', () => {
  const [m] = merge([gov('fixed', 0, { bearing: 90 }), osm('fixed', 30, { bearing: 100 })]);
  assert.equal(m.bearing, 90);
  assert.equal(m.src, SRC_SPEED | SRC_OSM);
});

test('merge: the first OSM member\'s bearing is kept when a second, opposite one joins', () => {
  const [m] = merge([gov('fixed', 0), osm('fixed', 10, { bearing: 90 }), osm('fixed', 20, { bearing: 270 })]);
  assert.equal(m.bearing, 90);
});

test('merge S126h: gov + OSM 90 + OSM 270 and no other candidate gives two records, neither direction lost', () => {
  const g = gov('fixed', 0);
  const o2 = osm('fixed', 20, { bearing: 270 });
  const m = merge([g, osm('fixed', 10, { bearing: 90 }), o2]);
  assert.equal(m.length, 2);
  assert.deepEqual(m.map((r) => r.bearing).sort((a, b) => a - b), [90, 270]);
  assert.equal(m.find((r) => r.id === g.id).src, SRC_SPEED | SRC_OSM);
  assert.equal(m.find((r) => r.id === o2.id).src, SRC_OSM);
});

test('merge S126h: a conflicting second OSM record goes to the next data.gov.sg candidate within 50 m', () => {
  const m = merge([gov('fixed', 0), gov('fixed', 30), osm('fixed', 5, { bearing: 90 }), osm('fixed', 10, { bearing: 270 })]);
  assert.equal(m.length, 2);
  assert.deepEqual(m.map((r) => r.src), [SRC_SPEED | SRC_OSM, SRC_SPEED | SRC_OSM]);
});

test('data.gov.sg ids: coordinates 1.35 and 1.350000 give one id; a change at the 5th decimal does not', () => {
  const row = (lat, lon) => 'type_of_speed_camera,location,location_latitude,location_longitude\nFixed Speed Camera,Road,' + lat + ',' + lon + '\n';
  const id = (lat, lon) => parseSpeedCsv(row(lat, lon))[0].id;
  assert.equal(id('1.35', '103.8'), id('1.350000', '103.800000'));
  assert.equal(id('1.35', '103.8'), id('1.3500004', '103.8'));
  assert.notEqual(id('1.35', '103.8'), id('1.35001', '103.8'));
  assert.equal(id('1.35', '103.8'), id('1.350004', '103.8')); // a 6th-decimal change is not a new id (rounded to 5)
  assert.equal(id('1.36', '103.8'), id('1.359996', '103.8')); // rounded, not truncated
  assert.equal(id('1.36', '103.8'), id('1.360004', '103.8'));
});

test('data.gov.sg ids: the dataset is part of the hash', () => {
  assert.notEqual(dataGovId(SPEED_DATASET, 'k', 'd', '1.3', '103.8', new Map()), dataGovId(MOBILE_DATASET, 'k', 'd', '1.3', '103.8', new Map()));
});

test('encode and decode round trip with ids, the red flag and the header dates', () => {
  const big = (1n << 63n) | 0x123456789abcdefn;
  const recs = [
    { lat: 1.3912, lon: 103.9001, kind: 'red-light', bearing: 359, src: SRC_OSM, id: 12345678901n },
    { lat: 1.2982, lon: 103.7817, kind: 'laser', bearing: null, src: SRC_SPEED, id: big },
    { lat: 1.4074, lon: 103.8849, kind: 'mobile', bearing: 0, src: SRC_MOBILE | SRC_OSM, id: 3n, red: true },
  ];
  const buf = encode(recs, { build: 20261105, speed: 20240606, mobile: 20251113, osm: 20261105 });
  assert.equal(buf.length, HEADER_BYTES + 3 * RECORD_BYTES);
  const d = decode(buf);
  assert.equal(d.version, 2);
  assert.deepEqual(d.dates, { build: 20261105, speed: 20240606, mobile: 20251113, osm: 20261105 });
  assert.deepEqual(d.records, [
    { lat: 1.2982, lon: 103.7817, type: 'fixed', red: false, src: SRC_SPEED, bearing: null, id: big },
    { lat: 1.3912, lon: 103.9001, type: 'red-light', red: true, src: SRC_OSM, bearing: 359, id: 12345678901n },
    { lat: 1.4074, lon: 103.8849, type: 'mobile', red: true, src: SRC_MOBILE | SRC_OSM, bearing: 0, id: 3n },
  ]);
  assert.equal(buf.readUInt16LE(HEADER_BYTES + 10), BEARING_UNKNOWN);
});

test('decode refuses a damaged file and an old version', () => {
  const buf = encode([cam('fixed')], { build: 20261105 });
  const bad = Buffer.from(buf);
  bad[HEADER_BYTES + 3] ^= 1;
  assert.throws(() => decode(bad), /CRC/);
  assert.throws(() => decode(Buffer.from('nope')), /Not a camera file/);
  const old = Buffer.from(buf);
  old.writeUInt16LE(1, 4);
  assert.throws(() => decode(old), /version/);
});

test('sameSourcePairs counts pairs from one source only', () => {
  const recs = [cam('fixed', 0, { src: SRC_SPEED }), cam('fixed', 10, { src: SRC_OSM }), cam('fixed', 15, { src: SRC_OSM }), cam('fixed', 40, { src: SRC_OSM })];
  assert.equal(sameSourcePairs(recs, 20), 1);
});

test('dateNumber', () => {
  assert.equal(dateNumber('2024-06-06T14:49:46+08:00'), 20240606);
  assert.equal(dateNumber(''), 0);
});

test('STATE.md follow-up: bearing 0, 45 deg wrap, and odd numeric direction tags', () => {
  assert.equal(parseDirection('0'), 0);
  assert.equal(parseDirection('360'), 0);
  assert.equal(parseDirection('N'), 0);
  assert.equal(parseDirection('NE'), 45);
  assert.equal(parseDirection('9-0'), null);
  assert.equal(parseDirection('-90'), null);
  // Bearing 0 vs 350 wraps across 360 to 10 deg difference (merges within 50 m)
  const g = cam('fixed', 0, { src: SRC_SPEED, bearing: 0, id: 10n });
  const o = cam('fixed', 20, { src: SRC_OSM, bearing: 350, id: 11n });
  const merged = merge([g, o]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].bearing, 0);
});

test('MC1: the Overpass query covers Singapore and the 13 Peninsular states, not Sabah, Sarawak or Labuan', () => {
  assert.ok(QUERY.includes('["ISO3166-1"="SG"]'));
  for (const n of ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '14', '16']) assert.ok(QUERY.includes(`["ISO3166-2"="MY-${n}"]`), `MY-${n}`);
  for (const n of ['12', '13', '15']) assert.ok(!QUERY.includes(`MY-${n}`), `MY-${n} left out`);
});

test('MC1: a Malaysian OSM camera is kept and not merged into a Singapore record', () => {
  const sg = { lat: 1.4700, lon: 103.7600, kind: 'fixed', bearing: null, src: SRC_SPEED, id: 1n << 63n | 5n };
  const my = { lat: 1.4905, lon: 103.7600, kind: 'fixed', bearing: null, src: SRC_OSM, id: 77n }; // Johor, 2.3 km north of the record
  const out = merge([sg, my]);
  assert.equal(out.length, 2);
  assert.equal(out.find((r) => r.id === 77n).src, SRC_OSM);
  assert.equal(out.find((r) => r.id === sg.id).src, SRC_SPEED);
  const back = decode(encode(out, { build: 20261217, speed: 0, mobile: 0, osm: 20261217 })).records;
  assert.equal(back.length, 2);
});
