// The one open GitHub issue about the map runs (DECISIONS R45), written by the workflow's second job: opened or commented when a
// run fails, was cancelled before all was published (R51) or passes only on a fallback outline, closed by the run that leaves nothing failing. All it needs comes from the
// environment: RESULT (of the build job), REGIONS (the typed input), REPORT (what failures.mjs noted, published regions too),
// RUN_URL, GITHUB_REPOSITORY, GITHUB_REPOSITORY_OWNER. gh gets every text as a file.
// The repository is public: build details only, no local paths, tokens or mentions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { acceptHint, adviceOf, onlineRelease, regionIds, restartText, SG_RELATION } from './failures.mjs';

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

/** What this run says: { failed: Map id -> entry, warned: Map id -> text, passed: [id published], general }. */
function thisRun() {
  const failed = new Map();
  const warned = new Map();
  const published = new Set();
  let general = null;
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
    if (entry.general) general = entry.general;
  }
  const typed = REGIONS.split(/\s+/).filter(Boolean);
  const requested = !typed.length ? valid : typed.every((id) => valid.includes(id)) ? inOrder(typed) : [];
  const passed = RESULT === 'success' ? requested : inOrder([...published]);
  if (RESULT === 'success') failed.clear();
  else {
    // every region that was meant to be published and was not is failing, whatever stopped it (R49)
    for (const id of requested.length ? requested : [ALL]) {
      if (!passed.includes(id) && !failed.has(id)) failed.set(id, { id, silent: !CANCELLED && !REPORT.trim() });
    }
    for (const id of passed) failed.delete(id);
  }
  for (const id of warned.keys()) if (!passed.includes(id)) warned.delete(id); // one state for a region
  if (CANCELLED) general ??= 'the run was cancelled or timed out';
  return { failed, warned, passed, general };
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
      run.passed = run.passed.filter((id) => id !== f.id);
    }
    return null;
  } catch (e) {
    return e;
  }
}

const title = ({ failed, warned }) => (failed.length
  ? `Map build failed: ${failed.includes(ALL) ? 'the run' : failed.join(', ')}`
  : `Map build warning: saved border used for ${warned.join(', ')}`);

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
      const text = clean(f.meanwhile ?? (f.publishedKept === false ? 'There is no published version yet.' : 'Users keep the current version.'));
      meanwhile.set(text, [...(meanwhile.get(text) || []), name(f)]);
    }
    const advice = [...new Set(failedNow.map((f) => (f.message ? adviceOf(f.type)[1] : 'Read the log of the run, then restart.')))];
    advice.push(...failedNow.filter((f) => f.type === 'check').map((f) => acceptHint(f.id)));
    parts.push('**Meanwhile:**', [...meanwhile].map(([text, ids]) => `- ${ids.join(', ')}: ${text}`).join('\n'),
      '**Reason:**', fenced(lines), `**What to do first:** ${advice.join(' ')}`);
  }
  if (run.warned.size) {
    parts.push(`**Published with a warning: ${[...run.warned.keys()].join(', ')}.** A saved Singapore border was used; users have the new map.`,
      fenced([...run.warned].map(([id, text]) => `${id}: ${clean(text)}`)),
      `**What to do first:** check OpenStreetMap relation ${SG_RELATION} when convenient.`);
  }
  if (!run.failed.size && state.failed.length) parts.push(`**Still failing: ${state.failed.join(', ')}.** Users keep the current version of these.`);
  const left = state.failed.length ? state.failed : state.warned;
  if (left.length) parts.push(restartText(left.filter((id) => id !== ALL)));
  parts.push(`Run: ${RUN_URL}`);
  return parts.join('\n\n') + '\n';
}

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'map-issue-'));
let files = 0;
function bodyFile(text) {
  const file = path.join(dir, `${++files}.md`);
  fs.writeFileSync(file, text);
  return file;
}
const marked = (state, text) => `<!-- map-build ${JSON.stringify(state)} -->\n${text}`;

function main() {
  if (RESULT !== 'success' && RESULT !== 'failure' && !CANCELLED) return; // skipped
  const run = thisRun();
  const unread = CANCELLED ? addReleaseFaults(run) : null;
  write(run);
  if (unread) throw unread; // after the issue: what is known is written, and the run shows the error
}

function write(run) {
  const open = JSON.parse(gh('issue', 'list', '--label', LABEL, '--state', 'open', '--json', 'number,title,body', '--limit', '20'));
  const issue = open.find((i) => MARKER.test(i.body.replace(/\r\n/g, '\n')));
  const body = issue ? issue.body.replace(/\r\n/g, '\n') : '';
  const before = issue ? JSON.parse(MARKER.exec(body)[1]) : { failed: [], warned: [] };
  const stays = (id) => !run.passed.includes(id) && !(id === ALL && RESULT === 'success');
  const state = {
    failed: inOrder([...before.failed.filter(stays), ...run.failed.keys()]),
    warned: inOrder([...before.warned.filter(stays), ...run.warned.keys()]),
  };
  const nothingLeft = !state.failed.length && !state.warned.length;

  if (!issue) {
    if (nothingLeft) return;
    if (!JSON.parse(gh('label', 'list', '--search', LABEL, '--json', 'name')).some((l) => l.name === LABEL)) {
      gh('label', 'create', LABEL, '--color', 'B60205', '--description', 'A map build run failed or warned');
    }
    const args = ['issue', 'create', '--title', title(state), '--body-file', bodyFile(marked(state, describe(state, run))), '--label', LABEL];
    try {
      gh(...args, '--assignee', owner);
    } catch (e) {
      gh(...args); // the issue matters more than the assignment; the refusal still shows on the run
      throw e;
    }
    return;
  }
  const number = String(issue.number);
  if (nothingLeft) {
    gh('issue', 'comment', number, '--body-file', bodyFile(`Nothing is failing any more.\n\nRun: ${RUN_URL}\n`));
    gh('issue', 'close', number);
    return;
  }
  gh('issue', 'comment', number, '--body-file', bodyFile(describe(state, run)));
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
