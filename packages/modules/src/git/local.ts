import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GIT_BASE_ARGS,
  GIT_BRANCH_FORMAT,
  GIT_LOG_FORMAT,
  GIT_STASH_FORMAT,
  GIT_TAG_FORMAT,
  GIT_TRACKING_FORMAT,
  QuiverError,
  attachPatches,
  commandConfigEntries,
  configOrigins,
  gitConfigTrustSpec,
  isNotARepositoryFailure,
  isUncPath,
  isUnknownOptionFailure,
  parseGitConfigList,
  parseGitConfigListAs,
  parseGitlinks,
  untrustedGitConfigMessage,
  conflictedPaths,
  detectOperation,
  parseBranchTracking,
  parseBranches,
  parseDiffSummary,
  parseLog,
  parseStashes,
  parseStatusV2,
  parseTags,
  parseWorktreeList,
  sameWorktreePath,
  splitPatch,
  worktreeRefusal,
  type BranchTracking,
  type GitBranch,
  type GitConfigCommandEntry,
  type GitConfigRecord,
  type GitCommit,
  type GitDiffFile,
  type GitFileContent,
  type GitOperationResult,
  type GitStash,
  type GitStatus,
  type GitTag,
  type GitWorktree,
  type GitWorktreeInfo,
  type HostApi,
  type WorkspaceApi,
} from '@quiver/core';
import { assertLocalGitDir, checkGitDir, findGit, forgetGit, localFileStamp, localPathKind, readRemoteRepos, runToEnd, type GitDirCheck, type RunToEndResult } from '@quiver/core/node';
import { accountGitEnv, accountNetworkEnv } from './account';

// The git CLI, run in the workspace folder. Every call is a separate process with stdin closed and prompts turned
// off, so nothing waits on a terminal; output is parsed by @quiver/core's git-parse.

const READ_TIMEOUT_MS = 30_000;
const NETWORK_TIMEOUT_MS = 180_000;
/** A merge, rebase, cherry-pick or revert replays commits and runs their hooks, which can take far longer than a read. */
const OPERATION_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** A single file's patch over this is left out and the file marked truncated. */
const MAX_PATCH_BYTES = 512 * 1024;
/** A file read at a ref (`git.file.show`) over this comes back without its content. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
const WATCH_DEBOUNCE_MS = 250;

/**
 * `LANGUAGE` keeps git's messages in English whatever the user's locale (gettext reads it before LC_ALL and LANG), so
 * the few that are matched as text ("not fully merged", "[rejected]") are found, and errors read like the rest of the app.
 * `GIT_EDITOR` and `GIT_SEQUENCE_EDITOR` are `:`, git's own "no editor", on every call: no command of Quiver's asks git
 * for an editor (messages are given as arguments or on stdin, a merge, rebase, cherry-pick or revert takes the message
 * git prepared), and it overrides `core.editor` and `sequence.editor`, which a repository's own config could set to a
 * command.
 */
const ENV: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_MERGE_AUTOEDIT: 'no', GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':', LANGUAGE: 'en' };
/**
 * For a network call an agent made: `GIT_TERMINAL_PROMPT=0` only stops terminal prompts, while Git Credential Manager
 * opens a window when it has nothing stored, which would leave the call hanging behind a dialog nobody asked for. A
 * call from the UI keeps the dialog, since that is how a first sign-in happens.
 */
const NON_INTERACTIVE_ENV: Record<string, string> = { GCM_INTERACTIVE: 'never' };
/**
 * For a restore or clean whose paths name files rather than patterns (discard): git also reads a path as a glob, so
 * `git clean -- 'n[x].txt'` would delete an untracked `nx.txt` too, and `[id].tsx` is an everyday file name. Not for
 * a command that runs others with pathspec magic of its own (stash push uses `:/`); those take `:(literal)` per path.
 */
export const LITERAL_PATHS_ENV: Record<string, string> = { GIT_LITERAL_PATHSPECS: '1' };

/** The git program (absolute, see `findGit`), or a clear error when it is not installed. */
function gitProgram(): string {
  const found = findGit();
  if (!found) throw new QuiverError('NOT_FOUND', 'git was not found on PATH. Install git (https://git-scm.com) and try again.', { reason: 'no-git' });
  return found;
}

interface GitRunOptions {
  input?: string;
  timeoutMs?: number;
  /** Give back a failed run instead of throwing, for callers that read the exit code. */
  allowFailure?: boolean;
  /** Added to the environment of this call. */
  env?: Record<string, string>;
  /** Stop git once its output exceeds this many bytes (default `MAX_OUTPUT_BYTES`); the result then has `truncated`. */
  maxBytes?: number;
  /** The workspace folder, for the file-system pre-check of a folder below it (a submodule's); default the folder itself. */
  trustRoot?: string;
}

/**
 * Run git with nothing in the way: the hardening settings (`GIT_BASE_ARGS`, from `@quiver/core`'s git-config) and no
 * optional locks, but neither the trust gate nor the account. For the scan the gate itself runs.
 */
async function rawGit(cwd: string, args: string[], options: GitRunOptions = {}): Promise<RunToEndResult> {
  assertLocalGitDir(cwd, options.trustRoot);
  const result = await runToEnd(gitProgram(), [...GIT_BASE_ARGS, ...args], { cwd, env: { ...ENV, ...options.env }, input: options.input, timeoutMs: options.timeoutMs ?? READ_TIMEOUT_MS, maxBytes: options.maxBytes ?? MAX_OUTPUT_BYTES });
  if (result.error) {
    forgetGit();
    throw new QuiverError('NOT_FOUND', `git could not be started: ${result.error}`, { reason: 'no-git' });
  }
  if (result.timedOut) throw new QuiverError('REQUEST_FAILED', `git ${args[0]} took longer than ${Math.round((options.timeoutMs ?? READ_TIMEOUT_MS) / 1000)}s and was stopped`);
  if (result.code !== 0 && !options.allowFailure) throw gitFailure(args, result);
  return result;
}

/**
 * Run git in a folder. A non-zero exit throws with git's own message, unless `allowFailure`. Commands run in the
 * repository's root (`repoDirs().root`), so the paths git prints and the paths it is given mean the same thing.
 */
export async function git(cwd: string, args: string[], options: GitRunOptions = {}): Promise<RunToEndResult> {
  await requireTrusted(cwd);
  // accountGitEnv: the GitHub account the workspace chose, for the credential helper of a fetch, pull or push.
  return rawGit(cwd, args, { ...options, env: { ...accountGitEnv(), ...options.env } });
}

/** The error for a git run that failed, with git's own message. */
export function gitFailure(args: string[], result: RunToEndResult): QuiverError {
  const message = (result.stderr.trim() || result.stdout.trim() || `git ${args[0]} exited with code ${result.code}`).replace(/^(fatal|error): /, '');
  return new QuiverError('REQUEST_FAILED', message, { exitCode: result.code });
}

/** What git printed on both streams; it writes its progress and most of its notes to stderr. */
export function output(result: RunToEndResult): string {
  return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
}

