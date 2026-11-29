import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CLI_PATH,
  QuiverError,
  decideAgentPermission,
  maskArguments,
  toErrorPayload,
  workspaceRulesFor,
  type AgentCallDecision,
  type AgentPermissionDecision,
  type AgentPermissionRule,
  type CommandMeta,
  type CommandRegistry,
  type ExecuteTrace,
  type HostApi,
  type McpAgent,
  type WorkspaceApi,
  type WorkspaceInfo,
} from '@quiver/core';
import { cliHealthProof } from '@quiver/core/node';
import { z } from 'zod';
import { SESSION_HEADER, identifyAgent, rpcMessages, toolCallOutcome, type RpcMessage } from './agent';
import { handleCliRequest, type CliEndpoint } from './cli-endpoint';
import { allowedHosts, onCutOffConnection, readBody, refusal, replyJson, replyTooLarge } from './guard';

export { handleCliRequest, type CliEndpoint, type CliOutcome, type CliRequest } from './cli-endpoint';

/** Sees every tools/call request that reaches the server and what it answered, e.g. a recorder. */
export interface McpCallObserver {
  /** Returns an id to finish the call with, or null when the call is of no interest. */
  begin(call: { agent: McpAgent; workspace: WorkspaceInfo | null; tool: string; arguments: unknown }): string | null;
  finish(id: string, outcome: { ok: boolean; result: unknown; durationMs: number }): void;
}

export interface McpServerOptions {
  registry: CommandRegistry;
  host: HostApi;
  port: number;
  version: string;
  /** Map the `workspace` query parameter (a path or id) or the default choice to a session. */
  resolveWorkspace(hint: string | null): Promise<WorkspaceApi | undefined>;
  /** Every call that reached a command, with the agent and what the permissions decided. */
  onCall?(entry: McpCallEntry): void;
  calls?: McpCallObserver;
  /** The `quiver` command line's endpoint on the same port (`/cli`); left out, it answers 404. */
  cli?: CliEndpoint;
}

export interface McpCallEntry {
  tool: string;
  workspaceId?: string;
  ok: boolean;
  durationMs: number;
  at: string;
  agent: McpAgent;
  /** Null when the call failed before the permissions were looked at, e.g. on invalid arguments. */
  decision: AgentCallDecision | null;
  /** What the call did, for a command that declares actions (`ddl`); null otherwise. */
  action: string | null;
}

/** Who a server built for one request serves: the agent, and the rules of the workspace it is bound to (by default the workspace's rules in the config). */
export interface McpSession {
  agent?: McpAgent;
  workspaceRules?: AgentPermissionRule[];
}

const UNKNOWN_AGENT: McpAgent = { name: 'unknown', version: null, userAgent: null };

export interface RunningMcpServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

export const MCP_PATH = '/mcp';
/** An agent's request is a JSON-RPC message or batch; anything bigger is not one. */
const MAX_MCP_BODY = 16 * 1024 * 1024;

export function toolNameFor(commandId: string): string {
  return commandId.replace(/[^A-Za-z0-9_-]/g, '_');
}

/** What a tool's description says about its permissions, so an agent knows before it calls. */
function permissionNote(meta: CommandMeta, read: AgentPermissionDecision, write: AgentPermissionDecision): string {
  const writes = { deny: 'are refused until the user allows them in Quiver settings', ask: 'ask the user first', allow: 'are allowed' }[write.action];
  if (meta.conditional) return `Read-only calls ${read.action === 'ask' ? 'ask the user first' : 'always work'}; calls that change data ${writes}.`;
  if (meta.mutating) return { deny: 'Mutating: refused until the user allows it in Quiver settings.', ask: 'Mutating: asks the user first.', allow: 'Mutating.' }[write.action];
  return read.action === 'ask' ? 'Asks the user first.' : '';
}

/** A tool a deny rule refuses for every call is left out of the list. A read-only mode does not hide anything. */
function deniedByRule(decision: AgentPermissionDecision): boolean {
  return decision.action === 'deny' && decision.source === 'rule';
}

/**
 * Build a fresh McpServer bound to one workspace. Servers are cheap, so the HTTP layer
 * creates one per request (stateless mode) which sidesteps session bookkeeping entirely.
 */
