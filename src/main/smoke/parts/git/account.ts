import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { GhStatus, GitAccountInfo, RunnerOutputChunk, RunnerTask, WorkspaceInfo } from '@quiver/core';
import { findGit, runToEnd } from '@quiver/core/node';
import { writeFakeGh } from '../../fake-gh';
import { findNode } from '../../fake-tsh';
import { closeServer, type SmokeSection } from '../../part';
import { attempt, closeWorkspace, removeFolders, tempFolder, useGh } from './kit';

// Git: the GitHub account a workspace works as. Against the fake gh (fake-gh.ts), signed in to two accounts, and an
// HTTP remote that always asks for a sign-in, whose credential helper writes down the github.com username git's
// configuration names for it (what Git Credential Manager signs in with): so the checks see which account git and gh
// were given, by Quiver's calls and by a Runner task. That agents cannot choose the account is in local.ts.

const REPO = 'smoke/accounts';

/**
 * A credential helper that writes down the github.com username git's configuration gives it ("none" without one),
 * asked of git from inside the helper as any helper would see it, and the GH_TOKEN it was started with ("notoken"),
 * which is what gh as a credential helper answers with; it answers with a password.
 */
const HELPER = String.raw`
const fs = require('fs');
const { spawnSync } = require('child_process');
const action = process.argv[process.argv.length - 1];
if (action !== 'get') process.exit(0);
fs.readFileSync(0, 'utf8');
const user = spawnSync('git', ['config', '--get', 'credential.https://github.com.username'], { encoding: 'utf8' }).stdout.trim() || 'none';
fs.appendFileSync(__CRED_LOG__, user + ' ' + (process.env.GH_TOKEN || 'notoken') + '\n');
process.stdout.write('username=smoke\npassword=smoke\n');
`;

