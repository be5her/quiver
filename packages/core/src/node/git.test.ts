import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { reposOfRemotes } from '../deep-link';
import { checkGitDir, findGit, localFileStamp, localPathKind, networkGitDirRefusal, readRemoteRepos, unwrapGit } from './git';

// The pre-check reads a repository's files as text before any git runs; these repositories are folders made by hand
// (HEAD, objects, refs), no git needed.

describe('checkGitDir', () => {
  const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'quiver-gitdir-')));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  let n = 0;

  /** A working tree with a `.git` folder holding `config` (and any other files given, relative to `.git`). */
  function repo(config: string, files: Record<string, string> = {}): string {
    const dir = path.join(tmp, `r${n++}`);
    const git = path.join(dir, '.git');
    mkdirSync(path.join(git, 'objects', 'info'), { recursive: true });
    mkdirSync(path.join(git, 'refs'));
    writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(path.join(git, 'config'), config);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(git, name)), { recursive: true });
      writeFileSync(path.join(git, name), text);
    }
    return dir;
  }

  it('passes an ordinary repository and lists what it read, includes that are not there too', () => {
    const dir = repo('[core]\n\tbare = false\n[include]\n\tpath = missing.cfg\n[remote "origin"]\n\turl = https://github.com/a/b.git\n');
    const check = checkGitDir(path.join(dir, 'sub', 'folder'));
    expect(check.refusal).toBeNull();
    expect(check.gitDir).toBe(path.join(dir, '.git'));
    expect(check.files).toContain(path.join(dir, '.git', 'config'));
    expect(check.files).toContain(path.join(dir, '.git', 'missing.cfg'));
    expect(check.files).toContain(path.join(dir, '.git', 'objects', 'info', 'alternates'));
  });

  it('refuses a network path in any value, at any include depth', () => {
    expect(networkGitDirRefusal(repo('[core]\n\texcludesFile = //server/share/ignore\n'))).toContain('core.excludesfile');
    expect(networkGitDirRefusal(repo('[core]\n\tattributesFile = "\\\\\\\\server\\\\share\\\\a"\n'))).toContain('network share');
    const deep = repo('[include]\n\tpath = one.cfg\n', { 'one.cfg': '[includeIf "gitdir:/x/"]\n\tpath = sub/two.cfg\n', 'sub/two.cfg': '[include]\n\tpath = //evil/share/x.cfg\n' });
    expect(networkGitDirRefusal(deep)).toContain('two.cfg');
    expect(networkGitDirRefusal(repo('[url "//evil/share/"]\n\tinsteadOf = gh:\n'))).toContain('network share');
  });

  it('refuses includes nested past what git follows', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i++) files[`i${i}.cfg`] = `[include]\n\tpath = i${i + 1}.cfg\n`;
    files['i12.cfg'] = '[core]\n\tbare = false\n';
    expect(networkGitDirRefusal(repo('[include]\n\tpath = i0.cfg\n', files))).toContain('deep');
  });

  it('refuses network alternates, quoted or not, and alternates of a local alternate', () => {
    expect(networkGitDirRefusal(repo('', { 'objects/info/alternates': '//evil/share/objects\n' }))).toContain('alternates');
    expect(networkGitDirRefusal(repo('', { 'objects/info/alternates': '"\\\\\\\\evil\\\\share"\n' }))).toContain('alternates');
    const other = path.join(tmp, 'other-objects');
    mkdirSync(path.join(other, 'info'), { recursive: true });
    writeFileSync(path.join(other, 'info', 'alternates'), '\\\\evil\\share\\objects\n');
    expect(networkGitDirRefusal(repo('', { 'objects/info/alternates': `${other}\n` }))).toContain(path.join(other, 'info', 'alternates'));
  });

  it('follows a .git file and the commondir, and checks the config files of both', () => {
    const main = repo('[core]\n\tbare = false\n', { 'worktrees/wt/HEAD': 'x', 'worktrees/wt/commondir': '../..\n', 'worktrees/wt/config.worktree': '[core]\n\thooksPath = //evil/hooks\n' });
    const wt = path.join(tmp, `wt${n++}`);
    mkdirSync(wt);
    writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
    expect(checkGitDir(wt).refusal).toContain('config.worktree');
    writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'config.worktree'), '[core]\n\thooksPath = .hooks\n');
    const check = checkGitDir(wt);
    expect(check.refusal).toBeNull();
    expect(check.commonDir).toBe(path.join(main, '.git'));
    expect(check.workTree).toBe(wt);
    writeFileSync(path.join(wt, '.git'), 'gitdir: //evil/share/x\n');
    expect(networkGitDirRefusal(wt)).toContain('network share');
  });

  it('refuses a section header git reads with a CR before the subsection, and any line git cannot read', () => {
    expect(networkGitDirRefusal(repo('[includeIf\r"gitdir/i:**/"]\n\tpath = //evil/share/x.cfg\n'))).toContain('network share');
    const bad = checkGitDir(repo('[core]\n\tbare = false\n[a]\n\tk = \\q\n'));
    expect(bad.refusal).toContain('bad config line');
    expect(bad.refusalReason).toBe('git-config-unreadable');
  });

  it('refuses includes under %(prefix)/, ~user/ and path magic, which git expands to anywhere', () => {
    for (const target of ['%(prefix)/../../x.cfg', '~nobody/x.cfg', ':(optional)//evil/share/x.cfg']) {
      expect(networkGitDirRefusal(repo(`[include]\n\tpath = ${target}\n`)), target).toContain('does not follow');
    }
  });

  it('reads alternates as deep as git does (through depth 5) and refuses past it', () => {
    /** A chain of `length` object folders, each naming the next in its alternates; the last names `last`. */
    const chain = (length: number, last: string) => {
      const base = path.join(tmp, `alt${n++}`);
      const dirs = Array.from({ length }, (_, i) => path.join(base, `a${i}`));
      dirs.forEach((dir, i) => {
        mkdirSync(path.join(dir, 'info'), { recursive: true });
        writeFileSync(path.join(dir, 'info', 'alternates'), `${dirs[i + 1] ?? last}\n`);
      });
      return repo('', { 'objects/info/alternates': `${dirs[0]}\n` });
    };
    // The repository's own file is depth 0; a5's (depth 5) is still linked by git.
    expect(networkGitDirRefusal(chain(5, '//evil/share/objects'))).toContain('network share');
    const local = path.join(tmp, `alt-local${n++}`);
    mkdirSync(local);
    expect(networkGitDirRefusal(chain(4, local))).toBeNull();
    const deeper = path.join(tmp, `alt-deeper${n++}`);
    mkdirSync(path.join(deeper, 'info'), { recursive: true });
    writeFileSync(path.join(deeper, 'info', 'alternates'), `${local}\n`);
    expect(networkGitDirRefusal(chain(5, deeper))).toContain('deeper than git');
  });

  it('refuses a file it cannot read as a file, rather than count it as missing', () => {
    const dir = repo('');
    rmSync(path.join(dir, '.git', 'config'));
    mkdirSync(path.join(dir, '.git', 'config'));
    const check = checkGitDir(dir);
    expect(check.refusal).toContain('not a file');
    expect(check.refusalReason).toBe('git-config-unreadable');
  });

  /** A symlink, or null where this system does not let the test make one. */
  const link = (target: string, at: string, type: 'file' | 'dir' = 'file'): boolean => {
    try {
      symlinkSync(target, at, type);
      return true;
    } catch {
      return false;
    }
  };

  it('never follows a link to a share: .git, config, commondir, HEAD, objects, alternates, an include, a folder on the way', (ctx) => {
    const share = '//evil.invalid/share/x';
    const cases: [string, (dir: string) => boolean][] = [
      ['.git', (dir) => (rmSync(path.join(dir, '.git'), { recursive: true }), link(share, path.join(dir, '.git'), 'dir'))],
      ['config', (dir) => (rmSync(path.join(dir, '.git', 'config')), link(share, path.join(dir, '.git', 'config')))],
      ['config.worktree', (dir) => link(share, path.join(dir, '.git', 'config.worktree'))],
      ['commondir', (dir) => link(share, path.join(dir, '.git', 'commondir'))],
      ['HEAD', (dir) => (rmSync(path.join(dir, '.git', 'HEAD')), link(share, path.join(dir, '.git', 'HEAD')))],
      ['refs', (dir) => (rmSync(path.join(dir, '.git', 'refs'), { recursive: true }), link(share, path.join(dir, '.git', 'refs'), 'dir'))],
      ['alternates', (dir) => link(share, path.join(dir, '.git', 'objects', 'info', 'alternates'))],
      ['objects/info', (dir) => (rmSync(path.join(dir, '.git', 'objects', 'info'), { recursive: true }), link(share, path.join(dir, '.git', 'objects', 'info'), 'dir'))],
      ['include', (dir) => (writeFileSync(path.join(dir, '.git', 'config'), '[include]\n\tpath = inc.cfg\n'), link(share, path.join(dir, '.git', 'inc.cfg')))],
    ];
    for (const [name, make] of cases) {
      const dir = repo('');
      if (!make(dir)) return ctx.skip();
      const check = checkGitDir(dir);
      expect(check.refusal, name).toContain('links to a network share');
      expect(check.refusalReason, name).toBe('network-gitdir');
      // A stamp of the path never matches itself, so no cache is kept on it.
      if (name === 'config') expect(localFileStamp(path.join(dir, '.git', 'config'), dir), name).not.toBe(localFileStamp(path.join(dir, '.git', 'config'), dir));
    }
    // A submodule folder that is a link to a share: its .git is looked for through it only as a path below the workspace.
    const top = repo('');
    if (!link(share, path.join(top, 'mod'), 'dir')) return ctx.skip();
    expect(() => localPathKind(path.join(top, 'mod', '.git'), top)).toThrow(/links to a network share/);
  });

  it('follows a link to a local file, one hop at a time, and refuses a loop', (ctx) => {
    const dir = repo('');
    const real = path.join(tmp, `cfg${n++}.cfg`);
    writeFileSync(real, '[core]\n\texcludesFile = //server/share/ignore\n');
    rmSync(path.join(dir, '.git', 'config'));
    if (!link(real, path.join(dir, '.git', 'config'))) return ctx.skip();
    expect(networkGitDirRefusal(dir)).toContain('core.excludesfile');
    const loop = repo('');
    rmSync(path.join(loop, '.git', 'config'));
    link(path.join(loop, '.git', 'b'), path.join(loop, '.git', 'config'));
    link(path.join(loop, '.git', 'config'), path.join(loop, '.git', 'b'));
    expect(networkGitDirRefusal(loop)).toContain('links');
  });

  it('looks past a .git folder that is not a git dir, as git does', () => {
    const outer = repo('[core]\n\tworktree = //evil/share\n');
    const inner = path.join(outer, 'inner');
    mkdirSync(path.join(inner, '.git'), { recursive: true });
    expect(networkGitDirRefusal(inner)).toContain('core.worktree');
  });
});

