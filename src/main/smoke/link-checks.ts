import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { MockServerSummary, WorkspaceInfo } from '@quiver/core';
import { makeRepo, useGh } from './parts/git/kit';
import { outcomeOf, scratchProject, until, type SmokeContext, type UiContext } from './part';

// quiver:// links, for the shell part. A project of its own with a git remote and one item per kind is opened by a link,
// after a question; then a link to every item opens its tab, and Copy link of that tab gives the same link back.

const REPO = 'github.com/smoke/links';

/** Commands: the window takes a link once, and agents get neither the link nor the search for a repository's folders. */
export async function linkHostChecks(t: SmokeContext): Promise<void> {
  t.host.openLink('quiver://open/git.prs?repo=a.example/b/c');
  const agent = [await outcomeOf(t, 'link.take', {}, 'mcp'), await outcomeOf(t, 'git.repo.find', { repo: REPO }, 'mcp')].map((o) => o.code);
  const taken = [await t.run<{ url: string | null }>('link.take', {}, null), await t.run<{ url: string | null }>('link.take', {}, null)].map((r) => r.url);
  t.check('links: a link waits for the window, which takes it once; an agent is refused it and the search for a repository', agent.every((c) => c === 'INVALID_INPUT') && taken[0] === 'quiver://open/git.prs?repo=a.example/b/c' && taken[1] === null, { agent, taken });
}

