// Reads limits.bin (version 4) records without building the whole map, to count them by country and to check that a new map
// keeps the limits of the last good one (DECISIONS R32). Runs on the GitHub Action, so it is node, not the app's Java.
const HEADER_BYTES = 48;
const M_PER_DEG = 111195;
const CELL = 1000; // micro-degrees, about 111 m
export const SAMPLE_POINTS = 200000; // dense enough to fill the grid squares of R41
export const MAX_LOST = 0.01;
export const MAX_CHANGED = 0.05;
const GRID = 45000; // micro-degrees, about 5 km
export const GRID_MIN_POINTS = 40;
export const GRID_MAX_LOST = 0.1;
const MUST_HAVE_M = 20;
const NEAR_PLACE_M = 10000;

/** Calls fn(limit, my, nodes) for every record; nodes are micro-degree [lat, lon]. */
export function eachRecord(buf, fn) {
  if (buf.toString('latin1', 0, 4) !== 'SGLM' || buf.readUInt16LE(4) !== 4) throw new Error('not a version 4 limits file');
  let p = HEADER_BYTES;
  const vi = () => {
    let n = 0, m = 1, b;
    do { b = buf[p++]; n += (b & 127) * m; m *= 128; } while (b & 128);
    return n;
  };
  const un = (z) => (z % 2 ? -(z + 1) / 2 : z / 2);
  let lat = buf.readInt32LE(24);
  let lon = buf.readInt32LE(28);
  for (let r = buf.readUInt32LE(16); r > 0; r--) {
    vi(); // way id
    const limit = buf[p++];
    const my = buf[p++] >= 4;
    const nodes = [];
    for (let k = vi(); k > 0; k--) {
      lat += un(vi());
      lon += un(vi());
      nodes.push([lat, lon]);
    }
    fn(limit, my, nodes);
  }
}

export function countByCountry(buf) {
  const n = { sg: 0, my: 0 };
  eachRecord(buf, (limit, my) => { n[my ? 'my' : 'sg']++; });
  return n;
}

/** A Singapore road without a tag shows the default 50; a Malaysian one shows nothing (0). */
const shown = (limit, my) => limit || (my ? 0 : 50);

/** Direction of a segment in degrees 0 to 180. */
const axis = (a, b) => ((Math.atan2((b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180e6), b[0] - a[0]) * 180) / Math.PI + 360) % 180;

function distanceM(p, a, b) {
  const k = Math.cos((p[0] * Math.PI) / 180e6);
  const ax = (a[1] - p[1]) * k, ay = a[0] - p[0];
  const dx = (b[1] - a[1]) * k, dy = b[0] - a[0];
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return (Math.hypot(ax + t * dx, ay + t * dy) * M_PER_DEG) / 1e6;
}

/** Which of the named points have a road with a limit within MUST_HAVE_M: one flag each. */
function limitAt(buf, named) {
  const at = named.map((m) => [m.at[0] * 1e6, m.at[1] * 1e6]);
  const found = at.map(() => false);
  eachRecord(buf, (limit, my, nodes) => {
    if (!shown(limit, my)) return;
    for (let i = 0; i < at.length; i++) {
      for (let s = 0; !found[i] && s + 1 < nodes.length; s++) {
        const [a, b] = [nodes[s], nodes[s + 1]];
        if (Math.abs(a[0] - at[i][0]) < 1e5 && distanceM(at[i], a, b) <= MUST_HAVE_M) found[i] = true;
      }
    }
  });
  return found;
}

/** The named places with no road with a limit: what a first pack is checked by, having nothing to be compared with. */
export function noLimitAt(buf, named) {
  const found = limitAt(buf, named);
  return named.filter((m, i) => !found[i]);
}

/**
 * Samples points that had a limit on refBuf (evenly through the file, inside `within` = [south, west, north, east] if given)
 * and compares them with newBuf: lost, when no road along the same line within 15 m, or only roads without a limit among the
 * nearest; changed, when none of the nearest shows the same limit. Returns { points, lost, changed, examples,
 * changedExamples, squares }, the examples being up to 10 [lat, lon] and the squares { at, points, lost } of the 5 km grid.
 */