// ---------- the trust gate ----------

// A repository's own config (`.git/config`, a file it includes, a submodule's) can name commands git runs by itself:
// a filter during `git status`, an ssh command on a fetch, a credential helper, hooks. Such a repository, as a zip or a
// clone delivers it, would run them as soon as Quiver reads its status. So before any git command runs in a folder,
// the folder's local and worktree settings are scanned for those (`isCommandConfigKey` in @quiver/core); when there
// are any, git runs only once the user trusted exactly these settings for this workspace on this machine (an
// approval of kind `git-config`, outside the repository). A change to any of them asks again. Most repositories
// define none, and nothing is asked.

interface GitTrustContext {
  ws: WorkspaceApi;
  host: HostApi;
}

/** The workspace of the git command under way, for the approval lookup. */
const trustContext = new AsyncLocalStorage<GitTrustContext>();

/** Run `fn`, and every git it starts, as a command of this workspace. Without one, a repository with such settings is refused. */
export function withGitWorkspace<T>(ws: WorkspaceApi, host: HostApi, fn: () => T): T {
  return trustContext.run({ ws, host }, fn);
}

interface ConfigScan {
  entries: GitConfigCommandEntry[];
  /** Every file the scan depends on, with its stamp then; a change to any of them scans again. Null: not cached. */
  files: { file: string; stamp: string }[] | null;
  /** The workspaces this scan was found approved for, so a status poll reads no approvals file. */
  trusted: Set<string>;
  /** Where the repository is (`repoDirs`), per folder it was asked for: as good as the scan, which every `.git`, HEAD and config file it follows from outdates. */
  dirs: Map<string, RepoDirs>;
}

const scans = new Map<string, ConfigScan>();
const scanning = new Map<string, Promise<ConfigScan>>();

/** Past this many initialised submodules (at any depth), or nested deeper, the scan refuses rather than stop short. */
const MAX_SUBMODULES = 256;
const MAX_SUBMODULE_DEPTH = 8;

/** Limits of the scan's own git runs; tests lower the output cap to see a listing cut short refused. */
const scanLimits = { maxBytes: MAX_OUTPUT_BYTES, legacyConfigList: false };

/** For tests: the scan's output cap, and whether it lists config the way it does for git before 2.26. Forgets every scan. */
export function setConfigScanLimits(limits: Partial<typeof scanLimits>): void {
  Object.assign(scanLimits, limits);
  scans.clear();
}

/** Whether this git knows `git config --show-scope` (2.26); found out on the first scan. */
let showScope: boolean | null = null;

/**
 * Where one repository of the scan is, as git resolved it for the folder being scanned: every scan step addresses
 * this git dir explicitly (GIT_DIR), so none of them finds a repository of its own from another folder.
 */
interface ScanAt {
  /** The absolute git dir `git rev-parse --absolute-git-dir` gave in the folder. */
  gitDir: string;
  /** The top of its working tree (`--show-toplevel`), where the gitlinks of its index are. */
  top: string;
  /** The workspace folder, which the file-system checks take as it is (see `checkGitDir`). */
  trustRoot: string;
}

/** The refusal of a scan that could not read all it had to (details.reason "git-config-unreadable"). */
function unreadable(why: string): QuiverError {
  return new QuiverError('REQUEST_FAILED', `The repository's git configuration could not be checked (${why}), so Quiver runs no git command here.`, { reason: 'git-config-unreadable' });
}

/**
 * One git run of the scan, given back only when it ran to the end with all its output: a timeout or output over the
 * cap refuses (a `.git/config` padded past the cap must not be read as its harmless beginning). The exit code is for
 * the caller; `scanGit` refuses on any but 0.
 */
async function scanRun(cwd: string, args: string[], options: { trustRoot: string; env?: Record<string, string> }): Promise<RunToEndResult> {
  let result: RunToEndResult;
  try {
    result = await rawGit(cwd, args, { allowFailure: true, maxBytes: scanLimits.maxBytes, env: options.env, trustRoot: options.trustRoot });
  } catch (err) {
    // No git, or a network share: refusals of their own, already closed.
    if (err instanceof QuiverError && err.code !== 'REQUEST_FAILED') throw err;
    throw unreadable(`git ${args[0]}: ${(err as Error).message}`);
  }
  if (result.truncated) throw unreadable(`git ${args[0]} printed more than ${scanLimits.maxBytes} bytes`);
  if (result.signal) throw unreadable(`git ${args[0]} was stopped (${result.signal})`);
  return result;
}

function failed(args: string[], result: RunToEndResult): QuiverError {
  return unreadable(`git ${args.slice(0, 2).join(' ')} failed: ${(result.stderr.trim().split('\n')[0] || `exit code ${result.code}`).replace(/^(fatal|error): /, '')}`);
}

/** A scan step in `cwd` against the git dir of `at`, named explicitly (and its working tree, for `ls-files`). */
async function scanGit(cwd: string, args: string[], at: ScanAt, workTree = false): Promise<RunToEndResult> {
  return scanRun(cwd, args, { trustRoot: at.trustRoot, env: { GIT_DIR: at.gitDir, ...(workTree ? { GIT_WORK_TREE: at.top } : {}) } });
}

async function scanGitOk(cwd: string, args: string[], at: ScanAt, workTree = false): Promise<string> {
  const result = await scanGit(cwd, args, at, workTree);
  if (result.code !== 0) throw failed(args, result);
  return result.stdout;
}

/** Parse the output of a scan step; anything unexpected in it refuses. */
function parsed<T>(what: string, parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    throw unreadable(`${what}: ${(err as Error).message}`);
  }
}

/**
 * The repository's own settings (local and worktree scope, with every file they include) of the git dir `at`. Whether
 * this git knows `--show-scope` (2.26) is found out once, on the first listing, and never changes after. Before it,
 * the local listing is asked for, and the worktree config file (`<git dir>/config.worktree`) read as a file of its own
 * whenever it exists, whatever `extensions.worktreeConfig` says: git's booleans are not parsed here, and listing a
 * file git might ignore only asks for trust where none was needed.
 */
async function listConfig(cwd: string, at: ScanAt): Promise<GitConfigRecord[]> {
  if (showScope !== false && !scanLimits.legacyConfigList) {
    const args = ['config', '--list', '--show-scope', '--show-origin', '--includes', '-z'];
    const result = await scanGit(cwd, args, at);
    if (result.code === 0) {
      showScope = true;
      return parsed('git config', () => parseGitConfigList(result.stdout)).filter((r) => r.scope === 'local' || r.scope === 'worktree');
    }
    if (showScope !== null || !isUnknownOptionFailure(result.stderr, 'show-scope')) throw failed(args, result);
    showScope = false;
  }
  const local = await listConfigAs(cwd, ['--local'], 'local', at);
  const worktreeConfig = path.join(at.gitDir, 'config.worktree');
  if (localPathKind(worktreeConfig, at.trustRoot) === 'missing') return local;
  return [...local, ...(await listConfigAs(cwd, ['--file', worktreeConfig], 'worktree', at))];
}

