// What a run says when a region fails or is held back: the step, the reason, what to do first and how to restart just that
// region (DECISIONS R34). Every such text is here. Also the retry rule and the check of the workflow's region input.
//   node tools/maps/failures.mjs regions                          checks $REGIONS and $ACCEPT, writes MAP_* to $GITHUB_ENV
//   node tools/maps/failures.mjs stale                            on the schedule: which regions are old enough to build
//   node tools/maps/failures.mjs record <file> <type> <message>   fetch-extract.sh notes why a region failed
//   node tools/maps/failures.mjs extract-report <dir> <id...>     what fetch-extract.sh prints at its end
//   node tools/maps/failures.mjs release-check <repo> <tag> <manifest.json> [id being uploaded...]
//   node tools/maps/failures.mjs release-verify <repo> <tag> <manifest.json> [id uploaded...]
//   node tools/maps/failures.mjs lists-unread <why>               warning: the list asset could not be downloaded
//   node tools/maps/failures.mjs lists-not-kept                   warning: the list asset could not be uploaded
//   node tools/maps/failures.mjs unpublished [id...]              summary line: meant to be published and was not
//   node tools/maps/failures.mjs published <why> [id...]          the published packs cannot be read
//   node tools/maps/failures.mjs crashed [id...]                  the build stopped before its end
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SG_RELATION = 536780;
const WORKFLOW = 'Actions > Build & Publish Offline Map Packs > Run workflow';

export const regionIds = () => JSON.parse(fs.readFileSync(path.join(here, 'regions.json'), 'utf8')).regions.map((r) => r.id);

export class RegionError extends Error {
  constructor(type, message, extra = {}) {
    super(message);
    this.type = type;
    Object.assign(this, extra);
  }
}

/** Seconds to wait before the second and third try (MAPS_RETRY_WAITS="0 0" in tests). */
export const retryWaits = () => (process.env.MAPS_RETRY_WAITS ?? '10 30').split(' ').filter(Boolean).map(Number);

/** Runs fn up to three times. An error marked fatal is not tried again. */
export async function retry(fn, log = console.log) {
  const waits = retryWaits();
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (e.fatal || i >= waits.length) throw e;
      log(`  ${e.message}; retrying in ${waits[i]}s...`);
      await new Promise((r) => setTimeout(r, waits[i] * 1000));
    }
  }
}

const TYPES = {
  download: ['download', 'Usually temporary: restart. A scheduled run on the 1st or 2nd is tried again by itself the next day.'],
  checksum: ['checksum', 'The download was damaged; the restart fetches it again.'],
  outline: ['Singapore outline', `All three outlines failed: check the border on OpenStreetMap relation ${SG_RELATION} (https://www.openstreetmap.org/relation/${SG_RELATION}), then restart.`],
  check: ['limit check', 'Do not publish it by hand. Restart after a day, in case OpenStreetMap was being edited; if it repeats, the builder or the data needs a look.'],
  first: ['first pack check', 'Do not publish it by hand. Look at these places on OpenStreetMap: if a limit was lost by an edit, restart after a day; if the place is wrong, correct mustHave in regions.json and sync.'],
  reference: ['published pack', 'Look at that zip on the release. If it is damaged, run again with accept for this region: the new pack is then compared with nothing.'],
  release: ['release check', 'Restart these regions: that uploads their zips and manifest.json together.'],
  cameras: ['camera rules', 'Nothing was uploaded. Do not publish it by hand: the builder or the list in camera-rules.json needs a look.'],
  border: ['country border', 'Check the border of that country on OpenStreetMap. If its kept file in outlines/ is missing or damaged, restore it and sync. Then restart.'],
  size: ['pack size', 'A restart does not help: split the region into smaller parts in regions.json, then sync.'],
  other: ['error', 'Read the reason and the log above, then restart.'],
};

export const failureFile = (cacheDir, id) => path.join(cacheDir, `failed-${id}.json`);

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();

