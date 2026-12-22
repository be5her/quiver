import { spawn, type ChildProcess } from 'node:child_process';
import { statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { QuiverError, tokenizeShell, tshSettingToArgv } from '@quiver/core';
import { killTree, whichProgram } from '@quiver/core/node';

/** Stopping a `tree: true` run and everything it started is the shared helper; re-exported for the callers here. */
export { killTree };

export interface TshCommand {
  /** Program plus fixed leading arguments, e.g. `['C:\\...\\tsh.exe']` or `['node', 'fake-tsh.cjs']`. */
  argv: string[];
  source: 'settings' | 'path' | 'connect';
}

export interface TshRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  timeoutMs?: number;
  /** Called per line as output arrives; used to show login progress. */
  onLine?(line: string, stream: 'stdout' | 'stderr'): void;
  /** Extra environment for this run, e.g. a private KUBECONFIG. */
  env?: Record<string, string>;
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Where Teleport Connect installs its private copy of tsh. */
export function teleportConnectCandidates(): string[] {
  switch (process.platform) {
    case 'win32':
      return [
        path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Teleport Connect', 'resources', 'bin', 'tsh.exe'),
        path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Teleport Connect', 'resources', 'bin', 'tsh.exe'),
      ];
    case 'darwin':
      return [
        '/Applications/Teleport Connect.app/Contents/MacOS/tsh.app/Contents/MacOS/tsh',
        path.join(os.homedir(), 'Applications', 'Teleport Connect.app', 'Contents', 'MacOS', 'tsh.app', 'Contents', 'MacOS', 'tsh'),
      ];
    default:
      return ['/opt/Teleport Connect/resources/bin/tsh', '/usr/local/lib/teleport-connect/resources/bin/tsh'];
  }
}

/**
 * Resolve tsh: an explicit setting wins (a path, or a wrapper command line), then PATH (plus the usual spots a
 * GUI app launched from the dock does not see, which `whichSync` searches), then the copy bundled with Teleport Connect.
 */
export function resolveTsh(setting: string): TshCommand | null {
  const fromSetting = tshSettingToArgv(setting, (file) => path.isAbsolute(file) && isFile(file), tokenizeShell);
  if (fromSetting) {
    // A bare program name (`node fake-tsh.cjs`) is looked up on PATH, never in the current folder; a relative path
    // with a folder in it means nothing to a process that runs wherever it was started, and finds nothing.
    const [program, ...rest] = fromSetting;
    const resolved = whichProgram(program);
    return resolved ? { argv: [resolved, ...rest], source: 'settings' } : null;
  }
  const onPath = whichProgram('tsh');
  if (onPath) return { argv: [onPath], source: 'path' };
  const bundled = teleportConnectCandidates().find(isFile);
  if (bundled) return { argv: [bundled], source: 'connect' };
  return null;
}

export function tshNotFound(): QuiverError {
  return new QuiverError('NOT_FOUND', 'tsh was not found. Install Teleport Connect, add tsh to PATH, or set its path in Settings > Teleport.');
}

export interface SpawnOptions {
  /** Extra environment for this run, e.g. a private KUBECONFIG. */
  env?: Record<string, string>;
  /** Make the run stoppable as a whole with killTree: on macOS and Linux it leads its own process group. */
  tree?: boolean;
}

/** Spawn tsh with tokenized arguments and no shell. stdin is closed so nothing can block on a prompt. */
export function spawnTsh(tsh: TshCommand, args: string[], options: SpawnOptions = {}): ChildProcess {
  const [program, ...fixed] = tsh.argv;
  return spawn(program, [...fixed, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: Boolean(options.tree) && process.platform !== 'win32',
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });
}


/** Pipe a stream's chunks into whole lines. */
export function lineSplitter(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  let rest = '';
  return (chunk) => {
    rest += chunk.toString();
    const lines = rest.split(/\r?\n/);
    rest = lines.pop() ?? '';
    for (const line of lines) onLine(line);
  };
}

/** Run tsh to completion and collect its output. */
export function runTsh(tsh: TshCommand, args: string[], options: RunOptions = {}): Promise<TshRun> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnTsh(tsh, args, { env: options.env });
    } catch (err) {
      reject(new QuiverError('REQUEST_FAILED', `Could not start tsh: ${(err as Error).message}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new QuiverError('REQUEST_FAILED', `tsh ${args.slice(0, 2).join(' ')} did not finish within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    const outLines = lineSplitter((line) => options.onLine?.(line, 'stdout'));
    const errLines = lineSplitter((line) => options.onLine?.(line, 'stderr'));
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      outLines(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      errLines(chunk);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new QuiverError('REQUEST_FAILED', `Could not start tsh (${tsh.argv[0]}): ${err.message}`));
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

/** The interesting part of tsh's stderr: the last non-empty line without the `ERROR:` prefix. */
export function tshErrorMessage(run: Pick<TshRun, 'stderr' | 'stdout' | 'code'>): string {
  const lines = `${run.stderr}\n${run.stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines.findLast((l) => /error/i.test(l)) ?? lines[lines.length - 1];
  return (last ?? `tsh exited with code ${run.code ?? 'null'}`).replace(/^ERROR:\s*/i, '');
}
