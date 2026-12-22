import { spawn } from 'node:child_process';
import { promises as fs, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { findGit, networkGitDirRefusal, resolveProjectPath } from '@quiver/core/node';
import { GIT_BASE_ARGS, QuiverError, envPathDir, envPathName, isEnvFileName, newId, normalizeEnvPath, nowIso, type EnvBackup, type EnvGitStatus, type HostApi, type WorkspaceApi } from '@quiver/core';

/** Folders never entered while looking for env files. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.quiver',
  'dist',
  'build',
  'out',
  'coverage',
  'vendor',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  'bower_components',
  '.gradle',
  '.terraform',
  'tmp',
  'temp',
  'logs',
]);
const MAX_DEPTH = 4;
const MAX_FILES = 200;
const BACKUP_DOC = 'env-backups';
const BACKUPS_PER_FILE = 20;
const BACKUP_MAX_BYTES = 256 * 1024;

/** Project-relative paths (forward slashes) of every env file, up to four folders deep. */
export async function scanEnvFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (found.length >= MAX_FILES) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const dirs: string[] = [];
    for (const entry of entries) {
      if (entry.isFile() && isEnvFileName(entry.name)) {
        found.push(normalizeEnvPath(path.relative(root, path.join(dir, entry.name))));
        if (found.length >= MAX_FILES) return;
      } else if (entry.isDirectory() && depth < MAX_DEPTH && !SKIP_DIRS.has(entry.name)) {
        dirs.push(entry.name);
      }
    }
    for (const name of dirs.sort()) await walk(path.join(dir, name), depth + 1);
  };
  await walk(root, 0);
  return found;
}

/**
 * Resolve a project-relative env file path and refuse anything outside the folder or not named like an env file, for
 * every caller: also where a link leads (a committed `.env` linking to `~/.aws/credentials`, a dangling one by its
 * target), anything under `.git` or `.quiver`, and with `writing` (write, create, delete) a link as the file itself,
 * dangling or not. `abs` is the real path to read or write; `rel` the path as the project names it.
 */
export async function resolveEnvPath(w: WorkspaceApi, rel: string, options: { writing?: boolean } = {}): Promise<{ abs: string; rel: string }> {
  const normalized = normalizeEnvPath(rel);
  if (!normalized) throw new QuiverError('INVALID_INPUT', 'A file path is required');
  const abs = path.resolve(w.path, normalized);
  const back = path.relative(w.path, abs);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw new QuiverError('INVALID_INPUT', 'The file must be inside the project folder');
  if (!isEnvFileName(path.basename(abs))) throw new QuiverError('INVALID_INPUT', `"${normalized}" is not an env file name (.env, .env.<name> or <name>.env)`);
  const placed = await resolveProjectPath(w.path, back, options);
  if (placed.refused !== undefined) throw new QuiverError('INVALID_INPUT', `The file must be inside the project folder: ${placed.refused}`, { reason: 'path-refused' });
  return { abs: placed.abs, rel: normalizeEnvPath(back) };
}

