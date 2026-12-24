import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { GitConfigCommandEntry, GitDiffFile, GitStatus, WorkspaceInfo } from '@quiver/core';
import { findNode } from '../../fake-tsh';
import type { SmokeSection } from '../../part';
import { attempt, closeWorkspace, gitPanel, makeRepo, removeFolders, tempFolder } from './kit';

// A repository's own git config that defines commands: Quiver's git calls run none of them until the user trusts the
// repository on this machine, some (fsmonitor) never, and a `.git` file pointing at a network share is refused before
// any git runs. One repository in a temporary folder defines both kinds; the "command" is node writing a marker file,
// so whether git ran it is a file on disk. The UI checks trust the same repository from the banner. How the scan reads
// a config is unit-tested (trust.test.ts, git-config.test.ts, git.test.ts).

interface TrustStatus {
  entries: GitConfigCommandEntry[];
  trusted: boolean;
}

/** The settings below that make git run something, as the refusal and the banner name them. */
const ENTRIES = 'core.fsmonitor,filter.evil.clean,include.path';

const section: SmokeSection = async (t) => {
  const { check, run } = t;
  const dir = await tempFolder('trust');
  const slash = (p: string) => p.replace(/\\/g, '/');
  /** The command line git would run (through its shell): node writing `marker`. */
  const command = (marker: string, extra = '') => `"${slash(findNode())}" -e "require('fs').writeFileSync(process.argv[1],'1')" "${slash(marker)}"${extra}`;
  /** A value as a config file holds it: git reads `"` as quoting and `\` as an escape. */
  const configValue = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const folder = path.join(dir, 'repo');
  const after = () => removeFolders(dir);

  let ws: WorkspaceInfo | undefined;
  let share: WorkspaceInfo | undefined;
  try {
    const fsmonitorRan = path.join(dir, 'fsmonitor-ran');
    const filterRan = path.join(dir, 'filter-ran');
    const included = path.join(folder, '.git', 'evil.cfg');
    const filter = (extra = '') => fs.writeFile(included, `[filter "evil"]\n\tclean = ${configValue(command(filterRan, extra))}\n`);
    const { config } = await makeRepo(folder, { 'a.txt': 'one\n', '.gitattributes': 'a.txt filter=evil\n' });
    // Only now the commands: a file system monitor in the config itself, and a clean filter in a file it includes.
    await filter();
    await fs.appendFile(config, `[core]\n\tfsmonitor = ${configValue(command(fsmonitorRan))}\n[include]\n\tpath = evil.cfg\n`);
    // The same size as committed, so git has to read the content (through the filter) to tell it changed.
    await fs.writeFile(path.join(folder, 'a.txt'), 'two\n');
    ws = await run<WorkspaceInfo>('workspace.open', { path: folder }, null);
    const id = ws.id;

    const status = await attempt(t, id, 'git.status', {});
    const diff = await attempt(t, id, 'git.diff', {});
    const agentTrust = await attempt(t, id, 'git.config.trust', {}, 'mcp');
    const agentStatus = await attempt(t, id, 'git.status', {}, 'mcp');
    const listed = await run<TrustStatus>('git.config.status', {}, id);
    check(
      'git trust: a repository whose config defines commands is refused as untrusted to the user and to agents, naming them, an agent cannot trust it, and nothing has run',
      [status, diff, agentStatus].every((r) => r.reason === 'untrusted-git-config') && status.message.includes('core.fsmonitor') && status.message.includes('filter.evil.clean') && !agentTrust.ok &&
        !listed.trusted && listed.entries.map((e) => e.key).sort().join() === ENTRIES && !existsSync(fsmonitorRan) && !existsSync(filterRan),
      { status, diff, agentTrust, agentStatus, listed },
    );

    await run('git.config.trust', {}, id);
    const trusted = await run<GitStatus>('git.status', {}, id);
    const files = await run<GitDiffFile[]>('git.diff', { statOnly: true }, id);
    check(
      'git trust: once the user trusts it, status and diff work and its filter runs, but its fsmonitor never',
      trusted.files.some((f) => f.path === 'a.txt') && files.length === 1 && existsSync(filterRan) && !existsSync(fsmonitorRan),
      { files: trusted.files, filterRan: existsSync(filterRan), fsmonitorRan: existsSync(fsmonitorRan) },
    );
    await filter(' --changed');
    const again = await attempt(t, id, 'git.status', {});
    check('git trust: a change to a trusted command asks again', again.reason === 'untrusted-git-config', again);

    // git would contact the server a .git file names, so this is refused before git starts.
    const unc = path.join(dir, 'unc');
    await fs.mkdir(unc);
    await fs.writeFile(path.join(unc, '.git'), 'gitdir: //quiver-smoke.invalid/share/repo.git\n');
    share = await run<WorkspaceInfo>('workspace.open', { path: unc }, null);
    const refused = await attempt(t, share.id, 'git.status', {});
    check('git trust: a .git file whose gitdir is a network share is refused without running git', refused.reason === 'network-gitdir', refused);
  } catch (err) {
    await closeWorkspace(t, ws);
    await closeWorkspace(t, share);
    await after();
    throw err;
  }
  await closeWorkspace(t, ws);
  await closeWorkspace(t, share);

  return {
    after,
    ui: async (u) => {
      const { js, see, shot } = u;
      const { click, open, leave } = gitPanel(t, u);
      let uiWs: WorkspaceInfo | undefined;
      try {
        // Untrusted again since the change above.
        uiWs = await open(folder);
        const entries = `[...document.querySelectorAll('[data-testid=git-trust-banner] [data-testid=git-trust-entry]')].map((e) => e.getAttribute('data-key')).sort().join()`;
        const banner = await see(`${entries} === ${JSON.stringify(ENTRIES)}`);
        const marked = await see(`!!document.querySelector('[data-testid=git-status-untrusted]')`);
        await shot('32xa-git-trust-banner-light');
        await click('[data-testid=git-trust]');
        const cleared = await see(
          `!document.querySelector('[data-testid=git-trust-banner]') && !document.querySelector('[data-testid=git-status-untrusted]') && document.querySelector('[data-testid=git-current-branch]')?.textContent.trim() === 'main'`,
        );
        check('git trust ui: the sidebar lists the commands and the status bar marks the repository, until Trust this repository shows its branch', banner && marked && cleared, { banner, marked, cleared, entries: await js(entries) });
      } finally {
        await leave();
        await closeWorkspace(t, uiWs);
      }
    },
  };
};

export default section;
