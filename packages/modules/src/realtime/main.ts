import {
  QuiverError,
  RealtimeConnectionDraftSchema,
  RealtimeConnectionSchema,
  applyAuth,
  compact,
  connectionCarriesSecrets,
  isSecretName,
  redactRealtimeConnection,
  restoreMaskedRealtimeConnection,
  scrubAgentError,
  scrubText,
  basicAuthForms,
  secretMatcher,
  textUrlScrubValues,
  urlScrubValues,
  withSecretsDropped,
  type SecretValues,
  defineCommand,
  defineModule,
  findUnresolved,
  newId,
  newRealtimeConnection,
  nowIso,
  refuseInsecureForAgent,
  resolveDeep,
  resolveTemplate,
  textUsesSecret,
  toHttpUrl,
  withStableDynamics,
  type CommandContext,
  type HostApi,
  type RealtimeConnection,
  type RealtimeConnectionDraft,
  type RealtimeConnectionSummary,
  type RealtimeMessage,
  type WorkspaceApi,
} from '@quiver/core';
import { z } from 'zod';
import { agentSecretValues, resolveVariableMap, secretVariableNames, secretVariableValues } from '../api/env';
import { certificateErrorForAgent, certificateErrorsForAgent, certificateFingerprint, presentsCertificate, readCertificates } from '../api/network';
import { approveAutoRun, autoRunEnabled, forgetAutoRun, mayAutoRun } from '../auto-run';
import { guardsSecretOrigins, isTrustedOrigin, refuseUntrustedSecret, trustOrigin } from '../secret-origins';
import { RealtimeRuntime, type ResolvedTarget } from './runtime';

export const REALTIME_COLLECTION = 'realtime-connections';

const runtime = new RealtimeRuntime();

function ws(ctx: CommandContext): WorkspaceApi {
  return ctx.workspace!;
}

