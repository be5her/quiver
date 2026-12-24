import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitBlame, WorkspaceInfo } from '@quiver/core';
import { until, type SmokeSection } from '../../part';
import { attempt, closeWorkspace, gitPanel, makeRepo, removeFolders, tempFolder } from './kit';

// Git blame, on a repository of its own in a temporary folder: greet.ts from the first commit, changed by Bob, renamed
// to hello.ts by Carl and reindented by Dee, with one line not committed yet. The host checks read the blame of the
// working tree, look through whitespace-only changes, and refuse what is outside the repository or no text; the UI
// checks open the Blame tab from the sidebar, go back past a commit and return, and open a line's commit. Agents
// reading a blame is in local.ts, the porcelain and the gutter labels are unit-tested.

const FIRST = ['export function greet(name) {', "  const greeting = 'Hello';", "  return greeting + ', ' + name;", '}', '', 'export const answer = 41;', ''].join('\n');
const SECOND = ['export function greet(name) {', "  const greeting = 'Hi';", "  return greeting + ', ' + name + '!';", '}', '', 'export const answer = 42;', "export const question = 'unknown';", ''].join('\n');
/** Dee's change is whitespace only: line 3 indented further. */
const FOURTH = SECOND.replace("  return greeting + ', ' + name + '!';", "    return greeting + ', ' + name + '!';");

