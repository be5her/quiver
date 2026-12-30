import { promises as fs } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import { formatDeepLink, parseDeepLink, type MockServerSummary, type WorkspaceInfo } from '@quiver/core';
import { makeRepo, useGh } from './parts/git/kit';
import { outcomeOf, scratchProject, until, type SmokeContext, type UiContext } from './part';

// quiver:// links, for the shell part. A project of its own with a git remote and one item per kind is opened by a link,
// after a question; then a link to every item opens its tab, and Copy link of that tab gives the same link back. The
// database, the Grafana and the broker of those items are one server here that counts who connects: a link never may.

const REPO = 'github.com/smoke/links';
const LOGS_RANGE = '24h';

/** What a link opens, apart from the order of its parameters. */
function meaning(url: unknown): string {
  try {
    const { params, ...rest } = parseDeepLink(String(url));
    return JSON.stringify([rest, Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1))]);
  } catch {
    return '';
  }
}

/** The pane on screen of a kind of tab. */
export const linkedPane = (type: string) => `document.querySelector('[data-tab-type="${type}"]:not(.hidden)')`;

/**
 * For the part of a module: open a link in the shared workspace whose tab waits, check that it does, and press Load.
 * `quiet` answers whether nothing has been asked of a server yet.
 */
export async function loadLinked(t: SmokeContext, u: UiContext, target: string, id: string | undefined, params: Record<string, string>, quiet?: () => boolean | Promise<boolean>): Promise<boolean> {
  t.host.openLink(formatDeepLink({ target, id, params, workspace: t.ws.id }));
  const load = `${linkedPane(target)}?.querySelector('[data-testid=held-load]')`;
  const waits = await u.see(`!!${load}`);
  await u.pause(200);
  const untouched = quiet ? await quiet() : true;
  await u.js(`${load}?.click()`);
  return waits && untouched && (await u.see(`!!${linkedPane(target)} && !${load}`));
}

