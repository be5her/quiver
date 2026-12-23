import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { isUncPath } from '../git-config';

export interface SpawnTreeOptions {
  cwd?: string;
  /** Added to the inherited environment. */
  env?: Record<string, string>;
  /** Default: stdin closed so nothing blocks on a prompt, stdout and stderr piped. */
  stdio?: StdioOptions;
  /** Run through the platform shell, for user-written command lines such as `npm run dev`. */
  shell?: boolean;
}

/**
 * Spawn a process that can later be stopped as a whole with `killTree`: on macOS and Linux it leads
 * its own process group, on Windows taskkill walks the tree by parent process id.
 */
export function spawnTree(program: string, args: readonly string[], options: SpawnTreeOptions = {}): ChildProcess {
  // A user-written command line runs in the shell as it would in the user's terminal, so cmd.exe finds a script in
  // the task's folder (`gradlew build`) unless the user's own environment says otherwise, or the task's own env does.
  const base = options.shell ? userExeSearchEnv(process.env) : process.env;
  const env = options.env ? mergeEnv<NodeJS.ProcessEnv>(base, options.env) : base;
  return spawn(program, [...args], {
    cwd: options.cwd,
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: options.shell ?? false,
    detached: process.platform !== 'win32',
    env,
  });
}

/** Windows: when set, cmd.exe (and the program search of Node's spawn) does not look in the current folder first. */
const NO_CWD_EXE = 'NoDefaultCurrentDirectoryInExePath';
/** Marks NO_CWD_EXE as Quiver's own, so a Quiver started by this one (a relaunch) knows the user did not set it. */
const NO_CWD_EXE_BY_QUIVER = 'QUIVER_SET_NO_CWD_EXE';

/**
 * At startup on Windows: no program Quiver starts by a bare name is looked for in the current folder first, which for
 * a process started in a workspace is a folder whoever wrote the repository controls (a committed `git.exe`).
 */
export function hardenProgramSearch(env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform !== 'win32' || env[NO_CWD_EXE] !== undefined) return;
  env[NO_CWD_EXE] = '1';
  env[NO_CWD_EXE_BY_QUIVER] = '1';
}

/** The environment as the user had it before `hardenProgramSearch`, for a shell that runs a user-written command line. */
export function userExeSearchEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env[NO_CWD_EXE_BY_QUIVER] === undefined) return env;
  return withoutNames(env, [NO_CWD_EXE, NO_CWD_EXE_BY_QUIVER]);
}

/**
 * A copy of `env` without these variables. Windows names are case-insensitive, and a copy of `process.env` keeps each
 * as it was inherited (`NODEFAULTCURRENTDIRECTORYINEXEPATH`), so there they are matched without case.
 */
function withoutNames(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const fold = (name: string) => (process.platform === 'win32' ? name.toLowerCase() : name);
  const drop = new Set(names.map(fold));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !drop.has(fold(name))));
}

/** Whether two names are the same variable to this system: Windows does not tell `Path` from `PATH`. */
function sameEnvName(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** A variable's value, whatever case its name was set in on Windows: a copy of `process.env` is an ordinary object. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name] ?? Object.entries(env).find(([key, value]) => value !== undefined && sameEnvName(key, name))?.[1];
}

/** Environments one over another, the later one winning, without two spellings of one variable on Windows (which would pass on only one of them, not always the last). */
export function mergeEnv<T extends NodeJS.ProcessEnv>(...layers: T[]): T {
  return layers.reduce<NodeJS.ProcessEnv>((under, over) => {
    const names = Object.keys(over);
    // Also two spellings within one layer: the last one stays.
    const own = Object.entries(over).filter(([name], i) => !names.slice(i + 1).some((later) => sameEnvName(name, later)));
    return { ...withoutNames(under, names), ...Object.fromEntries(own) };
  }, {}) as T;
}

/** Stop a process spawned with `spawnTree` and everything it started. Nothing happens once it has exited, so a pid reused by another process is never signalled. */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    try {
      const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => child.kill());
      killer.on('exit', (code) => {
        if (code !== 0) child.kill();
      });
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    child.kill(signal);
  }
}

export function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Windows: a fully qualified local path (`C:\x`). `\x` and `/x` are absolute to Node but mean "on the current drive". */
function isQualifiedWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p);
}

/**
 * The full path of a program found on PATH, or null. On Windows a name without one of the PATHEXT extensions is tried
 * with each of them first, then as given; a name that has one (`git.exe`) is tried only as given. On macOS and Linux
 * the usual install spots a GUI app launched from the Dock does not have on its PATH (`/usr/local/bin`, Homebrew,
 * `~/.local/bin`) are searched too. Directories never match.
 *
 * Never a path relative to the current folder: a PATH entry that is not absolute (`.`, `bin`, an empty one, on Windows
 * `\bin`) or on a network share is skipped, and a relative name with a folder in it (`./git`, `bin\git`) is refused,
 * since for a process started in a workspace the current folder belongs to whoever wrote the repository. On Windows an
 * absolute name must be fully qualified (`C:\x\git.exe`): `\git.exe` follows the current drive, and a share is not
 * looked at.
 */