async function listConnections(w: WorkspaceApi): Promise<RealtimeConnection[]> {
  const out: RealtimeConnection[] = [];
  for (const item of await w.store.list<RealtimeConnection>(REALTIME_COLLECTION)) {
    const parsed = RealtimeConnectionSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function getConnection(w: WorkspaceApi, id: string): Promise<RealtimeConnection> {
  const item = await w.store.get<RealtimeConnection>(REALTIME_COLLECTION, id);
  if (!item) throw new QuiverError('NOT_FOUND', `Connection ${id} not found`);
  return RealtimeConnectionSchema.parse(item);
}

async function saveConnection(ctx: CommandContext, draft: RealtimeConnectionDraft): Promise<RealtimeConnectionSummary> {
  const w = ws(ctx);
  const existing = draft.id ? await w.store.get<RealtimeConnection>(REALTIME_COLLECTION, draft.id) : undefined;
  const merged: RealtimeConnection = RealtimeConnectionSchema.parse({
    ...(existing ?? newRealtimeConnection()),
    ...compact(draft),
    id: draft.id ?? newId(),
    createdAt: existing?.createdAt ?? draft.createdAt ?? nowIso(),
    updatedAt: nowIso(),
  });
  if (!merged.name.trim()) merged.name = merged.kind === 'sse' ? 'Event stream' : 'WebSocket';
  // An agent never turns the TLS check off, nor changes a connection that has it off, even with mutations allowed.
  refuseInsecureForAgent(ctx.caller, merged.insecure);
  await w.store.put(REALTIME_COLLECTION, merged);
  // Turning on "connect when the workspace opens" (or creating a connection with it) by hand approves it as it is now.
  if (merged.autoConnect && !existing?.autoConnect) await approveAutoRun(ctx, 'realtime-connection', merged.id, () => autoRunSpec(w, ctx.host, merged));
  await runtime.apply(w, ctx.host, merged);
  return runtime.summary(w, merged);
}

/** Resolve variables in URL, headers, auth and body, then fold the auth in. `stable` keeps dynamic variables (`{{$uuid}}`) as they are, for an auto-run spec. */
async function resolveTarget(w: WorkspaceApi, host: HostApi, conn: RealtimeConnection, environmentId?: string | null, stable = false): Promise<{ target: ResolvedTarget; resolved: RealtimeConnection; vars: Record<string, string> }> {
  const found = await resolveVariableMap(w, host, environmentId);
  const vars = stable ? withStableDynamics(found) : found;
  const resolved = resolveDeep(conn, vars);
  const probe = [resolved.url, ...resolved.headers.map((h) => (h.enabled ? h.value : '')), JSON.stringify(resolved.auth), resolved.body].join('\n');
  const missing = findUnresolved(probe, vars);
  if (missing.length) throw new QuiverError('UNRESOLVED_VARIABLES', `Unresolved variables: ${missing.join(', ')}`, { missing });
  const headers: [string, string][] = resolved.headers.filter((h) => h.enabled && h.key.trim()).map((h) => [h.key.trim(), h.value]);
  const withAuth = applyAuth(resolved.auth, headers, resolved.url.trim());
  if (!withAuth.url) throw new QuiverError('INVALID_INPUT', 'The connection has no URL');
  return { target: { url: withAuth.url, headers: withAuth.headers, body: resolved.body }, resolved, vars };
}

/**
 * What connecting opens: the resolved address, headers and body, how the connection behaves, and what decides its TLS
 * trust: the check itself and the client certificate (with its CA) from `.quiver/local/certificates.json` that applies
 * to the address, by the contents of its files. A certificate whose files cannot be read makes it unresolvable.
 */
async function autoRunSpec(w: WorkspaceApi, host: HostApi, conn: RealtimeConnection, environmentId?: string | null): Promise<unknown> {
  const { target } = await resolveTarget(w, host, conn, environmentId, true);
  const certificate = await certificateFingerprint(host, w, toHttpUrl(target.url));
  return { kind: conn.kind, url: target.url, headers: target.headers, insecure: conn.insecure, certificate, protocols: conn.protocols, method: conn.method, body: target.body, reconnect: conn.reconnect };
}

/**
 * Where connecting sends a secret: `url` (the resolved address, as http(s)) when the connection carries one, else
 * null. `credentials` when it carries one of the user's (`connectionCarriesSecrets`), which is what makes the user's
 * connect trust the origin; a client certificate that matches it alone carries one too, but trusts nothing.
 */
async function secretDestination(w: WorkspaceApi, host: HostApi, conn: RealtimeConnection, resolved: RealtimeConnection, url: string, environmentId?: string | null): Promise<{ url: string; credentials: boolean } | null> {
  if (connectionCarriesSecrets(conn, await secretVariableNames(w, host, environmentId), resolved)) return { url, credentials: true };
  return presentsCertificate(url, await readCertificates(w)) ? { url, credentials: false } : null;
}

/** Whether connecting would send a secret to an origin the user never sent one to: what makes an agent's connect change data. */
async function connectsSecretUntrusted(w: WorkspaceApi, host: HostApi, conn: RealtimeConnection, environmentId?: string | null): Promise<boolean> {
  // Variables that do not resolve leave the address as it is (the handler then refuses it).
  const resolved = resolveDeep(conn, await resolveVariableMap(w, host, environmentId));
  const destination = await secretDestination(w, host, conn, resolved, toHttpUrl(resolved.url.trim()), environmentId);
  return destination !== null && !(await isTrustedOrigin(w, host, destination.url));
}

/** The text a send puts on the wire (a saved message's body or `data`), before its variables are resolved; null when there is none. */
function messageText(conn: RealtimeConnection, data: string | undefined, messageId: string | undefined): string | null {
  if (messageId) return conn.messages.find((m) => m.id === messageId)?.body ?? null;
  return data ?? null;
}

/**
 * The secret values a resolved connection carries: its credential headers (without a scheme), its auth's token,
 * password or key (a Basic one in its base64 wire forms too), the credentials in its URL (`url`: the address as
 * connected), and every secret variable of the environment it was resolved with.
 */
async function resolvedSecretValues(w: WorkspaceApi, host: HostApi, resolved: RealtimeConnection, url: string, environmentId?: string | null): Promise<string[]> {
  const out = await secretVariableValues(w, host, environmentId);
  return [...new Set([...out, ...connectionSecretValues(resolved, url)])];
}

/** The credentials written into a connection (as it is, or resolved): see `resolvedSecretValues`. */
function connectionSecretValues(conn: RealtimeConnection, url: string): string[] {
  const out: string[] = [];
  for (const row of conn.headers) {
    if (isSecretName(row.key)) out.push(row.value.replace(/^\s*(bearer|basic|token)[ \t]+/i, ''));
    out.push(...textUrlScrubValues(row.value));
  }
  const auth = conn.auth;
  if (auth.type === 'bearer') out.push(auth.token);
  if (auth.type === 'basic') out.push(auth.password, ...basicAuthForms(auth.username, auth.password));
  if (auth.type === 'apikey') out.push(auth.value);
  out.push(...urlScrubValues(url), ...urlScrubValues(toHttpUrl(url.trim())));
  return [...new Set(out.map((v) => v.trim()).filter(Boolean))];
}

/**
 * What an agent's reads of a connection are scrubbed with: the secrets it was opened and sent with, and the
 * workspace's secret variables now. Those are remembered in memory only: after a restart (a log read from disk, a
 * connection not opened since) they are worked out from the stored definition instead.
 */
async function agentSecrets(ctx: CommandContext, connectionId: string): Promise<string[]> {
  const w = ws(ctx);
  let remembered = runtime.secretsOf(w, connectionId);
  if (!remembered.length) {
    const stored = await w.store.get<RealtimeConnection>(REALTIME_COLLECTION, connectionId).catch(() => undefined);
    const parsed = stored ? RealtimeConnectionSchema.safeParse(stored) : null;
    if (parsed?.success) {
      // Resolved leniently (a variable that does not resolve stays as written), and the connection's literal
      // credentials kept whatever happens: a missing variable must not drop the token typed into it.
      const literal = connectionSecretValues(parsed.data, parsed.data.url).filter((v) => !v.includes('{{'));
      const resolved = await resolveVariableMap(w, ctx.host)
        .then((vars) => resolveDeep(parsed.data, vars))
        .then((r) => connectionSecretValues(r, r.url))
        .catch(() => [] as string[]);
      remembered = [...literal, ...resolved];
    }
  }
  return [...remembered, ...(await agentSecretValues(w, ctx.host))];
}

/** A message as an agent reads it: the secrets scrubbed from a text frame and its event fields; a binary frame stays as it is. */
function scrubMessage(message: RealtimeMessage, values: SecretValues): RealtimeMessage {
  if (!message) return message;
  const text = (t: string | null) => (t === null ? t : scrubText(t, values));
  // A system line that quotes a certificate error names the file by its base name only for an agent.
  const data = message.encoding === 'utf8' ? scrubText(message.direction === 'system' ? certificateErrorsForAgent(message.data) : message.data, values) : message.data;
  return { ...message, data, event: text(message.event), eventId: text(message.eventId) };
}

async function summaryForAgent(ctx: CommandContext, summary: RealtimeConnectionSummary): Promise<RealtimeConnectionSummary> {
  return redactRealtimeConnection({ ...summary, error: certificateErrorsForAgent(summary.error) }, await agentSecrets(ctx, summary.id));
}

/** An error, as an agent gets it: the connection's secrets scrubbed (the registry masks URL credentials on top). */
async function scrubErrorForAgent(err: unknown, input: object, ctx: CommandContext): Promise<unknown> {
  const id = (input as { id?: unknown }).id ?? (input as { connection?: { id?: unknown } }).connection?.id;
  return scrubAgentError(certificateErrorForAgent(err), typeof id === 'string' ? await agentSecrets(ctx, id) : await agentSecretValues(ws(ctx), ctx.host));
}

const ConnectionIdInput = z.object({ id: z.string().describe('Id of a connection (see realtime.connection.list)') });

// ---------- connections ----------

const connectionList = defineCommand({
  id: 'realtime.connection.list',
  title: 'List realtime connections',
  description: 'Lists the WebSocket and SSE connections of this workspace with their status (disconnected, connecting, open, reconnecting) and message counts.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_input, ctx) => {
    const w = ws(ctx);
    return Promise.all((await listConnections(w)).map((c) => runtime.summary(w, c)));
  },
  redact: (summaries, _input, ctx) => Promise.all(summaries.map((s) => summaryForAgent(ctx, s))),
  scrubError: scrubErrorForAgent,
});

const connectionGet = defineCommand({
  id: 'realtime.connection.get',
  title: 'Get realtime connection',
  description: 'Returns one connection with its status.',
  scope: 'workspace',
  input: ConnectionIdInput,
  handler: async ({ id }, ctx) => runtime.summary(ws(ctx), await getConnection(ws(ctx), id)),
  redact: (summary, _input, ctx) => summaryForAgent(ctx, summary),
  scrubError: scrubErrorForAgent,
});

const connectionSave = defineCommand({
  id: 'realtime.connection.save',
  title: 'Save realtime connection',
  description:
    'Creates or updates a WebSocket (`kind: websocket`) or Server-Sent Events (`kind: sse`) connection; omit id to create. URL, headers, auth and body accept {{variables}}. Only the fields given are changed. An open connection keeps running until reconnected. For agents, credentials shown masked (••••••••) keep their stored values only while `url` (exactly as shown), `kind` and the kind of auth are unchanged; otherwise the masks are saved as written (`secretsDropped` in the answer names the fields whose stored secret they replaced, for the user to enter again) and the user has to enter those credentials again. Agents cannot set `insecure` (accept invalid certificates) or change a connection that has it, even with mutations allowed.',
  scope: 'workspace',
  beforeApproval: async ({ connection }, ctx) => refuseInsecureForAgent(ctx.caller, connection.insecure),
  input: z.object({ connection: RealtimeConnectionDraftSchema }),
  handler: async ({ connection }, ctx) => {
    // What an agent read had its credentials masked: saving it back keeps the stored ones.
    const existing = ctx.caller === 'mcp' && connection.id ? await ws(ctx).store.get<RealtimeConnection>(REALTIME_COLLECTION, connection.id) : undefined;
    const parsed = existing ? RealtimeConnectionSchema.safeParse(existing) : null;
    // Compared with what the agent was shown: the definition redacted with the same values its reads are scrubbed with.
    const restored = parsed?.success ? restoreMaskedRealtimeConnection(parsed.data, connection, await agentSecrets(ctx, parsed.data.id)) : connection;
    const summary = await saveConnection(ctx, restored);
    // The stored secrets a save that restored nothing replaced with masks, named for the agent to pass on to the user.
    return parsed?.success ? withSecretsDropped(summary, parsed.data, restored) : summary;
  },
  redact: (summary, _input, ctx) => summaryForAgent(ctx, summary),
  scrubError: scrubErrorForAgent,
});

const connectionDelete = defineCommand({
  id: 'realtime.connection.delete',
  title: 'Delete realtime connection',
  description: 'Disconnects and deletes a connection together with its message log.',
  scope: 'workspace',
  mutating: true,
  input: ConnectionIdInput,
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    await runtime.remove(w, id);
    await forgetAutoRun(ctx, 'realtime-connection', id);
    return { deleted: await w.store.remove(REALTIME_COLLECTION, id) };
  },
});

