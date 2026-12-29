import {
  MockRouteDraftSchema,
  MockRouteSchema,
  MockServerDraftSchema,
  MockServerSchema,
  QuiverError,
  capturedSecretValues,
  compact,
  redactCapturedRequest,
  redactMockRoute,
  redactMockServer,
  redactReplayResult,
  restoreMaskedMockRoute,
  restoreMaskedMockServer,
  scrubAgentError,
  urlScrubValues,
  withSecretsDropped,
  defineCommand,
  defineModule,
  matchPath,
  mockAutoRunSpec,
  newId,
  newMockServer,
  nowIso,
  replayUrl,
  replayableHeaders,
  withPortRecord,
  withoutPortRecord,
  type CommandContext,
  type HostApi,
  type MockCapturedRequest,
  type MockPortRecord,
  type MockReplayResult,
  type MockServer,
  type MockServerDraft,
  type MockServerSummary,
  type WorkspaceApi,
} from '@quiver/core';
import { fetch as undiciFetch } from 'undici';
import { z } from 'zod';
import { agentSecretValues } from '../api/env';
import { approveAutoRun, autoRunEnabled, forgetAutoRun, mayAutoRun } from '../auto-run';
import { MockRuntime, pickPort } from './server';

export const MOCK_COLLECTION = 'mock-servers';
const REPLAY_BODY_LIMIT = 10 * 1024 * 1024;
const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|graphql|yaml|x-yaml|ld\+json|problem\+json)|.*\+(json|xml))/i;

const runtime = new MockRuntime();

function ws(ctx: CommandContext): WorkspaceApi {
  return ctx.workspace!;
}