async function listConfigAs(cwd: string, which: string[], scope: 'local' | 'worktree', at: ScanAt): Promise<GitConfigRecord[]> {
  const stdout = await scanGitOk(cwd, ['config', ...which, '--list', '--show-origin', '--includes', '-z'], at);
  return parsed(`git config --${scope}`, () => parseGitConfigListAs(stdout, scope));
}

interface Scanned {
  entries: GitConfigCommandEntry[];
  watched: Set<string>;
  submodules: number;
}

/**
 * One repository of the scan (the workspace's, or an initialised submodule at `submodule` in it) and, in turn, its
 * own initialised submodules: `git status` goes into each, and each one's config runs there. The gitlinks come from
 * the index (no filter runs for that), and only a submodule folder whose own `.git` git would take is a repository.
 * `check` is the file-system pre-check of the folder, which passed, and `at` the git dir git resolved for it: the
 * listing runs in the folder itself against that git dir, never from the top of a working tree, which
 * `core.worktree` can move into another repository.
 */
async function scanOne(folder: string, check: GitDirCheck, at: ScanAt, into: Scanned, submodule: string | undefined, depth: number): Promise<void> {
  for (const file of check.files) into.watched.add(file);
  // HEAD for `includeIf "onbranch:…"`, the index for the gitlinks; the config files are among check.files.
  for (const dir of [check.gitDir, check.commonDir, at.gitDir]) if (dir) for (const name of ['HEAD', 'index', 'config', 'config.worktree']) into.watched.add(path.join(dir, name));
  // Two reads that do not need each other. The index is listed from the top of the working tree, so it has every path
  // and not only those under a subfolder.
  const [records, listed] = await Promise.all([listConfig(folder, at), scanGitOk(folder, ['-C', at.top, 'ls-files', '--stage', '-z'], at, true)]);
  into.entries.push(...commandConfigEntries(records, submodule).filter((e) => !isOwnWorktree(e, at.gitDir, folder)));
  for (const origin of configOrigins(records)) into.watched.add(path.resolve(folder, origin));
  const links = parsed('git ls-files', () => parseGitlinks(listed));
  for (const link of links) {
    const sub = path.join(at.top, link);
    const name = submodule ? `${submodule}/${link}` : link;
    into.watched.add(path.join(sub, '.git'));
    if (localPathKind(path.join(sub, '.git'), at.trustRoot) === 'missing') continue;
    // Before any git runs in it: its own .git, config and includes, checked from the file system.
    const subCheck = assertLocalGitDir(sub, at.trustRoot);
    for (const file of subCheck.files) into.watched.add(file);
    // A `.git` git does not take for a repository (it then looks further up): git status does not go in there.
    if (!subCheck.workTree || !sameWorktreePath(path.resolve(subCheck.workTree), path.resolve(sub))) continue;
    if (++into.submodules > MAX_SUBMODULES) throw unreadable(`more than ${MAX_SUBMODULES} initialised submodules`);
    if (depth + 1 > MAX_SUBMODULE_DEPTH) throw unreadable(`submodules nested more than ${MAX_SUBMODULE_DEPTH} deep (${name})`);
    const subAt = await locateRepository(sub, subCheck, at.trustRoot);
    if (!subAt) throw unreadable(`git took ${name} for no repository, though it holds one`);
    await scanOne(sub, subCheck, subAt, into, name, depth + 1);
  }
}

/**
 * A `core.worktree` naming the folder git runs in anyway: git writes one into every submodule's config
 * (`.git/modules/<name>/config`, relative to that git dir). Only a submodule's is ever let through, and only when it
 * names that submodule's own folder; the workspace repository's own `core.worktree` is always an entry to trust.
 */
function isOwnWorktree(entry: GitConfigCommandEntry, gitDir: string, folder: string): boolean {
  if (!entry.submodule || entry.key.toLowerCase() !== 'core.worktree' || isUncPath(entry.value)) return false;
  return sameWorktreePath(realFolder(path.resolve(gitDir, entry.value)), realFolder(folder));
}

/**
 * The git dir and working tree git resolves for `folder`, checked against the pre-check: git must have found the git
 * dir `check` read (a different one was never checked, so the scan refuses), and "not a git repository" counts only
 * as git's own message and only when the pre-check found no `.git` either. Null outside a repository.
 */
async function locateRepository(folder: string, check: GitDirCheck, trustRoot: string): Promise<ScanAt | null> {
  const rev = await scanRun(folder, ['rev-parse', '--absolute-git-dir', '--show-toplevel'], { trustRoot });
  if (rev.code !== 0) {
    // Not a repository (yet): nothing to gate, and nothing kept, so a `git init` is seen at once. Any other failure
    // (a broken config, a git dir without a working tree) refuses: git would read that config for other commands.
    if (isNotARepositoryFailure(rev.stderr) && !check.gitDir) return null;
    throw unreadable(`git rev-parse failed: ${rev.stderr.trim().split('\n')[0].replace(/^fatal: /, '') || `exit code ${rev.code}`}`);
  }
  const [gitDir, top] = rev.stdout.split(/\r?\n/);
  if (!gitDir || !top) throw unreadable('git rev-parse named no git dir or working tree');
  if (isUncPath(gitDir) || isUncPath(top)) throw unreadable(`git named a repository on a network share (${gitDir})`);
  const resolved = realFolder(path.resolve(gitDir));
  if (!check.gitDir || !sameWorktreePath(resolved, realFolder(check.gitDir))) throw unreadable(`git found the git dir ${gitDir}, not the one checked (${check.gitDir ?? 'none'})`);
  return { gitDir: resolved, top: path.resolve(top), trustRoot };
}

async function scanRepository(cwd: string, check: GitDirCheck): Promise<ConfigScan & { gitDir: string | null }> {
  const at = await locateRepository(cwd, check, cwd);
  if (!at) return { entries: [], files: null, trusted: new Set(), dirs: new Map(), gitDir: null };
  const into: Scanned = { entries: [], watched: new Set(), submodules: 0 };
  await scanOne(path.resolve(cwd), check, at, into, undefined, 0);
  return { entries: into.entries, files: [...into.watched].map((file) => ({ file, stamp: localFileStamp(file, cwd) })), trusted: new Set(), dirs: new Map(), gitDir: at.gitDir };
}

/**
 * The scan of a folder's repository, from the cache while none of the files it depends on changed; `fresh` scans
 * again regardless. Kept per git dir, so the workspace folder and its repository root (a subfolder workspace) share
 * one. The file-system pre-check runs first, every time, and refuses a network share before any git starts.
 */
