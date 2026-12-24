import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { clearRunFolders, makeRunFolder, withTempFolder } from './smoke-folder.mjs';

describe('the temporary folder of a smoke run', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'quiver-smoke-folder-'));
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it('is removed with those of earlier runs, and nothing else is', async () => {
    const killed = makeRunFolder(base);
    mkdirSync(path.join(killed, 'repo', '.git'), { recursive: true });
    // Git writes its objects read-only.
    writeFileSync(path.join(killed, 'repo', '.git', 'object'), 'x', { mode: 0o444 });
    mkdirSync(path.join(base, 'quiver-something-else'));
    expect(existsSync(makeRunFolder(base))).toBe(true);
    await clearRunFolders(base);
    expect(readdirSync(base)).toEqual(['quiver-something-else']);
  });

  it('does not keep a run waiting for a program that still runs deep inside one', async () => {
    const deep = path.join(makeRunFolder(base), 'a', 'b', 'c');
    mkdirSync(deep, { recursive: true });
    const program = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: deep });
    await once(program.stdout, 'data');
    const started = Date.now();
    await clearRunFolders(base, 500);
    expect(Date.now() - started).toBeLessThan(5000);
    program.kill();
    await once(program, 'exit');
    await clearRunFolders(base);
    expect(readdirSync(base).filter((name) => name.startsWith('quiver-smoke-run-'))).toEqual([]);
  });

  it('is where a process started with it puts temporary files, however the names were spelled', () => {
    expect(withTempFolder({ Temp: 'a', TMP: 'b', PATH: 'p' }, 'f')).toEqual({ PATH: 'p', TEMP: 'f', TMP: 'f', TMPDIR: 'f' });
  });
});
