import type { MockCapturedRequest, MockReplayResult, MockServerSummary } from '@quiver/core';
import { definePart, freePort, outcomeOf, scratchProject, type Outcome } from '../part';

export default definePart({
  name: 'mock',
  summary: 'Mock servers: routes and templates, capture, waiting, forward, replay, a webhook receiver that starts by itself only once the user started it, what agents may do and see, the UI',
  async run(t) {
    const { host, check, run, ws, rpc } = t;
    const { echoPort } = t.fixtures;
    const save = (server: Record<string, unknown>, workspaceId = ws.id) => run<MockServerSummary>('mock.server.save', { server }, workspaceId);
    const start = (id: string, workspaceId = ws.id) => run<MockServerSummary>('mock.server.start', { id }, workspaceId);
    const remove = (id: string, workspaceId = ws.id) => run('mock.server.delete', { id }, workspaceId);
    const captured = (serverId: string, filter: Record<string, unknown> = {}, workspaceId = ws.id) => run<MockCapturedRequest[]>('mock.request.list', { serverId, ...filter }, workspaceId);
    const asAgent = (id: string, input: unknown) => outcomeOf(t, id, input, 'mcp');
    const json = { 'content-type': 'application/json' };

    // ---------- answering ----------

    const mock = await save({
      name: 'smoke mock',
      routes: [
        { id: 'r-user', method: 'GET', path: '/users/:id', status: 200, headers: [{ id: 'h1', key: 'X-Route', value: '{{params.id}}', enabled: true }], body: '{"id":"{{params.id}}","q":"{{query.q}}","rid":"{{$uuid}}"}' },
        { id: 'r-echo', method: 'POST', path: '/echo', status: 201, body: 'hello {{body.name}} via {{headers.x-caller}}' },
        { id: 'r-any', method: 'ANY', path: '/any/*', status: 503 },
        { id: 'r-off', method: 'GET', path: '/off', enabled: false },
      ],
    });
    const base = (await start(mock.id)).url!;
    const user = await fetch(`${base}/users/42?q=abc`);
    const userBody = await user.text();
    const echo = await fetch(`${base}/echo`, { method: 'POST', headers: { ...json, 'x-caller': 'smoke' }, body: '{"name":"Ada"}' });
    const echoBody = await echo.text();
    const wildcard = await fetch(`${base}/any/a/b`, { method: 'DELETE' });
    const off = await fetch(`${base}/off`);
    const preflight = await fetch(`${base}/users/1`, { method: 'OPTIONS', headers: { origin: 'http://app.local', 'access-control-request-method': 'PUT' } });
    check(
      'mock: a started server answers by its routes, with templates over path, query, headers and body, a wildcard, the 404 fallback for a disabled route, and CORS preflights',
      user.status === 200 && user.headers.get('x-route') === '42' && /^\{"id":"42","q":"abc","rid":"[0-9a-f-]{36}"\}$/.test(userBody) && user.headers.get('access-control-allow-origin') === '*' &&
        echo.status === 201 && echoBody === 'hello Ada via smoke' && wildcard.status === 503 && off.status === 404 && preflight.status === 204 && preflight.headers.get('access-control-allow-origin') === 'http://app.local',
      { userBody, route: user.headers.get('x-route'), echo: [echo.status, echoBody], wildcard: wildcard.status, off: off.status, preflight: preflight.status },
    );
    const log = await captured(mock.id);
    check(
      'mock: every request is captured, newest first, with what was answered',
      log.map((r) => `${r.method} ${r.url} ${r.outcome} ${r.response.status}`).join() === 'OPTIONS /users/1 preflight 204,GET /off fallback 404,DELETE /any/a/b route 503,POST /echo route 201,GET /users/42?q=abc route 200' &&
        log[3]?.body === '{"name":"Ada"}' && log[3].response.body === 'hello Ada via smoke',
      log.map((r) => [r.method, r.url, r.outcome, r.response.status]),
    );

    // An agent waits for a webhook; the user replays it to the app and changes a route while the server runs.
    const waiting = rpc('tools/call', { name: 'mock_request_wait', arguments: { serverId: mock.id, timeoutMs: 60_000, method: 'PUT', path: '/hooks/:kind' } });
    // The wait only sees requests that arrive after it has begun, and nothing says when it has.
    const sent: Promise<unknown>[] = [];
    const hooks = setInterval(() => sent.push(fetch(`${base}/hooks/github?x=1`, { method: 'PUT', body: 'payload' }).catch(() => undefined)), 300);
    const waited = JSON.parse((await waiting.finally(() => clearInterval(hooks))).result?.content?.[0]?.text ?? '{}') as { request?: MockCapturedRequest };
    await Promise.all(sent);
    const hook = (await captured(mock.id, { method: 'PUT' }))[0]!;
    const replayed = await run<MockReplayResult>('mock.request.replay', { serverId: mock.id, requestId: hook.id, url: `http://127.0.0.1:${echoPort}` }, ws.id);
    const replayedAs = JSON.parse(replayed.body) as { method: string; url: string; body: string };
    await run('mock.route.save', { serverId: mock.id, route: { id: 'r-user', body: 'changed' } }, ws.id);
    const live = await fetch(`${base}/users/7`);
    check(
      'mock: an agent waits for the next request, a captured one is replayed to another server as it came, and a saved route serves at once and keeps its other fields',
      waited.request?.path === '/hooks/github' && waited.request.body === 'payload' && replayed.status === 200 && replayedAs.method === 'PUT' && replayedAs.url === '/hooks/github?x=1' && replayedAs.body === 'payload' &&
        live.headers.get('x-route') === '7' && (await live.text()) === 'changed',
      { waited: waited.request?.url, replayedAs, route: live.headers.get('x-route') },
    );

    await save({ id: mock.id, fallback: { type: 'forward', url: `http://127.0.0.1:${echoPort}/upstream` } });
    const forwarded = (await (await fetch(`${base}/not/mocked?y=2`, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-fwd': '1' }, body: 'fwd-body' })).json()) as { url: string; method: string; headers: Record<string, string>; body: string };
    await save({ id: mock.id, fallback: { type: 'forward', url: 'http://fu:fw-pass-12345@127.0.0.1:1' } });
    const down = await fetch(`${base}/down`);
    const downBody = await down.text();
    const [failed, passed] = await captured(mock.id, { limit: 2 });
    await save({ id: mock.id, fallback: { type: 'respond', status: 404, headers: [], body: 'no route' } });
    check(
      'mock: an unmatched request is forwarded with its path, headers and body and recorded; a forward that fails answers and captures a 502 without the password of the address',
      forwarded.url === '/upstream/not/mocked?y=2' && forwarded.method === 'POST' && forwarded.headers['x-fwd'] === '1' && forwarded.body === 'fwd-body' && passed?.outcome === 'forwarded' && passed.response.body.includes('fwd-body') &&
        down.status === 502 && downBody.includes('Forward failed') && failed?.response.status === 502 && !JSON.stringify([downBody, failed]).includes('fw-pass-12345'),
      { forwarded, passed: passed?.outcome, down: [down.status, downBody] },
    );

    // ---------- starting by itself: only what the user started here, as it was then ----------

    {
      const project = await scratchProject(t, 'mock-autorun');
      try {
        const planted = { id: 'planted-mock', name: 'planted mock', port: await freePort(), autoStart: true, fallback: { type: 'respond', status: 200, headers: [], body: 'got {{body.event}}' }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
        await project.plant('mock-servers', planted);
        const open = async () => {
          const { id } = await project.reopen();
          return { id, servers: await run<MockServerSummary[]>('mock.server.list', {}, id) };
        };
        const running = (o: { servers: MockServerSummary[] }) => o.servers.filter((s) => s.running).map((s) => s.name);
        const shipped = await open();
        const agentStart = await project.asAgent('mock.server.start', { id: planted.id });
        const agentSave = await project.asAgent('mock.server.save', { server: { name: 'agent auto', autoStart: true } });
        const afterAgent = await open();
        const agentApproved = (await project.approvals()).keys;
        await start(planted.id, afterAgent.id);
        const webhook = await (await fetch(`http://127.0.0.1:${planted.port}/webhooks/stripe`, { method: 'POST', headers: json, body: '{"event":"invoice.paid"}' })).text();
        // Another project's server on the same port, while this one listens.
        const busy = await save({ name: 'busy', port: planted.port });
        const taken = await outcomeOf(t, 'mock.server.start', { id: busy.id });
        await remove(busy.id);
        const afterUser = await open();
        const kept = await captured(planted.id, {}, afterUser.id);
        check(
          'mock: a server that came with the project does not start by itself, nor after an agent started or saved one; once the user started it here it does on the next open',
          shipped.servers.length === 1 && running(shipped).length === 0 && agentStart.ok && agentSave.ok && agentApproved.length === 0 && afterAgent.servers.length === 2 && running(afterAgent).length === 0 && running(afterUser).join() === 'planted mock',
          { shipped: running(shipped), agentStart, agentSave, agentApproved, afterAgent: running(afterAgent), afterUser: running(afterUser) },
        );
        check(
          'mock: a webhook receiver answers from its fallback and keeps what it received across a reopen, and a server on a port in use is refused naming the one that has it',
          webhook === 'got invoice.paid' && kept.length === 1 && kept[0]?.body === '{"event":"invoice.paid"}' && !taken.ok && /already in use by mock server "planted mock" in /.test(taken.message ?? ''),
          { webhook, kept: kept.map((r) => r.body), taken },
        );
        await project.plant('mock-servers', { ...planted, fallback: { type: 'forward', url: `http://127.0.0.1:${echoPort}` } });
        const changed = await open();
        for (const s of changed.servers) await remove(s.id, changed.id);
        const approvals = (await project.approvals()).keys;
        check('mock: a pulled change of what a server answers stops it from starting by itself, and deleting a server drops its approval', running(changed).length === 0 && changed.servers.length === 2 && approvals.length === 0, { changed: running(changed), approvals });
      } finally {
        await project.dispose();
      }
    }

    // ---------- agents ----------

    {
      const free = await asAgent('mock.server.save', { server: { name: 'smoke agent gating', routes: [] } });
      const id = (free.result as MockServerSummary | undefined)?.id ?? '';
      const freeRoute = await asAgent('mock.route.save', { serverId: id, route: { method: 'GET', path: '/a', body: 'a' } });
      const recorded = host.config.get().mock.ports.some((r) => r.serverId === id);
      const forward = { type: 'forward', url: `http://127.0.0.1:${echoPort}` };
      const route = { method: 'GET', path: '/b', body: 'b' };
      const gated: [string, unknown][] = [
        ['mock.server.start', { id }],
        ['mock.server.save', { server: { id, host: '0.0.0.0' } }],
        ['mock.server.save', { server: { id, autoStart: true } }],
        ['mock.server.save', { server: { id, fallback: forward } }],
        ['mock.server.save', { server: { name: 'smoke agent lan', host: '0.0.0.0' } }],
        // The running one: a change of what the user's app is served at once.
        ['mock.server.save', { server: { id: mock.id, name: 'renamed' } }],
        ['mock.route.save', { serverId: mock.id, route }],
        ['mock.server.stop', { id: mock.id }],
        ['mock.server.delete', { id: mock.id }],
        ['mock.request.clear', { serverId: mock.id }],
        // Sends the captured Authorization and Cookie headers to any URL the agent names.
        ['mock.request.replay', { serverId: mock.id, requestId: hook.id, url: `http://127.0.0.1:${echoPort}` }],
      ];
      const outcomes: [string, Outcome][] = [];
      for (const [command, input] of gated) outcomes.push([command, await asAgent(command, input)]);
      await save({ id, host: '0.0.0.0' });
      outcomes.push(['a route of a server open to the network', await asAgent('mock.route.save', { serverId: id, route })]);
      await remove(id);
      const through = outcomes.filter(([, o]) => o.code !== 'MUTATION_BLOCKED');
      check(
        'mock: an agent saves a stopped loopback server and its routes freely (which records no port); starting, a LAN host, autoStart, a forward, changing a running server, stopping, deleting, clearing and replaying are gated',
        free.ok && freeRoute.ok && !recorded && through.length === 0,
        { free: free.ok || free, freeRoute: freeRoute.ok || freeRoute, recorded, through },
      );
    }
    {
      const SECRETS = ['mk-route-12345', 'mk-tok-12345', 'mk-cookie-12345', 'mk-sig-12345', 's3cret'];
      const leaks = (value: unknown) => SECRETS.filter((s) => JSON.stringify(value).includes(s));
      const masked = await save({ name: 'smoke masked', routes: [{ id: 'mr', method: 'ANY', path: '/m/*', status: 200, headers: [{ id: 'mh', key: 'X-Api-Token', value: 'mk-route-12345', enabled: true }], body: 'ok' }] });
      // The secrets of every environment are scrubbed, not only the active one's, which an agent can switch: "s3cret" is the token of one that is not active now.
      const active = (await run<{ id: string | null }>('api.environment.active', {}, ws.id)).id;
      await run('api.environment.setActive', { id: null }, ws.id);
      try {
        const { url } = await start(masked.id);
        await fetch(`${url}/m/mk-tok-12345?sig=mk-sig-12345`, { method: 'POST', headers: { authorization: 'Bearer mk-tok-12345', cookie: 'sid=mk-cookie-12345', 'content-type': 'text/plain' }, body: 'echo mk-tok-12345 s3cret' });
        const userReads = await captured(masked.id, { path: '/m/mk-tok-12345' });
        const agentSearch = await asAgent('mock.request.list', { serverId: masked.id, path: '/m/mk-tok-12345' });
        const agentServer = await asAgent('mock.server.get', { id: masked.id });
        const agentRequest = await asAgent('mock.request.get', { serverId: masked.id, id: userReads[0]?.id ?? '' });
        const shown = agentRequest.result as MockCapturedRequest | undefined;
        check(
          'mock: an agent reads the credentials of a route, and of a captured request (Authorization, cookie, query, path, body, secret variables of any environment), only as masks, and cannot find a secret by filtering on it',
          active !== null && userReads.length === 1 && leaks(userReads).length >= 4 && agentServer.ok && shown?.body === 'echo •••••••• ••••••••' && shown.headers.some(([k, v]) => k === 'authorization' && v === 'Bearer ••••••••') &&
            leaks([agentServer.result, shown]).length === 0 && agentSearch.ok && (agentSearch.result as MockCapturedRequest[]).length === 0,
          { active, userReads: leaks(userReads), agentLeaks: leaks([agentServer, agentRequest]), shown: shown && { headers: shown.headers, url: shown.url, body: shown.body }, agentSearch },
        );
      } finally {
        await run('api.environment.setActive', { id: active }, ws.id);
        await remove(masked.id);
      }
    }

    return {
      ui: async ({ js, see, shot }) => {
        const find = (testId: string, text: string) => `[...document.querySelectorAll('[data-testid=${testId}]')].find((r) => r.textContent.includes(${JSON.stringify(text)}))`;
        const click = async (element: string) => (await see(`Boolean(${element})`)) && js(`${element}.click()`);
        await click(`document.querySelector('[data-testid=activity-item][data-drag-id=mock]')`);
        await click(find('mock-server', 'smoke mock'));
        await click(find('mock-route-item', '/users/:id'));
        const routeOpen = await see(`document.querySelector('[data-testid=mock-route-path]')?.value === '/users/:id' && document.querySelector('[data-testid=mock-server-url]')?.textContent === ${JSON.stringify(base)}`);
        const routes = await js(`document.querySelectorAll('[data-testid=mock-route-item]').length`);
        check('ui: mock: a server from the sidebar shows its address and routes, and a route opens in the editor', routeOpen && routes === 4, { routeOpen, routes });
        await shot('12-mock-routes-light');

        await click(`[...document.querySelectorAll('[data-testid=mock-server-tab] [role=tab]')].find((b) => b.textContent.startsWith('Requests'))`);
        await see(`Boolean(${find('mock-request', '/echo')})`);
        await fetch(`${base}/live`, { method: 'PATCH' });
        const arrived = await see(`Boolean(${find('mock-request', '/live')})`);
        await click(find('mock-request', '/echo'));
        const detail = `(document.querySelector('[data-testid=mock-request-detail]')?.textContent ?? '')`;
        const shown = await see(`['POST', '/echo', '201', 'Ada'].every((x) => ${detail}.includes(x))`);
        check('ui: mock: captured requests are listed as they arrive, and one opens with its body and what was answered', arrived && shown, { arrived, detail: String(await js(detail)).slice(0, 200) });
        await shot('13-mock-requests-light');
      },
    };
  },
});
