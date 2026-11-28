import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { realPathOf, resolveProjectPath } from './project-path';

const win = process.platform === 'win32';

describe('resolveProjectPath', () => {
  const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'quiver-projpath-')));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const project = path.join(tmp, 'project');
  const outside = path.join(tmp, 'outside');
  mkdirSync(path.join(project, 'src'), { recursive: true });
  mkdirSync(path.join(project, '.quiver', 'local'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(path.join(project, 'src', 'a.txt'), 'a');
  writeFileSync(path.join(outside, 'secret.txt'), 's');

  /** A file symlink, or false where this system does not let the test make one (Windows without developer mode). */
  const fileLink = (target: string, at: string): boolean => {
    try {
      symlinkSync(target, at, 'file');
      return true;
    } catch {
      return false;
    }
  };
  /** A folder link: a junction on Windows, which needs no privilege. */
  const dirLink = (target: string, at: string) => symlinkSync(target, at, win ? 'junction' : 'dir');

  it('gives the real path and the relative one of a file inside, existing or still to be written', async () => {
    expect(await resolveProjectPath(project, 'src/a.txt')).toEqual({ abs: path.join(project, 'src', 'a.txt'), rel: 'src/a.txt' });
    expect(await resolveProjectPath(project, path.join(project, 'new', 'b.txt'), { writing: true })).toEqual({ abs: path.join(project, 'new', 'b.txt'), rel: 'new/b.txt' });
  });

  it('refuses .., absolute paths outside and the folder itself', async () => {
    expect((await resolveProjectPath(project, '../outside/secret.txt')).refused).toContain('outside the project folder');
    expect((await resolveProjectPath(project, path.join(outside, 'secret.txt'))).refused).toContain('outside the project folder');
    expect((await resolveProjectPath(project, 'src/../..')).refused).toContain('outside');
    expect((await resolveProjectPath(project, '.')).refused).toContain('project folder itself');
    expect((await resolveProjectPath(project, '  ')).refused).toBeTruthy();
  });

  it('refuses .git and .quiver for reading and writing, in any spelling', async () => {
    for (const given of ['.git/config', '.GIT/hooks/pre-commit', '.git /config', '.quiver/mcp-servers/x.json', '.quiver./local/secrets.json', '.Quiver/local/secrets.json', 'src/../.quiver/local/x.json']) {
      expect((await resolveProjectPath(project, given)).refused, given).toMatch(/inside \.(git|quiver)/);
      expect((await resolveProjectPath(project, given, { writing: true })).refused, given).toMatch(/inside \.(git|quiver)/);
    }
  });

  it.runIf(win)('refuses an alternate data stream', async () => {
    expect((await resolveProjectPath(project, 'src/a.txt:hidden')).refused).toContain('alternate data stream');
    expect((await resolveProjectPath(project, 'src:x/a.txt')).refused).toContain('alternate data stream');
  });

  it('follows a live folder link: out of the project refused, into .quiver refused, inside allowed', async () => {
    dirLink(outside, path.join(project, 'out-dir'));
    dirLink(path.join(project, '.quiver'), path.join(project, 'q-dir'));
    dirLink(path.join(project, 'src'), path.join(project, 'src-dir'));
    expect((await resolveProjectPath(project, 'out-dir/secret.txt')).refused).toContain('a link leads out of it');
    expect((await resolveProjectPath(project, 'out-dir/new.txt', { writing: true })).refused).toContain('a link leads out of it');
    expect((await resolveProjectPath(project, 'q-dir/local/secrets.json')).refused).toContain('inside .quiver');
    expect(await resolveProjectPath(project, 'src-dir/a.txt')).toEqual({ abs: path.join(project, 'src', 'a.txt'), rel: 'src/a.txt' });
    // A link as the very thing written is refused, even one that stays inside.
    expect((await resolveProjectPath(project, 'src-dir', { writing: true })).refused).toContain('is a link');
  });

  it('judges a dangling folder link by where it points', async () => {
    dirLink(path.join(outside, 'not-yet'), path.join(project, 'dangling-dir'));
    expect((await resolveProjectPath(project, 'dangling-dir/x.txt', { writing: true })).refused).toContain('a link leads out of it');
    expect(await realPathOf(path.join(project, 'dangling-dir', 'x.txt'))).toBe(path.join(outside, 'not-yet', 'x.txt'));
  });

  it('follows file links, live and dangling, and refuses writing through any', async (ctx) => {
    if (!fileLink(path.join(outside, 'secret.txt'), path.join(project, 'live.txt'))) return ctx.skip();
    fileLink(path.join(outside, 'gone.txt'), path.join(project, 'dangling.txt'));
    fileLink(path.join(project, 'src', 'a.txt'), path.join(project, 'inner.txt'));
    fileLink(path.join(project, '.quiver', 'local', 'secrets.json'), path.join(project, 'secrets-link.json'));
    expect((await resolveProjectPath(project, 'live.txt')).refused).toContain('a link leads out of it');
    expect((await resolveProjectPath(project, 'dangling.txt')).refused).toContain('a link leads out of it');
    expect((await resolveProjectPath(project, 'dangling.txt', { writing: true })).refused).toContain('a link leads out of it');
    expect((await resolveProjectPath(project, 'secrets-link.json')).refused).toContain('inside .quiver');
    expect(await resolveProjectPath(project, 'inner.txt')).toEqual({ abs: path.join(project, 'src', 'a.txt'), rel: 'src/a.txt' });
    expect((await resolveProjectPath(project, 'inner.txt', { writing: true })).refused).toContain('is a link');
  });

  it('refuses a link loop rather than hanging', async (ctx) => {
    if (!fileLink(path.join(project, 'loop-b'), path.join(project, 'loop-a'))) return ctx.skip();
    fileLink(path.join(project, 'loop-a'), path.join(project, 'loop-b'));
    expect((await resolveProjectPath(project, 'loop-a')).refused).toContain('cannot be resolved');
  });

  it('takes a project folder reached through a link as it really is', async () => {
    const linked = path.join(tmp, 'project-link');
    dirLink(project, linked);
    expect(await resolveProjectPath(linked, 'src/a.txt')).toEqual({ abs: path.join(project, 'src', 'a.txt'), rel: 'src/a.txt' });
    expect((await resolveProjectPath(linked, '.quiver/local/x.json')).refused).toContain('inside .quiver');
  });
});