export function buildMcpServer(opts: McpServerOptions, workspace: WorkspaceApi | undefined, session: McpSession = {}): McpServer {
  const server = new McpServer({ name: 'quiver', version: opts.version });
  const agent = session.agent ?? UNKNOWN_AGENT;
  const mcp = opts.host.config.get().mcp;
  const workspaceRules = session.workspaceRules ?? workspaceRulesFor(mcp, workspace?.id);
  // As in the registry: for a global command, a workspace's allow rules do not count. The list is decided without an
  // action, so a rule on one action of a tool (`db.query.run#ddl: deny`) never hides it: its other actions may be
  // allowed. The registry decides each call with its action when it runs. Rules for another agent are skipped.
  const decide = (commandId: string, mutating: boolean, scope: 'global' | 'workspace') =>
    decideAgentPermission({
      commandId,
      mutating,
      permissions: mcp.permissions,
      workspaceRules: scope === 'workspace' ? workspaceRules : workspaceRules.filter((r) => r.action !== 'allow'),
      agent: agent.name,
    });

  server.registerTool(
    'workspace_current',
    {
      title: 'Current workspace',
      description: 'Returns the workspace this MCP session is bound to, and the ones open in Quiver. Pass ?workspace=<path or id> on the MCP URL to pick one of the open folders; agents cannot open folders.',
      inputSchema: z.object({}),
    },
    async () => {
      if (opts.host.config.get().mcp.paused) return failure(new QuiverError('MUTATION_BLOCKED', 'Agents are paused in Quiver.', { reason: 'paused' }));
      return text({ workspace: workspace ? { id: workspace.id, name: workspace.name, path: workspace.path } : null, open: opts.host.workspaces.list() });
    },
  );

  for (const meta of opts.registry.list()) {
    if (meta.hidden) continue;
    const entry = opts.registry.get(meta.id);
    if (!entry) continue;
    const read = decide(meta.id, false, meta.scope);
    const write = decide(meta.id, true, meta.scope);
    if (deniedByRule(meta.mutating && !meta.conditional ? write : read)) continue;
    const description = [meta.description, meta.scope === 'workspace' ? 'Runs against the bound workspace.' : '', permissionNote(meta, read, write)].filter(Boolean).join(' ');

    server.registerTool(
      toolNameFor(meta.id),
      {
        title: meta.title,
        description,
        inputSchema: entry.command.input,
        annotations: { readOnlyHint: !meta.mutating, destructiveHint: meta.mutating && !meta.conditional, openWorldHint: meta.id.startsWith('api.request.send') },
      },
      async (args: unknown, extra: { signal?: AbortSignal }) => {
        const started = performance.now();
        const at = new Date().toISOString();
        const trace: ExecuteTrace = {};
        const report = (ok: boolean) =>
          opts.onCall?.({ tool: meta.id, workspaceId: workspace?.id, ok, durationMs: performance.now() - started, at, agent, decision: trace.decision ?? null, action: trace.action ?? null });
        try {
          // The registry works out the call's action (`command.actions.of`) from the validated input before it decides,
          // with this agent's name, and a refusal's details carry the action and the rule that decided.
          const result = await opts.registry.execute(meta.id, args, { caller: 'mcp', host: opts.host, workspace, agent, signal: extra?.signal }, trace);
          report(true);
          return text(result);
        } catch (err) {
          report(false);
          return failure(err);
        }
      },
    );
  }

  return server;
}

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2) }] };
}

function failure(err: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(toErrorPayload(err), null, 2) }], isError: true };
}

/**
 * Reports the tools/call requests of one HTTP request to the observer, and their responses as the
 * transport sends them. The returned function closes whatever is still unanswered when the connection ends.
 */
function observeCalls(observer: McpCallObserver, messages: RpcMessage[], agent: McpAgent, workspace: WorkspaceApi | undefined, transport: StreamableHTTPServerTransport): () => void {
  const pending = new Map<string | number, { id: string; started: number }>();
  for (const message of messages) {
    if (message.method !== 'tools/call' || message.id === undefined || message.id === null) continue;
    const id = observer.begin({
      agent,
      workspace: workspace ? { id: workspace.id, name: workspace.name, path: workspace.path } : null,
      tool: String(message.params?.name ?? ''),
      // A recording is a file the user shares: the credentials an agent passed (a token header, a password) are masked in it.
      arguments: maskArguments(message.params?.arguments ?? {}),
    });
    if (id) pending.set(message.id, { id, started: performance.now() });
  }
  if (pending.size === 0) return () => {};
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const reply = message as RpcMessage;
    const key = reply.method === undefined ? reply.id : undefined;
    const call = key !== undefined && key !== null ? pending.get(key) : undefined;
    if (call) {
      pending.delete(key!);
      observer.finish(call.id, { ...toolCallOutcome(reply), durationMs: performance.now() - call.started });
    }
    return send(message, options);
  };
  return () => {
    for (const call of pending.values()) observer.finish(call.id, { ok: false, result: { error: 'The connection closed before the call was answered.' }, durationMs: performance.now() - call.started });
    pending.clear();
  };
}

/** The body of a JSON-RPC shaped error, for a request refused before it reached the MCP server. */
function rpcBody(code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0', error: { code, message, ...(data === undefined ? {} : { data }) }, id: null };
}

function rpcError(res: ServerResponse, status: number, code: number, message: string, data?: unknown): void {
  replyJson(res, status, rpcBody(code, message, data));
}

function isJson(contentType: string | undefined): boolean {
  return contentType?.split(';')[0].trim().toLowerCase() === 'application/json';
}

