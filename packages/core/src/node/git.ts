import { promises as fsp, lstatSync, readFileSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reposOfConfigEntries } from '../deep-link';
import { configIncludes, isUncPath, isValidHeadContent, networkConfigEntry, parseAlternates, parseGitConfigText, parseGitdirFile } from '../git-config';
import { QuiverError } from '../errors';
import { isFile, whichProgram } from './process';

// The git program and the checks every module that runs git in a workspace shares (the git module, the env module's
// tracked and ignored flags), so none of them starts a git the repository chose or sends git to a network share.

let gitPath: string | null = null;
/** When git was last looked for and not found. */
let gitMissedAt = 0;
/** How long a miss is remembered: the lookup walks PATH synchronously, and the status bar asks on every workspace switch. */
const GIT_MISS_MS = 10_000;

/**
 * Git for Windows puts `<root>\cmd\git.exe` on PATH, a small program that only starts the real git of the same
 * installation and passes everything through: two processes for every command. This is the real one when it is there;
 * git sets up the environment the wrapper would (PATH, MSYSTEM, HOME) by itself, but only while MSYSTEM is not set. Where
 * Quiver inherited one and there is no `sh` on PATH, the wrapper stays, or hooks and aliases would find none.
 */
export function unwrapGit(program: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.MSYSTEM && !whichProgram('sh', env)) return program;
  const dir = path.dirname(program);
  if (path.basename(program).toLowerCase() !== 'git.exe' || !['cmd', 'bin'].includes(path.basename(dir).toLowerCase())) return program;
  const root = path.dirname(dir);
  // `C:\bin\git.exe` is no such installation, and anyone may make a `C:\mingw64`.
  if (path.dirname(root) === root) return program;
  // `mingw64\bin\git.exe` is itself in a folder called bin; the root above it has no mingw64 of its own.
  for (const arch of ['mingw64', 'clangarm64', 'mingw32']) {
    const real = path.join(root, arch, 'bin', 'git.exe');
    if (isFile(real)) return real;
  }
  return program;
}

/**
 * The absolute path of git on PATH (a spawnable `git.exe` on Windows, never one in the current folder), or null.
 * Looked up again a few seconds after a miss, so installing git needs no restart.
 */
export function findGit(): string | null {
  if (!gitPath && Date.now() - gitMissedAt >= GIT_MISS_MS) {
    const found = whichProgram('git');
    if (found) gitPath = process.platform === 'win32' ? unwrapGit(found) : found;
    else gitMissedAt = Date.now();
  }
  return gitPath;
}

/** Forget the git found, after it could not be started (uninstalled since). */
export function forgetGit(): void {
  gitPath = null;
}

/** Git follows includes ten deep and stops with an error past that; so does the check, refusing. */
const MAX_INCLUDE_DEPTH = 10;
/**
 * Git links the alternates named by `objects/info/alternates` files read at depth 0 to 5 (the repository's own is
 * depth 0) and ignores, with an error, those named deeper; the check reads the same files and refuses past them.
 */
const MAX_ALTERNATES_DEPTH = 5;
/** How many links (symlinks, junctions) the check follows for one path before it refuses. */
const MAX_LINK_HOPS = 8;

/**
 * Why the check refuses a folder; thrown inside it, given back as `GitDirCheck.refusal`. `network` when git would
 * reach a share; otherwise the check could not read, or did not understand, a file git would read.
 */
class Refusal extends Error {
  constructor(message: string, readonly network = true) {
    super(message);
  }
}

