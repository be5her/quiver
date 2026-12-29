import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandContext } from '@quiver/core';
import { linkCommands, type GitRepoFolders } from './commands-link';
import * as local from './local';

// Which project a link is for, with folders on drives that do not answer: they hold nothing up, and are named rather
// than taken for folders without the repository.

const { driveOf, remoteRepos } = await vi.importActual<typeof local>('./local');
vi.mock('./local', async (original) => ({ ...(await original<typeof local>()), remoteRepos: vi.fn() }));

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const never = new Promise<never>(() => {});

describe('driveOf', () => {
  it('tells drives and servers apart, and gives null for the one the home folder is on', () => {
    const win = (folder: string) => driveOf(folder, 'C:\\Users\\me', path.win32);
    expect([win('c:\\code\\a'), win('D:\\a\\b'), win('\\\\NAS\\one\\a'), win('//nas/two/b'), win('\\\\wsl$\\Ubuntu\\home'), win('\\\\?\\UNC\\nas\\one\\a')]).toEqual([null, 'd:\\', 'nas', 'nas', 'wsl$', 'nas']);
    const posix = (folder: string) => driveOf(folder, '/home/me', path.posix);
    expect([posix('/home/me/a'), posix('/mnt/nas/a/b'), posix('/mnt/nas/c'), posix('/'), posix('/media/me/ssd/a'), posix('/run/media/me/ssd/a')]).toEqual([null, '/mnt/nas', '/mnt/nas', '/', '/media/me/ssd', '/run/media/me/ssd']);
  });
});

describe('remoteRepos', () => {
  // Of a server no test has: nothing is asked for it, the reads are given.
  const on = (server: string, folder: string) => (process.platform === 'win32' ? `\\\\${server}\\share\\${folder}` : `/${server}/share/${folder}`);

  it('asks a drive that does not answer for one folder at a time, says it did not answer, and reads the others meanwhile', async () => {
    const asked: string[] = [];
    let wake = () => {};
    const asleep = new Promise<void>((resolve) => (wake = resolve));
    const read = async (folder: string) => {
      asked.push(folder);
      if (folder.includes('dead')) await asleep;
      return [folder];
    };
    const dead = ['a', 'b', 'c', 'd', 'e'].map((f) => remoteRepos(on('dead', f), read, 100));
    expect(await remoteRepos(on('alive', 'x'), read, 100)).toEqual([on('alive', 'x')]);
    expect(await Promise.all(dead)).toEqual([null, null, null, null, null]);
    expect(asked).toEqual([on('dead', 'a'), on('alive', 'x')]);
    // Once it answers, those nobody waits for any more are skipped, and a new one is read.
    wake();
    expect(await remoteRepos(on('dead', 'f'), read, 1000)).toEqual([on('dead', 'f')]);
    expect(asked).toEqual([on('dead', 'a'), on('alive', 'x'), on('dead', 'f')]);
  });

  it('gets through every folder of a slow drive, however long all of them take', async () => {
    const read = async (folder: string) => (await pause(60), [folder]);
    const folders = Array.from({ length: 8 }, (_, i) => on('slow', String(i)));
    expect(await Promise.all(folders.map((f) => remoteRepos(f, read, 250)))).toEqual(folders.map((f) => [f]));
  });

  it('does not take a drive that fails for a folder without remotes', async () => {
    expect(await remoteRepos(on('down', 'a'), async () => null, 100)).toBeNull();
    expect(await remoteRepos(on('down', 'b'), () => Promise.reject(new Error('EIO')), 100)).toBeNull();
  });
});

describe('git.repo', () => {
  const command = (id: string) => linkCommands.find((c) => c.id === id)!;
  const folder = (name: string) => ({ id: name, name, path: `/${name}` });
  const ctx = (open: string[], recent: string[]) =>
    ({
      workspace: folder(open[0] ?? 'none'),
      host: { workspaces: { list: () => open.map(folder) }, config: { get: () => ({ recentWorkspaces: recent.map(folder) }) } },
    }) as unknown as CommandContext;
  const answers = (by: Record<string, string[] | null | Promise<never>>) => {
    const asked: string[] = [];
    vi.mocked(local.remoteRepos).mockImplementation(async (cwd) => (asked.push(cwd.slice(1)), by[cwd.slice(1)] ?? null));
    return asked;
  };
  const find = (c: CommandContext, prefer: string | null = null) => command('git.repo.find').handler({ repo: 'h/O/r', prefer }, c) as Promise<GitRepoFolders>;
  const names = (f: GitRepoFolders) => [f.open.map((w) => w.name), f.recent.map((r) => r.name), f.unanswered];
  afterEach(() => vi.mocked(local.remoteRepos).mockReset());

  it('gives the workspace on screen, else another open one, else a recent folder, and looks no further than it has to', async () => {
    let asked = answers({ a: ['h/o/r'], b: ['h/o/r'], c: ['h/o/r'] });
    expect(names(await find(ctx(['a', 'b'], ['c']), 'b'))).toEqual([['b'], [], []]);
    expect(asked).toEqual(['b']);
    asked = answers({ a: ['h/o/r'], b: [], c: ['h/o/r'] });
    expect(names(await find(ctx(['a', 'b'], ['c']), 'b'))).toEqual([['a'], [], []]);
    expect(asked).toEqual(['b', 'a']);
    answers({ a: [], b: [], c: ['h/o/r'] });
    expect(names(await find(ctx(['a', 'b'], ['c']), 'b'))).toEqual([[], ['c'], []]);
  });

  it('finds the project behind folders that never answer', async () => {
    answers({ a: never, b: never, c: never, d: ['h/o/r'] });
    const started = Date.now();
    expect(names(await find(ctx(['a', 'b'], ['c', 'd']), 'a'))).toEqual([[], ['d'], []]);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('names the folders that did not answer when none has it, and fails for Copy link instead of saying there is no remote', async () => {
    answers({ a: [], b: null, c: null });
    const found = await find(ctx(['a', 'b'], ['c']), 'a');
    expect([found.open, found.recent, found.unanswered]).toEqual([[], [], ['/b', '/c']]);
    await expect(command('git.repo.get').handler({}, ctx(['b'], []))).rejects.toThrow('could not be reached');
    await pause(0);
    answers({ a: [] });
    expect(await command('git.repo.get').handler({}, ctx(['a'], []))).toEqual({ repo: null });
  });
});