/** An env file's text through `resolveEnvPath` (links checked), null when it does not exist. For readers outside the env module (db `{{variables}}`, the runner's profile). */
export async function readEnvFile(w: WorkspaceApi, rel: string): Promise<string | null> {
  const { abs } = await resolveEnvPath(w, rel);
  try {
    return await fs.readFile(abs, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * The env file a profile names, for whoever loads a profile by name (the runner's `envProfile`). A name with a slash,
 * or one that is itself an env file name (`.env.staging`, `staging.env`), is a project-relative path and goes through
 * `resolveEnvPath`. A bare name is `.env.<name>` or `<name>.env` in `fromDir` (project-relative, `''` for the folder
 * itself), else in the nearest folder above it up to the project folder, `.env.<name>` before `<name>.env` in each.
 * Those folders are read directly, so the scan's depth, skipped folders and file limit do not apply to them. A file in
 * any other folder is never used: it may belong to another app of the project. `abs` is null when there is none, and
 * `candidates` lists the files of that name `scanEnvFiles` finds elsewhere, for the message.
 */
export async function findProfileFile(w: WorkspaceApi, profile: string, fromDir = ''): Promise<{ abs: string; rel: string } | { abs: null; candidates: string[] }> {
  const name = profile.trim();
  if (!name) throw new QuiverError('INVALID_INPUT', 'A profile name is required');
  if (/[\\/]/.test(name) || isEnvFileName(name)) return resolveEnvPath(w, name);
  // Names compare the way the file system does: a profile `Staging` finds `.env.staging` on Windows and macOS, as
  // reading the file directly would, and the file's own name is the one given back.
  const fold = process.platform === 'win32' || process.platform === 'darwin' ? (s: string) => s.toLowerCase() : (s: string) => s;
  const names = [`.env.${name}`, `${name}.env`].map(fold);
  for (let dir = normalizeEnvPath(fromDir); ; dir = envPathDir(dir)) {
    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = await fs.readdir(path.join(w.path, dir), { withFileTypes: true });
    } catch {
      // A folder that is not there has no profile; the folders above it still may.
    }
    for (const file of names) {
      const entry = entries.find((e) => (e.isFile() || e.isSymbolicLink()) && fold(e.name) === file);
      if (entry) return resolveEnvPath(w, dir ? `${dir}/${entry.name}` : entry.name);
    }
    if (!dir) break;
  }
  return { abs: null, candidates: (await scanEnvFiles(w.path)).filter((rel) => names.includes(fold(envPathName(rel)))) };
}

// ---------- git ----------

interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Git by its absolute path with the hardening settings every git call of Quiver's has (see the git module), never a
 * `git` the folder holds, and never in a folder whose `.git` points at a network share. These three commands run no
 * filter or hook. Null when git cannot run.
 */
function runGit(cwd: string, args: string[], stdin?: string): Promise<GitResult | null> {
  return new Promise((resolve) => {
    const program = findGit();
    if (!program || networkGitDirRefusal(cwd)) {
      resolve(null);
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, [...GIT_BASE_ARGS, ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':' } });
    } catch {
      resolve(null);
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (stdin !== undefined) child.stdin?.end(stdin);
    else child.stdin?.end();
  });
}

let gitMissing = false;

/**
 * Tracked and ignored flags for a list of project-relative files.
 * Null when git is not installed or the folder is not inside a repository.
 */
export async function gitStatus(root: string, files: string[]): Promise<Map<string, EnvGitStatus> | null> {
  if (gitMissing || files.length === 0 || networkGitDirRefusal(root)) return null;
  const inside = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (!inside) {
    gitMissing = true;
    return null;
  }
  if (inside.code !== 0 || !inside.stdout.trim().startsWith('true')) return null;
  const tracked = new Set<string>();
  const ls = await runGit(root, ['ls-files', '-z', '--', ...files]);
  if (ls?.code === 0) for (const p of ls.stdout.split('\0')) if (p) tracked.add(normalizeEnvPath(p));
  const ignored = new Set<string>();
  const ci = await runGit(root, ['check-ignore', '-z', '--stdin', '--no-index'], files.join('\0'));
  if (ci && (ci.code === 0 || ci.code === 1)) for (const p of ci.stdout.split('\0')) if (p) ignored.add(normalizeEnvPath(p));
  const out = new Map<string, EnvGitStatus>();
  for (const f of files) out.set(f, { tracked: tracked.has(f), ignored: ignored.has(f) });
  return out;
}

// ---------- backups ----------

interface BackupRecord extends EnvBackup {
  text: string;
}

type BackupDoc = Record<string, BackupRecord[]>;

/** Keep the previous content of a file before Quiver changes it. Identical content is not stored twice. */
export async function backupFile(w: WorkspaceApi, rel: string, text: string, reason: string): Promise<EnvBackup | null> {
  if (Buffer.byteLength(text, 'utf8') > BACKUP_MAX_BYTES) return null;
  const doc = await w.store.readLocal<BackupDoc>(BACKUP_DOC, {});
  const list = doc[rel] ?? [];
  if (list[0]?.text === text) return stripText(list[0]);
  const record: BackupRecord = { id: newId(), at: nowIso(), size: Buffer.byteLength(text, 'utf8'), reason, text };
  doc[rel] = [record, ...list].slice(0, BACKUPS_PER_FILE);
  await w.store.writeLocal(BACKUP_DOC, doc);
  return stripText(record);
}

function stripText(record: BackupRecord): EnvBackup {
  const { text: _text, ...rest } = record;
  return rest;
}

export async function listBackups(w: WorkspaceApi, rel: string): Promise<EnvBackup[]> {
  const doc = await w.store.readLocal<BackupDoc>(BACKUP_DOC, {});
  return (doc[rel] ?? []).map(stripText);
}

export async function readBackup(w: WorkspaceApi, rel: string, id: string): Promise<string> {
  const doc = await w.store.readLocal<BackupDoc>(BACKUP_DOC, {});
  const record = (doc[rel] ?? []).find((b) => b.id === id);
  if (!record) throw new QuiverError('NOT_FOUND', `Backup ${id} of ${rel} not found`);
  return record.text;
}

export async function dropBackups(w: WorkspaceApi, rel: string): Promise<void> {
  const doc = await w.store.readLocal<BackupDoc>(BACKUP_DOC, {});
  if (!(rel in doc)) return;
  delete doc[rel];
  await w.store.writeLocal(BACKUP_DOC, doc);
}

// ---------- watching ----------

/**
 * Watches the project root and every folder that holds an env file (not recursively, so a
 * node_modules churn never reaches us) and reports changes to env files and `.gitignore`.
 */
export class EnvWatcher {
  private readonly watchers = new Map<string, Map<string, FSWatcher>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  /** Make the watched folder set match `dirs` (project-relative, '' for the root). */
  sync(w: WorkspaceApi, host: HostApi, dirs: string[], options: { prune?: boolean } = {}): void {
    const wanted = new Set(['', ...dirs]);
    let current = this.watchers.get(w.id);
    if (!current) {
      current = new Map();
      this.watchers.set(w.id, current);
    }
    if (options.prune !== false) {
      for (const [dir, watcher] of current) {
        if (!wanted.has(dir)) {
          watcher.close();
          current.delete(dir);
        }
      }
    }
    for (const dir of wanted) {
      if (current.has(dir)) continue;
      try {
        const watcher = watch(path.join(w.path, dir), { persistent: false }, (_event, filename) => {
          const name = filename ? path.basename(String(filename)) : null;
          if (name && !isEnvFileName(name) && name !== '.gitignore') return;
          this.schedule(w, host);
        });
        watcher.on('error', () => {
          watcher.close();
          current?.delete(dir);
        });
        current.set(dir, watcher);
      } catch {
        // A folder that cannot be watched (permissions, gone) is simply not watched.
      }
    }
  }

  private schedule(w: WorkspaceApi, host: HostApi): void {
    const pending = this.timers.get(w.id);
    if (pending) clearTimeout(pending);
    this.timers.set(
      w.id,
      setTimeout(() => {
        this.timers.delete(w.id);
        host.emit('env.changed', { workspaceId: w.id, reason: 'files' });
      }, 400),
    );
  }

  stop(w: Pick<WorkspaceApi, 'id'>): void {
    for (const watcher of this.watchers.get(w.id)?.values() ?? []) watcher.close();
    this.watchers.delete(w.id);
    const pending = this.timers.get(w.id);
    if (pending) clearTimeout(pending);
    this.timers.delete(w.id);
  }

  stopAll(): void {
    for (const id of [...this.watchers.keys()]) this.stop({ id });
  }
}