export function restartText(ids) {
  const list = ids.join(' ');
  const args = list ? ` ${list}` : '';
  const commands = [
    'bash tools/maps/fetch-published.sh',
    `bash tools/maps/fetch-extract.sh${args}`,
    `node --max-old-space-size=3500 tools/maps/build-pack.mjs --reference tools/maps/reference${args}`,
    'bash tools/maps/publish-maps.sh',
  ];
  return [
    `Restart ${list ? 'just ' + (ids.length > 1 ? 'these regions' : 'this region') : 'the run'}`,
    `On GitHub: ${WORKFLOW} > regions: ${list ? '`' + list + '`' : '(leave blank)'}`,
    'On this computer, from the repository folder, one command at a time:',
    ...commands.map((c) => '```\n' + c + '\n```'),
  ].join('\n\n');
}

/** failed: [{ id, type, message, publishedKept?, meanwhile?, examples? }]; publishedKept false says there is no published version. */
export function failureText(failed) {
  const blocks = failed.map((f) => {
    const [step, advice] = TYPES[f.type] || TYPES.other;
    const meanwhile = f.meanwhile ?? (f.publishedKept === false ? 'There is no published version of it yet.' : 'Users keep the current version.');
    const lines = [`${f.id}: ${step}: ${oneLine(f.message)}. ${meanwhile}`, `What to do first: ${advice}`];
    if (f.lists?.length) lines.push(...f.lists.map((t) => `Also: ${t}`));
    if (takesAccept(f.type)) lines.push(acceptHint(f.id));
    if (f.examples?.length) lines.push(`Examples (lat, lon): ${f.examples.map(([a, o]) => `${a}, ${o}`).join('; ')}`);
    return lines.join('\n');
  });
  return [`${failed.length} map region(s) failed: ${failed.map((f) => f.id).join(' ')}`, ...blocks, restartText(failed.map((f) => f.id))].join('\n\n') + '\n';
}

/** The type's step and first advice. */
export const adviceOf = (type) => TYPES[type] || TYPES.other;

/** On GitHub, a line for the job that writes the issue (issue.mjs). */
function note(entry) {
  const file = process.env.MAPS_REPORT;
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + '\n');
}

const words = (text) => (text || '').split(/\s+/).filter(Boolean);
/** The regions whose comparison a person has accepted (R50); never on the monthly run. */
export const acceptedIds = (text) => (process.env.GITHUB_EVENT_NAME === 'schedule' ? [] : checkIds(words(text)));
export const takesAccept = (type) => type === 'check' || type === 'first';
export const acceptHint = (id) => `If the named places really changed, run again with accept: ${id}.`;

/** To the terminal, the run's summary page on GitHub, and one annotation per region. */
function emit(text, annotations) {
  console.error('\n' + text);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
  if (process.env.GITHUB_ACTIONS) for (const a of annotations) console.log(a);
}

const escape = (s) => oneLine(s).replace(/%/g, '%25');

export function reportFailed(failed) {
  note({ failed });
  emit(failureText(failed), failed.map((f) => `::error title=Map region ${f.id} failed::${(TYPES[f.type] || TYPES.other)[0]}: ${escape(f.message)}`));
}

/** A fallback outline: the region was built, so there is nothing to restart. */
export function reportFallback(id, step, why) {
  const text = `a fallback Singapore outline was used (step ${step}): ${oneLine(why)}. The region was built. Check OpenStreetMap relation ${SG_RELATION} when convenient.`;
  note({ warning: { id, text } });
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${id}: ${text}\n\n`);
  console.log(process.env.GITHUB_ACTIONS ? `::warning title=Map region ${id}::${escape(text)}` : `  WARNING ${id}: ${text}`);
}

/** A last good source list was used instead of a new one (R54): the regions were built, so there is nothing to restart. */
export function reportList(ids, text, taken = false) {
  for (const id of ids) note({ list: { id, text, ...(taken && { taken }) } });
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${ids.join(', ')}: ${text}\n\n`);
  console.log(process.env.GITHUB_ACTIONS ? `::warning title=Map source list::${escape(text)}` : `  WARNING ${ids.join(' ')}: ${text}`);
}

