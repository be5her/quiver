import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostEvents, WorkspaceInfo } from '@quiver/core';
import { findGit, runToEnd } from '@quiver/core/node';
import type { FakeGhPr, FakeGhState } from '../../fake-gh';
import { until, type SmokeContext, type UiContext } from '../../part';

// What several Git sections need: a repository made with as few git processes as possible, calls that may be refused,
// the git.changed events, the state of the fake gh and the hands on the Git panel. Not a section itself.

type Files = Record<string, string | Buffer | null>;

/** By its real path: git gives long names back, while the temp folder can be an 8.3 one (`C:\Users\RUNNER~1` on CI). */
export async function tempFolder(name: string): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `quiver-smoke-git-${name}-`)));
}

/** A repository on `main` with one commit, "First commit", of `files` and a .gitignore that keeps Quiver's own folder out. */
export async function makeRepo(folder: string, files: Files) {
  const sh = (...args: string[]) => runToEnd(findGit() ?? 'git', args, { cwd: folder });
  const read = (name: string) => fs.readFile(path.join(folder, name), 'utf8').catch(() => null);
  /** Write files, or delete the ones given as null. */
  const write = async (changes: Files) => {
    for (const [name, content] of Object.entries(changes)) {
      if (content === null) await fs.rm(path.join(folder, name));
      else await fs.writeFile(path.join(folder, name), content);
    }
  };
  const commit = async (changes: Files, message: string) => {
    await write(changes);
    await sh('add', '--all');
    await sh('commit', '-q', '-m', message);
  };
  const config = path.join(folder, '.git', 'config');
  await fs.mkdir(folder, { recursive: true });
  await sh('init', '-q', '-b', 'main');
  // Written rather than set with `git config`, which is a process per value.
  await fs.appendFile(config, '[user]\n\tname = Smoke\n\temail = smoke@quiver.test\n[core]\n\tautocrlf = false\n[merge]\n\tconflictStyle = merge\n');
  await commit({ '.gitignore': '.quiver/\n*.log\n', ...files }, 'First commit');
  return { folder, config, sh, read, write, commit, hash: async (ref: string) => (await sh('rev-parse', ref)).stdout.trim() };
}

/** What a call that may be refused answered; `reason` and `action` are those of the error's details. */
export interface Attempt {
  ok: boolean;
  result?: unknown;
  code: string;
  message: string;
  reason?: string;
  action?: string;
}

export async function attempt(t: SmokeContext, workspaceId: string, command: string, input: unknown, caller: 'ui' | 'mcp' = 'ui'): Promise<Attempt> {
  const out = await t.host.invoke(command, input, { caller, workspaceId });
  if (out.ok) return { ok: true, result: out.result, code: '', message: '' };
  const details = (out.error.details ?? {}) as { reason?: string; action?: string };
  return { ok: false, code: out.error.code, message: out.error.message, reason: details.reason, action: details.action };
}

/** Run something with agents allowed to change data, but for what `deny` names. */
export async function withAgentsAllowed<T>(t: SmokeContext, deny: string[], work: () => Promise<T>): Promise<T> {
  const before = structuredClone(t.host.config.get().mcp);
  await t.run('config.update', { patch: { mcp: { ...before, permissions: { mode: 'allow', rules: deny.map((match) => ({ match, action: 'deny' as const })) } } } }, null);
  try {
    return await work();
  } finally {
    await t.run('config.update', { patch: { mcp: before } }, null);
  }
}

/** The git.changed events from here on, until `stop`. */
export function gitEvents(t: SmokeContext) {
  const seen: HostEvents['git.changed'][] = [];
  const emit = t.host.emit;
  t.host.emit = ((event, payload) => {
    if (event === 'git.changed') seen.push(payload as HostEvents['git.changed']);
    emit.call(t.host, event, payload);
  }) as typeof t.host.emit;
  return {
    seen,
    clear: () => void (seen.length = 0),
    saw: (workspaceId: string, reason: string) => until(() => seen.some((e) => e.workspaceId === workspaceId && e.reason === reason)),
    stop: () => void (t.host.emit = emit),
  };
}

export async function closeWorkspace(t: SmokeContext, ws: WorkspaceInfo | undefined): Promise<void> {
  if (!ws) return;
  await t.run('workspace.close', { id: ws.id }, null).catch(() => {});
  await t.run('workspace.forgetRecent', { path: ws.path }, null).catch(() => {});
}

export const removeFolders = async (...folders: string[]) => {
  for (const folder of folders) await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
};

// ---------- the fake gh ----------

export const REPO = 'smoke/quiver';

function pr(number: number, over: Partial<FakeGhPr>): FakeGhPr {
  return {
    number,
    title: `PR ${number}`,
    state: 'OPEN',
    isDraft: false,
    author: { login: 'smoke-user' },
    headRefName: `feat/${number}`,
    baseRefName: 'main',
    url: `https://github.com/${REPO}/pull/${number}`,
    createdAt: '2026-10-20T10:00:00Z',
    updatedAt: '2026-10-20T10:00:00Z',
    reviewDecision: '',
    labels: [],
    statusCheckRollup: [],
    body: '',
    additions: 0,
    deletions: 0,
    files: [],
    reviews: [],
    comments: [],
    reviewRequested: [],
    isCrossRepository: false,
    headRepositoryOwner: { login: 'smoke' },
    ...over,
  };
}