/** A refusal for a file the check could not read or understand (not a share). */
const unreadable = (message: string) => new Refusal(message, false);

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const win = process.platform === 'win32';
const sameName = (a: string, b: string) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * Paths resolved one component at a time with `lstat`, never following a link blind: a symlink or junction is read
 * with `readlink` and refused when it names a network path (opening it would contact that server), otherwise followed
 * one hop at a time, at most `MAX_LINK_HOPS`. The workspace folder the user opened and its parent folders are taken as
 * they are (a workspace on a share, or behind a link, is the user's choice); everything below them is walked, and so
 * is every link target, from its root. Anything that fails for another reason than "not there" refuses.
 */
class LocalFs {
  private readonly trusted: string[] = [];
  private readonly dirs = new Map<string, string>();

  constructor(trustRoot: string) {
    for (let dir = path.resolve(trustRoot); ; dir = path.dirname(dir)) {
      this.trusted.push(dir);
      if (path.dirname(dir) === dir) break;
    }
  }

  /** Whether a folder is the workspace folder or one of its parents, taken as it is. */
  isTrusted(dir: string): boolean {
    return this.trusted.some((t) => sameName(t, dir));
  }

  /** The longest trusted folder `p` is in (or is), and the components below it. */
  private start(p: string): { cur: string; rest: string[] } {
    for (const t of this.trusted) {
      if (sameName(p, t)) return { cur: t, rest: [] };
      const prefix = t.endsWith(path.sep) ? t : t + path.sep;
      if (p.length > prefix.length && sameName(p.slice(0, prefix.length), prefix)) return { cur: t, rest: p.slice(prefix.length).split(path.sep).filter(Boolean) };
    }
    const root = path.parse(p).root;
    if (!root || isUncPath(root)) throw new Refusal(`${p} is on a network share`);
    return { cur: root, rest: p.slice(root.length).split(path.sep).filter(Boolean) };
  }

  /**
   * `file` resolved through every link: its real path and `lstat`, null when it (or a folder on the way) is not there.
   * `links` gets each link met and what it named, so a stamp changes when a link is pointed elsewhere.
   */
  resolve(file: string, links: string[] = []): { real: string; st: Stats } | null {
    let hops = 0;
    let { cur, rest } = this.start(path.resolve(file));
    let st: Stats | null = null;
    while (rest.length) {
      const name = rest.shift()!;
      const next = path.join(cur, name);
      const known = rest.length ? this.dirs.get(next) : undefined;
      if (known) {
        cur = known;
        continue;
      }
      if (this.isTrusted(next)) {
        cur = next;
        st = null;
        continue;
      }
      try {
        st = lstatSync(next);
      } catch (err) {
        if (isMissing(err)) return null;
        throw unreadable(`${next} could not be read (${(err as Error).message})`);
      }
      if (st.isSymbolicLink()) {
        if (++hops > MAX_LINK_HOPS) throw new Refusal(`${file} goes through more than ${MAX_LINK_HOPS} links`);
        let target: string;
        try {
          target = readlinkSync(next);
        } catch (err) {
          throw unreadable(`the link ${next} could not be read (${(err as Error).message})`);
        }
        links.push(`${next}>${target}`);
        if (isUncPath(target) || /^\\(?:\\\?|\?\?)\\UNC\\/i.test(target)) throw new Refusal(`${next} links to a network share (${target})`);
        const restart = this.start(path.resolve(cur, target));
        cur = restart.cur;
        rest = [...restart.rest, ...rest];
        st = null;
        continue;
      }
      if (rest.length) {
        if (!st.isDirectory()) return null;
        this.dirs.set(next, next);
      }
      cur = next;
    }
    if (!st) {
      try {
        st = lstatSync(cur);
      } catch (err) {
        if (isMissing(err)) return null;
        throw unreadable(`${cur} could not be read (${(err as Error).message})`);
      }
    }
    return { real: cur, st };
  }

  /** What `file` is once resolved: missing, a file, a folder, or something else. */
  kind(file: string): 'missing' | 'file' | 'dir' | 'other' {
    const found = this.resolve(file);
    if (!found) return 'missing';
    return found.st.isFile() ? 'file' : found.st.isDirectory() ? 'dir' : 'other';
  }

  /** A text file, null when it is not there. Not a readable file, or not UTF-8 (git would read other bytes as a path than this check): refused. */
  read(file: string): { text: string; real: string } | null {
    const found = this.resolve(file);
    if (!found) return null;
    if (!found.st.isFile()) throw unreadable(`${file} is not a file`);
    let bytes: Buffer;
    try {
      bytes = readFileSync(found.real);
    } catch (err) {
      if (isMissing(err)) return null;
      throw unreadable(`${file} could not be read (${(err as Error).message})`);
    }
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), real: found.real };
    } catch {
      throw unreadable(`${file} is not UTF-8 text`);
    }
  }
}

