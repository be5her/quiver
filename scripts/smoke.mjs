// `npm run smoke`: builds, then runs the headless end-to-end check in src/main/smoke and exits with its result.
//
//   npm run smoke                       every part, after a full build (what CI runs, and the run before a commit)
//   npm run smoke -- db teleport        only those parts, plus the core they all share
//   npm run smoke -- git/sync           one section of a part that has them
//   npm run smoke -- --skip logs,mcp    every part but those
//   npm run smoke -- db --shots         with the UI checks, screenshots in out/smoke-shots (or --shots <dir>)
//   npm run smoke -- --jobs 1           in one process, printing as it goes (the default is one per two processors, 6 at most)
//   npm run smoke -- --rebuild          builds everything first, also what did not change
//   npm run smoke -- --slowest          lists the 60 checks that took longest at the end
//   npm run smoke -- --list             the parts and what each covers
//
// Builds what changed since the last build (scripts/build.mjs), then spreads the parts over several Electron processes.
// Only one smoke runs at a time on this machine: another, from any checkout, waits for it. QUIVER_SMOKE_PARTS,
// QUIVER_SMOKE_SKIP and QUIVER_SMOKE_SHOTS work too, for running Electron directly (QUIVER_SMOKE=1 electron .).
//
// A run that hangs would keep every other one waiting, so it is stopped after QUIVER_SMOKE_TIMEOUT_MIN minutes (45),
// and one still waiting for its turn after QUIVER_SMOKE_MAX_WAIT_MIN (180) gives up.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';
import { usePerformanceCores } from './cores.mjs';
import { clearRunFolders, makeRunFolder, withTempFolder } from './smoke-folder.mjs';
import { takeSmokeLock } from './smoke-lock.mjs';

/**
 * Roughly how many seconds each part takes with its UI checks, to spread them evenly; a part left out counts as
 * DEFAULT_COST. A part with a section in here is spread section by section.
 */
const COST = {
  api: 9,
  db: 9,
  teleport: 27,
  'git/local': 6,
  'git/trust': 3,
  'git/manage': 24,
  'git/sync': 11,
  'git/pr': 8,
  'git/account': 3,
  'git/ui': 17,
  'git/blame': 3,
  'git/draft': 7,
  'git/worktrees': 15,
  'git/tree': 2,
  queues: 4,
  runner: 12,
  mcp: 8,
  shell: 4,
  env: 12,
  metabase: 3,
  logs: 2,
  realtime: 3,
  mock: 2,
  tools: 5,
  cli: 2,
  todo: 2,
};
const DEFAULT_COST = 5;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const partsDir = path.join(root, 'src', 'main', 'smoke', 'parts');

/** The parts are the files in src/main/smoke/parts, in the order the runner lists them (PARTS in src/main/smoke/index.ts). */
const order = /PARTS: SmokePart\[\] = \[([^\]]*)\]/.exec(readFileSync(path.join(root, 'src', 'main', 'smoke', 'index.ts'), 'utf8'))?.[1].split(/[\s,]+/) ?? [];
const known = readdirSync(partsDir)
  .filter((f) => f.endsWith('.ts'))
  .map((f) => {
    const source = readFileSync(path.join(partsDir, f), 'utf8');
    // `sections: { local, trust }`: sections that each run without the others.
    const sections = /sections: \{([^}]*)\}/.exec(source)?.[1].split(/[\s,]+/).filter(Boolean) ?? [];
    return { name: f.slice(0, -3), summary: /summary: '([^']*)'/.exec(source)?.[1] ?? '', sections };
  })
  .sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
const isPart = (name) => known.some((p) => p.name === name || p.sections.some((s) => name === `${p.name}/${s}`));
const list = (value) => (value ?? '').split(/[\s,]+/).filter(Boolean);

