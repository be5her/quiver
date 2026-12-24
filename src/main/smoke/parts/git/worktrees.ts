import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GitBranch, GitCommit, GitConflict, GitOperationResult, GitStatus, GitWorktree, WorkspaceInfo } from '@quiver/core';
import { askedOutcome, until, type SmokeSection } from '../../part';
import { attempt, closeWorkspace, gitEvents, gitPanel, makeRepo, removeFolders, tempFolder, withAgentsAllowed } from './kit';

// Git worktrees, in a repository of its own whose worktrees go beside it: added, listed, locked and removed, with what
// each refuses; one opened as a workspace, with its own index, commits, operation and watcher; an agent kept to
// <repo>.worktrees/. The UI checks make a worktree in the dialog, open it from its branch and remove it. That agents
// may not change worktrees unasked is checked with the other gated commands, in manage.ts.

/** Folders compare as git and Windows do: either slash, and case on a drive path. */
const same = (a: string, b: string) => {
  const key = (p: string) => {
    const k = path.resolve(p).replace(/\\/g, '/');
    return /^[a-z]:/i.test(k) ? k.toLowerCase() : k;
  };
  return key(a) === key(b);
};

const exists = (p: string) => fs.stat(p).then(() => true, () => false);

const section: SmokeSection = async (t) => {
  const { check, run } = t;
  const base = await tempFolder('wt');
  const repo = await makeRepo(path.join(base, 'repo'), { 'app.txt': 'one\n' });
  const events = gitEvents(t);
  const opened: WorkspaceInfo[] = [];
  const open = async (folder: string) => {
    const ws = await run<WorkspaceInfo>('workspace.open', { path: folder }, null);
    opened.push(ws);
    return ws;
  };
  try {
    await repo.sh('branch', 'existing');
    const ws = await open(repo.folder);
    const call = <T>(command: string, input: unknown = {}, id = ws.id) => run<T>(command, input, id);
    const refusal = async (command: string, input: unknown, id = ws.id) => (await attempt(t, id, command, input)).message;

    // ---- Adding: a new branch at the default folder, and an existing one in a folder named by hand ----
    const wt1 = path.join(base, 'repo.worktrees', 'feat-wt');
    const wt2 = path.join(base, 'other tree');
    await call('git.worktree.add', { newBranch: 'feat/wt' });
    await call('git.worktree.add', { branch: 'existing', path: 'other tree' });
    const listed = await call<GitWorktree[]>('git.worktree.list');
    const branches = await call<GitBranch[]>('git.branch.list');
    const worktreeOf = (name: string) => branches.find((b) => b.name === name)?.worktreePath ?? '';
    check(
      'git worktrees: a new branch goes to <repo>.worktrees/<branch> and an existing one to a folder beside the repository; both are listed after the main worktree, and their branches name them',
      listed.length === 3 &&
        listed[0].main && listed[0].current && listed[0].branch === 'main' &&
        listed.some((w) => w.branch === 'feat/wt' && same(w.path, wt1) && !w.current) &&
        listed.some((w) => w.branch === 'existing' && same(w.path, wt2)) &&
        (await exists(path.join(wt1, 'app.txt'))) && (await exists(path.join(wt2, 'app.txt'))) &&
        same(worktreeOf('feat/wt'), wt1) && same(worktreeOf('existing'), wt2) && !worktreeOf('main'),
      { listed, branches: branches.map((b) => [b.name, b.worktreePath]) },
    );

    const full = path.join(base, 'full');
    await fs.mkdir(full);
    await fs.writeFile(path.join(full, 'x.txt'), 'x\n');
    const refused = {
      checkout: await refusal('git.checkout', { ref: 'feat/wt' }),
      deleteBranch: await refusal('git.branch.delete', { name: 'existing', force: true }),
      inUse: await refusal('git.worktree.add', { branch: 'feat/wt', path: 'again' }),
      inside: await refusal('git.worktree.add', { newBranch: 'inside', path: path.join(repo.folder, 'nested') }),
      full: await refusal('git.worktree.add', { newBranch: 'full', path: full }),
      refspec: await refusal('git.worktree.add', { newBranch: '+x:main' }),
      removeMain: await refusal('git.worktree.remove', { path: repo.folder }),
      removeOther: await refusal('git.worktree.remove', { path: full, force: true }),
    };
    const heads = (await repo.sh('for-each-ref', '--format=%(refname:short)', 'refs/heads')).stdout.trim().split('\n');
    check(
      'git worktrees: a branch another worktree has is not checked out, deleted or added again, naming that folder; nothing is added inside a worktree or over files, and neither the main worktree nor another folder is removed',
      [refused.checkout, refused.inUse].every((m) => m.includes('is checked out in the worktree at') && m.includes(wt1)) &&
        refused.deleteBranch.includes(wt2) &&
        refused.inside.includes('is inside the worktree') &&
        refused.full.includes('is not empty') &&
        refused.refspec.includes('not a branch name') &&
        refused.removeMain.includes('is the main worktree') &&
        refused.removeOther.includes('is not a worktree') &&
        heads.join() === 'existing,feat/wt,main' && (await exists(path.join(full, 'x.txt'))) && !(await exists(path.join(repo.folder, 'nested'))),
      { refused, heads },
    );

    // ---- Removing: not while locked, nor with changes in it unless forced ----
    const locked = (await call<GitWorktree[]>('git.worktree.lock', { path: wt2, reason: 'on a usb disk' })).find((w) => same(w.path, wt2));
    const whileLocked = await refusal('git.worktree.remove', { path: wt2, force: true });
    await call('git.worktree.unlock', { path: wt2 });
    await fs.writeFile(path.join(wt2, 'scratch.txt'), 'unsaved\n');
    const whileDirty = await refusal('git.worktree.remove', { path: wt2 });
    const kept = await exists(path.join(wt2, 'scratch.txt'));
    const left = await call<GitWorktree[]>('git.worktree.remove', { path: wt2, force: true });
    check(
      'git worktrees: a locked worktree is not removed, nor one with changes until forced; the folder then goes and its branch stays',
      locked?.locked === true && locked.lockReason === 'on a usb disk' && whileLocked.includes('is locked') && whileDirty.includes('has changes or untracked files') && kept && left.length === 2 && !(await exists(wt2)) && (await repo.sh('show-ref', '--verify', '--quiet', 'refs/heads/existing')).code === 0,
      { locked, whileLocked, whileDirty, kept, left },
    );

    // ---- Inside a linked worktree opened as a workspace ----
    const linked = await open(wt1);
    const linkedStatus = await call<GitStatus>('git.status', {}, linked.id);
    const removeCurrent = await refusal('git.worktree.remove', { path: wt1 }, linked.id);
    const removeOpen = await refusal('git.worktree.remove', { path: wt1 });
    check(
      'git worktrees: a linked worktree opened as a workspace says whose it is, and is not removed from itself nor from the main one while it is open',
      linkedStatus.branch === 'feat/wt' && linkedStatus.worktree?.linked === true && same(linkedStatus.worktree.mainPath, repo.folder) && removeCurrent.includes('this workspace is in') && removeOpen.includes('is open as the workspace'),
      { linkedStatus, removeCurrent, removeOpen },
    );
    // In a terminal: an edit staged in the linked worktree, a commit in the main one, and a worktree added.
    events.clear();
    await fs.writeFile(path.join(wt1, 'app.txt'), 'feature app\n');
    await repo.sh('-C', wt1, 'add', 'app.txt');
    const sawIndex = await events.saw(linked.id, 'status');
    events.clear();
    await repo.commit({ 'app.txt': 'main app\n' }, 'Main app');
    const sawRefs = await events.saw(linked.id, 'branches');
    events.clear();
    const wt3 = path.join(base, 'from terminal');
    await repo.sh('worktree', 'add', '-q', '-b', 'terminal', '--', wt3);
    const sawWorktree = (await events.saw(ws.id, 'worktrees')) && (await events.saw(linked.id, 'worktrees'));
    check("git worktrees: from a terminal, the linked worktree's own index, a commit in the main one and a worktree added are all noticed", sawIndex && sawRefs && sawWorktree, { sawIndex, sawRefs, sawWorktree, events: events.seen });

    const commit = await call<GitCommit>('git.commit', { message: 'Feature app' }, linked.id);
    const seenFromMain = (await call<GitBranch[]>('git.branch.list')).find((b) => b.name === 'feat/wt')?.head;
    const merge = await call<GitOperationResult>('git.merge', { ref: 'main' }, linked.id);
    const conflict = await call<GitConflict>('git.conflict.get', { path: 'app.txt' }, linked.id);
    const mainMeanwhile = await call<GitStatus>('git.status');
    const aborted = await call<GitOperationResult>('git.operation.abort', {}, linked.id);
    check(
      "git worktrees: a commit in the linked worktree moves its branch for both; a merge that stops there is its own, not the main worktree's, with its conflict read and the merge aborted there",
      seenFromMain === commit.hash &&
        merge.status.operation === 'merge' && merge.conflicts.join() === 'app.txt' &&
        conflict.labels.ours === 'feat/wt' && conflict.labels.theirs === 'main' &&
        !mainMeanwhile.operation && !mainMeanwhile.files.length &&
        !aborted.status.operation && aborted.status.head === commit.hash,
      { commit, seenFromMain, merge: merge.conflicts, labels: conflict.labels, mainMeanwhile, aborted: aborted.status },
    );

    // ---- An agent allowed to write still only gets <repo>.worktrees/ ----
    const elsewhere = ['agent-beside', path.join(os.tmpdir(), `quiver-smoke-agent-wt-${Date.now()}`), path.join(base, 'repo.worktrees'), `${path.join(base, 'repo.worktrees')}${path.sep}..${path.sep}agent-up`];
    const agent = await withAgentsAllowed(t, [], async () => {
      const refusals: string[] = [];
      for (const folder of elsewhere) refusals.push((await attempt(t, ws.id, 'git.worktree.add', { detach: true, path: folder }, 'mcp')).message);
      return { refusals, inside: await attempt(t, ws.id, 'git.worktree.add', { detach: true, path: path.join(base, 'repo.worktrees', 'agent') }, 'mcp') };
    });
    const asked = await askedOutcome(t, 'git.worktree.add', { detach: true, path: 'agent-beside' }, ws.id);
    const made = await Promise.all(['agent-beside', 'agent-up'].map((name) => exists(path.join(base, name))));
    check(
      'git worktrees: an agent allowed to write adds a worktree only inside <repo>.worktrees/, and is refused elsewhere before the user is asked',
      agent.refusals.every((m) => m.includes('Agents may only add worktrees inside')) && agent.inside.ok && !asked.ok && !asked.asked && !made.includes(true),
      { agent, asked, made },
    );

    await removeFolders(wt3, path.join(base, 'repo.worktrees', 'agent'));
    const gone = (await call<GitWorktree[]>('git.worktree.list')).filter((w) => w.prunable).length;
    const pruned = await call<{ pruned: string[]; worktrees: GitWorktree[] }>('git.worktree.prune');
    check('git worktrees: worktrees whose folders were deleted by hand are prunable, and prune forgets those alone', gone === 2 && pruned.pruned.length === 2 && pruned.worktrees.map((w) => w.branch).join() === 'main,feat/wt', { gone, pruned });
  } finally {
    events.stop();
    for (const w of opened.reverse()) await closeWorkspace(t, w);
    await removeFolders(base);
  }

  return {
    ui: async (u) => {
      const { js, see, shot } = u;
      const { click, fill, answer, showWorkspace, open: openPanel, leave } = gitPanel(t, u);
      const uiBase = await tempFolder('wt-ui');
      const folder = path.join(uiBase, 'quiver');
      const target = path.join(uiBase, 'quiver.worktrees', 'ui-side');
      let main: WorkspaceInfo | undefined;
      let linked: WorkspaceInfo | undefined;
      try {
        await makeRepo(folder, { 'app.txt': 'one\n' });
        main = await openPanel(folder);
        await click('[data-testid=git-worktree-new]');
        await fill('[data-testid=git-worktree-new-branch]', 'ui/side');
        const filled = await until(async () => same(String(await js(`document.querySelector('[data-testid=git-worktree-path]')?.value ?? ''`)), target));
        await shot('32wb-git-worktree-dialog-light');
        await click('[data-testid=git-worktree-create]');
        const row = await see(`document.querySelector('[data-testid=git-worktree][data-branch="ui/side"]') && !document.querySelector('[data-testid=git-worktree-dialog]')`);
        check('git worktrees ui: New worktree fills in the folder from the branch typed, makes the worktree and lists it', filled && row && (await exists(path.join(target, 'app.txt'))), { filled, row });

        // Git refuses to switch to a branch another worktree has, so the click offers to open that worktree.
        await click('[data-testid=git-branch][data-name="ui/side"]');
        const offer = await answer('Open worktree');
        const shown = await see(`document.querySelector('[data-testid=git-status-item]')?.getAttribute('data-branch') === 'ui/side' && [...document.querySelectorAll('[data-testid=git-branch][data-current=true]')].map((r) => r.getAttribute('data-name')).join() === 'ui/side'`);
        linked = (await run<WorkspaceInfo[]>('workspace.list', {}, null)).find((w) => same(w.path, target));
        const markedAs = String(await js(`document.querySelector('[data-testid=git-status-item]')?.getAttribute('data-worktree') ?? ''`));
        check('git worktrees ui: a click on its branch offers to open the worktree as a workspace, where the sidebar shows that branch as current and the status bar whose worktree it is', offer === 'ui/side is checked out in another worktree' && shown && Boolean(linked) && same(markedAs, folder), { offer, shown, linked, markedAs });
        await shot('32we-git-worktree-linked-light');

        await showWorkspace(main.id);
        await closeWorkspace(t, linked);
        linked = undefined;
        await click('[data-testid=git-worktree][data-branch="ui/side"] [data-testid=git-worktree-remove]');
        const title = await answer('Remove');
        const removed = (await see(`!document.querySelector('[data-testid=git-worktree][data-branch="ui/side"]')`)) && !(await exists(target));
        check('git worktrees ui: Remove asks first, then deletes the worktree and its folder', title === 'Remove the worktree ui/side?' && removed, { title, removed });
      } finally {
        await leave();
        await closeWorkspace(t, linked);
        await closeWorkspace(t, main);
        await removeFolders(uiBase);
      }
    },
  };
};

export default section;
