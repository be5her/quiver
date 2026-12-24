import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitBranch, GitBranchSyncItem, GitBranchSyncResult, WorkspaceInfo } from '@quiver/core';
import { findGit, runToEnd } from '@quiver/core/node';
import { until, type SmokeSection } from '../../part';
import { attempt, closeWorkspace, gitPanel, makeRepo, removeFolders, tempFolder } from './kit';

// Pulling, pushing and syncing branches other than the current one, against a bare repository as the remote. There are
// three commits: the first (base), Theirs on top of it (on the remote only) and Mine on top of it (local only). The
// branches: main (behind, not checked out), feat (behind, the current one), side (behind, checked out in a linked
// worktree), diverge (at Mine, its upstream at Theirs), ahead (at Mine), frommain (at Mine, made from origin/release, a
// branch of another name) and nobody (at Mine, tracks nothing). What each outcome plans is unit-tested
// (git-parse.test.ts); here is what git makes of it. The UI checks use the same repository, with main moved back.

const TRACKED = { main: 'main', feat: 'feat', side: 'side', diverge: 'diverge', ahead: 'ahead', frommain: 'release' };

const section: SmokeSection = async (t) => {
  const { check, run } = t;
  const dir = await tempFolder('sync');
  const bare = path.join(dir, 'remote.git');
  const repo = path.join(dir, 'repo');
  const wt = path.join(dir, 'side-wt');
  const sh = async (cwd: string, ...args: string[]) => {
    const r = await runToEnd(findGit() ?? 'git', args, { cwd });
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${r.stderr}`);
    return r.stdout.trim();
  };
  /** Every branch of a repository with its commit, from one git process. */
  const heads = async (cwd: string) => Object.fromEntries((await sh(cwd, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads')).split(/\r?\n/).map((l) => l.split(' '))) as Record<string, string>;
  const commit = async (file: string, message: string) => {
    await git.commit({ [file]: `${message}\n` }, message);
    return git.hash('HEAD');
  };
  const byName = (r: GitBranchSyncResult) => Object.fromEntries(r.branches.map((b) => [b.name, b])) as Record<string, GitBranchSyncItem>;
  const after = () => removeFolders(dir);

  const git = await makeRepo(repo, { 'app.txt': 'one\n' });
  let ws: WorkspaceInfo | undefined;
  let base = '';
  let theirs = '';
  try {
    await sh(dir, 'init', '-q', '--bare', '-b', 'main', bare);
    // The remote and what each branch tracks, in one write rather than a git process per setting.
    await fs.appendFile(
      git.config,
      [
        `[remote "origin"]\n\turl = ${bare.replace(/\\/g, '/')}\n\tfetch = +refs/heads/*:refs/remotes/origin/*`,
        ...Object.entries(TRACKED).map(([branch, upstream]) => `[branch "${branch}"]\n\tremote = origin\n\tmerge = refs/heads/${upstream}`),
        '',
      ].join('\n'),
    );
    base = await git.hash('HEAD');
    await sh(repo, 'push', '-q', 'origin', ...Object.values(TRACKED).map((b) => `main:refs/heads/${b}`));
    // Theirs goes to the remote by its folder, not its name, so the repository does not hear of it before it fetches.
    theirs = await commit('theirs.txt', 'Theirs');
    await sh(repo, 'push', '-q', bare, ...['main', 'feat', 'side', 'diverge'].map((b) => `main:refs/heads/${b}`));
    await sh(repo, 'reset', '-q', '--hard', base);
    await sh(repo, 'checkout', '-q', '-b', 'ahead');
    const mine = await commit('mine.txt', 'Mine');
    await sh(repo, 'push', '-q', '.', ...['diverge', 'frommain', 'nobody'].map((b) => `HEAD:refs/heads/${b}`));
    await sh(repo, 'checkout', '-q', '-b', 'feat', 'main');
    await sh(repo, 'worktree', 'add', '-q', '-b', 'side', wt, 'main');
    // In the way of the fast-forward of side, in its worktree.
    await fs.writeFile(path.join(wt, 'theirs.txt'), 'not committed\n');

    ws = await run<WorkspaceInfo>('workspace.open', { path: repo }, null);
    const id = ws.id;

    const pulled = await run<GitBranchSyncResult>('git.branch.pull', {}, id);
    const outcomes = Object.fromEntries(pulled.branches.map((b) => [b.name, b.outcome]));
    const pulledHeads = await heads(repo);
    const main = byName(pulled).main;
    check(
      'git sync: Pull all fetches once and fast-forwards the branches that are only behind, the current one in its folder and the others without touching a file; one with commits of its own stays where it is',
      pulled.fetched.join() === 'origin' && Object.keys(outcomes).sort().join() === Object.keys(TRACKED).sort().join() &&
        outcomes.main === 'updated' && outcomes.feat === 'updated' && outcomes.diverge === 'diverged' && outcomes.ahead === 'ahead' && outcomes.frommain === 'ahead' &&
        main.from === base && main.to === theirs && pulledHeads.main === theirs && pulledHeads.feat === theirs && pulledHeads.diverge === mine && pulled.status.branch === 'feat' && pulled.status.files.length === 0,
      { fetched: pulled.fetched, outcomes, pulledHeads, status: pulled.status },
    );

    const blocked = byName(pulled).side;
    const kept = await fs.readFile(path.join(wt, 'theirs.txt'), 'utf8');
    await fs.rm(path.join(wt, 'theirs.txt'));
    const unblocked = byName(await run<GitBranchSyncResult>('git.branch.pull', { names: ['side'] }, id)).side;
    check(
      "git sync: a branch checked out in a linked worktree is refused with git's reason while an uncommitted file is in the way, which is kept, and is fast-forwarded there with its files once it is gone",
      blocked.outcome === 'failed' && /overwritten/i.test(blocked.message ?? '') && pulledHeads.side === base && kept === 'not committed\n' &&
        unblocked.outcome === 'updated' && unblocked.worktreePath !== undefined && (await fs.readFile(path.join(wt, 'theirs.txt'), 'utf8').catch(() => '')) === 'Theirs\n',
      { blocked, kept, unblocked },
    );

    const synced = byName(await run<GitBranchSyncResult>('git.branch.sync', { names: ['ahead', 'frommain', 'diverge'] }, id));
    const syncedRemote = await heads(bare);
    check(
      'git sync: Sync pushes a branch that is only ahead, never a diverged one, and never one made from another branch to that branch',
      synced.ahead.outcome === 'pushed' && syncedRemote.ahead === mine && synced.frommain.outcome === 'ahead' && /another name/.test(synced.frommain.message ?? '') && syncedRemote.release === base && !syncedRemote.frommain &&
        synced.diverge.outcome === 'diverged' && syncedRemote.diverge === theirs,
      { synced, syncedRemote },
    );

    await run('git.branch.push', { name: 'nobody' }, id);
    const noTarget = (await attempt(t, id, 'git.branch.push', { name: 'frommain' })).message;
    const refspec = (await attempt(t, id, 'git.branch.push', { name: ':main' })).message;
    const rejected = (await attempt(t, id, 'git.branch.push', { name: 'diverge' })).message;
    const pushedRemote = await heads(bare);
    const nobody = (await run<GitBranch[]>('git.branch.list', {}, id)).find((b) => b.name === 'nobody' && !b.remote);
    check(
      'git sync: a push publishes a branch that tracks nothing, and is refused for one git would not push anywhere, a refspec and one the remote has other commits on',
      pushedRemote.nobody === mine && nobody?.upstream === 'origin/nobody' && noTarget.includes('would not push frommain') && refspec.includes('not a branch name') && /rejected|non-fast-forward|fetch first/i.test(rejected) &&
        pushedRemote.release === base && pushedRemote.main === theirs && pushedRemote.diverge === theirs,
      { nobody, noTarget, refspec, rejected, pushedRemote },
    );
    await run('git.branch.push', { name: 'diverge', forceWithLease: true }, id);
    check('git sync: a force push with lease replaces what the remote had', (await heads(bare)).diverge === mine);
  } catch (err) {
    await closeWorkspace(t, ws);
    await after();
    throw err;
  }
  await closeWorkspace(t, ws);

  return {
    after,
    ui: async (u) => {
      const { js, see, shot } = u;
      const { click, open, leave } = gitPanel(t, u);
      const row = '[data-testid=git-branches-row][data-kind=local][data-name=main]';
      /** What main's row says of its upstream: `origin/main`, with the commits ahead and behind when there are any. */
      const upstream = `(document.querySelector('${row} [data-testid=git-branches-upstream]')?.textContent ?? '').replace(/\\s+/g, ' ').trim()`;
      const isBehind = `/^origin\\/main ?0 ?1$/.test(${upstream})`;
      const mainPulled = () => until(async () => (await heads(repo)).main === theirs);
      let uiWs: WorkspaceInfo | undefined;
      try {
        await sh(repo, 'update-ref', 'refs/heads/main', base);
        uiWs = await open(repo);
        await click('[data-testid=git-open-branches]');
        const behind = await see(isBehind);
        await click(`${row} [data-testid=git-branches-menu]`);
        await see(`!!document.querySelector('[data-testid=context-menu] [data-testid=git-menu-pull]')`);
        await shot('32u-git-branch-menu-pull-light');
        await click('[data-testid=context-menu] [data-testid=git-menu-pull]');
        const moved = await mainPulled();
        const caughtUp = await see(`${upstream} === 'origin/main'`);
        check('git sync ui: a branch that is not checked out shows it is behind, and Pull in its menu fast-forwards it without switching', behind && moved && caughtUp && (await sh(repo, 'branch', '--show-current')) === 'feat', { behind, moved, caughtUp, row: await js(upstream) });

        await sh(repo, 'update-ref', 'refs/heads/main', base);
        await click('[data-testid=git-branches-refresh]');
        const behindAgain = await see(isBehind);
        await click('[data-testid=git-branches-pull-all]');
        const pulledAll = await mainPulled();
        check('git sync ui: Pull all brings the branches that are behind up to date', behindAgain && pulledAll && (await see(`${upstream} === 'origin/main'`)), { behindAgain, pulledAll, row: await js(upstream) });
      } finally {
        await js(`document.querySelector('[data-testid=context-menu]') && document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`).catch(() => {});
        await leave();
        await closeWorkspace(t, uiWs);
      }
    },
  };
};

export default section;
