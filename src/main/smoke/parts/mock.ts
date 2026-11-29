import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { MockCapturedRequest, MockReplayResult, MockRoute, MockServerSummary, WorkspaceInfo } from '@quiver/core';
import { definePart, freePort, outcomeOf, scratchProject, until } from '../part';

export default definePart({
  name: 'mock',
  summary: 'Mock servers: routes, templates, capture, forward, replay, the webhook receiver, agents over MCP, the UI',
  async run(t) {
    const { host, check, run, ws, folder, hooksFolder, rpc, toolNames: names } = t;
    const { echoPort } = t.fixtures;

    // ---------- mock servers: routes with templates, fallback, capture, wait, hot reload, forward, replay, webhook receiver ----------
    interface WaitOut {
      request: MockCapturedRequest | null;
      timedOut: boolean;
    }
    const mock = await run<MockServerSummary>(
      'mock.server.save',
      {
        server: {
          name: 'smoke mock',
          routes: [
            { id: 'r-user', method: 'GET', path: '/users/:id', status: 200, headers: [{ id: 'h1', key: 'X-Route', value: '{{params.id}}', enabled: true }], body: '{"id":"{{params.id}}","q":"{{query.q}}","rid":"{{$uuid}}"}' },
            { id: 'r-echo', method: 'POST', path: '/echo', status: 201, body: 'hello {{body.name}} via {{headers.x-caller}}' },
            { id: 'r-slow', method: 'ANY', path: '/slow/*', status: 503, delayMs: 300 },
            { id: 'r-off', method: 'GET', path: '/off', enabled: false },
          ],
        },
      },
      ws.id,
    );
    check('mock: server saved with a random five-digit port and route defaults', mock.port >= 10000 && mock.port <= 32767 && !mock.running && mock.routes.length === 4 && mock.routes[2].enabled && mock.routes[1].headers.length === 0, { port: mock.port });
    check('mock: definition committed to the project', (await fs.stat(path.join(folder, '.quiver', 'mock-servers', `${mock.id}.json`))).isFile());
    const mockStarted = await run<MockServerSummary>('mock.server.start', { id: mock.id }, ws.id);
    check('mock: server starts', mockStarted.running && mockStarted.url === `http://127.0.0.1:${mock.port}`, mockStarted.url);
    const base = mockStarted.url!;
    const r1 = await fetch(`${base}/users/42?q=abc`);
    const j1 = (await r1.json()) as { id: string; q: string; rid: string };
    check(
      'mock: route with params, query and dynamic values',
      r1.status === 200 && r1.headers.get('x-route') === '42' && (r1.headers.get('content-type') ?? '').includes('application/json') && j1.id === '42' && j1.q === 'abc' && /^[0-9a-f-]{36}$/.test(j1.rid),
      j1,
    );
    check('mock: cors header on every answer', r1.headers.get('access-control-allow-origin') === '*');
    const r2 = await fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-caller': 'smoke' }, body: '{"name":"Ada"}' });
    const t2 = await r2.text();
    check('mock: body and header templates', r2.status === 201 && t2 === 'hello Ada via smoke', t2);
    const slowStart = Date.now();
    const r3 = await fetch(`${base}/slow/a/b`, { method: 'DELETE' });
    check('mock: wildcard route with delay', r3.status === 503 && Date.now() - slowStart >= 280, Date.now() - slowStart);
    const r4 = await fetch(`${base}/off`);
    check('mock: disabled route falls through to the 404 fallback', r4.status === 404);
    const headRes = await fetch(`${base}/users/1`, { method: 'HEAD' });
    check('mock: HEAD matches a GET route without a body', headRes.status === 200 && (await headRes.text()) === '');
    const preflight = await fetch(`${base}/anything`, { method: 'OPTIONS', headers: { origin: 'http://app.local', 'access-control-request-method': 'PUT' } });
    check('mock: preflight answered with the requesting origin', preflight.status === 204 && preflight.headers.get('access-control-allow-origin') === 'http://app.local' && preflight.headers.get('access-control-allow-methods') === 'PUT');
    const mockLog = await run<MockCapturedRequest[]>('mock.request.list', { serverId: mock.id }, ws.id);
    check(
      'mock: every request captured newest first with what was answered',
      mockLog.length === 6 && mockLog[0].outcome === 'preflight' && mockLog[5].routeId === 'r-user' && mockLog[5].query.q === 'abc' && mockLog[4].body === '{"name":"Ada"}' && mockLog[4].response.body === 'hello Ada via smoke' && mockLog[2].outcome === 'fallback',
      mockLog.map((r) => [r.method, r.url, r.outcome, r.response.status]),
    );
    const mockFiltered = await run<MockCapturedRequest[]>('mock.request.list', { serverId: mock.id, method: 'post', path: '/echo' }, ws.id);
    check('mock: list filters by method and path pattern', mockFiltered.length === 1 && mockFiltered[0].routeId === 'r-echo');
    const mockList = await run<MockServerSummary[]>('mock.server.list', {}, ws.id);
    check('mock: list carries running state and request count', mockList.find((s) => s.id === mock.id)?.requestCount === 6 && mockList.find((s) => s.id === mock.id)?.running === true);
    const waiting = run<WaitOut>('mock.request.wait', { serverId: mock.id, timeoutMs: 5000, method: 'PUT', path: '/hooks/:kind' }, ws.id);
    setTimeout(() => void fetch(`${base}/hooks/github?x=1`, { method: 'PUT', body: 'payload' }).catch(() => undefined), 150);
    const waited = await waiting;
    check('mock: wait resolves with the matching request', !waited.timedOut && waited.request?.method === 'PUT' && waited.request.path === '/hooks/github' && waited.request.body === 'payload', waited.request?.url);
    const waitedOut = await run<WaitOut>('mock.request.wait', { serverId: mock.id, timeoutMs: 200, path: '/never' }, ws.id);
    check('mock: wait times out cleanly', waitedOut.timedOut && waitedOut.request === null);
    const routeSaved = await run<{ route: MockRoute; server: MockServerSummary }>('mock.route.save', { serverId: mock.id, route: { id: 'r-user', body: '{"changed":true}' } }, ws.id);
    const r5 = await fetch(`${base}/users/7`);
    check('mock: route update keeps other fields and applies to the running server', routeSaved.route.path === '/users/:id' && routeSaved.route.headers.length === 1 && routeSaved.server.running && ((await r5.json()) as { changed: boolean }).changed === true);
    const renamed = await run<MockServerSummary>('mock.server.save', { server: { id: mock.id, name: 'smoke mock renamed' } }, ws.id);
    check('mock: partial server update keeps routes and port', renamed.name === 'smoke mock renamed' && renamed.routes.length === 4 && renamed.port === mock.port && renamed.running);
    await run('mock.server.save', { server: { id: mock.id, name: 'smoke mock', fallback: { type: 'forward', url: `http://127.0.0.1:${echoPort}/upstream` } } }, ws.id);
    const r6 = await fetch(`${base}/not/mocked?y=2`, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-fwd': '1' }, body: 'fwd-body' });
    const j6 = (await r6.json()) as { url: string; method: string; headers: Record<string, string>; body: string };
    check(
      'mock: unmatched requests forward to the upstream with path, headers and body',
      r6.status === 200 && r6.headers.get('x-echo') === 'yes' && j6.url === '/upstream/not/mocked?y=2' && j6.method === 'POST' && j6.headers['x-fwd'] === '1' && j6.body === 'fwd-body',
      j6,
    );
    const fwdLog = await run<MockCapturedRequest[]>('mock.request.list', { serverId: mock.id, limit: 1 }, ws.id);
    check('mock: forwarded exchange recorded', fwdLog[0].outcome === 'forwarded' && fwdLog[0].response.status === 200 && fwdLog[0].response.body.includes('fwd-body'), fwdLog[0].outcome);
    const r7 = await fetch(`${base}/users/9`);
    check('mock: routes still win over forwarding', r7.status === 200 && r7.headers.get('x-route') === '9');
    await run('mock.server.save', { server: { id: mock.id, fallback: { type: 'forward', url: 'http://127.0.0.1:1' } } }, ws.id);
    const r8 = await fetch(`${base}/down`);
    const j8 = (await r8.json()) as { message?: string };
    check('mock: unreachable upstream yields 502 with the reason', r8.status === 502 && (j8.message ?? '').length > 0, j8);
    const hook = (await run<MockCapturedRequest[]>('mock.request.list', { serverId: mock.id, method: 'PUT' }, ws.id))[0];
    const replayed = await run<MockReplayResult>('mock.request.replay', { serverId: mock.id, requestId: hook.id, url: `http://127.0.0.1:${echoPort}` }, ws.id);
    const jr = JSON.parse(replayed.body) as { method: string; url: string; body: string; headers: Record<string, string> };
    check('mock: replay sends method, path, query and body to another server', replayed.status === 200 && jr.method === 'PUT' && jr.url === '/hooks/github?x=1' && jr.body === 'payload' && !('content-length' in jr.headers && jr.headers['content-length'] !== '7'), jr);
    const gotOne = await run<MockCapturedRequest>('mock.request.get', { serverId: mock.id, id: hook.id }, ws.id);
    check('mock: request.get', gotOne.id === hook.id && gotOne.remoteAddress.length > 0);
    // Webhook receiver in a second workspace: no routes, templated 200 fallback, autostart, log persisted across close and reopen.
    const ws2 = await run<WorkspaceInfo>('workspace.open', { path: hooksFolder }, null);
    const hooks = await run<MockServerSummary>(
      'mock.server.save',
      { server: { name: 'hooks', autoStart: true, fallback: { type: 'respond', status: 200, headers: [], body: '{"ok":true,"got":"{{body.event}}"}' } } },
      ws2.id,
    );
    await run('mock.server.start', { id: hooks.id }, ws2.id);
    const portRecords = host.config.get().mock.ports;
    check(
      'mock: ports of every project are recorded in the global config',
      hooks.port !== mock.port &&
        portRecords.some((r) => r.port === mock.port && r.serverId === mock.id && r.workspace === ws.path) &&
        portRecords.some((r) => r.port === hooks.port && r.serverId === hooks.id && r.workspace === ws2.path && r.name === 'hooks'),
      portRecords,
    );
    const rh = await fetch(`http://127.0.0.1:${hooks.port}/webhooks/stripe`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"event":"invoice.paid"}' });
    check('mock: webhook receiver answers the templated fallback', rh.status === 200 && ((await rh.json()) as { got: string }).got === 'invoice.paid');
    await run('workspace.close', { id: ws2.id }, null);
    const closedFetch = await fetch(`http://127.0.0.1:${hooks.port}/`).catch(() => null);
    check('mock: closing the workspace stops its servers', closedFetch === null);
    const ws2b = await run<WorkspaceInfo>('workspace.open', { path: hooksFolder }, null);
    const hooksAfter = await run<MockServerSummary>('mock.server.get', { id: hooks.id }, ws2b.id);
    check('mock: autostart on workspace open with the persisted request count', hooksAfter.running && hooksAfter.requestCount === 1, { running: hooksAfter.running, count: hooksAfter.requestCount, error: hooksAfter.error });
    const persisted = await run<MockCapturedRequest[]>('mock.request.list', { serverId: hooks.id }, ws2b.id);
    check('mock: persisted request keeps its body', persisted[0]?.body === '{"event":"invoice.paid"}' && persisted[0].outcome === 'fallback');
    const clash = await host.invoke('mock.server.save', { server: { name: 'clash', port: mock.port } }, { caller: 'ui', workspaceId: ws.id });
    check('mock: duplicate port within a workspace is refused', !clash.ok && clash.error.code === 'INVALID_INPUT', clash.ok ? 'ok?' : clash.error.message);
    const busy = await run<MockServerSummary>('mock.server.save', { server: { name: 'busy', port: hooks.port } }, ws.id);
    const busyStart = await host.invoke('mock.server.start', { id: busy.id }, { caller: 'ui', workspaceId: ws.id });
    const busySummary = await run<MockServerSummary>('mock.server.get', { id: busy.id }, ws.id);
    check('mock: starting on a taken port names the other project\'s server and keeps the error on the summary', !busyStart.ok && /already in use by mock server "hooks" in /.test(busyStart.error.message) && /in use/.test(busySummary.error ?? ''), busyStart.ok ? 'ok?' : busyStart.error.message);
    await run('mock.server.delete', { id: busy.id }, ws.id);
    check('mock: deleting a server forgets its port record', !host.config.get().mock.ports.some((r) => r.serverId === busy.id) && host.config.get().mock.ports.some((r) => r.serverId === hooks.id));
    const cleared = await run<{ cleared: number }>('mock.request.clear', { serverId: mock.id }, ws.id);
    check('mock: clear drops the log', cleared.cleared === 11 && (await run<MockCapturedRequest[]>('mock.request.list', { serverId: mock.id }, ws.id)).length === 0, cleared);
    const mockStopped = await run<MockServerSummary>('mock.server.stop', { id: mock.id }, ws.id);
    const stoppedFetch = await fetch(`${base}/users/1`).catch(() => null);
    check('mock: stop releases the port', !mockStopped.running && mockStopped.url === null && stoppedFetch === null);
    // Leave it running with three captured requests for the MCP and UI checks below.
    await run('mock.server.save', { server: { id: mock.id, fallback: { type: 'respond', status: 404, headers: [], body: '{"error":"no mock route matched"}' } } }, ws.id);
    await run('mock.server.start', { id: mock.id }, ws.id);
    await fetch(`${base}/users/1?q=ui`);
    await fetch(`${base}/echo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"Ada"}' });
    await fetch(`${base}/missing`);

    check('mcp lists mock tools', ['mock_server_list', 'mock_server_save', 'mock_route_save', 'mock_request_list', 'mock_request_wait', 'mock_request_replay'].every((n) => names.includes(n)), names.filter((n) => n.startsWith('mock')));
    const mcpMockRequests = await rpc('tools/call', { name: 'mock_request_list', arguments: { serverId: mock.id, limit: 5 } });
    check('mcp reads captured requests', mcpMockRequests.result?.isError !== true && (JSON.parse(mcpMockRequests.result?.content?.[0]?.text ?? '[]') as unknown[]).length === 3, mcpMockRequests.result?.content?.[0]?.text?.slice(0, 120));
    for (const [tool, args] of [
      ['mock_server_delete', { id: mock.id }],
      ['mock_server_stop', { id: mock.id }],
      ['mock_request_clear', { serverId: mock.id }],
      // A replay re-sends the captured Authorization and Cookie headers to any URL the agent names.
      ['mock_request_replay', { serverId: mock.id, requestId: hook.id, url: `http://127.0.0.1:${echoPort}` }],
    ] as const) {
      const blockedMock = await rpc('tools/call', { name: tool, arguments: args });
      check(`mcp blocks ${tool} by default`, blockedMock.result?.isError === true && (blockedMock.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED'));
    }
    // A route saved on a running server changes what the user's app is served at once: it needs mutations.
    const blockedRoute = await rpc('tools/call', { name: 'mock_route_save', arguments: { serverId: mock.id, route: { method: 'GET', path: '/from-agent', body: '{"agent":true}' } } });
    check('mcp blocks mock_route_save on a running server by default', blockedRoute.result?.isError === true && (blockedRoute.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED'), blockedRoute.result?.content?.[0]?.text?.slice(0, 120));
    const mcpMockRoute = await outcomeOf(t, 'mock.route.save', { serverId: mock.id, route: { method: 'GET', path: '/from-agent', body: '{"agent":true}' } }, 'mcp', true);
    const agentRoute = await fetch(`${base}/from-agent`);
    check('mcp can add a mock route that serves immediately, with mutations allowed', mcpMockRoute.ok && agentRoute.status === 200 && ((await agentRoute.json()) as { agent: boolean }).agent === true, mcpMockRoute.message);
    await fetch(`${base}/from-agent`, { method: 'DELETE' });

    // What an agent may do to a server without mutations: a stopped, loopback, canned mock and its routes, nothing else.
    {
      const free = await outcomeOf(t, 'mock.server.save', { server: { name: 'smoke agent gating', routes: [] } }, 'mcp');
      const id = (free.result as MockServerSummary | undefined)?.id ?? '';
      const freeRoute = await outcomeOf(t, 'mock.route.save', { serverId: id, route: { method: 'GET', path: '/a', body: 'a' } }, 'mcp');
      const blocked = await Promise.all([
        outcomeOf(t, 'mock.server.start', { id }, 'mcp'),
        outcomeOf(t, 'mock.server.save', { server: { id, host: '0.0.0.0' } }, 'mcp'),
        outcomeOf(t, 'mock.server.save', { server: { id, autoStart: true } }, 'mcp'),
        outcomeOf(t, 'mock.server.save', { server: { id, fallback: { type: 'forward', url: `http://127.0.0.1:${echoPort}` } } }, 'mcp'),
        outcomeOf(t, 'mock.server.save', { server: { name: 'smoke agent lan', host: '0.0.0.0' } }, 'mcp'),
      ]);
      // The free save of a stopped server records no port in the machine-wide config.
      const recorded = host.config.get().mock.ports.some((r) => r.serverId === id);
      await run('mock.server.save', { server: { id, host: '0.0.0.0' } }, ws.id);
      // Its routes, while it is stopped but listens beyond this machine, need mutations as its save does.
      const lanRoute = await outcomeOf(t, 'mock.route.save', { serverId: id, route: { method: 'GET', path: '/b', body: 'b' } }, 'mcp');
      check('mock: an agent saving a stopped server records no port, and a route of a stopped server listening beyond loopback needs mutations', !recorded && lanRoute.code === 'MUTATION_BLOCKED', { recorded, lanRoute: lanRoute.code });
      const backToLoopback = await outcomeOf(t, 'mock.server.save', { server: { id, host: '127.0.0.1' } }, 'mcp');
      await run('mock.server.save', { server: { id, host: '127.0.0.1' } }, ws.id);
      await run('mock.server.start', { id }, ws.id);
      const whileRunning = await outcomeOf(t, 'mock.server.save', { server: { id, name: 'renamed' } }, 'mcp');
      check(
        'mock: an agent saves a stopped loopback canned server and its routes freely; start, a LAN host, autoStart, a forward, changing those, or saving a running one needs mutations',
        free.ok && freeRoute.ok && [...blocked, backToLoopback, whileRunning].every((o) => o.code === 'MUTATION_BLOCKED'),
        { free: free.code, freeRoute: freeRoute.code, blocked: [...blocked, backToLoopback, whileRunning].map((o) => o.code) },
      );
      if (id) await run('mock.server.delete', { id }, ws.id);
      const lan = (await run<MockServerSummary[]>('mock.server.list', {}, ws.id)).find((s) => s.name === 'smoke agent lan');
      if (lan) await run('mock.server.delete', { id: lan.id }, ws.id);
    }

    // What an agent reads of a mock server and of what it captured: credentials masked; its save back keeps them.
    {
      const asAgent = (id: string, input: unknown) => host.invoke(id, input, { caller: 'mcp', workspaceId: ws.id });
      const leaks = (value: unknown) => ['mk-route-12345', 'mk-tok-12345', 'mk-cookie-12345', 'mk-sig-12345'].filter((s) => JSON.stringify(value).includes(s));
      const masked = await run<MockServerSummary>('mock.server.save', { server: { name: 'smoke masked', routes: [{ id: 'mr', method: 'ANY', path: '/m', status: 200, headers: [{ id: 'mh', key: 'X-Api-Token', value: 'mk-route-12345', enabled: true }], body: 'ok' }] } }, ws.id);
      const started = await run<MockServerSummary>('mock.server.start', { id: masked.id }, ws.id);
      await fetch(`${started.url}/m?sig=mk-sig-12345`, { method: 'POST', headers: { authorization: 'Bearer mk-tok-12345', cookie: 'sid=mk-cookie-12345', 'content-type': 'text/plain' }, body: 'echo mk-tok-12345' });
      const uiCaptured = (await run<MockCapturedRequest[]>('mock.request.list', { serverId: masked.id }, ws.id))[0];
      const agentCaptured = await asAgent('mock.request.get', { serverId: masked.id, id: uiCaptured.id });
      const shown = agentCaptured.ok ? (agentCaptured.result as MockCapturedRequest) : null;
      check(
        'mock agent masks: mock_request_get shows masks for the Authorization, Cookie and credential query and scrubs the body, the UI the values',
        shown !== null && leaks(shown).length === 0 && shown.headers.some(([k, v]) => k === 'authorization' && v === 'Bearer ••••••••') && shown.body === 'echo ••••••••' && leaks(uiCaptured).length >= 3,
        { shown: shown && { headers: shown.headers, url: shown.url, body: shown.body }, ui: leaks(uiCaptured) },
      );
      const agentServer = await asAgent('mock.server.get', { id: masked.id });
      const file = path.join(folder, '.quiver', 'mock-servers', `${masked.id}.json`);
      const before = await fs.readFile(file, 'utf8');
      // It is running, so the save needs mutations.
      const back = await outcomeOf(t, 'mock.server.save', { server: agentServer.ok ? agentServer.result : {} }, 'mcp', true);
      const after = await fs.readFile(file, 'utf8');
      check(
        'mock agent masks: mock_server_get masks route headers, and an agent saving it back changes nothing on disk',
        agentServer.ok && leaks(agentServer.result).length === 0 && back.ok && JSON.stringify({ ...JSON.parse(after), updatedAt: '' }) === JSON.stringify({ ...JSON.parse(before), updatedAt: '' }),
        { back: back.ok || back.message, after: (JSON.parse(after) as MockServerSummary).routes[0]?.headers },
      );
      // An agent's path filter looks at the path as the agent reads it: a pattern naming a secret the request carried matches nothing.
      await fetch(`${started.url}/p/mk-tok-12345`, { headers: { authorization: 'Bearer mk-tok-12345' } });
      const agentByPath = await asAgent('mock.request.list', { serverId: masked.id, path: '/p/mk-tok-12345' });
      const uiByPath = await run<MockCapturedRequest[]>('mock.request.list', { serverId: masked.id, path: '/p/mk-tok-12345' }, ws.id);
      check(
        'mock agent masks: mock_request_list filters by path after masking, so a path naming a captured secret matches nothing for an agent',
        agentByPath.ok && (agentByPath.result as MockCapturedRequest[]).length === 0 && uiByPath.length === 1,
        { agent: agentByPath.ok ? (agentByPath.result as MockCapturedRequest[]).map((r) => r.path) : agentByPath.error, ui: uiByPath.length },
      );
      // The secrets of every environment are scrubbed, not only the active one's: an agent that switches to no
      // environment still reads the secret variable "token" (s3cret) masked in what was captured.
      {
        const activeBefore = (await run<{ id: string | null }>('api.environment.active', {}, ws.id)).id;
        const switched = await asAgent('api.environment.setActive', { id: null });
        try {
          await fetch(`${started.url}/env-secret`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'the token is s3cret' });
          const latest = (await run<MockCapturedRequest[]>('mock.request.list', { serverId: masked.id, path: '/env-secret' }, ws.id))[0];
          const agentLatest = await asAgent('mock.request.get', { serverId: masked.id, id: latest?.id ?? '' });
          check(
            'mock agent masks: with no environment active, an agent still reads a secret variable of another environment masked in a capture',
            switched.ok && activeBefore !== null && latest?.body === 'the token is s3cret' && agentLatest.ok && (agentLatest.result as MockCapturedRequest).body === 'the token is ••••••••',
            { switched: switched.ok || switched.error, activeBefore, agent: agentLatest.ok ? (agentLatest.result as MockCapturedRequest).body : agentLatest.error },
          );
        } finally {
          await run('api.environment.setActive', { id: activeBefore }, ws.id);
        }
      }
      await run('mock.server.delete', { id: masked.id }, ws.id);
      // A forward that fails answers (and captures) a 502 naming the forward URL: without its credentials.
      const forwarding = await run<MockServerSummary>('mock.server.save', { server: { name: 'smoke forward fails', routes: [], fallback: { type: 'forward', url: 'http://fu:fw-pass-12345@127.0.0.1:1' } } }, ws.id);
      const fwStarted = await run<MockServerSummary>('mock.server.start', { id: forwarding.id }, ws.id);
      const answered = await (await fetch(`${fwStarted.url}/anything`)).text();
      const fwCaptured = (await run<MockCapturedRequest[]>('mock.request.list', { serverId: forwarding.id }, ws.id))[0];
      check(
        'mock: a failed forward answers and captures the forward URL without its password',
        answered.includes('Forward failed') && !answered.includes('fw-pass-12345') && fwCaptured?.response?.body.includes('Forward failed') === true && !JSON.stringify(fwCaptured).includes('fw-pass-12345'),
        { answered: answered.slice(0, 200) },
      );
      await run('mock.server.delete', { id: forwarding.id }, ws.id);
    }

    // Starting by itself: a server a cloned repository ships with autoStart listens only once the user started it here,
    // as it is defined now; an agent never approves one.
    {
      const project = await scratchProject(t, 'mock-autorun');
      try {
        const planted = { id: 'planted-mock', name: 'planted mock', port: await freePort(), autoStart: true, fallback: { type: 'respond', status: 200, headers: [], body: 'planted' }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
        await project.plant('mock-servers', planted);
        const running = async (p: { id: string }, id: string) => (await run<MockServerSummary>('mock.server.get', { id }, p.id)).running;
        let opened = await project.reopen();
        const firstOpen = await running(opened, planted.id);
        const started = await run<MockServerSummary>('mock.server.start', { id: planted.id }, opened.id);
        opened = await project.reopen();
        const afterStart = await running(opened, planted.id);
        check(
          'mock: a committed server with autoStart does not listen on open until the user starts it here, then does on the next open',
          !firstOpen && started.running && afterStart && (await project.approvals()).keys.length === 1,
          { firstOpen, started: started.running, afterStart },
        );
        await project.plant('mock-servers', { ...planted, fallback: { type: 'forward', url: `http://127.0.0.1:${echoPort}` } });
        opened = await project.reopen();
        check('mock: a pull that changes what it answers revokes it', !(await running(opened, planted.id)));
        const agentStart = await project.asAgent('mock.server.start', { id: planted.id });
        const agentSave = await project.asAgent('mock.server.save', { server: { name: 'agent auto', autoStart: true } });
        const agentServer = (await run<MockServerSummary[]>('mock.server.list', {}, opened.id)).find((s) => s.name === 'agent auto');
        opened = await project.reopen();
        check(
          'mock: an agent starting a server or saving one with autoStart never approves it',
          agentStart.ok && agentSave.ok && !(await running(opened, planted.id)) && agentServer !== undefined && !(await running(opened, agentServer.id)) && (await project.approvals()).keys.length === 1,
          { agentStart, agentSave },
        );
        const byHand = await run<MockServerSummary>('mock.server.save', { server: { name: 'by hand', autoStart: true } }, opened.id);
        for (const id of [planted.id, agentServer?.id ?? '']) await run('mock.server.delete', { id }, opened.id);
        opened = await project.reopen();
        check(
          'mock: a server the user creates with autoStart starts on open, and deleting one drops its approval',
          (await running(opened, byHand.id)) && (await project.approvals()).keys.join() === `${opened.id}:mock-server:${byHand.id}`,
          (await project.approvals()).keys,
        );
        await run('mock.server.delete', { id: byHand.id }, opened.id);
      } finally {
        await project.dispose();
      }
    }

    return {
      ui: async (u) => {
        const { js, wait, shot } = u;
        // Mock servers module: server rows, route editor, live request list with detail.
        const clickedMock = await js(
          `(() => { const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '') === 'Mock servers'); if (btn) btn.click(); return Boolean(btn); })()`,
        );
        check('ui: mock servers module button', clickedMock === true);
        await wait(800);
        const mockRows = await js(`[...document.querySelectorAll('[data-testid=mock-server]')].map((r) => [r.textContent, r.getAttribute('data-running')])`);
        check(
          'ui: server row shows name, port and running state',
          Array.isArray(mockRows) && mockRows.length === 1 && mockRows[0][0].includes('smoke mock') && mockRows[0][0].includes(`:${mock.port}`) && mockRows[0][1] === 'true',
          mockRows,
        );
        const clickedServer = await js(`(() => { const row = document.querySelector('[data-testid=mock-server]'); if (row) row.click(); return Boolean(row); })()`);
        check('ui: server row opens its tab', clickedServer === true);
        await wait(1000);
        const routeItems = await js(`document.querySelectorAll('[data-testid=mock-route-item]').length`);
        check('ui: routes listed in the tab', routeItems === 5, routeItems);
        const clickedRoute = await js(
          `(() => { const el = [...document.querySelectorAll('[data-testid=mock-route-item]')].find((r) => r.textContent.includes('/users/:id')); if (el) el.click(); return Boolean(el); })()`,
        );
        check('ui: route item clickable', clickedRoute === true);
        await wait(500);
        const routePath = await js(`document.querySelector('[data-testid=mock-route-path]')?.value ?? null`);
        check('ui: route editor shows the selected route', routePath === '/users/:id', routePath);
        const shownUrl = await js(`document.querySelector('[data-testid=mock-server-url]')?.textContent ?? ''`);
        check('ui: tab header shows the listening url', shownUrl === base, shownUrl);
        await shot('12-mock-routes-light');
        const clickedRequestsTab = await js(
          `(() => { const btn = [...document.querySelectorAll('[role=tab]')].find((b) => b.textContent.startsWith('Requests')); if (btn) btn.click(); return Boolean(btn); })()`,
        );
        check('ui: requests view tab', clickedRequestsTab === true);
        await wait(1000);
        const requestRows = await js(`[...document.querySelectorAll('[data-testid=mock-request]')].map((r) => r.textContent)`);
        check(
          'ui: captured requests listed newest first',
          Array.isArray(requestRows) && requestRows.length === 5 && requestRows[0].includes('/from-agent') && requestRows[2].includes('/missing') && requestRows[2].includes('404') && requestRows[4].includes('/users/1?q=ui'),
          requestRows,
        );
        await fetch(`${base}/live`, { method: 'PATCH' });
        await wait(900);
        const liveRows = await js(`document.querySelectorAll('[data-testid=mock-request]').length`);
        check('ui: request list updates live', liveRows === 6, liveRows);
        const clickedRequest = await js(
          `(() => { const el = [...document.querySelectorAll('[data-testid=mock-request]')].find((r) => r.textContent.includes('/echo')); if (el) el.click(); return Boolean(el); })()`,
        );
        check('ui: request row clickable', clickedRequest === true);
        await wait(700);
        const detailText = await js(`document.querySelector('[data-testid=mock-request-detail]')?.textContent ?? ''`);
        check('ui: request detail shows method, url, outcome and body', typeof detailText === 'string' && detailText.includes('POST') && detailText.includes('/echo') && detailText.includes('route') && detailText.includes('Ada'), String(detailText).slice(0, 200));
        await shot('13-mock-requests-light');
        await js(`document.documentElement.classList.add('dark')`);
        await wait(300);
        await shot('14-mock-requests-dark');
        await js(`document.documentElement.classList.remove('dark')`);
        await wait(200);

        // A captured request becomes an unsaved route; deleting it again leaves nothing to save. Same for a settings toggle.
        const mockSaveLabel = () => js(`document.querySelector('[data-testid=mock-server-tab] button[title="Ctrl+S"]')?.textContent.trim() ?? ''`);
        const clickMockTab = (label: string) =>
          js(`(() => { const btn = [...document.querySelectorAll('[data-testid=mock-server-tab] [role=tab]')].find((b) => b.textContent.startsWith(${JSON.stringify(label)})); if (btn) btn.click(); return Boolean(btn); })()`);
        await js(`[...document.querySelectorAll('[data-testid=mock-request-detail] button')].find((b) => b.textContent.trim() === 'Route')?.click()`);
        await wait(500);
        const fromRequest = {
          view: await js(`document.querySelector('[data-testid=mock-server-tab] [role=tab][aria-selected=true]')?.textContent ?? ''`),
          path: await js(`document.querySelector('[data-testid=mock-route-path]')?.value ?? null`),
          save: await mockSaveLabel(),
        };
        check('ui: a captured request turns into a selected, unsaved route', fromRequest.view === 'Routes (6)' && fromRequest.path === '/echo' && fromRequest.save === 'Save*', fromRequest);
        await js(`document.querySelector('[data-testid=mock-route-editor] [aria-label="Delete route"]')?.click()`);
        await wait(300);
        const afterDelete = { routes: await js(`document.querySelectorAll('[data-testid=mock-route-item]').length`), save: await mockSaveLabel() };
        check('ui: deleting the new route leaves the server unchanged', afterDelete.routes === 5 && afterDelete.save === 'Save', afterDelete);
        await clickMockTab('Settings');
        await wait(400);
        const toggleCors = () => js(`[...document.querySelectorAll('[data-testid=mock-server-tab] label')].find((l) => l.textContent.includes('Allow browser calls'))?.querySelector('input')?.click()`);
        const settingsPort = await js(`document.querySelector('[data-testid=mock-port]')?.value ?? null`);
        await toggleCors();
        await wait(200);
        const corsToggled = await mockSaveLabel();
        await toggleCors();
        await wait(200);
        const corsRestored = await mockSaveLabel();
        check('ui: settings show the port and a toggle marks the server unsaved until undone', settingsPort === String(mock.port) && corsToggled === 'Save*' && corsRestored === 'Save', { settingsPort, corsToggled, corsRestored });
        await shot('14b-mock-settings-light');
        await clickMockTab('Routes');
        await wait(200);
      },
    };
  },
});
