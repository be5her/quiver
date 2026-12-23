import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  MCP_CONFIG_FILES,
  MCP_LOGGING_LEVELS,
  McpServerDraftSchema,
  McpServerSchema,
  QuiverError,
  applyAuth,
  basicAuthForms,
  compact,
  defineCommand,
  isSecretName,
  redactMcpServer,
  restoreMaskedMcpServer,
  scrubAgentError,
  scrubDeep,
  scrubText,
  secretMatcher,
  textUrlScrubValues,
  urlScrubValues,
  withSecretsDropped,
  type McpLogEntry,
  type SecretValues,
  defineModule,
  expandEnvRefs,
  findUnresolved,
  newId,
  newMcpServer,
  nowIso,
  parseMcpConfig,
  refuseInsecureForAgent,
  resolveDeep,
  transportLabel,
  withStableDynamics,
  type CommandContext,
  type HostApi,
  type McpConfigEntry,
  type McpConfigFile,
  type McpServer,
  type McpServerDraft,
  type McpServerSummary,
  type WorkspaceApi,
} from '@quiver/core';
import { resolveProjectPath } from '@quiver/core/node';
import { z } from 'zod';
import { agentSecretValues, resolveVariableMap, secretVariableValues } from '../api/env';
import { approveAutoRun, autoRunEnabled, forgetAutoRun, mayAutoRun } from '../auto-run';
import { McpRuntime, type ResolvedMcpTarget } from './runtime';

export const MCP_COLLECTION = 'mcp-servers';

const runtime = new McpRuntime();

function ws(ctx: CommandContext): WorkspaceApi {
  return ctx.workspace!;
}