/** #1 is ours, reviewed, with a failed Actions job and a failed check from elsewhere; #2 is another's, waiting on our review, still building. */
export function ghState(login: string | null): FakeGhState {
  const job = (id: number) => `https://github.com/${REPO}/actions/runs/7/job/${id}`;
  const run = (name: string, conclusion: string, id: number) => ({ __typename: 'CheckRun', name, workflowName: 'CI', status: 'COMPLETED', conclusion, detailsUrl: job(id) });
  return {
    login,
    repo: REPO,
    defaultBranch: 'main',
    prs: [
      pr(1, {
        title: 'Add the parser',
        labels: [{ name: 'bug' }],
        statusCheckRollup: [run('build', 'SUCCESS', 70), run('test', 'FAILURE', 71)],
        body: 'Adds the parser.',
        files: [{ path: 'src/x.ts', additions: 2, deletions: 1 }],
        reviews: [{ author: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-20T11:00:00Z', body: 'Please fix' }],
        comments: [{ author: { login: 'reviewer' }, createdAt: '2026-10-20T11:01:00Z', body: 'And a test' }],
        reviewDecision: 'CHANGES_REQUESTED',
      }),
      pr(2, { title: 'Theirs', author: { login: 'other' }, reviewRequested: ['smoke-user'], reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [{ __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: '' }] }),
    ],
    checks: {
      1: [
        { name: 'build', state: 'SUCCESS', bucket: 'pass', link: job(70), workflow: 'CI', startedAt: '2026-10-20T10:00:00Z', completedAt: '2026-10-20T10:02:00Z' },
        { name: 'test', state: 'FAILURE', bucket: 'fail', link: job(71), workflow: 'CI', startedAt: '2026-10-20T10:00:00Z', completedAt: '2026-10-20T10:01:02Z' },
        { name: 'external', state: 'FAILURE', bucket: 'fail', link: 'https://ci.example.com/build/9', workflow: '' },
      ],
    },
    jobLogs: {
      71: ['test\tRun npm test\t2026-10-20T10:01:01.0000000Z \u001b[31mFAIL\u001b[0m src/x.test.ts > adds', 'test\tRun npm test\t2026-10-20T10:01:02.0000000Z ##[error]Process completed with exit code 1.', ''].join('\n'),
    },
    diffs: { 1: ['diff --git a/src/x.ts b/src/x.ts', 'index 1..2 100644', '--- a/src/x.ts', '+++ b/src/x.ts', '@@ -1 +1,2 @@', '-old', '+new', '+more', ''].join('\n') },
  };
}

/** Point Quiver at another gh; gives back what puts the previous one back. */
export function useGh(command: string): () => void {
  const previous = process.env.QUIVER_GH_PATH;
  process.env.QUIVER_GH_PATH = command;
  return () => {
    if (previous === undefined) delete process.env.QUIVER_GH_PATH;
    else process.env.QUIVER_GH_PATH = previous;
  };
}

// ---------- the panel ----------

const SET_INPUT = `(el, value) => { const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }`;

/** Finds, clicks and fills things in the window as a user would; a step that finds nothing throws, so the rest does not wait in vain. */
export function gitPanel(t: SmokeContext, { js, wait, see }: UiContext) {
  /** The element on screen: every open tab stays in the page, hidden. */
  const visible = (selector: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.offsetParent !== null)`;
  /** That, or one a row only shows while the pointer is over it. */
  const any = (selector: string) => `(${visible(selector)} ?? document.querySelector(${JSON.stringify(selector)}))`;
  const need = async (expression: string, what: string) => {
    if (!(await see(`Boolean(${expression})`))) throw new Error(`git panel: ${what} did not show`);
  };
  const click = async (selector: string) => {
    await need(`${any(selector)} && !${any(selector)}.disabled`, selector);
    await js(`${any(selector)}.click()`);
  };
  const fill = async (selector: string, value: string) => {
    await need(visible(selector), selector);
    await js(`(${SET_INPUT})(${visible(selector)}, ${JSON.stringify(value)})`);
  };
  /** Answer the dialog that has this button, typing `value` first when given; gives back its title. */
  const answer = async (label: string, value?: string): Promise<unknown> => {
    const button = `[...document.querySelectorAll('.fixed.inset-0 button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
    await need(button, `a dialog with ${label}`);
    const typed = value === undefined ? '' : `(${SET_INPUT})(document.querySelector('.fixed.inset-0 form').querySelector('input, textarea'), ${JSON.stringify(value)});`;
    return js(`(() => { ${typed} const title = document.querySelector('.fixed.inset-0 h2')?.textContent.trim(); ${button}.click(); return title; })()`);
  };
  const showWorkspace = (id: string) => click(`[data-testid=workspace-tab][data-drag-id="${id}"]`);
  /** Open a folder as a workspace with the Git sidebar on screen, in the light theme. */
  const open = async (folder: string): Promise<WorkspaceInfo> => {
    const ws = await t.run<WorkspaceInfo>('workspace.open', { path: folder }, null);
    await showWorkspace(ws.id);
    // Showing another workspace applies the system theme again.
    await wait(300);
    await js(`document.documentElement.classList.remove('dark')`);
    await click('[data-testid=activity-item][data-drag-id=git]');
    return ws;
  };
  /** Back to the shared workspace, with no dialog left open that would block every later part. */
  const leave = async () => {
    await js(`[...document.querySelectorAll('.fixed.inset-0 button')].find((b) => b.textContent.trim() === 'Cancel')?.click()`).catch(() => {});
    await showWorkspace(t.ws.id).catch(() => {});
    await wait(200);
  };
  return { visible, click, fill, answer, showWorkspace, open, leave };
}
