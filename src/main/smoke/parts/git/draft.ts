import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitPrDraft, WorkspaceInfo } from '@quiver/core';
import { writeFakeGh } from '../../fake-gh';
import type { SmokeSection } from '../../part';
import { REPO, closeWorkspace, gitPanel, makeRepo, removeFolders, tempFolder, useGh } from './kit';

// Git: a pull request description drafted from git alone (git.pr.draft), on a branch of two commits never pushed, with
// a github.com remote for gh. An agent drafts it with the repository's template and the labels gh lists; without gh,
// and with a template folder that is a link out of the repository, the draft is made without either. The UI hook opens
// the new pull request form on that branch, which fills itself and asks before replacing a typed title. Titles, labels,
// grouping and filling a template are unit-tested (pr-draft.test.ts).

const TEMPLATE = ['## What changed', '', '<!-- What, and why. -->', '', '## How it was verified', '', '- [ ] Tests', ''].join('\n');
const FILLED = ['## What changed', '', '<!-- What, and why. -->', '', '- Add the parser', '  It reads porcelain.', '- Document the parser', '', '## How it was verified', '', '- [ ] Tests', ''].join('\n');

const section: SmokeSection = async (t) => {
  const { check, run } = t;
  const folder = await tempFolder('draft');
  const ghDir = await tempFolder('draft-gh');
  const fake = await writeFakeGh(ghDir, { login: 'smoke-user', repo: REPO, defaultBranch: 'main', prs: [], checks: {}, jobLogs: {}, diffs: {}, repoLabels: ['bug', 'Enhancement'] });
  const template = path.join(folder, '.github', 'pull_request_template.md');
  const putTemplate = async () => {
    await fs.mkdir(path.dirname(template));
    await fs.writeFile(template, TEMPLATE);
  };
  let restoreGh = useGh(fake.command);
  const after = async () => {
    restoreGh();
    await removeFolders(folder, ghDir);
  };
  let ws: WorkspaceInfo | undefined;
  try {
    const { sh, commit, config } = await makeRepo(folder, { 'readme.txt': 'hi\n' });
    await fs.appendFile(config, `[remote "origin"]\n\turl = https://github.com/${REPO}.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
    // origin's main as a fetch would have left it.
    await sh('update-ref', 'refs/remotes/origin/main', 'main');
    await sh('checkout', '-q', '-b', 'feat/pr-draft');
    for (const dir of ['src', 'docs']) await fs.mkdir(path.join(folder, dir));
    await commit({ 'src/parser.ts': 'export const parse = () => 1;\n', 'readme.txt': 'hi\nthere\n' }, 'Add the parser\n\nIt reads porcelain.\n\nCo-Authored-By: Someone <someone@quiver.test>');
    await commit({ 'docs/parser.md': '# Parser\n' }, 'Document the parser');
    await putTemplate();

    ws = await run<WorkspaceInfo>('workspace.open', { path: folder }, null);
    const answer = await t.host.invoke('git.pr.draft', { includePatch: true }, { caller: 'mcp', workspaceId: ws.id });
    const draft = answer.ok ? (answer.result as GitPrDraft) : null;
    const labelCall = (await fake.calls()).find((c) => c.argv[0] === 'label' && c.argv[1] === 'list');
    check(
      "git draft: an agent drafts a branch never pushed against origin/main: title, commits, files, patch, the repository's template filled and the label gh lists for the branch prefix",
      draft?.head === 'feat/pr-draft' && draft.base === 'main' && draft.baseRef === 'origin/main' && draft.title === 'Pr draft' && draft.commits.map((c) => c.subject).join('|') === 'Add the parser|Document the parser' &&
        draft.files.map((f) => `${f.path}:${f.status}:${f.additions}`).join() === 'docs/parser.md:added:1,readme.txt:modified:1,src/parser.ts:added:1' && JSON.stringify(draft.stats) === JSON.stringify({ commits: 2, files: 3, additions: 3, deletions: 0 }) &&
        Boolean(draft.patch?.text.includes('+++ b/src/parser.ts')) && draft.templatePath === '.github/pull_request_template.md' && draft.body === FILLED && draft.labels.join() === 'Enhancement' && labelCall?.argv.includes(`github.com/${REPO}`) === true,
      answer.ok ? { ...draft, patch: undefined } : answer.error,
    );

    // No gh, and `.github` a link to a folder outside the repository, whose file would end up in a public description.
    process.env.QUIVER_GH_PATH = path.join(ghDir, 'no-such-gh.exe');
    await fs.rm(path.join(folder, '.github'), { recursive: true });
    await fs.mkdir(path.join(ghDir, 'outside'));
    await fs.writeFile(path.join(ghDir, 'outside', 'pull_request_template.md'), '## Summary\n\nOUTSIDE-SECRET\n');
    await fs.symlink(path.join(ghDir, 'outside'), path.join(folder, '.github'), 'junction');
    const plain = await run<GitPrDraft>('git.pr.draft', {}, ws.id).finally(() => fs.unlink(path.join(folder, '.github')));
    check(
      'git draft: a template behind a .github that links out of the repository is not read, and without gh the draft only lacks its labels',
      plain.template === null && plain.body.startsWith('## Summary\n\n- Add the parser') && plain.body.includes('## Changes') && !plain.body.includes('OUTSIDE-SECRET') && plain.labels.length === 0 && plain.commits.length === 2,
      { template: plain.template, labels: plain.labels, body: plain.body },
    );
    await putTemplate();
  } catch (err) {
    await closeWorkspace(t, ws);
    await after();
    throw err;
  }
  await closeWorkspace(t, ws);
  restoreGh();

  return {
    after,
    ui: async (u) => {
      const { js, wait, see, shot } = u;
      const { visible, click, fill, answer, open, leave } = gitPanel(t, u);
      const title = visible('[data-testid=git-pr-title]');
      const dialog = `document.querySelector('.fixed.inset-0 h2')`;
      let uiWs: WorkspaceInfo | undefined;
      restoreGh = useGh(fake.command);
      try {
        uiWs = await open(folder);
        await see(`document.querySelector('[data-testid=git-current-branch]')?.textContent.trim() === 'feat/pr-draft'`);
        await click('[data-testid=git-open-prs]');
        await click('[data-testid=git-pr-new]');

        const filled = await see(`${title}?.value === 'Pr draft' && ${visible('[data-testid=git-pr-labels]')}?.value === 'Enhancement'`);
        const form = (await js(`({ body: ${visible('[data-testid=git-pr-body]')}?.value, base: ${visible('[data-testid=git-pr-base]')}?.value, commits: ${visible('[data-testid=git-pr-draft-summary]')}?.getAttribute('data-commits') })`)) as { body: string; base: string; commits: string };
        check('git draft ui: the new pull request form fills itself from the branch: title, label, base and the filled template', filled && form.body === FILLED && form.base === 'main' && form.commits === '2', { filled, form });
        await shot('32pd-git-pr-draft-light');

        // A title the user typed is only replaced after asking.
        await fill('[data-testid=git-pr-title]', 'My own title');
        await wait(100);
        await click('[data-testid=git-pr-draft-fill]');
        const asked = await answer('Cancel');
        // The first dialog has to be gone, or Replace below would be pressed on it while it closes.
        await see(`!${dialog}`);
        const kept = await js(`${title}?.value`);
        await click('[data-testid=git-pr-draft-fill]');
        await answer('Replace');
        const replaced = await see(`${title}?.value === 'Pr draft'`);
        check('git draft ui: Draft from changes asks before replacing a typed title, and keeps it when told no', asked === 'Replace the title you wrote?' && kept === 'My own title' && replaced, { asked, kept, replaced });
      } finally {
        restoreGh();
        await leave();
        await closeWorkspace(t, uiWs);
      }
    },
  };
};

export default section;