async function listServers(w: WorkspaceApi): Promise<MockServer[]> {
  const out: MockServer[] = [];
  for (const item of await w.store.list<MockServer>(MOCK_COLLECTION)) {
    const parsed = MockServerSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function getServer(w: WorkspaceApi, id: string): Promise<MockServer> {
  const item = await w.store.get<MockServer>(MOCK_COLLECTION, id);
  if (!item) throw new QuiverError('NOT_FOUND', `Mock server ${id} not found`);
  return MockServerSchema.parse(item);
}

/** Remember the ports of these servers in the global config, so new servers in any project on this machine avoid them. */
async function rememberPorts(host: HostApi, w: WorkspaceApi, servers: MockServer[]): Promise<void> {
  if (!servers.length) return;
  const withServers = (current: MockPortRecord[]) => servers.reduce((next, s) => withPortRecord(next, { port: s.port, workspace: w.path, serverId: s.id, name: s.name }), current);
  // Decided on the list as it is on disk at the write, so a port another workspace or process recorded (or dropped)
  // meanwhile is seen: nothing changes when every record is already there.
  await host.config.update(({ mock }) => {
    const next = withServers(mock.ports);
    return next === mock.ports ? {} : { mock: { ports: next } };
  });
}

async function forgetPort(host: HostApi, w: WorkspaceApi, serverId: string): Promise<void> {
  await host.config.update(({ mock }) => {
    const next = withoutPortRecord(mock.ports, w.path, serverId);
    return next === mock.ports ? {} : { mock: { ports: next } };
  });
}

/** Ports a new server must steer clear of: every recorded one, the servers of every open workspace and the MCP port. */
async function portsToAvoid(host: HostApi): Promise<Set<number>> {
  const config = host.config.get();
  const avoid = new Set<number>(config.mock.ports.map((r) => r.port));
  avoid.add(config.mcp.port);
  for (const info of host.workspaces.list()) {
    const open = host.workspaces.get(info.id);
    if (open) for (const s of await listServers(open)) avoid.add(s.port);
  }
  return avoid;
}

/** `byHand` is a save of the server's own form, which may approve it to start by itself; a route edit never does. */
async function saveServer(ctx: CommandContext, draft: MockServerDraft, byHand = false): Promise<MockServerSummary> {
  const w = ws(ctx);
  const existing = draft.id ? await w.store.get<MockServer>(MOCK_COLLECTION, draft.id) : undefined;
  const merged: MockServer = MockServerSchema.parse({
    ...(existing ?? newMockServer()),
    ...compact(draft),
    id: draft.id ?? newId(),
    createdAt: existing?.createdAt ?? draft.createdAt ?? nowIso(),
    updatedAt: nowIso(),
  });
  if (!merged.name.trim()) merged.name = 'Mock server';
  const taken = new Set((await listServers(w)).filter((s) => s.id !== merged.id).map((s) => s.port));
  if (merged.port === 0) merged.port = await pickPort(await portsToAvoid(ctx.host));
  else if (taken.has(merged.port)) throw new QuiverError('INVALID_INPUT', `Port ${merged.port} is already used by another mock server in this workspace`);
  await w.store.put(MOCK_COLLECTION, merged);
  // Turning on "start when the workspace opens" (or creating a server with it) by hand approves it as it is now.
  if (byHand && merged.autoStart && !existing?.autoStart) await approveAutoRun(ctx, 'mock-server', merged.id, () => mockAutoRunSpec(merged));
  // An agent's save of a stopped server records nothing in the machine-wide config: its port is recorded when it starts
  // (or when the workspace opens), so a read-only agent cannot fill that list.
  if (!(ctx.caller === 'mcp' && !runtime.isRunning(w.id, merged.id))) await rememberPorts(ctx.host, w, [merged]);
  await runtime.apply(w, ctx.host, merged);
  return runtime.summary(w, merged);
}

/** What captured requests are scrubbed with for an agent, besides their own credentials: the workspace's secret variables and the credentials of the server's forward URL. */
async function captureSecrets(ctx: CommandContext, serverId: string): Promise<string[]> {
  const stored = await ws(ctx).store.get<MockServer>(MOCK_COLLECTION, serverId).catch(() => undefined);
  const parsed = stored ? MockServerSchema.safeParse(stored) : null;
  const forward = parsed?.success && parsed.data.fallback.type === 'forward' ? urlScrubValues(parsed.data.fallback.url) : [];
  return [...forward, ...(await agentSecretValues(ws(ctx), ctx.host))];
}

/** A captured request as an agent reads it (`redactCapturedRequest`), with the workspace's secret variables and the forward URL's credentials scrubbed from it too. */
async function capturedForAgent(ctx: CommandContext, serverId: string, request: MockCapturedRequest): Promise<MockCapturedRequest> {
  return redactCapturedRequest(request, await captureSecrets(ctx, serverId));
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * Whether an agent's save of a server needs mutations: a running server (what the user's app is served changes now),
 * one that ends up listening beyond this machine, starting by itself or forwarding unmatched requests, or a save that
 * changes any of those. A stopped, loopback, canned mock stays free. Anything it cannot work out counts as mutating.
 */
async function serverSaveMutates(draft: MockServerDraft, ctx: CommandContext): Promise<boolean> {
  try {
    const w = ws(ctx);
    const stored = draft.id ? await w.store.get<MockServer>(MOCK_COLLECTION, draft.id) : undefined;
    const existing = stored ? MockServerSchema.parse(stored) : undefined;
    if (existing && runtime.isRunning(w.id, existing.id)) return true;
    const host = draft.host ?? existing?.host ?? '127.0.0.1';
    const autoStart = draft.autoStart ?? existing?.autoStart ?? false;
    const fallback = draft.fallback ?? existing?.fallback;
    if (!LOOPBACK_HOSTS.has(host) || autoStart || fallback?.type === 'forward') return true;
    if (!existing) return false;
    return existing.host !== host || existing.autoStart !== autoStart || existing.fallback.type !== fallback?.type;
  } catch {
    return true;
  }
}

const ServerIdInput = z.object({ serverId: z.string().describe('Id of a mock server (see mock.server.list)') });

// ---------- servers ----------

const serverList = defineCommand({
  id: 'mock.server.list',
  title: 'List mock servers',
  description: 'Lists the mock servers and webhook receivers of this workspace with their routes, running state, URL and number of captured requests.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_input, ctx) => {
    const w = ws(ctx);
    return Promise.all((await listServers(w)).map((s) => runtime.summary(w, s)));
  },
  redact: (summaries) => summaries.map(redactMockServer),
});

const serverGet = defineCommand({
  id: 'mock.server.get',
  title: 'Get mock server',
  description: 'Returns one mock server with its routes and running state.',
  scope: 'workspace',
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => runtime.summary(ws(ctx), await getServer(ws(ctx), id)),
  redact: redactMockServer,
});

const serverSave = defineCommand({
  id: 'mock.server.save',
  title: 'Save mock server',
  description:
    'Creates or updates a mock server (omit id to create). Port 0 picks a random free port that no other Quiver mock server on this machine uses. Routes match in order, first enabled match wins; `:name` captures a path segment and a trailing `*` the rest. Response bodies and headers may use {{params.x}}, {{query.x}}, {{headers.x}}, {{body.field}} and {{$uuid}}. A running server picks up changes immediately; a new port or host restarts it. For agents, headers shown masked (••••••••) keep their stored values only while the fallback keeps its `type` and (forwarding) its `url` exactly as shown; otherwise the masks are saved as written (`secretsDropped` in the answer names the fields whose stored secret they replaced, for the user to enter again) and the user has to enter those values again.',
  scope: 'workspace',
  mutating: ({ server }, ctx) => serverSaveMutates(server, ctx),
  input: z.object({ server: MockServerDraftSchema }),
  handler: async ({ server }, ctx) => {
    // What an agent read had its credentials masked: saving it back keeps the stored ones.
    const existing = ctx.caller === 'mcp' && server.id ? await ws(ctx).store.get<MockServer>(MOCK_COLLECTION, server.id) : undefined;
    const parsed = existing ? MockServerSchema.safeParse(existing) : null;
    const restored = parsed?.success ? restoreMaskedMockServer(parsed.data, server) : server;
    const summary = await saveServer(ctx, restored, true);
    // The stored secrets a save that restored nothing replaced with masks, named for the agent to pass on to the user.
    return parsed?.success ? withSecretsDropped(summary, parsed.data, restored) : summary;
  },
  redact: redactMockServer,
});

const serverDelete = defineCommand({
  id: 'mock.server.delete',
  title: 'Delete mock server',
  description: 'Stops and deletes a mock server together with its captured requests.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    // Out of the store first, so one that is about to start by itself finds it gone or is stopped here.
    const deleted = await w.store.remove(MOCK_COLLECTION, id);
    await runtime.remove(w, id);
    await forgetPort(ctx.host, w, id);
    await forgetAutoRun(ctx, 'mock-server', id);
    return { deleted };
  },
});