const section: SmokeSection = async (t) => {
  const { check, run } = t;
  const folder = await tempFolder('blame');
  const { sh } = await makeRepo(folder, { 'greet.ts': FIRST });
  const write = (name: string, text: string) => fs.writeFile(path.join(folder, name), text);
  const commit = async (author: string, date: string, message: string) => {
    await sh('add', '-A');
    await sh('commit', '-q', `--author=${author} <${author.toLowerCase()}@quiver.test>`, `--date=${date}`, '-m', message);
  };
  const after = () => removeFolders(folder);

  let ws: WorkspaceInfo | undefined;
  /** The first commit, Bob's and Dee's; Carl's, the rename, has no line. */
  let [made, bob, dee] = ['', '', ''];
  try {
    await write('greet.ts', SECOND);
    await commit('Bob', '2026-02-01T00:00:00Z', 'Say hi and fix the answer');
    await fs.rename(path.join(folder, 'greet.ts'), path.join(folder, 'hello.ts'));
    await commit('Carl', '2026-03-01T00:00:00Z', 'Rename greet.ts to hello.ts');
    await write('hello.ts', FOURTH);
    await commit('Dee', '2026-04-01T00:00:00Z', 'Reindent');
    [made, bob, , dee] = (await sh('log', '--reverse', '--format=%H')).stdout.trim().split(/\r?\n/);
    await write('hello.ts', `${FOURTH}export const extra = true;\n`);

    ws = await run<WorkspaceInfo>('workspace.open', { path: folder }, null);
    const id = ws.id;
    const blame = (input: Record<string, unknown>) => run<GitBlame>('git.blame', input, id);
    const owners = (b: GitBlame) => b.lines.map((l) => l.commit);

    const now = await blame({ path: 'hello.ts' });
    const byBob = now.commits[bob];
    check(
      'git blame: each line of the working tree goes to the commit that last changed it, across a rename, with who made it and where to look before it; a line not committed yet has none',
      JSON.stringify(owners(now)) === JSON.stringify([made, bob, dee, made, made, bob, bob, null]) &&
        Object.keys(now.commits).length === 3 && byBob?.author === 'Bob' && byBob.authorTime === '2026-02-01T00:00:00.000Z' && byBob.summary === 'Say hi and fix the answer' && byBob.path === 'greet.ts' &&
        byBob.previous?.commit === made && byBob.previous.path === 'greet.ts',
      { owners: owners(now), byBob },
    );

    const ignored = await blame({ path: 'hello.ts', ignoreWhitespace: true });
    await write('.git-blame-ignore-revs', `# reformatting\n${dee}\n`);
    const throughFile = await blame({ path: 'hello.ts' });
    await fs.rm(path.join(folder, '.git-blame-ignore-revs'));
    check("git blame: ignoreWhitespace and the repository's .git-blame-ignore-revs each look through the reindent", owners(ignored)[2] === bob && owners(throughFile)[2] === bob, { ignored: owners(ignored), throughFile: owners(throughFile) });

    await write('binary.dat', 'a\0b');
    await write('big.txt', 'x'.repeat(2 * 1024 * 1024 + 10));
    await fs.symlink(t.hooksFolder, path.join(folder, 'out'), 'junction');
    const refusals: Record<string, string> = {};
    for (const [name, input] of Object.entries({
      outside: { path: '../outside.txt' },
      outsideAtRef: { path: '../outside.txt', ref: 'HEAD' },
      linkedOut: { path: 'out/x.txt' },
      binary: { path: 'binary.dat' },
      big: { path: 'big.txt' },
    })) {
      const out = await attempt(t, id, 'git.blame', input);
      refusals[name] = out.ok ? 'blamed' : (out.reason ?? out.message);
    }
    for (const name of ['binary.dat', 'big.txt', 'out']) await fs.unlink(path.join(folder, name));
    check(
      'git blame: a path outside the repository (at a ref and through a linked folder too), a binary file and one over 2 MB are refused',
      ['outside', 'outsideAtRef', 'linkedOut'].every((n) => refusals[n].includes('not a file inside the repository')) && refusals.binary === 'binary' && refusals.big === 'too-large',
      refusals,
    );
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
      const { visible, click, open, leave } = gitPanel(t, u);
      const rightClick = (el: string) =>
        js(`(() => { const el = ${el}; if (!el) return false; const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + r.height / 2 })); return true; })()`);
      const tab = visible('[data-testid=git-blame-tab]');
      /** The gutter markers of the blame tab on screen, one per line (the gutter's hidden spacer left out). */
      const marks = `[...(${tab}?.querySelectorAll('.cm-lineMarker') ?? [])].filter((m) => m.closest('.cm-gutterElement')?.style.visibility !== 'hidden')`;
      /** The blame tab on screen: its path, ref and each gutter marker's text and commit. */
      const state = () =>
        js(`(() => { const t = ${tab}; return t ? { path: t.getAttribute('data-path'), ref: t.getAttribute('data-ref'), loaded: t.getAttribute('data-loaded') === 'true', markers: ${marks}.map((m) => [m.textContent, m.getAttribute('data-id') ?? null]) } : null; })()`) as Promise<{
          path: string;
          ref: string;
          loaded: boolean;
          markers: [string, string | null][];
        } | null>;
      const shownAs = (file: string, ref: string, lines: number) =>
        until(async () => {
          const s = await state();
          return s?.path === file && s.ref === ref && s.loaded && s.markers.length === lines;
        });
      let uiWs: WorkspaceInfo | undefined;
      try {
        uiWs = await open(folder);
        const row = `document.querySelector('[data-testid=git-file][data-group=unstaged][data-path="hello.ts"]')`;
        await see(`!!${row}`);
        await rightClick(row);
        await click('[data-testid=git-menu-blame]');
        const opened = await shownAs('hello.ts', '', 8);
        const first = await state();
        const texts = first?.markers.map((m) => m[0]) ?? [];
        check(
          'git blame ui: the file menu of the sidebar opens Blame, each line marked with its commit, each run of lines labelled once',
          opened && JSON.stringify(first?.markers.map((m) => m[1])) === JSON.stringify([made, bob, dee, made, made, bob, bob, null]) && texts[0].startsWith(`${made.slice(0, 7)} Smoke`) && texts[4] === '' && texts[7] === 'Not committed yet',
          first,
        );
        await shot('32ba-git-blame-light');

        await rightClick(`(${marks})[1]`);
        await click('[data-testid=git-blame-menu-before]');
        const beforeShown = await shownAs('greet.ts', made, 6);
        const before = await state();
        await click('[data-testid=git-blame-back]');
        const returned = await shownAs('hello.ts', '', 8);
        check("git blame ui: Blame before this commit follows the rename to the file as it was before it, and Back returns", beforeShown && Boolean(before?.markers.every((m) => m[1] === made)) && returned, { before, returned });

        await js(`(${marks})[1]?.click()`);
        const diff = visible('[data-testid=git-diff-tab]');
        const commitShown = await see(`${diff}?.getAttribute('data-kind') === 'commit' && ${diff}?.getAttribute('data-path') === 'greet.ts'`);
        check("git blame ui: a click on a marker opens the line's commit, on the file's path there", commitShown);
      } finally {
        await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {});
        await leave();
        await closeWorkspace(t, uiWs);
      }
    },
  };
};

export default section;