/** For the part of a module: what the window says about links it must not open, each closed again. */
export async function refusedLinks(t: SmokeContext, u: UiContext, links: { target: string; id?: string; params: Record<string, string> }[]): Promise<string[]> {
  const message = `document.querySelector('[data-testid=dialog-message]')?.textContent`;
  const answers: string[] = [];
  for (const link of links) {
    t.host.openLink(formatDeepLink({ ...link, workspace: t.ws.id }));
    await u.see(`!!${message}`);
    answers.push(String(await u.js(message)));
    await u.js(`document.querySelector('[data-testid=dialog-ok]')?.click()`);
    await u.see(`${message} === undefined`);
  }
  return answers;
}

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
  let reached = 0;
  const server = createServer((socket) => {
    reached++;
    socket.on('error', () => {});
    socket.destroy();
  });
  const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  const restoreGh = useGh(path.join(project.folder, 'no-such-gh.exe'));
  try {
    await fs.mkdir(path.join(project.folder, 'src (a)'));
    const repo = await makeRepo(project.folder, { 'src (a)/b.txt': 'one\n' });
    await fs.appendFile(repo.config, `[remote "origin"]\n\turl = git@github.com:Smoke/Links.git\n`);
    const head = await repo.hash('HEAD');
    await fs.writeFile(path.join(project.folder, '.env'), 'NAME=value\n');

    const opened = await project.reopen();
    const save = async (id: string, input: unknown) => (await run<{ id: string }>(id, input, opened.id)).id;
    const collection = await save('api.collection.create', { name: 'link collection' });
    const db = await save('db.connection.save', { connection: { name: 'link db', kind: 'postgres', host: '127.0.0.1', port, user: 'u' } });
    const items = {
      request: await save('api.request.create', { name: 'link request', url: 'http://127.0.0.1:1/' }),
      env: await save('api.environment.create', { name: 'link env' }),
      db,
      grafana: await save('db.connection.save', { connection: { name: 'link grafana', kind: 'redis', access: { type: 'grafana', grafanaUrl: `http://127.0.0.1:${port}`, datasourceUid: 'x', datasourceName: 'x' } } }),
      query: await save('db.query.save', { query: { name: 'link query', connectionId: db, text: 'select 1' } }),
      mock: await save('mock.server.save', { server: { name: 'link mock', routes: [{ id: 'r1', method: 'GET', path: '/one' }, { id: 'r2', method: 'GET', path: '/two' }] } }),
      realtime: await save('realtime.connection.save', { connection: { name: 'link socket', kind: 'websocket', url: 'ws://127.0.0.1:1/' } }),
      mcp: await save('mcp.server.save', { server: { name: 'link mcp', transport: 'stdio', command: 'no-such-command' } }),
      queues: await save('queues.connection.save', { connection: { name: 'link queue', kind: 'memory' } }),
      kafka: await save('queues.connection.save', { connection: { name: 'link kafka', kind: 'kafka', brokers: [`127.0.0.1:${port}`] } }),
      task: await save('runner.task.save', { task: { name: 'link task', command: 'echo started' } }),
      metabase: await save('metabase.connection.save', { connection: { name: 'link metabase', url: `http://127.0.0.1:${port}` } }),
      logs: await save('logs.connection.save', { connection: { name: 'link logs', kind: 'victorialogs', url: `http://127.0.0.1:${port}` } }),
      secrets: await save('env.secrets.create', { name: 'link secrets' }),
      script: await save('runner.script.save', { script: { name: 'link script', language: 'javascript', code: '1' } }),
    };
    // A tab from last time, which must still be there after the link opened its own.
    await run('workspace.state.set', { key: 'ui.tabs', value: { tabs: [{ id: 'kept', type: 'api.cookies', title: 'Cookie jar', data: {} }], activeTabId: 'kept' } }, opened.id);
    // Expanded, both would connect if a link brought their sidebar up.
    await run('workspace.state.set', { key: 'ui.tree', value: { [`conn/${items.db}`]: true, [`queues/${items.kafka}`]: true } }, opened.id);
    await run('workspace.close', { id: opened.id }, null);

    const link = (rest: string) => `quiver://open/${rest}${rest.includes('?') ? '&' : '?'}repo=${REPO}`;
    const dialogButton = (label: string) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
    const message = `document.querySelector('[data-testid=dialog-message]')?.textContent`;
    const tabs = () => js(`[...document.querySelectorAll('[data-testid=tab]')].map((e) => e.getAttribute('data-title'))`) as Promise<string[]>;
    const showTab = (title: string) => js(`document.querySelector('[data-testid=tab][data-title=${JSON.stringify(title)}]').click()`);
    const shown = (type: string) => `!!document.querySelector('[data-tab-type="${type}"]:not(.hidden)')`;

    // A link that can never open says so before it asks for the project.
    host.openLink(link('git.diff?path=a'));
    const early = await see(`${message}?.includes('names a commit')`);
    await js(`document.querySelector('[data-testid=dialog-ok]')?.click()`);
    await see(`${message} === undefined`);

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
    check('ui: a link to a project that is not open asks first, unless the link itself is wrong; Cancel opens nothing, Open project opens it, keeps its tabs and shows the item', early && asked && refused && inProject && both, { early, asked, refused, inProject, tabs: await tabs() });

    // Open but not on screen: a link asks before it leaves the project there. The project on screen needs no question.
    const onScreen = (id: string) => `document.querySelector('[data-testid=workspace-tab][aria-selected=true]')?.getAttribute('data-drag-id') === '${id}'`;
    await js(`document.querySelector('[data-testid=workspace-tab][data-drag-id="${ws.id}"]').click()`);
    await see(onScreen(ws.id));
    host.openLink(link(`api.request/${items.request}`));
    const asksToGo = await see(`${message}?.includes(${JSON.stringify(path.basename(project.folder))})`);
    await shot('28e-link-asks-to-go-dark');
    const stays = Boolean(await js(onScreen(ws.id)));
    await js(`${dialogButton('Cancel')}.click()`);
    const stayed = (await see(`${message} === undefined`)) && Boolean(await js(onScreen(ws.id)));
    host.openLink(link(`api.request/${items.request}`));
    await see(`!!${message}`);
    await js(`${dialogButton('Go to project')}.click()`);
    const went = await see(`${onScreen(opened.id)} && ${shown('api.request')}`);
    check('ui: a link to an open project that is not on screen asks before it goes there; Cancel stays, Go to project shows the item', asksToGo && stays && stayed && went, { asksToGo, stays, stayed, went });

    // Pasted into the command palette, a link opens like one that was clicked: with the question, and a reason when it is wrong.
    await js(`document.querySelector('[data-testid=workspace-tab][data-drag-id="${ws.id}"]').click()`);
    await see(onScreen(ws.id));
    const palette = `document.querySelector('.palette-input')`;
    const paste = async (text: string) => {
      if (!(await js(`!!${palette}`))) await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }))`);
      await see(`!!${palette}`);
      await js(`(() => { const i = ${palette}; i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    };
    const enter = () => js(`${palette}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`);
    const entries = `[...document.querySelectorAll('.palette-item')].map((e) => e.textContent.replace(/\\s+/g, ' ').trim())`;
    await paste('quiver://run/runner.task/1');
    const explains = await see(`${entries}.length === 0 && document.querySelector('[data-testid=palette-empty]')?.textContent.includes('quiver://open/')`);
    await enter();
    const nothing = Boolean(await js(`!!${palette} && ${message} === undefined`));
    await paste(`  ${link(`runner.script/${items.script}`)} `);
    const oneEntry = await see(`${entries}.length === 1 && ${entries}[0].includes('Open link') && ${entries}[0].includes('runner.script in ${REPO}')`);
    await shot('28f-link-in-palette-dark');
    await enter();
    const paletteAsks = (await see(`${message}?.includes(${JSON.stringify(path.basename(project.folder))})`)) && Boolean(await js(`!${palette} && ${onScreen(ws.id)}`));
    await js(`${dialogButton('Go to project')}?.click()`);
    const fromPalette = await see(`${onScreen(opened.id)} && ${shown('runner.script')}`);
    check('ui: a link pasted into the command palette is its only entry and opens after the same question; a wrong one says why and does nothing', explains && nothing && oneEntry && paletteAsks && fromPalette, { explains, nothing, oneEntry, paletteAsks, fromPalette, entries: await js(entries) });

    // Every kind of link. Copy link of the tab it opened gives the link back, with what is on screen.
    // No two in a row open the same tab: it would be on screen before the second link did anything.
    const kinds: [type: string, title: string, rest: string][] = [
      ['api.collection', 'link collection', collection],
      ['api.request', 'link request', items.request],
      ['api.environment', 'Env: link env', items.env],
      ['db.connection', 'link db', items.db],
      ['db.query', 'link query', items.query],
      ['db.connection', 'link grafana', items.grafana],
      ['mock.server', 'link mock', `${items.mock}?view=routes&route=r1`],
      ['realtime.connection', 'link socket', `${items.realtime}?view=headers`],
      ['mcp.server', 'link mcp', `${items.mcp}?view=settings`],
      ['mock.server', 'link mock', `${items.mock}?view=settings`],
      ['queues.connection', 'link queue', items.queues],
      ['queues.destination', 'orders/eu', `${items.queues}?destination=orders/eu&view=produce`],
      ['queues.destination', 'payments', `${items.kafka}?destination=payments&view=messages`],
      ['runner.task', 'link task', `${items.task}?view=settings`],
      ['runner.script', 'link script', items.script],
      ['queues.destination', 'payments', `${items.kafka}?destination=payments&view=groups`],
      ['git.pr', '#12', '12'],
      ['git.prs', 'Pull requests', '?filter=mine'],
      ['git.blame', `b.txt (blame @ ${head.slice(0, 7)})`, `?path=src%20%28a%29/b.txt&ref=${head}`],
      ['git.diff', 'b.txt', `?commit=${head}&path=src%20%28a%29/b.txt`],
      // What a tab is narrowed to and filled in with comes along, and none of it is run or sent.
      ['api.request', 'link request', `${items.request}?section=headers`],
      ['api.request', 'Quick request', `?url=${encodeURIComponent(`http://127.0.0.1:${port}/items?q=a&n=1`)}`],
      ['api.graphql.schema', 'Schema: link request', `${items.request}?type=Query&search=Qu`],
      ['api.history', 'Request history', '?search=items&method=GET&status=2xx'],
      ['api.cookies', 'Cookie jar', '?filter=example.com'],
      ['api.certificates', 'Client certificates', ''],
      ['api.run', 'Run: link collection', collection],
      ['api.diff', 'Compare: link request', items.request],
      ['db.table', 'orders', `${items.db}?table=orders&where=company_id%20%3D%2055&sort=id&order=desc`],
      ['db.table', 'orders', `${items.db}?table=orders&view=structure`],
      ['db.query', 'select 1', `?connection=${items.db}&sql=select%201%0Afrom%20orders`],
      ['db.redis', 'link grafana keys', `${items.grafana}?pattern=user%3A*`],
      ['db.search', 'Schema search', '?query=email'],
      ['db.history', 'Query history', `?search=orders&connection=${items.db}&outcome=failed`],
      ['metabase.connection', 'link metabase', items.metabase],
      ['metabase.question', 'Question 7', `${items.metabase}?question=7&values=company%3D55`],
      ['metabase.table', 'Table 3', `${items.metabase}?database=1&table=3&sort=4&order=desc&page=2`],
      ['metabase.query', 'Metabase query', `${items.metabase}?database=1&sql=select%201`],
      ['logs.connection', 'link logs', `${items.logs}?query=payment&range=${LOGS_RANGE}`],
      ['mock.server', 'link mock', `${items.mock}?view=requests&filter=one`],
      ['realtime.connection', 'link socket', `${items.realtime}?view=messages&filter=ping`],
      ['queues.destination', 'payments', `${items.kafka}?destination=payments&view=messages&from=earliest&limit=100&partition=2`],
      ['git.history', 'History', `?commit=${head}`],
      ['git.branches', 'Branches', '?filter=main'],
      ['git.pr', '#12', '12?view=files'],
      ['env.file', '.env', '?path=.env&view=text'],
      ['env.secrets', 'link secrets', items.secrets],
      ['mcp.recorder', 'Call recorder', '?filter=db_&failed=1'],
      ['tools.tool', 'Base64 encode', 'base64-encode?input=one%0Atwo&options=urlSafe%3Dtrue'],
      ['tools.tool', 'DNS lookup', 'dns?input=example.com&options=server%3D127.0.0.1%26types%3DMX'],
      ['tools.tool', 'Network scanner', 'netscan?input=192.168.77.0/30&options=ports%3D22'],
      ['shell.settings', 'Settings', '?section=network'],
      ['shell.agents', 'Agent activity', ''],
    ];
    await js(`navigator.clipboard.writeText = async (text) => { window.__copied = text; }; undefined`);
    const wrong: unknown[] = [];
    for (const [type, title, rest] of kinds) {
      const [item, query] = rest.split('?');
      // What belongs to the app and not to a project has a link without one.
      const own = /^(tools|shell)\.|^mcp\.recorder$/.test(type) ? '' : `repo=${REPO}`;
      const url = `quiver://open/${type}${item ? `/${item}` : ''}?${[own, query].filter(Boolean).join('&')}`.replace(/\?$/, '');
      const selected = `document.querySelector('[data-testid=tab][aria-selected=true]')?.getAttribute('data-drag-id')`;
      const from = await js(selected);
      await js(`window.__copied = null; undefined`);
      host.openLink(url);
      const tab = `document.querySelector('[data-testid=tab][aria-selected=true][data-title=${JSON.stringify(title)}]')`;
      // The view is a chunk of its own, and until it is there the tab cannot say what it shows.
      const there = await see(`${selected} !== ${JSON.stringify(from)} && !!${tab} && ${shown(type)} && !document.querySelector('[data-tab-type="${type}"]:not(.hidden) [data-testid=view-loading]')`);
      // The strip scrolls to the tab, and a scroll closes a menu.
      await u.wait(100);
      if (there) await js(`(() => { const r = ${tab}.getBoundingClientRect(); ${tab}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 })); })()`);
      const offered = there && (await see(`!!document.querySelector('[data-testid=copy-link]')`));
      if (offered && type === 'git.diff') await shot('28c-link-copy-dark');
      if (offered) await js(`document.querySelector('[data-testid=copy-link]').click()`);
      const copied = offered && (await see(`!!window.__copied`)) && meaning(await js(`window.__copied`)) === meaning(url);
      if (!copied) wrong.push({ url, there, offered, copied: await js(`window.__copied`), tabs: await tabs() });
    }
    await js(`delete navigator.clipboard.writeText; delete window.__copied; undefined`);
    const running = {
      mock: (await run<MockServerSummary>('mock.server.get', { id: items.mock }, opened.id)).running,
      mcp: (await run<{ status: string }>('mcp.server.get', { id: items.mcp }, opened.id)).status,
      socket: (await run<{ status: string }>('realtime.connection.get', { id: items.realtime }, opened.id)).status,
      procs: (await run<unknown[]>('runner.proc.list', {}, opened.id)).length,
      reached,
    };
    check('ui: a link of every kind to the project on screen opens the item on the view it names, Copy link of the tab gives the same link, and nothing was started or connected to', !wrong.length && !running.mock && running.mcp === 'disconnected' && running.socket === 'disconnected' && running.procs === 0 && running.reached === 0, { wrong, running });

    // The controls around a waiting tab wait with it, and a name from a link is a name in the query, whatever is in it.
    const pane = linkedPane;
    host.openLink(link(`db.table/${items.db}?table=${encodeURIComponent('orders;DROP TABLE x;--')}&where=id%3D1&sort=id&order=desc`));
    const says = await see(`['id=1', 'id, descending'].every((part) => ${pane('db.table')}?.querySelector('[data-testid=held-notice]')?.textContent.replace(/\\s+/g, ' ').replace(' ,', ',').includes(part))`);
    await js(`[...${pane('db.table')}.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Query').click()`);
    const queryWaits = await see(`!!${pane('db.query')}?.querySelector('[data-testid=held-load]') && ${pane('db.query')}.querySelector('.cm-content')?.textContent.includes('FROM "orders;DROP TABLE x;--" LIMIT')`);
    host.openLink(link('db.search?query=email'));
    const searchInput = `${pane('db.search')}?.querySelector('[data-testid=db-search-input]')`;
    await see(`!!${searchInput}`);
    await js(`(() => { const i = ${searchInput}; i.value = 'emails'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await u.wait(400);
    const searchWaits = Boolean(await js(`!!${pane('db.search')}?.querySelector('[data-testid=held-load]')`));
    host.openLink(link(`logs.connection/${items.logs}?query=payment`));
    const settingsWait = await see(`${pane('logs.connection')}?.querySelector('[data-testid=held-load]') && ${pane('logs.connection')}.querySelector('[data-testid=logs-settings]')?.disabled === true`);
    const off = (type: string, id: string) => `${pane(type)}?.querySelector('[data-testid=${id}]')?.disabled === true`;
    const buttonsWait: string[] = [];
    for (const [rest, ids] of [
      [`db.query?connection=${items.db}&sql=select%202`, ['db-begin']],
      [`queues.destination/${items.queues}?destination=waiting&view=produce&partition=3`, ['queues-purge', 'queues-delete-destination']],
      [`metabase.connection/${items.metabase}`, ['mb-new-query', 'mb-signin', 'mb-test']],
    ] as const) {
      host.openLink(link(rest));
      const type = rest.split(/[/?]/)[0]!;
      for (const id of ids) if (!(await see(off(type, id)))) buttonsWait.push(id);
    }
    check('ui: a tab a link opened says all it was given, and its Query button, typing in its search, its settings and its other buttons contact nothing before Load', says && queryWaits && searchWaits && settingsWait && !buttonsWait.length && reached === 0, { says, queryWaits, searchWaits, settingsWait, buttonsWait, reached });

    // A link that spells out what a tab starts with is the same link.
    const twice: [plain: string, spelled: string][] = [
      [`db.redis/${items.grafana}?key=a`, `db.redis/${items.grafana}?key=a&pattern=*`],
      [`db.table/${items.db}?table=twice&sort=id`, `db.table/${items.db}?table=twice&sort=id&order=asc&view=data`],
      ['tools.tool/base64-encode?input=twice', 'tools.tool/base64-encode?input=twice&options=urlSafe%3Dfalse'],
      ['tools.tool/netscan?input=192.168.78.0/30&options=ports%3D', 'tools.tool/netscan?input=192.168.78.0/30&options=ports%3D'],
    ];
    const extra: string[] = [];
    for (const [plain, spelled] of twice) {
      const type = plain.split(/[/?]/)[0]!;
      const active = `document.querySelector('[data-testid=tab][aria-selected=true]')?.getAttribute('data-drag-id')`;
      const before = await js(active);
      host.openLink(link(plain));
      await see(`${active} !== ${JSON.stringify(before)} && ${shown(type)} && !${pane(type)}.querySelector('[data-testid=view-loading]')`);
      const first = await js(active);
      await showTab('link mock');
      await see(shown('mock.server'));
      host.openLink(link(spelled));
      await see(`${active} !== null && !${shown('mock.server')}`);
      if ((await js(active)) !== first) extra.push(spelled);
    }
    const pingOnly = await js(`[...${pane('tools.tool')}.querySelectorAll('input')].some((i) => i.value.includes('443'))`);
    check('ui: a link that spells out what is there anyway finds the tab of the plain one, and an emptied list of ports stays empty', !extra.length && !pingOnly, { extra, pingOnly });

    // Load is the user's click: the query's tab connects, and the queue's reads its messages. A rename shows on the open tab.
    const load = async (type: string) => {
      const waits = await see(`!!${pane(type)}?.querySelector('[data-testid=held-load]')`);
      if (type === 'db.query') await shot('28d-link-held-dark');
      await js(`${pane(type)}?.querySelector('[data-testid=held-load]')?.click()`);
      return waits && (await see(`!!${pane(type)} && !${pane(type)}.querySelector('[data-testid=held-notice]')`));
    };
    // The in-memory broker forgot its topics when the project was closed.
    await run('queues.destination.create', { connectionId: items.queues, destination: 'orders/eu' }, opened.id);
    await showTab('orders/eu');
    const queueLoaded = (await load('queues.destination')) && (await see(`${pane('queues.destination')}?.querySelector('[data-testid=queues-destination-info]')?.textContent.includes('0 messages')`));
    await showTab('link query');
    const queryLoaded = (await load('db.query')) && (await until(async () => reached > 0));
    await run('db.query.save', { query: { id: items.query, name: 'renamed query', connectionId: items.db, text: 'select 1' } }, opened.id);
    const renamed = await until(async () => (await tabs()).includes('renamed query') && !(await tabs()).includes('link query'));
    check('ui: a query and a queue opened by a link wait for Load, which connects; a saved query renamed elsewhere renames its tab', queueLoaded && queryLoaded && renamed, { queueLoaded, queryLoaded, reached, renamed, tabs: await tabs() });

    // A link that comes while another has something to say waits for it, and then opens.
    host.openLink(link('mock.server/gone'));
    await see(`!!${message}`);
    host.openLink(link(`mock.server/${items.mock}?view=requests`));
    await u.pause(300);
    const held = String(await js(message)).includes('not found') && !(await js(shown('mock.server')));
    await js(`document.querySelector('[data-testid=dialog-ok]').click()`);
    const then = (await see(shown('mock.server'))) && (await js(message)) === undefined;
    check('ui: links open one after another: the second waits until the message about the first is closed', held && then, { held, then });

    // Another dialog taking the place of a link's cancels it, so the links after it still open.
    await js(`document.querySelector('[data-testid=activity-item][data-drag-id=api]').click()`);
    await see(`!!document.querySelector('[aria-label="New collection"]')`);
    host.openLink(link('mock.server/gone'));
    await see(`!!${message}`);
    await js(`document.querySelector('[aria-label="New collection"]').click()`);
    const replaced = await see(`${message} === undefined && !!${dialogButton('Create')}`);
    await js(`${dialogButton('Cancel')}.click()`);
    host.openLink(link(`runner.script/${items.script}`));
    const after = await see(shown('runner.script'));
    check('ui: a dialog opened over that of a link takes its place, and the next link still opens', replaced && after, { replaced, after });

    // Shown for the first time while it is being closed: its tabs cannot be read any more, and must not count as none.
    const closing = await scratchProject(t, 'closing');
    let release = () => {};
    try {
      const { id } = await closing.reopen();
      await run('workspace.state.set', { key: 'ui.tabs', value: { tabs: [{ id: 'kept', type: 'api.cookies', title: 'Cookie jar', data: {} }], activeTabId: 'kept' } }, id);
      const session = host.workspaces.get(id)!;
      const dispose = session.dispose.bind(session);
      const gate = new Promise<void>((resolve) => (release = resolve));
      session.dispose = () => gate.then(dispose);
      const show = async () => {
        await see(`!!document.querySelector('[data-testid=workspace-tab][data-drag-id="${id}"]')`);
        await js(`document.querySelector('[data-testid=workspace-tab][data-drag-id="${id}"]').click()`);
        return see(onScreen(id));
      };
      const closed = run('workspace.close', { id }, null);
      const whileClosing = host.workspaces.get(id) === undefined && (await show());
      await u.pause(200);
      release();
      await closed;
      const gone = await see(`!document.querySelector('[data-testid=workspace-tab][data-drag-id="${id}"]')`);
      await closing.reopen();
      const back = (await show()) && (await until(async () => JSON.stringify(await tabs()) === JSON.stringify(['Cookie jar'])));
      check('ui: a project shown while it is being closed has its saved tabs when it opens again', whileClosing && gone && back, { whileClosing, gone, back, tabs: await tabs() });
      await js(`document.querySelector('[data-testid=workspace-tab][data-drag-id="${opened.id}"]').click()`);
      await see(onScreen(opened.id));
    } finally {
      release();
      await closing.dispose();
    }

    // What cannot be opened says why, and opens nothing.
    const before = await tabs();
    const answers: string[] = [];
    // A link may only read, so one that would leave a write, or a secret of this machine, one click away is not opened.
    const refusals: [rest: string, why: string][] = [
      [`db.query?connection=${items.db}&sql=delete%20from%20orders`, 'may only read'],
      [`db.query?connection=${items.db}&sql=select%20%27%7B%7Btoken%7D%7D%27`, '{{variables}}'],
      [`db.table/${items.db}?table=orders&where=1%3D1%3B%20drop%20table%20orders`, 'filter of this link'],
      [`db.table/${items.db}?table=orders&where=purge(5)`, 'calls purge()'],
      [`db.table/${items.db}?table=%7B%7Btoken%7D%7D`, '{{variables}}'],
      [`db.query?connection=${items.db}&sql=USE%20other`, 'for every tab'],
      [`metabase.query/${items.metabase}?sql=update%20orders%20set%20a%3D1`, 'may only read'],
      [`metabase.query/${items.metabase}?sql=select%201%20drop%20table%20orders`, 'drop'],
      [`metabase.query/${items.metabase}?sql=explain%20delete%20from%20orders`, 'has to be a select'],
      [`metabase.query/${items.metabase}?sql=${encodeURIComponent("select '\\' ; drop table orders -- '")}`, 'a backslash'],
      [`metabase.table/${items.metabase}?database=1&table=3&filters=${encodeURIComponent('[{"fieldId":4,"op":"=","value":"a\\u202eb"}]')}`, 'cannot be seen'],
      ['tools.tool/dns?options=types%3DBOGUS', 'bogus'],
      ['api.request?url=https%3A%2F%2Fexample.com&method=POST', 'get or head'],
      ['api.request?url=https%3A%2F%2Fexample.com%2F%7B%7Btoken%7D%7D', '{{variables}}'],
      ['env.file?path=../outside/.env', 'no env file'],
      ['tools.tool/jwt?input=abc', 'token'],
      ['teleport.kube?proxy=elsewhere.example.com&cluster=prod', 'does not know'],
    ];
    for (const url of ['quiver://open/git.prs?repo=github.com/nobody/nothing', link('mock.server/gone'), link(`mock.server/${items.mock}?view=elsewhere`), link('git.blame?path=--output'), link('shell.nothing'), 'quiver://run/runner.task/1', link('git.pr/twelve'), link('git.prs/1'), ...refusals.map(([rest]) => link(rest))]) {
      host.openLink(url);
      await see(`!!${message}`);
      answers.push(String(await js(message)));
      await js(`document.querySelector('[data-testid=dialog-ok]').click()`);
      await see(`${message} === undefined`);
    }
    const expected = ['github.com/nobody/nothing', 'not found', '"view"', '"path"', 'shell.nothing', 'quiver://open/', 'number of a pull request', 'where there is none', ...refusals.map(([, why]) => why)];
    const said = answers.every((a, i) => a.toLowerCase().includes(expected[i]!));
    check('ui: a link for an unknown project, a missing item, a wrong parameter, an unknown target or another verb says so and opens nothing, and so does one with SQL, a filter or a request that writes, a variable, a file outside the project or a token', said && JSON.stringify(await tabs()) === JSON.stringify(before), { answers });
  } finally {
    restoreGh();
    server.close();
    await js(`document.querySelector('[data-testid=workspace-tab][data-drag-id="${ws.id}"]')?.click()`);
    const left = (await run<WorkspaceInfo[]>('workspace.list', {}, null)).filter((w) => w.path === project.folder);
    for (const w of left) await run('workspace.close', { id: w.id }, null);
    await project.dispose();
  }
}