const summary = (text) => {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n\n');
};

/** An allowed neighbour's border that cannot be used (N10f): the region was built without that country's cameras. */
export function reportOpenBorder(id, code) {
  const text = `no usable outline of ${code}: its cameras are left out`;
  note({ list: { id, text, open: true } });
  summary(`${id}: ${text}`);
  console.log(`  ${id}: ${text}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::warning title=Map region ${id}::${escape(text)}`);
}

/** A country outline that did not pass, or whose kept file cannot be used (N18): the region was built. */
export function reportBorder(id, text) {
  note({ list: { id, text, border: true } });
  summary(`${id}: ${text}`);
  console.log(process.env.GITHUB_ACTIONS ? `::warning title=Map region ${id}::${escape(text)}` : `  WARNING ${id}: ${text}`);
}

/** A loss under the limit: a line on the summary, nothing for the issue (R57e). */
export function reportSmallLoss(text) {
  summary(text);
  console.log(`  ${text}`);
}

/** The list asset is at fault, so the seed is used: never a reason to stop (R57b, R57c). */
export function reportListsUnread(why) {
  const text = `last-good-sources.json.gz from the release is not used (${oneLine(why)}); the lists in the repository are used.`;
  summary(text);
  console.log(process.env.GITHUB_ACTIONS ? `::warning title=Map source lists::${escape(text)}` : `  WARNING: ${text}`);
}

/** The maps are up and the list asset is not: the next run compares with an older one (R54). */
function reportListsNotKept() {
  const text = 'the last good source lists could not be uploaded; the maps are published. The next run compares with the lists already there.';
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n\n');
  console.log(process.env.GITHUB_ACTIONS ? `::warning title=Map source lists::${text}` : `  WARNING: ${text}`);
}