async function listServers(w: WorkspaceApi): Promise<McpServer[]> {
  const out: McpServer[] = [];
  for (const item of await w.store.list<McpServer>(MCP_COLLECTION)) {
    const parsed = McpServerSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function getServer(w: WorkspaceApi, id: string): Promise<McpServer> {
  const item = await w.store.get<McpServer>(MCP_COLLECTION, id);
  if (!item) throw new QuiverError('NOT_FOUND', `Server ${id} not found`);
  return McpServerSchema.parse(item);
}

/** `byHand` is a save of the server's own form; an import never approves the server to connect by itself. */
/**
 * A stdio server's folder an agent sets (one the definition did not have already) must really be inside the project
 * folder, links followed, and not under .git or .quiver. A `{{variable}}` or `${ENV}` in it is refused: what it
 * expands to is only known when the server starts.
 */
async function refuseAgentCwd(ctx: CommandContext, cwd: string, before: string | undefined): Promise<void> {
  const given = cwd.trim();
  if (ctx.caller !== 'mcp' || !given || given === '.' || cwd === before) return;
  if (/\{\{|\$\{/.test(given)) throw new QuiverError('INVALID_INPUT', `Agents may not give a server folder with variables or environment references (${given}); give a folder inside the project`);
  // The project folder itself, however it is written (`./`, `sub/..`, its own path), is the default.
  if (path.resolve(ws(ctx).path, given) === path.resolve(ws(ctx).path)) return;
  const placed = await resolveProjectPath(ws(ctx).path, given);
  if (placed.refused !== undefined) throw new QuiverError('INVALID_INPUT', `Agents may only run servers inside the project folder: ${placed.refused}`);
}

async function saveServer(ctx: CommandContext, draft: McpServerDraft, byHand = false): Promise<McpServerSummary> {
  const w = ws(ctx);
  const existing = draft.id ? await w.store.get<McpServer>(MCP_COLLECTION, draft.id) : undefined;
  const merged: McpServer = McpServerSchema.parse({
    ...(existing ?? newMcpServer()),
    ...compact(draft),
    id: draft.id ?? newId(),
    createdAt: existing?.createdAt ?? draft.createdAt ?? nowIso(),
    updatedAt: nowIso(),
  });
  if (!merged.name.trim()) merged.name = 'Server';
  // An agent must never turn the TLS check off, even with mutations allowed: that is the user's call, made in Quiver.
  refuseInsecureForAgent(ctx.caller, merged.insecure);
  await refuseAgentCwd(ctx, merged.cwd, existing?.cwd);
  await w.store.put(MCP_COLLECTION, merged);
  // Turning on "connect when the workspace opens" (or creating a server with it) by hand approves it as it is now.
  if (byHand && merged.autoConnect && !existing?.autoConnect) await approveAutoRun(ctx, 'mcp-server', merged.id, () => autoRunSpec(w, ctx.host, merged));
  await runtime.apply(w, ctx.host, merged);
  return runtime.summary(w, merged);
}

/**
 * Resolve `{{variables}}` then `${ENV}` references, fold the auth in, and check nothing is left unresolved. `stable`
 * keeps dynamic variables (`{{$uuid}}`) as they are, for the spec an auto-run approval is taken over.
 */
async function resolveTarget(w: WorkspaceApi, host: HostApi, server: McpServer, environmentId?: string | null, stable = false): Promise<ResolvedMcpTarget> {
  const found = await resolveVariableMap(w, host, environmentId);
  const vars = stable ? withStableDynamics(found) : found;
  const resolved = resolveDeep(server, vars);
  const env = process.env;
  const expand = (text: string) => expandEnvRefs(text, env);
  const probe = [
    resolved.command,
    ...resolved.args,
    resolved.url,
    resolved.cwd,
    ...resolved.env.map((e) => (e.enabled ? e.value : '')),
    ...resolved.headers.map((h) => (h.enabled ? h.value : '')),
    JSON.stringify(resolved.auth),
  ].join('\n');
  const missing = findUnresolved(probe, vars);
  if (missing.length) throw new QuiverError('UNRESOLVED_VARIABLES', `Unresolved variables: ${missing.join(', ')}`, { missing });
  if (server.transport === 'stdio') {
    const command = expand(resolved.command.trim());
    if (!command) throw new QuiverError('INVALID_INPUT', 'The server has no command');
    const envEntries = resolved.env.filter((e) => e.enabled && e.key.trim()).map((e) => [e.key.trim(), expand(e.value)] as [string, string]);
    return { transport: 'stdio', command, args: resolved.args.map(expand), env: Object.fromEntries(envEntries), cwd: path.resolve(w.path, expand(resolved.cwd.trim()) || '.') };
  }
  const headers: [string, string][] = resolved.headers.filter((h) => h.enabled && h.key.trim()).map((h) => [h.key.trim(), expand(h.value)]);
  const withAuth = applyAuth(resolved.auth, headers, expand(resolved.url.trim()));
  if (!withAuth.url) throw new QuiverError('INVALID_INPUT', 'The server has no URL');
  return { transport: server.transport, url: withAuth.url, headers: withAuth.headers };
}

/** What connecting runs: the resolved command line, environment and folder, or the resolved address, headers and TLS check. */
async function autoRunSpec(w: WorkspaceApi, host: HostApi, server: McpServer, environmentId?: string | null): Promise<unknown> {
  const target = await resolveTarget(w, host, server, environmentId, true);
  return target.transport === 'stdio' ? target : { ...target, insecure: server.insecure };
}

/**
 * The secret values a server definition resolves to, `{{variables}}` then `${ENV}` references expanded as
 * `resolveTarget` does: its credential env entries and headers (without a scheme), its auth's token, password or key,
 * the credentials in its URL and in its command line, and every secret variable of the environment.
 */
async function resolvedSecretValues(w: WorkspaceApi, host: HostApi, server: McpServer, environmentId?: string | null): Promise<string[]> {
  const resolved = resolveDeep(server, await resolveVariableMap(w, host, environmentId));
  const expand = (text: string) => expandEnvRefs(text ?? '', process.env);
  const out = await secretVariableValues(w, host, environmentId);
  for (const row of [...resolved.env, ...resolved.headers]) if (isSecretName(row.key)) out.push(expand(row.value).replace(/^\s*(bearer|basic|token)[ \t]+/i, ''));
  const auth = resolved.auth;
  if (auth.type === 'bearer') out.push(expand(auth.token));
  if (auth.type === 'basic') out.push(expand(auth.password), ...basicAuthForms(expand(auth.username), expand(auth.password)));
  if (auth.type === 'apikey') out.push(expand(auth.value));
  // In any text, not only a bare URL: `--dsn=postgres://u:pw@db/app` is one argument.
  for (const text of [resolved.url, resolved.command, ...resolved.args]) out.push(...urlScrubValues(expand(text)), ...textUrlScrubValues(expand(text)));
  // A URL in any env entry or header (`GIT_REMOTE=https://ghp_x@github.com/...`) holds credentials the child can print.
  for (const row of [...resolved.env, ...resolved.headers]) out.push(...textUrlScrubValues(expand(row.value)));
  return [...new Set(out.map((v) => v.trim()).filter(Boolean))];
}

/**
 * What an agent's reads of a server are scrubbed with: the secrets it was connected with, and the workspace's secret
 * variables now. Those are remembered in memory only: after a restart (a log read from disk, a server not connected
 * since) they are worked out from the stored definition instead.
 */
async function agentSecrets(ctx: CommandContext, serverId: string): Promise<string[]> {
  const w = ws(ctx);
  let remembered = runtime.secretsOf(w, serverId);
  if (!remembered.length) {
    const stored = await w.store.get<McpServer>(MCP_COLLECTION, serverId).catch(() => undefined);
    const parsed = stored ? McpServerSchema.safeParse(stored) : null;
    remembered = parsed?.success ? await resolvedSecretValues(w, ctx.host, parsed.data).catch(() => []) : [];
  }
  return [...remembered, ...(await agentSecretValues(w, ctx.host))];
}

/** A server summary as an agent reads it (`redactMcpServer`), its error scrubbed with the secrets it was connected with. */
async function summaryForAgent(ctx: CommandContext, summary: McpServerSummary): Promise<McpServerSummary> {
  return redactMcpServer(summary, await agentSecrets(ctx, summary.id));
}

/** What a server returned (a tool result, a resource, a prompt, a raw result), as an agent reads it: the server's secrets scrubbed from every string. */
async function scrubForAgent<T>(result: T, input: { id: string }, ctx: CommandContext): Promise<T> {
  return scrubDeep(result, await agentSecrets(ctx, input.id));
}

/** An error, as an agent gets it: the server's secrets scrubbed (the registry masks URL credentials on top). */
async function scrubErrorForAgent(err: unknown, input: object, ctx: CommandContext): Promise<unknown> {
  const id = (input as { id?: unknown; server?: { id?: unknown } }).id ?? (input as { server?: { id?: unknown } }).server?.id;
  return scrubAgentError(err, typeof id === 'string' ? await agentSecrets(ctx, id) : await agentSecretValues(ws(ctx), ctx.host));
}

function scrubLogEntry(entry: McpLogEntry, values: SecretValues): McpLogEntry {
  const data = scrubText(entry.data, values);
  return data === entry.data ? entry : { ...entry, data };
}

// ---------- project config files ----------

async function readConfigFile(w: WorkspaceApi, file: string): Promise<{ entries: McpConfigEntry[]; error: string | null } | null> {
  const full = path.resolve(w.path, file);
  const relative = path.relative(w.path, full);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new QuiverError('INVALID_INPUT', 'The config file must be inside the project folder');
  // The files are the repository's: a committed `.mcp.json` linking to `~/.claude.json` is not read, for anyone, and
  // neither is a file under .git or .quiver. Read by the real path checked.
  // Judged before the file is looked at, so the answer does not tell whether a file is there under .git, .quiver or
  // behind a link out of the project.
  const placed = await resolveProjectPath(w.path, relative);
  if (placed.refused !== undefined) return { entries: [], error: `Not read: ${placed.refused}` };
  if (!(await fs.lstat(placed.abs).catch(() => null))) return null;
  let text: string;
  try {
    text = await fs.readFile(placed.abs, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return { entries: [], error: (err as Error).message };
  }
  try {
    return { entries: parseMcpConfig(text), error: null };
  } catch (err) {
    return { entries: [], error: `Not valid JSON: ${(err as Error).message}` };
  }
}

async function discover(w: WorkspaceApi, files: readonly string[]): Promise<McpConfigFile[]> {
  const saved = await listServers(w);
  const out: McpConfigFile[] = [];
  for (const file of files) {
    const read = await readConfigFile(w, file);
    if (!read) continue;
    out.push({
      file,
      error: read.error,
      servers: read.entries.map((e) => ({
        name: e.name,
        transport: e.draft.transport ?? 'stdio',
        description: e.draft.transport === 'stdio' || !e.draft.transport ? [e.draft.command ?? '', ...(e.draft.args ?? [])].join(' ').trim() : `${transportLabel(e.draft.transport)} ${e.draft.url ?? ''}`,
        imported: saved.some((s) => s.importedFrom === file && s.name === e.name),
      })),
    });
  }
  return out;
}

const ServerIdInput = z.object({ id: z.string().describe('Id of a server (see mcp.server.list)') });
const TimeoutInput = { timeoutMs: z.number().int().min(100).max(600_000).default(60_000) };

// ---------- servers ----------

const serverList = defineCommand({
  id: 'mcp.server.list',
  title: 'List MCP servers',
  description: 'Lists the MCP servers saved in this workspace with their connection status, server info and tool, resource and prompt counts.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_input, ctx) => {
    const w = ws(ctx);
    return Promise.all((await listServers(w)).map((s) => runtime.summary(w, s)));
  },
  redact: (summaries, _input, ctx) => Promise.all(summaries.map((s) => summaryForAgent(ctx, s))),
  scrubError: scrubErrorForAgent,
});

const serverGet = defineCommand({
  id: 'mcp.server.get',
  title: 'Get MCP server',
  description: 'Returns one server with its status, capabilities and instructions.',
  scope: 'workspace',
  input: ServerIdInput,
  handler: async ({ id }, ctx) => runtime.summary(ws(ctx), await getServer(ws(ctx), id)),
  redact: (summary, _input, ctx) => summaryForAgent(ctx, summary),
  scrubError: scrubErrorForAgent,
});

const serverSave = defineCommand({
  id: 'mcp.server.save',
  title: 'Save MCP server',
  description:
    'Creates or updates an MCP server definition; omit id to create. `transport` is `stdio` (command, args, env, cwd), `http` (Streamable HTTP: url, headers, auth) or `sse` (legacy SSE). Strings accept {{variables}} and ${ENV} references. Only the fields given are changed; a connected server keeps running until reconnected. For agents, credentials shown masked (••••••••) keep their stored values only while `transport`, `command`, `args`, `cwd`, `url` (exactly as shown), the kind of auth and the whole `env` list (no row added, removed, reordered or changed) are unchanged; otherwise the masks are saved as written, the user has to enter those credentials again, and `secretsDropped` in the answer names the fields (`env.API_KEY`, `headers.Authorization`, `auth.token`, `url`) whose stored secret was replaced: tell the user.',
  scope: 'workspace',
  mutating: true,
  // Refused before the user is asked: an approval (or an Always allow) for a call that can never run would mislead.
  beforeApproval: async ({ server }, ctx) => refuseInsecureForAgent(ctx.caller, server.insecure),
  input: z.object({ server: McpServerDraftSchema }),
  handler: async ({ server }, ctx) => {
    // What an agent read had its credentials masked: saving it back keeps the stored ones.
    const existing = ctx.caller === 'mcp' && server.id ? await ws(ctx).store.get<McpServer>(MCP_COLLECTION, server.id) : undefined;
    const parsed = existing ? McpServerSchema.safeParse(existing) : null;
    // Compared with what the agent was shown: the definition redacted with the same values its reads are scrubbed with.
    const restored = parsed?.success ? restoreMaskedMcpServer(parsed.data, server, await agentSecrets(ctx, parsed.data.id)) : server;
    const summary = await saveServer(ctx, restored, true);
    // The stored secrets a save that restored nothing replaced with masks, named for the agent to pass on to the user.
    return parsed?.success ? withSecretsDropped(summary, parsed.data, restored) : summary;
  },
  redact: (summary, _input, ctx) => summaryForAgent(ctx, summary),
  scrubError: scrubErrorForAgent,
});

const serverDelete = defineCommand({
  id: 'mcp.server.delete',
  title: 'Delete MCP server',
  description: 'Disconnects and deletes a server definition together with its log.',
  scope: 'workspace',
  mutating: true,
  input: ServerIdInput,
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    await runtime.remove(w, id);
    await forgetAutoRun(ctx, 'mcp-server', id);
    return { deleted: await w.store.remove(MCP_COLLECTION, id) };
  },
});

const serverDiscover = defineCommand({
  id: 'mcp.server.discover',
  title: 'Find MCP servers in project files',
  description: 'Reads the MCP config files other tools keep in the project (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`) and lists the servers they declare, without importing them.',
  scope: 'workspace',
  input: z.object({ file: z.string().optional().describe('One file, relative to the project folder; default: every known file') }),
  handler: async ({ file }, ctx) => discover(ws(ctx), file ? [file] : MCP_CONFIG_FILES),
  // A config file's URL can carry a token in its query or a password before `@`.
  redact: (files) => scrubDeep(files),
});

const serverImport = defineCommand({
  id: 'mcp.server.import',
  title: 'Import MCP servers from project files',
  description: 'Saves the servers declared in a project config file (`.mcp.json` by default) as inspector servers. Re-importing updates the servers imported earlier from the same file. Returns the saved servers.',
  scope: 'workspace',
  mutating: true,
  input: z.object({
    file: z.string().optional().describe('Config file relative to the project folder; default: every known file that exists'),
    names: z.array(z.string()).optional().describe('Only these server names'),
  }),
  handler: async ({ file, names }, ctx) => {
    const w = ws(ctx);
    const files = file ? [file] : MCP_CONFIG_FILES;
    const saved = await listServers(w);
    const out: McpServerSummary[] = [];
    let found = 0;
    for (const f of files) {
      const read = await readConfigFile(w, f);
      if (!read) continue;
      if (read.error) throw new QuiverError('INVALID_INPUT', `${f}: ${read.error}`);
      for (const entry of read.entries) {
        found++;
        if (names && !names.includes(entry.name)) continue;
        const existing = saved.find((s) => s.importedFrom === f && s.name === entry.name);
        out.push(await saveServer(ctx, { ...entry.draft, id: existing?.id, importedFrom: f }));
      }
    }
    if (file && found === 0 && !(await readConfigFile(w, file))) throw new QuiverError('NOT_FOUND', `${file} not found in the project`);
    return out;
  },
  redact: (summaries, _input, ctx) => Promise.all(summaries.map((s) => summaryForAgent(ctx, s))),
  scrubError: scrubErrorForAgent,
});

// ---------- session ----------

const connect = defineCommand({
  id: 'mcp.connect',
  title: 'Connect to MCP server',
  description:
    'Starts (stdio) or opens (http, sse) an MCP server with variables resolved from the active (or given) environment, runs the initialize handshake and lists its tools, resources and prompts. Returns the server with its status; a failure is reported in `error`.',
  scope: 'workspace',
  mutating: true,
  // A saved server with the TLS check off comes from the repository: an agent never connects it (refused before the user is asked, and again here).
  beforeApproval: async ({ id }, ctx) => refuseInsecureForAgent(ctx.caller, (await ws(ctx).store.get<McpServer>(MCP_COLLECTION, id))?.insecure),
  input: ServerIdInput.extend({ environmentId: z.string().nullable().optional() }),
  handler: async ({ id, environmentId }, ctx) => {
    const w = ws(ctx);
    const server = await getServer(w, id);
    refuseInsecureForAgent(ctx.caller, server.insecure);
    const target = await resolveTarget(w, ctx.host, server, environmentId);
    // The user connecting it here approves it, as it is now, to connect by itself when the workspace opens.
    await approveAutoRun(ctx, 'mcp-server', server.id, () => autoRunSpec(w, ctx.host, server, environmentId));
    return runtime.connect(w, ctx.host, server, target, await resolvedSecretValues(w, ctx.host, server, environmentId));
  },
  redact: (summary, _input, ctx) => summaryForAgent(ctx, summary),
  scrubError: scrubErrorForAgent,
});

const disconnect = defineCommand({
  id: 'mcp.disconnect',
  title: 'Disconnect from MCP server',
  description: 'Closes the session; a stdio server process is stopped. The log is kept.',
  scope: 'workspace',
  mutating: true,
  input: ServerIdInput,
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    const server = await getServer(w, id);
    await runtime.disconnect(w, id);
    return runtime.summary(w, server);
  },
  redact: (summary, _input, ctx) => summaryForAgent(ctx, summary),
  scrubError: scrubErrorForAgent,
});

const ping = defineCommand({
  id: 'mcp.ping',
  title: 'Ping MCP server',
  description: 'Sends a ping request to a connected server and returns the round-trip time.',
  scope: 'workspace',
  input: ServerIdInput.extend({ timeoutMs: z.number().int().min(100).max(60_000).default(10_000) }),
  handler: async ({ id, timeoutMs }, ctx) => runtime.ping(ws(ctx), await getServer(ws(ctx), id), timeoutMs),
  scrubError: scrubErrorForAgent,
});

// ---------- tools, resources, prompts ----------

const toolList = defineCommand({
  id: 'mcp.tool.list',
  title: 'List MCP tools',
  description: 'Tools of a connected server with their input schemas and annotations. Pass `refresh` to ask the server again instead of using the cached list.',
  scope: 'workspace',
  input: ServerIdInput.extend({ refresh: z.boolean().optional() }),
  handler: async ({ id, refresh }, ctx) => runtime.tools(ws(ctx), await getServer(ws(ctx), id), refresh === true),
  redact: scrubForAgent,
  scrubError: scrubErrorForAgent,
});

const toolCall = defineCommand({
  id: 'mcp.tool.call',
  title: 'Call MCP tool',
  description:
    'Calls a tool of a connected server with JSON arguments and returns `{ result, durationMs }`; `result.isError` is set when the tool reported a failure. For agents, tools annotated `readOnlyHint` always work; other tools are gated like any mutating command by the agent permissions in Quiver settings.',
  scope: 'workspace',
  mutating: ({ id, name }, ctx) => runtime.cachedTool(ws(ctx), id, name)?.annotations?.readOnlyHint !== true,
  input: ServerIdInput.extend({
    name: z.string().describe('Tool name as listed by mcp.tool.list'),
    arguments: z.record(z.string(), z.unknown()).default({}),
    ...TimeoutInput,
  }),
  handler: async ({ id, name, arguments: args, timeoutMs }, ctx) => runtime.callTool(ws(ctx), await getServer(ws(ctx), id), name, args, timeoutMs),
  redact: scrubForAgent,
  scrubError: scrubErrorForAgent,
});

const resourceList = defineCommand({
  id: 'mcp.resource.list',
  title: 'List MCP resources',
  description: 'Resources and resource templates of a connected server. Pass `refresh` to ask the server again.',
  scope: 'workspace',
  input: ServerIdInput.extend({ refresh: z.boolean().optional() }),
  handler: async ({ id, refresh }, ctx) => runtime.resources(ws(ctx), await getServer(ws(ctx), id), refresh === true),
  redact: scrubForAgent,
  scrubError: scrubErrorForAgent,
});

const resourceRead = defineCommand({
  id: 'mcp.resource.read',
  title: 'Read MCP resource',
  description: 'Reads a resource by URI (expand a template yourself) and returns its contents: text, or base64 in `blob` for binary data.',
  scope: 'workspace',
  input: ServerIdInput.extend({ uri: z.string(), ...TimeoutInput }),
  handler: async ({ id, uri, timeoutMs }, ctx) => runtime.readResource(ws(ctx), await getServer(ws(ctx), id), uri, timeoutMs),
  redact: scrubForAgent,
  scrubError: scrubErrorForAgent,
});

const promptList = defineCommand({
  id: 'mcp.prompt.list',
  title: 'List MCP prompts',
  description: 'Prompts of a connected server with their arguments. Pass `refresh` to ask the server again.',
  scope: 'workspace',
  input: ServerIdInput.extend({ refresh: z.boolean().optional() }),
  handler: async ({ id, refresh }, ctx) => runtime.prompts(ws(ctx), await getServer(ws(ctx), id), refresh === true),
  redact: scrubForAgent,
  scrubError: scrubErrorForAgent,
});

const promptGet = defineCommand({
  id: 'mcp.prompt.get',
  title: 'Get MCP prompt',
  description: 'Renders a prompt with string arguments and returns its messages.',
  scope: 'workspace',
  input: ServerIdInput.extend({ name: z.string(), arguments: z.record(z.string(), z.string()).default({}), ...TimeoutInput }),
  handler: async ({ id, name, arguments: args, timeoutMs }, ctx) => runtime.getPrompt(ws(ctx), await getServer(ws(ctx), id), name, args, timeoutMs),
  redact: scrubForAgent,
  scrubError: scrubErrorForAgent,
});

const rawRequest = defineCommand({
  id: 'mcp.request',
  title: 'Send raw MCP request',
  description: 'Sends any JSON-RPC request (method and params) to a connected server and returns the raw result, for methods the inspector has no dedicated command for.',
  scope: 'workspace',
  mutating: true,
  input: ServerIdInput.extend({ method: z.string(), params: z.record(z.string(), z.unknown()).optional(), ...TimeoutInput }),
  handler: async ({ id, method, params, timeoutMs }, ctx) => runtime.request(ws(ctx), await getServer(ws(ctx), id), method, params, timeoutMs),
  redact: scrubForAgent,
  scrubError: scrubErrorForAgent,
});

const loggingLevel = defineCommand({
  id: 'mcp.logging.level',
  title: 'Set MCP logging level',
  description: 'Asks a connected server that supports logging to send log notifications at this level and above; they appear in the log.',
  scope: 'workspace',
  input: ServerIdInput.extend({ level: z.enum(MCP_LOGGING_LEVELS) }),
  handler: async ({ id, level }, ctx) => {
    await runtime.setLoggingLevel(ws(ctx), await getServer(ws(ctx), id), level);
    return { level };
  },
  scrubError: scrubErrorForAgent,
});

// ---------- log ----------

const logList = defineCommand({
  id: 'mcp.log.list',
  title: 'List MCP log',
  description:
    'The traffic log of a server, oldest first: every JSON-RPC request, response, error and notification in both directions (`out` is Quiver to server), stderr lines of stdio servers, and connection events. Filter by direction, kind, method, text or time; `limit` keeps the newest.',
  scope: 'workspace',
  input: ServerIdInput.extend({
    limit: z.number().int().min(1).max(5000).default(100),
    since: z.string().optional(),
    direction: z.enum(['in', 'out', 'system']).optional(),
    kind: z.enum(['request', 'response', 'error', 'notification', 'log', 'stderr', 'info', 'open', 'close']).optional(),
    method: z.string().optional(),
    contains: z.string().optional(),
  }),
  handler: async ({ id, ...opts }, ctx) => {
    const w = ws(ctx);
    const server = await getServer(w, id);
    // For an agent the entries are scrubbed with the server's secrets (and the workspace's) before `contains` looks at
    // them; a log read from disk after a restart with those worked out from the stored definition.
    const matcher = ctx.caller === 'mcp' ? secretMatcher(await agentSecrets(ctx, id)) : null;
    return runtime.logEntries(w, server, { ...opts, ...(matcher ? { scrub: (entry: McpLogEntry) => scrubLogEntry(entry, matcher) } : {}) });
  },
  scrubError: scrubErrorForAgent,
});

const logClear = defineCommand({
  id: 'mcp.log.clear',
  title: 'Clear MCP log',
  description: 'Drops the log of a server.',
  scope: 'workspace',
  mutating: true,
  input: ServerIdInput,
  handler: async ({ id }, ctx) => ({ cleared: await runtime.clearLog(ws(ctx), await getServer(ws(ctx), id)) }),
});

export const mcpModule = defineModule({
  id: 'mcp',
  collections: { [MCP_COLLECTION]: McpServerSchema },
  commands: [serverList, serverGet, serverSave, serverDelete, serverDiscover, serverImport, connect, disconnect, ping, toolList, toolCall, resourceList, resourceRead, promptList, promptGet, rawRequest, loggingLevel, logList, logClear],
  onWorkspaceOpened: async (workspace, host) => {
    if (!autoRunEnabled(host)) return;
    for (const server of await listServers(workspace)) {
      if (!server.autoConnect) continue;
      if (!(await mayAutoRun(workspace, host, 'mcp-server', server.id, `MCP server "${server.name}"`, () => autoRunSpec(workspace, host, server)))) continue;
      try {
        const target = await resolveTarget(workspace, host, server);
        const secrets = await resolvedSecretValues(workspace, host, server);
        if (host.workspaces.get(workspace.id) !== workspace) return;
        await runtime.connect(workspace, host, server, target, secrets);
      } catch (err) {
        console.warn(`[quiver] MCP server "${server.name}" did not connect: ${(err as Error).message}`);
      }
    }
  },
  onWorkspaceClose: (workspace) => runtime.closeWorkspace(workspace),
  onStop: () => runtime.stopAll(),
});
