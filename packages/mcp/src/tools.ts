import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  QuiverError,
  decideAgentPermission,
  toErrorPayload,
  workspaceRulesFor,
  type AgentPermissionDecision,
  type CommandMeta,
  type ExecuteTrace,
  type McpAgent,
  type WorkspaceApi,
} from '@quiver/core';
import { z } from 'zod';
import type { McpServerOptions, McpSession } from './index';

export { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const UNKNOWN_AGENT: McpAgent = { name: 'unknown', version: null, userAgent: null };

/** The JSON Schema of each command's input. Commands do not change once registered, and converting all of them takes far longer than the rest of a `tools/list`. */
const inputSchemas = new WeakMap<z.ZodType, Tool['inputSchema']>();

function inputSchemaOf(schema: z.ZodType): Tool['inputSchema'] {
  let json = inputSchemas.get(schema);
  // As the SDK converts it: draft 7, what a caller sends (defaults optional).
  if (!json) inputSchemas.set(schema, (json = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) as Tool['inputSchema']));
  return json;
}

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

const NO_INPUT = z.object({});

const currentWorkspaceTool: Tool = {
  name: 'workspace_current',
  title: 'Current workspace',
  description: 'Returns the workspace this MCP session is bound to, and the ones open in Quiver. Pass ?workspace=<path or id> on the MCP URL to pick one of the open folders; agents cannot open folders.',
  inputSchema: inputSchemaOf(NO_INPUT),
  execution: { taskSupport: 'forbidden' },
};

/**
 * Build a fresh McpServer bound to one workspace. The HTTP layer creates one per request (stateless mode), which
 * sidesteps session bookkeeping entirely, and names the tools the request can reach so that only those are built.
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
    currentWorkspaceTool.name,
    { title: currentWorkspaceTool.title, description: currentWorkspaceTool.description, inputSchema: NO_INPUT },
    async () => {
      if (opts.host.config.get().mcp.paused) return failure(new QuiverError('MUTATION_BLOCKED', 'Agents are paused in Quiver.', { reason: 'paused' }));
      return text({ workspace: workspace ? { id: workspace.id, name: workspace.name, path: workspace.path } : null, open: opts.host.workspaces.list() });
    },
  );

  const listed: Tool[] = [];
  for (const meta of opts.registry.list()) {
    const name = toolNameFor(meta.id);
    if (meta.hidden || (session.tools && !session.tools.has(name))) continue;
    const entry = opts.registry.get(meta.id);
    if (!entry) continue;
    const read = decide(meta.id, false, meta.scope);
    const write = decide(meta.id, true, meta.scope);
    if (deniedByRule(meta.mutating && !meta.conditional ? write : read)) continue;
    const description = [meta.description, meta.scope === 'workspace' ? 'Runs against the bound workspace.' : '', permissionNote(meta, read, write)].filter(Boolean).join(' ');

    const annotations = { readOnlyHint: !meta.mutating, destructiveHint: meta.mutating && !meta.conditional, openWorldHint: meta.id.startsWith('api.request.send') };
    listed.push({ name, title: meta.title, description, inputSchema: inputSchemaOf(entry.command.input), annotations, execution: { taskSupport: 'forbidden' } });
    server.registerTool(
      name,
      { title: meta.title, description, inputSchema: entry.command.input, annotations },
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
  // In place of the SDK's own handler, which converts every input schema again for each list.
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [currentWorkspaceTool, ...listed] }));

  return server;
}

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2) }] };
}

function failure(err: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(toErrorPayload(err), null, 2) }], isError: true };
}