export function reportAccepted(id) {
  const text = 'accepted by hand: the comparison with the last good map is skipped';
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${id}: ${text}\n\n`);
  console.log(process.env.GITHUB_ACTIONS ? `::warning title=Map region ${id}::${text}` : `  ${id}: ${text}`);
}

/** The packs of the manifest whose zip on the release is missing, another one or cannot be checked (R43, R49). */
export function releaseFaults(assets, manifest) {
  const byName = new Map(assets.map((a) => [a.name, a]));
  const faults = [];
  for (const p of manifest.packs) {
    const a = byName.get(`${p.id}.zip`);
    let message = null;
    if (!a) message = `${p.id}.zip is in manifest.json but not on the release`;
    else if (a.size !== p.downloadBytes || (a.digest && a.digest !== `sha256:${p.sha256}`)) {
      message = `${p.id}.zip on the release is not the one in manifest.json`;
    } else if (!a.digest) message = `GitHub gives no checksum for ${p.id}.zip, so it cannot be checked against manifest.json`;
    if (message) faults.push({ id: p.id, type: 'release', message, meanwhile: 'Its downloads fail their check until then.' });
  }
  return faults;
}

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
// Only the API gives the checksums: `gh release view` of older gh versions leaves them out
const releaseAssets = (repo, tag) => JSON.parse(gh('api', `repos/${repo}/releases/tags/${tag}`, '--jq', '.assets'));

function cannotCheck(e, ids) {
  const why = oneLine(e.stderr || e.message);
  note({ general: `the release could not be checked against manifest.json: ${why}` });
  emit(`The release could not be checked against manifest.json (${why}).\n\n${restartText(ids)}\n`,
    ['::error title=Map release check failed::the release cannot be read']);
}

/** Before an upload: says which zips that stay disagree with manifest; they do not stop the others (R49). False: unreadable. */
function checkRelease(repo, tag, manifest, uploading) {
  try {
    for (const f of releaseFaults(releaseAssets(repo, tag), readJson(manifest))) {
      if (!uploading.includes(f.id)) console.error(`  ${f.message}; it is reported after the upload of the others.`);
    }
    return true;
  } catch (e) {
    cannotCheck(e, uploading);
    return false;
  }
}

/** The release's own manifest and the packs in it whose zips disagree. Throws when either cannot be read. */
export function onlineRelease(repo, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-check-'));
  try {
    const file = path.join(dir, 'manifest.json');
    gh('release', 'download', tag, '-p', 'manifest.json', '-O', file, '--repo', repo);
    const manifest = readJson(file);
    return { manifest, faults: releaseFaults(releaseAssets(repo, tag), manifest) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * At the end of an upload: the release's own manifest against its zips. A region of `meant` is published when that manifest holds
 * the entry of the local one and its zip agrees; the others are reported. Notes what was published for the issue.
 */
function verifyRelease(repo, tag, manifest, uploaded) {
  const meant = regionIds().filter((id) => uploaded.includes(id));
  let faults;
  let published;
  try {
    const online = onlineRelease(repo, tag);
    faults = online.faults;
    const sha = (m, id) => m.packs.find((p) => p.id === id)?.sha256;
    const local = readJson(manifest);
    published = meant.filter((id) => sha(online.manifest, id) === sha(local, id) && !faults.some((f) => f.id === id));
  } catch (e) {
    cannotCheck(e, meant);
    return false;
  }
  for (const id of meant.filter((i) => !published.includes(i) && !faults.some((f) => f.id === i))) {
    faults.push({ id, type: 'release', message: 'it was not published: the upload did not happen or did not complete' });
  }
  note({ published });
  if (faults.length) reportFailed(faults);
  return !faults.length;
}

const DAY_MS = 86400000;
const FRESH_DAYS = 5;
const day = (yyyymmdd) => Date.UTC(Math.floor(yyyymmdd / 10000), (Math.floor(yyyymmdd / 100) % 100) - 1, yyyymmdd % 100);

/**
 * The schedule's choice (R58): the regions whose published map data is more than 5 days old, or that have none. A release whose
 * manifest cannot be read chooses all of them; the step that downloads the packs then says why.
 */
function chooseStale(repo, tag) {
  const published = new Map();
  let manifest = null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'map-stale-'));
  try {
    const file = path.join(dir, 'manifest.json');
    gh('release', 'download', tag, '-p', 'manifest.json', '-O', file, '--repo', repo);
    manifest = readJson(file);
    for (const p of manifest.packs) published.set(p.id, p.dataDate);
  } catch (e) {
    console.log(`  The published manifest cannot be read (${oneLine(e.stderr || e.message)}): every region is chosen`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const today = Date.parse(process.env.MAPS_TODAY || new Date().toISOString().slice(0, 10));
  const chosen = regionIds().filter((id) => !(today - day(published.get(id)) <= FRESH_DAYS * DAY_MS));
  // fresh: not chosen and its zip is the manifest's, so as good as published for the issue (R60)
  let fresh = [];
  try {
    const faults = releaseFaults(releaseAssets(repo, tag), manifest);
    fresh = regionIds().filter((id) => !chosen.includes(id) && !faults.some((f) => f.id === id));
  } catch (e) {
    console.log(`  The release's zips cannot be checked (${oneLine(e.stderr || e.message)})`);
  }
  note({ chosen, fresh });
  const text = chosen.length ? `On the schedule, building: ${chosen.join(' ')}` : `Every published map is ${FRESH_DAYS} days old or less: nothing to build.`;
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n\n');
  console.log(text);
  // an empty MAP_REGIONS would mean all of them, so "none" is its own output
  if (chosen.length && process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, `MAP_REGIONS=${chosen.join(' ')}\n`);
  if (!chosen.length && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'none=true\n');
}

/** One line on the run's summary page: every region the run was meant to publish and did not, whatever stopped it (R49). */
function reportUnpublished(meant) {
  const file = process.env.MAPS_REPORT;
  const published = new Set();
  for (const line of file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []) {
    if (line) for (const id of JSON.parse(line).published || []) published.add(id);
  }
  const missing = (meant.length ? meant : regionIds()).filter((id) => !published.has(id));
  if (missing.length) emit(`Not published in this run: ${missing.join(' ')}\n`, []);
}