/** What `checkGitDir` found in a folder before any git runs there. */
export interface GitDirCheck {
  /** Why git must not run in the folder, or null. */
  refusal: string | null;
  /** What kind of refusal: git would reach a share, or the check could not read or understand a file git reads. */
  refusalReason: 'network-gitdir' | 'git-config-unreadable' | null;
  /**
   * Every file the check read or looked for, also those that do not exist (an include git would follow once it is
   * written): a cache of anything git reads there is good while none of them changed.
   */
  files: string[];
  /** The repository's git dir as the file system says (null outside a repository), and its common dir. */
  gitDir: string | null;
  commonDir: string | null;
  /**
   * The folder that holds the `.git` git finds (the working tree's top as git has it without `core.worktree`), null
   * outside a repository.
   */
  workTree: string | null;
}

/**
 * Where a relative path in a file git read can lead: from the folder as git named it (Windows resolves `..` in the
 * name) and from its real path (a POSIX system resolves `..` through the links). Both are checked; usually they are one.
 */
function targets(namedDir: string, realDir: string | null, target: string): string[] {
  return [...new Set([path.resolve(namedDir, target), path.resolve(realDir ?? namedDir, target)])];
}

/** The home folders `~/` can mean to git: HOME when set (git for Windows reads it first), and the user's profile. */
function homes(): string[] {
  return [...new Set([process.env.HOME, os.homedir()].filter((h): h is string => Boolean(h)))];
}

class Checker {
  readonly files: string[] = [];
  readonly fs: LocalFs;

  constructor(trustRoot: string) {
    this.fs = new LocalFs(trustRoot);
  }

  note(file: string): void {
    if (!this.files.includes(file)) this.files.push(file);
  }

  private read(file: string): { text: string; real: string } | null {
    this.note(file);
    return this.fs.read(file);
  }

  /** A path git opens in the git dir: refused when it is (or goes through) a link to a share. */
  probe(file: string): 'missing' | 'file' | 'dir' | 'other' {
    this.note(file);
    return this.fs.kind(file);
  }

  /**
   * A folder's real path, or the folder as named when it is not there. Once the walk found no link to a share on the
   * way, what is left (links in the workspace folder's own path, which the walk takes as they are) is resolved by the system.
   */
  realDir(dir: string): string {
    const found = this.fs.resolve(dir);
    if (!found) return dir;
    try {
      return realpathSync.native(found.real);
    } catch {
      return found.real;
    }
  }

  /** A config file and everything it includes. A file that is not there is fine (git skips a missing include). */
  config(file: string, depth = 0): void {
    if (isUncPath(file)) throw new Refusal(`${file} is on a network share`);
    const got = this.read(file);
    if (!got) return;
    if (depth > MAX_INCLUDE_DEPTH) throw new Refusal(`${file} is included more than ${MAX_INCLUDE_DEPTH} deep`);
    let entries;
    try {
      entries = parseGitConfigText(got.text);
    } catch (err) {
      throw unreadable(`${file} cannot be read the way git reads it (${(err as Error).message})`);
    }
    const share = networkConfigEntry(entries);
    if (share) throw new Refusal(`${file} names a network share (${share.key} = ${share.value})`);
    for (const target of configIncludes(entries)) {
      // Git expands `%(prefix)/` to its own install folder and `~user/` to that user's home, either of which can reach
      // any file; a repository's own config has no use for them. `:(…)` is path magic of newer gits.
      if (target.startsWith('%(') || target.startsWith(':(')) throw new Refusal(`${file} includes ${target}, which Quiver does not follow`);
      if (target.startsWith('~')) {
        if (target !== '~' && !target.startsWith('~/')) throw new Refusal(`${file} includes ${target}, which Quiver does not follow`);
        for (const home of homes()) this.config(path.join(home, target.slice(1)), depth + 1);
        continue;
      }
      for (const resolved of targets(path.dirname(file), path.dirname(got.real), target)) this.config(resolved, depth + 1);
    }
  }