const args = process.argv.slice(2);
const only = [];
const skip = [];
let shots = process.env.QUIVER_SMOKE_SHOTS;
let jobs = Math.max(2, Math.min(6, Math.floor(os.cpus().length / 2)));
let rebuild = false;
let slowest = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  const [flag, inline] = arg.split(/=(.*)/s);
  const value = () => inline ?? args[++i];
  if (arg === '--list' || arg === '-l') {
    for (const p of known) console.log(`${p.name.padEnd(9)} ${p.summary}${p.sections.length ? ` (sections: ${p.sections.join(' ')})` : ''}`);
    process.exit(0);
  } else if (arg === '--slowest') slowest = true;
  else if (flag === '--skip') skip.push(...list(value()));
  else if (arg === '--rebuild') rebuild = true;
  else if (flag === '--jobs' || flag === '-j') {
    jobs = Number(value());
    if (!Number.isInteger(jobs) || jobs < 1) fail('--jobs takes a number of processes, 1 or more');
  }
  else if (flag === '--shots') {
    // A bare --shots (followed by nothing, a flag or a part name) uses out/smoke-shots.
    const next = inline ?? args[i + 1];
    if (inline === undefined && (next === undefined || next.startsWith('-') || isPart(next))) shots = path.join(root, 'out', 'smoke-shots');
    else shots = path.resolve(value());
  } else if (arg.startsWith('-')) fail(`unknown option ${arg}`);
  else only.push(...list(arg));
}
if (!only.length) only.push(...list(process.env.QUIVER_SMOKE_PARTS));
if (!skip.length) skip.push(...list(process.env.QUIVER_SMOKE_SKIP));
const unknown = [...only.filter((n) => !isPart(n)), ...skip.filter((n) => !known.some((p) => p.name === n))];
if (unknown.length) fail(`unknown part ${unknown.join(', ')}; the parts are ${known.map((p) => p.name).join(', ')}`);
const full = only.length === 0 && skip.length === 0;
const units = [];
for (const { name, sections } of known) {
  if (skip.includes(name)) continue;
  const all = !only.length || only.includes(name);
  const wanted = sections.map((s) => `${name}/${s}`).filter((s) => all || only.includes(s));
  // A long part goes to the processes section by section; one process alone runs it whole.
  if (all && (jobs === 1 || !wanted.some((s) => s in COST))) units.push(name);
  else units.push(...wanted);
}
if (!units.length) fail('no part left to run');

function fail(message) {
  console.error(`[smoke] ${message}`);
  process.exit(1);
}

function minutes(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (!(value > 0)) fail(`${name} must be a number of minutes`);
  return value;
}

/** The builds and the Electron processes that run now, and the lock and the temporary folder while this run has them. */
const children = new Set();
let lock = null;
let folder = null;
let ending = false;

const over = (child) => child.exitCode !== null || child.signalCode !== null;

/** End a process with everything it started. */
function stop(child) {
  if (!child.pid || over(child)) return;
  if (process.platform === 'win32') return void spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** Ends this run: what still runs is stopped before the next smoke is let in. Never returns. */
async function end(code, message) {
  if (ending) return new Promise(() => {});
  ending = true;
  if (message) console.error(`[smoke] ${message}`);
  const running = [...children].filter((child) => child.pid && !over(child));
  const gone = Promise.all(running.map((child) => new Promise((resolve) => child.once('exit', resolve))));
  running.forEach(stop);
  await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5000))]);
  if (folder) await clearRunFolders();
  await lock?.release();
  process.exit(code);
}

const timeoutMin = minutes('QUIVER_SMOKE_TIMEOUT_MIN', 45);
const maxWaitMin = minutes('QUIVER_SMOKE_MAX_WAIT_MIN', 180);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => void end(130, `stopped by ${signal}`));

lock = await takeSmokeLock({
  maxWaitMs: maxWaitMin * 60_000,
  info: `${root} (${full ? 'every part' : only.length ? only.join(' ') : `all but ${skip.join(' ')}`}, process ${process.pid})`,
  onWait: (holder) => console.log(`[smoke] waiting for the smoke running in ${holder}`),
}).catch((err) => fail(err.message));
setTimeout(() => void end(1, `SMOKE FAILED: still running after ${timeoutMin} min, so it was stopped (QUIVER_SMOKE_TIMEOUT_MIN sets the limit)`), timeoutMin * 60_000).unref();

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
const began = Date.now();
const processors = await usePerformanceCores();
if (processors) console.log(`[smoke] on the performance cores (${processors} of ${os.cpus().length} processors)`);
const track = (child) => {
  children.add(child);
  child.once('exit', () => children.delete(child));
};
await build({ force: rebuild, log: (line) => console.log(`[smoke] ${line}`), started: track }).catch((err) => end(1, err.message));

