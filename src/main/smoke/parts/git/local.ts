import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitBranch, GitCommit, GitDiffFile, GitStatus, WorkspaceInfo } from '@quiver/core';
import { findGit, runToEnd } from '@quiver/core/node';
import type { RpcResult, SmokeSection } from '../../part';
import { closeWorkspace, gitEvents, removeFolders, tempFolder } from './kit';

// Git: the local repository through the git CLI, in a repository of its own made in a temporary folder. The workspace
// is a subfolder of it, so every path the commands give and take has to be relative to the repository. One journey
// (stage, commit, branch, checkout, push), then what agents may read of it and everything of the Git module's local,
// sync and account commands they are refused.

interface LogPage {
  commits: GitCommit[];
  hasMore: boolean;
}

const NOTES = 'sub/notes file.txt';
const REMOTE_IN_MESSAGE = 'https://bot:git-pw-12345@example.test/r.git';

const section: SmokeSection = async (t) => {
  const { check, run, mcpPort } = t;
  const folder = await tempFolder('local');
  const bare = await tempFolder('remote');
  const sh = (...args: string[]) => runToEnd(findGit() ?? 'git', args, { cwd: folder });
  const events = gitEvents(t);
  let ws: WorkspaceInfo | undefined;
  try {
    await sh('init', '-q', '-b', 'main');
    await sh('init', '-q', '--bare', '-b', 'main', bare);
    // Settings are written into the file: one git process each would be the slowest part of the set-up.
    await fs.appendFile(path.join(folder, '.git', 'config'), '[user]\n\tname = Smoke\n\temail = smoke@quiver.test\n[core]\n\tautocrlf = false\n');
    await sh('remote', 'add', 'origin', bare);
    await fs.mkdir(path.join(folder, 'sub'));
    await fs.writeFile(path.join(folder, NOTES), 'one\ntwo\n');
    await fs.writeFile(path.join(folder, 'other.txt'), 'other\n');
    ws = await run<WorkspaceInfo>('workspace.open', { path: path.join(folder, 'sub') }, null);
    const id = ws.id;

    const fresh = await run<GitStatus>('git.status', {}, id);
    await run('git.stage', { paths: [NOTES, 'other.txt'] }, id);
    const staged = await run<GitStatus>('git.unstage', { paths: ['other.txt'] }, id);
    const stagedDiff = await run<GitDiffFile[]>('git.diff', { staged: true }, id);
    const first = await run<GitCommit>('git.commit', { message: `#42 keep hash lines\n\n# see ${REMOTE_IN_MESSAGE}` }, id);
    const codes = (s: GitStatus) => s.files.map((f) => `${f.index} ${f.path}`);
    check(
      'git: in a subfolder workspace of a new repository, what is staged, less what is unstaged again, is committed with the message as written (# lines too), every path relative to the repository',
      fresh.branch === 'main' && fresh.head === null && codes(fresh).includes('? sub/') && codes(staged).includes(`A ${NOTES}`) && codes(staged).includes('? other.txt') &&
        stagedDiff.map((f) => `${f.path}:${f.status}:${f.additions}`).join() === `${NOTES}:added:2` && first.subject === '#42 keep hash lines' && first.body === `# see ${REMOTE_IN_MESSAGE}`,
      { fresh, staged: codes(staged), stagedDiff, first },
    );

    await fs.writeFile(path.join(folder, NOTES), 'one\nTWO\nthree\n');
    const working = await run<GitDiffFile[]>('git.diff', {}, id);
    await run('git.branch.create', { name: 'feat/x' }, id);
    await run('git.stage', { paths: [NOTES] }, id);
    const second = await run<GitCommit>('git.commit', { message: 'Edit notes' }, id);
    const branches = await run<GitBranch[]>('git.branch.list', {}, id);
    const page = await run<LogPage>('git.log', { ref: 'feat/x', path: NOTES, limit: 1 }, id);
    const shown = await run<{ commit: GitCommit; files: GitDiffFile[] }>('git.show', { ref: 'feat/x' }, id);
    const between = await run<GitDiffFile[]>('git.diff', { from: 'main', to: 'feat/x' }, id);
    check(
      'git: an edit shows in the working diff, and once committed on a new branch in the branch list, the log, the commit and the comparison of the two branches',
      working.length === 1 && working[0].additions === 2 && working[0].deletions === 1 && Boolean(working[0].patch?.includes('-two')) &&
        branches.some((b) => b.name === 'feat/x' && b.current && b.head === second.hash) && branches.some((b) => b.name === 'main' && !b.current && b.head === first.hash) &&
        page.commits.map((c) => c.hash).join() === second.hash && page.hasMore && shown.commit.hash === second.hash && shown.files[0]?.additions === 2 &&
        between.map((f) => f.path).join() === NOTES && Boolean(between[0].patch?.includes('+three')),
      { working, branches, page, shown: shown.commit.subject, between },
    );

    const back = await run<GitStatus>('git.checkout', { ref: 'main' }, id);
    const content = await fs.readFile(path.join(folder, NOTES), 'utf8');
    events.clear();
    await sh('checkout', '-q', 'feat/x');
    const watched = (await events.saw(id, 'status')) && (await events.saw(id, 'branches'));
    check('git: checkout switches the branch and its files, and one made in a terminal is announced by the watcher', back.branch === 'main' && content === 'one\ntwo\n' && watched, { branch: back.branch, content, events: events.seen });

    const pushed = await run<{ status: GitStatus }>('git.push', { remote: 'origin', branch: 'feat/x', setUpstream: true }, id);
    const onRemote = async () => (await runToEnd(findGit() ?? 'git', ['for-each-ref', '--format=%(refname) %(objectname)'], { cwd: bare })).stdout.trim();
    const remoteAfterPush = await onRemote();
    check('git: push sends the branch to its remote and tracks it there', pushed.status.upstream === 'origin/feat/x' && remoteAfterPush === `refs/heads/feat/x ${second.hash}`, { upstream: pushed.status.upstream, remoteAfterPush });

    // A remote is one the repository has, else git would fetch from any URL or folder into FETCH_HEAD; a branch is a
    // name, never a refspec, with which git would delete (`:feat/x`) or force (`+main:feat/x`).
    const refusals: string[] = [];
    for (const [command, input] of [
      ['git.fetch', { remote: 'https://example.invalid/other/repo.git' }],
      ['git.fetch', { remote: bare }],
      ['git.push', { remote: 'origin', branch: ':feat/x' }],
      ['git.push', { remote: 'origin', branch: '+main:feat/x' }],
      ['git.pull', { remote: 'origin', branch: 'feat/x:other' }],
    ] as const) {
      const out = await t.host.invoke(command, input, { caller: 'ui', workspaceId: id });
      refusals.push(out.ok ? 'ok' : out.error.message);
    }
    const fetchHead = await fs.stat(path.join(folder, '.git', 'FETCH_HEAD')).catch(() => null);
    check(
      'git: fetch refuses a URL or a folder as the remote, push and pull a refspec as the branch, and the remote is untouched',
      refusals.slice(0, 2).every((r) => r.includes('not a remote')) && refusals.slice(2).every((r) => r.includes('not a branch name')) && !fetchHead && (await onRemote()) === remoteAfterPush,
      refusals,
    );

    // Agents: reads go through, anything that changes the repository or reaches a remote waits for the user's permission.
    const rpc = async (name: string, args: unknown): Promise<{ failed: boolean; text: string }> => {
      const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp?workspace=${encodeURIComponent(ws!.path)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const { result } = (await res.json()) as RpcResult;
      return { failed: result?.isError === true, text: result?.content?.[0]?.text ?? '' };
    };
    const passed: string[] = [];
    for (const [tool, args] of [
      ['git_commit', { message: 'agent' }],
      ['git_checkout', { ref: 'main' }],
      ['git_stage', { paths: ['.'] }],
      ['git_push', {}],
      ['git_fetch', {}],
      ['git_branch_pull', {}],
      ['git_branch_sync', { names: ['feat/x'] }],
      ['git_branch_push', { name: 'feat/x' }],
      ['git_account_set', { account: 'smoke-user' }],
    ] as const) {
      const answer = await rpc(tool, args);
      if (!answer.failed || !answer.text.includes('MUTATION_BLOCKED')) passed.push(`${tool}: ${answer.text.slice(0, 200)}`);
    }
    const status = await rpc('git_status', {});
    const now = status.failed ? null : (JSON.parse(status.text) as GitStatus);
    check(
      'git: agents read the status, and committing, checking out, staging, pushing, fetching, syncing branches and choosing the GitHub account are refused them and change nothing',
      passed.length === 0 && now?.branch === 'feat/x' && now.head === second.hash && !codes(now).some((c) => c.startsWith('A')),
      { passed, status: status.text.slice(0, 200) },
    );
    const log = await rpc('git_log', {});
    const blame = await rpc('git_blame', { path: NOTES });
    check(
      'git: agents read the log and a blame, with the password of a URL in a commit message masked',
      !log.failed && log.text.includes('@example.test/r.git') && !log.text.includes('git-pw-12345') && !blame.failed && blame.text.includes(second.hash),
      { log: log.text.slice(0, 400), blame: blame.text.slice(0, 200) },
    );
  } finally {
    events.stop();
    await closeWorkspace(t, ws);
    await removeFolders(folder, bare);
  }
};

export default section;