  /** An object folder's `info/alternates`, and theirs in turn, as deep as git reads them. */
  alternates(objects: string, depth = 0): void {
    const file = path.join(objects, 'info', 'alternates');
    const got = this.read(file);
    if (!got) return;
    const entries = parseAlternates(got.text);
    if (!entries.length) return;
    if (depth > MAX_ALTERNATES_DEPTH) throw new Refusal(`${file} names alternates nested deeper than git reads them`);
    for (const entry of entries) {
      if (isUncPath(entry)) throw new Refusal(`${file} names a network share (${entry})`);
      for (const resolved of targets(objects, this.realDir(objects), entry)) {
        this.probe(resolved);
        this.alternates(resolved, depth + 1);
      }
    }
  }

  /**
   * The files of one git dir: its `commondir`, the config files git reads there, the alternates, and the files and
   * folders git opens in it on every command (none may be a link to a share). Gives back its common dir.
   */
  gitDir(gitDir: string): string {
    const pointer = path.join(gitDir, 'commondir');
    const got = this.read(pointer);
    const common = got?.text.replace(/[\r\n]+$/, '');
    let commons = [gitDir];
    if (common) {
      if (isUncPath(common) || isUncPath(common.trim())) throw new Refusal(`${pointer} points git at a network share (${common})`);
      if (common !== common.trim()) throw unreadable(`${pointer} holds a path with spaces around it`);
      commons = targets(gitDir, this.realDir(gitDir), common);
    }
    for (const dir of new Set([...commons, gitDir])) {
      for (const name of ['HEAD', 'index', 'packed-refs', 'objects', 'refs', 'info', path.join('info', 'exclude'), path.join('info', 'attributes')]) this.probe(path.join(dir, name));
    }
    for (const file of new Set([...commons.map((c) => path.join(c, 'config')), path.join(gitDir, 'config'), path.join(gitDir, 'config.worktree')])) this.config(file);
    for (const objects of new Set([path.join(gitDir, 'objects'), ...commons.map((c) => path.join(c, 'objects'))])) this.alternates(objects);
    return commons[0];
  }

  /** A git dir git would take as one: HEAD, and objects and refs in its common dir. Otherwise git looks further up. */
  looksLikeGitDir(gitDir: string, commonDir: string): boolean {
    if (this.probe(path.join(gitDir, 'HEAD')) !== 'file' || this.probe(path.join(commonDir, 'objects')) !== 'dir' || this.probe(path.join(commonDir, 'refs')) !== 'dir') return false;
    return isValidHeadContent(this.fs.read(path.join(gitDir, 'HEAD'))?.text ?? '');
  }
}

/**
 * A folder above the git dir that was found: should git not take that one as a git dir, for a reason this reading
 * missed, it goes on up to one of these, so none of them may name another machine either.
 */
function checkAbove(checker: Checker, dir: string): void {
  const dotGit = path.join(dir, '.git');
  const kind = checker.fs.kind(dotGit);
  if (kind === 'dir') {
    checker.gitDir(dotGit);
  } else if (kind === 'file') {
    const pointer = parseGitdirFile(checker.fs.read(dotGit)?.text ?? '');
    if (!pointer) return;
    if (isUncPath(pointer)) throw new Refusal(`${dotGit} points git at a network share (${pointer})`, true);
    for (const gitDir of targets(dir, checker.realDir(dir), pointer)) checker.gitDir(gitDir);
  }
}