async function configScan(cwd: string, fresh = false): Promise<ConfigScan> {
  const check = assertLocalGitDir(cwd);
  const key = check.gitDir ? realFolder(check.gitDir) : path.resolve(cwd);
  const kept = scans.get(key);
  if (!fresh && kept?.files?.every((f) => localFileStamp(f.file, cwd) === f.stamp)) return kept;
  const pending = scanning.get(key);
  if (pending && !fresh) return pending;
  const next = scanRepository(cwd, check).finally(() => scanning.delete(key));
  scanning.set(key, next);
  const { gitDir, ...scan } = await next;
  // Kept only when git found the repository the pre-check did; otherwise every call scans again.
  if (scan.files && gitDir && sameWorktreePath(gitDir, key)) scans.set(key, scan);
  else scans.delete(key);
  return scan;
}

/** Refuse (details.reason "untrusted-git-config", details.entries) while the folder's command settings are not trusted for the workspace under way. */
async function requireTrusted(cwd: string): Promise<ConfigScan> {
  const scan = await configScan(cwd);
  if (!scan.entries.length) return scan;
  const ctx = trustContext.getStore();
  if (ctx) {
    if (scan.trusted.has(ctx.ws.id)) return scan;
    if (await ctx.host.autoRun?.isApproved(ctx.ws, 'git-config', 'repo', gitConfigTrustSpec(scan.entries))) {
      scan.trusted.add(ctx.ws.id);
      return scan;
    }
  }
  throw new QuiverError('AUTH_REQUIRED', untrustedGitConfigMessage(scan.entries), { reason: 'untrusted-git-config', entries: scan.entries });
}

export interface GitConfigTrustStatus {
  /** The repository's own settings that make git run a command; empty in most repositories. */
  entries: GitConfigCommandEntry[];
  /** True when there are none, or the user trusted exactly these for this workspace on this machine. */
  trusted: boolean;
}

/** What the gate sees in the workspace folder, without tripping it. */
export async function configTrustStatus(ws: WorkspaceApi, host: HostApi): Promise<GitConfigTrustStatus> {
  const scan = await configScan(ws.path);
  if (!scan.entries.length) return { entries: [], trusted: true };
  const trusted = scan.trusted.has(ws.id) || Boolean(await host.autoRun?.isApproved(ws, 'git-config', 'repo', gitConfigTrustSpec(scan.entries)));
  return { entries: scan.entries, trusted };
}

/** Trust the workspace repository's command settings as they are now, on this machine. */
export async function trustConfig(ws: WorkspaceApi, host: HostApi): Promise<GitConfigCommandEntry[]> {
  if (!host.autoRun) throw new QuiverError('NOT_SUPPORTED', 'This host keeps no approvals, so a repository cannot be trusted here');
  const scan = await configScan(ws.path, true);
  if (scan.entries.length) await host.autoRun.approve(ws, 'git-config', 'repo', gitConfigTrustSpec(scan.entries));
  return scan.entries;
}

interface RepoDirs {
  /** The folder holding HEAD and index; differs from `commonDir` in a linked worktree. */
  gitDir: string;
  /** The folder holding refs and packed-refs. */
  commonDir: string;
  /**
   * The top folder of the working tree, where every command runs. `status` and `diff` print paths relative to it
   * whatever the current folder, so `add`, `restore` and `log -- <path>` are run there too, and one path means the
   * same thing everywhere, also when the workspace is a subfolder of the repository.
   */
  root: string;
}

/** Where the repository keeps its files, or a clear error when the folder is not inside one. */
export async function repoDirs(cwd: string): Promise<RepoDirs> {
  // Through the trust gate each time, then from the scan it checked. By real path too: a folder opened through a
  // junction that points elsewhere now is another folder.
  const scan = await requireTrusted(cwd);
  const key = `${cwd}\0${realFolder(path.resolve(cwd))}`;
  const known = scan.dirs.get(key);
  if (known) return known;
  const dirs = await findRepoDirs(cwd);
  // Kept only when nothing the scan depends on changed while git looked.
  if (scan.files && (await configScan(cwd)) === scan) scan.dirs.set(key, dirs);
  return dirs;
}

async function findRepoDirs(cwd: string): Promise<RepoDirs> {
  const result = await git(cwd, ['rev-parse', '--absolute-git-dir', '--git-common-dir', '--show-toplevel'], { allowFailure: true });
  if (result.code !== 0) {
    const stderr = result.stderr.trim().replace(/^fatal: /, '');
    if (isNotARepositoryFailure(result.stderr)) throw new QuiverError('NOT_FOUND', `${cwd} is not a git repository. Run git init there, or open the repository's folder.`, { reason: 'not-a-repo' });
    throw new QuiverError('REQUEST_FAILED', stderr || 'git rev-parse failed', { exitCode: result.code });
  }
  const [gitDir, common, top] = result.stdout.split(/\r?\n/);
  if (top) {
    // The working tree as git has it without `core.worktree` is the folder holding the `.git` it found. One that
    // `core.worktree` (or GIT_WORK_TREE) moved, to a parent folder say, would widen what commands, and agents, read and
    // change; it is taken only when the repository's own `core.worktree` is what moved it, which the trust gate
    // (`git` above) let through, so the user trusted it. Anything else moving it refuses.
    const own = assertLocalGitDir(cwd).workTree;
    if (!own || !sameWorktreePath(realFolder(path.resolve(top)), realFolder(path.resolve(own)))) {
      const scan = await configScan(cwd);
      if (!scan.entries.some((e) => !e.submodule && e.key.toLowerCase() === 'core.worktree')) {
        throw new QuiverError('INVALID_INPUT', `The repository's working tree was moved to ${path.resolve(top)}, away from ${own ?? cwd}; Quiver runs git there only once the repository's core.worktree is trusted.`, { reason: 'worktree-moved' });
      }
    }
    // A working tree that does not hold the folder (`core.worktree` pointing elsewhere) would have commands change
    // files outside the workspace.
    const inside = path.relative(realFolder(path.resolve(top)), realFolder(path.resolve(cwd)));
    if (inside.startsWith('..') || path.isAbsolute(inside)) {
      throw new QuiverError('INVALID_INPUT', `The repository's working tree is ${path.resolve(top)}, which does not hold ${cwd}; Quiver runs git only in a working tree that holds the workspace folder.`, { reason: 'worktree-outside' });
    }
  }
  // Resolved through the file system, so the two compare as folders: git prints the git dir as its real path
  // (`C:/x/.git`, junctions and `subst` drives resolved, the drive letter upper case) but the common dir of the main
  // worktree as `.git`, relative to `cwd`, which is the workspace folder as it was opened (`c:\x`, or a junction).
  return { gitDir: realFolder(path.resolve(gitDir)), commonDir: realFolder(path.resolve(cwd, common || gitDir)), root: top ? path.resolve(top) : cwd };
}

/** A folder by its real path when it exists: links and junctions followed, and on Windows the case as on disk. */
function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

/** True in a linked worktree, whose git dir (`<common>/worktrees/<name>`) is apart from the common one. */
function isLinked(dirs: RepoDirs): boolean {
  return !sameWorktreePath(dirs.gitDir, dirs.commonDir);
}

