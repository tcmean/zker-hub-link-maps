// Which countries' cameras may be in a pack (DECISIONS N5 to N7 of more-regions): camera-rules.json, each region's countryCode and
// neighbours in regions.json, and the last gate on the finished zips. The country where a camera stands decides. Not legal advice.
//   node tools/maps/camera-rules.mjs check <out folder> <region-id...>     refuses a finished pack that breaks the list
//   node tools/maps/camera-rules.mjs lists <last-good folder>              removes the kept lists that may not be published
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { joinChains } from '../osm-limits/build-background.mjs';
import { decode } from '../speed-cameras/cameras.mjs';
import { relationWays, joinGaps, containsPoint, sgOutline } from './outline.mjs';
import { reportFailed } from './failures.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const RULES_FILE = path.join(here, 'camera-rules.json');
/** A camera this close to the border stands on it, and is left out. */
const ON_BORDER_M = 10;
const M_PER_DEG = 111195;

const isCode = (c) => /^[A-Z]{2}$/.test(c);

/** allows(code): true only for a country the list says yes to. A list that is missing or damaged throws: nothing is built. */
export function loadRules(file = RULES_FILE) {
    let countries;
    try {
        countries = JSON.parse(fs.readFileSync(file, 'utf8')).countries;
        if (!Array.isArray(countries) || !countries.length) throw new Error('no countries');
        const bad = countries.find((c) => !isCode(c.code) || !['yes', 'no'].includes(c.cameras) || !c.name || !c.reason || !c.source || !c.checked);
        if (bad) throw new Error(`incomplete entry ${JSON.stringify(bad.code)}`);
        if (new Set(countries.map((c) => c.code)).size !== countries.length) throw new Error('a country is listed twice');
    } catch (e) {
        throw new Error(`camera-rules.json cannot be used (${String(e.message).split('\n')[0]}): nothing is built without it`);
    }
    const yes = new Set(countries.filter((c) => c.cameras === 'yes').map((c) => c.code));
    return { allows: (code) => yes.has(code) };
}

/**
 * countries: whose cameras may be in the region's pack; restricted: only those inside the outline of one of them (N8), because
 * a neighbour is not allowed; all: its own country and every neighbour.
 */
export function regionRule(rules, reg) {
    if (!isCode(reg.countryCode) || !Array.isArray(reg.neighbours) || !reg.neighbours.every(isCode)) {
        throw new Error(`region ${reg.id} in regions.json needs countryCode and neighbours`);
    }
    const all = [reg.countryCode, ...reg.neighbours];
    if (!rules.allows(reg.countryCode)) return { countries: [], restricted: false, all };
    const restricted = !reg.neighbours.every((c) => rules.allows(c));
    return { countries: restricted ? all.filter((c) => rules.allows(c)) : all, restricted, all };
}

/** Whether a kept list may be published as it is (N7); one without countries was stored before the rules. */
export function publishable(rules, regions, key, list) {
    if (key === 'school-zones') return true;
    if (!key.startsWith('osm-')) return rules.allows('SG');
    const reg = regions.find((r) => 'osm-' + r.id === key);
    if (!reg) return false;
    const rule = regionRule(rules, reg);
    return !!rule.countries.length && (list.countries || rule.all).every((c) => rule.countries.includes(c));
}

const readRegions = () => JSON.parse(fs.readFileSync(path.join(here, 'regions.json'), 'utf8')).regions;

/** For the sync of the maps repository (N10a): a kept list the rules do not allow now is removed whole. */
function filterLists(dir) {
    const rules = loadRules();
    const regions = readRegions();
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
        const list = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (publishable(rules, regions, f.slice(0, -5), list)) continue;
        fs.rmSync(path.join(dir, f));
        console.log(`  left out by the camera rules: last-good/${f}`);
    }
}

function metresToSegment(p, a, b) {
    const k = Math.cos((p.lat * Math.PI) / 180);
    const [ax, ay, bx, by] = [(a[1] - p.lon) * k, a[0] - p.lat, (b[1] - p.lon) * k, b[0] - p.lat];
    const [dx, dy] = [bx - ax, by - ay];
    const t = dx || dy ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy))) : 0;
    return Math.hypot(ax + t * dx, ay + t * dy) * M_PER_DEG;
}

const onBorder = (rings, p) => rings.some((r) => r.some((a, i) => i && metresToSegment(p, r[i - 1], a) <= ON_BORDER_M));