/**
 * What git would read in `cwd` before it reads anything, checked from the file system with no git running: the
 * folder's `.git` (a file naming the git dir, in a linked worktree or submodule), the git dir's `commondir`, the
 * config files of both and every file they include, and the alternates. Any of them naming a network share is a
 * refusal: git there would contact that server and, on Windows, hand it the user's credentials, and a repository
 * shipped in a zip can hold any of them. So is any of them being a link to a share (followed with `lstat` and
 * `readlink`, never blind), or anything the check cannot read or does not understand the way git does. Looked for from
 * `cwd` up, as git does: a `.git` folder that is not a git dir is checked and passed, the first that is (or a `.git`
 * file) ends the walk. `trustRoot` is the workspace folder the user opened (default `cwd`): it and its parents are
 * taken as they are, a workspace that is itself on a share being the user's choice; a submodule folder is not.
 */
export function checkGitDir(cwd: string, trustRoot: string = cwd): GitDirCheck {
  const checker = new Checker(trustRoot);
  const done = (refusal: string | null, gitDir: string | null = null, commonDir: string | null = null, workTree: string | null = null, network = true): GitDirCheck => ({
    refusal,
    refusalReason: refusal ? (network ? 'network-gitdir' : 'git-config-unreadable') : null,
    files: checker.files,
    gitDir,
    commonDir,
    workTree,
  });
  const start = path.resolve(cwd);
  if (isUncPath(start)) return done(null);
  let found: [string, string, string] | undefined;
  try {
    for (let dir = start; ; dir = path.dirname(dir)) {
      if (found) {
        // Above the git dir found: only a network path counts, a folder git never reads may be in any state.
        try {
          checkAbove(checker, dir);
        } catch (err) {
          if (!(err instanceof Refusal) || err.network) throw err;
        }
        if (path.dirname(dir) === dir) return done(null, ...found);
        continue;
      }
      const dotGit = path.join(dir, '.git');
      checker.note(dotGit);
      const kind = checker.fs.kind(dotGit);
      if (kind === 'file') {
        const text = checker.fs.read(dotGit)?.text ?? '';
        const pointer = parseGitdirFile(text);
        // Git stops with "invalid gitfile format" and reads nothing.
        if (!pointer) return done(null);
        if (isUncPath(pointer)) return done(`${dotGit} points git at a network share (${pointer})`);
        const candidates = targets(dir, checker.realDir(dir), pointer);
        const commonDirs = candidates.map((gitDir) => checker.gitDir(gitDir));
        found = [candidates[0], commonDirs[0], dir];
      } else if (kind === 'dir') {
        const commonDir = checker.gitDir(dotGit);
        if (checker.looksLikeGitDir(dotGit, commonDir)) found = [dotGit, commonDir, dir];
      }
      if (path.dirname(dir) === dir) return found ? done(null, ...found) : done(null);
    }
  } catch (err) {
    if (err instanceof Refusal) return done(err.message, null, null, null, err.network);
    throw err;
  }
}

/** Why git must not run in `cwd` (`checkGitDir`), or null. */
export function networkGitDirRefusal(cwd: string, trustRoot?: string): string | null {
  return checkGitDir(cwd, trustRoot).refusal;
}

function refused(why: string, network: boolean): QuiverError {
  if (!network) return new QuiverError('REQUEST_FAILED', `The repository's git files could not be checked (${why}), so Quiver runs no git command here.`, { reason: 'git-config-unreadable' });
  return new QuiverError('NOT_SUPPORTED', `Git is not run in this folder: ${why}, and reading it would contact that server.`, { reason: 'network-gitdir' });
}

/** `checkGitDir` that throws its refusal (details.reason "network-gitdir", or "git-config-unreadable" for a file it could not read or understand). */
export function assertLocalGitDir(cwd: string, trustRoot?: string): GitDirCheck {
  const check = checkGitDir(cwd, trustRoot);
  if (check.refusal) throw refused(check.refusal, check.refusalReason === 'network-gitdir');
  return check;
}