describe('unwrapGit', () => {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'quiver-gitexe-')));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const put = (...parts: string[]) => {
    const file = path.join(root, ...parts);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '');
    return file;
  };

  it('gives the real git of the same installation for the wrapper on PATH, and any other git as it is', () => {
    const real = put('Git', 'mingw64', 'bin', 'git.exe');
    expect(unwrapGit(put('Git', 'cmd', 'git.exe'), {})).toBe(real);
    expect(unwrapGit(put('Git', 'bin', 'git.exe'), {})).toBe(real);
    expect(unwrapGit(real, {})).toBe(real);
    const arm = put('Arm', 'clangarm64', 'bin', 'git.exe');
    expect(unwrapGit(put('Arm', 'cmd', 'git.exe'), {})).toBe(arm);
    // No real git beside it, a shim of a package manager, another name: untouched.
    for (const other of [put('Alone', 'cmd', 'git.exe'), put('Git', 'shims', 'git.exe'), put('Git', 'cmd', 'git.com')]) expect(unwrapGit(other, {})).toBe(other);
  });

  it.runIf(process.platform === 'win32')('keeps the wrapper where MSYSTEM is set without an sh on PATH, as git then does not add the folder of its own', () => {
    const real = put('Bash', 'mingw64', 'bin', 'git.exe');
    const wrapper = put('Bash', 'cmd', 'git.exe');
    const sh = put('Bash', 'usr', 'bin', 'sh.exe');
    expect(unwrapGit(wrapper, { MSYSTEM: 'MINGW64', PATH: path.dirname(wrapper) })).toBe(wrapper);
    expect(unwrapGit(wrapper, { MSYSTEM: 'MINGW64', PATH: path.dirname(sh) })).toBe(real);
  });
});

