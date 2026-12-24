import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitBranch, GitConflict, GitDiffFile, GitFileContent, GitOperationResult, GitStash, GitStatus, GitTag, WorkspaceInfo } from '@quiver/core';
import type { SmokeSection } from '../../part';
import { attempt, closeWorkspace, gitEvents, makeRepo, removeFolders, tempFolder, withAgentsAllowed } from './kit';

// Git: one repository from branches to tags, with a bare clone as its remote: what deleting refuses, a merge that stops
// on three kinds of conflict and is resolved and continued, a rebase and a cherry-pick that stop, revert, reset, stash,
// discard and a tag pushed. Agents meet the gate of every git command that writes while the merge is stopped.

const section: SmokeSection = async (t) => {
  const { check, run } = t;
  const bare = await tempFolder('manage-remote');
  const repo = await makeRepo(await tempFolder('manage'), { 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'b\n', 'bin.dat': Buffer.from([0, 1, 2]) });
  const { sh, read } = repo;
  const inBare = async (...args: string[]) => (await sh('--git-dir', bare, ...args)).stdout;
  const refs = async () => (await sh('for-each-ref', '--format=%(refname) %(objectname)')).stdout;
  const events = gitEvents(t);
  let ws: WorkspaceInfo | undefined;
  try {
    // topic, side and main each change the same line of a.txt; older stays behind at the first commit.
    await sh('branch', 'older');
    await sh('checkout', '-q', '-b', 'topic');
    await repo.commit({ 'a.txt': 'one\ntwo topic\nthree\n' }, 'Topic edit');
    await sh('branch', 'spare');
    await sh('checkout', '-q', '-b', 'side', 'older');
    await repo.commit({ 'a.txt': 'one\ntwo side\nthree\n', 'b.txt': null, 'bin.dat': Buffer.from([0, 1, 3]) }, 'Side edit');
    await sh('checkout', '-q', 'main');
    await repo.commit({ 'a.txt': 'one\ntwo main\nthree\n', 'b.txt': 'b main\n', 'bin.dat': Buffer.from([0, 1, 4]) }, 'Main edit');
    await sh('branch', 'shared');
    await sh('clone', '-q', '--bare', repo.folder, bare);
    await sh('remote', 'add', '-f', 'origin', bare);
    await sh('remote', 'set-head', 'origin', 'main');
    await sh('checkout', '-q', 'older');
    ws = await run<WorkspaceInfo>('workspace.open', { path: repo.folder }, null);
    const id = ws.id;
    const call = <T>(command: string, input: unknown = {}) => run<T>(command, input, id);
    const refusal = (command: string, input: unknown = {}) => attempt(t, id, command, input);

    // ---- Branches, from one that is behind main ----
    const refsBefore = await refs();
    const refused = {
      current: await refusal('git.branch.delete', { name: 'older' }),
      unmerged: await refusal('git.branch.delete', { name: 'side' }),
      // origin/main has its commits, but the default branch is no proof for itself.
      local: await refusal('git.branch.delete', { name: 'main' }),
      remote: await refusal('git.branch.deleteRemote', { remote: 'origin', name: 'main' }),
      refspec: await refusal('git.branch.deleteRemote', { remote: 'origin', name: ':main' }),
      fullRef: await refusal('git.branch.deleteRemote', { remote: 'origin', name: 'refs/heads/main' }),
      upstream: await refusal('git.branch.setUpstream', { branch: 'side', upstream: '+x:main' }),
    };
    check(
      'git manage: the current, an unmerged and the default branch (here and on the remote) are not deleted, nor a refspec or full ref taken for a name, and every ref stays',
      refused.current.reason === 'current-branch' &&
        refused.unmerged.reason === 'not-merged' &&
        refused.local.reason === 'not-merged' &&
        refused.remote.reason === 'default-branch' &&
        [refused.refspec, refused.fullRef, refused.upstream].every((r) => r.message.includes('not a branch name')) &&
        (await refs()) === refsBefore &&
        (await inBare('branch', '--list')).includes('main'),
      refused,
    );
    await call('git.branch.rename', { from: 'shared', to: 'renamed' });
    await call('git.branch.setUpstream', { branch: 'renamed', upstream: 'origin/shared' });
    await call('git.branch.deleteRemote', { remote: 'origin', name: 'shared' });
    const branches = await call<GitBranch[]>('git.branch.list');
    const renamed = branches.find((b) => b.name === 'renamed');
    await call('git.branch.delete', { name: 'renamed' });
    await call('git.branch.delete', { name: 'spare', force: true });
    const heads = (await refs()).split('\n').map((l) => l.split(' ')[0]);
    check(
      'git manage: a branch is renamed, tracks origin/shared and is listed as gone once that is deleted on the remote; it goes without force, being in the default branch, and an unmerged one with it',
      renamed?.upstream === 'origin/shared' && renamed.gone && renamed.merged && branches.find((b) => b.name === 'side')?.merged === false && !(await inBare('branch', '--list')).includes('shared') && !heads.some((r) => /\/(shared|renamed)$|^refs\/heads\/spare$/.test(r)) && heads.includes('refs/heads/side'),
      { renamed, heads },
    );

    // ---- A merge that stops on a text file, a binary one and one the other side deleted ----
    await sh('checkout', '-q', 'main');
    const stopped = await call<GitOperationResult>('git.merge', { ref: 'side' });
    const text = await call<GitConflict>('git.conflict.get', { path: 'a.txt' });
    const deleted = await call<GitConflict>('git.conflict.get', { path: 'b.txt' });
    const binary = await call<GitConflict>('git.conflict.get', { path: 'bin.dat' });
    check(
      'git manage: a merge that conflicts lists the files, and conflict.get gives both sides, the base, the markers, who the sides are and their commits; a deleted side is null and a binary file has no contents',
      [...stopped.conflicts].sort().join() === 'a.txt,b.txt,bin.dat' &&
        stopped.status.operation === 'merge' &&
        text.kind === 'both-modified' &&
        text.ours === 'one\ntwo main\nthree\n' &&
        text.theirs === 'one\ntwo side\nthree\n' &&
        text.base === 'one\ntwo\nthree\n' &&
        Boolean(text.working?.includes('<<<<<<< HEAD\ntwo main\n=======\ntwo side\n>>>>>>> side\n')) &&
        text.labels.ours === 'main' &&
        text.labels.theirs === 'side' &&
        text.commits.ours === (await repo.hash('main')) &&
        text.commits.theirs === (await repo.hash('side')) &&
        deleted.kind === 'deleted-by-them' &&
        deleted.ours === 'b main\n' &&
        deleted.theirs === null &&
        binary.binary &&
        binary.ours === null &&
        binary.working === null,
      { stopped: stopped.conflicts, text, deleted, binary },
    );

    // Every git command that writes, and what only the window may do, called by an agent while there is much to lose.
    const gated: [string, unknown][] = [
      ['git.branch.delete', { name: 'side', force: true }],
      ['git.branch.deleteRemote', { remote: 'origin', name: 'side' }],
      ['git.branch.rename', { from: 'side', to: 'agent' }],
      ['git.branch.setUpstream', { branch: 'side', upstream: 'origin/main' }],
      ['git.merge', { ref: 'topic' }],
      ['git.rebase', { onto: 'side' }],
      ['git.operation.continue', {}],
      ['git.operation.abort', {}],
      ['git.operation.skip', {}],
      ['git.conflict.resolve', { path: 'a.txt', take: 'theirs' }],
      ['git.cherryPick', { commits: ['topic'] }],
      ['git.revert', { commit: 'HEAD' }],
      ['git.reset', { ref: 'HEAD', mode: 'hard' }],
      ['git.stash.push', {}],
      ['git.stash.apply', { index: 0 }],
      ['git.stash.drop', { index: 0 }],
      ['git.discard', { paths: ['a.txt'] }],
      ['git.tag.create', { name: 'agent' }],
      ['git.tag.delete', { name: 'agent' }],
      ['git.tag.push', { remote: 'origin', name: 'agent' }],
      ['git.worktree.add', { newBranch: 'agent' }],
      ['git.worktree.remove', { path: 'agent', force: true }],
      ['git.worktree.lock', { path: 'agent' }],
      ['git.worktree.unlock', { path: 'agent' }],
      ['git.worktree.prune', {}],
      ['git.pr.create', { title: 'agent' }],
      ['git.pr.comment', { number: 1, body: 'agent' }],
      ['git.pr.checkout', { number: 1 }],
    ];
    const state = async () => `${await refs()}${(await sh('status', '--porcelain')).stdout}`;
    const stateBefore = await state();
    const through: string[] = [];
    for (const [command, input] of gated) if ((await attempt(t, id, command, input, 'mcp')).code !== 'MUTATION_BLOCKED') through.push(command);
    for (const [command, input] of [['git.worktree.reveal', { path: repo.folder }], ['git.pr.refresh', {}]] as const) {
      if ((await attempt(t, id, command, input, 'mcp')).reason !== 'hidden' || t.toolNames.includes(command.replaceAll('.', '_'))) through.push(command);
    }
    const agentRead = await attempt(t, id, 'git.conflict.get', { path: 'a.txt' }, 'mcp');
    check('git manage: agents read a conflict, while every git, worktree and pull request command that writes is refused and changes nothing, and reveal and refresh are not theirs', !through.length && agentRead.ok && (await state()) === stateBefore, { through, agentRead: agentRead.message });

    const stuck = {
      another: await refusal('git.rebase', { onto: 'topic' }),
      unresolved: await refusal('git.operation.continue'),
      skip: await refusal('git.operation.skip'),
      markers: await refusal('git.conflict.resolve', { path: 'a.txt', content: text.working }),
      both: await refusal('git.conflict.resolve', { path: 'a.txt', content: 'x\n', take: 'ours' }),
      unconflicted: await refusal('git.conflict.resolve', { path: '.gitignore', take: 'ours' }),
      readOutside: await refusal('git.conflict.get', { path: '../outside.txt' }),
      writeOutside: await refusal('git.conflict.resolve', { path: '../outside.txt', content: 'x\n' }),
    };
    check(
      'git manage: while the merge is stopped another operation, continue and skip are refused, as is resolving with markers left in, a file with no conflict or a path outside the repository, and the conflicts stay',
      stuck.another.reason === 'operation-in-progress' &&
        stuck.unresolved.reason === 'unresolved' &&
        stuck.skip.message.includes('cannot skip') &&
        stuck.markers.reason === 'markers' &&
        stuck.both.message.includes('not both') &&
        stuck.unconflicted.reason === 'not-unmerged' &&
        stuck.readOutside.reason === 'outside-repository' &&
        stuck.writeOutside.reason === 'outside-repository' &&
        (await state()) === stateBefore,
      stuck,
    );

    events.clear();
    await call('git.conflict.resolve', { path: 'a.txt', content: 'one\ntwo both\nthree\n' });
    const announced = await events.saw(id, 'status');
    await call('git.conflict.resolve', { path: 'bin.dat', take: 'ours' });
    await call('git.conflict.resolve', { path: 'b.txt', take: 'delete' });
    const shown = {
      head: await call<GitFileContent>('git.file.show', { ref: 'HEAD', path: 'a.txt' }),
      index: await call<GitFileContent>('git.file.show', { index: true, path: 'a.txt' }),
      binary: await call<GitFileContent>('git.file.show', { ref: 'HEAD', path: 'bin.dat' }),
      colon: await refusal('git.file.show', { ref: 'HEAD:a.txt', path: 'a.txt' }),
      missing: await refusal('git.file.show', { ref: 'HEAD', path: 'nope.txt' }),
    };
    check(
      'git manage: file.show reads a file at HEAD and in the index, gives no content for a binary one, and refuses a missing file and a ref with a colon',
      shown.head.content === 'one\ntwo main\nthree\n' && shown.index.content === 'one\ntwo both\nthree\n' && shown.binary.binary && shown.binary.content === undefined && shown.colon.message.includes('not a ref') && shown.missing.code === 'NOT_FOUND',
      shown,
    );
    const continued = await call<GitOperationResult>('git.operation.continue');
    const [subject, parents] = (await sh('log', '-1', '--format=%s|%P')).stdout.trim().split('|');
    check(
      "git manage: resolved with edited content, one side and a deletion, the merge continues to a commit with git's message and those files, without an editor",
      announced && continued.status.operation === undefined && !continued.status.files.length && subject === "Merge branch 'side'" && parents.split(' ').length === 2 && (await read('a.txt')) === 'one\ntwo both\nthree\n' && (await fs.readFile(path.join(repo.folder, 'bin.dat'))).equals(Buffer.from([0, 1, 4])) && (await read('b.txt')) === null,
      { announced, status: continued.status, subject, parents },
    );

    // ---- A rebase, where ours and theirs swap, and a cherry-pick that is aborted ----
    await sh('checkout', '-q', 'topic');
    const topic = await repo.hash('topic');
    const main = await repo.hash('main');
    const rebasing = await call<GitOperationResult>('git.rebase', { onto: 'main' });
    const swapped = await call<GitConflict>('git.conflict.get', { path: 'a.txt' });
    await call('git.conflict.resolve', { path: 'a.txt', take: 'theirs' });
    const rebased = await call<GitOperationResult>('git.operation.continue');
    const [replayed, onto] = (await sh('log', '-2', '--format=%s|%H')).stdout.trim().split('\n').map((l) => l.split('|'));
    check(
      'git manage: in a rebase that stops ours is the branch rebased onto and theirs the commit replayed; taking theirs and continuing puts that commit on top of main',
      rebasing.status.operation === 'rebase' &&
        swapped.ours === 'one\ntwo both\nthree\n' &&
        swapped.theirs === 'one\ntwo topic\nthree\n' &&
        swapped.labels.ours === 'main' &&
        swapped.labels.theirs.endsWith('Topic edit (from topic)') &&
        swapped.commits.theirs === topic &&
        rebased.status.operation === undefined &&
        rebased.status.branch === 'topic' &&
        replayed[0] === 'Topic edit' &&
        onto[1] === main &&
        (await read('a.txt')) === 'one\ntwo topic\nthree\n',
      { swapped, status: rebased.status, replayed, onto },
    );
    const picking = await call<GitOperationResult>('git.cherryPick', { commits: ['side'] });
    const aborted = await call<GitOperationResult>('git.operation.abort');
    check(
      'git manage: a cherry-pick that conflicts waits as one, and abort puts the branch and the files back',
      picking.status.operation === 'cherry-pick' && picking.conflicts.includes('a.txt') && aborted.status.operation === undefined && !aborted.status.files.length && aborted.status.head === rebased.status.head && (await read('a.txt')) === 'one\ntwo topic\nthree\n',
      { picking: picking.conflicts, aborted: aborted.status },
    );

    // ---- Revert and reset ----
    const reverted = await call<GitOperationResult>('git.revert', { commit: 'HEAD' });
    const revertedText = await read('a.txt');
    const soft = await call<GitStatus>('git.reset', { ref: 'HEAD~1', mode: 'soft' });
    const hard = await call<GitStatus>('git.reset', { ref: 'HEAD', mode: 'hard' });
    check(
      'git manage: revert commits the undoing of a commit, reset soft takes that commit back with its change staged, and hard discards the change',
      reverted.status.head !== rebased.status.head && !reverted.status.files.length && revertedText === 'one\ntwo both\nthree\n' && soft.head === rebased.status.head && soft.files.map((f) => f.path + f.index).join() === 'a.txtM' && !hard.files.length && (await read('a.txt')) === 'one\ntwo topic\nthree\n',
      { reverted: reverted.status, revertedText, soft, hard },
    );
    const ruled = await withAgentsAllowed(t, ['git.push#force', 'git.reset#hard', 'git.branch.delete#force'], async () => ({
      force: await attempt(t, id, 'git.push', { remote: 'origin', branch: 'topic', forceWithLease: true }, 'mcp'),
      hard: await attempt(t, id, 'git.reset', { ref: 'HEAD~1', mode: 'hard' }, 'mcp'),
      delete: await attempt(t, id, 'git.branch.delete', { name: 'side', force: true }, 'mcp'),
      soft: await attempt(t, id, 'git.reset', { ref: 'HEAD', mode: 'soft' }, 'mcp'),
    }));
    check(
      'git manage: with agents allowed to write, rules on git.push#force, git.reset#hard and git.branch.delete#force still refuse those, while a soft reset goes through',
      [ruled.force, ruled.hard, ruled.delete].every((r) => r.code === 'MUTATION_BLOCKED' && r.reason === 'rule') && [ruled.force.action, ruled.hard.action, ruled.delete.action].join() === 'force,hard,force' && ruled.soft.ok,
      ruled,
    );

    // ---- Stash and discard ----
    await repo.write({ 'a.txt': 'stashed\n', 'new.txt': 'untracked\n' });
    events.clear();
    const pushed = await call<GitStatus>('git.stash.push', { message: 'wip', includeUntracked: true });
    const stashEvent = await events.saw(id, 'stashes');
    const [stash] = await call<GitStash[]>('git.stash.list');
    const inside = await call<{ files: GitDiffFile[] }>('git.stash.show', { index: 0 });
    const stale = [await refusal('git.stash.drop', { index: 0, hash: 'deadbeef' }), await refusal('git.stash.apply', { index: 0, hash: 'deadbeef' })];
    await call('git.stash.apply', { index: 0, hash: stash.hash });
    const back = [await read('a.txt'), await read('new.txt')];
    const left = await call<GitStash[]>('git.stash.drop', { index: 0, hash: stash.hash });
    check(
      'git manage: a change and a new file are stashed, listed and shown, brought back by apply, and the stash dropped, announced to the window',
      stashEvent && !pushed.files.length && stash.message === 'wip' && stash.branch === 'topic' && inside.files.map((f) => `${f.path} ${f.status}`).join() === 'a.txt modified,new.txt added' && back.join('') === 'stashed\nuntracked\n' && !left.length,
      { stashEvent, pushed: pushed.files, stash, inside: inside.files, back, left },
    );
    check('git manage: a stash that is no longer at its index is neither dropped nor applied', stale.every((r) => r.reason === 'stash-moved'), stale);

    // `n[x].txt` is a file name, never a glob that would take nx.txt with it.
    await repo.write({ 'n[x].txt': 'brackets\n', 'nx.txt': 'sibling\n', 'keep.log': 'ignored\n' });
    await call('git.discard', { paths: ['a.txt', 'new.txt', 'n[x].txt'] });
    const ignored = await refusal('git.discard', { paths: ['keep.log'] });
    const after = await Promise.all(['a.txt', 'new.txt', 'n[x].txt', 'nx.txt', 'keep.log'].map(read));
    check(
      'git manage: discard restores a tracked file and deletes the untracked ones named, never one a glob would match nor an ignored one',
      !ignored.ok && JSON.stringify(after) === JSON.stringify(['one\ntwo topic\nthree\n', null, null, 'sibling\n', 'ignored\n']),
      { ignored, after },
    );

    // ---- Tags ----
    const tag = await call<GitTag>('git.tag.create', { name: 'v2', message: 'Release two\n\nNotes.' });
    await call('git.tag.push', { remote: 'origin', name: 'v2' });
    const tags = await call<GitTag[]>('git.tag.delete', { name: 'v2' });
    check('git manage: an annotated tag is made, pushed to the remote, and deleted here only', tag.annotated && tag.subject === 'Release two' && tag.commit === hard.head && !tags.length && (await inBare('tag', '--list')).trim() === 'v2', { tag, tags });
  } finally {
    events.stop();
    await closeWorkspace(t, ws);
    await removeFolders(repo.folder, bare);
  }
};

export default section;
