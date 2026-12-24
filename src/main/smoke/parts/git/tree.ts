import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitStatus, WorkspaceInfo } from '@quiver/core';
import type { SmokeSection } from '../../part';
import { closeWorkspace, gitPanel, makeRepo, removeFolders, tempFolder } from './kit';

// Changed files as a tree (UI checks, with --shots), on a repository of its own opened as a second workspace: View as
// tree puts the files under their folders, and a folder's own actions reach exactly the files under it. Building,
// compacting and collapsing the tree is unit-tested (file-tree.test.ts).

const section: SmokeSection = async (t) => ({
  ui: async (u) => {
    const { check, run } = t;
    const { js, see, shot } = u;
    const { click, answer, open, leave } = gitPanel(t, u);
    const folder = await tempFolder('tree');
    const group = (g: string) => `[data-testid=git-group][data-group=${g}] + q-git-file-tree`;
    // Folder rows of a group as `path (count)`, and its file rows' paths, in the order drawn.
    const rowsOf = (g: string) =>
      js(
        `(() => { const t = document.querySelector(${JSON.stringify(group(g))}); return t ? [...t.querySelectorAll('[data-tree-row]')].map((r) => r.dataset.testid === 'git-folder' ? r.dataset.path + '/ (' + r.dataset.count + ')' : r.dataset.path).join() : null; })()`,
      );
    let ws: WorkspaceInfo | undefined;
    try {
      const files = (names: string[], text: string) => Object.fromEntries(names.map((name) => [name, text]));
      const tracked = ['src/a/x.ts', 'src/a/b/y.ts', 'docs/guide.md', 'root.txt'];
      for (const dir of ['src/a/b', 'docs']) await fs.mkdir(path.join(folder, dir), { recursive: true });
      const repo = await makeRepo(folder, files(tracked, 'one\n'));
      await repo.write({ ...files(tracked, 'one\ntwo\n'), ...files(['src/a/b/new1.ts', 'src/a/b/new2.ts'], 'new\n') });
      ws = await open(folder);
      await see(`!!document.querySelector('[data-testid=git-file][data-group=untracked][data-path="src/a/b/new2.ts"]')`);
      const list = await rowsOf('unstaged');
      await click('[data-testid=git-sidebar] [data-testid=git-file-layout]');
      await see(`!!document.querySelector('[data-testid=git-folder]')`);
      const tree = await rowsOf('unstaged');
      check(
        'git tree: View as tree puts the flat list of changes under their folders, each with its count',
        list === 'docs/guide.md,root.txt,src/a/b/y.ts,src/a/x.ts' && tree === 'docs/ (1),docs/guide.md,src/a/ (2),src/a/b/ (1),src/a/b/y.ts,src/a/x.ts,root.txt',
        { list, tree },
      );
      await shot('32ta-git-tree-sidebar-light');

      await click(`${group('unstaged')} [data-testid=git-folder][data-path="src/a"] [data-testid=git-folder-stage]`);
      const stagedShown = await see(`!!document.querySelector(${JSON.stringify(`${group('staged')} [data-testid=git-folder][data-path="src/a"]`)})`);
      const status = await run<GitStatus>('git.status', {}, ws.id);
      const staged = status.files.filter((f) => f.index !== '.' && f.index !== '?').map((f) => f.path);
      check('git tree: Stage all in folder stages exactly the changed files under it', stagedShown && staged.sort().join() === 'src/a/b/y.ts,src/a/x.ts', staged);

      await click(`${group('untracked')} [data-testid=git-folder][data-path="src/a/b"] [data-testid=git-folder-discard]`);
      const asked = await answer('Cancel');
      await see(`!document.querySelector('.fixed.inset-0')`);
      const kept = await fs.stat(path.join(folder, 'src/a/b/new1.ts')).then(() => true, () => false);
      check('git tree: Delete all in folder asks first, naming how many files and where, and Cancel keeps them', asked === 'Delete 2 files in src/a/b?' && kept, asked);
    } finally {
      await leave();
      await closeWorkspace(t, ws);
      await removeFolders(folder);
    }
  },
});

export default section;
