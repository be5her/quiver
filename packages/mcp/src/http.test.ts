import { request, type IncomingHttpHeaders } from 'node:http';
import { connect, createServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CommandRegistry, QuiverError, defaultGlobalConfig, defineCommand, type HostApi, type WorkspaceApi } from '@quiver/core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { startMcpServer, type McpCallObserver, type RunningMcpServer } from './index';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

function fakeHost(): HostApi {
  const config = defaultGlobalConfig();
  return {
    version: 'test',
    config: { get: () => config, update: async () => config },
    workspaces: { list: () => [], get: () => undefined, open: async () => ({}) as WorkspaceApi, close: async () => {} },
    secrets: { available: false, encrypt: (s) => s, decrypt: (s) => s },
    emit: () => {},
  };
}

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A request through node:http, which, unlike fetch, sends any Host, Origin and Sec-Fetch-* given (or no Host). */
function raw(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string; setHost?: boolean } = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path ?? '/health', headers: opts.headers, setHost: opts.setHost ?? true }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** Sends the headers of a POST to /mcp with a Content-Length over the cap, and none of its body. */
function declaredTooLarge(port: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', 'content-length': String(17 * 1024 * 1024) };
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.flushHeaders();
  });
}

/** Streams a chunked body of up to `limit` bytes to /mcp, stopping as soon as the server answers. */
function streamUntilAnswered(port: number, limit: number): Promise<RawResponse & { sent: number }> {
  return new Promise((resolve, reject) => {
    let answered = false;
    let sent = 0;
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
      answered = true;
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body, sent }));
    });
    // The server closes the connection after its answer, which may cut the upload short.
    req.on('error', (err) => {
      if (!answered) reject(err);
    });
    const chunk = Buffer.alloc(1024 * 1024, 0x20);
    const pump = () => {
      while (!answered && sent < limit) {
        sent += chunk.length;
        if (!req.write(chunk)) return void req.once('drain', pump);
      }
      if (!answered) req.end();
    };
    pump();
  });
}

type Begun = Parameters<McpCallObserver['begin']>[0];
type Finished = Parameters<McpCallObserver['finish']>[1];

