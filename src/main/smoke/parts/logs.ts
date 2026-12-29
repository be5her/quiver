import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { LogsConnectionSummary, LogsConnectionTest, LogsDatasource, LogsFieldCount, LogsHistoryEntry, LogsHits, LogsQueryResult, LogsSession } from '@quiver/core';
import { FAKE_VICTORIALOGS_VERSION, startFakeVictoriaLogs } from '../fake-victorialogs';
import { linkedPane, loadLinked } from '../link-checks';
import { closeServer, definePart, freePort, outcomeOf, pullChange, secretBindings, type Outcome } from '../part';

const TOKEN = 'vl-smoke-token-3141';

export default definePart({
  name: 'logs',
  summary: 'Logs: VictoriaLogs through the fake Grafana (sign-in, token renewal) and directly (token, tenant): queries, hits, fields; the token encrypted and bound to its address, agent gating; the logs tab',
  async run(t) {
    const { host, check, run, ws, folder, toolNames } = t;
    const { fakeGrafana } = t.fixtures;
    const { seen } = fakeGrafana;
    const save = (connection: Record<string, unknown>, secret?: string) => run<LogsConnectionSummary>('logs.connection.save', { connection, ...(secret ? { secret } : {}) }, ws.id);
    const get = (id: string) => run<LogsConnectionSummary>('logs.connection.get', { id }, ws.id);
    const query = (id: string, input: Record<string, unknown> = {}, caller: 'ui' | 'mcp' = 'ui') => outcomeOf(t, 'logs.query', { id, ...input }, caller);
    const messages = (o: Outcome) => (o.result as LogsQueryResult | undefined)?.entries.map((e) => e.msg).join();
    // Parts before this one may have taken a while: the entries are only minutes old when a query looks for them.
    fakeGrafana.logs.refresh();

    // ---------- through Grafana ----------

    // Other parts (db, Redis through Grafana) may have signed in to the same fake Grafana before.
    const logins0 = seen.logins;
    const logouts0 = seen.logouts;
    const grafana = await save({ name: 'VictoriaLogs-Smoke', grafanaUrl: `${fakeGrafana.url}/?orgId=1` });
    const onDisk = JSON.parse(await fs.readFile(path.join(folder, '.quiver', 'logs-connections', `${grafana.id}.json`), 'utf8')) as { grafanaUrl: string };
    const signedOut = await outcomeOf(t, 'logs.datasources', { id: grafana.id });
    const signedIn = await run<LogsSession>('logs.signin', { id: grafana.id }, ws.id);
    const sources = await run<LogsDatasource[]>('logs.datasources', { id: grafana.id }, ws.id);
    check(
      'logs: a Grafana connection is committed with its address normalised, asks for a sign-in, and after the sign-in window knows the user and lists only the VictoriaLogs data sources',
      onDisk.grafanaUrl === fakeGrafana.url && signedOut.code === 'SIGN_IN_REQUIRED' && signedIn.state === 'signed-in' && signedIn.user?.email === 'smoke@example.com' && seen.logins === logins0 + 1 && sources.map((s) => s.uid).join() === 'vl-smoke',
      { onDisk, signedOut, signedIn, logins: seen.logins - logins0, sources },
    );
    await save({ id: grafana.id, datasourceUid: 'vl-smoke', datasourceName: 'VictoriaLogs-Smoke' });
    {
      const plain = await save({ name: 'Smoke plain http', grafanaUrl: 'http://grafana.example.invalid' });
      const badScheme = await outcomeOf(t, 'logs.connection.save', { connection: { id: grafana.id, grafanaUrl: 'ftp://nowhere' } });
      const plainSignIn = await outcomeOf(t, 'logs.signin', { id: plain.id });
      await run('logs.connection.delete', { id: plain.id }, ws.id);
      check(
        'logs: an address that is not http(s) is refused, and so is a sign-in over plain http on the network',
        badScheme.code === 'INVALID_INPUT' && (await get(grafana.id)).grafanaUrl === fakeGrafana.url && plainSignIn.code === 'INVALID_INPUT' && plainSignIn.message?.includes('plain http') === true,
        { badScheme, plainSignIn },
      );
    }
    fakeGrafana.expireTokens();
    const rotations0 = seen.rotations;
    const viaGrafana = await query(grafana.id, { query: 'payment', filters: [{ field: 'level', value: 'Debug', exclude: true }], limit: 1 });
    const grafanaHits = await run<LogsHits>('logs.hits', { id: grafana.id }, ws.id);
    const grafanaApps = await run<LogsFieldCount[]>('logs.values', { id: grafana.id, field: 'app', filters: [{ field: 'level', value: 'Information' }] }, ws.id);
    const narrowed = viaGrafana.result as LogsQueryResult | undefined;
    check(
      'logs: through Grafana a query renews a token that is due and folds text, filters and limit together; hits and field values are counted',
      seen.rotations > rotations0 && narrowed?.query === '!level:="Debug" (payment)' && messages(viaGrafana) === 'payment failed: card declined' && narrowed.entries[0]?.level === 'Error' && narrowed.limited === true &&
        grafanaHits.total === 5 && JSON.stringify(grafanaApps) === JSON.stringify([{ name: 'api', hits: 1 }, { name: 'worker', hits: 1 }]),
      { rotations: seen.rotations - rotations0, viaGrafana, hits: grafanaHits.total, apps: grafanaApps },
    );

    // ---------- VictoriaLogs directly: the same entries, behind a bearer token and a tenant ----------

    const vl = await startFakeVictoriaLogs(fakeGrafana.logs);
    vl.requireAuth({ kind: 'bearer', token: TOKEN });
    vl.setTenant({ accountId: 3, projectId: 7 });
    const secretsFile = path.join(folder, '.quiver', 'local', 'logs-secrets.json');
    const readSecrets = async () => JSON.parse(await fs.readFile(secretsFile, 'utf8').catch(() => '{}')) as Record<string, string>;
    const directTo = (name: string, url: string) => ({ name, kind: 'victorialogs', url, tenant: { accountId: 3, projectId: 7 }, auth: 'bearer' });
    const direct = await save(directTo('VL-Direct', `${vl.url}/?from=smoke`), TOKEN);
    const test = () => run<LogsConnectionTest>('logs.connection.test', { id: direct.id }, ws.id);
    {
      const committed = await fs.readFile(path.join(folder, '.quiver', 'logs-connections', `${direct.id}.json`), 'utf8');
      const stored = (await readSecrets())[`logs-connection:${direct.id}`] ?? '';
      const listed = await outcomeOf(t, 'logs.connection.list', {}, 'mcp');
      check(
        "logs: a direct connection's token is in no answer, not in the committed file, and only encrypted in the per-machine one",
        direct.hasSecret && direct.url === vl.url && committed.includes('"bearer"') && listed.ok && ![committed, JSON.stringify([direct, listed])].some((s) => s.includes(TOKEN)) &&
          // A machine without a keychain has nothing to encrypt with.
          stored !== '' && (!host.api.secrets.available || !stored.includes(TOKEN)),
        { direct, committed, listed, stored: stored.slice(0, 12) },
      );
    }
    {
      const tested = await test();
      const api = await query(direct.id, { filters: [{ field: 'app', value: 'api' }], from: 'now-15m', limit: 100 });
      const sent = vl.seen.at(-1);
      const hits = await run<LogsHits>('logs.hits', { id: direct.id, query: '* | stats count()', from: 'now-15m' }, ws.id);
      const fields = await run<LogsFieldCount[]>('logs.fields', { id: direct.id }, ws.id);
      const levels = await run<LogsFieldCount[]>('logs.values', { id: direct.id, field: 'level' }, ws.id);
      const entry = (api.result as LogsQueryResult | undefined)?.entries[1];
      check(
        'logs: directly, Test reads the version, and a query with the token and tenant answers the entries newest first, with hits, fields and values',
        tested.ok && tested.version === FAKE_VICTORIALOGS_VERSION && sent?.authorization === `Bearer ${TOKEN}` && sent.tenant === '3:7' &&
          messages(api) === 'cache miss,payment failed: card declined,GET /health 200' && entry?.level === 'Error' && entry.fields['error.code'] === 'E42' &&
          hits.total === 5 && fields.map((f) => f.name).join() === 'app,level,error.code' && levels[0]?.name === 'Information' && levels[0].hits === 2,
        { tested, sent, api, hits: hits.total, fields, levels },
      );
    }
    {
      const down = await save({ name: 'VL-Down', kind: 'victorialogs', url: `127.0.0.1:${await freePort()}` });
      const unreachable = await query(down.id);
      await run('logs.connection.delete', { id: down.id }, ws.id);
      const broken = await query(direct.id, { query: 'app:(((' });
      const lineBreak = await outcomeOf(t, 'logs.connection.save', { connection: { id: direct.id }, secret: 'line-break-secret\nX-Other: 1' });
      await save({ id: direct.id }, 'wrong-token');
      const wrongToken = await test();
      await save({ id: direct.id }, TOKEN);
      const history = await run<LogsHistoryEntry[]>('logs.history.list', { id: direct.id }, ws.id);
      check(
        'logs: a LogsQL error, a wrong token and an unreachable server each say so, a token with a line break is refused without quoting it, and the history keeps each query with its count or error',
        broken.message?.includes("missing ')'") === true && !wrongToken.ok && wrongToken.code === 'LOGS_AUTH_FAILED' && unreachable.code === 'LOGS_UNREACHABLE' && lineBreak.code === 'INVALID_INPUT' && !lineBreak.message?.includes('line-break-secret') &&
          history.length === 2 && history[0]?.query === 'app:(((' && Boolean(history[0].error) && history[1]?.count === 3,
        { broken, wrongToken, unreachable, lineBreak, history: history.map((h) => [h.query, h.count, h.error]) },
      );
    }

    // ---------- the token stays with its address ----------

    const unbound = (o: Outcome) => o.code === 'AUTH_REQUIRED' && o.reason === 'secret-unbound';
    {
      // A pull points the committed connection elsewhere: localhost instead of 127.0.0.1 is another origin, served by the same fake.
      const pulledUrl = vl.url.replace('127.0.0.1', 'localhost');
      const pulled = await pullChange(t, 'logs-connections', direct.id, { url: pulledUrl }, async () => (await get(direct.id)).url === pulledUrl);
      const before = vl.seen.length;
      const refused: Record<string, Outcome> = { user: await query(direct.id), agent: await outcomeOf(t, 'logs.hits', { id: direct.id }, 'mcp') };
      const testRefused = await test();
      await save({ id: direct.id, url: pulledUrl });
      refused.addressSaved = await query(direct.id);
      const agentSave = await outcomeOf(t, 'logs.connection.save', { connection: { id: direct.id, url: pulledUrl }, secret: TOKEN }, 'mcp', true);
      refused.agentSavedToken = await query(direct.id);
      // The setup sends the address and auth it showed: a token typed while it still showed the old address is not bound to the new one.
      const staleForm = await outcomeOf(t, 'logs.connection.save', { connection: { id: direct.id }, secret: TOKEN, secretFor: { url: vl.url, auth: 'bearer' } });
      refused.staleForm = await query(direct.id);
      const sent = vl.seen.length - before;
      await run('logs.connection.save', { connection: { id: direct.id }, secret: TOKEN, secretFor: { url: pulledUrl, auth: 'bearer' } }, ws.id);
      const again = await query(direct.id);
      check(
        'logs: a stored token goes only to the address the user entered it for: after a pulled change of address nothing is sent, also when the new address is saved, an agent saves the token or a form showing the old address does; entering it again binds it',
        pulled && Object.values(refused).every(unbound) && !testRefused.ok && testRefused.code === 'AUTH_REQUIRED' && agentSave.ok && staleForm.code === 'CONFLICT' && sent === 0 && again.ok && vl.seen.length > before,
        { pulled, refused, testRefused, agentSave: agentSave.ok, staleForm, sent, again: again.ok || again },
      );
    }
    {
      const hits: string[] = [];
      const trap = createServer((req, res) => {
        hits.push(`${req.headers.host}${req.url}`);
        req.resume();
        res.writeHead(307, { location: `http://localhost:${(trap.address() as AddressInfo).port}${req.url}` }).end();
      });
      await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
      const moved = await save(directTo('VL-Moved', `http://127.0.0.1:${(trap.address() as AddressInfo).port}`), TOKEN);
      // Tokens that got into the per-machine file without being entered here: one from before addresses were recorded, one shipped readable.
      const legacy = await save(directTo('VL-Legacy', vl.url));
      const shipped = await save(directTo('VL-Shipped', vl.url));
      const secrets = await readSecrets();
      await fs.writeFile(secretsFile, JSON.stringify({ ...secrets, [`logs-connection:${legacy.id}`]: secrets[`logs-connection:${direct.id}`], [`logs-connection:${shipped.id}`]: `plain:${TOKEN}` }, null, 2));
      const before = vl.seen.length;
      const redirected = await query(moved.id);
      const legacyUse = await query(legacy.id);
      const shippedUse = await query(shipped.id);
      const sent = vl.seen.length - before;
      for (const { id } of [moved, legacy, shipped]) await run('logs.connection.delete', { id }, ws.id);
      const left = [...Object.keys(await readSecrets()), ...(await secretBindings(t, 'logs-secret'))].join();
      await closeServer(trap);
      check(
        'logs: a redirect to another origin is not followed with the token, a token without a recorded address or not encrypted here is not used, and deleting a connection removes its token and binding',
        !redirected.ok && redirected.message?.includes('http://localhost:') === true && hits.length === 1 &&
          unbound(legacyUse) && !shippedUse.ok && (!host.api.secrets.available || shippedUse.message?.includes('not encrypted on this machine') === true) && sent === 0 && ![moved, legacy, shipped].some((c) => left.includes(c.id)),
        { redirected, hits, legacyUse, shippedUse, sent, left },
      );
    }

    // ---------- agents ----------

    {
      const reads = await query(grafana.id, { limit: 2 }, 'mcp');
      const gated: [string, unknown][] = [
        // The user would sign in at, or the stored token go to, wherever the agent pointed the connection.
        ['logs.connection.save', { connection: { id: grafana.id, grafanaUrl: 'https://grafana.example.invalid' } }],
        ['logs.connection.save', { connection: { id: direct.id, url: 'http://127.0.0.1:9' } }],
        ['logs.connection.delete', { id: direct.id }],
        ['logs.signout', { id: grafana.id }],
        ['logs.history.clear', {}],
      ];
      const passed: [string, Outcome][] = [];
      for (const [id, input] of gated) {
        const out = await outcomeOf(t, id, input, 'mcp');
        if (out.code !== 'MUTATION_BLOCKED') passed.push([id, out]);
      }
      const stillWork = [await query(grafana.id), await query(direct.id)];
      const hidden = ['logs_signin', 'logs_connection_copy'].filter((n) => toolNames.includes(n));
      check(
        'logs: an agent may query; moving a connection to another address, deleting it, signing out and clearing the history are gated, and signing in and copying are no tools',
        reads.ok && passed.length === 0 && stillWork.every((o) => o.ok) && toolNames.includes('logs_query') && hidden.length === 0,
        { reads: reads.ok || reads, passed, stillWork: stillWork.map((o) => o.ok || o), hidden },
      );
    }

    await run('logs.signout', { id: grafana.id }, ws.id);
    const afterSignOut = await query(grafana.id);
    check('logs: signing out ends the session on Grafana and on this machine', seen.logouts === logouts0 + 1 && afterSignOut.code === 'SIGN_IN_REQUIRED', { logouts: seen.logouts - logouts0, afterSignOut });

    return {
      after: () => vl.close(),
      ui: async (u) => {
        const { js, see, shot } = u;
        // In a whole run the UI comes long after the host checks: fresh entries, and a session whatever other parts did to it.
        fakeGrafana.logs.refresh();
        await run('logs.signin', { id: grafana.id }, ws.id);
        // The first connection's tab stays in the page, hidden, while the second one shows.
        const tab = (kind: string, selector = '') => `[data-testid=logs-connection-tab]${kind === 'grafana' ? ':not([data-kind=victorialogs])' : '[data-kind=victorialogs]'} ${selector}`;
        const one = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
        const all = (selector: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})]`;
        const click = async (selector: string) => (await see(`Boolean(${one(selector)}) && !${one(selector)}.disabled`)) && js(`${one(selector)}.click()`);
        const entries = (kind: string) => js(`${all(tab(kind, '[data-testid=logs-entry]'))}.map((r) => r.getAttribute('data-level') + ':' + r.textContent.trim())`) as Promise<string[]>;
        const g = (testId: string) => tab('grafana', `[data-testid=${testId}]`);

        await click('[data-testid=activity-item][data-drag-id=logs]');
        await click('[data-testid=logs-connection][data-kind=grafana]');
        const loaded = await see(`${all(g('logs-entry'))}.length === 5 && ${all(g('logs-level-chip'))}.length === 4 && (${one(g('logs-hits-total'))}?.textContent ?? '').trim().startsWith('5')`);
        const first = await entries('grafana');
        check(
          'ui: logs: a connection from the sidebar runs its query and shows the entries newest first, a chip per level and the histogram',
          loaded && first[0]?.startsWith('Debug:') === true && first[0].includes('cache miss') && first[4]?.includes('GET /health 200') === true,
          { loaded, first },
        );
        await shot('28a-logs-light');

        await click(tab('grafana', '[data-testid=logs-level-chip][data-level=Error]'));
        const errorsOnly = await see(`${all(g('logs-entry'))}.length === 1 && ${one(g('logs-entry'))}.getAttribute('data-level') === 'Error'`);
        await click(g('logs-entry'));
        await click(tab('grafana', '[data-testid=logs-entry-field][data-field=app] [data-testid=logs-filter-out]'));
        const composed = await see(`Boolean(${one(g('logs-empty'))}) && (${one(g('logs-composed'))}?.textContent ?? '').trim() === 'level:="Error" !app:="api"'`);
        fakeGrafana.add({ at: Date.now(), msg: 'a followed failure', fields: { _stream_id: 's-worker', app: 'worker', level: 'Error' } });
        await click(g('logs-follow'));
        const followed = await see(`${all(g('logs-entry'))}.some((r) => r.textContent.includes('a followed failure'))`);
        check(
          'ui: logs: a level chip and leaving out a value of an entry narrow the query, and following it brings in a new entry that matches',
          errorsOnly && composed && followed,
          { errorsOnly, composed, followed, query: await js(`${one(g('logs-composed'))}?.textContent.trim()`), entries: await entries('grafana') },
        );
        await click(g('logs-follow'));

        const d = (testId: string) => tab('victorialogs', `[data-testid=${testId}]`);
        await click('[data-testid=logs-connection][data-kind=victorialogs]');
        const directLoaded = await see(`${all(d('logs-entry'))}.some((r) => r.textContent.includes('payment failed'))`);
        await click(d('logs-settings'));
        await click(d('logs-test'));
        const tested = await see(`${one(d('logs-test-result'))}?.getAttribute('data-ok') === 'true'`);
        const setup = (await js(
          `({ state: ${one(d('logs-vl-secret-state'))}?.textContent.trim(), field: ${one(d('logs-vl-secret'))}?.value ?? '', leaks: ${one(tab('victorialogs', '[data-testid=logs-setup]'))}?.innerHTML.includes(${JSON.stringify(TOKEN)}) })`,
        )) as { state: string; field: string; leaks: boolean };
        check(
          'ui: logs: the direct connection shows its entries, and its setup tests it and says a token is stored without showing it',
          directLoaded && tested && setup.state === 'Stored on this machine' && setup.field === '' && setup.leaks === false,
          { directLoaded, tested, setup },
        );
        await shot('28h-logs-direct-setup-light');

        const asked = vl.seen.length;
        const loadedLink = await loadLinked(t, u, 'logs.connection', direct.id, { query: 'payment', filters: '[{"field":"level","value":"Error"}]', limit: '500' }, () => vl.seen.length === asked);
        const lines = `[...(${linkedPane('logs.connection')}?.querySelectorAll('[data-testid=logs-entry]') ?? [])].map((r) => r.textContent.trim())`;
        const found = await see(`${lines}.length === 1 && ${lines}[0].includes('payment failed')`);
        check('ui: logs: a link to a search waits for Load, then shows the entries it finds', loadedLink && found, { loadedLink, found, lines: await js(lines) });
        await shot('28i-logs-from-link-light');
      },
    };
  },
});
