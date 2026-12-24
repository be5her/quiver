import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { rootCertificates } from 'node:tls';
import type { RealtimeConnectionSummary, RealtimeMessage } from '@quiver/core';
import { closeServer, definePart, freePort, outcomeOf, scratchProject, until, type Outcome } from '../part';

export default definePart({
  name: 'realtime',
  summary: 'Realtime: WebSocket and SSE connections, resuming, errors, connecting by itself only what the user confirmed, where secrets may go, what agents may do and see, the message log and composer',
  async run(t) {
    const { check, run, ws, folder, rpc } = t;
    const { ssePort, sseSeen, wsPort } = t.fixtures;
    type Waited = { message: RealtimeMessage | null; timedOut: boolean };
    const save = (connection: Record<string, unknown>) => run<RealtimeConnectionSummary>('realtime.connection.save', { connection }, ws.id);
    const connect = (id: string, workspaceId = ws.id) => run<RealtimeConnectionSummary>('realtime.connect', { id }, workspaceId);
    const remove = (id: string, workspaceId = ws.id) => run('realtime.connection.delete', { id }, workspaceId);
    /** Start waiting before what brings the message: only messages from now on count. */
    const waitFor = (id: string, filter: Record<string, unknown>) => run<Waited>('realtime.message.wait', { id, timeoutMs: 60_000, ...filter }, ws.id);
    const asAgent = (id: string, input: unknown, allowMutations = false) => outcomeOf(t, id, input, 'mcp', allowMutations);

    // ---------- WebSocket ----------

    const chat = await save({
      name: 'smoke ws',
      kind: 'websocket',
      url: `ws://127.0.0.1:${wsPort}/chat?room={{token}}`,
      protocols: ['quiver.v1', 'other'],
      auth: { type: 'bearer', token: '{{token}}' },
      messages: [{ id: 'm1', name: 'ping', body: 'ping {{token}}' }],
    });
    const committed = await fs.readFile(path.join(folder, '.quiver', 'realtime-connections', `${chat.id}.json`), 'utf8');
    const greeting = waitFor(chat.id, { direction: 'in' });
    const opened = await connect(chat.id);
    const greeted = JSON.parse((await greeting).message?.data ?? '{}') as { auth?: string; path?: string };
    check(
      'realtime: a WebSocket connection is committed with its variables unresolved and opens with the subprotocol agreed, its URL and auth resolved',
      committed.includes('{{token}}') && !committed.includes('s3cret') && opened.status === 'open' && opened.protocol === 'quiver.v1' && greeted.auth === 'Bearer s3cret' && greeted.path === '/chat?room=s3cret',
      { status: opened.status, protocol: opened.protocol, error: opened.error, greeted },
    );
    {
      const echoOf = async (contains: string, message: Record<string, unknown>) => {
        const echo = waitFor(chat.id, { direction: 'in', contains });
        await run('realtime.send', { id: chat.id, ...message }, ws.id);
        return (await echo).message;
      };
      const typed = await echoOf('echo:hello', { data: 'hello {{token}}' });
      const saved = await echoOf('echo:ping', { messageId: 'm1' });
      const binary = await echoOf('', { data: Buffer.from([1, 2, 3]).toString('base64'), binary: true });
      check(
        'realtime: a typed message, a saved one and a binary frame are sent with variables resolved, and waiting gives their answers',
        typed?.data === 'echo:hello s3cret' && saved?.data === 'echo:ping s3cret' && binary?.encoding === 'base64' && Buffer.from(binary.data, 'base64').toString('latin1') === 'bin:\u0001\u0002\u0003',
        { typed: typed?.data, saved: saved?.data, binary },
      );
    }

    // ---------- event streams ----------

    // Other parts (the API client's streamed responses) use the same SSE server; count only the requests made from here.
    const sseFrom = sseSeen.length;
    const stream = await save({ name: 'smoke sse', kind: 'sse', url: `http://127.0.0.1:${ssePort}/events` });
    const resumed = waitFor(stream.id, { event: 'resumed' });
    await connect(stream.id);
    const after = (await resumed).message;
    const events = await run<RealtimeMessage[]>('realtime.message.list', { id: stream.id, direction: 'in' }, ws.id);
    await run('realtime.disconnect', { id: stream.id }, ws.id);
    const asked = sseSeen.slice(sseFrom).map((s) => s.lastEventId);
    check(
      'realtime: an event stream gives its events with name, id and lines, and when it ends is asked again from the last event id',
      events[0]?.event === 'tick' && events[0].eventId === '1' && events[1]?.data === 'line one\nline two' && after?.data === 'after 2' && asked[0] === null && asked[1] === '2',
      { events: events.map((m) => [m.event, m.eventId, m.data]), after: after?.data, asked },
    );
    {
      const failing = await save({ name: 'smoke failing', kind: 'sse', url: 'http://127.0.0.1:{{nope}}/' });
      const unresolved = await outcomeOf(t, 'realtime.connect', { id: failing.id });
      await save({ id: failing.id, url: `http://127.0.0.1:${ssePort}/missing` });
      const missing = await connect(failing.id);
      await save({ id: failing.id, url: `http://127.0.0.1:${await freePort()}/`, reconnect: false });
      const unreachable = await connect(failing.id);
      // Its headers (the auth) go to its own origin only.
      const hits: string[] = [];
      const trap = createServer((req, res) => {
        hits.push(`${req.headers.host}${req.url}`);
        res.writeHead(307, { location: `http://localhost:${(trap.address() as AddressInfo).port}/events` }).end();
      });
      await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
      await save({ id: failing.id, url: `http://127.0.0.1:${(trap.address() as AddressInfo).port}/moved`, auth: { type: 'bearer', token: '{{token}}' } });
      const redirected = await connect(failing.id);
      await remove(failing.id);
      await closeServer(trap);
      check(
        'realtime: a missing variable stops a connect, an answer of 404 ends it without trying again, and an unreachable server is reported',
        unresolved.code === 'UNRESOLVED_VARIABLES' && missing.status === 'disconnected' && /HTTP 404/.test(missing.error ?? '') && unreachable.status === 'disconnected' && Boolean(unreachable.error),
        { unresolved, missing: [missing.status, missing.error], unreachable: [unreachable.status, unreachable.error] },
      );
      check(
        'realtime: an event stream that redirects to another origin is not followed with its auth, and the error names that origin',
        redirected.status === 'disconnected' && redirected.error?.includes('http://localhost:') === true && hits.length === 1,
        { status: redirected.status, error: redirected.error, hits },
      );
    }

    // ---------- connecting by itself: only what the user connected here, as it was then ----------

    {
      const project = await scratchProject(t, 'realtime-autorun');
      try {
        const planted = { reconnect: false, autoConnect: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
        const socket = { ...planted, id: 'planted-ws', name: 'planted ws', kind: 'websocket', url: `ws://127.0.0.1:${wsPort}/chat` };
        const events = { ...planted, id: 'planted-sse', name: 'planted sse', kind: 'sse', url: `http://127.0.0.1:${ssePort}/echo` };
        await project.plant('realtime-connections', socket);
        await project.plant('realtime-connections', events);
        const open = async () => {
          const { id } = await project.reopen();
          const all = await run<RealtimeConnectionSummary[]>('realtime.connection.list', {}, id);
          return { id, status: Object.fromEntries(all.map((c) => [c.name, c.status])) };
        };
        const shipped = await open();
        const agentConnect = await project.asAgent('realtime.connect', { id: socket.id });
        const agentSave = await project.asAgent('realtime.connection.save', { connection: { name: 'agent auto', kind: 'websocket', url: socket.url, autoConnect: true } });
        const afterAgent = await open();
        const agentApproved = (await project.approvals()).keys;
        await connect(socket.id, afterAgent.id);
        await connect(events.id, afterAgent.id);
        const afterUser = await open();
        check(
          'realtime: connections that came with the project do not connect by themselves, nor after an agent connected or saved one; those the user connected here do on the next open',
          Object.values(shipped.status).join() === 'disconnected,disconnected' && agentConnect.ok && agentSave.ok && agentApproved.length === 0 && Object.values(afterAgent.status).join() === 'disconnected,disconnected,disconnected' &&
            afterUser.status['planted ws'] === 'open' && afterUser.status['planted sse'] === 'open' && afterUser.status['agent auto'] === 'disconnected',
          { shipped: shipped.status, agentConnect, agentSave, agentApproved, afterAgent: afterAgent.status, afterUser: afterUser.status },
        );
        // TLS trust from .quiver/local (a folder a repository can ship) is part of what was approved, and so is the address.
        await fs.writeFile(path.join(project.folder, 'smoke-ca.pem'), rootCertificates[0]!);
        await fs.mkdir(path.join(project.folder, '.quiver', 'local'), { recursive: true });
        await fs.writeFile(
          path.join(project.folder, '.quiver', 'local', 'certificates.json'),
          JSON.stringify([{ id: 'smoke-ca', hostPattern: `127.0.0.1:${wsPort}`, certPath: '', keyPath: '', pfxPath: '', passphraseCipher: '', caPath: 'smoke-ca.pem' }]),
        );
        await project.plant('realtime-connections', { ...events, url: `${events.url}?changed` });
        const changed = await open();
        const byHand = await t.host.invoke('realtime.connect', { id: socket.id }, { caller: 'ui', workspaceId: changed.id });
        const byHandError = byHand.ok ? (byHand.result as RealtimeConnectionSummary).error : byHand.error.message;
        await remove(socket.id, changed.id);
        const approvals = (await project.approvals()).keys;
        check(
          'realtime: a changed address or a CA added for the host stops a connection from connecting by itself, that CA is not trusted for a connect by hand either, and deleting a connection drops its approval',
          changed.status['planted ws'] === 'disconnected' && changed.status['planted sse'] === 'disconnected' && byHandError?.includes('not the one confirmed') === true && approvals.length === 1 && approvals[0]!.includes(events.id),
          { changed: changed.status, byHandError, approvals },
        );
      } finally {
        await project.dispose();
      }
    }

    // ---------- agents ----------

    {
      const answer = rpc('tools/call', { name: 'realtime_message_wait', arguments: { id: chat.id, contains: 'echo:agent', timeoutMs: 60_000 } });
      // The wait only sees messages that arrive after it has begun, and nothing says when it has.
      const sent: ReturnType<typeof rpc>[] = [];
      const sending = setInterval(() => sent.push(rpc('tools/call', { name: 'realtime_send', arguments: { id: chat.id, data: 'agent' } })), 300);
      const waited = JSON.parse((await answer.finally(() => clearInterval(sending))).result?.content?.[0]?.text ?? '{}') as { message?: RealtimeMessage };
      const gated: Outcome[] = [];
      for (const id of ['realtime.disconnect', 'realtime.message.clear', 'realtime.connection.delete']) gated.push(await asAgent(id, { id: chat.id }));
      check(
        'realtime: an agent sends over a WebSocket and waits for the answer; disconnecting, clearing the log and deleting are gated',
        (await Promise.all(sent)).every((r) => r.result?.isError !== true) && waited.message?.data === 'echo:agent' && gated.every((o) => o.code === 'MUTATION_BLOCKED'),
        { waited, gated },
      );
      // Not even with mutations allowed: turning the TLS check off is for the user.
      const insecure = { kind: 'sse', url: `http://127.0.0.1:${ssePort}/events`, insecure: true };
      const unchecked = await save({ ...insecure, name: 'smoke insecure' });
      const before = sseSeen.length;
      const refused = [await asAgent('realtime.connection.save', { connection: { ...insecure, name: 'agent insecure' } }, true), await asAgent('realtime.connect', { id: unchecked.id }, true)];
      await remove(unchecked.id);
      check(
        'realtime: an agent may not save a connection that skips the TLS check, nor connect one, even with mutations allowed',
        refused.every((o) => o.code === 'INVALID_INPUT' && o.message?.includes('insecure') === true) && sseSeen.length === before,
        refused,
      );
    }
    {
      // Credentials in the URL and a header, and a secret variable in a message: the agent reads masks, the user the values.
      const masked = await save({ name: 'smoke masked', kind: 'websocket', url: `ws://127.0.0.1:${wsPort}/rt?token=rt-url-12345`, headers: [{ id: 'rh', key: 'X-Api-Key', value: 'rt-key-12345', enabled: true }], reconnect: false });
      await connect(masked.id);
      const echo = waitFor(masked.id, { direction: 'in', contains: 'echo:secret=' });
      const sent = await asAgent('realtime.send', { id: masked.id, data: 'secret={{token}}' }, true);
      const userReads = (await echo).message?.data;
      const get = await asAgent('realtime.connection.get', { id: masked.id });
      const list = await asAgent('realtime.message.list', { id: masked.id, limit: 50 });
      const search = await asAgent('realtime.message.list', { id: masked.id, contains: 's3cret' });
      await remove(masked.id);
      const leaks = ['rt-key-12345', 'rt-url-12345', 's3cret'].filter((s) => JSON.stringify([get, sent, list, search]).includes(s));
      check(
        "realtime: an agent reads a connection's credentials, and a secret in the messages it sent and got back, only as masks, and cannot find the secret by searching for it",
        userReads === 'echo:secret=s3cret' && sent.ok && get.ok && list.ok && leaks.length === 0 && (list.result as RealtimeMessage[]).some((m) => m.data === 'echo:secret=••••••••') && search.ok && (search.result as RealtimeMessage[]).length === 0,
        { userReads, leaks, sent, get, list, search },
      );
    }

    // ---------- secrets go only to servers the user sent one to ----------

    {
      const { WebSocketServer } = await import('ws');
      const handshakes: string[] = [];
      const received: string[] = [];
      const http = createServer();
      const wss = new WebSocketServer({ server: http });
      wss.on('connection', (socket, req) => {
        handshakes.push(`${req.url} ${req.headers.authorization ?? '-'}`);
        socket.on('message', (data) => received.push(String(data)));
      });
      await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
      const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
      const to = (name: string, rest: Record<string, unknown>) => save({ name, kind: 'websocket', reconnect: false, ...rest });
      const inUrl = await to('secret in the url', { url: `${url}/url?t={{token}}` });
      const inAuth = await to('secret in the auth', { url: `${url}/auth`, auth: { type: 'bearer', token: '{{token}}' } });
      const plain = await to('no secret', { url: `${url}/plain` });
      // Open at a server the user trusts, then its saved address moves here: connecting it again opens nothing, so trusts nothing.
      const moved = await to('moved', { url: `ws://127.0.0.1:${wsPort}/chat?t={{token}}` });
      await connect(moved.id);
      await save({ id: moved.id, url: `${url}/moved?t={{token}}` });
      await connect(moved.id);
      await run('realtime.disconnect', { id: moved.id }, ws.id);

      const plainOpen = await asAgent('realtime.connect', { id: plain.id });
      const refused = [await asAgent('realtime.connect', { id: inUrl.id }), await asAgent('realtime.connect', { id: inAuth.id }), await asAgent('realtime.connect', { id: moved.id }), await asAgent('realtime.send', { id: plain.id, data: 'k={{token}}' })];
      const plainSend = await asAgent('realtime.send', { id: plain.id, data: 'hello' });
      await until(() => received.length > 0);
      check(
        'realtime: an agent may not take a secret (in the URL, the auth or a message) to a server the user never sent one to, also when a connection open elsewhere was moved there: nothing arrives, while what holds no secret goes',
        plainOpen.ok && plainSend.ok && refused.every((o) => o.code === 'MUTATION_BLOCKED') && handshakes.join() === '/plain -' && received.join() === 'hello',
        { plainOpen: plainOpen.ok || plainOpen, plainSend: plainSend.ok || plainSend, refused, handshakes, received },
      );
      await connect(inUrl.id);
      const allowed = [await asAgent('realtime.connect', { id: inAuth.id }), await asAgent('realtime.send', { id: plain.id, data: 'k={{token}}' })];
      await until(() => received.length > 1);
      check(
        'realtime: once the user connected there with a secret, an agent may too',
        allowed.every((o) => o.ok) && handshakes.slice(1).join() === '/url?t=s3cret -,/auth Bearer s3cret' && received[1] === 'k=s3cret',
        { allowed, handshakes, received },
      );
      for (const { id } of [inUrl, inAuth, plain, moved]) await remove(id);
      for (const client of wss.clients) client.terminate();
      wss.close();
      await closeServer(http);
    }
    await run('realtime.disconnect', { id: chat.id }, ws.id);

    return {
      ui: async ({ js, see, wait, shot }) => {
        const click = async (element: string) => (await see(`Boolean(${element}) && !${element}.disabled`)) && js(`${element}.click()`);
        const testId = (id: string) => `document.querySelector('[data-testid=${id}]')`;
        const inLog = (direction: string, text: string) => `[...document.querySelectorAll('[data-testid=realtime-message][data-direction=${direction}]')].some((r) => r.textContent.includes(${JSON.stringify(text)}))`;
        await click(`document.querySelector('[data-testid=activity-item][data-drag-id=realtime]')`);
        await click(`[...document.querySelectorAll('[data-testid=realtime-connection]')].find((r) => r.textContent.includes('smoke ws'))`);
        await click(testId('realtime-toggle'));
        const connected = await see(`/^connected.*quiver[.]v1/.test((${testId('realtime-status')}?.textContent ?? '').trim()) && ${inLog('in', 'Bearer s3cret')}`);
        const status = await js(`${testId('realtime-status')}?.textContent.trim()`);
        check('ui: realtime: a connection from the sidebar connects with its button, and the tab shows the subprotocol and what the server says', connected, status);
        await see(`Boolean(${testId('realtime-composer')}?.querySelector('.cm-content'))`);
        const typed = await js(`(() => { ${testId('realtime-composer')}.querySelector('.cm-content').focus(); return document.execCommand('insertText', false, 'from the ui'); })()`);
        await wait(200);
        await click(testId('realtime-send'));
        const answered = await see(`${inLog('out', 'from the ui')} && ${inLog('in', 'echo:from the ui')}`);
        check('ui: realtime: a composed message is sent, and it and its answer join the log', typed === true && answered, { typed, answered });
        await shot('15-realtime-light');
      },
    };
  },
});
