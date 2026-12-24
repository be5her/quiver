import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GhStatus, GitDiffFile, GitPrCheckWithLog, GitPullRequest, GitPullRequestDetail, GitStatus, WorkspaceInfo } from '@quiver/core';
import { writeFakeGh } from '../../fake-gh';
import type { SmokeSection } from '../../part';
import { REPO, attempt, closeWorkspace, ghState, gitEvents, makeRepo, removeFolders, tempFolder, useGh } from './kit';

// Git: pull requests through gh, against a fake gh (fake-gh.ts) pointed at with QUIVER_GH_PATH, in a repository of its
// own whose origin is first on GitLab and then on github.com: what is missing before gh can be used, reading a failing
// pull request, creating one from a fork, and checking one out. Agents meet the gate of the writes in manage.ts.

/** What every call must pass as --repo: with the host, so GH_HOST cannot send it to a GitHub Enterprise namesake. */
const REPO_ARG = `github.com/${REPO}`;

const section: SmokeSection = async (t) => {
  const { check, run } = t;
  const ghDir = await tempFolder('gh');
  const repo = await makeRepo(await tempFolder('pr'), { 'readme.txt': 'hi\n' });
  const fake = await writeFakeGh(ghDir, ghState(null));
  const restoreGh = useGh(path.join(ghDir, 'no-such-gh.exe'));
  const events = gitEvents(t);
  let ws: WorkspaceInfo | undefined;
  try {
    await repo.sh('remote', 'add', 'origin', 'https://oauth2:glpat-smoke-token@gitlab.com/smoke/quiver.git');
    ws = await run<WorkspaceInfo>('workspace.open', { path: repo.folder }, null);
    const id = ws.id;
    const status = () => run<GhStatus>('git.pr.status', {}, id);
    const refusal = (command: string, input: unknown) => attempt(t, id, command, input);

    // ---- What is missing before gh can be used ----
    const missing = await status();
    let batch: GhStatus | null = null;
    if (process.platform === 'win32') {
      // A gh.cmd would need a shell to run, so it never does.
      process.env.QUIVER_GH_PATH = path.join(ghDir, 'gh.cmd');
      await fs.writeFile(process.env.QUIVER_GH_PATH, '@echo off\r\n');
      batch = await status();
    }
    process.env.QUIVER_GH_PATH = fake.command;
    const signedOut = await status();
    await fake.update((s) => void (s.login = 'smoke-user'));
    const elsewhere = await status();
    const listElsewhere = await refusal('git.pr.list', {});
    check(
      'git pr: the status says what is missing: gh itself, a gh.exe rather than a batch file (which is not run), a sign-in, a remote on GitHub',
      !missing.installed && (missing.message ?? '').includes('was not found') &&
        (batch === null || (!batch.installed && (batch.message ?? '').includes('batch file'))) &&
        signedOut.installed && !signedOut.authenticated && (signedOut.message ?? '').includes('gh auth login') &&
        elsewhere.authenticated && !elsewhere.repo && (elsewhere.message ?? '').includes('No remote of this repository is on GitHub'),
      { missing, batch, signedOut, elsewhere },
    );
    check('git pr: naming the remote that is not on GitHub leaves out the token in its URL', listElsewhere.code === 'NOT_FOUND' && listElsewhere.message.includes('gitlab.com') && !`${elsewhere.message} ${listElsewhere.message}`.includes('glpat-smoke-token'), listElsewhere);

    // ---- Reading ----
    await repo.sh('remote', 'set-url', 'origin', `https://github.com/${REPO}.git`);
    const ready = await status();
    const open = await run<GitPullRequest[]>('git.pr.list', {}, id);
    const waiting = await run<GitPullRequest[]>('git.pr.list', { filter: 'review-requested' }, id);
    check(
      'git pr: signed in, the open pull requests are listed with their checks and review, or only those waiting on my review',
      ready.user === 'smoke-user' && ready.repo === REPO && open.map((p) => `${p.number} ${p.checks.state} ${p.reviewDecision}`).join() === '2 pending review_required,1 failure changes_requested' && waiting.map((p) => p.number).join() === '2',
      { ready, open, waiting },
    );
    const detail = await run<GitPullRequestDetail>('git.pr.get', { number: 1 }, id);
    const diff = await run<GitDiffFile[]>('git.pr.diff', { number: 1 }, id);
    const checks = await run<GitPrCheckWithLog[]>('git.pr.checks', { number: 1, failedLogs: true }, id);
    const failed = checks.find((c) => c.name === 'test');
    check(
      'git pr: a failing one gives its description, conversation, diff and checks (gh exits 1) with the end of the failed log, or where that is for a check that is no Actions job',
      detail.body === 'Adds the parser.' &&
        detail.reviews[0]?.body === 'Please fix' &&
        detail.comments[0]?.body === 'And a test' &&
        Boolean(diff[0]?.patch?.includes('+more')) &&
        checks.map((c) => c.state).join() === 'success,failure,failure' &&
        Boolean(failed?.log?.includes('FAIL src/x.test.ts > adds')) &&
        Boolean(checks[2].logError?.includes('Not a GitHub Actions job')),
      { detail, diff, checks },
    );
    // The first refresh takes a baseline.
    events.clear();
    const baseline = await run<{ changed: boolean }>('git.pr.refresh', { force: true }, id);
    await fake.update((s) => void (s.prs[1].statusCheckRollup = [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }]));
    const limited = await run<{ changed: boolean }>('git.pr.refresh', {}, id);
    const moved = await run<{ changed: boolean }>('git.pr.refresh', { force: true }, id);
    check(
      'git pr: refresh announces that a check finished, and asks gh at most every 30 s unless forced',
      !baseline.changed && !limited.changed && moved.changed && events.seen.filter((e) => e.reason === 'prs' && e.workspaceId === id).length === 1,
      { baseline, limited, moved, events: events.seen },
    );

    // ---- Creating, from a branch pushed nowhere, elsewhere and to a fork ----
    await repo.sh('checkout', '-q', '-b', 'feat/new');
    const config = `${await fs.readFile(repo.config, 'utf8')}[remote "lab"]\n\turl = https://gitlab.com/smoke/quiver.git\n[remote "fork"]\n\turl = git@github.com:forker/quiver.git\n`;
    const track = (remote: string, branch: string) => fs.writeFile(repo.config, `${config}[branch "feat/new"]\n\tremote = ${remote}\n\tmerge = refs/heads/${branch}\n`);
    const commaLabel = await refusal('git.pr.create', { title: 'New', labels: ['needs review, urgent'] });
    const unpushed = await refusal('git.pr.create', { title: 'New' });
    // What `git checkout -b feat/new origin/main` sets: it says nothing about feat/new being pushed.
    await track('origin', 'main');
    const tracksBase = await refusal('git.pr.create', { title: 'New', base: 'main' });
    await track('lab', 'feat/new');
    const onGitlab = await refusal('git.pr.create', { title: 'New' });
    const creates = async () => (await fake.calls()).filter((c) => c.argv[0] === 'pr' && c.argv[1] === 'create');
    check(
      'git pr: create is refused before gh for a branch never pushed, one that only tracks its base, one pushed to GitLab, and a label gh would split',
      commaLabel.message.includes('comma') && unpushed.message.includes('has not been pushed') && tracksBase.message.includes('has not been pushed') && onGitlab.message.includes('upstream is not on GitHub') && !(await creates()).length,
      { commaLabel, unpushed, tracksBase, onGitlab },
    );
    await track('fork', 'feat/new');
    events.clear();
    const created = await run<GitPullRequest>('git.pr.create', { title: '--draft is part of the title', body: 'Line one\n--label=x\n', draft: true, labels: ['enhancement'] }, id);
    const [createCall] = await creates();
    check(
      'git pr: create opens the pull request from the fork branch, title and body kept literal, and announces it',
      created.title === '--draft is part of the title' && created.draft && created.labels.join() === 'enhancement' && Boolean(createCall?.argv.includes('--head=forker:feat/new')) && createCall?.stdin === 'Line one\n--label=x\n' && (await events.saw(id, 'prs')),
      { created, createCall },
    );

    // ---- Checking out: a fork's branch brings its own .quiver/ ----
    await fake.update((s) => Object.assign(s.prs[0], { isCrossRepository: true, headRepositoryOwner: { login: 'forker' } }));
    const fork = await refusal('git.pr.checkout', { number: 1 });
    const calls = await fake.calls();
    events.clear();
    const checkedOut = await run<GitStatus>('git.pr.checkout', { number: 2 }, id);
    check(
      "git pr: checkout switches to the pull request's branch and announces it, but refuses a fork's, whose .quiver/ could start commands, before gh fetches anything",
      fork.reason === 'fork' && fork.message.includes('forker') && !calls.some((c) => c.argv[0] === 'pr' && c.argv[1] === 'checkout') && checkedOut.branch === 'feat/2' && (await events.saw(id, 'status')) && (await events.saw(id, 'branches')),
      { fork, checkedOut },
    );

    const repoCalls = (await fake.calls()).filter((c) => c.argv[0] === 'pr' || c.argv[0] === 'run');
    // By their real paths: the fake sees its folder as Windows gave it.
    const real = (p: string) => fs.realpath(p).then((r) => r.toLowerCase(), () => p.toLowerCase());
    const root = await real(repo.folder);
    const wrong: unknown[] = [];
    for (const c of repoCalls) if (c.argv[c.argv.indexOf('--repo') + 1] !== REPO_ARG || (await real(c.cwd)) !== root) wrong.push(c);
    check('git pr: every gh call names the repository with --repo (host included) and runs in the repository root', repoCalls.length > 10 && !wrong.length, { calls: repoCalls.length, wrong });
  } finally {
    events.stop();
    restoreGh();
    await closeWorkspace(t, ws);
    await removeFolders(repo.folder, ghDir);
  }
};

export default section;
