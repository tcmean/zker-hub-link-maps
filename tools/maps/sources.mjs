// The last good source lists (DECISIONS R54): the two data.gov.sg camera lists, the LTA school zones and each region's
// OpenStreetMap cameras. A new list that cannot be read, is empty or has lost too much is not used: the last good one is, whole,
// with its own date. They are kept in one release asset and, for a first run or an unreadable asset, in last-good/<key>.json.
// A list: { date: 'yyyy-mm-dd', records }.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { distanceMetres, STORED_TYPE } from '../speed-cameras/cameras.mjs';
import { RegionError, reportListsUnread } from './failures.mjs';

export const ASSET = 'last-good-sources.json.gz';
const LOST_MIN = 3;
const LOST_SHARE = 0.1;
const LOST_MIN_MOBILE = 2; // there are only 3 sites (R56)
const LOST_SHARE_MOBILE = 0.5;
const SAME_M = 100;
const PLACES = 5;
const SCHEMA = 1;
const EDGE = 0.1; // degrees past a region's bounds that still count as in it (R57d)

const LABELS = {
    'sg-speed': 'Singapore speed cameras (data.gov.sg)',
    'sg-mobile': 'Singapore mobile camera sites (data.gov.sg)',
    'school-zones': 'School zones (LTA, data.gov.sg)',
};
const label = (key) => LABELS[key] || `OpenStreetMap cameras of ${key.replace(/^osm-/, '')}`;

/** A camera's place, or the middle of a school zone's box ([west, south, east, north]). */
const place = (r) => (r.box ? { lat: (r.box[1] + r.box[3]) / 2, lon: (r.box[0] + r.box[2]) / 2 } : r);

/** The places of the old records with no new record within 100 m. */
export function vanished(before, now) {
    const places = now.map(place);
    return before.map(place).filter((a) => !places.some((b) => distanceMetres(a, b) <= SAME_M));
}

/** The first record of a list that cannot be a place in the region, bounds [south, west, north, east]; none without bounds. */
function outside(records, bounds) {
    if (!bounds) return undefined;
    const [south, west, north, east] = bounds;
    return records.map(place).find((p) => !(p.lat >= south - EDGE && p.lat <= north + EDGE && p.lon >= west - EDGE && p.lon <= east + EDGE));
}

/**
 * Which list to build with. load reads the new one. Returns { list, fresh, problem?, gone?, acceptable?, taken?, small?,
 * impossible? }; throws when the new list is bad and there is no last good one. accepted takes a short list, never an empty,
 * unreadable or impossible one. What vanished is always said (R57): refused (acceptable), taken by accept, or small.
 */
export async function choose(key, load, last, { accepted = false, bounds, hide = false } = {}) {
    const kept = last?.records.length ? last : null;
    let next;
    let error;
    try {
        next = await load();
    } catch (e) {
        error = e;
    }
    // a region may really have no OpenStreetMap camera
    if (next && !next.records.length && !kept && key.startsWith('osm-')) return { list: next, fresh: true };
    const bad = next && outside(next.records, bounds);
    if (error || !next.records.length || bad) {
        const problem = error ? `the new list could not be downloaded or read (${String(error.message).split('\n')[0]})`
            : bad ? `the new list has a record that is no place in its region${hide ? '' : ` (${bad.lat}, ${bad.lon})`}` : 'the new list is empty';
        if (!kept) throw new RegionError(error?.type || 'other', `${label(key)}: ${problem}, and there is no last good list`);
        return { list: kept, fresh: false, problem, ...(bad && { impossible: true }) };
    }
    const gone = kept ? vanished(kept.records, next.records) : [];
    if (!gone.length) return { list: next, fresh: true };
    const [min, share] = key === 'sg-mobile' ? [LOST_MIN_MOBILE, LOST_SHARE_MOBILE] : [LOST_MIN, LOST_SHARE];
    const lost = { problem: `${gone.length} of ${kept.records.length} vanished`, gone: gone.slice(0, PLACES) };
    if (gone.length < min || gone.length <= share * kept.records.length) return { list: next, fresh: true, ...lost, small: true };
    if (accepted) return { list: next, fresh: true, ...lost, taken: true };
    return { list: kept, fresh: false, ...lost, acceptable: true };
}

const goneText = (gone) => (gone ? ` Gone: ${gone.map((p) => `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`).join('; ')}.` : '');

/** regions: what to type into accept to take the new list. stored: a list taken by accept is now the last good one. */
export function warningText(key, { list, problem, gone, acceptable, taken, small }, regions, stored = false) {
    const shared = stored && !key.startsWith('osm-') ? ' for every region' : '';
    const done = taken ? `the new list of ${list.date} was taken by accept${stored ? ` and is now the last good list${shared}` : ''}`
        : small ? 'the new list was used' : `the list of ${list.date} was used`;
    let text = `${label(key)}: ${problem}; ${done}.${goneText(gone)}`;
    if (acceptable) text += ` If the change is real, run again with accept: ${regions.join(' ')}.`;
    return text;
}

/** For a region held back for any reason: its lists that shrank past the limit or were not usable (R57a). */
export const heldTexts = (used) => [...used].filter(([, r]) => r.problem && !r.small)
    .map(([key, r]) => `${label(key)}: ${r.problem}.${goneText(r.gone)}`);

const isCamera = (r) => Number.isFinite(r.lat) && Number.isFinite(r.lon) && r.kind in STORED_TYPE && Number.isInteger(r.src)
    && /^\d+$/.test(r.id) && (r.bearing === null || Number.isFinite(r.bearing));
const isZone = (r) => Array.isArray(r.box) && r.box.length === 4 && r.box.every(Number.isFinite) && Array.isArray(r.polygons);
const isList = (key, l) => /^\d{4}-\d{2}-\d{2}$/.test(l?.date) && Array.isArray(l.records) && l.records.length > 0
    && l.records.every((r) => !!r && (key === 'school-zones' ? isZone(r) : isCamera(r)));

/** The last good lists: the seed, with every list the asset holds whole in its place. An asset at fault never stops a run. */
export function lastGood(seedDir, assetFile) {
    const lists = {};
    for (const f of fs.existsSync(seedDir) ? fs.readdirSync(seedDir) : []) {
        if (f.endsWith('.json')) lists[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(seedDir, f), 'utf8'));
    }
    if (assetFile && fs.existsSync(assetFile)) {
        try {
            const asset = JSON.parse(zlib.gunzipSync(fs.readFileSync(assetFile)));
            if (asset.schemaVersion !== SCHEMA) throw new Error(`schemaVersion ${asset.schemaVersion}`);
            for (const [key, l] of Object.entries(asset.lists)) {
                if (isList(key, l)) lists[key] = l;
                else reportListsUnread(`its list ${key} is empty or incomplete`);
            }
        } catch (e) {
            reportListsUnread(String(e.message).split('\n')[0]);
        }
    }
    return lists;
}

export function writeAsset(file, lists) {
    fs.writeFileSync(file, zlib.gzipSync(JSON.stringify({ schemaVersion: SCHEMA, lists }), { level: 9 }));
}
