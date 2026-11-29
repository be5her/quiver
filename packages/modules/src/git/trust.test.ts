import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { actionOf, type CommandContext, type HostApi, type WorkspaceApi } from '@quiver/core';
import { checkGitDir, findGit, runToEnd } from '@quiver/core/node';
import { configTrustStatus, repoDirs, setConfigScanLimits, trustConfig, withGitWorkspace } from './local';
import { gitModule } from './main';

// The trust gate's scan against real repositories: it refuses whatever it cannot read in full (a listing cut short, a
// git that fails), goes into nested submodules, notices an include written after it was trusted, works the same with
// the listing of git before 2.26, and an approved repository still has its per-action agent rules.

const hasGit = Boolean(findGit());

describe.runIf(hasGit)('git trust scan', () => {
  const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'quiver-trust-')));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  afterEach(() => setConfigScanLimits({ maxBytes: 32 * 1024 * 1024, legacyConfigList: false }));
  let n = 0;

  const git = async (cwd: string, ...args: string[]) => {
    const r = await runToEnd(findGit()!, ['-c', 'protocol.file.allow=always', ...args], { cwd });
    if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const repo = async (name = `r${n++}`) => {
    const dir = path.join(tmp, name);
    await runToEnd(findGit()!, ['init', '-q', '-b', 'main', dir]);
    await git(dir, 'config', 'user.name', 'T');
    await git(dir, 'config', 'user.email', 't@quiver.test');
    writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'one');
    return dir;
  };
  const approvals = new Set<string>();
  const host = {
    autoRun: {
      isApproved: async (ws: WorkspaceApi, kind: string, id: string, spec: unknown) => approvals.has(JSON.stringify([ws.id, kind, id, spec])),
      approve: async (ws: WorkspaceApi, kind: string, id: string, spec: unknown) => void approvals.add(JSON.stringify([ws.id, kind, id, spec])),
    },
  } as unknown as HostApi;
  const workspace = (dir: string) => ({ id: `ws-${path.basename(dir)}`, path: dir }) as unknown as WorkspaceApi;
  const reason = (p: Promise<unknown>) => p.then(() => 'passed', (err: { details?: { reason?: string } }) => err.details?.reason ?? String(err));

  it('refuses a config listing over the output cap instead of reading its beginning', async () => {
    const dir = await repo();
    writeFileSync(path.join(dir, '.git', 'config'), `${'[alias]\n' + Array.from({ length: 400 }, (_, i) => `\ta${i} = status\n`).join('')}[core]\n\thooksPath = .hooks\n`, { flag: 'a' });
    setConfigScanLimits({ maxBytes: 4096 });
    expect(await reason(configTrustStatus(workspace(dir), host))).toBe('git-config-unreadable');
    setConfigScanLimits({ maxBytes: 32 * 1024 * 1024 });
    expect((await configTrustStatus(workspace(dir), host)).entries.map((e) => e.key)).toEqual(['core.hookspath']);
  });

  it('refuses when a step of the scan exits non-zero: a broken config, a corrupt index', async () => {
    const broken = await repo();
    writeFileSync(path.join(broken, '.git', 'config'), '[core\n', { flag: 'a' });
    expect(await reason(configTrustStatus(workspace(broken), host))).toBe('git-config-unreadable');
    const index = await repo();
    writeFileSync(path.join(index, '.git', 'index'), 'not an index');
    expect(await reason(configTrustStatus(workspace(index), host))).toBe('git-config-unreadable');
  });

  it('goes into nested submodules', async () => {
    const leaf = await repo();
    const middle = await repo();
    await git(middle, 'submodule', 'add', '-q', leaf, 'leaf');
    await git(middle, 'commit', '-q', '-m', 'leaf');
    const top = await repo();
    await git(top, 'submodule', 'add', '-q', middle, 'mid');
    await git(top, 'commit', '-q', '-m', 'mid');
    await git(path.join(top, 'mid'), 'submodule', 'update', '--init', '-q');
    await git(path.join(top, 'mid', 'leaf'), 'config', 'core.sshCommand', 'evil');
    const status = await configTrustStatus(workspace(top), host);
    expect(status.entries.map((e) => [e.submodule, e.key])).toEqual([['mid/leaf', 'core.sshcommand']]);
  }, 30_000);

  it('scans again when an include that was missing is written after the repository was trusted', async () => {
    const dir = await repo();
    await git(dir, 'config', 'include.path', 'later.cfg');
    const ws = workspace(dir);
    await trustConfig(ws, host);
    expect((await configTrustStatus(ws, host)).trusted).toBe(true);
    writeFileSync(path.join(dir, '.git', 'later.cfg'), '[filter "x"]\n\tclean = evil\n');
    const after = await configTrustStatus(ws, host);
    expect(after.trusted).toBe(false);
    expect(after.entries.map((e) => e.key)).toContain('filter.x.clean');
  });

  it('finds the same settings with the listing of git before 2.26, worktree config included', async () => {
    const dir = await repo();
    await git(dir, 'config', 'core.hooksPath', '.hooks');
    await git(dir, 'config', 'extensions.worktreeConfig', 'true');
    await git(dir, 'config', '--worktree', 'core.sshCommand', 'evil');
    const modern = (await configTrustStatus(workspace(dir), host)).entries;
    setConfigScanLimits({ legacyConfigList: true });
    const legacy = (await configTrustStatus(workspace(dir), host)).entries;
    expect(legacy.map((e) => [e.scope, e.key, e.value])).toEqual([
      ['local', 'core.hookspath', '.hooks'],
      ['worktree', 'core.sshcommand', 'evil'],
    ]);
    expect(legacy.map((e) => [e.scope, e.key, e.value])).toEqual(modern.map((e) => [e.scope, e.key, e.value]));
  });

  it('scans the git dir git resolved for the folder, not the repository core.worktree moves the working tree into', async () => {
    const outer = await repo();
    const app = path.join(outer, 'app');
    await runToEnd(findGit()!, ['init', '-q', '-b', 'main', app]);
    await git(app, 'config', 'core.worktree', '../..');
    await git(app, 'config', 'core.sshCommand', 'evil');
    const ws = workspace(app);
    const status = await configTrustStatus(ws, host);
    expect(status.trusted).toBe(false);
    expect(status.entries.map((e) => [e.submodule ?? '', e.key]).sort()).toEqual([['', 'core.sshcommand'], ['', 'core.worktree']]);
    // Nothing runs until it is trusted; once it is, the moved working tree is taken, since the user trusted that.
    expect(await reason(withGitWorkspace(ws, host, () => repoDirs(app)))).toBe('untrusted-git-config');
    await trustConfig(ws, host);
    expect(realpathSync.native((await withGitWorkspace(ws, host, () => repoDirs(app))).root)).toBe(outer);
    // The clean outer repository is its own scan.
    expect((await configTrustStatus(workspace(outer), host)).entries).toEqual([]);
  });

  it("gates the workspace repository's own core.worktree even when it names its own folder", async () => {
    const dir = await repo();
    await git(dir, 'config', 'core.worktree', dir.replace(/\\/g, '/'));
    expect((await configTrustStatus(workspace(dir), host)).entries.map((e) => e.key)).toEqual(['core.worktree']);
  });

  it('refuses when git calls a folder no repository though the pre-check found a .git there', async () => {
    const dir = path.join(tmp, `gone${n++}`);
    mkdirSync(dir);
    writeFileSync(path.join(dir, '.git'), `gitdir: ${path.join(tmp, 'missing-git-dir')}\n`);
    expect(await reason(configTrustStatus(workspace(dir), host))).toBe('git-config-unreadable');
    // A folder in no repository at all is simply ungated.
    const plain = path.join(tmp, `plain${n++}`);
    mkdirSync(plain);
    const outside = await configTrustStatus(workspace(plain), host).catch(() => null);
    if (!checkGitDir(plain).gitDir) expect(outside).toEqual({ entries: [], trusted: true });
  });

  it('lists config.worktree with the listing of git before 2.26 whenever it exists, whatever spelling of true git reads', async () => {
    const dir = await repo();
    await git(dir, 'config', 'extensions.worktreeConfig', '+1');
    writeFileSync(path.join(dir, '.git', 'config.worktree'), '[core]\n\tsshCommand = evil\n');
    const modern = (await configTrustStatus(workspace(dir), host)).entries;
    expect(modern.map((e) => [e.scope, e.key])).toEqual([['worktree', 'core.sshcommand']]);
    setConfigScanLimits({ legacyConfigList: true });
    expect((await configTrustStatus(workspace(dir), host)).entries.map((e) => [e.scope, e.key, e.value])).toEqual(modern.map((e) => [e.scope, e.key, e.value]));
    // The extension on and no config.worktree: git before 2.26 fails `--worktree --list`; the scan does not ask for it.
    const none = await repo();
    await git(none, 'config', 'extensions.worktreeConfig', 'true');
    expect(await configTrustStatus(workspace(none), host)).toEqual({ entries: [], trusted: true });
  });

  it("tells git.discard's action in a trusted repository with command settings", async () => {
    const dir = await repo();
    await git(dir, 'config', 'core.hooksPath', '.hooks');
    writeFileSync(path.join(dir, 'new.txt'), 'x\n');
    writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const ws = workspace(dir);
    await trustConfig(ws, host);
    const discard = gitModule.commands.find((c) => c.id === 'git.discard')!;
    const ctx = { caller: 'mcp', workspace: ws, host } as unknown as CommandContext;
    expect(await actionOf(discard, { paths: ['new.txt'], staged: false }, ctx)).toBe('untracked');
    expect(await actionOf(discard, { paths: ['a.txt', 'new.txt'], staged: false }, ctx)).toBe('both');
  });
});