describe('readRemoteRepos', () => {
  const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'quiver-remotes-')));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  let n = 0;

  function makeRepo(config: string, files: Record<string, string> = {}): string {
    const dir = path.join(tmp, `r${n++}`);
    const git = path.join(dir, '.git');
    mkdirSync(path.join(git, 'objects', 'info'), { recursive: true });
    mkdirSync(path.join(git, 'refs'));
    writeFileSync(path.join(git, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(path.join(git, 'config'), config);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(git, name)), { recursive: true });
      writeFileSync(path.join(git, name), text);
    }
    return dir;
  }

  it('reads and ranks local remotes from .git/config, from a subfolder, and sees edits at once', async () => {
    const dir = makeRepo(
      '[remote "origin"]\n\turl = git@github.com:Me/Fork.git\n[remote "upstream"]\n\turl = https://github.com/Org/App.git\n[include]\n\tpath = extra.cfg\n',
      { 'extra.cfg': '[remote "included"]\n\turl = https://github.com/ignored/inc.git\n' },
    );
    const sub = path.join(dir, 'a', 'b');
    mkdirSync(sub, { recursive: true });
    expect(await readRemoteRepos(sub)).toEqual(['github.com/org/app', 'github.com/me/fork']);
    // Editing the remote on disk takes effect immediately (no stale cache).
    writeFileSync(path.join(dir, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/Org/Renamed.git\n');
    expect(await readRemoteRepos(dir)).toEqual(['github.com/org/renamed']);
  });

  it('follows a linked worktree .git file and commondir, and ignores fake .git folders above a real repo', async () => {
    const main = makeRepo('[remote "origin"]\n\turl = https://github.com/org/wt-app.git\n', {
      'worktrees/wt/HEAD': 'ref: refs/heads/feat\n',
      'worktrees/wt/commondir': '../..\n',
    });
    const wt = path.join(tmp, `wt${n++}`);
    mkdirSync(wt);
    writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'wt')}\n`);
    expect(await readRemoteRepos(wt)).toEqual(['github.com/org/wt-app']);

    const inner = path.join(main, 'nested');
    mkdirSync(path.join(inner, '.git'), { recursive: true });
    expect(await readRemoteRepos(inner)).toEqual(['github.com/org/wt-app']);
  });

  it('returns empty for missing folders, non-repos, and network-share gitdir or symlinks', async () => {
    expect(await readRemoteRepos(path.join(tmp, 'does-not-exist'))).toEqual([]);
    const plain = path.join(tmp, `plain${n++}`);
    mkdirSync(plain);
    expect(await readRemoteRepos(plain)).toEqual([]);

    const unc = path.join(tmp, `unc${n++}`);
    mkdirSync(unc);
    writeFileSync(path.join(unc, '.git'), 'gitdir: //evil.invalid/share/repo\n');
    expect(await readRemoteRepos(unc)).toEqual([]);

    const sym = makeRepo('');
    rmSync(path.join(sym, '.git', 'config'));
    let linked = true;
    try {
      symlinkSync('//evil.invalid/share/config', path.join(sym, '.git', 'config'), 'file');
    } catch {
      // Symlinks may be unavailable on this Windows configuration.
      linked = false;
    }
    if (linked) expect(await readRemoteRepos(sym)).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('tells a drive or a share that is not there from a folder that is gone', async () => {
    const letter = [...'QRTUVWXYZ'].find((l) => !existsSync(`${l}:\\`));
    if (letter) expect(await readRemoteRepos(`${letter}:\\project`)).toBeNull();
    expect(await readRemoteRepos('\\\\localhost\\quiver-no-such-share\\project')).toBeNull();
  });

  it('finds the repository of a folder opened through a link to a subfolder of it, as git does', async () => {
    const repo = makeRepo('[remote "origin"]\n\turl = https://github.com/org/linked.git\n');
    mkdirSync(path.join(repo, 'apps', 'web'), { recursive: true });
    // The link lies in another repository, which is not the one git would take.
    const other = makeRepo('[remote "origin"]\n\turl = https://github.com/org/other.git\n');
    const link = path.join(other, 'web');
    symlinkSync(path.join(repo, 'apps', 'web'), link, 'junction');
    expect(await readRemoteRepos(link)).toEqual(['github.com/org/linked']);
  });

  it('matches real git config --local --no-includes in a repo and its linked worktree', async (ctx) => {
    const git = findGit();
    if (!git) return ctx.skip();
    const repo = path.join(tmp, `real-${n++}`);
    const wt = path.join(tmp, `real-wt-${n++}`);
    mkdirSync(repo);
    const run = (cwd: string, args: string[]) => execFileSync(git, args, { cwd, encoding: 'utf8', windowsHide: true });
    run(repo, ['init', '-q', '-b', 'main']);
    run(repo, ['config', 'user.email', 'test@quiver.test']);
    run(repo, ['config', 'user.name', 'Test']);
    run(repo, ['remote', 'add', 'origin', 'git@github.com:me/fork.git']);
    run(repo, ['remote', 'add', 'upstream', 'https://github.com/org/repo.git']);
    run(repo, ['config', 'remote.origin.gh-resolved', 'base']);
    writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    run(repo, ['add', 'a.txt']);
    run(repo, ['commit', '-q', '-m', 'init']);
    run(repo, ['worktree', 'add', '-q', '-b', 'feat', wt]);
    const fromGit = (cwd: string) =>
      reposOfRemotes(
        run(cwd, ['config', '--local', '--no-includes', '--get-regexp', '^remote\\..*\\.(url|gh-resolved)$'])
          .trim()
          .split(/\r?\n/)
          .map((l) => ({ key: l.slice(0, l.indexOf(' ')), value: l.slice(l.indexOf(' ') + 1) })),
      );
    expect(await readRemoteRepos(repo)).toEqual(fromGit(repo));
    expect(await readRemoteRepos(wt)).toEqual(fromGit(wt));
  });
});
