import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { rootCertificates } from 'node:tls';
import type { RealtimeConnectionSummary, RealtimeMessage } from '@quiver/core';
import { definePart, scratchProject, until } from '../part';

export default definePart({
  name: 'realtime',
  summary: 'Realtime: WebSocket and SSE connections, reconnects, agents over MCP, the message log and composer',
  async run(t) {
    const { host, check, run, ws, folder, rpc, toolNames: names } = t;
    const { ssePort, sseSeen: allSseSeen, wsPort, wsSockets } = t.fixtures;
    // Other parts (the API client's streamed responses) use the same SSE server; count only the requests made from here.
    const sseFrom = allSseSeen.length;
    const sseSeenNow = () => allSseSeen.slice(sseFrom);

    // ---------- realtime: WebSocket and SSE connections, send, wait, reconnect, errors ----------
    type RtWait = { message: RealtimeMessage | null; timedOut: boolean };
    const untilMessages = async (id: string, pred: (list: RealtimeMessage[]) => boolean, timeout = 3000): Promise<RealtimeMessage[]> => {
      const deadline = Date.now() + timeout;
      for (;;) {
        const list = await run<RealtimeMessage[]>('realtime.message.list', { id, limit: 200 }, ws.id);
        if (pred(list) || Date.now() > deadline) return list;
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const wsConn = await run<RealtimeConnectionSummary>(
      'realtime.connection.save',
      {
        connection: {
          name: 'smoke ws',
          kind: 'websocket',
          url: `ws://127.0.0.1:${wsPort}/chat?room={{token}}`,
          protocols: ['quiver.v1', 'other'],
          auth: { type: 'bearer', token: '{{token}}' },
          messages: [{ id: 'm1', name: 'ping', body: 'ping {{token}}' }],
        },
      },
      ws.id,
    );
    check('realtime: connection saved with defaults', wsConn.status === 'disconnected' && wsConn.reconnect && wsConn.logLimit === 500 && wsConn.messageCount === 0, { status: wsConn.status });
    check('realtime: definition committed to the project', (await fs.stat(path.join(folder, '.quiver', 'realtime-connections', `${wsConn.id}.json`))).isFile());
    const wsOpen = await run<RealtimeConnectionSummary>('realtime.connect', { id: wsConn.id }, ws.id);
    check('realtime: websocket opens with the negotiated subprotocol', wsOpen.status === 'open' && wsOpen.protocol === 'quiver.v1' && wsOpen.error === null, { status: wsOpen.status, protocol: wsOpen.protocol, error: wsOpen.error });
    const wsLog1 = await untilMessages(wsConn.id, (l) => l.some((m) => m.direction === 'in'));
    const greeting = wsLog1.find((m) => m.direction === 'in');
    const greetingData = greeting ? (JSON.parse(greeting.data) as { auth: string | null; path: string }) : null;
    check('realtime: handshake carried the resolved auth header and url variables', greetingData?.auth === 'Bearer s3cret' && greetingData.path === '/chat?room=s3cret' && wsLog1[0]?.kind === 'open' && wsLog1[0].direction === 'system', greetingData);
    const echoWait = run<RtWait>('realtime.message.wait', { id: wsConn.id, contains: 'echo:', timeoutMs: 3000 }, ws.id);
    const sentMsg = await run<RealtimeMessage>('realtime.send', { id: wsConn.id, data: 'hello {{token}}' }, ws.id);
    const wsEchoed = await echoWait;
    check('realtime: send resolves variables and wait returns the echo', sentMsg.direction === 'out' && sentMsg.data === 'hello s3cret' && !wsEchoed.timedOut && wsEchoed.message?.data === 'echo:hello s3cret', wsEchoed.message?.data);
    const savedWait = run<RtWait>('realtime.message.wait', { id: wsConn.id, contains: 'echo:ping', timeoutMs: 3000 }, ws.id);
    await run('realtime.send', { id: wsConn.id, messageId: 'm1' }, ws.id);
    check('realtime: saved messages send by id', (await savedWait).message?.data === 'echo:ping s3cret');
    const binWait = run<RtWait>('realtime.message.wait', { id: wsConn.id, timeoutMs: 3000 }, ws.id);
    await run('realtime.send', { id: wsConn.id, data: Buffer.from([1, 2, 3]).toString('base64'), binary: true }, ws.id);
    const bin = (await binWait).message;
    check('realtime: binary frames round-trip as base64', bin?.encoding === 'base64' && Buffer.from(bin.data, 'base64').toString('latin1') === 'bin:\u0001\u0002\u0003' && bin.size === 7, bin);
    const outOnly = await run<RealtimeMessage[]>('realtime.message.list', { id: wsConn.id, direction: 'out' }, ws.id);
    check('realtime: list filters by direction and reads oldest first', outOnly.length === 3 && outOnly[0].data === 'hello s3cret' && outOnly[2].encoding === 'base64', outOnly.map((m) => m.data));
    const reopenWait = run<RtWait>('realtime.message.wait', { id: wsConn.id, direction: 'system', contains: 'Connected', timeoutMs: 8000 }, ws.id);
    await run('realtime.send', { id: wsConn.id, data: 'bye' }, ws.id);
    const reopened = await reopenWait;
    const afterReopen = await run<RealtimeConnectionSummary>('realtime.connection.get', { id: wsConn.id }, ws.id);
    const wsSystem = await run<RealtimeMessage[]>('realtime.message.list', { id: wsConn.id, direction: 'system' }, ws.id);
    check(
      'realtime: a server close reconnects after a second',
      !reopened.timedOut && afterReopen.status === 'open' && wsSystem.some((m) => m.kind === 'close' && m.data.includes('4001')) && wsSystem.some((m) => m.kind === 'info' && m.data.includes('Reconnecting in 1 s')),
      wsSystem.map((m) => m.data),
    );
    const disconnected = await run<RealtimeConnectionSummary>('realtime.disconnect', { id: wsConn.id }, ws.id);
    await new Promise((r) => setTimeout(r, 1300));
    const stillClosed = await run<RealtimeConnectionSummary>('realtime.connection.get', { id: wsConn.id }, ws.id);
    check('realtime: disconnect closes and does not reconnect', disconnected.status === 'disconnected' && stillClosed.status === 'disconnected' && wsSockets.size === 0, { status: stillClosed.status, serverSockets: wsSockets.size });
    const deadConn = await run<RealtimeConnectionSummary>('realtime.connection.save', { connection: { name: 'smoke dead', kind: 'websocket', url: 'ws://127.0.0.1:1/', reconnect: false } }, ws.id);
    const deadOpen = await run<RealtimeConnectionSummary>('realtime.connect', { id: deadConn.id }, ws.id);
    check('realtime: an unreachable websocket reports the failure', deadOpen.status === 'disconnected' && typeof deadOpen.error === 'string' && deadOpen.error.length > 0, deadOpen.error);
    await run('realtime.connection.delete', { id: deadConn.id }, ws.id);
    check('realtime: delete removes the definition', !(await run<RealtimeConnectionSummary[]>('realtime.connection.list', {}, ws.id)).some((c) => c.id === deadConn.id));
    await run('realtime.connection.save', { connection: { id: wsConn.id, url: 'ws://127.0.0.1:{{nope}}/' } }, ws.id);
    const unresolvedRt = await host.invoke('realtime.connect', { id: wsConn.id }, { caller: 'ui', workspaceId: ws.id });
    check('realtime: unresolved variables are reported before connecting', !unresolvedRt.ok && unresolvedRt.error.code === 'UNRESOLVED_VARIABLES');
    const wsRestored = await run<RealtimeConnectionSummary>('realtime.connection.save', { connection: { id: wsConn.id, url: `ws://127.0.0.1:${wsPort}/chat` } }, ws.id);
    check('realtime: partial update keeps the rest of the connection', wsRestored.protocols.length === 2 && wsRestored.messages.length === 1 && wsRestored.auth.type === 'bearer');

    const sseConn = await run<RealtimeConnectionSummary>(
      'realtime.connection.save',
      { connection: { name: 'smoke sse', kind: 'sse', url: `http://127.0.0.1:${ssePort}/events`, headers: [{ id: 'h', key: 'X-Client', value: 'smoke', enabled: true }] } },
      ws.id,
    );
    const resumedWait = run<RtWait>('realtime.message.wait', { id: sseConn.id, event: 'resumed', timeoutMs: 8000 }, ws.id);
    const sseOpen = await run<RealtimeConnectionSummary>('realtime.connect', { id: sseConn.id }, ws.id);
    check('realtime: sse stream opens', sseOpen.status === 'open' && sseOpen.error === null, { status: sseOpen.status, error: sseOpen.error });
    const resumed = await resumedWait;
    const sseLog = await run<RealtimeMessage[]>('realtime.message.list', { id: sseConn.id }, ws.id);
    const tick = sseLog.find((m) => m.event === 'tick');
    const multiLine = sseLog.find((m) => m.eventId === '2');
    check(
      'realtime: sse events carry name, id and multi-line data',
      tick?.eventId === '1' && tick.data === '{"n":1}' && multiLine?.event === 'message' && multiLine.data === 'line one\nline two',
      sseLog.map((m) => [m.kind, m.event, m.eventId, m.data]),
    );
    check('realtime: sse reconnects after the retry hint with Last-Event-ID', !resumed.timedOut && resumed.message?.data === 'after 2' && sseSeenNow().length === 2 && sseSeenNow()[0].lastEventId === null && sseSeenNow()[1].lastEventId === '2', sseSeenNow());
    const sseAfter = await run<RealtimeConnectionSummary>('realtime.connection.get', { id: sseConn.id }, ws.id);
    check('realtime: sse summary tracks the last event id and sent the right headers', sseAfter.status === 'open' && sseAfter.lastEventId === '3' && sseSeenNow()[0].accept.includes('text/event-stream') && sseSeenNow()[0].method === 'GET');
    const sseInfo = sseLog.find((m) => m.kind === 'info');
    check('realtime: sse reconnect used the server retry hint', /Reconnecting in 200 ms/.test(sseInfo?.data ?? ''), sseInfo?.data);
    await run('realtime.disconnect', { id: sseConn.id }, ws.id);
    await run('realtime.connection.save', { connection: { id: sseConn.id, url: `http://127.0.0.1:${ssePort}/echo`, method: 'POST', body: '{"subscribe":"{{token}}"}' } }, ws.id);
    const echoEventWait = run<RtWait>('realtime.message.wait', { id: sseConn.id, event: 'echo', timeoutMs: 5000 }, ws.id);
    await run('realtime.connect', { id: sseConn.id }, ws.id);
    const echoEvent = await echoEventWait;
    check('realtime: sse can POST a body and streams the answer', echoEvent.message?.data === '{"subscribe":"s3cret"}' && sseSeenNow().at(-1)?.method === 'POST', echoEvent.message?.data);
    await run('realtime.disconnect', { id: sseConn.id }, ws.id);
    await run('realtime.connection.save', { connection: { id: sseConn.id, url: `http://127.0.0.1:${ssePort}/missing`, method: 'GET' } }, ws.id);
    const sse404 = await run<RealtimeConnectionSummary>('realtime.connect', { id: sseConn.id }, ws.id);
    check('realtime: a non-2xx stream answer is an error without reconnect', sse404.status === 'disconnected' && /HTTP 404/.test(sse404.error ?? '') && (sse404.error ?? '').includes('no such stream'), sse404.error);
    await run('realtime.connection.save', { connection: { id: sseConn.id, url: `http://127.0.0.1:${ssePort}/plain` } }, ws.id);
    const ssePlain = await run<RealtimeConnectionSummary>('realtime.connect', { id: sseConn.id }, ws.id);
    check('realtime: a wrong content type is reported', ssePlain.status === 'disconnected' && /text\/event-stream/.test(ssePlain.error ?? ''), ssePlain.error);
    const sseCleared = await run<{ cleared: number }>('realtime.message.clear', { id: sseConn.id }, ws.id);
    check('realtime: clear drops the log', sseCleared.cleared > 0 && (await run<RealtimeMessage[]>('realtime.message.list', { id: sseConn.id }, ws.id)).length === 0, sseCleared);
    await run('realtime.connection.save', { connection: { id: sseConn.id, url: `http://127.0.0.1:${ssePort}/events` } }, ws.id);
    // Leave the websocket connected for the MCP and UI checks below.
    await run('realtime.connect', { id: wsConn.id }, ws.id);
    await new Promise((r) => setTimeout(r, 1200));
    check('realtime: message log persisted under .quiver/local', (await fs.readdir(path.join(folder, '.quiver', 'local'))).includes(`realtime-messages-${wsConn.id}.json`));

    // Connecting by itself: a connection a cloned repository ships with autoConnect opens only once the user connected
    // it here, as it is defined now; an agent never approves one.
    {
      const project = await scratchProject(t, 'realtime-autorun');
      try {
        const planted = { id: 'planted-ws', name: 'planted ws', kind: 'websocket', url: `ws://127.0.0.1:${wsPort}/chat`, reconnect: false, autoConnect: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
        await project.plant('realtime-connections', planted);
        const status = async (p: { id: string }, id: string) => (await run<RealtimeConnectionSummary>('realtime.connection.get', { id }, p.id)).status;
        let opened = await project.reopen();
        const firstOpen = await status(opened, planted.id);
        const connected = await run<RealtimeConnectionSummary>('realtime.connect', { id: planted.id }, opened.id);
        opened = await project.reopen();
        const afterConnect = await status(opened, planted.id);
        check(
          'realtime: a committed connection with autoConnect does not open on open until the user connects it here, then does on the next open',
          firstOpen === 'disconnected' && connected.status === 'open' && afterConnect === 'open' && (await project.approvals()).keys.length === 1,
          { firstOpen, connected: connected.status, afterConnect },
        );
        // TLS trust from .quiver/local/certificates.json (a folder a repository can ship) is part of what was approved:
        // a CA added for the host, or a change to the contents of its file, needs the user to connect it here again.
        const local = path.join(project.folder, '.quiver', 'local');
        const caFile = path.join(project.folder, 'smoke-ca.pem');
        await fs.writeFile(caFile, rootCertificates[0]);
        await fs.writeFile(
          path.join(local, 'certificates.json'),
          JSON.stringify([{ id: 'smoke-ca', hostPattern: '127.0.0.1', certPath: '', keyPath: '', pfxPath: '', passphraseCipher: '', caPath: 'smoke-ca.pem' }]),
        );
        opened = await project.reopen();
        const withCa = await status(opened, planted.id);
        // An entry the user never saved here is not applied at all (api-certificate): a hand connect fails naming it.
        const byHand = await host.invoke('realtime.connect', { id: planted.id }, { caller: 'ui', workspaceId: opened.id });
        const byHandError = byHand.ok ? ((byHand.result as RealtimeConnectionSummary).error ?? '') : byHand.error.message;
        await fs.rm(path.join(local, 'certificates.json'), { force: true });
        opened = await project.reopen();
        const caGone = await status(opened, planted.id);
        check(
          'realtime: a CA entry planted for the host stops it connecting by itself and is not applied to a hand connect (which fails naming it), and with it gone the earlier approval holds again',
          withCa === 'disconnected' && (!byHand.ok || (byHand.result as RealtimeConnectionSummary).status !== 'open') && byHandError.includes('not the one confirmed') && caGone === 'open',
          { withCa, byHand: byHandError, caGone },
        );
        await project.plant('realtime-connections', { ...planted, url: `ws://127.0.0.1:${wsPort}/chat?room=changed` });
        opened = await project.reopen();
        check('realtime: a pull that changes the url revokes it', (await status(opened, planted.id)) === 'disconnected');
        const agentConnect = await project.asAgent('realtime.connect', { id: planted.id });
        const agentSave = await project.asAgent('realtime.connection.save', { connection: { name: 'agent auto', kind: 'websocket', url: `ws://127.0.0.1:${wsPort}/chat`, autoConnect: true } });
        const agentConn = (await run<RealtimeConnectionSummary[]>('realtime.connection.list', {}, opened.id)).find((c) => c.name === 'agent auto');
        opened = await project.reopen();
        check(
          'realtime: an agent connecting or saving a connection with autoConnect never approves it',
          agentConnect.ok && agentSave.ok && (await status(opened, planted.id)) === 'disconnected' && agentConn !== undefined && (await status(opened, agentConn.id)) === 'disconnected' && (await project.approvals()).keys.length === 1,
          { agentConnect, agentSave },
        );
        await run('realtime.connection.delete', { id: planted.id }, opened.id);
        check('realtime: deleting a connection drops its approval', (await project.approvals()).keys.length === 0);
      } finally {
        await project.dispose();
      }
    }

    check(
      'mcp lists realtime tools',
      ['realtime_connection_list', 'realtime_connect', 'realtime_send', 'realtime_message_wait'].every((n) => names.includes(n)),
      names.filter((n) => n.startsWith('realtime')),
    );
    const mcpWait = rpc('tools/call', { name: 'realtime_message_wait', arguments: { id: wsConn.id, contains: 'echo:agent', timeoutMs: 5000 } });
    const mcpSend = await rpc('tools/call', { name: 'realtime_send', arguments: { id: wsConn.id, data: 'agent' } });
    const mcpWaited = JSON.parse((await mcpWait).result?.content?.[0]?.text ?? '{}') as { message?: RealtimeMessage; timedOut?: boolean };
    check('mcp can send over a websocket and wait for the answer', mcpSend.result?.isError !== true && mcpWaited.message?.data === 'echo:agent', mcpWaited);
    for (const [tool, args] of [
      ['realtime_disconnect', { id: wsConn.id }],
      ['realtime_message_clear', { id: wsConn.id }],
      ['realtime_connection_delete', { id: wsConn.id }],
    ] as const) {
      const blockedRt = await rpc('tools/call', { name: tool, arguments: args });
      check(`mcp blocks ${tool} by default`, blockedRt.result?.isError === true && (blockedRt.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED'));
    }

    // Agents never accept invalid certificates: not by saving a connection with insecure, nor by opening a saved one that has it, even with mutations allowed.
    {
      const asAgent = (id: string, input: unknown) => host.invoke(id, input, { caller: 'mcp', workspaceId: ws.id });
      const insecureConn = await run<RealtimeConnectionSummary>('realtime.connection.save', { connection: { name: 'smoke insecure', kind: 'sse', url: `http://127.0.0.1:${ssePort}/events`, insecure: true } }, ws.id);
      const tries = async () => {
        const save = await asAgent('realtime.connection.save', { connection: { name: 'agent insecure', kind: 'sse', url: `http://127.0.0.1:${ssePort}/events`, insecure: true } });
        const connect = await asAgent('realtime.connect', { id: insecureConn.id });
        const refused = (r: typeof save) => (r.ok ? 'ok?' : r.error.code === 'INVALID_INPUT' && r.error.message.includes('insecure') ? 'refused' : r.error.message);
        return { save: refused(save), connect: refused(connect) };
      };
      const seenBefore = sseSeenNow().length;
      const readOnly = await tries();
      const mcpBefore = host.config.get().mcp;
      await run('config.update', { patch: { mcp: { ...mcpBefore, allowMutating: true } } }, null);
      const allowed = await tries();
      await run('config.update', { patch: { mcp: mcpBefore } }, null);
      const listed = await run<RealtimeConnectionSummary[]>('realtime.connection.list', {}, ws.id);
      const uiOpen = await run<RealtimeConnectionSummary>('realtime.connect', { id: insecureConn.id }, ws.id);
      check(
        'realtime: agents cannot save a connection with insecure or open a saved one that has it, read-only or with mutations allowed; the UI can',
        Object.values({ ...readOnly, ...allowed }).every((v) => v === 'refused') && !listed.some((c) => c.name === 'agent insecure') && seenBefore === sseSeenNow().length - 1 && uiOpen.status === 'open',
        { readOnly, allowed, seen: sseSeenNow().length - seenBefore, uiOpen: uiOpen.status, error: uiOpen.error },
      );
      await run('realtime.connection.delete', { id: insecureConn.id }, ws.id);
    }

    // An event stream that redirects to another origin is not followed: its headers (the auth) go to its own origin only.
    {
      const hits: string[] = [];
      const trap = createServer((req, res) => {
        hits.push(`${req.headers.host}${req.url}`);
        res.writeHead(307, { location: `http://localhost:${(trap.address() as AddressInfo).port}/events` }).end();
      });
      await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
      const port = (trap.address() as AddressInfo).port;
      const moved = await run<RealtimeConnectionSummary>('realtime.connection.save', { connection: { name: 'smoke moved', kind: 'sse', url: `http://127.0.0.1:${port}/moved`, auth: { type: 'bearer', token: '{{token}}' }, reconnect: false } }, ws.id);
      const opened = await run<RealtimeConnectionSummary>('realtime.connect', { id: moved.id }, ws.id);
      check(
        'realtime: an event stream answering 307 to another origin is not followed, and the error names that origin',
        opened.status === 'disconnected' && (opened.error ?? '').includes(`http://localhost:${port}`) && hits.length === 1,
        { status: opened.status, error: opened.error, hits },
      );
      await run('realtime.connection.delete', { id: moved.id }, ws.id);
      await new Promise<void>((resolve) => trap.close(() => resolve()));
    }

    // Secret origins: a read-only agent opens a connection that carries a secret (in its URL or auth) only to an origin
    // the user sent one to from Quiver, and sends a message with a secret variable only over such a connection.
    {
      const { WebSocketServer } = await import('ws');
      const handshakes: { server: string; url: string; auth: string | null }[] = [];
      const received: { server: string; data: string }[] = [];
      const serve = async (name: string) => {
        const http = createServer();
        const wss = new WebSocketServer({ server: http });
        wss.on('connection', (socket, req) => {
          handshakes.push({ server: name, url: req.url ?? '', auth: req.headers.authorization ?? null });
          socket.on('message', (data) => received.push({ server: name, data: String(data) }));
        });
        await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
        return { http, wss, url: `ws://127.0.0.1:${(http.address() as AddressInfo).port}` };
      };
      const p = await serve('p');
      const q = await serve('q');
      const asAgent = (id: string, input: unknown) => host.invoke(id, input, { caller: 'mcp', workspaceId: ws.id });
      const code = (r: Awaited<ReturnType<typeof asAgent>>) => (r.ok ? `ok:${(r.result as RealtimeConnectionSummary | undefined)?.status ?? ''}` : `${r.error.code}:${(r.error.details as { reason?: string } | undefined)?.reason ?? ''}`);
      const save = (connection: Record<string, unknown>) => run<RealtimeConnectionSummary>('realtime.connection.save', { connection: { kind: 'websocket', reconnect: false, ...connection } }, ws.id);
      const inUrl = await save({ name: 'origin url secret', url: `${p.url}/s?t={{token}}` });
      const inAuth = await save({ name: 'origin auth secret', url: `${p.url}/a`, auth: { type: 'bearer', token: '{{token}}' } });
      const urlBefore = await asAgent('realtime.connect', { id: inUrl.id });
      const authBefore = await asAgent('realtime.connect', { id: inAuth.id });
      const handshakesBefore = handshakes.length;
      const uiOpen = await run<RealtimeConnectionSummary>('realtime.connect', { id: inUrl.id }, ws.id);
      await run('realtime.disconnect', { id: inUrl.id }, ws.id);
      const urlAfter = await asAgent('realtime.connect', { id: inUrl.id });
      const authAfter = await asAgent('realtime.connect', { id: inAuth.id });
      check(
        'realtime: a read-only agent may not connect with a secret in the URL or auth to an origin the user never sent one to, and no handshake arrives; after a UI connect it may',
        code(urlBefore) === 'MUTATION_BLOCKED:read-only' && code(authBefore) === 'MUTATION_BLOCKED:read-only' && handshakesBefore === 0 &&
          uiOpen.status === 'open' && code(urlAfter) === 'ok:open' && code(authAfter) === 'ok:open' &&
          handshakes.length === 3 && handshakes[1].url === '/s?t=s3cret' && handshakes[2].auth === 'Bearer s3cret',
        { urlBefore: code(urlBefore), authBefore: code(authBefore), handshakesBefore, uiOpen: uiOpen.status, urlAfter: code(urlAfter), authAfter: code(authAfter), handshakes },
      );

      // A message with a secret variable goes over a connection open to a trusted origin, not over one to another.
      const plainConn = await save({ name: 'origin plain', url: `${q.url}/plain` });
      const plainOpen = await asAgent('realtime.connect', { id: plainConn.id });
      const toTrusted = await asAgent('realtime.send', { id: inUrl.id, data: 'k={{token}}' });
      const toOther = await asAgent('realtime.send', { id: plainConn.id, data: 'k={{token}}' });
      const plainSend = await asAgent('realtime.send', { id: plainConn.id, data: 'hello' });
      await until(() => received.length >= 2, 2000);
      check(
        'realtime: an agent may send a secret variable over a connection to a trusted origin, not over one to an untrusted origin (nothing arrives), and a plain message goes',
        code(plainOpen) === 'ok:open' && toTrusted.ok && code(toOther) === 'MUTATION_BLOCKED:read-only' && plainSend.ok &&
          received.some((m) => m.server === 'p' && m.data === 'k=s3cret') && !received.some((m) => m.server === 'q' && m.data.includes('s3cret')) && received.some((m) => m.server === 'q' && m.data === 'hello'),
        { plainOpen: code(plainOpen), toTrusted: toTrusted.ok || toTrusted.error.message, toOther: code(toOther), plainSend: plainSend.ok || plainSend.error.message, received },
      );
      // The user's connect of a connection already open, whose saved URL moved to another origin, connects nothing:
      // that origin is not trusted by it, and an agent still may not connect there.
      const qOrigin = q.url.replace(/^ws:/, 'http:');
      const handshakesMoved = handshakes.length;
      await run('realtime.connection.save', { connection: { id: inUrl.id, url: `${q.url}/s?t={{token}}` } }, ws.id);
      const uiAgain = await run<RealtimeConnectionSummary>('realtime.connect', { id: inUrl.id }, ws.id);
      const listedMoved = ((await asAgent('api.origins.list', {})) as { ok: true; result: { origins: string[] } }).result.origins;
      await run('realtime.disconnect', { id: inUrl.id }, ws.id);
      const agentMoved = await asAgent('realtime.connect', { id: inUrl.id });
      check(
        'realtime: the UI connecting a connection already open after its URL moved to another origin does not trust that origin, and an agent is then refused there',
        uiAgain.status === 'open' && handshakes.length === handshakesMoved && !listedMoved.includes(qOrigin) && code(agentMoved) === 'MUTATION_BLOCKED:read-only',
        { uiAgain: uiAgain.status, handshakes: handshakes.length - handshakesMoved, listedMoved, agentMoved: code(agentMoved) },
      );
      // A password in a URL written without a scheme, also after a user name that holds an @, is a secret too.
      const qHost = q.url.replace(/^ws:\/\//, '');
      const bare = await save({ name: 'origin bare password', url: `u:pw-bare@${qHost}/bare` });
      const atUser = await save({ name: 'origin at user', url: `alice@corp.com:pw-at@${qHost}/at` });
      const handshakesBare = handshakes.length;
      const bareTry = await asAgent('realtime.connect', { id: bare.id });
      const atTry = await asAgent('realtime.connect', { id: atUser.id });
      check(
        'realtime: an agent may not connect to an untrusted origin with a password in a scheme-less URL, or after a user name holding an @, and no handshake arrives',
        code(bareTry) === 'MUTATION_BLOCKED:read-only' && code(atTry) === 'MUTATION_BLOCKED:read-only' && handshakes.length === handshakesBare,
        { bareTry: code(bareTry), atTry: code(atTry), handshakes: handshakes.slice(handshakesBare) },
      );
      for (const c of [inUrl, inAuth, plainConn, bare, atUser]) await run('realtime.connection.delete', { id: c.id }, ws.id);
      for (const s of [p, q]) {
        for (const client of s.wss.clients) client.terminate();
        await new Promise<void>((resolve) => s.wss.close(() => resolve()));
        await new Promise<void>((resolve) => s.http.close(() => resolve()));
      }
    }

    // What an agent reads of a connection and its frames: credentials masked, and a secret sent never shown back.
    {
      const asAgent = (id: string, input: unknown) => host.invoke(id, input, { caller: 'mcp', workspaceId: ws.id });
      const leaks = (value: unknown) => ['rt-key-12345', 'rt-url-12345', 's3cret'].filter((s) => JSON.stringify(value).includes(s));
      const conn = await run<RealtimeConnectionSummary>(
        'realtime.connection.save',
        { connection: { name: 'smoke masked', kind: 'websocket', url: `ws://127.0.0.1:${wsPort}/rt?token=rt-url-12345`, headers: [{ id: 'rh', key: 'X-Api-Key', value: 'rt-key-12345', enabled: true }], reconnect: false } },
        ws.id,
      );
      const agentGet = await asAgent('realtime.connection.get', { id: conn.id });
      const uiGet = await run<RealtimeConnectionSummary>('realtime.connection.get', { id: conn.id }, ws.id);
      check(
        'realtime agent masks: realtime_connection_get shows masks for the URL and headers, the UI the values',
        agentGet.ok && leaks(agentGet.result).length === 0 && (agentGet.result as RealtimeConnectionSummary).headers[0].value === '••••••••' && uiGet.headers[0].value === 'rt-key-12345' && uiGet.url.includes('rt-url-12345'),
        agentGet.ok ? { url: (agentGet.result as RealtimeConnectionSummary).url, headers: (agentGet.result as RealtimeConnectionSummary).headers } : agentGet.error,
      );
      const file = path.join(folder, '.quiver', 'realtime-connections', `${conn.id}.json`);
      const before = JSON.parse(await fs.readFile(file, 'utf8')) as RealtimeConnectionSummary;
      const back = await asAgent('realtime.connection.save', { connection: agentGet.ok ? agentGet.result : {} });
      const after = JSON.parse(await fs.readFile(file, 'utf8')) as RealtimeConnectionSummary;
      check(
        'realtime agent masks: an agent saving back the connection it read changes nothing on disk',
        back.ok && JSON.stringify({ ...after, updatedAt: '' }) === JSON.stringify({ ...before, updatedAt: '' }),
        { back: back.ok || back.error, url: after.url, headers: after.headers },
      );
      const opened = await run<RealtimeConnectionSummary>('realtime.connect', { id: conn.id }, ws.id);
      // Sending a secret variable is a change of data for an agent here: let it, then put the permissions back.
      const permsBefore = host.config.get().mcp;
      await run('config.update', { patch: { mcp: { ...permsBefore, permissions: { mode: 'allow', rules: [] } } } }, null);
      try {
        const sent = await asAgent('realtime.send', { id: conn.id, data: 'secret={{token}}' });
        const uiList = await untilMessages(conn.id, (list) => list.some((m) => m.data === 'echo:secret=s3cret'));
        const agentList = await asAgent('realtime.message.list', { id: conn.id, limit: 50 });
        const agentSearch = await asAgent('realtime.message.list', { id: conn.id, contains: 's3cret' });
        // A wait for the secret does not match the echo that holds it: the filter reads the frame as the agent would.
        const waiting = asAgent('realtime.message.wait', { id: conn.id, direction: 'in', contains: 's3cret', timeoutMs: 1500 });
        setTimeout(() => void run('realtime.send', { id: conn.id, data: 'again {{token}}' }, ws.id).catch(() => undefined), 150);
        const agentWait = await waiting;
        check(
          'realtime agent masks: realtime_send of {{secret}} and realtime_message_list show the mask, and a search for the secret finds nothing',
          opened.status === 'open' &&
            sent.ok &&
            (sent.result as RealtimeMessage).data === 'secret=••••••••' &&
            uiList.some((m) => m.direction === 'out' && m.data === 'secret=s3cret') &&
            agentList.ok &&
            leaks(agentList.result).length === 0 &&
            (agentList.result as RealtimeMessage[]).some((m) => m.data === 'echo:secret=••••••••') &&
            agentSearch.ok &&
            (agentSearch.result as RealtimeMessage[]).length === 0 &&
            agentWait.ok &&
            (agentWait.result as RtWait).timedOut,
          { opened: opened.error, sent: sent.ok ? (sent.result as RealtimeMessage).data : sent.error, list: agentList.ok ? (agentList.result as RealtimeMessage[]).map((m) => m.data) : agentList.error, search: agentSearch.ok ? agentSearch.result : agentSearch.error },
        );
      } finally {
        await run('config.update', { patch: { mcp: { ...host.config.get().mcp, permissions: permsBefore.permissions, allowMutating: permsBefore.allowMutating } } }, null);
      }
      await run('realtime.connection.delete', { id: conn.id }, ws.id);
    }

    return {
      ui: async (u) => {
        const { js, wait, shot } = u;
        // Realtime module: connection rows, live message log, composer.
        const clickedRealtime = await js(
          `(() => { const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '') === 'Realtime'); if (btn) btn.click(); return Boolean(btn); })()`,
        );
        check('ui: realtime module button', clickedRealtime === true);
        await wait(800);
        const rtRows = await js(`[...document.querySelectorAll('[data-testid=realtime-connection]')].map((r) => [r.textContent, r.getAttribute('data-status')])`);
        check(
          'ui: connection rows show kind, name and status',
          Array.isArray(rtRows) &&
            rtRows.length === 2 &&
            rtRows.some((r: string[]) => r[0].includes('WS') && r[0].includes('smoke ws') && r[1] === 'open') &&
            rtRows.some((r: string[]) => r[0].includes('SSE') && r[0].includes('smoke sse') && r[1] === 'disconnected'),
          rtRows,
        );
        const clickedWsRow = await js(
          `(() => { const row = [...document.querySelectorAll('[data-testid=realtime-connection]')].find((r) => r.textContent.includes('smoke ws')); if (row) row.click(); return Boolean(row); })()`,
        );
        check('ui: websocket row opens its tab', clickedWsRow === true);
        await wait(1000);
        const rtStatus = await js(`document.querySelector('[data-testid=realtime-status]')?.textContent ?? ''`);
        check('ui: tab header shows connected with the subprotocol', typeof rtStatus === 'string' && rtStatus.includes('connected') && rtStatus.includes('quiver.v1'), rtStatus);
        const rtMessages = await js(`[...document.querySelectorAll('[data-testid=realtime-message]')].map((r) => r.getAttribute('data-direction') + ':' + r.textContent)`);
        check(
          'ui: message log lists system, received and sent entries',
          Array.isArray(rtMessages) &&
            rtMessages.length >= 4 &&
            rtMessages.some((t: string) => t.startsWith('system:') && t.includes('Connected')) &&
            rtMessages.some((t: string) => t.startsWith('in:') && t.includes('echo:agent')) &&
            rtMessages.some((t: string) => t.startsWith('out:') && t.includes('agent')),
          Array.isArray(rtMessages) ? rtMessages.slice(-4) : rtMessages,
        );
        for (const socket of wsSockets) socket.send('server push');
        await wait(900);
        const pushed = await js(`[...document.querySelectorAll('[data-testid=realtime-message]')].some((r) => r.textContent.includes('server push'))`);
        check('ui: message log updates live', pushed === true);
        const typed = await js(
          `(() => { const content = document.querySelector('[data-testid=realtime-composer] .cm-content'); if (!content) return false; content.focus(); return document.execCommand('insertText', false, 'from the ui'); })()`,
        );
        check('ui: composer accepts text', typed === true);
        await wait(200);
        const clickedRtSend = await js(`(() => { const btn = document.querySelector('[data-testid=realtime-send]'); if (btn && !btn.disabled) { btn.click(); return true; } return false; })()`);
        check('ui: send button enabled while connected', clickedRtSend === true);
        await wait(900);
        const uiEcho = await js(`[...document.querySelectorAll('[data-testid=realtime-message]')].filter((r) => r.textContent.includes('from the ui')).map((r) => r.getAttribute('data-direction'))`);
        check('ui: sent message and its echo appear', Array.isArray(uiEcho) && uiEcho.includes('out') && uiEcho.includes('in'), uiEcho);
        await shot('15-realtime-light');
        await js(`document.documentElement.classList.add('dark')`);
        await wait(300);
        await shot('16-realtime-dark');
        await js(`document.documentElement.classList.remove('dark')`);
        await wait(200);

        // The composed message is kept as an unsaved saved message; deleting it again leaves nothing to save.
        const rtSaveLabel = () => js(`document.querySelector('[data-testid=realtime-connection-tab] button[title="Ctrl+S"]')?.textContent.trim() ?? ''`);
        const savedItems = () => js(`[...document.querySelectorAll('[data-testid=realtime-connection-tab] .w-56 .overflow-y-auto button')].map((b) => b.textContent.trim())`);
        await js(`[...document.querySelectorAll('[data-testid=realtime-composer] button')].find((b) => b.textContent.trim() === 'Save message')?.click()`);
        await wait(400);
        const kept = {
          view: await js(`document.querySelector('[data-testid=realtime-connection-tab] [role=tab][aria-selected=true]')?.textContent ?? ''`),
          items: await savedItems(),
          firstName: await js(`document.querySelector('[data-testid=realtime-connection-tab] .w-56.border-r + div input')?.value ?? null`),
          save: await rtSaveLabel(),
        };
        check(
          'ui: a composed message joins the saved messages, unsaved, with the first one open',
          kept.view === 'Saved (2)' && JSON.stringify(kept.items) === JSON.stringify(['ping', 'Message 2']) && kept.firstName === 'ping' && kept.save === 'Save*',
          kept,
        );
        await js(`[...document.querySelectorAll('[data-testid=realtime-connection-tab] .w-56 .overflow-y-auto button')].find((b) => b.textContent.trim() === 'Message 2')?.click()`);
        await wait(300);
        const keptBody = await js(`document.querySelector('[data-testid=realtime-connection-tab] .cm-content')?.textContent ?? ''`);
        await js(`document.querySelector('[data-testid=realtime-connection-tab] [aria-label="Delete message"]')?.click()`);
        await wait(300);
        const afterRemove = { items: await savedItems(), save: await rtSaveLabel() };
        check(
          'ui: deleting the kept message leaves the connection unchanged',
          typeof keptBody === 'string' && keptBody.includes('from the ui') && Array.isArray(afterRemove.items) && afterRemove.items.length === 1 && afterRemove.save === 'Save',
          { keptBody, ...afterRemove },
        );
        await js(`[...document.querySelectorAll('[data-testid=realtime-connection-tab] [role=tab]')].find((b) => b.textContent.startsWith('Messages'))?.click()`);
        await wait(200);
      },
    };
  },
});