export function whichSync(program: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!program) return null;
  const windows = process.platform === 'win32';
  if (path.isAbsolute(program) || (windows && /^[a-z]:/i.test(program))) {
    if (windows && !isQualifiedWindowsPath(program)) return null;
    return isFile(program) ? program : null;
  }
  if (/[\\/]/.test(program)) return null;
  const dirs = pathDirs(env.PATH ?? env.Path ?? '');
  if (!windows) {
    for (const extra of ['/usr/local/bin', '/opt/homebrew/bin', path.join(os.homedir(), '.local', 'bin')]) if (!dirs.includes(extra)) dirs.push(extra);
  }
  const pathExt = (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  const given = path.extname(program).toLowerCase();
  const exts = windows && !pathExt.some((ext) => ext.toLowerCase() === given) ? [...pathExt, ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, program + ext);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * The folders of a PATH value a program may be taken from: absolute ones only, and on Windows fully qualified and not
 * on a network share. Windows allows an entry in double quotes (`"C:\a;b"`), which may hold the separator.
 */
export function pathDirs(value: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return value.split(':').filter((dir) => dir && path.posix.isAbsolute(dir));
  const entries: string[] = [];
  let current = '';
  let quoted = false;
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ';' && !quoted) {
      entries.push(current);
      current = '';
    } else current += ch;
  }
  entries.push(current);
  return entries.map((dir) => dir.trim()).filter((dir) => isQualifiedWindowsPath(dir) && !isUncPath(dir));
}

/** What Windows starts without a shell; a batch file (`.cmd`, `.bat`) would take one. */
const SPAWNABLE = /\.(?:exe|com)$/i;

/**
 * A program on PATH that can be spawned without a shell (`whichSync` otherwise). On Windows whichSync tries PATHEXT
 * folder by folder, so a `git.cmd` shim in an earlier folder would win over `git.exe` and then fail to start (EINVAL);
 * `.exe` and `.com` are looked for in every folder first, and only an `.exe` or `.com` is ever the answer.
 */
export function whichProgram(program: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== 'win32') return whichSync(program, env);
  const names = SPAWNABLE.test(program) ? [program] : [program + '.exe', program + '.com'];
  for (const name of names) {
    const found = whichSync(name, env);
    if (found && SPAWNABLE.test(found)) return found;
  }
  return null;
}

export interface RunToEndOptions extends SpawnTreeOptions {
  /** Written to stdin, which is then closed. Without it stdin is closed from the start. */
  input?: string;
  /** Stop the process tree when it runs longer than this; the result then has `timedOut`. */
  timeoutMs?: number;
  /** Stop the process tree once stdout and stderr together exceed this many bytes; the result then has `truncated` and holds what arrived before. */
  maxBytes?: number;
}

export interface RunToEndResult {
  /** The exit code; null when the process was killed or could not start. */
  code: number | null;
  /** The signal that ended it, when one did. */
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Killed by `timeoutMs`. */
  timedOut: boolean;
  /** Killed by `maxBytes`; the output is what arrived before the limit. */
  truncated: boolean;
  /** Why it could not start, when it could not. */
  error?: string;
}

/**
 * Run a program to completion and collect its output. Never throws and never rejects: a non-zero exit is reported in
 * `code`, a program that could not start in `error`. The input, when any, is written without waiting for the program
 * to read it; a program that exits first just leaves it unread.
 */
export function runToEnd(program: string, args: readonly string[], options: RunToEndOptions = {}): Promise<RunToEndResult> {
  return new Promise((resolve) => {
    const { input, timeoutMs, maxBytes, ...spawnOptions } = options;
    let child: ChildProcess;
    try {
      child = spawnTree(program, args, { ...spawnOptions, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false, error: (err as Error).message });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let timedOut = false;
    let truncated = false;
    let failed: string | undefined;
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      if (truncated) return;
      bytes += chunk.length;
      if (maxBytes !== undefined && bytes > maxBytes) {
        truncated = true;
        into.push(chunk.subarray(0, Math.max(0, chunk.length - (bytes - maxBytes))));
        killTree(child);
        return;
      }
      into.push(chunk);
    };
    child.stdout?.on('data', collect(out));
    child.stderr?.on('data', collect(err));
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, timeoutMs)
      : undefined;
    // A child that could not start has no pid. An `error` after it started (a `kill` that failed, say) is not a start
    // failure: the exit code and `timedOut` tell what happened.
    child.on('error', (e) => {
      if (child.pid === undefined) failed = e.message;
    });
    // The byte cap can fall inside a multi-byte character; the decoder holds such a tail back instead of printing U+FFFD.
    const text = (chunks: Buffer[]) => (truncated ? new StringDecoder('utf8').write(Buffer.concat(chunks)) : Buffer.concat(chunks).toString('utf8'));
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code: failed ? null : code, signal, stdout: text(out), stderr: text(err), timedOut, truncated, error: failed });
    });
    if (input !== undefined && child.stdin) {
      // A program that exits before reading its input makes the write fail (EPIPE, or EOF on Windows). That is not an
      // error of ours: the exit code says what happened, and an unhandled stream error would take the whole process down.
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}