export async function linkUiChecks(t: SmokeContext, u: UiContext): Promise<void> {
  const { host, check, run, ws } = t;
  const { js, see, shot } = u;
  const project = await scratchProject(t, 'links');
  const restoreGh = useGh(path.join(project.folder, 'no-such-gh.exe'));
  try {
    await fs.mkdir(path.join(project.folder, 'src (a)'));
    const repo = await makeRepo(project.folder, { 'src (a)/b.txt': 'one\n' });
    await fs.appendFile(repo.config, `[remote "origin"]\n\turl = git@github.com:Smoke/Links.git\n`);
    const head = await repo.hash('HEAD');

    const opened = await project.reopen();
    const save = async (id: string, input: unknown) => (await run<{ id: string }>(id, input, opened.id)).id;
    const collection = await save('api.collection.create', { name: 'link collection' });
    const items = {
      request: await save('api.request.create', { name: 'link request', url: 'http://127.0.0.1:1/' }),
      env: await save('api.environment.create', { name: 'link env' }),
      db: await save('db.connection.save', { connection: { name: 'link db', kind: 'postgres', host: '127.0.0.1', port: 1, user: 'u' } }),
      query: await save('db.query.save', { query: { name: 'link query', text: 'select 1' } }),
      mock: await save('mock.server.save', { server: { name: 'link mock', routes: [{ id: 'r1', method: 'GET', path: '/one' }, { id: 'r2', method: 'GET', path: '/two' }] } }),
      realtime: await save('realtime.connection.save', { connection: { name: 'link socket', kind: 'websocket', url: 'ws://127.0.0.1:1/' } }),
      mcp: await save('mcp.server.save', { server: { name: 'link mcp', transport: 'stdio', command: 'no-such-command' } }),
      queues: await save('queues.connection.save', { connection: { name: 'link queue', kind: 'memory' } }),
      task: await save('runner.task.save', { task: { name: 'link task', command: 'echo started' } }),
      script: await save('runner.script.save', { script: { name: 'link script', language: 'javascript', code: '1' } }),
    };
    await run('queues.destination.create', { connectionId: items.queues, destination: 'orders/eu' }, opened.id);
    // A tab from last time, which must still be there after the link opened its own.
    await run('workspace.state.set', { key: 'ui.tabs', value: { tabs: [{ id: 'kept', type: 'api.cookies', title: 'Cookie jar', data: {} }], activeTabId: 'kept' } }, opened.id);
    await run('workspace.close', { id: opened.id }, null);

    const link = (rest: string) => `quiver://open/${rest}${rest.includes('?') ? '&' : '?'}repo=${REPO}`;
    const dialogButton = (label: string) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
    const message = `document.querySelector('[data-testid=dialog-message]')?.textContent`;
    const tabs = () => js(`[...document.querySelectorAll('[data-testid=tab]')].map((e) => e.getAttribute('data-title'))`) as Promise<string[]>;
    const shown = (type: string) => `!!document.querySelector('[data-tab-type="${type}"]:not(.hidden)')`;

    // The project is closed: a link asks before it opens the folder, and Cancel leaves everything as it was.
    host.openLink(link(`mock.server/${items.mock}?view=routes&route=r2`));
    const asked = await see(`${message}?.includes(${JSON.stringify(path.basename(project.folder))})`);
    await shot('28-link-asks-dark');
    await js(`${dialogButton('Cancel')}.click()`);
    const refused = (await see(`${message} === undefined`)) && !host.workspaces.get(opened.id);
    host.openLink(link(`mock.server/${items.mock}?view=routes&route=r2`));
    await see(`!!${message}`);
    await js(`${dialogButton('Open project')}.click()`);
    const inProject = await see(`document.querySelector('[data-testid=workspace-tab][aria-selected=true]')?.getAttribute('data-drag-id') === '${opened.id}' && ${shown('mock.server')}`);
    const both = await until(async () => JSON.stringify(await tabs()) === JSON.stringify(['Cookie jar', 'link mock']));
    await shot('28b-link-opened-dark');
    check('ui: a link to a project that is not open asks first; Cancel opens nothing, Open project opens it, keeps its tabs and shows the item', asked && refused && inProject && both, { asked, refused, inProject, tabs: await tabs() });

    // Every kind of link, from another workspace. Copy link of the tab it opened gives the link back, with what is on screen.
    // No two in a row open the same tab: it would be on screen before the second link did anything.
    const kinds: [type: string, title: string, rest: string][] = [
      ['api.request', 'link request', items.request],
      ['api.collection', 'link collection', collection],
      ['api.environment', 'Env: link env', items.env],
      ['db.connection', 'link db', items.db],
      ['db.query', 'link query', items.query],
      ['mock.server', 'link mock', `${items.mock}?view=routes&route=r1`],
      ['realtime.connection', 'link socket', `${items.realtime}?view=headers`],
      ['mcp.server', 'link mcp', `${items.mcp}?view=settings`],
      ['mock.server', 'link mock', `${items.mock}?view=settings`],
      ['queues.connection', 'link queue', items.queues],
      ['queues.destination', 'orders/eu', `${items.queues}?destination=orders/eu&view=produce`],
      ['runner.task', 'link task', `${items.task}?view=settings`],
      ['runner.script', 'link script', items.script],
      ['git.pr', '#12', '12'],
      ['git.prs', 'Pull requests', '?filter=mine'],
      ['git.blame', `b.txt (blame @ ${head.slice(0, 7)})`, `?path=src%20%28a%29/b.txt&ref=${head}`],
      ['git.diff', 'b.txt', `?commit=${head}&path=src%20%28a%29/b.txt`],
    ];
    await js(`navigator.clipboard.writeText = async (text) => { window.__copied = text; }; undefined`);
    const wrong: unknown[] = [];
    for (const [type, title, rest] of kinds) {
      const [item, query] = rest.split('?');
      const url = `quiver://open/${type}${item ? `/${item}` : ''}?repo=${REPO}${query ? `&${query}` : ''}`;
      await js(`window.__copied = null; document.querySelector('[data-testid=workspace-tab][data-drag-id="${ws.id}"]').click()`);
      await see(`document.querySelector('[data-testid=workspace-tab][aria-selected=true]')?.getAttribute('data-drag-id') === '${ws.id}'`);
      host.openLink(url);
      const tab = `document.querySelector('[data-testid=tab][data-title=${JSON.stringify(title)}]')`;
      // The view is a chunk of its own, and until it is there the tab cannot say what it shows.
      const there = await see(`!!${tab} && ${shown(type)} && !document.querySelector('[data-tab-type="${type}"]:not(.hidden) [data-testid=view-loading]')`);
      if (there) await js(`(() => { const r = ${tab}.getBoundingClientRect(); ${tab}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 })); })()`);
      const offered = there && (await see(`!!document.querySelector('[data-testid=copy-link]')`));
      if (offered && type === 'git.diff') await shot('28c-link-copy-dark');
      if (offered) await js(`document.querySelector('[data-testid=copy-link]').click()`);
      const copied = offered && (await see(`window.__copied === ${JSON.stringify(url)}`));
      if (!copied) wrong.push({ url, there, offered, copied: await js(`window.__copied`), tabs: await tabs() });
    }
    await js(`delete navigator.clipboard.writeText; delete window.__copied; undefined`);
    const running = {
      mock: (await run<MockServerSummary>('mock.server.get', { id: items.mock }, opened.id)).running,
      mcp: (await run<{ status: string }>('mcp.server.get', { id: items.mcp }, opened.id)).status,
      socket: (await run<{ status: string }>('realtime.connection.get', { id: items.realtime }, opened.id)).status,
      procs: (await run<unknown[]>('runner.proc.list', {}, opened.id)).length,
    };
    check('ui: a link of every kind switches to its project and opens the item on the view it names, Copy link of the tab gives the same link, and nothing was started', !wrong.length && !running.mock && running.mcp === 'disconnected' && running.socket === 'disconnected' && running.procs === 0, { wrong, running });

    // What cannot be opened says why, and opens nothing.
    const before = await tabs();
    const answers: string[] = [];
    for (const url of ['quiver://open/git.prs?repo=github.com/nobody/nothing', link('mock.server/gone'), link(`mock.server/${items.mock}?view=elsewhere`), link('git.blame?path=--output'), link('shell.settings'), 'quiver://run/runner.task/1']) {
      host.openLink(url);
      await see(`!!${message}`);
      answers.push(String(await js(message)));
      await js(`document.querySelector('[data-testid=dialog-ok]').click()`);
      await see(`${message} === undefined`);
    }
    const expected = ['github.com/nobody/nothing', 'not found', '"view"', '"path"', 'shell.settings', 'quiver://open/'];
    const said = answers.every((a, i) => a.toLowerCase().includes(expected[i]!));
    check('ui: a link for an unknown project, a missing item, a wrong parameter, an unknown target or another verb says so and opens nothing', said && JSON.stringify(await tabs()) === JSON.stringify(before), { answers });
  } finally {
    restoreGh();
    await js(`document.querySelector('[data-testid=workspace-tab][data-drag-id="${ws.id}"]')?.click()`);
    const left = (await run<WorkspaceInfo[]>('workspace.list', {}, null)).filter((w) => w.path === project.folder);
    for (const w of left) await run('workspace.close', { id: w.id }, null);
    await project.dispose();
  }
}