// ---------- session ----------

const connect = defineCommand({
  id: 'realtime.connect',
  title: 'Connect',
  description:
    'Opens a WebSocket or SSE connection with variables resolved from the active (or given) environment and waits for the handshake. Returns the connection with its status; a failure is reported in `error`. Messages arrive in the log (realtime.message.list, realtime.message.wait). Agents are refused a connection that accepts invalid certificates (`insecure`). A connection whose URL, headers, auth or body carry a secret to an origin the user never sent one to from Quiver on this machine needs mutations enabled.',
  scope: 'workspace',
  // Its URL, headers, auth and body carrying a secret to an origin the user never sent one to: that changes data.
  mutating: async ({ id, environmentId }, ctx) => {
    try {
      const stored = await ctx.workspace!.store.get<RealtimeConnection>(REALTIME_COLLECTION, id);
      const parsed = stored ? RealtimeConnectionSchema.safeParse(stored) : null;
      // No such connection: the handler refuses it.
      if (!parsed) return false;
      return parsed.success ? await connectsSecretUntrusted(ws(ctx), ctx.host, parsed.data, environmentId) : true;
    } catch {
      return true;
    }
  },
  // A saved connection with the TLS check off comes from the repository: an agent never opens it.
  beforeApproval: async ({ id }, ctx) => refuseInsecureForAgent(ctx.caller, (await ws(ctx).store.get<RealtimeConnection>(REALTIME_COLLECTION, id))?.insecure),
  input: ConnectionIdInput.extend({ environmentId: z.string().nullable().optional() }),
  handler: async ({ id, environmentId }, ctx) => {
    const w = ws(ctx);
    const conn = await getConnection(w, id);
    refuseInsecureForAgent(ctx.caller, conn.insecure);
    const { target, resolved } = await resolveTarget(w, ctx.host, conn, environmentId);
    // Checked again as it connects, on the address it connects to: the connection may have changed since the call was let through.
    const destination = await secretDestination(w, ctx.host, conn, resolved, toHttpUrl(target.url), environmentId);
    if (destination) await refuseUntrustedSecret(ctx, destination.url, true);
    // The user connecting it here approves it, as it is now, to connect by itself when the workspace opens.
    await approveAutoRun(ctx, 'realtime-connection', conn.id, () => autoRunSpec(w, ctx.host, conn, environmentId));
    const summary = await runtime.connect(w, ctx.host, conn, target, await resolvedSecretValues(w, ctx.host, resolved, target.url, environmentId));
    // The user sent a secret there: an origin it may go to from then on (the URL addressed, never a redirect). Only
    // when this call opened it with that address: one already open with an older one connected nothing.
    if (destination?.credentials && runtime.openedWith(w, conn.id, target)) await trustOrigin(ctx, destination.url);
    return summary;
  },
  redact: (summary, _input, ctx) => summaryForAgent(ctx, summary),
  scrubError: scrubErrorForAgent,
});