const serverStart = defineCommand({
  id: 'mock.server.start',
  title: 'Start mock server',
  description: 'Starts listening on the server port. Fails when the port is taken.',
  scope: 'workspace',
  // A listening server answers whatever reaches its port (all interfaces when its host is 0.0.0.0), and forwards.
  mutating: true,
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const server = await getServer(ws(ctx), id);
    // The user starting it here approves it, as it is now, to start by itself when the workspace opens.
    await approveAutoRun(ctx, 'mock-server', server.id, () => mockAutoRunSpec(server));
    await rememberPorts(ctx.host, ws(ctx), [server]);
    return runtime.start(ws(ctx), ctx.host, server);
  },
  redact: redactMockServer,
});

const serverStop = defineCommand({
  id: 'mock.server.stop',
  title: 'Stop mock server',
  description: 'Stops listening. Captured requests are kept.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    const server = await getServer(w, id);
    await runtime.stop(w, id);
    return runtime.summary(w, server);
  },
  redact: redactMockServer,
});

// ---------- routes ----------

const routeSave = defineCommand({
  id: 'mock.route.save',
  title: 'Save mock route',
  description: 'Adds or updates one route of a mock server (omit route.id to add). Position inserts a new route at that index; routes match in order.',
  scope: 'workspace',
  // As a save of its server: on a running one it changes, at once, what the user's app is served; on a stopped one that
  // listens beyond this machine, starts by itself or forwards, it changes what will be served there.
  mutating: ({ serverId }, ctx) => serverSaveMutates({ id: serverId } as MockServerDraft, ctx),
  input: ServerIdInput.extend({ route: MockRouteDraftSchema, position: z.number().int().min(0).optional() }),
  handler: async ({ serverId, route: given, position }, ctx) => {
    const w = ws(ctx);
    const server = await getServer(w, serverId);
    const existing = given.id ? server.routes.find((r) => r.id === given.id) : undefined;
    // What an agent read had its credentials masked: saving it back keeps the stored ones.
    const route = ctx.caller === 'mcp' ? restoreMaskedMockRoute(existing, given) : given;
    const merged = MockRouteSchema.parse({ ...(existing ?? {}), ...compact(route), id: route.id ?? newId() });
    const routes = existing ? server.routes.map((r) => (r.id === merged.id ? merged : r)) : [...server.routes];
    if (!existing) routes.splice(position ?? routes.length, 0, merged);
    const summary = await saveServer(ctx, { ...server, routes });
    const result = { route: merged, server: summary };
    // The stored header values an agent's save could not put back (a renamed header) replaced with masks, named.
    return ctx.caller === 'mcp' && existing ? withSecretsDropped(result, { route: existing }, { route: merged }) : result;
  },
  redact: ({ route, server, ...rest }) => ({ ...rest, route: redactMockRoute(route), server: redactMockServer(server) }),
});