/** { publishedKept: false } for a region the downloaded manifest does not hold; nothing without a downloaded one. */
function neverPublished(id) {
  try {
    const { packs } = readJson(path.join(here, 'reference', 'manifest.json'));
    return packs.some((p) => p.id === id) ? {} : { publishedKept: false };
  } catch {
    return {};
  }
}

/** checkIds for a workflow input: a refused value is noted, so the issue names it (R51). */
function typedIds(input, read) {
  try {
    return read();
  } catch (e) {
    note({ general: `the input ${input} was refused: ${e.message}` });
    throw e;
  }
}

/** The ids in a list typed by a person, or a RangeError naming the valid ones. */
export function checkIds(list) {
  const valid = regionIds();
  const bad = list.filter((id) => !valid.includes(id));
  if (bad.length) throw new RangeError(`Unknown region id: ${bad.map((b) => JSON.stringify(b)).join(' ')}. Valid ids: ${valid.join(' ')}`);
  return list;
}

function main([command, ...args]) {
  if (command === 'regions') {
    const ids = typedIds('regions', () => checkIds(words(process.env.REGIONS)));
    const accept = typedIds('accept', () => acceptedIds(process.env.ACCEPT));
    if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, `MAP_REGIONS=${ids.join(' ')}\nMAP_ACCEPT=${accept.join(' ')}\n`);
  } else if (command === 'stale') {
    chooseStale(process.env.GITHUB_REPOSITORY || 'tcmean/zker-hub-link-maps', 'maps-v1');
  } else if (command === 'check-ids') {
    checkIds(args);
  } else if (command === 'record') {
    const [file, type, ...message] = args;
    fs.writeFileSync(file, JSON.stringify({ type, message: message.join(' ') }));
  } else if (command === 'extract-report') {
    const [cacheDir, ...ids] = args;
    // the build step that follows on GitHub writes the summary page, so only the terminal here
    console.error('\n' + failureText(ids.map((id) => ({ id, ...JSON.parse(fs.readFileSync(failureFile(cacheDir, id), 'utf8')), ...neverPublished(id) }))));
  } else if (command === 'release-check') {
    const [repo, tag, manifest, ...uploading] = args;
    if (!checkRelease(repo, tag, manifest, uploading)) process.exitCode = 1;
  } else if (command === 'release-verify') {
    const [repo, tag, manifest, ...meant] = args;
    if (!verifyRelease(repo, tag, manifest, meant)) process.exitCode = 1;
  } else if (command === 'lists-unread') {
    reportListsUnread(args.join(' '));
  } else if (command === 'lists-not-kept') {
    reportListsNotKept();
  } else if (command === 'unpublished') {
    reportUnpublished(args);
  } else if (command === 'published' || command === 'crashed') {
    const [why, ids] = command === 'published' ? [args[0], args.slice(1)] : ['', args];
    const text = [command === 'published'
      ? `The published manifest cannot be read, so nothing was uploaded (${oneLine(why)}). Users keep the current versions.\n\nWhat to do first: usually temporary, restart. If the maps-v1 release has packs but no manifest.json, upload the last good manifest.json to it first.`
      : 'The build stopped before its end (out of memory or a crash), so nothing was uploaded. Users keep the current versions.\n\nWhat to do first: restart; if it repeats, read the log of the build step.',
    restartText(checkIds(ids))].join('\n\n') + '\n';
    // a reason already noted (a camera list that cannot be used) is not a crash
    const report = process.env.MAPS_REPORT;
    if (command === 'crashed' && report && fs.existsSync(report) && fs.readFileSync(report, 'utf8').includes('"failed"')) return;
    note({ general: command === 'published' ? `the published manifest cannot be read: ${oneLine(why)}` : 'the build stopped before its end (out of memory or a crash)' });
    emit(text, [`::error title=Map build failed::${command === 'published' ? 'the published manifest cannot be read' : 'the build stopped before its end'}`]);
  } else {
    throw new RangeError('Unknown command: ' + command);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