/**
 * inside(place) for a country's outline: Singapore's as the limits use it (its kept outline stands in), another's from the
 * relations in countries.opl. One on the border line is not inside. An outline that does not close or misses a landmark throws.
 */
export async function countryOutline(code, osmDir, landmarks = []) {
    let rings;
    if (code === 'SG') {
        ({ rings } = await sgOutline(path.join(osmDir, 'sg-outline.opl'), { log: () => {} }));
    } else {
        const file = path.join(osmDir, 'countries.opl');
        const found = fs.existsSync(file) ? (await relationWays(file, 'ISO3166-1', [code])).get(code) || [] : [];
        rings = found.length ? joinGaps(joinChains(found)) : [];
    }
    const closed = (r) => r.length >= 4 && String(r[0]) === String(r[r.length - 1]);
    if (!rings.length || !rings.every(closed)) throw new Error(`the outline of ${code} is missing or does not close`);
    const missed = landmarks.filter((l) => !containsPoint(rings, l.lat, l.lon));
    if (missed.length) throw new Error(`the outline of ${code} does not hold ${missed.map((l) => l.name).join(', ')}`);
    return (p) => containsPoint(rings, p.lat, p.lon) && !onBorder(rings, p);
}

/**
 * allows(place): inside one of these countries (N8). The own country's outline must be usable; a neighbour's that is not is
 * named in missing, and its cameras are then inside no outline.
 */
export async function insideAny(codes, own, osmDir, landmarks) {
    const outlines = [];
    const countries = [];
    const missing = [];
    for (const code of codes) {
        try {
            outlines.push(await countryOutline(code, osmDir, code === own ? landmarks : []));
            countries.push(code);
        } catch (e) {
            if (code === own) throw e;
            missing.push(code);
        }
    }
    return { countries, missing, allows: (p) => outlines.some((inside) => inside(p)) };
}

/** The region's rule with allows(place). */
export async function cameraArea(rules, reg, osmDir) {
    const rule = regionRule(rules, reg);
    if (!rule.countries.length) return { ...rule, allows: () => false };
    if (!rule.restricted) return { ...rule, allows: () => true };
    return { ...rule, ...await insideAny(rule.countries, reg.countryCode, osmDir, reg.landmarks) };
}

/** Why a finished pack breaks the list, or null. No position is named. */
async function packFault(rules, reg, dir) {
    const zip = path.join(dir, `${reg.id}.zip`);
    const part = (name) => execFileSync('unzip', ['-p', zip, name], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
    const { records } = decode(part('cameras.bin'));
    const rule = regionRule(rules, reg);
    if (!rule.countries.length) {
        const counted = JSON.parse(part('pack.json')).cameraCount;
        return records.length || counted ? `${records.length || counted} camera(s) although ${reg.countryCode} allows none` : null;
    }
    if (!rule.restricted) return null;
    const area = await cameraArea(rules, reg, path.join(here, '.cache', 'osm-' + reg.id));
    const outside = records.filter((r) => !area.allows(r)).length;
    return outside ? `${outside} camera(s) outside the allowed countries (${area.countries.join(', ')})` : null;
}

async function check(dir, ids) {
    const rules = loadRules();
    const regions = readRegions();
    const failed = [];
    for (const id of ids) {
        let message;
        try {
            const reg = regions.find((r) => r.id === id);
            message = reg ? await packFault(rules, reg, dir) : 'the region is not in regions.json';
        } catch (e) {
            message = `the pack cannot be checked: ${String(e.message).split('\n')[0]}`;
        }
        if (message) failed.push({ id, type: 'cameras', message });
    }
    if (failed.length) reportFailed(failed);
    return !failed.length;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [command, dir, ...ids] = process.argv.slice(2);
    const fail = (e) => {
        console.error(e.message);
        process.exit(1);
    };
    if (command === 'lists' && dir) {
        try {
            filterLists(path.resolve(dir));
        } catch (e) {
            fail(e);
        }
    } else if (command === 'check' && dir && ids.length) {
        check(path.resolve(dir), ids).then((ok) => { process.exitCode = ok ? 0 : 1; }, fail);
    } else {
        console.error('Usage: node tools/maps/camera-rules.mjs check <out folder> <region-id...> | lists <last-good folder>');
        process.exit(2);
    }
}
