import test from 'node:test';
import assert from 'node:assert/strict';
import { shownName, isLatin, simplify, simplifyRing, joinChains, clipPolyline, edgePos, landRings, encodeBackground, decodeBackground } from './build-background.mjs';

const box = { south: 0, west: 0, north: 10, east: 10 };
const area = (ring) => Math.abs(ring.slice(1).reduce((s, p, i) => s + ring[i][1] * p[0] - p[1] * ring[i][0], 0)) / 2;

test('simplify drops points within the tolerance and keeps the ends', () => {
  const line = [[1.3, 103.8], [1.3 + 0.00001, 103.801], [1.3, 103.802], [1.31, 103.803]];
  const s = simplify(line, 5);
  assert.deepEqual(s[0], line[0]);
  assert.deepEqual(s[s.length - 1], line[3]);
  assert.ok(!s.includes(line[1]) && s.includes(line[2]), 'the 1 m bump goes, the 1 km turn stays');
});

test('joinChains joins ways end to end, whichever way each is drawn, and closes a loop', () => {
  const a = [[1, 1], [1, 2]], b = [[1, 3], [1, 2]], c = [[1, 3], [2, 3], [2, 1], [1, 1]];
  const [chain, ...rest] = joinChains([a, b, c]);
  assert.equal(rest.length, 0);
  assert.equal(chain.length, 6);
  assert.deepEqual(chain[0], chain[chain.length - 1]);
});

test('clipPolyline cuts at the box edge and keeps the order', () => {
  const pieces = clipPolyline([[5, -5], [5, 5], [5, 15], [8, 15], [8, 5]], box);
  assert.equal(pieces.length, 2);
  assert.deepEqual(pieces[0], [[5, 0], [5, 5], [5, 10]]);
  assert.deepEqual(pieces[1][0], [8, 10]);
  assert.equal(edgePos([5, 10], box), 15);
});

test('landRings closes an open coastline along the box edge with the land on its left', () => {
  // a coast running west to east at lat 4 (land on the left = north): land is the whole north part
  const { rings, loose } = landRings([[[4, -5], [4, 15]]], box);
  assert.equal(loose, 0);
  assert.equal(rings.length, 1);
  assert.equal(area(rings[0]), 60, 'the 10 x 6 northern part');
  // the other way round: land is the south part
  assert.equal(area(landRings([[[4, 15], [4, -5]]], box).rings[0]), 40);
});

test('landRings joins several pieces and keeps closed islands as they are', () => {
  const island = [[2, 2], [2, 3], [3, 3], [3, 2], [2, 2]];
  const { rings } = landRings([[[4, -5], [4, 5], [6, 5], [6, 15]], island], box);
  assert.equal(rings.length, 2);
  const big = rings.find((r) => r.length > 5);
  assert.equal(area(big), 50, '30 west of lon 5 plus 20 east of it');
  assert.deepEqual(big[0], big[big.length - 1]);
});

test('encodeBackground round-trips rings, tiers and names to 1e-5 degree', () => {
  const layers = [{ kind: 1, tier: 0, rings: [[[1.3, 103.8], [1.31, 103.81], [1.3, 103.8]]] }, { kind: 2, tier: 1, rings: [[[1.4, 103.9], [1.41, 103.95]]] }];
  const names = [{ kind: 1, lat: 3.139, lon: 101.6869, name: 'Kuala Lumpur' }, { kind: 3, lat: 1.3644, lon: 103.9915, name: 'Changi' }];
  const d = decodeBackground(encodeBackground(layers, names));
  assert.deepEqual(d.layers.map((l) => [l.kind, l.tier, l.rings.length]), [[1, 0, 1], [2, 1, 1]]);
  assert.ok(Math.abs(d.layers[0].rings[0][1][1] - 103.81) < 1e-5);
  assert.deepEqual(d.names.map((n) => [n.kind, n.name]), [[1, 'Kuala Lumpur'], [3, 'Changi']]);
  assert.ok(Math.abs(d.names[1].lat - 1.3644) < 1e-5);
  assert.throws(() => decodeBackground(Buffer.from('XXXX1234')));
});

test('simplifyRing keeps a ring closed', () => {
  const ring = [[0, 0], [0, 1], [0.5, 1.2], [1, 1], [1, 0], [0, 0]];
  const s = simplifyRing(ring, 10);
  assert.deepEqual(s[0], s[s.length - 1]);
});

test('shownName takes name:en, else a Latin name, else nothing (M13)', () => {
  assert.equal(shownName({ name: 'Lapangan Terbang Antarabangsa Melaka', 'name:en': 'Malacca International Airport' }), 'Malacca International Airport');
  assert.equal(shownName({ name: 'Kuala Lumpur' }), 'Kuala Lumpur');
  assert.equal(shownName({ name: 'ยะลา' }), null);
  assert.equal(shownName({ name: 'Москва', 'name:en': 'Moscow' }), 'Moscow');
  assert.equal(shownName({}), null);
  assert.ok(isLatin('Sungai Ünter – Changi') && !isLatin('Johor 新山'));
});