const disconnect = defineCommand({
  id: 'realtime.disconnect',
  title: 'Disconnect',
  description: 'Closes a connection and stops reconnecting. The message log is kept.',
  scope: 'workspace',
  mutating: true,
  input: ConnectionIdInput,
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    const conn = await getConnection(w, id);
    await runtime.disconnect(w, id);
    return runtime.summary(w, conn);
  },
  redact: (summary, _input, ctx) => summaryForAgent(ctx, summary),
  scrubError: scrubErrorForAgent,
});

const send = defineCommand({
  id: 'realtime.send',
  title: 'Send message',
  description:
    'Sends a message over an open WebSocket connection: `data` as text (variables resolved), or `messageId` to send one of the saved messages of the connection. Set `binary` to send `data` decoded from base64 as a binary frame. Returns the recorded outgoing message. A message using a secret variable, over a connection to an origin the user never sent a secret to from Quiver on this machine, needs mutations enabled.',
  scope: 'workspace',
  // A message resolving a secret variable, over a connection open to an origin the user never sent a secret to: that changes data.
  mutating: async ({ id, data, messageId, binary, environmentId }, ctx) => {
    try {
      const w = ws(ctx);
      const stored = await w.store.get<RealtimeConnection>(REALTIME_COLLECTION, id);
      const url = runtime.openUrl(w, id);
      const text = stored ? messageText(RealtimeConnectionSchema.parse(stored), data, messageId) : null;
      // Nothing to send, or nowhere to: the handler refuses it.
      if (binary || text === null || url === null) return false;
      return textUsesSecret(text, await secretVariableNames(w, ctx.host, environmentId)) && !(await isTrustedOrigin(w, ctx.host, toHttpUrl(url)));
    } catch {
      return true;
    }
  },
  input: ConnectionIdInput.extend({
    data: z.string().optional(),
    messageId: z.string().optional().describe('Id of a saved message of the connection'),
    binary: z.boolean().optional(),
    environmentId: z.string().nullable().optional(),
  }),
  handler: async ({ id, data, messageId, binary, environmentId }, ctx) => {
    const w = ws(ctx);
    const conn = await getConnection(w, id);
    let text = data;
    if (messageId) {
      const saved = conn.messages.find((m) => m.id === messageId);
      if (!saved) throw new QuiverError('NOT_FOUND', `Saved message ${messageId} not found`);
      text = saved.body;
    }
    if (text === undefined) throw new QuiverError('INVALID_INPUT', 'Provide data or messageId');
    const url = runtime.openUrl(w, id);
    const secret = !binary && url !== null && textUsesSecret(text, await secretVariableNames(w, ctx.host, environmentId));
    if (secret && url && guardsSecretOrigins(ctx)) await refuseUntrustedSecret(ctx, toHttpUrl(url), true);
    if (!binary) {
      const template = text;
      text = resolveTemplate(text, await resolveVariableMap(w, ctx.host, environmentId));
      // The secret values resolved into it, remembered as it is sent: an agent reads the frame (and an echo of it) with them masked.
      if (text !== template) runtime.addSecrets(w, id, (await secretVariableValues(w, ctx.host, environmentId)).filter((v) => text!.includes(v)));
    }
    const sent = runtime.send(w, conn, text, binary === true);
    if (secret && url) await trustOrigin(ctx, toHttpUrl(url));
    return sent;
  },
  redact: async (message, input, ctx) => scrubMessage(message, await agentSecrets(ctx, input.id)),
  scrubError: scrubErrorForAgent,
});

