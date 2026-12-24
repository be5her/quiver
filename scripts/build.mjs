// `npm run build`: the main process, preload and CLI bundles (electron-vite) and the renderer (Angular), side by side.
//
//   npm run build               builds what changed since the last build
//   npm run build -- --force    builds everything
//
// The two do not depend on each other. Each leaves a fingerprint of what it was built from and of what it wrote
// (node_modules/.cache/quiver-build); one whose sources and output are both unchanged is skipped. `npm run dev` or a build by hand
// writes other output, so the next build here notices.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const stamps = path.join(root, 'node_modules', '.cache', 'quiver-build');
// npm keeps in `node_modules/.package-lock.json` what is really installed: a pull changes the lock file before `npm install` does the packages.
const SHARED = ['packages', 'package.json', 'package-lock.json', 'node_modules/.package-lock.json', 'tsconfig.base.json', 'scripts/build.mjs'];

const TARGETS = [
  {
    name: 'main',
    label: 'main and preload build',
    command: () => [path.join(path.dirname(require.resolve('electron-vite/package.json')), 'bin', 'electron-vite.js'), 'build'],
    cwd: root,
    inputs: [...SHARED, 'src/main', 'src/preload', 'src/cli', 'electron.vite.config.ts', 'tsconfig.node.json'],
    outputs: ['out/main', 'out/preload'],
  },
  {
    name: 'renderer',
    label: 'renderer build',
    command: () => [require.resolve('@angular/cli/bin/ng.js'), 'build'],
    cwd: path.join(root, 'src', 'renderer'),
    inputs: [...SHARED, 'src/renderer'],
    outputs: ['out/renderer'],
  },
];

/** Every file below these paths, leaving out dependencies, build caches, docs and tests; a path that is not there has none. */
function filesOf(paths) {
  const files = [];
  const walk = (relative) => {
    const absolute = path.join(root, relative);
    const stat = statSync(absolute, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) return void files.push(relative);
    for (const entry of readdirSync(absolute)) {
      if (entry === 'node_modules' || entry === '.angular' || entry === 'dist' || /\.(md|test\.ts)$/.test(entry)) continue;
      walk(`${relative}/${entry}`);
    }
  };
  paths.forEach(walk);
  return files.sort();
}

/** A hash over the names and contents of the files, so a checkout that only touches their times changes nothing. */
function fingerprint(paths) {
  const hash = createHash('sha256').update(process.version);
  for (const file of filesOf(paths)) hash.update(`\0${file}\0`).update(readFileSync(path.join(root, file)));
  return hash.digest('hex');
}

function unchanged(target, inputs) {
  try {
    const stamp = JSON.parse(readFileSync(path.join(stamps, `${target.name}.json`), 'utf8'));
    return stamp.inputs === inputs && stamp.outputs === fingerprint(target.outputs);
  } catch {
    return false;
  }
}

async function buildTarget(target, force, log, started) {
  const began = Date.now();
  // Read before building: a source edited meanwhile makes the next run build again.
  const inputs = fingerprint(target.inputs);
  if (!force && unchanged(target, inputs)) return log(`${target.label}: skipped, nothing it is built from changed since the last build`);
  const lines = [];
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, target.command(), { cwd: target.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: Boolean(started) && process.platform !== 'win32' });
    started?.(child);
    child.stdout.on('data', (chunk) => lines.push(chunk));
    child.stderr.on('data', (chunk) => lines.push(chunk));
    child.on('error', reject);
    child.on('close', resolve);
  });
  // In one piece, so the output of the two builds does not mix.
  process.stdout.write(Buffer.concat(lines));
  if (code !== 0) throw new Error(`${target.label} failed`);
  mkdirSync(stamps, { recursive: true });
  writeFileSync(path.join(stamps, `${target.name}.json`), JSON.stringify({ inputs, outputs: fingerprint(target.outputs) }));
  log(`${target.label}: ${((Date.now() - began) / 1000).toFixed(1)}s`);
}

/** `started` gets each process a build runs in, for a caller that stops them itself; outside Windows each then leads a group of its own. */
export async function build({ force = false, log = console.log, started } = {}) {
  const results = await Promise.allSettled(TARGETS.map((target) => buildTarget(target, force, log, started)));
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length) throw new Error(failed.map((r) => r.reason.message).join(', '));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await build({ force: process.argv.includes('--force') }).catch((err) => {
    console.error(`[build] ${err.message}`);
    process.exitCode = 1;
  });
}