describe('MCP server over HTTP', () => {
  let running: RunningMcpServer | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  async function start() {
    const registry = new CommandRegistry();
    registry.registerModule({
      id: 'test',
      commands: [
        defineCommand({ id: 'test.add', title: 'Add', description: 'Adds two numbers.', scope: 'global', input: z.object({ a: z.number(), b: z.number() }), handler: async ({ a, b }) => ({ sum: a + b }) }),
        defineCommand({
          id: 'test.fail',
          title: 'Fail',
          description: 'Always fails.',
          scope: 'global',
          input: z.object({}),
          handler: async () => {
            throw new QuiverError('NOT_FOUND', 'nothing here');
          },
        }),
      ],
    });
    const begun: Begun[] = [];
    const finished: Finished[] = [];
    const workspace = { id: 'w1', name: 'demo', path: '/tmp/demo' } as WorkspaceApi;
    running = await startMcpServer({
      registry,
      host: fakeHost(),
      port: await freePort(),
      version: 'test',
      resolveWorkspace: async (hint) => (hint ? workspace : undefined),
      calls: {
        begin: (call) => {
          begun.push(call);
          return String(begun.length);
        },
        finish: (_id, outcome) => void finished.push(outcome),
      },
    });
    return { url: running.url, begun, finished };
  }

  it('tells the observer who called which tool, and what it answered', async () => {
    const { url, begun, finished } = await start();
    const client = new Client({ name: 'test-agent', version: '1.2.3' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}?workspace=demo`)));

    const sum = await client.callTool({ name: 'test_add', arguments: { a: 2, b: 3 } });
    expect(JSON.parse((sum.content as { text: string }[])[0].text)).toEqual({ sum: 5 });
    expect(begun).toEqual([{ agent: { name: 'test-agent', version: '1.2.3', userAgent: expect.any(String) }, workspace: { id: 'w1', name: 'demo', path: '/tmp/demo' }, tool: 'test_add', arguments: { a: 2, b: 3 } }]);
    expect(finished).toEqual([{ ok: true, result: { sum: 5 }, durationMs: expect.any(Number) }]);

    await client.callTool({ name: 'test_fail', arguments: {} });
    expect(finished[1]).toMatchObject({ ok: false, result: { code: 'NOT_FOUND', message: 'nothing here' } });

    // Calls that never reach a handler are reported as well: invalid arguments and tools that do not exist.
    await client.callTool({ name: 'test_add', arguments: { a: 'x' } }).catch(() => undefined);
    await client.callTool({ name: 'test_nope', arguments: {} }).catch(() => undefined);
    expect(begun.map((c) => c.tool)).toEqual(['test_add', 'test_fail', 'test_add', 'test_nope']);
    expect(finished.map((f) => f.ok)).toEqual([true, false, false, false]);
    expect(begun.every((c) => c.agent.name === 'test-agent')).toBe(true);
    await client.close();
  });

  it('names a client that skips the handshake after its User-Agent, without a workspace', async () => {
    const { url, begun, finished } = await start();
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': 'curl-agent/8.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'test_add', arguments: { a: 1, b: 1 } } }),
    });
    expect(res.headers.get('mcp-session-id')).toBeNull();
    expect(((await res.json()) as { id: number }).id).toBe(7);
    expect(begun[0]).toMatchObject({ agent: { name: 'curl-agent', version: '8.0' }, workspace: null });
    expect(finished[0]).toMatchObject({ ok: true, result: { sum: 2 } });
  });

  it('answers a workspace it cannot resolve, and a body that is not JSON-RPC, with a JSON-RPC error before resolving', async () => {
    const hints: (string | null)[] = [];
    const port = await freePort();
    running = await startMcpServer({
      registry: new CommandRegistry(),
      host: fakeHost(),
      port,
      version: 'test',
      resolveWorkspace: async (hint) => {
        hints.push(hint);
        throw new QuiverError('NOT_FOUND', `${hint} is not open in Quiver. Open the folder in Quiver first; agents cannot open folders.`);
      },
    });
    const post = (body: string, query = '?workspace=/nowhere') =>
      fetch(`${running!.url}${query}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body });

    const missing = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: '/nowhere is not open in Quiver. Open the folder in Quiver first; agents cannot open folders.', data: { code: 'NOT_FOUND', message: expect.any(String) } },
      id: null,
    });
    expect(hints).toEqual(['/nowhere']);

    const notJson = await post('not json');
    expect(notJson.status).toBe(400);
    expect(((await notJson.json()) as { error: { code: number } }).error.code).toBe(-32700);
    const notRpc = await post(JSON.stringify({ hello: 'world' }));
    expect(notRpc.status).toBe(400);
    expect(((await notRpc.json()) as { error: { code: number } }).error.code).toBe(-32600);
    // Neither got as far as the workspace.
    expect(hints).toEqual(['/nowhere']);
  });

  it('observes nothing but tool calls', async () => {
    const { url, begun } = await start();
    const client = new Client({ name: 'test-agent', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    await client.listTools();
    await client.ping();
    expect(begun).toEqual([]);
    await client.close();
  });

  describe('refuses what a web page could send', () => {
    async function startGuarded() {
      running = await startMcpServer({ registry: new CommandRegistry(), host: fakeHost(), port: 0, version: 'test', resolveWorkspace: async () => undefined });
      return running.port;
    }
    const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } });
    const mcpHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

    it('answers only requests addressed to the loopback address on its bound port', async () => {
      const port = await startGuarded();
      expect(port).toBeGreaterThan(0);
      expect(running!.url).toBe(`http://127.0.0.1:${port}/mcp`);
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`]) {
        expect((await raw(port, { headers: { host } })).status, host).toBe(200);
      }
      for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1.evil.example:${port}`, `localhost:${port + 1}`, '127.0.0.1', 'localhost', `x.localhost:${port}`]) {
        const res = await raw(port, { headers: { host } });
        expect(res.status, host).toBe(403);
        expect(res.headers['content-type']).toBe('application/json');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(JSON.parse(res.body).error.code).toBe('FORBIDDEN');
      }
      // No Host at all: Node refuses an HTTP/1.1 request without one before the handler sees it.
      expect((await raw(port, { setHost: false })).status).toBe(400);
      // A target that names another server, in either spelling, is not a path of this one.
      expect((await raw(port, { path: 'http://evil.example/health' })).status).toBe(400);
      expect((await raw(port, { path: '//evil.example/health' })).status).toBe(400);
      // On every path, before any routing.
      expect((await raw(port, { method: 'POST', path: '/mcp', headers: { ...mcpHeaders, host: 'evil.example' }, body: initialize })).status).toBe(403);
      expect((await raw(port, { method: 'POST', path: '/cli', headers: { host: 'evil.example' } })).status).toBe(403);
      expect((await raw(port, { path: '/nowhere', headers: { host: 'evil.example' } })).status).toBe(403);
    });

    it('refuses any Origin, and a Sec-Fetch-Site other than none', async () => {
      const port = await startGuarded();
      for (const origin of ['http://evil.example', 'null', `http://127.0.0.1:${port}`, `http://localhost:${port}`]) {
        expect((await raw(port, { headers: { origin } })).status, origin).toBe(403);
        expect((await raw(port, { method: 'POST', path: '/mcp', headers: { ...mcpHeaders, origin }, body: initialize })).status, origin).toBe(403);
      }
      for (const site of ['cross-site', 'same-site', 'same-origin']) {
        expect((await raw(port, { headers: { 'sec-fetch-site': site } })).status, site).toBe(403);
      }
      // Typed in the address bar.
      expect((await raw(port, { headers: { 'sec-fetch-site': 'none' } })).status).toBe(200);
    });

    it('answers /health to GET and HEAD only, uncached', async () => {
      const port = await startGuarded();
      const health = await raw(port);
      expect(health.status).toBe(200);
      expect(health.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(health.body)).toEqual({ ok: true, name: 'quiver', version: 'test' });
      expect((await raw(port, { method: 'HEAD' })).status).toBe(200);
      const post = await raw(port, { method: 'POST', body: '{}' });
      expect(post.status).toBe(405);
      expect(post.headers.allow).toBe('GET, HEAD');
    });

    it('answers a request target that is not a path with 400', async () => {
      const port = await startGuarded();
      expect((await raw(port, { path: 'http://[bad' })).status).toBe(400);
      expect((await raw(port)).status).toBe(200);
    });

    /** Everything the server answers on one raw connection that is sent `text`, until it closes. */
    const wire = (port: number, text: string | Buffer[]): Promise<string> =>
      new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1');
        let answer = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => (answer += chunk));
        socket.on('close', () => resolve(answer));
        socket.on('error', (err: NodeJS.ErrnoException) => (err.code === 'ECONNRESET' || err.code === 'EPIPE' ? resolve(answer) : reject(err)));
        socket.on('connect', () => {
          for (const part of typeof text === 'string' ? [text] : text) socket.write(part);
        });
        setTimeout(() => socket.destroy(), 4000).unref();
      });

    it('refuses two Host headers, and runs nothing sent behind a body that was refused for its size', async () => {
      const port = await startGuarded();
      const twoHosts = await wire(port, `GET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`);
      expect(twoHosts).toMatch(/^HTTP\/1\.1 403 /);

      const chunk = Buffer.alloc(1024 * 1024, 0x20);
      const frame = Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from('\r\n')]);
      const parts: Buffer[] = [Buffer.from(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n`)];
      for (let i = 0; i < 17; i++) parts.push(frame);
      // The body ends properly and a second request follows on the same connection.
      parts.push(Buffer.from(`0\r\n\r\nGET /health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
      const answer = await wire(port, parts);
      expect(answer).toMatch(/^HTTP\/1\.1 413 /);
      expect(answer).not.toContain('"ok":true');
      expect(answer.match(/HTTP\/1\.1 /g)).toHaveLength(1);
    }, 15_000);

    it('wants JSON, and refuses a body over 16 MB by its length or while it arrives, closing the connection', async () => {
      const port = await startGuarded();
      const text = await raw(port, { method: 'POST', path: '/mcp', headers: { ...mcpHeaders, 'content-type': 'text/plain' }, body: initialize });
      expect(text.status).toBe(415);
      expect(JSON.parse(text.body)).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 }, id: null });
      expect((await raw(port, { method: 'POST', path: '/mcp', headers: { accept: 'application/json' }, body: initialize })).status).toBe(415);

      const declared = await declaredTooLarge(port);
      expect(declared.status).toBe(413);
      expect(declared.headers.connection).toBe('close');
      expect(JSON.parse(declared.body)).toMatchObject({ jsonrpc: '2.0', error: { code: -32600 } });

      const streamed = await streamUntilAnswered(port, 64 * 1024 * 1024);
      expect(streamed.status).toBe(413);
      expect(streamed.headers.connection).toBe('close');
      expect(streamed.sent).toBeLessThan(64 * 1024 * 1024);

      // The server still answers, and takes parameters on the content type.
      const ok = await raw(port, { method: 'POST', path: '/mcp', headers: { ...mcpHeaders, 'content-type': 'application/json; charset=utf-8' }, body: initialize });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body).result.serverInfo.name).toBe('quiver');
    });
  });
});