// ---------- messages ----------

const messageList = defineCommand({
  id: 'realtime.message.list',
  title: 'List messages',
  description:
    'Messages of a connection, oldest first: incoming (`in`), sent (`out`) and system entries (`system`: open, close, error, reconnect). SSE entries carry `event` and `eventId`. Filter by direction, event name, text or time (`since`, ISO); `limit` keeps the newest.',
  scope: 'workspace',
  input: ConnectionIdInput.extend({
    limit: z.number().int().min(1).max(5000).default(100),
    since: z.string().optional(),
    direction: z.enum(['in', 'out', 'system']).optional(),
    contains: z.string().optional(),
    event: z.string().optional(),
  }),
  handler: async ({ id, ...opts }, ctx) => {
    const w = ws(ctx);
    const conn = await getConnection(w, id);
    // For an agent the messages are scrubbed with the connection's secrets (and the workspace's) before `contains`
    // looks at them; a log read from disk after a restart with those worked out from the stored definition.
    const matcher = ctx.caller === 'mcp' ? secretMatcher(await agentSecrets(ctx, id)) : null;
    return runtime.messages(w, conn, { ...opts, ...(matcher ? { scrub: (m: RealtimeMessage) => scrubMessage(m, matcher) } : {}) });
  },
  scrubError: scrubErrorForAgent,
});