/**
 * Which worktree a repository folder is: linked when it has a git dir of its own (`<common>/worktrees/<name>`) apart
 * from the common one. The main worktree is the common dir's parent in the usual layout; a bare repository or one
 * with a separate git dir is asked (`git worktree list`, which always lists the main worktree first).
 */
async function worktreeInfo(dirs: RepoDirs): Promise<GitWorktreeInfo> {
  if (!isLinked(dirs)) return { linked: false, mainPath: dirs.root };
  if (path.basename(dirs.commonDir) === '.git') return { linked: true, mainPath: path.dirname(dirs.commonDir) };
  const [main] = await worktrees(dirs.root);
  return { linked: true, mainPath: main?.path ?? path.dirname(dirs.commonDir) };
}

/** Every worktree of the repository, the main one first, with native paths. */
export async function worktrees(cwd: string): Promise<GitWorktree[]> {
  const root = await repoRoot(cwd);
  let result = await git(root, ['worktree', 'list', '--porcelain', '-z'], { allowFailure: true });
  // `-z` came with git 2.36 (Ubuntu 22.04 has 2.34); before it, the porcelain output is one attribute per line.
  if (result.code !== 0 && /unknown switch|usage:/i.test(result.stderr)) result = await git(root, ['worktree', 'list', '--porcelain'], { allowFailure: true });
  if (result.code !== 0) throw gitFailure(['worktree', 'list'], result);
  return parseWorktreeList(result.stdout, root).map((w) => ({ ...w, path: path.normalize(w.path) }));
}

/**
 * Git's refusal to check out or delete a branch that another worktree has checked out, as a message naming that
 * worktree (details.reason "checked-out-elsewhere", details.path); any other error as it was.
 */
export function inOtherWorktree(err: unknown, what: string): unknown {
  const found = err instanceof QuiverError ? worktreeRefusal(err.message) : null;
  if (!found) return err;
  const where = path.normalize(found.path);
  return new QuiverError('INVALID_INPUT', `${found.branch} is checked out in the worktree at ${where}; ${what}`, { reason: 'checked-out-elsewhere', branch: found.branch, path: where });
}

/** The repository root of a workspace folder, for commands that run git themselves. */
export async function repoRoot(cwd: string): Promise<string> {
  return (await repoDirs(cwd)).root;
}

/** Reading the remotes is one small file; this is for a drive that has to wake up first. */
const REMOTES_TIMEOUT_MS = 5_000;

/**
 * The drive a folder is on, as far as its path tells: the server of a network path, a Windows drive, elsewhere the
 * first two folders (`/Volumes/disk`, `/mnt/disk`), or as many as lead to a disk of a user's own (`/media/me/disk`,
 * `/run/media/me/disk`). Null for the one the user's home is on, which is there.
 */
export function driveOf(folder: string, home = os.homedir(), p: Pick<typeof path, 'resolve' | 'parse' | 'sep'> = path): string | null {
  const drive = (at: string) => {
    const full = p.resolve(at);
    const { root } = p.parse(full);
    if (isUncPath(root)) return full.replace(/^[\\/]{2}[?.][\\/]UNC/i, '').split(/[\\/]+/)[1].toLowerCase();
    if (p.sep === '\\') return root.toLowerCase();
    const parts = full.split('/');
    return parts.slice(0, parts[1] === 'media' ? 4 : parts[1] === 'run' && parts[2] === 'media' ? 5 : 3).join('/');
  };
  const own = drive(folder);
  return own === drive(home) ? null : own;
}

/** The drives folders are being read on, but the home one (`driveOf`): the last read, and the clocks of all that wait. */
const drives = new Map<string, { last: Promise<unknown>; waiting: Set<() => void> }>();

/**
 * The repositories a folder's git remotes name (`reposOfRemotes`), the one it is shared as first; none outside a
 * repository or for a folder that is gone, null when its drive cannot be reached or does not answer in time. Read
 * straight from the repository's own config file without starting git or following includes, so this needs no trust and
 * also works for a folder that is not open. Node reads files on four threads, and a drive that is gone holds one for
 * every folder asked for, many seconds long, so each drive is asked for one folder at a time: the folders of the others
 * still get read. The time runs from the drive's last answer, so a slow one gets through all of its folders.
 */
export function remoteRepos(cwd: string, read: (cwd: string) => Promise<string[] | null> = readRemoteRepos, timeoutMs = REMOTES_TIMEOUT_MS): Promise<string[] | null> {
  const name = driveOf(cwd);
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const drive = name === null ? null : (drives.get(name) ?? { last: Promise.resolve(), waiting: new Set() });
    const settle = (repos: string[] | null) => {
      settled = true;
      clearTimeout(timer);
      drive?.waiting.delete(wait);
      resolve(repos);
    };
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(() => settle(null), timeoutMs);
      timer.unref();
    };
    const turn = async () => {
      if (settled) return;
      settle(await read(cwd).catch(() => null));
      for (const again of drive?.waiting ?? []) again();
    };
    wait();
    if (name === null || !drive) return void turn();
    drive.waiting.add(wait);
    const last = drive.last.then(turn).then(() => {
      if (drive.last === last) drives.delete(name);
    });
    drive.last = last;
    drives.set(name, drive);
  });
}

/**
 * The repository's status. With `files: false` only the branch, HEAD, upstream and operation are wanted (the status
 * bar): `files` comes back empty, and git neither looks for untracked files nor goes into submodules, which is most
 * of what a status costs in a big repository.
 */
export async function status(cwd: string, options: { files?: boolean } = {}): Promise<GitStatus> {
  const dirs = await repoDirs(cwd);
  // Untracked folders are listed as one entry (`new/`), as git itself does: `all` would list every file of an
  // unignored node_modules on each status.
  const which = options.files === false ? ['--untracked-files=no', '--ignore-submodules=all'] : ['--untracked-files=normal'];
  const { stdout } = await git(dirs.root, ['status', '--porcelain=v2', '--branch', '-z', ...which]);
  const parsed = options.files === false ? { ...parseStatusV2(stdout), files: [] } : parseStatusV2(stdout);
  const operation = detectOperation(
    (name) => existsSync(path.join(dirs.gitDir, name)),
    (name) => readFileSync(path.join(dirs.gitDir, name), 'utf8'),
  );
  const worktree = await worktreeInfo(dirs);
  return operation ? { ...parsed, operation, worktree } : { ...parsed, worktree };
}

/**
 * The default branch: as the clone recorded it (`refs/remotes/origin/HEAD`), else a local `main` or `master`, so a
 * repository with no origin (or one whose remote was added by hand, without `git remote set-head`) still has one and
 * never offers it for clean-up. Null when there is neither.
 */
export async function defaultBranch(root: string): Promise<{ ref: string; name: string } | null> {
  const result = await git(root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { allowFailure: true });
  const ref = result.code === 0 ? result.stdout.trim() : '';
  if (ref.startsWith('refs/remotes/origin/')) return { ref, name: ref.slice('refs/remotes/origin/'.length) };
  for (const name of ['main', 'master']) {
    if ((await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { allowFailure: true })).code === 0) return { ref: `refs/heads/${name}`, name };
  }
  return null;
}

