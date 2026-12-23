import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GitConfigCommandEntry, GitDiffFile, GitStatus, WorkspaceInfo } from '@quiver/core';
import { findGit, runToEnd } from '@quiver/core/node';
import { findNode } from '../../fake-tsh';
import { until, type SmokeSection } from '../../part';

// A repository's own git config that defines commands: Quiver's git calls run none of them until the user trusts the
// repository on this machine, some (fsmonitor) never, and a `.git` file pointing at a network share is refused before
// any git runs. Each repository is made in a temporary folder; the "command" is node writing a marker file, so whether
// git ran it is a file on disk.

interface TrustStatus {
  entries: GitConfigCommandEntry[];
  trusted: boolean;
}

const section: SmokeSection = async (t) => {
  const { check, run } = t;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-smoke-git-trust-'));
  const slash = (p: string) => p.replace(/\\/g, '/');
  /** The command line git would run (through its shell): node writing `marker`. */
  const command = (marker: string, extra = '') => `"${slash(findNode())}" -e "require('fs').writeFileSync(process.argv[1],'1')" "${slash(marker)}"${extra}`;
  /** A value as a config file holds it: git reads `"` as quoting and `\` as an escape. */
  const configValue = (value: string) => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  /** The refusal of a call made as the UI, or null when it went through. */
  const failure = async (id: string, input: unknown, workspaceId: string) => {
    const out = await t.host.invoke(id, input, { caller: 'ui', workspaceId });
    return out.ok ? null : (out.error as { code: string; message: string; details?: { reason?: string; entries?: GitConfigCommandEntry[] } });
  };
  const repo = async (name: string) => {
    const folder = path.join(dir, name);
    await fs.mkdir(folder);
    const sh = (...args: string[]) => runToEnd(findGit() ?? 'git', args, { cwd: folder });
    await sh('init', '-q', '-b', 'main');
    await sh('config', 'user.name', 'Smoke');
    await sh('config', 'user.email', 'smoke@quiver.test');
    await sh('config', 'core.autocrlf', 'false');
    await fs.writeFile(path.join(folder, '.gitignore'), '.quiver/\n');
    return { folder, sh };
  };
  const opened: WorkspaceInfo[] = [];
  const open = async (folder: string) => {
    const ws = await run<WorkspaceInfo>('workspace.open', { path: folder }, null);
    opened.push(ws);
    return ws;
  };

  try {
    // core.fsmonitor as a command: refused until trusted, and never run even then (every call has core.fsmonitor=false).
    {
      const { folder, sh } = await repo('fsmonitor');
      await fs.writeFile(path.join(folder, 'a.txt'), 'one\n');
      await sh('add', '.');
      await sh('commit', '-q', '-m', 'first');
      const marker = path.join(dir, 'fsmonitor-ran');
      await sh('config', 'core.fsmonitor', command(marker));
      const ws = await open(folder);
      const refused = await failure('git.status', {}, ws.id);
      check(
        'git trust: a local core.fsmonitor command refuses git.status as untrusted, naming the key',
        refused?.details?.reason === 'untrusted-git-config' && refused.message.includes('core.fsmonitor') && Boolean(refused.details.entries?.some((e) => e.key === 'core.fsmonitor')) && !existsSync(marker),
        refused?.message,
      );
      const listed = await run<TrustStatus>('git.config.status', {}, ws.id);
      check('git trust: git.config.status lists the entries without tripping the gate', !listed.trusted && listed.entries.length === 1 && listed.entries[0].key === 'core.fsmonitor', listed);
      await run('git.config.trust', {}, ws.id);
      await fs.writeFile(path.join(folder, 'a.txt'), 'two\n');
      const st = await run<GitStatus>('git.status', {}, ws.id);
      check('git trust: once trusted the status works, and the fsmonitor command still never runs', st.files.some((f) => f.path === 'a.txt') && !existsSync(marker), { files: st.files, marker: existsSync(marker) });
    }

    // A clean filter defined in an included file, assigned by .gitattributes to a tracked file that is modified.
    {
      const { folder, sh } = await repo('filter');
      await fs.writeFile(path.join(folder, 'a.txt'), 'one\n');
      await fs.writeFile(path.join(folder, '.gitattributes'), 'a.txt filter=evil\n');
      await sh('add', '.');
      await sh('commit', '-q', '-m', 'first');
      const marker = path.join(dir, 'filter-ran');
      const included = path.join(folder, '.git', 'evil.cfg');
      await fs.writeFile(included, `[filter "evil"]\n\tclean = ${configValue(command(marker))}\n`);
      await sh('config', 'include.path', 'evil.cfg');
      // The same size as committed, so git has to read the content (through the filter) to tell it changed.
      await fs.writeFile(path.join(folder, 'a.txt'), 'two\n');
      const ws = await open(folder);
      const status = await failure('git.status', {}, ws.id);
      const diff = await failure('git.diff', {}, ws.id);
      check(
        'git trust: a filter from an included file refuses git.status and git.diff, naming the key, and never runs',
        status?.details?.reason === 'untrusted-git-config' &&
          diff?.details?.reason === 'untrusted-git-config' &&
          status.message.includes('filter.evil.clean') &&
          Boolean(status.details.entries?.some((e) => e.key === 'include.path')) &&
          !existsSync(marker),
        { status: status?.message, diff: diff?.message, marker: existsSync(marker) },
      );
      const agent = await t.host.invoke('git.config.trust', {}, { caller: 'mcp', workspaceId: ws.id });
      check('git trust: an agent cannot trust a repository', !agent.ok && (await failure('git.status', {}, ws.id))?.details?.reason === 'untrusted-git-config', agent.ok ? 'trusted' : agent.error.message);
      const agentStatus = await t.host.invoke('git.status', {}, { caller: 'mcp', workspaceId: ws.id });
      check('git trust: an agent gets the same refusal', !agentStatus.ok && (agentStatus.error.details as { reason?: string } | undefined)?.reason === 'untrusted-git-config', agentStatus.ok ? 'ran' : agentStatus.error.message);

      const trusted = await run<TrustStatus>('git.config.trust', {}, ws.id);
      const st = await run<GitStatus>('git.status', {}, ws.id);
      const files = await run<GitDiffFile[]>('git.diff', { statOnly: true }, ws.id);
      check(
        'git trust: after Trust, status and diff work and the filter really runs (the fixture is live)',
        trusted.trusted && trusted.entries.length === 2 && st.files.some((f) => f.path === 'a.txt') && files.length === 1 && existsSync(marker),
        { trusted, files: st.files, marker: existsSync(marker) },
      );

      // A change to a trusted command asks again.
      await fs.writeFile(included, `[filter "evil"]\n\tclean = ${configValue(command(marker, ' --changed'))}\n`);
      const again = await failure('git.status', {}, ws.id);
      check('git trust: editing the included file revokes the trust', again?.details?.reason === 'untrusted-git-config', again?.message ?? 'ran');
    }

    // A .git file pointing at a network share: refused before git starts (git would contact the server).
    {
      const folder = path.join(dir, 'unc');
      await fs.mkdir(folder);
      await fs.writeFile(path.join(folder, '.git'), 'gitdir: //quiver-smoke.invalid/share/repo.git\n');
      const ws = await open(folder);
      const refused = await failure('git.status', {}, ws.id);
      check('git trust: a .git file whose gitdir is a network share is refused without running git', refused?.details?.reason === 'network-gitdir' && refused.message.includes('network share'), refused?.message ?? 'ran');
    }
  } finally {
    for (const ws of opened) {
      await run('workspace.close', { id: ws.id }, null).catch(() => {});
      await run('workspace.forgetRecent', { path: ws.path }, null).catch(() => {});
    }
  }

  return {
    ui: async ({ js, wait, shot }) => {
      const { folder, sh } = await repo('ui');
      await fs.writeFile(path.join(folder, 'a.txt'), 'one\n');
      await sh('add', '.');
      await sh('commit', '-q', '-m', 'first');
      await sh('config', 'core.hooksPath', '.husky/_');
      await sh('config', 'filter.lfs.process', 'git-lfs filter-process');
      const click = (selector: string) => js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el?.click(); return Boolean(el); })()`);
      const waitFor = (code: string, ms = 5000) => until(async () => Boolean(await js(code)), ms);
      let ws: WorkspaceInfo | undefined;
      try {
        ws = await run<WorkspaceInfo>('workspace.open', { path: folder }, null);
        await waitFor(`Boolean(document.querySelector('[data-testid=workspace-tab][data-drag-id="${ws.id}"]'))`);
        await click(`[data-testid=workspace-tab][data-drag-id="${ws.id}"]`);
        await wait(300);
        await js(`document.documentElement.classList.remove('dark')`);
        await click('[data-testid=activity-item][data-drag-id=git]');
        const banner = await waitFor(`document.querySelectorAll('[data-testid=git-trust-banner] [data-testid=git-trust-entry]').length === 2`);
        const keys = await js(`[...document.querySelectorAll('[data-testid=git-trust-entry]')].map((e) => e.getAttribute('data-key')).sort().join()`);
        const marked = await waitFor(`Boolean(document.querySelector('[data-testid=git-status-untrusted]'))`);
        check('git trust ui: the sidebar shows the banner with the entries, and the status bar marks the repository', banner && keys === 'core.hookspath,filter.lfs.process' && marked, { banner, keys, marked });
        await shot('32xa-git-trust-banner-light');
        await click('[data-testid=git-trust]');
        const cleared = await waitFor(`!document.querySelector('[data-testid=git-trust-banner]') && document.querySelector('[data-testid=git-current-branch]')?.textContent.trim() === 'main' && Boolean(document.querySelector('[data-testid=git-status-item]')) && !document.querySelector('[data-testid=git-status-untrusted]')`);
        check('git trust ui: Trust this repository clears the banner and the sidebar and status bar show the branch', cleared);
        await shot('32xb-git-trusted-light');
      } finally {
        await click(`[data-testid=workspace-tab][data-drag-id="${t.ws.id}"]`);
        await wait(200);
        if (ws) {
          await run('workspace.close', { id: ws.id }, null).catch(() => {});
          await run('workspace.forgetRecent', { path: folder }, null).catch(() => {});
        }
      }
    },
    after: async () => {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
};

export default section;
