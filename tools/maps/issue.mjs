// The one open GitHub issue about the map runs (DECISIONS R45), written by the workflow's second job: opened or commented when a
// run fails, was cancelled before all was published (R51) or passes only on a fallback outline, closed by the run that leaves nothing failing. All it needs comes from the
// environment: RESULT (of the build job), REGIONS (the typed input), REPORT (what failures.mjs noted, published regions too),
// RUN_URL, GITHUB_REPOSITORY, GITHUB_REPOSITORY_OWNER. gh gets every text as a file.
// The repository is public: build details only, no local paths, tokens or mentions.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { acceptHint, adviceOf, onlineRelease, regionIds, restartText, SG_RELATION, takesAccept } from './failures.mjs';

const LABEL = 'map-build';
const MARKER = /^<!-- map-build (\{[^\n]*?\}) -->\n/;
const ALL = '*'; // a failure that names no region: the typed input was refused
const TAG = 'maps-v1';

const { RESULT, REGIONS = '', REPORT = '', RUN_URL = '', GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_OWNER: owner } = process.env;
const CANCELLED = RESULT === 'cancelled'; // by a person or by the time limit
const valid = regionIds();
const inOrder = (ids) => [ALL, ...valid].filter((id) => ids.includes(id));

/** Text from data, safe to put inside a fenced block. */
const clean = (text) => String(text ?? '')
  .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
  .replace(/(?:\/(?:home|Users|tmp|var|opt|root|runner|__w))\/[^\s'"`)]*/g, '<path>')
  .replace(/\b(?:gh[pousr]_|github_pat_)\w+/g, '<token>')
  .replace(/@/g, '@\u200b')
  .replace(/\s+/g, ' ')
  .slice(0, 600);

function fenced(lines) {
  const text = lines.join('\n');
  const fence = '`'.repeat(1 + Math.max(3, ...(text.match(/`+/g) || []).map((m) => m.length)));
  return `${fence}\n${text}\n${fence}`;
}

/** What this run says: { failed: Map id -> entry, warned: Map id -> text, lists: Map id -> [text], passed: [id published], general }. */
function thisRun() {
  const failed = new Map();
  const warned = new Map();
  const lists = new Map();
  const taken = new Set(); // texts of lists that accept took
  const open = new Set(); // and of borders that could not be used (N10f)
  const border = new Set(); // and of country outlines that did not pass (N18)
  const published = new Set();
  let general = null;
  let chosen = null; // on the schedule, the regions this run was to build (R58)
  let fresh = []; // and those it left because what the release has of them is recent and whole (R60)
  for (const line of REPORT.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    for (const f of entry.failed || []) {
      if (!valid.includes(f.id)) continue;
      const first = failed.get(f.id);
      failed.set(f.id, first ? { ...first, ...f, message: `${first.message}; ${f.message}` } : f);
    }
    for (const id of entry.published || []) published.add(id);
    if (entry.warning && valid.includes(entry.warning.id)) warned.set(entry.warning.id, entry.warning.text);
    if (entry.list && valid.includes(entry.list.id)) lists.set(entry.list.id, [...(lists.get(entry.list.id) || []), entry.list.text]);
    if (entry.list?.taken) taken.add(entry.list.text);
    if (entry.list?.open) open.add(entry.list.text);
    if (entry.list?.border) border.add(entry.list.text);
    if (entry.chosen) chosen = entry.chosen;
    if (entry.fresh) fresh = entry.fresh;
    if (entry.general) general = entry.general;
  }
  const typed = REGIONS.split(/\s+/).filter(Boolean);
  const requested = chosen ? inOrder(chosen) : !typed.length ? valid : typed.every((id) => valid.includes(id)) ? inOrder(typed) : [];
  const passed = RESULT === 'success' ? requested : inOrder([...published]);
  if (RESULT === 'success') failed.clear();
  else {
    // every region that was meant to be published and was not is failing, whatever stopped it (R49)
    for (const id of requested.length ? requested : [ALL]) {
      if (!passed.includes(id) && !failed.has(id)) failed.set(id, { id, silent: !CANCELLED && !REPORT.trim() });
    }
    for (const id of passed) failed.delete(id);
  }
  for (const map of [warned, lists]) for (const id of map.keys()) if (!passed.includes(id)) map.delete(id); // one state for a region
  if (CANCELLED) general ??= 'the run was cancelled or timed out';
  return { failed, warned, lists, taken, open, border, passed, fresh, requested, general, idle: chosen?.length === 0 };
}

/**
 * A cancelled run had no check at its end: a region whose zip and manifest entry on the release disagree is failing, wanted or not
 * (R51). Returns why the release could not be read, or null.
 */
function addReleaseFaults(run) {
  try {
    for (const f of onlineRelease(repository, TAG).faults) {
      if (!valid.includes(f.id)) continue;
      run.failed.set(f.id, f);
      run.warned.delete(f.id);
      run.lists.delete(f.id);
      run.passed = run.passed.filter((id) => id !== f.id);
    }
    return null;
  } catch (e) {
    return e;
  }
}

/** What a warning about a list is: 'open' or 'border', 'taken' (by accept) or 'lists' (a saved one was used). */
const kindOf = (run, text) => (run.border.has(text) ? 'border' : run.open.has(text) ? 'open' : run.taken.has(text) ? 'taken' : 'lists');

function title({ failed, warned, lists = [], taken = [], open = [], border = [] }) {
  if (failed.length) return `Map build failed: ${failed.includes(ALL) ? 'the run' : failed.join(', ')}`;
  const what = [...(warned.length ? ['saved border'] : []), ...(lists.length ? ['saved source list'] : []),
    ...(taken.length ? ['accepted source list'] : [])].join(' and ');
  const used = what && `${what} used for ${inOrder([...new Set([...warned, ...lists, ...taken])]).join(', ')}`;
  return `Map build warning: ${[used, open.length && `open border for ${open.join(', ')}`,
    border.length && `country border check for ${border.join(', ')}`].filter(Boolean).join('; ')}`;
}

/** The text of one run, or of what is still open: users' state, reason, first advice, restart, link. */
function describe(state, run) {
  const parts = [];
  const failedNow = [...run.failed.values()];
  if (failedNow.length) {
    const name = (f) => (f.id === ALL ? 'run' : f.id);
    const lines = failedNow.map((f) => {
      if (f.message) return `${name(f)}: ${adviceOf(f.type)[0]}: ${clean(f.message)}`;
      if (f.silent) return `${name(f)}: the run stopped before it could say why`;
      return `${name(f)}: not published: ${run.general ? clean(run.general) : 'see the log of the run'}`;
    });
    for (const f of failedNow) {
      if (f.examples?.length) lines.push(`${f.id} examples (lat, lon): ${clean(f.examples.slice(0, 10).map((p) => p.join(', ')).join('; '))}`);
    }
    const meanwhile = new Map();
    for (const f of failedNow) {
      const text = clean(f.meanwhile ?? (f.publishedKept === false ? 'There is no published version yet.' : f.message ? 'Users keep the current version.' : 'Users keep the current version, where one is published.'));
      meanwhile.set(text, [...(meanwhile.get(text) || []), name(f)]);
    }
    const advice = [...new Set(failedNow.map((f) => (f.message ? adviceOf(f.type)[1] : 'Read the log of the run, then restart.')))];
    advice.push(...failedNow.filter((f) => takesAccept(f.type)).map((f) => acceptHint(f.id)));
    for (const f of failedNow) for (const t of f.lists || []) lines.push(`${f.id}: also: ${clean(t)}`);
    parts.push('**Meanwhile:**', [...meanwhile].map(([text, ids]) => `- ${ids.join(', ')}: ${text}`).join('\n'),
      '**Reason:**', fenced(lines), `**What to do first:** ${advice.join(' ')}`);
  }
  if (run.warned.size) {
    parts.push(`**Published with a warning: ${[...run.warned.keys()].join(', ')}.** A saved Singapore border was used; users have the new map.`,
      fenced([...run.warned].map(([id, text]) => `${id}: ${clean(text)}`)),
      `**What to do first:** check OpenStreetMap relation ${SG_RELATION} when convenient.`);
  }
  const listPart = (kind, heading, what) => {
    const regions = new Map(); // one line for a list that several regions use
    for (const [id, texts] of run.lists) {
      for (const text of texts) if (kindOf(run, text) === kind) regions.set(text, inOrder([...(regions.get(text) || []), id]));
    }
    if (!regions.size) return;
    parts.push(`**Published with a warning: ${inOrder([...new Set([...regions.values()].flat())]).join(', ')}.** ${heading}`,
      fenced([...regions].map(([text, ids]) => `${ids.join(', ')}: ${clean(text)}`)), `**What to do first:** ${what}`);
  };
  listPart('lists', 'A saved source list was used; users have the new map.',
    'look at the places when convenient. If the change is real, run again with accept; if not, nothing: the new list is tried again on every run.');
  listPart('taken', 'A shrunken source list was taken by accept; users have the new map.', 'check that the places named are really gone.');
  listPart('open', 'The border of an allowed neighbour cannot be used; users have the new map without its cameras.',
    'check the border of that country on OpenStreetMap when convenient; it is tried again on every run.');
  listPart('border', 'A country border did not pass its check, or its kept file cannot be used; users have the new map.',
    'check the border of that country on OpenStreetMap, or restore its file in outlines/ and sync, when convenient.');
  if (!run.failed.size && state.failed.length) {
    parts.push(`**Still failing: ${state.failed.map((id) => (id === ALL ? 'the run (it closes when a run over all regions passes)' : id)).join(', ')}.** Users keep the current version of these.`);
  }
  const left = state.failed.length ? state.failed : inOrder([...new Set([...state.warned, ...(state.lists || []), ...(state.taken || []), ...(state.open || []), ...(state.border || [])])]);
  if (left.length) parts.push(restartText(left.filter((id) => id !== ALL)));
  parts.push(`Run: ${RUN_URL}`);
  return parts.join('\n\n') + '\n';
}

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
/** A `gh ... --json` list; some commands print nothing, not [], for none (R58). */
const ghList = (...args) => JSON.parse(gh(...args).trim() || '[]');

/** The same for two runs that failed alike: what is open, and why each region failed or warned. */
const fingerprint = (state, run) => crypto.createHash('sha256').update(JSON.stringify([
  state,
  [...run.failed.values()].map((f) => [f.id, f.type, clean(f.message)]).sort(),
  [...run.warned.values(), ...[...run.lists.values()].flat()].sort(),
  run.general && clean(run.general),
])).digest('hex').slice(0, 16);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'map-issue-'));
let files = 0;
function bodyFile(text) {
  const file = path.join(dir, `${++files}.md`);
  fs.writeFileSync(file, text);
  return file;
}
/** The workflow's last step speaks up only where nothing was written (R55). */
const wrote = () => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, 'written=true\n');
const marked = (state, text) => `<!-- map-build ${JSON.stringify(state)} -->\n${text}`;

function main() {
  if (RESULT !== 'success' && RESULT !== 'failure' && !CANCELLED) return; // skipped
  const run = thisRun();
  const unread = CANCELLED ? addReleaseFaults(run) : null;
  write(run);
  if (unread) throw unread; // after the issue: what is known is written, and the run shows the error
}

function write(run) {
  const open = ghList('issue', 'list', '--label', LABEL, '--state', 'open', '--json', 'number,title,body', '--limit', '20');
  const issue = open.find((i) => MARKER.test(i.body.replace(/\r\n/g, '\n')));
  const body = issue ? issue.body.replace(/\r\n/g, '\n') : '';
  const before = issue ? JSON.parse(MARKER.exec(body)[1]) : { failed: [], warned: [] };
  // the run that could not say why (R55) is put right only by one over all regions (R57f); a refused input by any good run
  // A fresh region counts as published for what failed (R60); a warning about it is still true, so that stays
  const good = (id) => run.passed.includes(id) || run.fresh.includes(id);
  const allPassed = RESULT === 'success' && (!before.full || valid.every(good));
  const stays = (id) => !run.passed.includes(id) && !(id === ALL && allPassed);
  const state = {
    failed: inOrder([...before.failed.filter((id) => stays(id) && !run.fresh.includes(id)), ...run.failed.keys()]),
    warned: inOrder([...before.warned.filter(stays), ...run.warned.keys()]),
  };
  // by region, what was warned about a list (one used in place of the new one, or one taken by accept) or an open border
  for (const key of ['lists', 'taken', 'open', 'border']) {
    const now = [...run.lists].filter(([, texts]) => texts.some((t) => kindOf(run, t) === key)).map(([id]) => id);
    const ids = inOrder([...new Set([...(before[key] || []).filter(stays), ...now])]);
    if (ids.length) state[key] = ids;
  }
  if (before.full && state.failed.includes(ALL)) state.full = true;
  const nothingLeft = !state.failed.length && !state.warned.length && !state.lists && !state.taken && !state.open && !state.border;
  if (run.failed.size) state.sig = fingerprint(state, run);

  if (!issue) {
    if (nothingLeft) return;
    if (!ghList('label', 'list', '--search', LABEL, '--json', 'name').some((l) => l.name === LABEL)) {
      gh('label', 'create', LABEL, '--color', 'B60205', '--description', 'A map build run failed or warned');
    }
    const args = ['issue', 'create', '--title', title(state), '--body-file', bodyFile(marked(state, describe(state, run))), '--label', LABEL];
    try {
      gh(...args, '--assignee', owner);
    } catch (e) {
      gh(...args); // the issue matters more than the assignment; the refusal still shows on the run
      wrote();
      throw e;
    }
    wrote();
    return;
  }
  const number = String(issue.number);
  if (nothingLeft) {
    gh('issue', 'comment', number, '--body-file', bodyFile(`Nothing is failing any more.\n\nRun: ${RUN_URL}\n`));
    gh('issue', 'close', number);
    wrote();
    return;
  }
  if (state.sig && state.sig === before.sig) return; // failed exactly as before (R58)
  if (run.idle && RESULT === 'success' && state.failed.join() === before.failed.join()) return; // nothing built, nothing new
  gh('issue', 'comment', number, '--body-file', bodyFile(describe(state, run)));
  wrote();
  gh('issue', 'edit', number, '--title', title(state), '--body-file', bodyFile(body.replace(MARKER, () => marked(state, ''))));
}

try {
  main();
} catch (e) {
  console.log(`::error title=Map issue not written::${clean(e.stderr || e.message).replace(/%/g, '%25')}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