/**
 * What a path in a repository is, found the way `checkGitDir` looks (`lstat` and `readlink`, a link to a share
 * refused, details.reason "network-gitdir"), for a caller that must know whether a file is there without opening it.
 */
export function localPathKind(file: string, trustRoot: string): 'missing' | 'file' | 'dir' | 'other' {
  try {
    return new LocalFs(trustRoot).kind(file);
  } catch (err) {
    if (err instanceof Refusal) throw refused(err.message, err.network);
    throw err;
  }
}

/**
 * A stamp of a file that changes when the file, or any link on the way to it, changes; "none" when it is not there.
 * Never follows a link to a share: such a path, or one that cannot be read, gets a stamp that matches nothing.
 */
export function localFileStamp(file: string, trustRoot: string): string {
  try {
    const links: string[] = [];
    const found = new LocalFs(trustRoot).resolve(file, links);
    if (!found) return links.length ? `none|${links.join('|')}` : 'none';
    return `${found.st.mtimeMs}:${found.st.ctimeMs}:${found.st.size}|${links.join('|')}`;
  } catch {
    return `refused:${Date.now()}:${Math.random()}`;
  }
}

/**
 * Async counterpart of `LocalFs` for reading a folder's local git config without blocking the event loop or starting
 * git: follows links one component at a time with `lstat` and `readlink`, refusing any link to a network share.
 */
class AsyncLocalFs {
  private readonly trusted: string[] = [];
  private readonly dirs = new Map<string, string>();

  constructor(trustRoot: string) {
    for (let dir = path.resolve(trustRoot); ; dir = path.dirname(dir)) {
      this.trusted.push(dir);
      if (path.dirname(dir) === dir) break;
    }
  }

  private isTrusted(dir: string): boolean {
    return this.trusted.some((t) => sameName(t, dir));
  }

  private start(p: string): { cur: string; rest: string[] } {
    for (const t of this.trusted) {
      if (sameName(p, t)) return { cur: t, rest: [] };
      const prefix = t.endsWith(path.sep) ? t : t + path.sep;
      if (p.length > prefix.length && sameName(p.slice(0, prefix.length), prefix)) return { cur: t, rest: p.slice(prefix.length).split(path.sep).filter(Boolean) };
    }
    const root = path.parse(p).root;
    if (!root || isUncPath(root)) throw new Refusal(`${p} is on a network share`);
    return { cur: root, rest: p.slice(root.length).split(path.sep).filter(Boolean) };
  }

  async resolve(file: string): Promise<{ real: string; st: Stats } | null> {
    let hops = 0;
    let { cur, rest } = this.start(path.resolve(file));
    let st: Stats | null = null;
    while (rest.length) {
      const name = rest.shift()!;
      const next = path.join(cur, name);
      const known = rest.length ? this.dirs.get(next) : undefined;
      if (known) {
        cur = known;
        continue;
      }
      if (this.isTrusted(next)) {
        cur = next;
        st = null;
        continue;
      }
      try {
        st = await fsp.lstat(next);
      } catch (err) {
        if (isMissing(err)) return null;
        throw unreadable(`${next} could not be read (${(err as Error).message})`);
      }
      if (st.isSymbolicLink()) {
        if (++hops > MAX_LINK_HOPS) throw new Refusal(`${file} goes through more than ${MAX_LINK_HOPS} links`);
        let target: string;
        try {
          target = await fsp.readlink(next);
        } catch (err) {
          throw unreadable(`the link ${next} could not be read (${(err as Error).message})`);
        }
        if (isUncPath(target) || /^\\(?:\\\?|\?\?)\\UNC\\/i.test(target)) throw new Refusal(`${next} links to a network share (${target})`);
        const restart = this.start(path.resolve(cur, target));
        cur = restart.cur;
        rest = [...restart.rest, ...rest];
        st = null;
        continue;
      }
      if (rest.length) {
        if (!st.isDirectory()) return null;
        this.dirs.set(next, next);
      }
      cur = next;
    }
    if (!st) {
      try {
        st = await fsp.lstat(cur);
      } catch (err) {
        if (isMissing(err)) return null;
        throw unreadable(`${cur} could not be read (${(err as Error).message})`);
      }
    }
    return { real: cur, st };
  }