/**
 * Local and remote branches, with `merged` worked out against the default branch, or against HEAD when there is
 * none; `--merged` fails before the first commit, and then nothing is merged.
 */
export async function branches(cwd: string): Promise<GitBranch[]> {
  const root = await repoRoot(cwd);
  const listArgs = (format: string) => ['for-each-ref', `--format=${format}`, '--sort=-committerdate', 'refs/heads', 'refs/remotes'];
  const [listed, { base, merged }] = await Promise.all([
    git(root, listArgs(GIT_BRANCH_FORMAT), { allowFailure: true }),
    defaultBranch(root).then(async (base) => ({
      base,
      merged: await git(root, ['for-each-ref', `--merged=${base?.ref ?? 'HEAD'}`, '--format=%(refname)', 'refs/heads', 'refs/remotes'], { allowFailure: true }),
    })),
  ]);
  // `%(worktreepath)` came with git 2.23; an older git refuses the whole format, and then no branch names a worktree.
  let list = listed;
  if (list.code !== 0 && /worktreepath/.test(list.stderr)) list = await git(root, listArgs(GIT_BRANCH_FORMAT.replace('%00%(worktreepath)', '')), { allowFailure: true });
  if (list.code !== 0) throw gitFailure(['for-each-ref'], list);
  const refs = merged.code === 0 ? merged.stdout.split(/\r?\n/).filter(Boolean) : [];
  const parsed = parseBranches(list.stdout, { merged: new Set(refs), ...(base ? { defaultBranch: base.name } : {}) });
  return parsed.map((b) => (b.worktreePath ? { ...b, worktreePath: path.normalize(b.worktreePath) } : b));
}

export async function tags(cwd: string): Promise<GitTag[]> {
  const root = await repoRoot(cwd);
  return parseTags((await git(root, ['for-each-ref', `--format=${GIT_TAG_FORMAT}`, '--sort=-creatordate', 'refs/tags'])).stdout);
}

export async function stashes(cwd: string): Promise<GitStash[]> {
  const root = await repoRoot(cwd);
  // With no stash yet, refs/stash does not exist and git stash list prints nothing.
  return parseStashes((await git(root, ['stash', 'list', `--format=${GIT_STASH_FORMAT}`])).stdout);
}

/** One stash by its index, or a clear error when there is no such stash. */
export async function stashAt(root: string, index: number, hash?: string): Promise<GitStash> {
  const found = parseStashes((await git(root, ['stash', 'list', `--format=${GIT_STASH_FORMAT}`])).stdout).find((s) => s.index === index);
  if (!found) throw new QuiverError('NOT_FOUND', `There is no stash@{${index}}`);
  // The list the caller read may be stale: a stash pushed, or an older one dropped, since then moves the others.
  if (hash && !found.hash.startsWith(hash.toLowerCase())) throw new QuiverError('INVALID_INPUT', `stash@{${index}} is another stash now; read the list again`, { reason: 'stash-moved' });
  return found;
}

/**
 * Refuse to start a merge, rebase, cherry-pick, revert or stash apply while another operation or unresolved
 * conflicts are in the way: git would refuse too, but its refusal would read as this command's own conflicts.
 */
export async function requireNoOperation(root: string): Promise<void> {
  const st = await status(root);
  if (st.operation) throw new QuiverError('INVALID_INPUT', `A ${st.operation} is in progress; continue or abort it first`, { reason: 'operation-in-progress', operation: st.operation });
  const conflicts = conflictedPaths(st.files);
  if (conflicts.length) throw new QuiverError('INVALID_INPUT', `Resolve the conflicts in ${conflicts.join(', ')} first`, { reason: 'unresolved', conflicts });
}

/**
 * Run an operation that may stop on conflicts. Stopping is not a failure: the result lists the conflicted paths and
 * the new status, and the operation waits for a continue or an abort. Any other non-zero exit fails with git's
 * message; when it left the operation in progress (a hook refused the commit, or a cherry-pick came out empty), the
 * error says so and carries the operation and the new status (details.reason "operation-in-progress").
 */
export async function operation(root: string, args: string[], options: { input?: string; env?: Record<string, string> } = {}): Promise<GitOperationResult> {
  const result = await git(root, args, { allowFailure: true, input: options.input, timeoutMs: OPERATION_TIMEOUT_MS, env: options.env });
  const after = await status(root);
  const conflicts = conflictedPaths(after.files);
  if (result.code !== 0 && !conflicts.length) {
    const err = gitFailure(args, result);
    if (!after.operation) throw err;
    throw new QuiverError('REQUEST_FAILED', `${err.message}\nThe ${after.operation} is still in progress: continue, skip or abort it.`, {
      exitCode: result.code,
      reason: 'operation-in-progress',
      operation: after.operation,
      status: after,
    });
  }
  return { output: output(result), conflicts, status: after };
}

/**
 * A file's content at a ref or in the index, read as the blob git stores (no line-ending or filter conversion). Over
 * 2 MB or binary (a NUL byte in its first 8000 bytes, git's own test) it comes back without the content.
 */
export async function fileAt(cwd: string, input: { ref?: string; index: boolean; path: string }): Promise<GitFileContent> {
  if (Boolean(input.ref) === input.index) throw new QuiverError('INVALID_INPUT', 'Give either a ref or index: true');
  // `<ref>:<path>` is split on the first colon, so a colon in the ref would move part of it into the path.
  if (input.ref?.includes(':')) throw new QuiverError('INVALID_INPUT', `${input.ref} is not a ref: give the ref and the path apart`);
  if (/[\r\n]/.test(input.path)) throw new QuiverError('INVALID_INPUT', 'A path must not contain a line break');
  // `<ref>:<path>` takes forward slashes only; a Windows file name cannot hold a backslash, so there one is a separator.
  if (process.platform === 'win32') input = { ...input, path: input.path.replace(/\\/g, '/') };
  const root = await repoRoot(cwd);
  const spec = input.index ? `:0:${input.path}` : `${input.ref}:${input.path}`;
  const where = input.index ? 'the index' : input.ref;
  const base = { path: input.path, ...(input.ref ? { ref: input.ref } : {}) };
  // One line in, one line out: "<type> <size>", or "<spec> missing".
  const check = (await git(root, ['cat-file', '--batch-check=%(objecttype) %(objectsize)'], { input: `${spec}\n` })).stdout.trim();
  const [type, size] = check.split(' ');
  if (type === 'tree') throw new QuiverError('INVALID_INPUT', `${input.path} is a folder in ${where}`);
  if (type !== 'blob') throw new QuiverError('NOT_FOUND', `${input.path} is not in ${where}`);
  const bytes = Number(size);
  if (bytes > MAX_FILE_BYTES) return { ...base, size: bytes, binary: false, tooLarge: true };
  const { stdout } = await git(root, ['cat-file', 'blob', spec]);
  if (stdout.slice(0, 8000).includes('\0')) return { ...base, size: bytes, binary: true, tooLarge: false };
  return { ...base, size: bytes, binary: false, tooLarge: false, content: stdout };
}

