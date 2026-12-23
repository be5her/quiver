import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitStatus, repositoryAbove } from './files';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, stdio: 'ignore', windowsHide: true });
const foldsCase = process.platform === 'win32' || process.platform === 'darwin';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'quiver-env-git-'));
  git(root, 'init', '-q');
  await writeFile(path.join(root, '.gitignore'), '*.env\n.env\n');
  await writeFile(path.join(root, 'prod.env'), 'A=1\n');
  await writeFile(path.join(root, '.env'), 'A=1\n');
  await writeFile(path.join(root, '.env.x'), 'A=1\n');
  git(root, 'add', '-f', 'prod.env');
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('gitStatus', () => {
  it('tells tracked, ignored and neither apart, and is null outside a repository', async () => {
    const status = await gitStatus(root, ['prod.env', '.env', '.env.x']);
    expect(Object.fromEntries(status!)).toEqual({ 'prod.env': { tracked: true, ignored: true }, '.env': { tracked: false, ignored: true }, '.env.x': { tracked: false, ignored: false } });
    const plain = await mkdtemp(path.join(os.tmpdir(), 'quiver-env-plain-'));
    try {
      if ((await repositoryAbove(plain)) === null) expect(await gitStatus(plain, ['.env'])).toBeNull();
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it.skipIf(!foldsCase)('knows a tracked file by another spelling, also when it is gone from the disk', async () => {
    await rm(path.join(root, 'prod.env'));
    expect((await gitStatus(root, ['Prod.ENV']))?.get('Prod.ENV')?.tracked).toBe(true);
  });

  it('takes a file name as it is, not as a pattern', async () => {
    expect((await gitStatus(root, ['[p]rod.env']))?.get('[p]rod.env')?.tracked).toBe(false);
  });

  it('is null, not "not tracked", when git cannot read the index', async () => {
    await writeFile(path.join(root, '.git', 'index'), 'broken');
    expect(await gitStatus(root, ['prod.env'])).toBeNull();
  });

  it('asks a nested repository about its own files, and still knows the others', async () => {
    const inner = path.join(root, 'libs', 'inner');
    await mkdir(path.join(inner, 'sub'), { recursive: true });
    git(inner, 'init', '-q');
    await writeFile(path.join(inner, 'sub', '.env.y'), 'A=1\n');
    git(inner, 'add', '.');
    git(inner, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
    // Registered as a submodule: git refuses to say anything about paths inside it from the outside.
    git(root, 'add', 'libs/inner');
    const status = await gitStatus(root, ['prod.env', 'libs/inner/sub/.env.y']);
    expect(status?.get('prod.env')).toEqual({ tracked: true, ignored: true });
    expect(status?.get('libs/inner/sub/.env.y')).toEqual({ tracked: true, ignored: false });
    expect(await repositoryAbove(path.join(inner, 'sub'))).toBe(inner);
  });
});