const section: SmokeSection = async (t) => {
  const { check, run } = t;
  const dir = await tempFolder('account');
  const folder = path.join(dir, 'repo');
  await fs.mkdir(folder);
  const fake = await writeFakeGh(dir, { login: 'smoke-work', others: ['smoke-home'], repo: REPO, defaultBranch: 'main', prs: [], checks: {}, jobLogs: {}, diffs: {} });
  const restoreGh = useGh(fake.command);
  const credLog = path.join(dir, 'cred.log');
  const helper = path.join(dir, 'helper.cjs');
  await fs.writeFile(helper, HELPER.replace('__CRED_LOG__', JSON.stringify(credLog)));

  // A remote that asks every request to sign in, so git asks its credential helper.
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="smoke"' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const sh = (...args: string[]) => runToEnd(findGit() ?? 'git', args, { cwd: folder, env: { GIT_TERMINAL_PROMPT: '0' } });

  let ws: WorkspaceInfo | undefined;
  try {
    await sh('init', '-q', '-b', 'main');
    // The pull requests' repository is on github.com; fetches go to the local remote that asks for a sign-in. Only the
    // helper answers: the empty value drops the helpers of the machine (Git Credential Manager) for this repository, and
    // git adds the action (get, store, erase) after what the second one says.
    const command = `!"${findNode()}" "${helper}"`.replace(/\\/g, '/').replace(/"/g, '\\"');
    const remotes = [['origin', `https://github.com/${REPO}.git`], ['asks', `http://127.0.0.1:${port}/accounts.git`]].map(([name, url]) => `[remote "${name}"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`);
    await fs.appendFile(path.join(folder, '.git', 'config'), `${remotes.join('')}[credential]\n\thelper =\n\thelper = "${command}"\n`);
    ws = await run<WorkspaceInfo>('workspace.open', { path: folder }, null);
    const id = ws.id;
    // The credential helper above is a command the repository's own config defines: trusted here, as the user would.
    await run('git.config.trust', {}, id);

    // Nothing chosen: gh's active account, and no token.
    const before = await run<GhStatus>('git.pr.status', {}, id);
    const callsBefore = await fake.calls();
    const unknown = await attempt(t, id, 'git.account.set', { account: 'nobody' });
    const chosen = await run<GitAccountInfo>('git.account.set', { account: 'Smoke-Home' }, id);
    const kept = await t.host.workspaces.get(id)!.getState<unknown>('git.githubAccount', null);
    check(
      'git account: gh works as its active account until one it is signed in to is chosen, which is kept per machine as gh spells it; another is refused',
      before.user === 'smoke-work' && callsBefore.every((c) => !c.token && !c.gitUser) && unknown.code === 'INVALID_INPUT' && unknown.message.includes('nobody') && chosen.account === 'smoke-home' && kept === 'smoke-home',
      { before, unknown, chosen, kept },
    );

    // gh and git run as the chosen account: gh with its token, git's credential helper with its username.
    const already = (await fake.calls()).length;
    const as = await run<GhStatus>('git.pr.status', {}, id);
    const ghCalls = (await fake.calls()).slice(already);
    // Reading the account's token from gh is the one call made without it.
    const asAccount = ghCalls.filter((c) => c.argv.slice(0, 2).join(' ') !== 'auth token');
    await attempt(t, id, 'git.fetch', { remote: 'asks' });
    const used = (await fs.readFile(credLog, 'utf8').catch(() => '')).split('\n').filter(Boolean);
    const config = (await sh('config', '--get-regexp', 'username')).stdout.trim();
    check(
      "git account: gh and git's credential helper then work as the chosen account, with its token, through their own environment only: no git config is written",
      as.user === 'smoke-home' && asAccount.length >= 1 && asAccount.every((c) => c.token === 'fake-token-smoke-home' && c.gitUser === 'smoke-home') && used.length >= 1 && used.every((u) => u === 'smoke-home fake-token-smoke-home') && !config,
      { as, ghCalls, used, config },
    );

    // A Runner task started in the workspace gets the same account, for the git and gh it runs.
    const node = `"${findNode()}"`;
    await t.host.workspaces.get(id)!.store.put('runner', {
      id: 'smoke-account',
      name: 'smoke-account',
      cwd: '',
      autoRestart: false,
      source: 'saved',
      env: [],
      command: `${node} -e "const e=process.env,n=Number(e.GIT_CONFIG_COUNT)-1;console.log('token='+e.GH_TOKEN+' ok='+(e.GH_TOKEN==='fake-token-smoke-home')+' git='+e['GIT_CONFIG_VALUE_'+n])"`,
    } satisfies RunnerTask);
    await run('runner.proc.start', { taskId: 'smoke-account' }, id);
    await run('runner.proc.wait', { taskId: 'smoke-account', pattern: 'token=', timeoutMs: 15_000 }, id);
    const taskOut = (await run<RunnerOutputChunk>('runner.proc.output', { taskId: 'smoke-account', after: 0, limit: 50 }, id)).lines.map((l) => l.text).join('\n');
    check(
      'git account: a Runner task gets the account for its git and gh, and says so, while the token never shows in its output',
      taskOut.includes('token=*** ok=true git=smoke-home') && taskOut.includes('GitHub account smoke-home') && !taskOut.includes('fake-token-smoke-home'),
      taskOut,
    );

    // The account signed out of gh: said so by name, not passed off as another account's answer.
    await fake.update((s) => {
      s.others = [];
    });
    const gone = await run<GitAccountInfo>('git.account.get', {}, id);
    const goneList = await attempt(t, id, 'git.pr.list', {});
    check(
      'git account: an account signed out of gh is named in what to do, and gh is not run as another',
      gone.account === 'smoke-home' && (gone.message ?? '').includes('smoke-home') && goneList.code === 'AUTH_REQUIRED' && goneList.message.includes('smoke-home'),
      { gone, goneList },
    );
  } finally {
    await closeWorkspace(t, ws);
    restoreGh();
    await closeServer(server);
    await removeFolders(dir);
  }
};

export default section;
