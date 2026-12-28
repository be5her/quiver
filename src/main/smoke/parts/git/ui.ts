import type { GitCommit, TodoItem, WorkspaceInfo } from '@quiver/core';
import { writeFakeGh } from '../../fake-gh';
import { until, type SmokeSection } from '../../part';
import { REPO, closeWorkspace, ghState, gitPanel, makeRepo, removeFolders, tempFolder, useGh } from './kit';

// The Git panel, on a repository of its own opened as a second workspace: an edit seen as a diff, staged and committed
// into the history; branches made and switched; a merge that conflicts resolved in the conflict editor and continued; a
// change stashed, popped and discarded; merged branches cleaned up; then, as another of gh's accounts, the pull
// requests of the fake gh with a todo, a failed log and a comment.

const lines = (first: string, second: string, tail = 'tail') => `head\n${first}\nm1\nm2\nm3\nm4\n${second}\n${tail}\n`;

const section: SmokeSection = async (t) => ({
  ui: async (u) => {
    const { check, run } = t;
    const { js, see, shot } = u;
    const { visible, click, fill, answer, showWorkspace, open, leave } = gitPanel(t, u);
    const ghDir = await tempFolder('ui-gh');
    const fake = await writeFakeGh(ghDir, { ...ghState('smoke-user'), others: ['smoke-home'] });
    const restoreGh = useGh(fake.command);
    const repo = await makeRepo(await tempFolder('ui'), { 'app.txt': lines('first', 'second') });
    const { sh, read } = repo;
    const file = (group: string, name: string) => `[data-testid=git-file][data-group=${group}][data-path="${name}"]`;
    const has = (selector: string) => `Boolean(document.querySelector(${JSON.stringify(selector)}))`;
    const onBranch = (name: string) => see(`document.querySelector('[data-testid=git-current-branch]')?.textContent.trim() === '${name}' && document.querySelector('[data-testid=git-status-item]')?.getAttribute('data-branch') === '${name}'`);
    let ws: WorkspaceInfo | undefined;
    try {
      await sh('checkout', '-q', '-b', 'side');
      await repo.commit({ 'app.txt': lines('first theirs', 'second theirs') }, 'Theirs');
      await sh('checkout', '-q', 'main');
      for (const branch of ['feature', 'pruned']) await sh('branch', branch);
      await sh('tag', 'v0.1');
      await sh('remote', 'add', 'origin', `https://github.com/${REPO}.git`);
      // A branch origin no longer has: what a fetch that prunes leaves behind.
      await sh('config', 'branch.pruned.remote', 'origin');
      await sh('config', 'branch.pruned.merge', 'refs/heads/pruned');
      ws = await open(repo.folder);
      const id = ws.id;
      const lastCommit = async () => (await run<{ commits: GitCommit[] }>('git.log', { limit: 1 }, id)).commits[0];

      // ---- An edit, its diff, and its commit ----
      const branchShown = await onBranch('main');
      await repo.write({ 'app.txt': lines('first ours', 'second ours'), 'notes.txt': 'new\n' });
      await click('[data-testid=git-refresh]');
      const changed = await see(`${has(file('unstaged', 'app.txt'))} && ${has(file('untracked', 'notes.txt'))}`);
      check('git ui: the sidebar and the status bar show the branch, an edited file is under Changes and a new one under Untracked', branchShown && changed, { branchShown, changed });
      await click(file('unstaged', 'app.txt'));
      await see(`Boolean(${visible('[data-testid=git-full-diff] .cm-merge-b .cm-changedLine')})`);
      const diff = await js(`['a', 'b'].map((side) => [...(${visible('[data-testid=git-diff-tab]')}?.querySelectorAll('.cm-merge-' + side + ' .cm-changedLine') ?? [])].map((e) => e.textContent).join()).join(' > ')`);
      check('git ui: a click on the file shows its diff side by side, the edited lines marked on both sides', diff === 'first,second > first ours,second ours', diff);
      await shot('32b-git-diff-split-light');
      await click(`${file('unstaged', 'app.txt')} [data-testid=git-stage]`);
      const staged = await see(`${has(file('staged', 'app.txt'))} && !${has(file('unstaged', 'app.txt'))}`);
      await fill('[data-testid=git-commit-message]', 'Change app\n\nFrom the panel.');
      await click('[data-testid=git-commit]');
      const cleared = await see(`document.querySelector('[data-testid=git-commit-message]')?.value === '' && !${has('[data-testid=git-group][data-group=staged]')}`);
      const head = await lastCommit();
      await click('[data-testid=git-open-history]');
      const listed = await see(`${visible('[data-testid=git-history-tab]')}?.querySelector('[data-testid=git-commit-detail]')?.getAttribute('data-hash') === '${head.hash}' && ${visible('[data-testid=git-diff-path]')}?.textContent.trim() === 'app.txt'`);
      const rows = await js(`[...document.querySelectorAll('[data-testid=git-commit-row]')].map((r) => r.querySelector('span span').textContent.trim()).join()`);
      check('git ui: staged from its row and committed from the box, the change is the first commit of the history, with its file', staged && cleared && head.subject === 'Change app' && head.body === 'From the panel.' && listed && rows === 'Change app,First commit', { staged, cleared, head, listed, rows });
      await shot('32e-git-history-light');

      // ---- Branches made and switched ----
      await click('[data-testid=git-new-branch]');
      await answer('Create and switch', 'ui/work');
      const created = await onBranch('ui/work');
      await click('[data-testid=git-branch][data-name=feature]');
      const switched = (await onBranch('feature')) && (await read('app.txt')) === lines('first', 'second');
      await sh('checkout', '-q', 'ui/work');
      const followed = await onBranch('ui/work');
      check('git ui: New branch makes one and switches to it, a click on another switches to that, and a checkout in a terminal shows too', created && switched && followed, { created, switched, followed });

      // ---- A merge that conflicts, resolved in the conflict editor ----
      const tab = visible('[data-testid=git-conflict-tab][data-path="app.txt"]');
      const inTab = (selector: string) => `[data-testid=git-conflict-tab][data-path="app.txt"] ${selector}`;
      const bars = `(${tab}?.querySelectorAll('[data-testid=conflict-actions]').length ?? 0)`;
      const refresh = `[...(${tab}?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Refresh')`;
      await run('git.merge', { ref: 'side' }, id);
      const waiting = await see(`document.querySelector('[data-testid=git-operation]')?.getAttribute('data-operation') === 'merge' && document.querySelector('[data-testid=git-operation-continue]')?.disabled === true`);
      await click(file('conflicts', 'app.txt'));
      const opened = await see(`${tab}?.getAttribute('data-view') === 'text' && ${bars} === 2`);
      const shown = await js(`(() => { const t = ${tab}; const l = t.querySelector('[data-testid=git-conflict-labels]'); const text = (s) => [...t.querySelectorAll(s)].map((e) => e.textContent).join(); return [l.dataset.ours, l.dataset.theirs, text('.cm-conflict-ours'), text('.cm-conflict-theirs'), t.querySelector('[data-testid=git-conflict-mark-resolved]').disabled].join(' | '); })()`);
      check('git ui: a merge that conflicts shows the banner, Continue waiting, and its file opens the conflict editor with both conflicts and whose lines are whose', waiting && opened && shown === 'ui/work | side | first ours,second ours | first theirs,second theirs | true', { waiting, opened, shown });
      await shot('32ca-git-conflict-editor-light');
      const accept = inTab('[data-testid=conflict-actions][data-index="0"] [data-choice=theirs]');
      await click(accept);
      await see(`${bars} === 1`);
      // The file changes on disk under the edit made here. Refresh is disabled while the file is being read.
      await repo.write({ 'app.txt': ((await read('app.txt')) ?? '').replace('tail\n', 'tail edited\n') });
      await see(`${refresh}?.disabled === false`);
      await js(`${refresh}.click()`);
      const noted = await see(`Boolean(${tab}?.querySelector('[data-testid=git-conflict-changed-on-disk]'))`);
      check('git ui: an accepted side is kept when the file changes on disk meanwhile, and the editor says it did', noted && (await js(bars)) === 1, { noted });
      await click(accept);
      await click(inTab('[data-testid=git-conflict-mark-resolved]'));
      await click(inTab('[data-testid=git-conflict-continue]'));
      const finished = await see(`!${has('[data-testid=git-operation]')}`);
      const merge = await lastCommit();
      check('git ui: with both sides accepted, Mark resolved writes and stages the file, and Continue commits the merge', finished && merge.parents.length === 2 && (await read('app.txt')) === lines('first theirs', 'second theirs'), { finished, merge });

      // ---- Stash and discard ----
      await repo.write({ 'app.txt': 'stash me\n' });
      await click('[data-testid=git-refresh]');
      await see(has(file('unstaged', 'app.txt')));
      await click('[data-testid=git-stash-push]');
      await answer('Stash', 'ui stash');
      const stashed = (await see(`${has('[data-testid=git-stash][data-message="ui stash"]')} && !${has(file('unstaged', 'app.txt'))}`)) && (await read('app.txt')) !== 'stash me\n';
      await click('[data-testid=git-stash][data-index="0"] [data-testid=git-stash-pop]');
      const popped = (await see(`${has('[data-testid=git-stashes-empty]')} && ${has(file('unstaged', 'app.txt'))}`)) && (await read('app.txt')) === 'stash me\n';
      check('git ui: Stash changes takes a change away under the name typed, and Pop brings it back', stashed && popped, { stashed, popped });
      await click(`${file('unstaged', 'app.txt')} [data-testid=git-discard]`);
      const question = await answer('Discard');
      const discarded = await see(`!${has(file('unstaged', 'app.txt'))}`);
      check('git ui: Discard asks first, then puts the file back and leaves the new one alone', question === 'Discard the changes to app.txt?' && discarded && (await read('app.txt')) === lines('first theirs', 'second theirs') && (await read('notes.txt')) === 'new\n', { question, discarded });

      // ---- The Branches tab ----
      await click('[data-testid=git-open-branches]');
      await see(`Boolean(${visible('[data-testid=git-branches-row][data-name="v0.1"]')})`);
      const branchRows = String(await js(`[...document.querySelectorAll('[data-testid=git-branches-row]')].map((r) => [r.dataset.kind, r.dataset.name, r.dataset.current === 'true' ? 'current' : '', r.dataset.merged === 'true' ? 'merged' : '', r.dataset.gone === 'true' ? 'gone' : ''].filter(Boolean).join(' ')).sort().join()`));
      check('git ui: the Branches tab lists the branches, marked current, merged and deleted on the remote, and the tags', branchRows === 'deleted origin/pruned,local feature merged,local main,local pruned merged gone,local side,local ui/work current,tag v0.1', branchRows);
      await shot('32o-git-branches-light');
      await click('[data-testid=git-branches-cleanup]');
      await click('[data-testid=git-cleanup-delete]');
      const cleanUp = await answer('Delete');
      const cleaned = await see(`[...document.querySelectorAll('[data-testid=git-branch]')].map((r) => r.dataset.name).sort().join() === 'main,side,ui/work'`);
      check('git ui: Clean up offers the merged branches ticked and deletes them after asking, never main nor an unmerged one', cleanUp === 'Delete 2 branches?' && cleaned, { cleanUp, cleaned });

      // ---- Pull requests, as another account of gh ----
      await click('[data-testid=git-sidebar] [data-testid=git-account]');
      const option = `[...document.querySelectorAll('[data-testid=context-menu] [data-testid=git-account-option]')].find((e) => e.textContent.includes('smoke-home'))`;
      await see(`Boolean(${option})`);
      await js(`${option}.click()`);
      await see(`document.querySelector('[data-testid=git-status-account]')?.textContent.trim() === 'smoke-home'`);
      await click('[data-testid=git-open-prs]');
      const asHome = await see(`${visible('[data-testid=git-prs-account]')}?.textContent.trim() === 'as smoke-home' && document.querySelectorAll('[data-testid=git-pr-row]').length === 2`);
      const prs = await js(`[...document.querySelectorAll('[data-testid=git-pr-row]')].map((r) => [r.dataset.number, r.dataset.checks, r.dataset.review].join(' ')).join()`);
      check('git ui: the account picked by the branch shows in the status bar and is whose pull requests are listed, with their checks and review', asHome && prs === '2 pending review_required,1 failure changes_requested', { asHome, prs });
      await shot('32g-git-prs-light');
      await click('[data-testid=git-pr-row][data-number="1"]');
      const detail = await see(`${visible('[data-testid=git-pr-body-text]')}?.textContent.includes('Adds the parser.') && document.querySelectorAll('[data-testid=git-pr-comment]').length === 2`);
      await click('[data-testid=git-pr-todo]');
      let todo: TodoItem | undefined;
      await until(async () => Boolean((todo = (await run<TodoItem[]>('todo.list', {}, id))[0])));
      check('git ui: a pull request opens with its description and conversation, and Add todo makes a todo of it', detail && todo?.title === '#1 Add the parser' && todo.notes === `https://github.com/${REPO}/pull/1`, { detail, todo });
      await fill('[data-testid=git-pr-comment-body]', 'Fixed in the next push');
      await click('[data-testid=git-pr-comment-submit]');
      const commented = await see(`[...document.querySelectorAll('[data-testid=git-pr-comment]')].some((c) => c.textContent.includes('Fixed in the next push'))`);
      check('git ui: a comment written in the tab is posted through gh as the chosen account, and shows', commented && (await fake.getState()).prs[0].comments.some((c) => c.body === 'Fixed in the next push' && c.author.login === 'smoke-home'), { commented });
      await click('[data-testid=git-pr-view-checks]');
      const unread = (await see(`document.querySelectorAll('[data-testid=git-pr-check]').length === 3`)) && !(await js(has('[data-testid=git-pr-check-log]')));
      await click('[data-testid=git-pr-failed-logs]');
      const log = await see(`Boolean(document.querySelector('[data-testid=git-pr-check][data-name=test] [data-testid=git-pr-check-log]')?.textContent.includes('Process completed with exit code 1'))`);
      check('git ui: the checks of a pull request show their failed log only when asked', unread && log, { unread, log });
      await shot('32i-git-pr-checks-light');

      // A link knows a pull request by its number only.
      t.host.openLink(`quiver://open/git.pr/2?workspace=${id}`);
      const title = `#2 ${(await fake.getState()).prs.find((p) => p.number === 2)?.title}`;
      const titled = await see(`document.querySelector('[data-testid=tab][aria-selected=true]')?.getAttribute('data-title') === ${JSON.stringify(title)}`);
      check('git ui: a link to a pull request opens it, and its tab takes the title once it is read', titled, { title });

      // Back on the first workspace, the sidebar never shows this repository's files while it reads that one's.
      const here = await see(has(file('untracked', 'notes.txt')));
      await showWorkspace(t.ws.id);
      const leaked = await js(has(file('untracked', 'notes.txt')));
      check("git ui: switching workspace drops the other repository's files at once", here && leaked === false, { here, leaked });
    } finally {
      await leave();
      restoreGh();
      await closeWorkspace(t, ws);
      await removeFolders(repo.folder, ghDir);
    }
  },
});

export default section;