  async kind(file: string): Promise<'missing' | 'file' | 'dir' | 'other'> {
    const found = await this.resolve(file);
    if (!found) return 'missing';
    return found.st.isFile() ? 'file' : found.st.isDirectory() ? 'dir' : 'other';
  }

  async read(file: string): Promise<{ text: string; real: string } | null> {
    const found = await this.resolve(file);
    if (!found) return null;
    if (!found.st.isFile()) throw unreadable(`${file} is not a file`);
    let bytes: Buffer;
    try {
      bytes = await fsp.readFile(found.real);
    } catch (err) {
      if (isMissing(err)) return null;
      throw unreadable(`${file} could not be read (${(err as Error).message})`);
    }
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), real: found.real };
    } catch {
      throw unreadable(`${file} is not UTF-8 text`);
    }
  }
}

async function resolveCommonDir(fsWalk: AsyncLocalFs, gitDir: string): Promise<string | null> {
  const got = await fsWalk.read(path.join(gitDir, 'commondir'));
  const common = got?.text.replace(/[\r\n]+$/, '');
  if (!common) return gitDir;
  if (isUncPath(common) || isUncPath(common.trim()) || common !== common.trim()) return null;
  return path.resolve(path.dirname(got!.real), common);
}

async function looksLikeLocalGitDir(fsWalk: AsyncLocalFs, gitDir: string, commonDir: string): Promise<boolean> {
  const [head, objects, refs] = await Promise.all([fsWalk.read(path.join(gitDir, 'HEAD')), fsWalk.kind(path.join(commonDir, 'objects')), fsWalk.kind(path.join(commonDir, 'refs'))]);
  return Boolean(head && isValidHeadContent(head.text) && objects === 'dir' && refs === 'dir');
}

/**
 * The repositories named by a folder's local git remotes (`reposOfConfigEntries`), read straight from its `.git/config`
 * (or the common dir's `config` for a linked worktree) without starting git or following includes. Never follows a
 * link, gitdir or commondir to a network share, and returns `[]` outside a repository or on any unreadable file.
 */
export async function readLocalRemoteRepos(cwd: string): Promise<string[]> {
  try {
    const start = path.resolve(cwd);
    const stat = await fsp.stat(start).catch(() => null);
    if (!stat?.isDirectory()) return [];
    const fsWalk = new AsyncLocalFs(start);
    for (let dir = start; ; dir = path.dirname(dir)) {
      const dotGit = path.join(dir, '.git');
      const kind = await fsWalk.kind(dotGit);
      let commonDir: string | null = null;
      if (kind === 'file') {
        const got = await fsWalk.read(dotGit);
        const pointer = parseGitdirFile(got?.text ?? '');
        if (!pointer || isUncPath(pointer)) return [];
        const gitDir = path.resolve(path.dirname(got!.real), pointer);
        commonDir = await resolveCommonDir(fsWalk, gitDir);
        if (!commonDir) return [];
      } else if (kind === 'dir') {
        const resolved = await fsWalk.resolve(dotGit);
        if (!resolved) return [];
        const candidate = await resolveCommonDir(fsWalk, resolved.real);
        if (!candidate) return [];
        if (await looksLikeLocalGitDir(fsWalk, resolved.real, candidate)) commonDir = candidate;
      }
      if (commonDir) {
        const cfg = await fsWalk.read(path.join(commonDir, 'config'));
        return cfg ? reposOfConfigEntries(parseGitConfigText(cfg.text)) : [];
      }
      if (path.dirname(dir) === dir) return [];
    }
  } catch {
    return [];
  }
}