const messageClear = defineCommand({
  id: 'realtime.message.clear',
  title: 'Clear messages',
  description: 'Drops the message log of a connection.',
  scope: 'workspace',
  mutating: true,
  input: ConnectionIdInput,
  handler: async ({ id }, ctx) => ({ cleared: await runtime.clear(ws(ctx), await getConnection(ws(ctx), id)) }),
});

const messageWait = defineCommand({
  id: 'realtime.message.wait',
  title: 'Wait for a message',
  description:
    'Blocks until the next message that matches arrives on a connection, or until the timeout. By default waits for an incoming message; narrow with `event` (SSE event name) or `contains` (text). Returns `{ message, timedOut }`.',
  scope: 'workspace',
  input: ConnectionIdInput.extend({
    timeoutMs: z.number().int().min(100).max(120_000).default(30_000),
    direction: z.enum(['in', 'out', 'system']).default('in'),
    contains: z.string().optional(),
    event: z.string().optional(),
  }),
  handler: async ({ id, timeoutMs, direction, contains, event }, ctx) => {
    const conn = await getConnection(ws(ctx), id);
    const needle = contains?.toLowerCase();
    // An agent's filter looks at the message as the agent would read it, scrubbed: a search for a secret never matches.
    const matcher = ctx.caller === 'mcp' ? secretMatcher(await agentSecrets(ctx, id)) : null;
    const shown = (m: RealtimeMessage) => (matcher ? scrubMessage(m, matcher) : m);
    const message = await runtime.wait(
      ws(ctx),
      conn,
      (raw: RealtimeMessage) => {
        const m = shown(raw);
        return m.direction === direction && (!event || m.event === event) && (!needle || (m.encoding === 'utf8' && m.data.toLowerCase().includes(needle)));
      },
      timeoutMs,
    );
    return { message: message && shown(message), timedOut: message === null };
  },
  scrubError: scrubErrorForAgent,
});

export const realtimeModule = defineModule({
  id: 'realtime',
  collections: { [REALTIME_COLLECTION]: RealtimeConnectionSchema },
  commands: [connectionList, connectionGet, connectionSave, connectionDelete, connect, disconnect, send, messageList, messageClear, messageWait],
  onWorkspaceOpened: async (workspace, host) => {
    if (!autoRunEnabled(host)) return;
    for (const conn of await listConnections(workspace)) {
      if (!conn.autoConnect) continue;
      if (!(await mayAutoRun(workspace, host, 'realtime-connection', conn.id, `realtime connection "${conn.name}"`, () => autoRunSpec(workspace, host, conn)))) continue;
      try {
        const { target, resolved } = await resolveTarget(workspace, host, conn);
        const secrets = await resolvedSecretValues(workspace, host, resolved, target.url);
        if (host.workspaces.get(workspace.id) !== workspace) return;
        await runtime.connect(workspace, host, conn, target, secrets);
      } catch (err) {
        console.warn(`[quiver] connection "${conn.name}" did not open: ${(err as Error).message}`);
      }
    }
  },
  onWorkspaceClose: (workspace) => runtime.closeWorkspace(workspace),
  onStop: () => runtime.stopAll(),
});