const routeDelete = defineCommand({
  id: 'mock.route.delete',
  title: 'Delete mock route',
  description: 'Removes one route from a mock server.',
  scope: 'workspace',
  mutating: true,
  input: ServerIdInput.extend({ routeId: z.string() }),
  handler: async ({ serverId, routeId }, ctx) => {
    const server = await getServer(ws(ctx), serverId);
    if (!server.routes.some((r) => r.id === routeId)) throw new QuiverError('NOT_FOUND', `Route ${routeId} not found`);
    return saveServer(ctx, { ...server, routes: server.routes.filter((r) => r.id !== routeId) });
  },
  redact: redactMockServer,
});

// ---------- captured requests ----------

const requestList = defineCommand({
  id: 'mock.request.list',
  title: 'List captured requests',
  description:
    'Requests a mock server received, newest first, with headers, body (text or base64, capped at 256 KB), the matched route and what was answered. Filter by method, path pattern or time.',
  scope: 'workspace',
  input: ServerIdInput.extend({
    limit: z.number().int().min(1).max(5000).default(100),
    since: z.string().optional().describe('ISO timestamp; only requests after it'),
    method: z.string().optional(),
    path: z.string().optional().describe('Path pattern such as /hooks/:kind'),
  }),
  handler: async ({ serverId, ...opts }, ctx) => {
    const server = await getServer(ws(ctx), serverId);
    // For an agent the path pattern looks at the requests as the agent reads them, redacted.
    const values = ctx.caller === 'mcp' ? await captureSecrets(ctx, serverId) : null;
    return runtime.requests(ws(ctx), server, { ...opts, ...(values ? { scrub: (r: MockCapturedRequest) => redactCapturedRequest(r, values) } : {}) });
  },
  redact: (requests, { serverId }, ctx) => Promise.all(requests.map((r) => capturedForAgent(ctx, serverId, r))),
});