export function compareLimits(refBuf, newBuf, { samples = SAMPLE_POINTS, within } = {}) {
  const [s0, w0, n0, e0] = (within || [-90, -180, 90, 180]).map((v) => v * 1e6);
  const eachSampled = (fn) => eachRecord(refBuf, (limit, my, nodes) => {
    if (!shown(limit, my)) return;
    const s = (nodes.length - 2) >> 1;
    const [a, b] = [nodes[s], nodes[s + 1]];
    const p = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    if (p[0] >= s0 && p[0] <= n0 && p[1] >= w0 && p[1] <= e0) fn(p, a, b, shown(limit, my));
  });
  let limited = 0;
  eachSampled(() => limited++);
  const step = Math.max(1, limited / samples);
  const points = [];
  let i = 0;
  let next = 0;
  eachSampled((p, a, b, limit) => {
    if (i++ < next) return;
    next += step;
    points.push({ p, axis: axis(a, b), limit, near: [] });
  });

  const cells = new Map();
  const key = (la, lo) => `${la},${lo}`;
  for (const q of points) {
    const [la, lo] = [Math.floor(q.p[0] / CELL), Math.floor(q.p[1] / CELL)];
    for (let y = la - 1; y <= la + 1; y++) {
      for (let x = lo - 1; x <= lo + 1; x++) {
        const k = key(y, x);
        if (!cells.has(k)) cells.set(k, []);
        cells.get(k).push(q);
      }
    }
  }
  eachRecord(newBuf, (limit, my, nodes) => {
    for (let s = 0; s + 1 < nodes.length; s++) {
      const [a, b] = [nodes[s], nodes[s + 1]];
      const seen = new Set();
      for (let y = Math.floor(Math.min(a[0], b[0]) / CELL); y <= Math.floor(Math.max(a[0], b[0]) / CELL); y++) {
        for (let x = Math.floor(Math.min(a[1], b[1]) / CELL); x <= Math.floor(Math.max(a[1], b[1]) / CELL); x++) {
          for (const q of cells.get(key(y, x)) || []) {
            if (seen.has(q)) continue;
            seen.add(q);
            const turn = Math.abs(q.axis - axis(a, b));
            const d = distanceM(q.p, a, b);
            if (d <= 15 && Math.min(turn, 180 - turn) <= 30) q.near.push(d, shown(limit, my));
          }
        }
      }
    }
  });

  const squares = new Map();
  const gone = [];
  const other = [];
  for (const q of points) {
    let best = Infinity;
    for (let k = 0; k < q.near.length; k += 2) best = Math.min(best, q.near[k]);
    let has = false, same = false;
    for (let k = 0; k < q.near.length; k += 2) {
      if (q.near[k] > best + 3 || !q.near[k + 1]) continue;
      has = true;
      if (q.near[k + 1] === q.limit) same = true;
    }
    const [y, x] = [Math.floor(q.p[0] / GRID), Math.floor(q.p[1] / GRID)];
    let sq = squares.get(key(y, x));
    if (!sq) squares.set(key(y, x), sq = { at: [((y + 0.5) * GRID) / 1e6, ((x + 0.5) * GRID) / 1e6], points: 0, lost: 0 });
    sq.points++;
    if (!has) { sq.lost++; gone.push(q); } else if (!same) other.push(q);
  }
  const examples = (list) => list.slice(0, 10).map((q) => q.p.map((v) => (v / 1e6).toFixed(5)));
  return {
    points: points.length, lost: gone.length, changed: other.length,
    examples: examples(gone), changedExamples: examples(other), squares: [...squares.values()],
  };
}

/** " (near <name>)" for the closest of the places within 10 km. */
function nearPlace([lat, lon], places) {
  let best = null;
  for (const p of places) {
    const d = (distanceM([lat * 1e6, lon * 1e6], [p.lat * 1e6, p.lon * 1e6], [p.lat * 1e6, p.lon * 1e6]));
    if (d <= NEAR_PLACE_M && (!best || d < best.d)) best = { d, name: p.name };
  }
  return best ? ` (near ${best.name})` : '';
}

const percent = (n, of) => (of ? (100 * n) / of : 0).toFixed(1) + '%';
const spot = ([lat, lon]) => `${Number(lat).toFixed(3)}, ${Number(lon).toFixed(3)}`;

/**
 * Why newBuf may not replace refBuf (R32, R41): too many limits lost in all or in one 5 km square, too many changed to another,
 * or none left on a must-have road ({ name, at: [lat, lon] }) that had one. Places ({ name, lat, lon }) name the squares.
 * Returns compareLimits' result with faults, a list of sentences that is empty when the map is good.
 */
export function limitFaults(refBuf, newBuf, { mustHave = [], places = [], within, samples } = {}) {
  const r = compareLimits(refBuf, newBuf, { within, samples });
  const faults = [];
  if (r.lost > MAX_LOST * r.points) {
    faults.push(`${percent(r.lost, r.points)} of the sampled points lost their limit (at most ${MAX_LOST * 100}%)`);
  }
  if (r.changed > MAX_CHANGED * r.points) {
    const eg = r.changedExamples[0];
    faults.push(`${percent(r.changed, r.points)} of the sampled points changed to another limit (at most ${MAX_CHANGED * 100}%), e.g. ${spot(eg)}${nearPlace(eg, places)}`);
  }
  const bad = r.squares.filter((q) => q.points >= GRID_MIN_POINTS && q.lost > GRID_MAX_LOST * q.points).sort((a, b) => b.lost - a.lost);
  for (const q of bad.slice(0, 5)) {
    faults.push(`${q.lost} of ${q.points} sampled points lost their limit in the 5 km square at ${spot(q.at)}${nearPlace(q.at, places)}`);
  }
  if (bad.length > 5) faults.push(`${bad.length - 5} more squares lost theirs`);
  const before = limitAt(refBuf, mustHave);
  const now = limitAt(newBuf, mustHave);
  const gone = [...new Set(mustHave.filter((m, i) => before[i] && !now[i]).map((m) => m.name))];
  for (const name of gone) faults.push(`no limit on ${name}, which had one`);
  return { ...r, faults };
}