export async function startMcpServer(opts: McpServerOptions): Promise<RunningMcpServer> {
  // Set once the server listens: the port it is actually bound to, which a port of 0 leaves to the system.
  let hosts = new Set<string>();
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    // The client kept sending after a 413 (the rest of the body, or a next request behind it): nothing of it runs.
    if (onCutOffConnection(req)) {
      req.socket.destroy();
      return;
    }
    const refused = refusal(req, hosts);
    if (refused) return replyJson(res, 403, { error: { code: 'FORBIDDEN', message: refused } });
    let url: URL;
    try {
      // A path only: an absolute (`http://other/mcp`) or protocol-relative (`//other/mcp`) target names another server.
      const target = req.url ?? '/';
      if (!target.startsWith('/') || target.startsWith('//')) throw new Error('not a path');
      url = new URL(target, 'http://127.0.0.1');
    } catch {
      return replyJson(res, 400, { error: { code: 'INVALID_INPUT', message: 'The request target is not a path' } });
    }
    if (url.pathname === '/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return replyJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Send GET requests' } }, { allow: 'GET, HEAD' });
      // With a challenge, the CLI's check that this is the Quiver whose token it holds (cliHealthProof); never the token.
      const proof = opts.cli ? cliHealthProof(opts.cli.token(), url.searchParams.get('challenge')) : null;
      return replyJson(res, 200, { ok: true, name: 'quiver', version: opts.version, ...(proof ? { proof } : {}) });
    }
    if (url.pathname === CLI_PATH) return handleCliRequest(req, res, opts.cli);
    if (url.pathname !== MCP_PATH) {
      res.writeHead(404).end('Not found');
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end('Quiver MCP runs in stateless mode: send POST requests only.');
      return;
    }
    if (!isJson(req.headers['content-type'])) {
      rpcError(res, 415, -32000, 'Unsupported Media Type: send Content-Type application/json');
      return;
    }
    let raw: Buffer | null;
    try {
      raw = await readBody(req, MAX_MCP_BODY);
    } catch {
      // The connection went away while the body was arriving; nobody is left to answer.
      return;
    }
    if (raw === null) return replyTooLarge(req, res, rpcBody(-32600, 'Invalid request: the body is over 16 MB'));
    let body: unknown;
    try {
      body = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
    } catch {
      rpcError(res, 400, -32700, 'Parse error: the body is not JSON');
      return;
    }
    const messages = rpcMessages(body);
    // Nothing about the request is acted on, not even which workspace it names, until it is JSON-RPC.
    if (messages.length === 0 || messages.length !== (Array.isArray(body) ? body.length : 1) || messages.some((m) => (m as { jsonrpc?: unknown }).jsonrpc !== '2.0')) {
      rpcError(res, 400, -32600, 'Invalid request: the body is not a JSON-RPC message or batch');
      return;
    }
    let workspace: WorkspaceApi | undefined;
    try {
      workspace = await opts.resolveWorkspace(url.searchParams.get('workspace'));
    } catch (err) {
      const payload = toErrorPayload(err);
      rpcError(res, payload.code === 'NOT_FOUND' ? 404 : 400, -32000, payload.message, payload);
      return;
    }
    try {
      // No session is kept: the id only tells later requests which client this is, for whoever observes the calls.
      const { agent, sessionId } = identifyAgent(req.headers, messages);
      if (sessionId) res.setHeader(SESSION_HEADER, sessionId);
      const server = buildMcpServer(opts, workspace, { agent });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      const closeCalls = opts.calls ? observeCalls(opts.calls, messages, agent, workspace, transport) : undefined;
      res.on('close', () => {
        closeCalls?.();
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: toErrorPayload(err) }));
      }
    }
  };

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    handler(req, res).catch((err: unknown) => {
      if (!res.headersSent) replyJson(res, 500, { error: toErrorPayload(err) });
      else res.destroy();
    });
  };
  // Node itself answers an HTTP/1.1 request without a Host with 400 and closes the connection.
  const httpServer: Server = createServer(listener);
  // Without this Node answers `Expect: 100-continue` before the handler has looked at the request.
  httpServer.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => {
    const refused = refusal(req, hosts);
    if (refused) return replyJson(res, 403, { error: { code: 'FORBIDDEN', message: refused } }, { connection: 'close' });
    res.writeContinue();
    listener(req, res);
  });
  // These bound receiving a request (headers, then the whole body), not answering it: a call that waits for the
  // user's approval or a long command keeps its connection. No idle timeout either (`timeout` stays 0).
  httpServer.headersTimeout = 10_000;
  httpServer.requestTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(opts.port, '127.0.0.1', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const port = (httpServer.address() as AddressInfo).port;
  hosts = allowedHosts(port);

  return {
    port,
    url: `http://127.0.0.1:${port}${MCP_PATH}`,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections?.();
        httpServer.close(() => resolve());
      }),
  };
}