const requestGet = defineCommand({
  id: 'mock.request.get',
  title: 'Get captured request',
  description: 'Returns one captured request by id.',
  scope: 'workspace',
  input: ServerIdInput.extend({ id: z.string() }),
  handler: async ({ serverId, id }, ctx) => {
    const found = await runtime.request(ws(ctx), await getServer(ws(ctx), serverId), id);
    if (!found) throw new QuiverError('NOT_FOUND', `Captured request ${id} not found`);
    return found;
  },
  redact: (request, { serverId }, ctx) => capturedForAgent(ctx, serverId, request),
});

const requestClear = defineCommand({
  id: 'mock.request.clear',
  title: 'Clear captured requests',
  description: 'Drops every captured request of a mock server.',
  scope: 'workspace',
  mutating: true,
  input: ServerIdInput,
  handler: async ({ serverId }, ctx) => ({ cleared: await runtime.clear(ws(ctx), await getServer(ws(ctx), serverId)) }),
});

const requestWait = defineCommand({
  id: 'mock.request.wait',
  title: 'Wait for a request',
  description: 'Blocks until the mock server receives the next request (optionally matching a method and path pattern) or the timeout passes. Useful right after triggering a webhook.',
  scope: 'workspace',
  input: ServerIdInput.extend({
    timeoutMs: z.number().int().min(100).max(120_000).default(30_000),
    method: z.string().optional(),
    path: z.string().optional().describe('Path pattern such as /hooks/:kind'),
  }),
  handler: async ({ serverId, timeoutMs, method, path }, ctx): Promise<{ request: MockCapturedRequest | null; timedOut: boolean }> => {
    const server = await getServer(ws(ctx), serverId);
    const wanted = method?.toUpperCase();
    // For an agent the path pattern looks at the request as the agent reads it, redacted.
    const values = ctx.caller === 'mcp' ? await captureSecrets(ctx, serverId) : null;
    const pathOf = (r: MockCapturedRequest) => (values ? redactCapturedRequest(r, values).path : r.path);
    const request = await runtime.wait(ws(ctx), server, (r) => (!wanted || r.method === wanted) && (!path || matchPath(path, pathOf(r)) !== null), timeoutMs);
    return { request, timedOut: request === null };
  },
  redact: async (result, { serverId }, ctx) => ({ ...result, request: result.request && (await capturedForAgent(ctx, serverId, result.request)) }),
});