export interface GitLogPage {
  commits: GitCommit[];
  /** True when there are older commits past this page. */
  hasMore: boolean;
}

export async function log(cwd: string, input: { ref?: string; path?: string; limit: number; skip: number }): Promise<GitLogPage> {
  const root = await repoRoot(cwd);
  // A branch with no commits yet has no history; git log would fail on it.
  if (!input.ref && (await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true })).code !== 0) return { commits: [], hasMore: false };
  // The `--` is always there, so a ref that is also a file name is not an ambiguous argument.
  const args = ['log', `--format=${GIT_LOG_FORMAT}`, `--skip=${input.skip}`, `--max-count=${input.limit + 1}`, input.ref ?? 'HEAD', '--'];
  if (input.path) args.push(input.path);
  const commits = parseLog((await git(root, args)).stdout);
  return { commits: commits.slice(0, input.limit), hasMore: commits.length > input.limit };
}

/** One commit; `root` is the repository root from `repoDirs`. */
export async function commitInfo(root: string, ref: string): Promise<GitCommit> {
  const [commit] = parseLog((await git(root, ['log', '-1', `--format=${GIT_LOG_FORMAT}`, ref, '--'])).stdout);
  if (!commit) throw new QuiverError('NOT_FOUND', `No commit ${ref}`);
  return commit;
}

/** The arguments after `git diff` for a comparison; paths go after `--`. */
function diffRange(input: { staged: boolean; from?: string; to?: string }): string[] {
  if (input.to && !input.from) throw new QuiverError('INVALID_INPUT', 'A diff with "to" needs "from" too');
  if (input.from && input.to) return [input.from, input.to];
  return [...(input.staged ? ['--cached'] : []), ...(input.from ? [input.from] : [])];
}

export async function diffFiles(cwd: string, range: string[], filePath: string | undefined, statOnly: boolean): Promise<GitDiffFile[]> {
  const tail = filePath ? ['--', filePath] : ['--'];
  // `u` leaves out the unmerged records: a conflicted file would otherwise be listed twice (unmerged, then its working
  // change) against one combined patch, and the summary and the patch would no longer pair up.
  const common = ['--no-ext-diff', '--no-textconv', '-M', '--diff-filter=u'];
  const summary = parseDiffSummary((await git(cwd, ['diff', ...common, '--raw', '--numstat', '-z', ...range, ...tail])).stdout);
  if (statOnly || !summary.length) return summary;
  const patch = await git(cwd, ['diff', ...common, '--patch', ...range, ...tail]);
  return attachPatches(summary, splitPatch(patch.stdout), MAX_PATCH_BYTES, patch.truncated);
}

export async function diff(cwd: string, input: { staged: boolean; from?: string; to?: string; path?: string; statOnly: boolean }): Promise<GitDiffFile[]> {
  const range = diffRange(input);
  return diffFiles(await repoRoot(cwd), range, input.path, input.statOnly);
}

