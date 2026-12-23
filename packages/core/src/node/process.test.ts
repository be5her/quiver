import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { envValue, killTree, mergeEnv, pathDirs, runToEnd, spawnTree, userExeSearchEnv, whichProgram, whichSync } from './process';

const node = process.execPath;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function until(predicate: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (predicate()) return true;
  return predicate();
}

describe('process helpers', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'quiver-process-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('runs a program to the end and collects its output and exit code', async () => {
    const out = await runToEnd(node, ['-e', 'process.stdout.write("hi"); process.stderr.write("err"); process.exit(3)']);
    expect(out).toMatchObject({ code: 3, signal: null, stdout: 'hi', stderr: 'err', timedOut: false, truncated: false });
    expect(out.error).toBeUndefined();
  });

  it('feeds input on stdin', async () => {
    const out = await runToEnd(node, ['-e', 'process.stdin.on("data", (d) => process.stdout.write(String(d).toUpperCase()))'], { input: 'abc' });
    expect(out.stdout).toBe('ABC');
  });

  it('survives a program that exits before reading its input', async () => {
    // The failed stdin write must not surface as an unhandled stream error; the exit code tells the story.
    const out = await runToEnd(node, ['-e', 'process.exit(2)'], { input: 'x'.repeat(4 * 1024 * 1024) });
    expect(out.code).toBe(2);
    expect(out.error).toBeUndefined();
  });

  it('reports a program that cannot start without throwing', async () => {
    const out = await runToEnd('quiver-no-such-program-xyz', []);
    expect(out.code).toBeNull();
    expect(out.error).toBeTruthy();
  });

  it('stops a program that runs too long and says so', async () => {
    // The budget leaves node room to start and print on a loaded machine; the test still ends well within its own timeout.
    const out = await runToEnd(node, ['-e', 'process.stdout.write("started"); setInterval(() => {}, 1000)'], { timeoutMs: 1500 });
    expect(out.timedOut).toBe(true);
    expect(out.stdout).toBe('started');
    // Killed, so no ordinary exit code: a signal on macOS and Linux, taskkill's exit code on Windows.
    expect(out.code === null || process.platform === 'win32').toBe(true);
    // Stopping a process tree on Windows (taskkill) takes seconds when the whole suite runs beside it.
  }, 20_000);

  it('stops a program whose output exceeds the limit and keeps what fits', async () => {
    const out = await runToEnd(node, ['-e', 'const line = "y".repeat(1024); setInterval(() => process.stdout.write(line), 1)'], { maxBytes: 10_000, timeoutMs: 10_000 });
    expect(out.truncated).toBe(true);
    expect(out.timedOut).toBe(false);
    expect(out.stdout.length).toBe(10_000);
  });

  it('does not leave half a character behind when the limit cuts a multi-byte sequence', async () => {
    // "é" is two bytes; an odd limit lands between them, and the tail is dropped rather than decoded as U+FFFD.
    const out = await runToEnd(node, ['-e', 'const line = "\\u00e9".repeat(512); setInterval(() => process.stdout.write(line), 1)'], { maxBytes: 2049, timeoutMs: 10_000 });
    expect(out.truncated).toBe(true);
    expect(out.stdout).not.toContain('�');
    expect(out.stdout).toBe('é'.repeat(1024));
  });

  it('kills a process tree, grandchildren included', async () => {
    // The child starts a grandchild and prints its pid; killing the tree must end both.
    const child = spawnTree(node, ['-e', 'const { spawn } = require("child_process"); const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); process.stdout.write(String(g.pid) + "\\n"); setInterval(() => {}, 1000)']);
    let printed = '';
    child.stdout?.on('data', (c: Buffer) => (printed += c.toString()));
    await until(() => printed.includes('\n'), 10_000);
    const grandchild = Number(printed.trim());
    expect(grandchild).toBeGreaterThan(0);
    expect(alive(grandchild)).toBe(true);
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    killTree(child);
    await exited;
    expect(await until(() => !alive(grandchild), 5000)).toBe(true);
    // A second call on an exited child is a no-op: the pid may belong to someone else by now.
    killTree(child);
  });

  it('finds programs on PATH by name, skips directories, accepts absolute paths', () => {
    const dir = path.join(tmp, 'bin');
    mkdirSync(dir);
    mkdirSync(path.join(dir, 'quiver-which-folder'));
    const windows = process.platform === 'win32';
    const file = path.join(dir, windows ? 'quiver-which-prog.CMD' : 'quiver-which-prog');
    writeFileSync(file, windows ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
    const env = { PATH: dir, PATHEXT: '.COM;.EXE;.CMD' };
    expect(whichSync('quiver-which-prog', env)).toBe(file);
    expect(whichSync(windows ? 'quiver-which-prog.CMD' : 'quiver-which-prog', env)).toBe(file);
    expect(whichSync('quiver-which-folder', env)).toBeNull();
    expect(whichSync('quiver-which-missing', env)).toBeNull();
    expect(whichSync(node)).toBe(node);
    expect(whichSync(path.join(tmp, 'no-such-file'))).toBeNull();
  });

  it('never finds a program through the current folder: relative PATH entries are skipped, relative names refused', () => {
    const windows = process.platform === 'win32';
    const name = windows ? 'quiver-which-cwd.exe' : 'quiver-which-cwd';
    const here = path.join(tmp, 'here');
    mkdirSync(path.join(here, 'bin'), { recursive: true });
    writeFileSync(path.join(here, name), '', { mode: 0o755 });
    writeFileSync(path.join(here, 'bin', name), '', { mode: 0o755 });
    const cwd = process.cwd();
    process.chdir(here);
    try {
      for (const PATH of ['.', `.${path.sep}`, 'bin', '', `.${path.delimiter}bin`]) {
        expect(whichSync('quiver-which-cwd', { PATH, PATHEXT: '.EXE' })).toBeNull();
        expect(whichProgram('quiver-which-cwd', { PATH, PATHEXT: '.EXE' })).toBeNull();
      }
      expect(whichSync(`.${path.sep}${name}`, { PATH: here })).toBeNull();
      expect(whichSync(`bin${path.sep}${name}`, { PATH: here })).toBeNull();
      const found = whichSync('quiver-which-cwd', { PATH: `.${path.delimiter}${path.join(here, 'bin')}`, PATHEXT: '.EXE' });
      expect(found?.toLowerCase()).toBe(path.join(here, 'bin', name).toLowerCase());
      expect(path.isAbsolute(found ?? '')).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });

  it.runIf(process.platform === 'win32')('takes quoted Windows PATH entries and prefers an .exe over an earlier .cmd', () => {
    const first = path.join(tmp, 'first dir');
    const second = path.join(tmp, 'second');
    mkdirSync(first);
    mkdirSync(second);
    writeFileSync(path.join(first, 'quiver-which-both.cmd'), '');
    writeFileSync(path.join(second, 'quiver-which-both.exe'), '');
    const env = { PATH: `"${first}";${second}`, PATHEXT: '.CMD;.EXE' };
    expect(whichSync('quiver-which-both', env)?.toLowerCase()).toBe(path.join(first, 'quiver-which-both.cmd').toLowerCase());
    expect(whichProgram('quiver-which-both', env)?.toLowerCase()).toBe(path.join(second, 'quiver-which-both.exe').toLowerCase());
    expect(whichProgram('quiver-which-both', { PATH: first, PATHEXT: '.CMD' })).toBeNull();
  });

  it('reads a Windows PATH: quoted entries may hold the separator, drive-relative and network entries are skipped', () => {
    expect(pathDirs('"C:\\a;b";C:\\c', 'win32')).toEqual(['C:\\a;b', 'C:\\c']);
    expect(pathDirs('\\bin;/bin;C:bin;\\\\server\\share\\bin;//server/share;"\\\\server\\x";.;;D:/ok', 'win32')).toEqual(['D:/ok']);
    expect(pathDirs('/usr/bin:bin::/opt/x', 'linux')).toEqual(['/usr/bin', '/opt/x']);
  });

  it.runIf(process.platform === 'win32')('takes only a fully qualified absolute name on Windows', () => {
    const drive = node.slice(0, 2);
    const rest = node.slice(2);
    expect(whichSync(node)).toBe(node);
    expect(whichSync(rest)).toBeNull();
    expect(whichSync(rest.replace(/\\/g, '/'))).toBeNull();
    expect(whichSync(`${drive}${rest.slice(1)}`)).toBeNull();
    expect(whichProgram(rest)).toBeNull();
  });

  it.runIf(process.platform === 'win32')('looks a name with an extension up as given, and only ever answers an .exe or .com', () => {
    const dir = path.join(tmp, 'ext');
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'quiver-ext.exe.CMD'), '');
    writeFileSync(path.join(dir, 'quiver-bat.cmd'), '');
    const env = { PATH: dir, PATHEXT: '.CMD;.EXE' };
    expect(whichSync('quiver-ext.exe', env)).toBeNull();
    expect(whichProgram('quiver-ext.exe', env)).toBeNull();
    expect(whichProgram('quiver-ext', env)).toBeNull();
    expect(whichProgram('quiver-bat.cmd', env)).toBeNull();
    writeFileSync(path.join(dir, 'quiver-ext.exe'), '');
    expect(whichProgram('quiver-ext.exe', env)?.toLowerCase()).toBe(path.join(dir, 'quiver-ext.exe').toLowerCase());
    expect(whichProgram('quiver-ext', env)?.toLowerCase()).toBe(path.join(dir, 'quiver-ext.exe').toLowerCase());
  });

  it.runIf(process.platform === 'win32')("keeps a shell command's own NoDefaultCurrentDirectoryInExePath", async () => {
    const saved = { a: process.env.NoDefaultCurrentDirectoryInExePath, b: process.env.QUIVER_SET_NO_CWD_EXE };
    process.env.NoDefaultCurrentDirectoryInExePath = '1';
    process.env.QUIVER_SET_NO_CWD_EXE = '1';
    try {
      const probe = ['-p', '"process.env.NoDefaultCurrentDirectoryInExePath"'];
      const quiverSet = await runToEnd(`"${node}"`, probe, { shell: true });
      const taskSet = await runToEnd(`"${node}"`, probe, { shell: true, env: { NoDefaultCurrentDirectoryInExePath: 'task' } });
      expect(quiverSet.stdout.trim()).toBe('undefined');
      expect(taskSet.stdout.trim()).toBe('task');
    } finally {
      for (const [key, value] of [['NoDefaultCurrentDirectoryInExePath', saved.a], ['QUIVER_SET_NO_CWD_EXE', saved.b]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("gives a shell back the user's own program search", () => {
    const env = { NoDefaultCurrentDirectoryInExePath: '1', QUIVER_SET_NO_CWD_EXE: '1', A: 'b' };
    expect(userExeSearchEnv(env)).toEqual({ A: 'b' });
    expect(userExeSearchEnv({ NoDefaultCurrentDirectoryInExePath: '1' })).toEqual({ NoDefaultCurrentDirectoryInExePath: '1' });
  });
});

describe('environments', () => {
  const windows = process.platform === 'win32';

  it('merge without two spellings of one variable on Windows, the later one winning', () => {
    const merged = mergeEnv<NodeJS.ProcessEnv>({ Path: 'a', KEEP: '1' }, { PATH: 'b' }, { x: '1', X: '2' });
    expect(merged).toEqual(windows ? { KEEP: '1', PATH: 'b', X: '2' } : { Path: 'a', KEEP: '1', PATH: 'b', x: '1', X: '2' });
  });

  it('are read whatever case a name was set in on Windows', () => {
    expect(envValue({ PythonPath: 'a' }, 'PYTHONPATH')).toBe(windows ? 'a' : undefined);
    expect(envValue({ PYTHONPATH: '' }, 'PYTHONPATH')).toBe('');
  });
});