const requestReplay = defineCommand({
  id: 'mock.request.replay',
  title: 'Replay captured request',
  description:
    'Sends a captured request again to another server: same method, headers (minus hop-by-hop ones) and body. Give a base URL to keep the captured path and query, or a full URL to override it. Needs mutations enabled for agents, since the captured headers (Authorization, Cookie) go wherever the URL says.',
  scope: 'workspace',
  // The captured request carries whatever credentials its sender put on it, and goes to any URL the caller names.
  mutating: true,
  input: ServerIdInput.extend({
    requestId: z.string(),
    url: z.string().min(1).describe('Base URL such as http://localhost:3000, or a full URL'),
    timeoutMs: z.number().int().min(100).max(120_000).default(30_000),
  }),
  handler: async ({ serverId, requestId, url, timeoutMs }, ctx): Promise<MockReplayResult> => {
    const w = ws(ctx);
    const captured = await runtime.request(w, await getServer(w, serverId), requestId);
    if (!captured) throw new QuiverError('NOT_FOUND', `Captured request ${requestId} not found`);
    let target: string;
    try {
      target = replayUrl(url, captured);
    } catch (err) {
      throw new QuiverError('INVALID_INPUT', (err as Error).message);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs);
    const started = performance.now();
    try {
      const res = await undiciFetch(target, {
        method: captured.method,
        headers: replayableHeaders(captured.headers),
        body: captured.method === 'GET' || captured.method === 'HEAD' ? undefined : Buffer.from(captured.body, captured.bodyEncoding),
        redirect: 'manual',
        signal: controller.signal,
      });
      const full = Buffer.from(await res.arrayBuffer());
      const buffer = full.subarray(0, REPLAY_BODY_LIMIT);
      const headers: [string, string][] = [];
      res.headers.forEach((v, k) => headers.push([k, v]));
      const contentType = res.headers.get('content-type');
      const isText = contentType ? TEXT_TYPES.test(contentType) : !buffer.subarray(0, 512).includes(0);
      return {
        url: target,
        status: res.status,
        statusText: res.statusText,
        headers,
        body: isText ? buffer.toString('utf8') : buffer.toString('base64'),
        bodyEncoding: isText ? 'utf8' : 'base64',
        size: full.length,
        truncated: full.length > buffer.length,
        durationMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      const cause = (err as { cause?: Error }).cause;
      const message = cause?.message ? `${(err as Error).message}: ${cause.message}` : (err as Error).message;
      throw new QuiverError('REQUEST_FAILED', message, { url: target });
    } finally {
      clearTimeout(timer);
    }
  },
  // The captured credentials went out again: an echo of them in the answer, or the URL in an error, is masked for an agent.
  redact: async (result, { serverId, requestId }, ctx) => redactReplayResult(result, await replaySecrets(ctx, serverId, requestId)),
  scrubError: async (err, { serverId, requestId }, ctx) => scrubAgentError(err, await replaySecrets(ctx, serverId, requestId)),
});

/** The credentials a replay sends again (those the captured request carried) and the workspace's secret variables. */
async function replaySecrets(ctx: CommandContext, serverId: string, requestId: string): Promise<string[]> {
  const w = ws(ctx);
  const server = await w.store.get<MockServer>(MOCK_COLLECTION, serverId);
  const parsed = server ? MockServerSchema.safeParse(server) : null;
  const captured = parsed?.success ? await runtime.request(w, parsed.data, requestId) : undefined;
  return [...(captured ? capturedSecretValues(captured) : []), ...(await agentSecretValues(w, ctx.host))];
}

/**
 * Start a server that starts by itself, as it is saved now: commands run while the workspace opens, so it may have been
 * deleted or changed since the servers were listed, or while its approval was looked up.
 */
async function autoStart(workspace: WorkspaceApi, host: HostApi, id: string): Promise<void> {
  const saved = async () => MockServerSchema.safeParse(await workspace.store.get<MockServer>(MOCK_COLLECTION, id)).data;
  let server = await saved();
  for (;;) {
    if (!server?.autoStart) return;
    const checked = server;
    if (!(await mayAutoRun(workspace, host, 'mock-server', id, `mock server "${checked.name}"`, () => mockAutoRunSpec(checked)))) return;
    server = await saved();
    if (JSON.stringify(server) === JSON.stringify(checked)) break;
  }
  if (host.workspaces.get(workspace.id) !== workspace) return;
  try {
    await runtime.start(workspace, host, server!);
  } catch (err) {
    console.warn(`[quiver] mock server "${server!.name}" did not start: ${(err as Error).message}`);
  }
}

const openingMock = new Map<string, Promise<void>>();

export const mockModule = defineModule({
  id: 'mock',
  collections: { [MOCK_COLLECTION]: MockServerSchema },
  commands: [serverList, serverGet, serverSave, serverDelete, serverStart, serverStop, routeSave, routeDelete, requestList, requestGet, requestClear, requestWait, requestReplay],
  onWorkspaceOpened: (workspace, host) => {
    const work = (async () => {
      const servers = await listServers(workspace);
      if (host.workspaces.get(workspace.id) !== workspace) return;
      await rememberPorts(host, workspace, servers);
      if (!autoRunEnabled(host) || host.workspaces.get(workspace.id) !== workspace) return;
      for (const { id } of servers.filter((s) => s.autoStart)) await autoStart(workspace, host, id);
    })().finally(() => {
      if (openingMock.get(workspace.id) === work) openingMock.delete(workspace.id);
    });
    openingMock.set(workspace.id, work);
    return work;
  },
  onWorkspaceClose: async (workspace) => {
    await openingMock.get(workspace.id);
    await runtime.closeWorkspace(workspace);
  },
  onStop: () => runtime.stopAll(),
});