export async function emptyTree(cwd: string): Promise<string> {
  return (await git(cwd, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).stdout.trim();
}

export interface GitShowResult {
  commit: GitCommit;
  /** Against the first parent; a root commit against the empty tree. */
  files: GitDiffFile[];
}

export async function show(cwd: string, ref: string, statOnly: boolean): Promise<GitShowResult> {
  const root = await repoRoot(cwd);
  const commit = await commitInfo(root, ref);
  const base = commit.parents[0] ?? (await emptyTree(root));
  return { commit, files: await diffFiles(root, [base, commit.hash], undefined, statOnly) };
}

/** What a command that talks to a remote printed; git writes its progress to stderr. */
export interface GitRemoteResult {
  output: string;
  status: GitStatus;
}

/**
 * The remote as one of the repository's configured remotes, or a clear error. Git also takes a URL or a folder here
 * (`git fetch https://…`, `git fetch ../other`), which would let a read-only fetch pull any repository the user's
 * credentials or disk can reach into FETCH_HEAD for `git.log` and `git.show` to read.
 */
export async function requireRemote(cwd: string, remote: string): Promise<string> {
  const names = (await git(cwd, ['remote'])).stdout.split(/\r?\n/).filter(Boolean);
  if (names.includes(remote)) return remote;
  throw new QuiverError('INVALID_INPUT', names.length ? `${remote} is not a remote of this repository (${names.join(', ')})` : `${remote} is not a remote of this repository, which has none`);
}

/**
 * A branch as a plain name, or a clear error. Git reads the branch argument of push and pull as a refspec, where
 * `:main` deletes the remote branch, `+x:main` forces it (past `forceWithLease`), `main:other` writes another local
 * ref and `^` or `*` select refs by pattern; none of that is what a "branch" input promises.
 */
export function requireBranchName(name: string): string {
  if (/[:^*\s]/.test(name) || name.startsWith('+')) throw new QuiverError('INVALID_INPUT', `${name} is not a branch name: give the branch alone, not a refspec`);
  return name;
}

/**
 * Run a fetch, pull or push; `remote`, when the caller named one, must be a configured remote (see `requireRemote`).
 * `interactive` false keeps credential helpers from opening a window (a call made by an agent).
 */
export async function remoteOp(cwd: string, args: string[], remote: string | undefined, interactive: boolean): Promise<GitRemoteResult> {
  const root = await repoRoot(cwd);
  if (remote !== undefined) await requireRemote(root, remote);
  const result = await network(root, args, interactive);
  return { output: output(result), status: await status(root) };
}

/**
 * A git call that talks to a remote: the network timeout, the workspace account's token for gh as a credential helper
 * (`accountNetworkEnv`), and no credential window for an agent's call (see `remoteOp`).
 */
export async function network(root: string, args: string[], interactive: boolean, options: { allowFailure?: boolean } = {}): Promise<RunToEndResult> {
  const env = { ...(await accountNetworkEnv(root)), ...(interactive ? {} : NON_INTERACTIVE_ENV) };
  return git(root, args, { timeoutMs: NETWORK_TIMEOUT_MS, env, allowFailure: options.allowFailure });
}

/** Every local branch with its upstream, ahead/behind as of the last fetch, and the other worktree it is checked out in. */
export async function tracking(root: string): Promise<BranchTracking[]> {
  const list = await git(root, ['for-each-ref', `--format=${GIT_TRACKING_FORMAT}`, 'refs/heads']);
  return parseBranchTracking(list.stdout).map((b) => (b.worktreePath ? { ...b, worktreePath: path.normalize(b.worktreePath) } : b));
}

/**
 * The branch a remote's HEAD points at (`main`), from the local `refs/remotes/<remote>/HEAD` when the clone recorded
 * it, else by asking the remote (`ls-remote --symref`); null when the remote has no HEAD.
 */
export async function remoteDefaultBranch(root: string, remote: string, interactive: boolean): Promise<string | null> {
  const local = await git(root, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`], { allowFailure: true });
  const prefix = `refs/remotes/${remote}/`;
  if (local.code === 0 && local.stdout.trim().startsWith(prefix)) return local.stdout.trim().slice(prefix.length);
  const asked = await network(root, ['ls-remote', '--symref', remote, 'HEAD'], interactive);
  const m = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(asked.stdout);
  return m ? m[1] : null;
}

// ---------- watcher ----------

const watchers = new Map<string, { close(): void }>();
const startingWatchers = new Map<string, Promise<void>>();

type WatchReason = 'status' | 'branches' | 'stashes' | 'worktrees';

const OPERATION_MARKERS = new Set(['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']);

/**
 * Watch the repository's HEAD, index and refs and emit `git.changed`, debounced: `status` when HEAD or the index
 * moved, `branches` when HEAD or a ref did, `stashes` when `refs/stash` did, `worktrees` when a worktree was added,
 * removed, locked or unlocked or another one switched branch. Edits to working files are not watched; the view
 * refreshes those itself. In a linked worktree HEAD, the index and the operation markers are in its own git dir
 * (`gitDir`), while refs, the stash and the list of worktrees are shared (`commonDir`); both are watched.
 * A folder that is not a repository (yet) gets no watcher; the next git command there tries again.
 */
export async function ensureWatcher(ws: WorkspaceApi, host: HostApi): Promise<void> {
  if (watchers.has(ws.id) || (host.workspaces && host.workspaces.get(ws.id) !== ws)) return;
  const inFlight = startingWatchers.get(ws.id);
  if (inFlight) return inFlight;
  // A folder outside any repository has nothing to watch; skip starting git just to hear "not a git repository".
  const pre = checkGitDir(ws.path);
  if (pre.refusal || !pre.gitDir) return;
  const start = startWatcher(ws, host).finally(() => {
    if (startingWatchers.get(ws.id) === start) startingWatchers.delete(ws.id);
  });
  startingWatchers.set(ws.id, start);
  return start;
}

async function startWatcher(ws: WorkspaceApi, host: HostApi): Promise<void> {
  let dirs: RepoDirs;
  try {
    // Gated like any git command: an untrusted repository gets no watcher until it is trusted (git.config.trust starts it).
    dirs = await withGitWorkspace(ws, host, () => repoDirs(ws.path));
  } catch {
    return;
  }
  if (watchers.has(ws.id) || (host.workspaces && host.workspaces.get(ws.id) !== ws)) return;
  const pending = new Set<WatchReason>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const fire = (...reasons: WatchReason[]) => {
    if (closed) return;
    for (const r of reasons) pending.add(r);
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const reason of pending) host.emit('git.changed', { workspaceId: ws.id, reason });
      pending.clear();
    }, WATCH_DEBOUNCE_MS);
  };
  const open = new Set<FSWatcher>();
  const add = (dir: string, recursive: boolean, onName: (name: string, event: string) => void): FSWatcher | null => {
    // An event already on its way when the workspace closed must not start a new watch.
    if (closed) return null;
    try {
      const w = watch(dir, { recursive, persistent: false }, (event, name) => onName(String(name ?? '').replace(/\\/g, '/'), event));
      w.on('error', () => {
        w.close();
        open.delete(w);
      });
      open.add(w);
      return w;
    } catch {
      // A folder that cannot be watched (gone, or no permission) only loses the live refresh.
      return null;
    }
  };
  const linked = isLinked(dirs);
  // `<common>/worktrees` holds one folder per linked worktree (its HEAD, index and lock). It only exists while there
  // are linked worktrees: git deletes it with the last one, and makes it again for the next.
  const worktreesDir = path.join(dirs.commonDir, 'worktrees');
  let worktreesWatcher: FSWatcher | null = null;
  const dropWorktreesWatcher = () => {
    worktreesWatcher?.close();
    if (worktreesWatcher) open.delete(worktreesWatcher);
    worktreesWatcher = null;
    fire('worktrees', 'branches');
  };
  const watchWorktrees = () => {
    if (worktreesWatcher || !existsSync(worktreesDir)) return;
    const w = add(worktreesDir, true, (name, event) => {
      // Gone (the last worktree removed or pruned): on Windows a watcher of a deleted folder reports it without end.
      // Dropped at once, also because the watch holds the folder open, and git makes it again for the next worktree.
      if (!existsSync(worktreesDir)) {
        if (worktreesWatcher === w) dropWorktreesWatcher();
        return;
      }
      const [, file] = name.split('/');
      if (name.endsWith('.lock')) return;
      // A worktree's folder made or deleted; Windows also reports one as changed whenever a file in it is written.
      if (!file) {
        if (event === 'rename') fire('worktrees', 'branches');
      } else if (file === 'HEAD') fire('worktrees', 'branches');
      else if (file === 'locked' || file === 'gitdir') fire('worktrees');
    });
    if (!w) return;
    worktreesWatcher = w;
    // A watch that fails (Windows reports the deletion of the watched folder as an error) is dropped, so the
    // folder's coming back is watched again.
    w.on('error', () => {
      if (worktreesWatcher === w) dropWorktreesWatcher();
    });
  };
  // Only the folder's appearing matters here: what happens inside it is the watcher's above (Windows reports the
  // folder as changed whenever a worktree writes its index).
  const onCommon = (name: string) => {
    if (name === 'worktrees' && !worktreesWatcher && existsSync(worktreesDir)) {
      watchWorktrees();
      fire('worktrees', 'branches');
    }
  };
  add(dirs.gitDir, false, (name) => {
    if (name.endsWith('.lock')) return;
    // HEAD, or a marker of the operation in progress the status shows (see detectOperation). HEAD is also what the
    // list of worktrees shows for this one.
    if (name === 'HEAD' || name === 'ORIG_HEAD' || OPERATION_MARKERS.has(name.split('/')[0])) fire('status', 'branches', ...(name === 'HEAD' ? (['worktrees'] as const) : []));
    else if (name === 'index') fire('status');
    else if (name === 'packed-refs' && !linked) fire('branches');
    else if (!linked) onCommon(name);
  });
  if (linked) {
    add(dirs.commonDir, false, (name) => {
      if (name === 'packed-refs') fire('branches');
      // The main worktree's HEAD: its branch is in the list of worktrees, and is one this worktree cannot check out.
      else if (name === 'HEAD') fire('branches', 'worktrees');
      else onCommon(name);
    });
  }
  watchWorktrees();
  add(path.join(dirs.commonDir, 'refs'), true, (name) => {
    if (name.endsWith('.lock')) return;
    // A stash push moves refs/stash; a drop of an older one only rewrites its reflog, so the commands announce that.
    if (name === 'stash') fire('stashes');
    else fire('branches');
  });
  watchers.set(ws.id, {
    close: () => {
      closed = true;
      clearTimeout(timer);
      for (const w of open) w.close();
      open.clear();
    },
  });
}

export async function stopWatcher(workspaceId: string): Promise<void> {
  await startingWatchers.get(workspaceId);
  watchers.get(workspaceId)?.close();
  watchers.delete(workspaceId);
}