if (shots) {
  console.log(`[smoke] screenshots: ${shots}`);
  // Those of failed checks are only worth looking at right after the run that made them.
  if (existsSync(shots)) for (const file of readdirSync(shots)) if (/^failed-.*\.png$/.test(file)) rmSync(path.join(shots, file));
}
// QUIVER_SMOKE_NODE runs the fakes, the fixtures and the command line: this Node rather than Electron as Node.
await clearRunFolders();
folder = makeRunFolder();
const env = { ...withTempFolder(process.env, folder), QUIVER_SMOKE: '1', QUIVER_SMOKE_NODE: process.execPath };
delete env.QUIVER_SMOKE_SKIP;
// gh and git would use the caller's own GitHub token; the checks sign in to a fake gh.
delete env.GH_TOKEN;
delete env.GITHUB_TOKEN;
if (shots) env.QUIVER_SMOKE_SHOTS = shots;
else delete env.QUIVER_SMOKE_SHOTS;
const reports = path.join(folder, 'reports');
mkdirSync(reports);

/**
 * The parts spread over `jobs` processes, the longest first and each to the process with the least to do. Every part
 * passes when run alone, so which ones share a process does not matter; within one they keep the order of PARTS.
 */
function spread(parts, count) {
  const time = (name) => COST[name] ?? DEFAULT_COST;
  const groups = Array.from({ length: Math.min(count, parts.length) }, () => ({ parts: [], cost: 0 }));
  for (const name of [...parts].sort((a, b) => time(b) - time(a))) {
    const least = groups.reduce((a, b) => (b.cost < a.cost ? b : a));
    least.parts.push(name);
    least.cost += time(name);
  }
  return groups.map((g) => parts.filter((p) => g.parts.includes(p)));
}

const groups = spread(units, jobs);
/** The index of the process that runs what failed once more. */
const AGAIN = 'again';
/** A process that prints nothing for this long hangs: no check takes that long. */
const SILENT_MS = 5 * 60_000;

/** One Electron process with some of the parts. Alone it prints as it goes; beside others its output comes in one piece at the end, failures at once. */
function runGroup(parts, index) {
  const alone = groups.length === 1 || index === AGAIN;
  const began = Date.now();
  const report = path.join(reports, `${index}.json`);
  return new Promise((resolve) => {
    // smoke-crash.cjs ends it when the app cannot even load. The channel tells it when this script is gone, even killed, so
    // it never runs on beside the next smoke.
    const child = spawn(require('electron'), ['-r', path.join(root, 'scripts', 'smoke-crash.cjs'), '.'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      detached: process.platform !== 'win32',
      env: { ...env, QUIVER_SMOKE_PARTS: full && groups.length === 1 ? '' : parts.join(','), QUIVER_SMOKE_REPORT: report },
    });
    track(child);
    const lines = [];
    let done = false;
    const silent = setTimeout(() => {
      lines.push(`[smoke] nothing printed for ${SILENT_MS / 60_000} minutes after: ${lines.at(-1) ?? '(nothing)'}`);
      console.log(`[smoke] the process running ${parts.join(' ')} hangs; stopped`);
      stop(child);
      finish('a hang');
    }, SILENT_MS);
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(silent);
      if (ending) return;
      if (!alone) console.log(`========== ${parts.join(' ')} (${seconds(Date.now() - began)}) ==========\n${lines.join('\n')}`);
      let result = null;
      try {
        result = JSON.parse(readFileSync(report, 'utf8'));
      } catch {
        // It ended before it could report: a crash.
      }
      resolve({ parts, code: code ?? (result?.failures.length ? 1 : 0), result });
    };
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        if (!done) silent.refresh();
        if (line === '[smoke] stopped') {
          // It reported and cleaned up. Windows can take many seconds to end an Electron process, so do not wait for that.
          setTimeout(() => {
            finish(null);
            for (const s of [child.stdout, child.stderr]) s.destroy();
            child.unref();
            child.channel?.unref();
          }, 500);
          return;
        }
        lines.push(line);
        if (alone || line.startsWith('FAIL ')) console.log(line);
      });
    }
    child.on('error', (err) => (lines.push(`could not start Electron: ${err.message}`), finish(1)));
    child.on('close', (code, signal) => finish(code ?? signal));
  });
}

if (groups.length > 1) console.log(`[smoke] ${groups.length} processes: ${groups.map((g) => g.join(' ')).join(' | ')}`);
const started = Date.now();
const results = await Promise.all(groups.map((parts, index) => runGroup(parts, index)));

