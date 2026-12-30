import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { session } from 'electron';
import { metabasePartition } from '@quiver/core';
import type {
  DbQueryResult,
  MetabaseCard,
  MetabaseCollection,
  MetabaseConnectionSummary,
  MetabaseDashboard,
  MetabaseDatabase,
  MetabaseExportResult,
  MetabaseHistoryEntry,
  MetabaseItem,
  MetabaseSession,
  MetabaseTable,
} from '@quiver/core';
import { linkedPane, loadLinked } from '../link-checks';
import { closeServer, definePart, outcomeOf, pullChange, secretBindings, until, type Outcome } from '../part';

export default definePart({
  name: 'metabase',
  summary: 'Metabase: the fake sign-in, browsing, questions, SQL, tables through the query builder, exports; API keys (encrypted, bound to their address, never handed back), agent gating; the tabs',
  async run(t) {
    const { host, check, run, ws, folder, hooksFolder, rpc, toolNames } = t;
    const { fakeMetabase } = t.fixtures;
    const { seen } = fakeMetabase;
    const save = (connection: Record<string, unknown>) => run<MetabaseConnectionSummary>('metabase.connection.save', { connection }, ws.id);
    const get = (id: string) => run<MetabaseConnectionSummary>('metabase.connection.get', { id }, ws.id);
    const databases = (connectionId: string, caller: 'ui' | 'mcp' = 'ui') => outcomeOf(t, 'metabase.databases', { connectionId }, caller);
    const logins0 = seen.logins;
    const logouts0 = seen.logouts;

    // ---------- signing in through the browser ----------

    const browser = await save({ name: 'Smoke Metabase', url: `${fakeMetabase.url}/?from=smoke#home` });
    const on = { connectionId: browser.id };
    const onDisk = JSON.parse(await fs.readFile(path.join(folder, '.quiver', 'metabase-connections', `${browser.id}.json`), 'utf8')) as { url: string; auth: string };
    const signedOut = await databases(browser.id);
    const signedIn = await run<MetabaseSession>('metabase.signin', on, ws.id);
    check(
      'metabase: a new connection is committed with its address normalised, asks for a sign-in, and the sign-in window comes back knowing the user',
      onDisk.url === fakeMetabase.url && onDisk.auth === 'browser' && signedOut.code === 'SIGN_IN_REQUIRED' && signedIn.state === 'signed-in' && signedIn.user?.email === 'smoke@example.com' && seen.logins === logins0 + 1,
      { onDisk, signedOut, signedIn, logins: seen.logins - logins0 },
    );
    // The fake, like Metabase after a Google sign-in, sets the cookie for the browser session only; kept as is, it would be gone after a restart.
    const [cookie] = await session.fromPartition(metabasePartition(fakeMetabase.url)).cookies.get({ url: fakeMetabase.url, name: 'metabase.SESSION' });
    const keptDays = cookie?.expirationDate ? (cookie.expirationDate - Date.now() / 1000) / 86_400 : 0;
    check(
      'metabase: the session cookie is kept across restarts for 14 days, host-only and http-only as Metabase set it',
      cookie?.session === false && keptDays > 13.9 && keptDays <= 14 && cookie.hostOnly === true && cookie.httpOnly === true,
      { session: cookie?.session, days: keptDays, hostOnly: cookie?.hostOnly, httpOnly: cookie?.httpOnly },
    );
    {
      const plain = await save({ name: 'Smoke plain http', url: 'http://metabase.example.invalid' });
      const badScheme = await outcomeOf(t, 'metabase.connection.save', { connection: { id: browser.id, url: 'ftp://nowhere' } });
      const plainSignIn = await outcomeOf(t, 'metabase.signin', { connectionId: plain.id });
      // The user would sign in wherever the agent pointed the connection.
      const agentMove = await outcomeOf(t, 'metabase.connection.save', { connection: { id: browser.id, url: 'https://metabase.example.invalid' } }, 'mcp');
      await run('metabase.connection.delete', { id: plain.id }, ws.id);
      check(
        'metabase: refused: an address that is not http(s), a sign-in over plain http on the network, and an agent moving a browser connection to another address',
        badScheme.code === 'INVALID_INPUT' && plainSignIn.code === 'INVALID_INPUT' && plainSignIn.message?.includes('plain http') === true && agentMove.code === 'MUTATION_BLOCKED' && (await get(browser.id)).url === fakeMetabase.url,
        { badScheme, plainSignIn, agentMove },
      );
    }

    // ---------- browsing and running ----------

    const dbs = await run<MetabaseDatabase[]>('metabase.databases', on, ws.id);
    const tables = await run<MetabaseTable[]>('metabase.tables', { ...on, databaseId: 1 }, ws.id);
    const tree = await run<MetabaseCollection>('metabase.collections', on, ws.id);
    const items = await run<MetabaseItem[]>('metabase.collection.items', { ...on, collectionId: 'root' }, ws.id);
    const found = await run<MetabaseItem[]>('metabase.search', { ...on, q: 'ORDERS' }, ws.id);
    const card = await run<MetabaseCard>('metabase.card.get', { ...on, cardId: 2 }, ws.id);
    const dashboard = await run<MetabaseDashboard>('metabase.dashboard.get', { ...on, dashboardId: 1 }, ws.id);
    const list = (all: MetabaseItem[]) => all.map((i) => `${i.model}:${i.id}`).sort().join();
    check(
      'metabase: databases, tables with their fields, the collection tree and its items, search, a question and a dashboard are read',
      dbs.map((d) => `${d.id}:${d.name}:${d.engine}`).join() === '1:Smoke DB:postgres' &&
        tables.map((x) => x.name).join() === 'customers,events,orders' &&
        tables[2]?.fields.map((f) => `${f.name}:${f.databaseType}`).join() === 'id:int4,customer:text,total:numeric' &&
        tree.id === 'root' && tree.children.map((c) => `${c.id}:${c.name}`).join() === '5:Sales' &&
        list(items) === 'card:1,collection:5,dashboard:1' &&
        list(found) === 'card:1,card:2' &&
        card.sql === 'SELECT * FROM orders WHERE customer = {{customer}}' && card.databaseId === 1 && card.parameters[0]?.id === 'p1' &&
        dashboard.cards.map((c) => c.name).join() === 'All orders,Orders by customer',
      { dbs, tables: tables.map((x) => [x.name, x.fields.length]), tree, items: list(items), found: list(found), card, dashboard },
    );
    const byCustomer = await run<DbQueryResult>('metabase.card.run', { ...on, cardId: 2, parameters: [{ id: 'p1', value: 'Linus' }] }, ws.id);
    const sql = await run<DbQueryResult>('metabase.query.run', { ...on, databaseId: 1, sql: 'SELECT * FROM orders' }, ws.id);
    const boom = await outcomeOf(t, 'metabase.query.run', { ...on, databaseId: 1, sql: 'SELECT * FROM boom' });
    const history = await run<MetabaseHistoryEntry[]>('metabase.history.list', on, ws.id);
    check(
      "metabase: a question runs with its parameter, SQL answers its rows, a failed query says why in Metabase's words, and the history keeps both queries",
      JSON.stringify(byCustomer.rows) === JSON.stringify([[2, 'Linus', 30]]) &&
        sql.columns.map((c) => c.name).join() === 'ID,Customer,Total' && sql.rowCount === 3 &&
        boom.message?.includes('relation "boom" does not exist') === true &&
        history.length === 2 && history[0]?.sql === 'SELECT * FROM boom' && history[0].error?.includes('relation "boom"') === true && history[1]?.rowCount === 3,
      { byCustomer: byCustomer.rows, sql: { columns: sql.columns, rows: sql.rowCount }, boom, history: history.map((h) => [h.sql, h.rowCount, h.error]) },
    );
    // The query builder works for users without native SQL. Orders has 7 rows there; two match both filters.
    const native0 = seen.sql.length;
    const page = await run<DbQueryResult>(
      'metabase.table.rows',
      { ...on, databaseId: 1, tableId: 11, limit: 1, page: 2, orderBy: { fieldId: 103, direction: 'desc' }, filters: [{ fieldId: 102, op: 'contains', value: 'A' }, { fieldId: 103, op: '>', value: 20 }] },
      ws.id,
    );
    check(
      'metabase: a table page comes filtered, sorted and paged through the query builder, without native SQL',
      JSON.stringify(page.rows) === JSON.stringify([[7, 'Barbara', 22]]) && seen.mbql.at(-1)?.type === 'query' && seen.sql.length === native0,
      { rows: page.rows, sent: seen.mbql.at(-1) },
    );

    // ---------- exports ----------

    const tableCsv = await run<MetabaseExportResult>('metabase.export', { ...on, format: 'csv', databaseId: 1, tableId: 11, filters: [{ fieldId: 103, op: '>', value: 20 }] }, ws.id);
    const xlsxPath = path.join(hooksFolder, 'metabase-orders.xlsx');
    const xlsx = await run<MetabaseExportResult>('metabase.export', { ...on, format: 'xlsx', cardId: 1, path: xlsxPath }, ws.id);
    const xlsxBytes = await fs.readFile(xlsxPath).catch(() => Buffer.alloc(0));
    check(
      'metabase: a table exports every row through its filters as CSV text, and a question exports as Excel to the file the user picked, outside the project too',
      tableCsv.text === 'ID,Customer,Total\n2,Linus,30\n5,Alan,50\n7,Barbara,22\n' && xlsx.path === xlsxPath && xlsx.bytes === xlsxBytes.length && xlsxBytes.subarray(0, 2).toString() === 'PK',
      { text: tableCsv.text, xlsx, fileBytes: xlsxBytes.length },
    );
    {
      const outside = path.join(hooksFolder, `metabase-agent-${Date.now()}`);
      const before = seen.exports.length;
      const agentExport = (file: string) => outcomeOf(t, 'metabase.export', { ...on, format: 'csv', cardId: 1, path: file }, 'mcp', true);
      const refused = [await agentExport(outside), await agentExport('.quiver/metabase-connections/planted')];
      const sent = seen.exports.length - before;
      const written = await fs.stat(`${outside}.csv`).then(() => true, () => false);
      const inside = await agentExport('metabase-agent');
      const insideText = await fs.readFile(path.join(folder, 'metabase-agent.csv'), 'utf8').catch(() => '');
      await fs.rm(path.join(folder, 'metabase-agent.csv'), { force: true });
      check(
        'metabase: with mutations allowed an agent exports to a file inside the project, but outside it or into .quiver is refused before Metabase is asked',
        refused.every((o) => !o.ok && o.reason === 'path-refused') && sent === 0 && !written && inside.ok && insideText.startsWith('ID,Customer,Total'),
        { refused, sent, written, inside: inside.ok || inside.message },
      );
    }

    // ---------- API keys ----------

    const keysFile = path.join(folder, '.quiver', 'local', 'metabase-secrets.json');
    const readKeys = async () => JSON.parse(await fs.readFile(keysFile, 'utf8').catch(() => '{}')) as Record<string, string>;
    const keyed = await save({ name: 'Smoke key', url: fakeMetabase.url, auth: 'apikey' });
    const setKey = (input: Record<string, unknown> = {}) => ({ connectionId: keyed.id, apiKey: fakeMetabase.apiKey, ...input });
    {
      const noKey = await databases(keyed.id);
      const withKey = await run<MetabaseConnectionSummary>('metabase.apikey.set', setKey(), ws.id);
      const works = await databases(keyed.id);
      const listed = await outcomeOf(t, 'metabase.connection.list', {}, 'mcp');
      const committed = await fs.readFile(path.join(folder, '.quiver', 'metabase-connections', `${keyed.id}.json`), 'utf8');
      const stored = (await readKeys())[keyed.id] ?? '';
      check(
        'metabase: an API key makes its connection work and is in no answer, not in the committed file, and only encrypted in the per-machine one',
        noKey.code === 'AUTH_REQUIRED' && withKey.hasApiKey && works.ok && listed.ok && !JSON.stringify([withKey, listed]).includes(fakeMetabase.apiKey) && !committed.includes(fakeMetabase.apiKey) &&
          // A machine without a keychain has nothing to encrypt with.
          stored !== '' && (!host.api.secrets.available || !stored.includes(fakeMetabase.apiKey)),
        { noKey, hasApiKey: withKey.hasApiKey, works, listed, stored: stored.slice(0, 12) },
      );
    }
    const unbound = (o: Outcome) => o.code === 'AUTH_REQUIRED' && o.reason === 'secret-unbound';
    {
      // A pull points the committed connection elsewhere: localhost instead of 127.0.0.1 is another origin, served by the same fake.
      const pulledUrl = fakeMetabase.url.replace('127.0.0.1', 'localhost');
      const pulled = await pullChange(t, 'metabase-connections', keyed.id, { url: pulledUrl }, async () => (await get(keyed.id)).url === pulledUrl);
      const calls = seen.apiKeyCalls;
      const refused = { user: await databases(keyed.id), agent: await databases(keyed.id, 'mcp') } as Record<string, Outcome>;
      await save({ id: keyed.id, url: pulledUrl });
      refused.addressSaved = await databases(keyed.id);
      const agentSet = await outcomeOf(t, 'metabase.apikey.set', setKey(), 'mcp', true);
      refused.agentSetKey = await databases(keyed.id);
      // The tab sends the address it showed: a key typed while it still showed the old one is not bound to the new one.
      const staleForm = await outcomeOf(t, 'metabase.apikey.set', setKey({ forUrl: fakeMetabase.url }));
      refused.staleForm = await databases(keyed.id);
      const sent = seen.apiKeyCalls - calls;
      await run('metabase.apikey.set', setKey({ forUrl: pulledUrl }), ws.id);
      const again = await databases(keyed.id);
      check(
        'metabase: a stored API key goes only to the address the user entered it for: after a pulled change of address nothing is sent, also when the new address is saved, an agent sets the key or a form showing the old address does; entering it again binds it',
        pulled && Object.values(refused).every(unbound) && agentSet.ok && staleForm.code === 'CONFLICT' && sent === 0 && again.ok && seen.apiKeyCalls > calls,
        { pulled, refused, agentSet: agentSet.ok, staleForm, sent, again },
      );
    }
    {
      // The key (x-api-key, which fetch keeps on a cross-origin redirect) goes to the connection's own origin only.
      const hits: string[] = [];
      const trap = createServer((req, res) => {
        hits.push(`${req.headers.host}${req.url}`);
        req.resume();
        res.writeHead(307, { location: `http://localhost:${(trap.address() as AddressInfo).port}${req.url}` }).end();
      });
      await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
      const moved = await save({ name: 'Smoke moved', url: `http://127.0.0.1:${(trap.address() as AddressInfo).port}`, auth: 'apikey' });
      await run('metabase.apikey.set', { connectionId: moved.id, apiKey: fakeMetabase.apiKey }, ws.id);
      // Keys that got into the per-machine file without being entered here: one from before addresses were recorded, one shipped readable.
      const legacy = await save({ name: 'Legacy key', url: fakeMetabase.url, auth: 'apikey' });
      const shipped = await save({ name: 'Shipped key', url: fakeMetabase.url, auth: 'apikey' });
      const keys = await readKeys();
      await fs.writeFile(keysFile, JSON.stringify({ ...keys, [legacy.id]: keys[keyed.id], [shipped.id]: `plain:${fakeMetabase.apiKey}` }, null, 2));
      const calls = seen.apiKeyCalls;
      const redirected = await databases(moved.id);
      const legacyUse = await databases(legacy.id);
      const shippedUse = await databases(shipped.id);
      const sent = seen.apiKeyCalls - calls;
      for (const { id } of [moved, legacy, shipped]) await run('metabase.connection.delete', { id }, ws.id);
      const left = [...Object.keys(await readKeys()), ...(await secretBindings(t, 'metabase-secret'))];
      await closeServer(trap);
      check(
        'metabase: a redirect to another origin is not followed with the key, a key without a recorded address or not encrypted here is not used, and deleting a connection removes its key and binding',
        !redirected.ok && redirected.message?.includes('http://localhost:') === true && hits.length === 1 &&
          unbound(legacyUse) && shippedUse.code === 'AUTH_REQUIRED' && (!host.api.secrets.available || shippedUse.reason === 'not-encrypted-here') && sent === 0 && ![moved, legacy, shipped].some((c) => left.includes(c.id)),
        { redirected, hits, legacyUse, shippedUse, sent, left },
      );
    }

    // ---------- agents ----------

    {
      const sql0 = seen.sql.length;
      const read = await rpc('tools/call', { name: 'metabase_query_run', arguments: { ...on, databaseId: 1, sql: 'SELECT * FROM orders' } });
      const gated: [string, unknown][] = [
        ['metabase.query.run', { ...on, databaseId: 1, sql: "INSERT INTO orders VALUES (4, 'Eve', 1)" }],
        ['metabase.query.run', { ...on, databaseId: 1, sql: 'SELECT 1 DROP TABLE orders' }],
        ['metabase.export', { ...on, format: 'csv', databaseId: 1, sql: 'SELECT 1 DROP TABLE orders' }],
        ['metabase.export', { ...on, format: 'csv', cardId: 1, path: 'agent.csv' }],
        ['metabase.apikey.set', setKey({ apiKey: 'mb-agent-key' })],
        ['metabase.apikey.clear', { connectionId: keyed.id }],
        ['metabase.connection.save', { connection: { id: keyed.id, url: 'http://127.0.0.1:9' } }],
        ['metabase.connection.delete', { id: keyed.id }],
        ['metabase.signout', on],
        ['metabase.history.clear', {}],
      ];
      const passed: [string, Outcome][] = [];
      for (const [id, input] of gated) {
        const out = await outcomeOf(t, id, input, 'mcp');
        if (out.code !== 'MUTATION_BLOCKED') passed.push([id, out]);
      }
      const keyWorks = await databases(keyed.id);
      const stillIn = await databases(browser.id);
      const hidden = ['metabase_signin', 'metabase_connection_copy'].filter((n) => toolNames.includes(n));
      check(
        'metabase: an agent runs read-only SQL; SQL that writes, a file, keys, moving or deleting a keyed connection, signing out and clearing the history are gated, and signing in and copying are no tools',
        read.result?.isError !== true && read.result?.content?.[0]?.text.includes('Linus') === true && passed.length === 0 && seen.sql.slice(sql0).join() === 'SELECT * FROM orders' && keyWorks.ok && stillIn.ok && hidden.length === 0,
        { read: read.result?.content?.[0]?.text.slice(0, 120), passed, sent: seen.sql.slice(sql0), keyWorks: keyWorks.ok, stillIn: stillIn.ok, hidden },
      );
    }

    await run('metabase.signout', on, ws.id);
    const afterSignOut = await databases(browser.id);
    check('metabase: signing out ends the session on Metabase and on this machine', seen.logouts === logouts0 + 1 && afterSignOut.code === 'SIGN_IN_REQUIRED', { logouts: seen.logouts - logouts0, afterSignOut });

    return {
      ui: async (u) => {
        const { js, see, wait, shot } = u;
        // Tabs that are not showing stay in the page, hidden: only what is visible counts.
        const v = (selector: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.offsetParent !== null)`;
        const withText = (selector: string, text: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.offsetParent !== null && e.textContent.includes(${JSON.stringify(text)}))`;
        const click = async (element: string) => (await see(element)) && js(`(${element}).click()`);
        const setValue = (selector: string, value: string) =>
          js(
            `(() => { const el = ${v(selector)}; if (!el) return false; const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`,
          );
        const cells = (result: string) => js(`[...(${v(result)}?.querySelectorAll('[role=gridcell]') ?? [])].map((c) => c.textContent.trim())`) as Promise<string[]>;
        const rowcount = `(${v('[data-testid=mb-rowcount]')}?.textContent ?? '')`;
        const treeItem = (name: string) => withText('[data-testid=mb-tree-item]', name);
        const row = (name: string) => withText('[data-testid=mb-connection-row]', name);

        // The host checks end signed out: a new query offers the sign-in, then has a database to run on.
        await js(`document.querySelector('[data-testid=activity-item][data-drag-id=metabase]')?.click()`);
        await see(row('Smoke key'));
        const logins = seen.logins;
        await click(`${row('Smoke Metabase')}?.querySelector('[data-testid=mb-new-query]')`);
        await click(v('[data-testid=mb-error-signin]'));
        const signedInHere = await see(`${v('[data-testid=mb-database]')}?.value === '1' && !(${v('[data-testid=mb-error]')})`);
        const typed = await js(
          `(() => { const c = ${v('[data-testid=mb-query-editor] .cm-content')}; if (!c) return false; c.focus(); document.execCommand('selectAll'); return document.execCommand('insertText', false, 'SELECT * FROM orders'); })()`,
        );
        const sql0 = seen.sql.length;
        await click(`[${v('[data-testid=mb-run]')}].find((b) => b && !b.disabled)`);
        const ran = await see(`/\\b3\\b/.test(${rowcount})`);
        check(
          'ui: metabase: a new query while signed out offers to sign in, and then runs the SQL typed on the database picked',
          seen.logins === logins + 1 && signedInHere && typed === true && ran && seen.sql.slice(sql0).join() === 'SELECT * FROM orders',
          { logins: seen.logins - logins, signedInHere, typed, ran, sent: seen.sql.slice(sql0) },
        );

        await click(row('Smoke Metabase'));
        await click(v('[data-testid=mb-tree-databases]'));
        await click(treeItem('Sales'));
        await click(treeItem('Orders by customer'));
        await see(`Boolean(${v('[data-testid=mb-param-customer]')}) && /\\d/.test(${rowcount})`);
        await setValue('[data-testid=mb-param-customer]', 'Linus');
        await wait(200);
        await click(v('[data-testid=mb-run]'));
        const oneRow = await see(`/^\\D*1\\b/.test(${rowcount})`);
        const questionCells = await cells('[data-testid=mb-result]');
        check('ui: metabase: a question from its collection in the tree runs with the parameter typed', oneRow && questionCells.includes('Linus') && !questionCells.includes('Ada'), questionCells);
        await shot('29c-metabase-question-parameter-light');

        // A table from the tree: sorted by a header click, narrowed by a filter from the bar.
        const loaded = (rows: number) => `(() => { const r = ${v('[data-testid=mb-table-result]')}; return Boolean(r) && !r.hasAttribute('data-loading') && r.getAttribute('data-rows') === '${rows}'; })()`;
        await click(v('[data-testid=mb-tree-database]'));
        await click(withText('[data-testid=mb-tree-item][data-model=table]', 'orders'));
        // The fields come with the list of tables, and the rows can be faster: a sort or a filter needs both.
        const opened = await see(`${loaded(7)} && ${v('[data-testid=mb-filter-field]')}?.options.length > 0`);
        await click(`[...document.querySelectorAll('[role=columnheader]')].find((h) => h.offsetParent !== null && h.textContent.trim() === 'Total')`);
        await until(() => seen.mbql.at(-1)?.query?.['order-by'] !== undefined);
        await see(loaded(7));
        await setValue('[data-testid=mb-filter-field]', '102');
        await wait(100);
        await setValue('[data-testid=mb-filter-op]', 'contains');
        await wait(100);
        await setValue('[data-testid=mb-filter-value]', 'ar');
        await wait(100);
        await click(v('[data-testid=mb-filter-add]'));
        const narrowed = await see(loaded(2));
        await wait(200);
        const tableCells = await cells('[data-testid=mb-table-result]');
        const query = seen.mbql.at(-1)?.query;
        check(
          'ui: metabase: a table from its database in the tree opens with its rows, sorted by a header click and narrowed by a filter from the bar',
          opened && narrowed && tableCells.includes('Barbara') && !tableCells.includes('Ada') && JSON.stringify(query?.['order-by']) === JSON.stringify([['asc', ['field', 103, null]]]) && JSON.stringify(query?.filter) === JSON.stringify(['contains', ['field', 102, null], 'ar']),
          { opened, narrowed, cells: tableCells, query },
        );
        // The sign-in toast would cover the footer.
        await js(`document.querySelectorAll('button[aria-label=Dismiss]').forEach((b) => b.click())`);
        await wait(200);
        await shot('29h-metabase-table-light');

        await js(`${row('Smoke key')}?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 200 }))`);
        await click(v('[data-testid=mb-menu-edit]'));
        const stored = await see(`${v('[data-testid=mb-apikey-state]')}?.textContent.trim() === 'Key stored on this machine'`);
        const keyField = await js(`${v('[data-testid=mb-apikey]')}?.value`);
        check('ui: metabase: the connection tab says a key is stored and does not show it', stored && keyField === '', { stored, keyField });
        await shot('29g-metabase-connection-apikey-light');

        const cards = seen.cards.length;
        const loadedLink = await loadLinked(t, u, 'metabase.question', browser.id, { question: '2', values: 'customer=Ada' }, () => seen.cards.length === cards);
        const pane = linkedPane('metabase.question');
        const answered = await see(`/^\\D*\\d+\\b/.test(${pane}?.querySelector('[data-testid=mb-rowcount]')?.textContent ?? '') && ${pane}.textContent.includes('Ada')`);
        await wait(200);
        const filledIn = await js(`${pane}?.querySelector('[data-testid=mb-param-customer]')?.value`);
        check('ui: metabase: a link to a question with a value waits for Load, then runs it once with that value', loadedLink && answered && filledIn === 'Ada' && seen.cards.length === cards + 1, { loadedLink, answered, filledIn, ran: seen.cards.slice(cards) });
        await shot('29i-metabase-question-from-link-light');
      },
    };
  },
});