/** What went wrong in a process: its failed checks, or that it did not finish. */
function failuresOf({ parts, code, result }) {
  if (!result) return [`the process running ${parts.join(' ')} ended with ${code} before it finished`];
  if (code !== 0 && !result.failures.length) return [`the process running ${parts.join(' ')} ended with ${code}`];
  return result.failures;
}

/** Whether it crashed or hung rather than failed a check. A slow machine is no reason for that, so it always fails the run. */
const crashed = ({ code, result }) => !result || (code !== 0 && !result.failures.length);

/** The parts to run again: those with a failed check, or everything the process had when its core failed. */
function toRepeat({ parts, code, result }) {
  if (crashed({ code, result }) || !result.failures.length) return [];
  const names = result.failedIn ?? [];
  if (!names.length || names.includes('core')) return parts;
  // A failed section, or the part it belongs to where its sections do not run alone.
  return parts.filter((unit) => names.some((name) => name === unit || name.split('/')[0] === unit || name === unit.split('/')[0]));
}

let failed = results.flatMap(failuresOf);
// Six processes at once can keep a slow machine so busy that a check runs out of patience. What failed beside others
// runs once more by itself: a real failure fails again, and one that does not is named, not hidden.
let onlyBeside = [];
const repeat = groups.length > 1 ? units.filter((unit) => results.some((r) => toRepeat(r).includes(unit))) : [];
if (repeat.length) {
  console.log(`[smoke] ${failed.length} failed; running ${repeat.join(' ')} again, without the others`);
  const crashes = results.filter(crashed).flatMap(failuresOf);
  const checks = failed.filter((name) => !crashes.includes(name));
  const again = failuresOf(await runGroup(repeat, AGAIN));
  onlyBeside = checks.filter((name) => !again.includes(name));
  failed = [...crashes, ...again];
}
if (slowest) {
  console.log('---------- sections ----------');
  const sections = results.flatMap(({ result }) => Object.entries(result?.sections ?? {})).sort((a, b) => b[1] - a[1]);
  for (const [name, ms] of sections) console.log(`${seconds(ms).padStart(6)}  ${name}`);
  console.log('---------- slowest checks ----------');
  const checks = results.flatMap(({ result }) => result?.slowest ?? []).sort((a, b) => b.ms - a.ms);
  for (const { name, ms } of checks.slice(0, 60)) console.log(`${seconds(ms).padStart(6)}  ${name.slice(0, 200)}`);
}
if (groups.length > 1) {
  console.log('---------- all parts ----------');
  const rows = results.flatMap(({ result }) => result?.parts ?? []).filter((r) => r.name !== 'core');
  // The sections of one part come from several processes: one row for the part.
  for (const r of [...rows]) {
    const first = rows.find((o) => o.name === r.name);
    if (first === r) continue;
    first.checks += r.checks;
    first.failed += r.failed;
    for (const phase of Object.keys(r.ms)) first.ms[phase] += r.ms[phase];
    rows.splice(rows.indexOf(r), 1);
  }
  for (const r of rows.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name))) {
    const times = Object.entries(r.ms).filter(([, ms]) => ms >= 50);
    console.log(`${r.name.padEnd(9)} ${String(r.checks).padStart(4)} checks${r.failed ? ` (${r.failed} failed)` : ''}  ${times.map(([phase, ms]) => `${phase} ${seconds(ms)}`).join(', ')}`);
  }
  if (onlyBeside.length) {
    console.log(`Failed beside the other processes and passed alone (${onlyBeside.length}): ${onlyBeside.join(', ')}`);
    // On GitHub also as a warning on the run, where a green result would hide it.
    if (process.env.GITHUB_ACTIONS) for (const name of onlyBeside) console.log(`::warning title=Smoke check passed only when run again::${name.replace(/%/g, '%25').replace(/[\r\n]+/g, ' ')}`);
  }
  const passes = results.reduce((sum, { result }) => sum + (result?.passes ?? 0), 0) + onlyBeside.length;
  console.log(failed.length ? `SMOKE FAILED: ${failed.join(', ')}` : `SMOKE PASSED (${passes} checks${full ? '' : `, parts: ${units.join(' ')}`}) in ${seconds(Date.now() - started)}`);
}
console.log(`[smoke] total with the build: ${seconds(Date.now() - began)}`);
await end(failed.length ? 1 : 0);
