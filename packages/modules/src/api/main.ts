import {
  DEFINABLE_VARIABLE_NAME,
  ApiCollectionSchema,
  ApiRequestSchema,
  OAuth2AuthSchema,
  EnvironmentSchema,
  QuiverError,
  REDACTED,
  RequestBodySchema,
  RequestOptionsSchema,
  defaultRequestName,
  canMoveCollection,
  defineCommand,
  defineVariableIn,
  defineModule,
  effectiveRequest,
  storeCookies,
  captureIsSecret,
  extractCapture,
  effectiveSendOptions,
  cookiesFor,
  resolveAuth,
  findUnresolved,
  newApiRequest,
  newCollection,
  newEnvironment,
  newId,
  nowIso,
  isSecretName,
  parseCurl,
  readCurl,
  isUnsavedRequestId,
  newQuickRequest,
  redactHistoryEntry,
  redactLiteral,
  redactSent,
  redactCollection,
  redactStoredRequest,
  restoreMaskedCollection,
  restoreMaskedProxyUrl,
  restoreMaskedRequest,
  secretMatcher,
  maskCookie,
  scrubAgentError,
  scrubDeep,
  scrubText,
  urlScrubValues,
  oauthClientBasicForms,
  withSecretsDropped,
  requestHoldsLiteralCredentials,
  collectionHoldsLiteralCredentials,
  redactUrl,
  refuseInsecureForAgent,
  hopCarriesKnownSecret,
  requestAttachesFile,
  requestSecretMaterial,
  userCookies,
  type SecretMaterial,
  requestSecretValues,
  resolveDeep,
  scrubCheckResults,
  scrubResponse,
  scrubSecrets,
  toCode,
  CODE_TARGETS,
  type ClientCertificate,
  type HostApi,
  type NetworkConfig,
  defaultNetworkConfig,
  toHistoryResponse,
  pruneHistory,
  createLineSplitter,
  createSseParser,
  MAX_STREAM_LINE_BYTES,
  type StreamItem,
  type StreamKind,
  type StreamRead,
  checkSummary,
  evaluateChecks,
  resolveTemplate,
  runOrder,
  type ApiRun,
  ImportError,
  importHar,
  importInsomnia,
  importOpenApi,
  importPostman,
  type ImportResult,
  type ApiCollection,
  type ApiRequest,
  type ApiAuth,
  type FormField,
  type OAuth2Auth,
  type JarCookie,
  type ApiResponse,
  type CapturedValue,
  type CodeBody,
  type CodeInput,
  type CodeTarget,
  type CommandContext,
  type HistoryEntry,
  type RedactUrlOptions,
  type WorkspaceApi,
} from '@quiver/core';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  COLLECTIONS,
  deleteEnvironment,
  getActiveEnvironmentId,
  getEnvironment,
  listEnvironments,
  resolveVariableMap,
  saveEnvironment,
  environmentSaveTouchesSecrets,
  variableOverwritesSecret,
  secretVariableValues,
  agentSecretValues,
  secretVariableNames,
  setActiveEnvironmentId,
  listResolvedVariables,
  setResolvedVariable,
  variableSource,
  defineVariable,
} from './env';
import { graphqlEndpoint, introspect, readSchema } from './graphql';
import { prepareRequest, sendPrepared, type HopGuard } from './http';
import { cachedOAuthToken, clearOAuthToken, getOAuthToken, oauthStatus } from './oauth';
import { jarSession, readJar, updateJar } from './cookies';
import { CERTIFICATES_DOC, certificateApproval, certificateErrorForAgent, certificateErrorsForAgent, networkConfig, presentsCertificate, readCertificates, readProxyPassword, resolveNetwork, type NetworkContext } from './network';
import { agentPath } from './paths';
import { approveAutoRun, forgetAutoRun } from '../auto-run';
import { forgetTrustedOrigin, guardsSecretOrigins, isTrustedOrigin, listTrustedOrigins, refuseUntrustedSecret, trustOrigin } from '../secret-origins';

const HISTORY_LOG = 'history';

/**
 * History written before credentials were masked still holds them in plain text, so the log is
 * tidied once when its workspace opens. Reads and appends wait for that, so nothing is lost or reordered.
 */
const historyReady = new Map<string, Promise<void>>();

/** Appends and rewrites of a workspace's history, one after another: a tidy never loses an entry appended meanwhile. */
const historyWrites = new Map<string, Promise<void>>();

function withHistory(w: WorkspaceApi, write: () => Promise<void>): Promise<void> {
  const next = (historyWrites.get(w.id) ?? Promise.resolve()).catch(() => undefined).then(write);
  historyWrites.set(w.id, next);
  return next.finally(() => {
    if (historyWrites.get(w.id) === next) historyWrites.delete(w.id);
  });
}

/** Resolves once the tidy at open and every write under way (an append, or the tidy every fifty sends) are done, so a read sees the log whole and up to date. */
async function historySettled(w: WorkspaceApi): Promise<void> {
  await historyReady.get(w.id);
  await historyWrites.get(w.id)?.catch(() => undefined);
}

/** The log is tidied after this many appends, so it never grows far past what `pruneHistory` keeps. */
const TIDY_EVERY = 50;
const appendsSinceTidy = new Map<string, number>();

/**
 * Rewrite the log when it needs it: entries from before credentials were masked get masked, and it
 * is pruned to the newest entries, responses kept on the newest of those (`pruneHistory`), so the
 * file stays quick to read and a kept body does not sit on disk for ever.
 */
async function tidyHistory(w: WorkspaceApi): Promise<void> {
  const entries = await w.store.readLog<HistoryEntry>(HISTORY_LOG, Number.MAX_SAFE_INTEGER);
  const pruned = pruneHistory(entries.map((entry) => redactHistoryEntry(entry)));
  if (!pruned.changed && JSON.stringify(pruned.entries) === JSON.stringify(entries)) return;
  // One rename puts the tidied log in place: a crash midway leaves the old log whole, and a listing meanwhile reads one or the other.
  await w.store.writeLog(HISTORY_LOG, [...pruned.entries].reverse());
}

function ws(ctx: CommandContext): WorkspaceApi {
  return ctx.workspace!;
}

async function requireRequest(w: WorkspaceApi, id: string): Promise<ApiRequest> {
  const req = await w.store.get<ApiRequest>(COLLECTIONS.requests, id);
  if (!req) throw new QuiverError('NOT_FOUND', `Request ${id} not found`);
  return req;
}

/** Collections as stored, with the defaults of fields added after older files were written. */
async function listCollections(w: WorkspaceApi): Promise<ApiCollection[]> {
  const stored = await w.store.list<ApiCollection>(COLLECTIONS.collections);
  return stored.map((c) => {
    const parsed = ApiCollectionSchema.safeParse(c);
    return parsed.success ? parsed.data : c;
  });
}

/** The request with what its collections add: inherited headers, auth and base URL (see `effectiveRequest`). */
async function withInheritance(w: WorkspaceApi, request: ApiRequest): Promise<ApiRequest> {
  return effectiveRequest(request, await listCollections(w));
}

async function resolveRequest(ctx: CommandContext, request: ApiRequest, environmentId?: string | null) {
  const vars = await resolveVariableMap(ws(ctx), ctx.host, environmentId);
  const merged = await withInheritance(ws(ctx), request);
  const resolved = resolveDeep(merged, vars);
  const probe = [resolved.url, ...resolved.headers.map((h) => (h.enabled ? h.value : '')), JSON.stringify(resolved.auth)].join('\n');
  const missing = findUnresolved(probe, vars);
  if (missing.length) {
    throw new QuiverError('UNRESOLVED_VARIABLES', `Unresolved variables: ${missing.join(', ')}`, { missing });
  }
  return { merged, resolved, vars };
}

/**
 * The secret material a request puts on the wire (`requestSecretMaterial`), from the request as given: inheritance
 * merged, variables resolved with this environment, secret variables named. Nothing has to resolve.
 */
async function secretMaterialOf(ctx: CommandContext, request: ApiRequest, environmentId?: string | null) {
  const w = ws(ctx);
  const merged = await withInheritance(w, request);
  const resolved = resolveDeep(merged, await resolveVariableMap(w, ctx.host, environmentId));
  return { resolved, material: requestSecretMaterial(merged, resolved, await secretVariableNames(w, ctx.host, environmentId)) };
}

/**
 * Whether sending this request would put a secret on the wire to an origin the user never sent one to: the request's
 * own (its secret material, the cookie jar's cookies for its URL, a client certificate for it), or its OAuth 2.0 token
 * URL when no fresh token is cached, so the token request posts the client secret. What makes an agent's send one
 * that changes data; the send checks every hop again (`sendGuard`).
 */
async function sendsSecretUntrusted(ctx: CommandContext, request: ApiRequest, environmentId?: string | null, callOptions?: z.infer<typeof RequestOptionsSchema>): Promise<boolean> {
  const w = ws(ctx);
  const { resolved, material } = await secretMaterialOf(ctx, request, environmentId);
  const url = resolved.url.trim();
  if (!(await isTrustedOrigin(w, ctx.host, url))) {
    // Only the user's cookies: ones an agent's send got are the agent's own.
    const jar = effectiveSendOptions(request.options, callOptions).cookies && userCookies(cookiesFor(await readJar(w, ctx.host), url, Date.now())).length > 0;
    if (material.any || jar || presentsCertificate(url, await readCertificates(w))) return true;
  }
  const auth = resolved.auth;
  return auth.type === 'oauth2' && !(await cachedOAuthToken(w, ctx.host, auth)) && !(await isTrustedOrigin(w, ctx.host, auth.tokenUrl));
}

/**
 * The hop guard of a send: an agent's call not let through as changing data is stopped before a hop to an untrusted
 * origin that carries a secret. The first hop does when the request carries secret material; any hop does when the
 * user's cookies or a client certificate apply to it. A redirect hop, after any hop of the chain carried secret
 * material, does only when it would still carry something secret (`hopCarriesKnownSecret`: the secret body sent again,
 * a known secret value of the send in its URL or a header, `knownValues`); otherwise it goes with the credential
 * headers stripped, as it does for the user (a CDN, a presigned storage URL). The user's own send notes the origin it
 * addressed when the request carried credentials of the user's (`SecretMaterial.credentials`: not jar cookies, a
 * client certificate or a file alone), for `trustAddressed` to trust once the response is in (never a redirect hop).
 */
function sendGuard(ctx: CommandContext, material: SecretMaterial, knownValues: () => readonly string[]) {
  let addressed: string | null = null;
  const guard: HopGuard = {
    carries: material.any,
    headers: material.headers,
    check: async (hop) => {
      const carries = hop.carriesSecrets || (!hop.first && hop.afterSecrets && hopCarriesKnownSecret(hop, { bodySecret: material.body, values: [...knownValues(), ...(hop.cookieValues ?? [])] }));
      await refuseUntrustedSecret(ctx, hop.url, carries);
      if (hop.first && material.credentials) addressed = hop.url;
    },
  };
  return { guard, trustAddressed: () => (addressed ? trustOrigin(ctx, addressed) : Promise.resolve()) };
}

/**
 * The credentials a resolved request carries and the secret variables it can use: what is masked in
 * whatever gets written down about the request, or handed back to an agent.
 */
async function knownSecrets(ctx: CommandContext, resolved: ApiRequest, environmentId?: string | null): Promise<RedactUrlOptions> {
  return {
    names: resolved.auth.type === 'apikey' && resolved.auth.in === 'query' ? [resolved.auth.key] : [],
    values: [
      ...requestSecretValues(resolved),
      ...secretFieldValues(resolved),
      ...(await secretVariableValues(ws(ctx), ctx.host, environmentId)),
      // What an agent reads is scrubbed of every environment's secrets, not only the one sent with: it can switch.
      ...(ctx.caller === 'mcp' ? await agentSecretValues(ws(ctx), ctx.host).catch(() => [] as string[]) : []),
    ],
  };
}

/** The values of a urlencoded or multipart body's text fields named like a credential (`password`, `client_secret`). */
function secretFieldValues(request: ApiRequest): string[] {
  const b = request.body;
  if (b.type !== 'urlencoded' && b.type !== 'form') return [];
  return (b.fields as FormField[]).filter((f) => f.enabled && f.kind !== 'file' && isSecretName(f.key)).map((f) => f.value.trim()).filter(Boolean);
}

/** `Set-Cookie` headers with their values masked, as the history keeps them: the name and attributes say what was set. */
function maskSetCookies(headers: [string, string][]): [string, string][] {
  return headers.map(([name, value]): [string, string] => [name, name.trim().toLowerCase() === 'set-cookie' ? maskCookie(value) : value]);
}

/**
 * A response as an agent gets it: the known secrets scrubbed from its headers, body and the cookies it set, and the
 * values of the cookies it set masked (`keepCookies` leaves them, for a secret capture, whose value the agent never reads).
 */
function scrubForAgent(response: ApiResponse, known: RedactUrlOptions, keepCookies = false): ApiResponse {
  const scrubbed = scrubResponse(response, known);
  const setCookies = response.setCookies.map((c) => scrubSecrets(c, known.values));
  if (keepCookies) return { ...scrubbed, setCookies };
  return { ...scrubbed, headers: maskSetCookies(scrubbed.headers), setCookies: setCookies.map(maskCookie) };
}

interface CaptureOutcome {
  captured: CapturedValue[];
  /** The values secret captures read, written or not: credentials to mask wherever the send is written down. */
  secrets: string[];
}

/**
 * Run a request's captures on its response and write what they read into the environment (the given
 * one, else the active one) in a single save. A capture that reads nothing, or a send without an
 * environment, is reported as failed and the send still succeeds. An existing secret stays secret. An agent's
 * captures read the response as the agent gets it, with `known` scrubbed from its headers, body and cookies, so a
 * capture never yields what the agent could not read (a secret the server echoed).
 */
async function runCaptures(ctx: CommandContext, request: ApiRequest, response: ApiResponse, environmentId: string | null | undefined, known: RedactUrlOptions): Promise<CaptureOutcome | undefined> {
  const captures = (request.capture ?? []).filter((c) => c.enabled && c.variable.trim());
  if (!captures.length) return undefined;
  const w = ws(ctx);
  const envId = environmentId === undefined ? await getActiveEnvironmentId(w) : environmentId;
  // Masked: the save keeps the secrets the captures do not change.
  const env = envId ? await getEnvironment(w, ctx.host, envId, true) : undefined;
  // An agent's send reads the response it is shown: unscrubbed, a capture into a plain variable would hand it a
  // secret the server echoed, to read back and send anywhere.
  // A secret capture reads the cookies as set: what it reads goes into a stored secret, which the agent sees masked.
  const source = ctx.caller === 'mcp' ? scrubForAgent(response, known) : response;
  const secretSource = ctx.caller === 'mcp' ? scrubForAgent(response, known, true) : response;
  const results: CapturedValue[] = captures.map((capture) => {
    const variable = capture.variable.trim();
    // Marked secret, named like a credential, or already secret in the environment: never in the committed file.
    const secret = captureIsSecret(capture, env?.variables);
    const read = extractCapture(capture, secret ? secretSource : source);
    return read.ok ? { variable, value: read.value, ok: true, secret } : { variable, value: null, ok: false, error: read.error, secret };
  });
  const secretsRead = results.filter((r) => r.ok && r.secret && r.value !== null).map((r) => r.value as string);
  const done = (captured: CapturedValue[]): CaptureOutcome => ({ captured, secrets: secretsRead });
  const fail = (error: string) => done(results.map((r) => (r.ok ? { ...r, value: null, ok: false, error } : r)));
  if (!env) return fail('No environment is active, so there is nowhere to write it');
  // The gate on the send looked before the request went out; the request, the active environment or the stored
  // secrets may have changed since. An agent's call that was not let through as changing data never replaces a secret.
  if (ctx.caller === 'mcp' && !ctx.mutatingAuthorized) {
    for (const [i, r] of results.entries()) {
      if (r.ok && (await variableOverwritesSecret(w, r.variable, env.id))) {
        results[i] = { ...r, value: null, ok: false, error: 'It would replace a secret stored on this machine, which agents need the permission to change data for; the stored value was kept' };
      }
    }
  }
  let variables = env.variables;
  for (const r of results) {
    if (r.ok && r.value !== null) variables = defineVariableIn(variables, r.variable, r.value, newId(), r.secret);
  }
  if (variables === env.variables) return done(results);
  try {
    await saveEnvironment(w, ctx.host, { ...env, variables }, true);
  } catch (err) {
    return fail(`The environment could not be saved: ${(err as Error).message}`);
  }
  return done(results);
}

/**
 * Whether the captures of these requests would overwrite a secret stored on this machine in the
 * environment they write to (the given one, else the active one; none with `null`): what an agent
 * needs mutations for. A capture into a plain or new variable is not.
 */
async function capturesOverwriteSecret(w: WorkspaceApi, requests: Pick<ApiRequest, 'capture'>[], environmentId?: string | null): Promise<boolean> {
  if (environmentId === null) return false;
  for (const request of requests) {
    for (const capture of request.capture ?? []) {
      const variable = capture.variable.trim();
      if (capture.enabled && variable && (await variableOverwritesSecret(w, variable, environmentId))) return true;
    }
  }
  return false;
}

/**
 * An OAuth 2.0 request with its token in place: a bearer (or the header prefix the auth sets). The UI
 * signs in when it has to; agents get a cached, refreshed or client credentials token only. The token
 * URL is reached as the request is: through `network` and with the request's TLS choice. With
 * `optional` (an export) only a fresh cached token is used and nothing is sent to the token URL: a
 * request without one goes without auth, so a copy never posts the client secret anywhere.
 */
async function applyOAuth(ctx: CommandContext, request: ApiRequest, mode: 'send' | 'optional', network?: NetworkContext, insecure = effectiveSendOptions(request.options).insecure): Promise<ApiRequest> {
  if (request.auth.type !== 'oauth2') return request;
  const auth = request.auth;
  let accessToken: string;
  if (mode === 'optional') {
    const cached = await cachedOAuthToken(ws(ctx), ctx.host, auth);
    if (!cached) return { ...request, auth: { type: 'none' } };
    accessToken = cached.accessToken;
  } else {
    // `insecure` is the send's own, per-call options included: the token request is trusted as the request is.
    accessToken = (await tokenFor(ctx, auth, { insecure, network })).token.accessToken;
  }
  const prefix = auth.headerPrefix?.trim() || 'Bearer';
  return {
    ...request,
    auth: prefix.toLowerCase() === 'bearer' ? { type: 'bearer', token: accessToken } : { type: 'apikey', key: 'Authorization', value: `${prefix} ${accessToken}`, in: 'header' },
  };
}

/**
 * A token for an OAuth 2.0 auth (`getOAuthToken`): an agent's call not let through as changing data never posts to a
 * token URL the user never sent a secret to, and the user's own token request trusts its token URL.
 */
async function tokenFor(ctx: CommandContext, auth: OAuth2Auth, options: { insecure: boolean; network?: NetworkContext; force?: boolean }) {
  const result = await getOAuthToken(ws(ctx), ctx.host, auth, {
    interactive: ctx.caller === 'ui',
    ...options,
    beforePost: (url) => refuseUntrustedSecret(ctx, url, true, 'the OAuth 2.0 client secret or refresh token'),
  });
  if (result.source !== 'cache') await trustOrigin(ctx, auth.tokenUrl);
  return result;
}

/**
 * Secrets are masked for agents everywhere, so an error that names the URL it failed on must not carry
 * them either, nor the hops of a redirect loop (each a URL Quiver sent, like `sent`, so a secret the
 * request resolved to can be in any of them).
 */
function errorForAgent(err: unknown, secrets: RedactUrlOptions): unknown {
  // A certificate file that cannot be read is named by its base name only, without the path or the error code.
  err = certificateErrorForAgent(err);
  // A plain Error (a failed fetch, a parser's) quotes URLs and values just the same.
  if (!(err instanceof QuiverError)) return scrubAgentError(err, secrets.values ?? []);
  const details = err.details && typeof err.details === 'object' ? (err.details as { url?: unknown; redirects?: unknown }) : null;
  const masked = details && {
    ...details,
    ...(typeof details.url === 'string' ? { url: redactUrl(details.url, secrets) } : {}),
    ...(Array.isArray(details.redirects) ? { redirects: details.redirects.map((hop) => (typeof hop === 'string' ? redactUrl(hop, secrets) : hop)) } : {}),
  };
  const kept = masked ?? err.details;
  // Anything else the details quote (a body, the output of a server) is scrubbed the same way.
  return new QuiverError(err.code, scrubText(err.message, secrets.values), kept === undefined ? undefined : scrubDeep(kept, secrets.values));
}

/**
 * What an agent's error from a send (or an introspection) is scrubbed with when it came before the send's own
 * try/catch (the OAuth 2.0 token request, a variable that would not resolve): the request's credentials as resolved,
 * its OAuth client secret and token URL credentials, and the secret variables.
 */
async function sendErrorSecrets(ctx: CommandContext, request: () => Promise<ApiRequest>, environmentId?: string | null): Promise<string[]> {
  const out = await agentSecretValues(ws(ctx), ctx.host).catch(() => [] as string[]);
  try {
    const { resolved } = await resolveRequest(ctx, await request(), environmentId);
    out.push(...requestSecretValues(resolved), ...secretFieldValues(resolved));
    if (resolved.auth.type === 'oauth2') out.push(...urlScrubValues(resolved.auth.tokenUrl), ...(resolved.auth.authUrl ? urlScrubValues(resolved.auth.authUrl) : []));
  } catch {
    // A request that cannot be read or resolved: the secret variables and the URL credentials still go.
  }
  return out;
}

// ---------- requests ----------

const requestList = defineCommand({
  id: 'api.request.list',
  title: 'List API requests',
  description: 'Lists saved HTTP requests in the workspace, with their collection ids.',
  scope: 'workspace',
  input: z.object({ collectionId: z.string().nullable().optional() }),
  handler: async ({ collectionId }, ctx) => {
    const all = await ws(ctx).store.list<ApiRequest>(COLLECTIONS.requests);
    const filtered = collectionId === undefined ? all : all.filter((r) => (r.collectionId ?? null) === collectionId);
    return filtered.sort((a, b) => a.name.localeCompare(b.name));
  },
  redact: (requests) => requests.map(redactStoredRequest),
});

const requestGet = defineCommand({
  id: 'api.request.get',
  title: 'Get API request',
  description:
    'Returns one saved request by id. With `effective: true` it also returns `effective`: the request as it will be sent, with the headers, auth and base URL its collections add and `inherit` auth resolved, before variables (credentials typed into it are masked for agents).',
  scope: 'workspace',
  input: z.object({ id: z.string(), effective: z.boolean().optional() }),
  handler: async ({ id, effective }, ctx) => {
    const request = await requireRequest(ws(ctx), id);
    if (!effective) return request;
    return { ...request, effective: await withInheritance(ws(ctx), request) };
  },
  redact: (result) => ('effective' in result ? { ...redactStoredRequest(result), effective: redactStoredRequest(result.effective) } : redactStoredRequest(result)),
});

const requestCreate = defineCommand({
  id: 'api.request.create',
  title: 'New API request',
  description: 'Creates and saves a new request.',
  scope: 'workspace',
  input: z.object({
    name: z.string().optional(),
    method: ApiRequestSchema.shape.method.optional(),
    url: z.string().optional(),
    collectionId: z.string().nullable().optional(),
    body: RequestBodySchema.optional().describe('Initial body, e.g. { type: "graphql", query: "", variables: "" }'),
  }),
  handler: async (input, ctx) => {
    const req = newApiRequest({
      name: input.name ?? 'New request',
      method: input.method ?? 'GET',
      url: input.url ?? '',
      collectionId: input.collectionId ?? null,
      body: input.body ?? { type: 'none' },
      // Inside a collection a new request takes the collection's auth until it sets its own.
      auth: input.collectionId ? { type: 'inherit' } : { type: 'none' },
    });
    return ws(ctx).store.put(COLLECTIONS.requests, req);
  },
  redact: redactStoredRequest,
});

const requestSave = defineCommand({
  id: 'api.request.save',
  title: 'Save API request',
  description:
    'Saves a full request definition (creates or replaces by id). For agents, the credentials shown masked (••••••••) keep their stored values only while the request still points where it did: the same `url` (exactly as shown), the same `collectionId` and the same kind of auth (an API key name and place, the OAuth 2.0 token and authorize URLs); then each mask left in the same slot (the same header, parameter or field row and key, not newly enabled; the same auth field) gets its value back. If any of those changed, nothing is restored: the masks are saved as written (`secretsDropped` in the answer names the fields whose stored secret they replaced, for the user to enter again), those credentials are gone from the request and the user has to enter them again.',
  scope: 'workspace',
  input: z.object({ request: ApiRequestSchema }),
  handler: async ({ request: given }, ctx) => {
    // What an agent read had its credentials masked: saving it back keeps the stored ones.
    const stored = ctx.caller === 'mcp' ? await ws(ctx).store.get<ApiRequest>(COLLECTIONS.requests, given.id) : undefined;
    const request = ctx.caller === 'mcp' ? restoreMaskedRequest(stored, given) : given;
    // Not for an agent to leave behind for the user's next Send either.
    refuseInsecureForAgent(ctx.caller, request.options?.insecure);
    // Those prefixes mark a request that lives only in a tab (its sends tied to no saved request), so no new saved request may take one.
    if (isUnsavedRequestId(request.id) && !(await ws(ctx).store.get<ApiRequest>(COLLECTIONS.requests, request.id))) {
      throw new QuiverError('INVALID_INPUT', `A new request's id may not start with "quick-" or "history-"; leave those to unsaved tabs`);
    }
    const saved = await ws(ctx).store.put(COLLECTIONS.requests, { ...request, updatedAt: nowIso() });
    // The stored credentials a save that restored nothing replaced with masks, named for the agent to pass on to the user.
    return stored ? withSecretsDropped(saved, stored, request) : saved;
  },
  redact: redactStoredRequest,
});

const requestDuplicate = defineCommand({
  id: 'api.request.duplicate',
  title: 'Duplicate API request',
  description: 'Copies a saved request.',
  scope: 'workspace',
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const src = await requireRequest(ws(ctx), id);
    const ts = nowIso();
    return ws(ctx).store.put(COLLECTIONS.requests, { ...src, id: newId(), name: `${src.name} copy`, createdAt: ts, updatedAt: ts });
  },
  redact: redactStoredRequest,
});

const requestMove = defineCommand({
  id: 'api.request.move',
  title: 'Move API request',
  description:
    'Moves a request into a collection (null for the root). For agents, moving a request that holds credentials typed into it (not {{variables}}) to another collection, whose base URL it then goes to, needs the permission to change data.',
  scope: 'workspace',
  input: z.object({ id: z.string(), collectionId: z.string().nullable() }),
  // Its literal credentials would go wherever the new collection's base URL points.
  mutating: async ({ id, collectionId }, ctx) => {
    try {
      const req = await requireRequest(ws(ctx), id);
      return (req.collectionId ?? null) !== collectionId && requestHoldsLiteralCredentials(req);
    } catch {
      return true;
    }
  },
  handler: async ({ id, collectionId }, ctx) => {
    const req = await requireRequest(ws(ctx), id);
    return ws(ctx).store.put(COLLECTIONS.requests, { ...req, collectionId, updatedAt: nowIso() });
  },
  redact: redactStoredRequest,
});

const requestDelete = defineCommand({
  id: 'api.request.delete',
  title: 'Delete API request',
  description: 'Deletes a saved request.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => ({ deleted: await ws(ctx).store.remove(COLLECTIONS.requests, id) }),
});

/** An inline request needs no identity: one without an id is a quick request, sent and kept in the history but tied to no saved request. */
const InlineRequestSchema = ApiRequestSchema.extend({
  id: z.string().optional(),
  name: z.string().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

const SendInput = z.object({
  requestId: z.string().optional().describe('A saved request'),
  request: InlineRequestSchema.optional().describe('A request given inline, not saved; only method and url are needed. Sent without an id, it is a quick request: in the history with no requestId.'),
  curl: z
    .string()
    .min(4)
    .optional()
    .describe(
      "A curl command (bash, cmd.exe or PowerShell quoting, detected) to send as it is, without saving it, like running curl but with the variables, cookie jar, proxy, certificates and history of Quiver. -k, -L (curl follows no redirects without it) and --max-time apply; options that decide where the request goes or who sends it (--resolve, --connect-to, --unix-socket, -x/--proxy, --cert/--key, --cacert, --digest and the like) are refused, since Quiver's own proxy and certificate settings decide those; output and other curl-only options are ignored.",
    ),
  environmentId: z.string().nullable().optional(),
  options: RequestOptionsSchema.optional().describe('Overrides for this send only: timeoutMs, followRedirects, insecure, maxBodyBytes'),
  /** Record the call in workspace history. Defaults to true. */
  record: z.boolean().optional(),
  sendId: z.string().min(1).max(100).optional().describe('Any id of your choosing; api.request.cancel with the same id stops this send'),
  stream: z.boolean().optional().describe('Read the body as a live stream of lines (NDJSON); an event stream streams without it. Shorthand for options.stream.'),
  dialect: z.enum(['auto', 'posix', 'cmd', 'powershell']).optional().describe('With curl: the shell the command was written for; auto (the default) detects it.'),
});

/** The saved request an inline request stands for: its id, unless it is an unsaved tab's (a saved one from before the prefixes were reserved still counts). */
async function savedRequestId(w: WorkspaceApi, id: string): Promise<string | null> {
  if (!id) return null;
  if (!isUnsavedRequestId(id)) return id;
  return (await w.store.get<ApiRequest>(COLLECTIONS.requests, id)) ? id : null;
}

/** The request a send names: a saved one by id, one given inline (a quick request when it has no id), or a curl command read as one. */
async function requestToSend(w: WorkspaceApi, input: Pick<z.infer<typeof SendInput>, 'requestId' | 'request' | 'curl' | 'dialect'>): Promise<ApiRequest> {
  if (input.curl !== undefined) {
    if (input.request || input.requestId) throw new QuiverError('INVALID_INPUT', 'Provide curl alone, without requestId or request');
    let reading;
    try {
      reading = readCurl(input.curl, { dialect: input.dialect });
    } catch (err) {
      throw new QuiverError('INVALID_INPUT', (err as Error).message);
    }
    if (reading.routing.length) {
      throw new QuiverError(
        'INVALID_INPUT',
        `The curl command uses ${reading.routing.join(', ')}, which decide${reading.routing.length === 1 ? 's' : ''} where the request goes or who sends it; a send through Quiver goes where its URL says, with Quiver's own proxy and client certificate settings. Remove ${reading.routing.length === 1 ? 'it' : 'them'} to send it.`,
      );
    }
    // Named after the command (POST /users), like an imported one; -k, -L and --max-time become its options.
    const options = Object.keys(reading.options).length ? { options: reading.options } : {};
    return { ...reading.request, ...options, id: newQuickRequest().id };
  }
  if (input.request) {
    const { id, name, createdAt, updatedAt, ...rest } = input.request;
    const quick = newQuickRequest();
    return { ...quick, ...rest, id: id || quick.id, name: name ?? quick.name, createdAt: createdAt ?? quick.createdAt, updatedAt: updatedAt ?? quick.updatedAt };
  }
  if (input.requestId) return requireRequest(w, input.requestId);
  throw new QuiverError('INVALID_INPUT', 'Provide requestId, request or curl');
}

/**
 * Refuses an agent's send that would accept invalid certificates: `insecure` in the call's options, in an inline
 * request's or a curl command's (-k), or in a saved request's stored options. A send that cannot be read is left to
 * the handler to refuse.
 */
async function refuseInsecureSend(ctx: CommandContext, input: Pick<z.infer<typeof SendInput>, 'requestId' | 'request' | 'curl' | 'dialect' | 'options'>): Promise<void> {
  if (ctx.caller !== 'mcp') return;
  let request: ApiRequest;
  try {
    request = await requestToSend(ws(ctx), input);
  } catch {
    return;
  }
  refuseInsecureForAgent(ctx.caller, effectiveSendOptions(request.options, input.options).insecure);
}

/**
 * Send a request: resolve, apply OAuth, send through the cookie jar, run captures and checks, and
 * record it in the history. `signal` stops it from outside (a run being cancelled); `recorded` gets
 * the history entry as written, credentials masked, whether or not the send succeeded.
 */
/**
 * `streams` false reads every body whole (a collection run waits for an event stream to end, or times out).
 */
async function sendRequest(ctx: CommandContext, input: z.infer<typeof SendInput>, signal?: AbortSignal, recorded?: (entry: HistoryEntry, secretValues: string[]) => void, streams = true): Promise<ApiResponse> {
  const w = ws(ctx);
  const request = await requestToSend(w, input);
  const options = effectiveSendOptions(request.options, { ...input.options, ...(input.stream !== undefined ? { stream: input.stream } : {}) });
  // Checked again at the moment of sending: the saved request may have changed since the call was let through.
  refuseInsecureForAgent(ctx.caller, options.insecure);
  // A file is the user's: an agent's call not let through as changing data never attaches one (a saved request, a run's).
  if (guardsSecretOrigins(ctx) && requestAttachesFile(request)) {
    throw new QuiverError('MUTATION_BLOCKED', 'This request attaches a file, which agents need the permission to change data for. The user can allow it in Settings > MCP.', { reason: 'file' });
  }
  const { merged, resolved, vars } = await resolveRequest(ctx, request, input.environmentId);
  const material = requestSecretMaterial(merged, resolved, await secretVariableNames(w, ctx.host, input.environmentId));
  // The proxy and client certificates, read once for the token request and every hop of the send.
  const network = await resolveNetwork(ctx.host, w, { forAgent: ctx.caller === 'mcp' });
  const sendable = await applyOAuth(ctx, resolved, 'send', network, options.insecure);
  const prepared = await prepareRequest(sendable, { baseDir: w.path, agent: ctx.caller === 'mcp' });
  // Known before sending, so a failed send is recorded just as carefully; an OAuth token too.
  const secrets = await knownSecrets(ctx, resolved, input.environmentId);
  secrets.values = [...(secrets.values ?? []), ...requestSecretValues(sendable)];
  // A redirect hop is looked through for the values the send scrubs, before captures add theirs.
  const sendValues = [...secrets.values];
  const { guard, trustAddressed } = sendGuard(ctx, material, () => sendValues);
  const forAgent = ctx.caller === 'mcp';

  const entry: HistoryEntry = {
    id: newId(),
    at: nowIso(),
    // A request that lives only in a tab (a quick request, a history entry opened again) is tied to no saved request, so Compare and a listing by requestId leave it out.
    requestId: input.requestId ?? ((await savedRequestId(w, request.id)) || null),
    method: prepared.method,
    url: prepared.url,
    status: null,
    durationMs: null,
    error: null,
    request,
  };
  /** The values of the jar's cookies the send carried, once it has a jar. */
  let jarValues: string[] | undefined;
  const key = input.sendId ? inflightKey(w, input.sendId) : null;
  if (key && inflight.has(key)) throw new QuiverError('INVALID_INPUT', `A send with id ${input.sendId} is already running`);
  const controller = new AbortController();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', () => controller.abort(), { once: true });
  if (key) inflight.set(key, controller);
  try {
    // The cookie jar, unless the request or the call turns it off: cookies go out on every hop and answers' cookies are kept.
    // What an agent's send stores is marked as the agent's: it never counts as the user's secret (`userCookies`).
    const jar = options.cookies ? jarSession(await readJar(w, ctx.host), { byAgent: forAgent }) : null;
    jarValues = jar?.sentValues;
    // A big download says how far it got (to the UI, which gives a sendId); a streamed body is handed to the stream registry.
    let streamId: string | undefined;
    const progress = input.sendId ? throttled(() => ctx.host.emit('api.changed', { workspaceId: w.id, reason: 'progress', sendId: input.sendId, received })) : null;
    let received = 0;
    const response = await sendPrepared(prepared, options, controller.signal, jar?.hooks, {
      onProgress: progress
        ? (bytes) => {
            received = bytes;
            progress.call();
          }
        : undefined,
      onStream: streams ? (kind, chunks) => (streamId = startStream(ctx, w.id, kind, chunks, controller, () => [...(secrets.values ?? []), ...(jar?.sentValues ?? [])])) : undefined,
    }, network, guard);
    await trustAddressed();
    if (jar) {
      response.cookieJar = jar.report;
      // Applied to the jar as it is now, not the one read before the send: a send that finished meanwhile keeps its cookies.
      if (jar.changed()) await updateJar(w, ctx.host, (current) => jar.apply(current));
    }
    entry.status = response.status;
    entry.durationMs = Math.round(response.timings.total);
    // Each hop's URL is one Quiver sent, so it can carry a secret the request resolved to, like `sent`; its headers are scrubbed like the response's.
    // An agent never reads the values of the jar's cookies the send carried, wherever the server echoes them.
    const forAgentSecrets = (): RedactUrlOptions => ({ ...secrets, values: [...(secrets.values ?? []), ...(jar?.sentValues ?? [])] });
    const hopsForAgent = (known: RedactUrlOptions) =>
      response.redirects.map((hop) => ({ ...hop, url: redactUrl(hop.url, known), location: redactUrl(hop.location, known), headers: maskSetCookies(scrubResponse({ headers: hop.headers, body: '', bodyEncoding: 'utf8' as const }, known).headers) }));
    if (streamId) {
      // Captures and checks read a whole body; a stream has none yet.
      response.streamId = streamId;
      if (!forAgent) return response;
      const known = forAgentSecrets();
      return { ...scrubForAgent(response, known), url: redactUrl(response.url, known), redirects: hopsForAgent(known), sent: redactSent(response.sent, known) };
    }
    const captures = await runCaptures(ctx, request, response, input.environmentId, forAgent ? forAgentSecrets() : secrets);
    if (captures) {
      response.captured = captures.captured;
      // What a secret capture read is a credential now: masked wherever this send is written down or handed to an agent.
      secrets.values = [...(secrets.values ?? []), ...captures.secrets];
    }
    // Checks read the response as the server sent it; their expected values resolve with the variables the request was sent with.
    const checks = evaluateChecks(request.checks, response, (text) => resolveTemplate(text, vars));
    if (checks.length) {
      response.checks = checks;
      entry.checks = checkSummary(checks);
    }
    // The response goes into the history too, small ones and unless the workspace turned it off, to open or compare later.
    if (await w.getState<boolean>(KEEP_RESPONSES, true)) entry.response = toHistoryResponse(response, [...(secrets.values ?? []), ...(jar?.sentValues ?? [])]);
    if (!forAgent) return response;
    // An agent gets the response with the known secrets scrubbed from its headers and body (a secret capture's value among them), as the history keeps it.
    const maskedCaptures = response.captured?.map((c) => (c.secret && c.value !== null ? { ...c, value: REDACTED } : c));
    // What a check read quotes the response, so a check on a token's JSON path would hand the agent the token.
    const known = forAgentSecrets();
    const maskedChecks = response.checks ? scrubCheckResults(response.checks, known.values ?? []) : undefined;
    return { ...scrubForAgent(response, known), url: redactUrl(response.url, known), redirects: hopsForAgent(known), sent: redactSent(response.sent, known), ...(maskedCaptures ? { captured: maskedCaptures } : {}), ...(maskedChecks ? { checks: maskedChecks } : {}) };
  } catch (err) {
    entry.error = err instanceof Error ? err.message : String(err);
    throw forAgent ? errorForAgent(err, { ...secrets, values: [...(secrets.values ?? []), ...(jarValues ?? [])] }) : err;
  } finally {
    if (key) inflight.delete(key);
    // The log is a plain file: credentials typed into the request, and secrets the URL resolved to, are masked before they reach it.
    // The values of the jar's cookies the send carried are masked in it too, wherever the server echoed them.
    const recordKnown: RedactUrlOptions = { ...secrets, values: [...(secrets.values ?? []), ...(jarValues ?? [])] };
    const masked = redactHistoryEntry(entry, recordKnown);
    // A run keeps more than the entry (check results); it gets the secrets to mask them the same way.
    recorded?.(masked, recordKnown.values ?? []);
    if (input.record !== false) {
      await historyReady.get(w.id);
      await withHistory(w, async () => {
        await w.store.appendLog(HISTORY_LOG, masked);
        const appends = (appendsSinceTidy.get(w.id) ?? 0) + 1;
        appendsSinceTidy.set(w.id, appends % TIDY_EVERY);
        if (appends % TIDY_EVERY === 0) await tidyHistory(w);
      });
      ctx.host.emit('store.changed', { workspaceId: w.id, collection: HISTORY_LOG });
    }
  }
}

const requestSend = defineCommand({
  id: 'api.request.send',
  title: 'Send API request',
  description:
    'Sends an HTTP request and returns status, headers, body and timings. Pass a saved requestId, an inline request (only method and url are needed) or a curl command (`curl`): an inline request without an id, or a curl command, is a quick request, sent like any other and kept in the history (with no requestId) but never saved. A request\'s `capture` entries write values from the response (a JSON path into the body, a header, a cookie, the status) into the environment; `captured` reports each, secret ones masked for agents; an agent\'s captures read the response as the agent gets it (known secrets scrubbed), so they never yield a secret it could not read. Variables like {{baseUrl}} resolve from global variables and the active (or given) environment. A request\'s `checks` (assertions on the status, a header, the body, a JSON path, the time or the size) are run on the response and reported in `checks`. Send options are the defaults, then the request\'s own `options`, then the `options` given here. Pass a `sendId` to be able to stop the send with api.request.cancel. For agents, the credentials and secret variables in `sent` (what went on the wire) are masked, and the same secrets (what a secret capture read among them) are scrubbed from the response\'s headers and body. A capture that would overwrite a secret stored on this machine needs mutations enabled. Agents are always refused a send that accepts invalid certificates (`insecure` in the options, the request\'s own options or a curl -k), a saved request with it among them. A send that would carry a secret (a secret variable, stored or inherited auth, an OAuth token, cookie-jar cookies, a client certificate, a file) to an origin the user never sent one to from Quiver on this machine (see api.origins.list) needs mutations enabled. A redirect to an origin that is not trusted, after the send carried a secret, goes on with the credential headers stripped unless it would still carry one (the secret or file body sent again by a 307 or 308, a known secret in its URL or a header, the user\'s cookies or a client certificate for it): then it is refused as it goes out (MUTATION_BLOCKED, details.reason secret-origin). A request that attaches a file (inline, curl, saved, or in a run) always needs mutations enabled.',
  scope: 'workspace',
  // The request the handler sends: a curl command has no captures, an inline request comes before a saved one.
  mutating: async (input, ctx) => {
    try {
      const w = ws(ctx);
      // Nothing to send (no such request, a curl command that cannot be read): the handler refuses it.
      const request = await requestToSend(w, input).catch(() => null);
      if (!request) return false;
      // A request that attaches a file sends a file of the user's, wherever it goes: an agent's own or a saved one.
      if (requestAttachesFile(request)) return true;
      if (input.curl === undefined && (await capturesOverwriteSecret(w, [request], input.environmentId))) return true;
      return await sendsSecretUntrusted(ctx, request, input.environmentId, input.options);
    } catch {
      return true;
    }
  },
  // Refused before the user is asked: an approval for a send that can never go out would mislead.
  beforeApproval: (input, ctx) => refuseInsecureSend(ctx, input),
  input: SendInput,
  handler: (input, ctx) => sendRequest(ctx, input),
  // The OAuth 2.0 token request (and the resolving) runs before the send's own try/catch: its error is scrubbed here.
  scrubError: async (err, input, ctx) => errorForAgent(err, { values: await sendErrorSecrets(ctx, () => requestToSend(ws(ctx), input), input.environmentId) }),
});

/** Sends that were given a sendId, by workspace and id, so api.request.cancel can stop them. */
const inflight = new Map<string, AbortController>();

function inflightKey(w: WorkspaceApi, sendId: string): string {
  return `${w.id}\u0000${sendId}`;
}

const requestCancel = defineCommand({
  id: 'api.request.cancel',
  title: 'Cancel API request',
  description:
    'Stops a running api.request.send that was given this sendId. The send fails with REQUEST_CANCELLED and its history entry says Cancelled. Returns whether a running send was found.',
  scope: 'workspace',
  input: z.object({ sendId: z.string().min(1).max(100) }),
  handler: async ({ sendId }, ctx) => {
    const controller = inflight.get(inflightKey(ws(ctx), sendId));
    controller?.abort();
    return { cancelled: Boolean(controller) };
  },
});

/**
 * Where api.response.save writes. For an agent the real path `agentPath` gives back (links followed, so a junction or a
 * dangling link inside the project cannot lead the write out of it; `.git` and `.quiver` refused, and a link as the
 * file itself); for the user, the path as given.
 */
async function responseTarget(ctx: CommandContext, target: string): Promise<string> {
  const w = ws(ctx);
  if (ctx.caller !== 'mcp') return path.isAbsolute(target) ? path.normalize(target) : path.resolve(w.path, target);
  const placed = await agentPath(w.path, target, { writing: true });
  if (placed.refused !== undefined) throw new QuiverError('INVALID_INPUT', `Agents may only save inside the project folder: ${placed.refused}`);
  return placed.abs;
}

const responseSave = defineCommand({
  id: 'api.response.save',
  title: 'Save response body',
  description:
    'Writes a response body to a file: a utf8 body as text, a base64 body (binary responses) as its bytes. `path` is relative to the workspace or absolute; agents may only write inside the workspace folder. Missing folders are created and an existing file is replaced.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ path: z.string().min(1), body: z.string(), bodyEncoding: z.enum(['utf8', 'base64']).default('utf8') }),
  // Refused before the user is asked: a path the handler refuses anyway is no question to put to them.
  beforeApproval: async ({ path: target }, ctx) => {
    await responseTarget(ctx, target);
  },
  handler: async ({ path: target, body, bodyEncoding }, ctx) => {
    const abs = await responseTarget(ctx, target);
    const data = Buffer.from(body, bodyEncoding === 'base64' ? 'base64' : 'utf8');
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, data);
    return { path: abs, bytes: data.length };
  },
});

// ---------- OAuth 2.0 ----------

const OAuthRefInput = z.object({
  requestId: z.string().optional().describe('A saved request whose auth (its own or inherited) is OAuth 2.0'),
  collectionId: z.string().optional().describe('A collection whose auth (its own or inherited) is OAuth 2.0'),
  auth: OAuth2AuthSchema.optional().describe('An OAuth 2.0 auth given directly'),
  environmentId: z.string().nullable().optional(),
});

/** The OAuth 2.0 auth a request, a collection or the input names, with variables resolved, and whether the request accepts invalid certificates. */
async function oauthFor(ctx: CommandContext, input: z.infer<typeof OAuthRefInput>): Promise<{ auth: OAuth2Auth; insecure: boolean }> {
  const w = ws(ctx);
  let auth: ApiAuth | undefined = input.auth;
  let insecure = false;
  if (!auth && input.requestId) {
    const request = await requireRequest(w, input.requestId);
    auth = (await withInheritance(w, request)).auth;
    insecure = effectiveSendOptions(request.options).insecure;
  }
  if (!auth && input.collectionId) {
    const collections = await listCollections(w);
    const col = collections.find((c) => c.id === input.collectionId);
    if (!col) throw new QuiverError('NOT_FOUND', `Collection ${input.collectionId} not found`);
    auth = resolveAuth(col.auth, collections, col.parentId);
  }
  if (!auth) throw new QuiverError('INVALID_INPUT', 'Provide requestId, collectionId or auth');
  if (auth.type !== 'oauth2') throw new QuiverError('INVALID_INPUT', `That auth is ${auth.type}, not OAuth 2.0`);
  const vars = await resolveVariableMap(w, ctx.host, input.environmentId);
  const resolved = resolveDeep(auth, vars);
  const missing = findUnresolved(JSON.stringify(resolved), vars);
  if (missing.length) throw new QuiverError('UNRESOLVED_VARIABLES', `Unresolved variables: ${missing.join(', ')}`, { missing });
  return { auth: resolved, insecure };
}

const oauthToken = defineCommand({
  id: 'api.oauth2.token',
  title: 'Get an OAuth 2.0 token',
  description:
    'Gets the token an OAuth 2.0 auth uses (a request\'s, a collection\'s or one given): the cached one while fresh, else a refresh, else a new one by client credentials. The authorization code grant needs a sign-in in the Quiver window, which agents cannot do: they get SIGN_IN_REQUIRED unless a token is cached or can be refreshed. The token is masked for agents. `force` skips the cache. Asking a token URL the user never sent a secret to from Quiver on this machine needs mutations enabled.',
  scope: 'workspace',
  // The token request posts the client secret (or a refresh token): to a token URL the user never sent one to, it changes data.
  mutating: async (input, ctx) => {
    try {
      // An auth that cannot be found or resolved: the handler refuses it.
      const found = await oauthFor(ctx, input).catch(() => null);
      if (!found) return false;
      if (!input.force && (await cachedOAuthToken(ws(ctx), ctx.host, found.auth))) return false;
      return !(await isTrustedOrigin(ws(ctx), ctx.host, found.auth.tokenUrl));
    } catch {
      return true;
    }
  },
  beforeApproval: async (input, ctx) => refuseInsecureForAgent(ctx.caller, (await oauthFor(ctx, input).catch(() => null))?.insecure),
  // The token URL an error names, and the server's answer it quotes, may hold the client secret or a secret variable.
  scrubError: async (err, input, ctx) => {
    const found = await oauthFor(ctx, input).catch(() => null);
    const values = [...(found ? [found.auth.clientSecret, ...oauthClientBasicForms(found.auth.clientId, found.auth.clientSecret), ...urlScrubValues(found.auth.tokenUrl)] : []), ...(await agentSecretValues(ws(ctx), ctx.host))];
    // A token request the user's own call started may be the one this call waited on: its certificate error is the user's text.
    return scrubAgentError(certificateErrorForAgent(err), values);
  },
  input: OAuthRefInput.extend({ force: z.boolean().optional() }),
  handler: async (input, ctx) => {
    const { auth, insecure } = await oauthFor(ctx, input);
    // A saved request that accepts invalid certificates reaches its token URL that way too: never for an agent.
    refuseInsecureForAgent(ctx.caller, insecure);
    const { token, source } = await tokenFor(ctx, auth, { force: input.force, insecure, network: await resolveNetwork(ctx.host, ws(ctx), { forAgent: ctx.caller === 'mcp' }) });
    return {
      source,
      tokenType: token.tokenType,
      expiresAt: token.expiresAt,
      scope: token.scope ?? null,
      refreshable: Boolean(token.refreshToken),
      token: ctx.caller === 'mcp' ? REDACTED : token.accessToken,
    };
  },
});

const oauthStatusCommand = defineCommand({
  id: 'api.oauth2.status',
  title: 'OAuth 2.0 token status',
  description: 'Whether a token is cached for an OAuth 2.0 auth, when it expires and whether it can be refreshed, without asking the server.',
  scope: 'workspace',
  input: OAuthRefInput,
  handler: async (input, ctx) => oauthStatus(ws(ctx), ctx.host, (await oauthFor(ctx, input)).auth),
  // An auth that will not resolve names what it could not read: the client secret and token URL credentials are scrubbed.
  scrubError: async (err, input, ctx) => {
    const found = await oauthFor(ctx, input).catch(() => null);
    const values = [...(found ? [found.auth.clientSecret, ...oauthClientBasicForms(found.auth.clientId, found.auth.clientSecret), ...urlScrubValues(found.auth.tokenUrl)] : []), ...(await agentSecretValues(ws(ctx), ctx.host))];
    return scrubAgentError(err, values);
  },
});

const oauthClear = defineCommand({
  id: 'api.oauth2.clear',
  title: 'Forget an OAuth 2.0 token',
  description: 'Forgets the cached token of an OAuth 2.0 auth and the session of its sign-in window, so the next token is got again.',
  scope: 'workspace',
  // Deletes a credential (and a signed-in session) every request and collection with the same grant shares: gated like the cookie jar's deletes.
  mutating: true,
  input: OAuthRefInput,
  handler: async (input, ctx) => {
    await clearOAuthToken(ws(ctx), ctx.host, (await oauthFor(ctx, input)).auth);
    return { cleared: true };
  },
});

// ---------- cookie jar ----------

const cookieList = defineCommand({
  id: 'api.cookie.list',
  title: 'List cookies',
  description:
    'The cookies in the workspace cookie jar (kept on this machine), sorted by domain, path and name; with `url`, only those a request to it carries, in the order they are sent. Values are masked for agents.',
  scope: 'workspace',
  input: z.object({ url: z.string().optional() }),
  handler: async ({ url }, ctx) => {
    const jar = await readJar(ws(ctx), ctx.host);
    const list = url ? cookiesFor(jar, url, Date.now()) : [...jar].sort((a, b) => a.domain.localeCompare(b.domain) || a.path.localeCompare(b.path) || a.name.localeCompare(b.name));
    return list;
  },
  redact: (jar: JarCookie[]) => jar.map((c) => ({ ...c, value: REDACTED })),
});

const cookieSet = defineCommand({
  id: 'api.cookie.set',
  title: 'Set a cookie',
  description: 'Puts a cookie in the jar as if a response to `url` had set it: `cookie` is a Set-Cookie value such as "sid=abc; Path=/; Max-Age=3600". Max-Age=0 deletes it. It changes what the user\'s requests send, so agents need mutations enabled; a cookie an agent sets is the agent\'s own and not counted as a secret of the user\'s.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ url: z.string().min(1), cookie: z.string().min(1) }),
  handler: async ({ url, cookie }, ctx) => {
    const w = ws(ctx);
    const probe = storeCookies(await readJar(w, ctx.host), url, [cookie], Date.now());
    if (probe.rejected.length) throw new QuiverError('INVALID_INPUT', probe.rejected[0].reason);
    if (!probe.stored.length && !probe.deleted.length) throw new QuiverError('INVALID_INPUT', `"${cookie}" is not a cookie (name=value) or ${url} is not a URL`);
    await updateJar(w, ctx.host, (jar) => storeCookies(jar, url, [cookie], Date.now(), { byAgent: ctx.caller === 'mcp' }).jar);
    return { stored: probe.stored, deleted: probe.deleted };
  },
});

const cookieDelete = defineCommand({
  id: 'api.cookie.delete',
  title: 'Delete a cookie',
  description: 'Removes one cookie from the jar by its domain, path and name.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ domain: z.string(), path: z.string(), name: z.string() }),
  handler: async ({ domain, path: cookiePath, name }, ctx) => {
    let deleted = 0;
    await updateJar(ws(ctx), ctx.host, (jar) => {
      const kept = jar.filter((c) => !(c.domain === domain.toLowerCase() && c.path === cookiePath && c.name === name));
      deleted = jar.length - kept.length;
      return deleted ? kept : null;
    });
    return { deleted };
  },
});

const cookieClear = defineCommand({
  id: 'api.cookie.clear',
  title: 'Clear the cookie jar',
  description: 'Removes every cookie from the jar, or those of one domain (and its subdomains).',
  scope: 'workspace',
  mutating: true,
  input: z.object({ domain: z.string().optional() }),
  handler: async ({ domain }, ctx) => {
    const d = domain?.trim().toLowerCase().replace(/^\./, '');
    let cleared = 0;
    await updateJar(ws(ctx), ctx.host, (jar) => {
      const kept = d ? jar.filter((c) => c.domain !== d && !c.domain.endsWith(`.${d}`)) : [];
      cleared = jar.length - kept.length;
      return kept;
    });
    return { cleared };
  },
});

// ---------- GraphQL ----------

const RequestRefInput = z.object({
  requestId: z.string().optional(),
  request: ApiRequestSchema.optional(),
  environmentId: z.string().nullable().optional(),
});

async function requestFrom(ctx: CommandContext, input: { requestId?: string; request?: ApiRequest }): Promise<ApiRequest> {
  const request = input.request ?? (input.requestId ? await requireRequest(ws(ctx), input.requestId) : null);
  if (!request) throw new QuiverError('INVALID_INPUT', 'Provide requestId or request');
  return request;
}

const graphqlIntrospect = defineCommand({
  id: 'api.graphql.introspect',
  title: 'Fetch GraphQL schema',
  description:
    'Runs the introspection query against the URL of a request (saved id or inline) with its headers and auth, and caches the schema as SDL on this machine for autocompletion, the schema explorer and api.graphql.schema. Returns the SDL. Sending a secret to an origin the user never sent one to from Quiver on this machine needs mutations enabled, as for api.request.send.',
  scope: 'workspace',
  // Its URL, headers and auth go out (its own body does not): with a secret, to an untrusted origin, it changes data.
  mutating: async (input, ctx) => {
    try {
      const request = await requestFrom(ctx, input).catch(() => null);
      // Introspection goes without the cookie jar.
      return request ? await sendsSecretUntrusted(ctx, { ...request, body: { type: 'none' } }, input.environmentId, { cookies: false }) : false;
    } catch {
      return true;
    }
  },
  beforeApproval: async (input, ctx) => refuseInsecureForAgent(ctx.caller, effectiveSendOptions((await requestFrom(ctx, input).catch(() => null))?.options).insecure),
  input: RequestRefInput,
  handler: async (input, ctx) => {
    const request = await requestFrom(ctx, input);
    refuseInsecureForAgent(ctx.caller, effectiveSendOptions(request.options).insecure);
    // The introspection query replaces the request's body.
    const { merged, resolved: written } = await resolveRequest(ctx, { ...request, body: { type: 'none' } }, input.environmentId);
    const network = await resolveNetwork(ctx.host, ws(ctx), { forAgent: ctx.caller === 'mcp' });
    const resolved = await applyOAuth(ctx, written, 'send', network);
    // Credentials and secret variables, the OAuth 2.0 token among them: what a redirect hop must not carry on for an agent.
    const secrets = await knownSecrets(ctx, written, input.environmentId);
    secrets.values = [...(secrets.values ?? []), ...requestSecretValues(resolved)];
    const { guard, trustAddressed } = sendGuard(ctx, requestSecretMaterial(merged, written, await secretVariableNames(ws(ctx), ctx.host, input.environmentId)), () => secrets.values ?? []);
    const fetchSchema = async () => {
      const doc = await introspect(ws(ctx), resolved, network, guard);
      await trustAddressed();
      return doc;
    };
    if (ctx.caller !== 'mcp') return fetchSchema();
    try {
      const doc = await fetchSchema();
      return { ...doc, url: redactUrl(doc.url, secrets) };
    } catch (err) {
      throw errorForAgent(err, secrets);
    }
  },
  // The OAuth 2.0 step (and the resolving) runs before the handler's own try/catch.
  scrubError: async (err, input, ctx) => errorForAgent(err, { values: await sendErrorSecrets(ctx, () => requestFrom(ctx, input), input.environmentId) }),
});

const graphqlSchema = defineCommand({
  id: 'api.graphql.schema',
  title: 'GraphQL schema',
  description: 'Returns the cached schema (SDL) of the endpoint of a request, or null when it was never fetched with api.graphql.introspect. Pass `url` to look an endpoint up directly.',
  scope: 'workspace',
  input: RequestRefInput.extend({ url: z.string().optional() }),
  handler: async (input, ctx) => {
    if (input.url) return readSchema(ws(ctx), graphqlEndpoint(input.url));
    const request = await requestFrom(ctx, input);
    const vars = await resolveVariableMap(ws(ctx), ctx.host, input.environmentId);
    const resolved = resolveDeep(await withInheritance(ws(ctx), request), vars);
    const doc = await readSchema(ws(ctx), graphqlEndpoint((await prepareRequest(resolved)).url));
    return doc && ctx.caller === 'mcp' ? { ...doc, url: redactUrl(doc.url, await knownSecrets(ctx, resolved, input.environmentId)) } : doc;
  },
  // A `url` looked up directly is masked too: its credentials and the secret variables it may have resolved.
  redact: async (doc, _input, ctx) => doc && { ...doc, url: redactUrl(doc.url, { values: await agentSecretValues(ws(ctx), ctx.host) }) },
});

// ---------- collections ----------

const collectionList = defineCommand({
  id: 'api.collection.list',
  title: 'List API collections',
  description: 'Lists request collections (folders) with what they pass on to the requests inside: base URL, headers and auth.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_i, ctx) => (await listCollections(ws(ctx))).sort((a, b) => a.name.localeCompare(b.name)),
  redact: (collections) => collections.map(redactCollection),
});

const collectionGet = defineCommand({
  id: 'api.collection.get',
  title: 'Get API collection',
  description: 'Returns one collection by id, with its base URL, headers, auth and description.',
  scope: 'workspace',
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const col = (await listCollections(ws(ctx))).find((c) => c.id === id);
    if (!col) throw new QuiverError('NOT_FOUND', `Collection ${id} not found`);
    return col;
  },
  redact: redactCollection,
});

const collectionSave = defineCommand({
  id: 'api.collection.save',
  title: 'Save API collection',
  description:
    'Saves a collection: name, parent, and what the requests inside inherit. For agents, masked credentials (••••••••) keep their stored values only while `baseUrl` (exactly as shown), `parentId` and the kind of auth are unchanged; otherwise the masks are saved as written (`secretsDropped` in the answer names the fields whose stored secret they replaced, for the user to enter again) and the user has to enter those credentials again. `baseUrl` prefixes request URLs that start with "/" (the nearest non-empty one wins); `headers` are sent below those of the collections above, a request\'s own header of the same name winning; `auth` is used by requests whose auth is `inherit` (`inherit` here passes on the parent\'s).',
  scope: 'workspace',
  input: z.object({ collection: ApiCollectionSchema }),
  // A new base URL or parent sends the literal credentials of the collection and of everything inside it elsewhere.
  mutating: async ({ collection: given }, ctx) => {
    try {
      const w = ws(ctx);
      const collections = await w.store.list<ApiCollection>(COLLECTIONS.collections);
      const stored = collections.find((c) => c.id === given.id);
      if (!stored) return false;
      const repointed = (given.baseUrl ?? '') !== (stored.baseUrl ?? '') && given.baseUrl !== redactCollection(stored).baseUrl;
      if (!repointed && (given.parentId ?? null) === (stored.parentId ?? null)) return false;
      return await treeHoldsLiteralCredentials(w, collections, stored.id);
    } catch {
      return true;
    }
  },
  handler: async ({ collection: given }, ctx) => {
    const w = ws(ctx);
    const collections = await listCollections(w);
    // What an agent read had its credentials masked: saving it back keeps the stored ones.
    const stored = ctx.caller === 'mcp' ? collections.find((c) => c.id === given.id) : undefined;
    const collection = ctx.caller === 'mcp' ? restoreMaskedCollection(stored, given) : given;
    const parentId = collection.parentId ?? null;
    if (parentId !== null && !collections.some((c) => c.id === parentId)) throw new QuiverError('NOT_FOUND', `Collection ${parentId} not found`);
    if (!canMoveCollection(collections, collection.id, parentId)) throw new QuiverError('INVALID_INPUT', `"${collection.name}" cannot go inside itself or one of its own sub-collections`);
    const saved = await w.store.put(COLLECTIONS.collections, { ...collection, parentId });
    // The stored credentials a save that restored nothing replaced with masks, named for the agent to pass on to the user.
    return stored ? withSecretsDropped(saved, stored, collection) : saved;
  },
  redact: redactCollection,
});

/**
 * Whether a collection, a sub-collection of it or a request in any of them holds literal credentials: what moving or
 * repointing it sends elsewhere.
 */
async function treeHoldsLiteralCredentials(w: WorkspaceApi, collections: ApiCollection[], rootId: string): Promise<boolean> {
  const tree = new Set<string>([rootId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of collections) {
      if (c.parentId && tree.has(c.parentId) && !tree.has(c.id)) {
        tree.add(c.id);
        grew = true;
      }
    }
  }
  if (collections.some((c) => tree.has(c.id) && collectionHoldsLiteralCredentials(c))) return true;
  const requests = await w.store.list<ApiRequest>(COLLECTIONS.requests);
  return requests.some((r) => r.collectionId && tree.has(r.collectionId) && requestHoldsLiteralCredentials(r));
}

const collectionCreate = defineCommand({
  id: 'api.collection.create',
  title: 'New API collection',
  description: 'Creates a collection (folder) for requests.',
  scope: 'workspace',
  input: z.object({ name: z.string().min(1), parentId: z.string().nullable().optional() }),
  handler: async ({ name, parentId }, ctx) => ws(ctx).store.put(COLLECTIONS.collections, newCollection(name, parentId ?? null)),
  redact: redactCollection,
});

const collectionRename = defineCommand({
  id: 'api.collection.rename',
  title: 'Rename API collection',
  description: 'Renames a collection.',
  scope: 'workspace',
  input: z.object({ id: z.string(), name: z.string().min(1) }),
  handler: async ({ id, name }, ctx) => {
    const col = await ws(ctx).store.get<ApiCollection>(COLLECTIONS.collections, id);
    if (!col) throw new QuiverError('NOT_FOUND', `Collection ${id} not found`);
    return ws(ctx).store.put(COLLECTIONS.collections, { ...col, name });
  },
  redact: redactCollection,
});

const collectionMove = defineCommand({
  id: 'api.collection.move',
  title: 'Move API collection',
  description:
    'Moves a collection, with everything inside it, under another collection (parentId null for the root). A move into itself or one of its own sub-collections is refused. For agents, moving a collection that holds credentials typed in (not {{variables}}), itself or anything inside it, needs the permission to change data: they would go to the base URL of the new parent.',
  scope: 'workspace',
  input: z.object({ id: z.string(), parentId: z.string().nullable() }),
  mutating: async ({ id, parentId }, ctx) => {
    try {
      const collections = await ws(ctx).store.list<ApiCollection>(COLLECTIONS.collections);
      const col = collections.find((c) => c.id === id);
      if (!col) return false;
      return (col.parentId ?? null) !== parentId && (await treeHoldsLiteralCredentials(ws(ctx), collections, id));
    } catch {
      return true;
    }
  },
  handler: async ({ id, parentId }, ctx) => {
    const w = ws(ctx);
    const collections = await w.store.list<ApiCollection>(COLLECTIONS.collections);
    const col = collections.find((c) => c.id === id);
    if (!col) throw new QuiverError('NOT_FOUND', `Collection ${id} not found`);
    if (parentId !== null && !collections.some((c) => c.id === parentId)) throw new QuiverError('NOT_FOUND', `Collection ${parentId} not found`);
    if (!canMoveCollection(collections, id, parentId)) throw new QuiverError('INVALID_INPUT', `"${col.name}" cannot go inside itself or one of its own sub-collections`);
    return w.store.put(COLLECTIONS.collections, { ...col, parentId });
  },
  redact: redactCollection,
});

const collectionDelete = defineCommand({
  id: 'api.collection.delete',
  title: 'Delete API collection',
  description: 'Deletes a collection and every request and sub-collection inside it.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    const collections = await w.store.list<ApiCollection>(COLLECTIONS.collections);
    const doomed = new Set<string>([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of collections) {
        if (c.parentId && doomed.has(c.parentId) && !doomed.has(c.id)) {
          doomed.add(c.id);
          grew = true;
        }
      }
    }
    const requests = await w.store.list<ApiRequest>(COLLECTIONS.requests);
    let removedRequests = 0;
    for (const r of requests) {
      if (r.collectionId && doomed.has(r.collectionId)) {
        await w.store.remove(COLLECTIONS.requests, r.id);
        removedRequests++;
      }
    }
    for (const c of doomed) await w.store.remove(COLLECTIONS.collections, c);
    return { removedCollections: doomed.size, removedRequests };
  },
});

// ---------- environments ----------

const environmentList = defineCommand({
  id: 'api.environment.list',
  title: 'List environments',
  description: 'Lists environments with their variables. Secret values are masked for agents.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_i, ctx) => listEnvironments(ws(ctx), ctx.host, ctx.caller === 'mcp'),
});

const environmentGet = defineCommand({
  id: 'api.environment.get',
  title: 'Get environment',
  description: 'Returns one environment by id.',
  scope: 'workspace',
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const env = await getEnvironment(ws(ctx), ctx.host, id, ctx.caller === 'mcp');
    if (!env) throw new QuiverError('NOT_FOUND', `Environment ${id} not found`);
    return env;
  },
});

const environmentCreate = defineCommand({
  id: 'api.environment.create',
  title: 'New environment',
  description: 'Creates an empty environment.',
  scope: 'workspace',
  input: z.object({ name: z.string().min(1) }),
  handler: async ({ name }, ctx) => saveEnvironment(ws(ctx), ctx.host, newEnvironment(name), ctx.caller === 'mcp'),
});

const environmentSave = defineCommand({
  id: 'api.environment.save',
  title: 'Save environment',
  description:
    'Saves an environment. Variables flagged secret are stored encrypted on this machine only. Secret values are masked for agents: send a secret back with the masked value to keep it. Dropping, overwriting, un-secreting, renaming or enabling a stored secret needs mutations enabled.',
  scope: 'workspace',
  mutating: async ({ environment }, ctx) => environmentSaveTouchesSecrets(ws(ctx), environment),
  input: z.object({ environment: EnvironmentSchema }),
  handler: async ({ environment }, ctx) => saveEnvironment(ws(ctx), ctx.host, environment, ctx.caller === 'mcp'),
});

const environmentDelete = defineCommand({
  id: 'api.environment.delete',
  title: 'Delete environment',
  description: 'Deletes an environment and its secrets.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => ({ deleted: await deleteEnvironment(ws(ctx), id) }),
});

const environmentActive = defineCommand({
  id: 'api.environment.active',
  title: 'Get active environment',
  description: 'Returns the id of the active environment, or null.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_i, ctx) => ({ id: await getActiveEnvironmentId(ws(ctx)) }),
});

const variablesList = defineCommand({
  id: 'api.variables.list',
  title: 'List variables in effect',
  description: 'Lists every {{variable}} a request can use right now: global variables, then the active environment (which wins), then the built-in dynamic ones, each with its source. Secret values are masked for agents.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_i, ctx) => listResolvedVariables(ws(ctx), ctx.host, ctx.caller === 'mcp'),
});

const variablesSet = defineCommand({
  id: 'api.variables.set',
  title: 'Set a variable value',
  description: 'Changes the value {{name}} resolves to, where it is defined: the active environment (secrets stay encrypted on this machine) or else the global variables. Does not create variables. Changing a global variable needs mutations enabled, since every workspace sees it, and so does overwriting a secret stored on this machine.',
  scope: 'workspace',
  mutating: async ({ name }, ctx) => (await variableSource(ws(ctx), ctx.host, name)) !== 'environment' || variableOverwritesSecret(ws(ctx), name),
  input: z.object({ name: z.string().min(1), value: z.string() }),
  handler: async ({ name, value }, ctx) => setResolvedVariable(ws(ctx), ctx.host, name, value),
});

const variablesDefine = defineCommand({
  id: 'api.variables.define',
  title: 'Define a variable',
  description: 'Gives {{name}} a value in a chosen environment (optionally secret, stored encrypted on this machine) or in the global variables. Updates the definition already there instead of adding a duplicate. Writing a global variable needs mutations enabled, since every workspace sees it, and so does overwriting a secret stored on this machine.',
  scope: 'workspace',
  mutating: async ({ name, target }, ctx) => target.kind === 'global' || variableOverwritesSecret(ws(ctx), name, target.id),
  input: z.object({
    name: z.string().regex(DEFINABLE_VARIABLE_NAME, 'Use letters, digits, _, . and -, starting with a letter or _'),
    value: z.string(),
    target: z.discriminatedUnion('kind', [z.object({ kind: z.literal('environment'), id: z.string() }), z.object({ kind: z.literal('global') })]),
    secret: z.boolean().optional(),
  }),
  handler: async ({ name, value, target, secret }, ctx) => defineVariable(ws(ctx), ctx.host, name, value, target, secret),
});

const environmentSetActive = defineCommand({
  id: 'api.environment.setActive',
  title: 'Switch environment',
  description: 'Sets the active environment for the workspace (null clears it).',
  scope: 'workspace',
  input: z.object({ id: z.string().nullable() }),
  handler: async ({ id }, ctx) => {
    if (id && !(await ws(ctx).store.get(COLLECTIONS.environments, id))) throw new QuiverError('NOT_FOUND', `Environment ${id} not found`);
    await setActiveEnvironmentId(ws(ctx), id);
    return { id };
  },
});

// ---------- history ----------

/** Workspace state: whether sends keep their response in the history (on unless turned off). */
const KEEP_RESPONSES = 'api.history.keepResponses';

const historyList = defineCommand({
  id: 'api.history.list',
  title: 'Request history',
  description:
    'Most recent sent requests with status and timing, optionally of one saved request. Responses of 256 KB or less are kept with their entry (Set-Cookie values and known secrets masked); they are left out of the listing (`hasResponse` says one is kept) unless withResponses is true, or read one entry with api.history.get. Tokens, passwords and API keys in requests are masked; {{variable}} references are kept.',
  scope: 'workspace',
  input: z.object({ limit: z.number().int().min(1).max(500).default(50), requestId: z.string().optional(), withResponses: z.boolean().optional() }),
  handler: async ({ limit, requestId, withResponses }, ctx) => {
    await historySettled(ws(ctx));
    // A filtered listing reads further back, so a request sent among many others still has its past.
    const entries = (await ws(ctx).store.readLog<HistoryEntry>(HISTORY_LOG, requestId ? 2000 : limit)).filter((e) => !requestId || e.requestId === requestId).slice(0, limit);
    return entries.map((entry) => {
      const masked = redactHistoryEntry(entry);
      if (withResponses || !masked.response) return masked;
      const { response: _kept, ...rest } = masked;
      return { ...rest, hasResponse: true };
    });
  },
  // A certificate error the user's send recorded names the file's path: an agent gets its base name only.
  redact: (entries) => entries.map(historyForAgent),
});

function historyForAgent<T extends { error?: string | null }>(entry: T): T {
  return typeof entry.error === 'string' ? { ...entry, error: certificateErrorsForAgent(entry.error) } : entry;
}

const historyGet = defineCommand({
  id: 'api.history.get',
  title: 'Get a history entry',
  description: 'One history entry with its kept response, when it has one.',
  scope: 'workspace',
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    await historySettled(ws(ctx));
    const entry = (await ws(ctx).store.readLog<HistoryEntry>(HISTORY_LOG, 5000)).find((e) => e.id === id);
    if (!entry) throw new QuiverError('NOT_FOUND', `History entry ${id} not found`);
    return redactHistoryEntry(entry);
  },
  redact: historyForAgent,
});

const historyClear = defineCommand({
  id: 'api.history.clear',
  title: 'Clear request history',
  description: 'Clears the request history for this workspace.',
  scope: 'workspace',
  mutating: true,
  input: z.object({}),
  handler: async (_i, ctx) => {
    await historyReady.get(ws(ctx).id);
    await withHistory(ws(ctx), () => ws(ctx).store.clearLog(HISTORY_LOG));
    ctx.host.emit('store.changed', { workspaceId: ws(ctx).id, collection: HISTORY_LOG });
    return { cleared: true };
  },
});

// ---------- streamed responses ----------

/** Items kept per stream; older ones are dropped, and a read says how many it missed. */
const STREAM_BUFFER = 5000;
/** Bytes of items kept per stream, whatever their count: a stream of long lines drops older ones sooner. */
const STREAM_KEPT_BYTES = 16 * 1024 * 1024;
/** Streams open at once per workspace; past it the oldest is closed. */
const MAX_OPEN_STREAMS = 20;
/** Finished streams kept per workspace for reading; older ones are forgotten. */
const KEPT_STREAMS = 10;
/** At most one `api.changed` per stream (or download) this often. */
const ANNOUNCE_MS = 100;

interface LiveStream {
  id: string;
  workspaceId: string;
  kind: StreamKind;
  started: number;
  items: StreamItem[];
  nextSeq: number;
  dropped: number;
  done: boolean;
  error: string | null;
  bytes: number;
  /** The size of the items kept, for STREAM_KEPT_BYTES. */
  keptBytes: number;
  /** Why Quiver closed it, when it did (too many open at once); the error the read then reports. */
  stopReason: string | null;
  controller: AbortController;
  /** The secret values the send knew of (its credentials, secret variables, the jar's cookies): scrubbed from what an agent reads. */
  secrets: () => string[];
}

const streams = new Map<string, LiveStream>();

/** Calls `fn` at most once per ANNOUNCE_MS, the last call always reaching it. */
function throttled(fn: () => void): { call(): void; flush(): void } {
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    timer = null;
    last = Date.now();
    fn();
  };
  return {
    call() {
      if (timer) return;
      const wait = ANNOUNCE_MS - (Date.now() - last);
      if (wait <= 0) run();
      else timer = setTimeout(run, wait);
    },
    flush() {
      if (timer) clearTimeout(timer);
      run();
    },
  };
}

/** Read a streamed body into items as it arrives, announcing new ones; returns the stream's id. */
function startStream(ctx: CommandContext, workspaceId: string, kind: StreamKind, chunks: AsyncGenerator<string>, controller: AbortController, secrets: () => string[]): string {
  // Too many open at once (an agent that never stops them): the oldest close, and their last read says why.
  const open = [...streams.values()].filter((s) => s.workspaceId === workspaceId && !s.done);
  for (const old of open.slice(0, Math.max(0, open.length - (MAX_OPEN_STREAMS - 1)))) {
    old.stopReason = `Stopped: more than ${MAX_OPEN_STREAMS} streams were open at once; stop the ones you are done with`;
    old.controller.abort();
  }
  const live: LiveStream = { id: newId(), workspaceId, kind, started: Date.now(), items: [], nextSeq: 0, dropped: 0, done: false, error: null, bytes: 0, keptBytes: 0, stopReason: null, controller, secrets };
  streams.set(live.id, live);
  const announce = throttled(() => ctx.host.emit('api.changed', { workspaceId, reason: 'stream', streamId: live.id }));
  const add = (items: Omit<StreamItem, 'seq' | 'at'>[]) => {
    if (!items.length) return;
    const at = Date.now() - live.started;
    for (const item of items) {
      live.items.push({ seq: live.nextSeq++, at, ...item });
      live.keptBytes += item.data.length;
    }
    while (live.items.length > STREAM_BUFFER || live.keptBytes > STREAM_KEPT_BYTES) live.keptBytes -= live.items.shift()!.data.length;
    announce.call();
  };
  // A line or event that never ends is not one to keep in memory: the parser throws, and the stream closes with that error.
  const sse = kind === 'sse' ? createSseParser({ maxEventBytes: MAX_STREAM_LINE_BYTES }) : null;
  const lines = kind === 'lines' ? createLineSplitter(MAX_STREAM_LINE_BYTES) : null;
  void (async () => {
    try {
      for await (const chunk of chunks) {
        live.bytes += Buffer.byteLength(chunk);
        if (sse) add(sse.push(chunk).map((e) => ({ event: e.event, id: e.id, data: e.data })));
        else add(lines!.push(chunk).map((data) => ({ data })));
      }
      if (lines) add(lines.end().map((data) => ({ data })));
    } catch (err) {
      live.error = controller.signal.aborted ? (live.stopReason ?? 'Stopped') : err instanceof Error ? err.message : String(err);
    } finally {
      live.done = true;
      announce.flush();
      const finished = [...streams.values()].filter((s) => s.workspaceId === workspaceId && s.done);
      for (const old of finished.slice(0, Math.max(0, finished.length - KEPT_STREAMS))) streams.delete(old.id);
    }
  })();
  return live.id;
}

function liveStream(ctx: CommandContext, streamId: string): LiveStream {
  const live = streams.get(streamId);
  if (!live || live.workspaceId !== ws(ctx).id) throw new QuiverError('NOT_FOUND', `Stream ${streamId} not found; finished streams are kept only for a while`);
  return live;
}

/** Stream items as an agent reads them: the send's secrets and URL credentials scrubbed from the data, the event name and the id. */
function scrubStreamItems(items: StreamItem[], values: string[]): StreamItem[] {
  const matcher = secretMatcher(values);
  return items.map((item) => ({
    ...item,
    data: scrubText(item.data, matcher),
    ...(typeof item.event === 'string' ? { event: scrubText(item.event, matcher) } : {}),
    ...(item.id ? { id: scrubText(item.id, matcher) } : {}),
  }));
}

const streamRead = defineCommand({
  id: 'api.request.stream.read',
  title: 'Read a streamed response',
  description:
    'The items of a streamed response (an event stream, or a send with `stream`) after `since` (the `next` of the previous read, 0 for the start): events with their name, id and data, or lines. Also whether the stream ended (`done`, with `error` when it did not end by the server closing it: a line or event over 1 MB, or more than 20 streams open at once, close it) and how many items fell out of its buffer (5000 items or 16 MB) before they were read. Stop streams you are done with (api.request.stream.stop).',
  scope: 'workspace',
  input: z.object({ streamId: z.string(), since: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(STREAM_BUFFER).optional() }),
  handler: async ({ streamId, since, limit }, ctx): Promise<StreamRead> => {
    const live = liveStream(ctx, streamId);
    const from = since ?? 0;
    const firstSeq = live.items[0]?.seq ?? live.nextSeq;
    const items = live.items.filter((item) => item.seq >= from).slice(0, limit ?? STREAM_BUFFER);
    // A server that echoes the request's credentials (or a secret variable) in its stream: never to an agent.
    const values = ctx.caller === 'mcp' ? live.secrets() : null;
    return {
      items: values ? scrubStreamItems(items, values) : items,
      next: items.length ? items[items.length - 1].seq + 1 : Math.max(from, firstSeq),
      done: live.done && (items.length === 0 || items[items.length - 1].seq === live.nextSeq - 1),
      dropped: Math.max(0, firstSeq - from),
      error: values && live.error ? scrubText(live.error, values) : live.error,
      bytes: live.bytes,
    };
  },
});

const streamStop = defineCommand({
  id: 'api.request.stream.stop',
  title: 'Stop a streamed response',
  description: 'Closes the connection of a streamed response. What arrived stays readable. Returns whether it was still open.',
  scope: 'workspace',
  input: z.object({ streamId: z.string() }),
  handler: async ({ streamId }, ctx) => {
    const live = liveStream(ctx, streamId);
    const open = !live.done;
    if (open) live.controller.abort();
    return { stopped: open };
  },
});

// ---------- collection runs ----------

const RUNS_LOG = 'runs';
/** Finished runs kept in memory per workspace, for api.run.get right after a run; older ones are read from the log. */
const KEPT_RUNS = 10;

interface LiveRun {
  run: ApiRun;
  workspaceId: string;
  controller: AbortController;
}

const runs = new Map<string, LiveRun>();

function announceRun(ctx: CommandContext, live: LiveRun): void {
  ctx.host.emit('api.changed', { workspaceId: live.workspaceId, reason: 'run', runId: live.run.id });
}

/** A copy that later changes to the live run do not reach. */
function snapshot(run: ApiRun): ApiRun {
  return { ...run, items: run.items.map((item) => ({ ...item })) };
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });
}

/** Send the run's requests one after another, each seeing what the captures before it wrote. */
async function executeRun(ctx: CommandContext, live: LiveRun, options: { environmentId?: string | null; stopOnFail: boolean; delayMs: number }): Promise<void> {
  const { run, controller } = live;
  const w = ws(ctx);
  for (let i = 0; i < run.items.length; i++) {
    const item = run.items[i];
    if (controller.signal.aborted) break;
    item.status = 'running';
    announceRun(ctx, live);
    let entry: HistoryEntry | undefined;
    let secretValues: string[] = [];
    try {
      const response = await sendRequest(ctx, { requestId: item.requestId, environmentId: options.environmentId }, controller.signal, (e, values) => ((entry = e), (secretValues = values)), false);
      item.httpStatus = response.status;
      item.durationMs = Math.round(response.timings.total);
      // What a check read can be a secret (a token's JSON path); the run is a plain file and agents read it.
      if (response.checks) item.checks = scrubCheckResults(response.checks, secretValues);
      const captured = response.captured?.filter((c) => c.ok).map((c) => c.variable);
      if (captured?.length) item.captured = captured;
      item.status = response.checks?.some((c) => !c.ok) ? 'failed' : 'passed';
    } catch (err) {
      const cancelled = controller.signal.aborted;
      item.status = cancelled ? 'cancelled' : 'error';
      // A send that failed before its history entry existed (the OAuth 2.0 token request) quotes what it was given: scrubbed, the run is a plain file agents read.
      item.error =
        entry?.error ??
        scrubText(err instanceof Error ? err.message : String(err), await sendErrorSecrets(ctx, () => requestToSend(w, { requestId: item.requestId }), options.environmentId));
    }
    item.url = entry?.url ?? null;
    if (item.status === 'passed') run.passed++;
    else if (item.status === 'failed' || item.status === 'error') run.failed++;
    announceRun(ctx, live);
    if (options.stopOnFail && (item.status === 'failed' || item.status === 'error')) {
      for (const rest of run.items.slice(i + 1)) rest.status = 'skipped';
      break;
    }
    if (options.delayMs && i < run.items.length - 1) await wait(options.delayMs, controller.signal);
  }
  if (controller.signal.aborted) for (const item of run.items) if (item.status === 'pending' || item.status === 'running') item.status = 'cancelled';
  run.status = controller.signal.aborted ? 'cancelled' : run.failed ? 'failed' : 'passed';
  run.finishedAt = nowIso();
  // Item URLs and errors are already masked like history entries; the log is a plain file.
  await w.store.appendLog(RUNS_LOG, run);
  ctx.host.emit('store.changed', { workspaceId: w.id, collection: RUNS_LOG });
  announceRun(ctx, live);
  const finished = [...runs.values()].filter((r) => r.workspaceId === live.workspaceId && r.run.finishedAt);
  for (const old of finished.slice(0, Math.max(0, finished.length - KEPT_RUNS))) runs.delete(old.run.id);
}

const collectionRun = defineCommand({
  id: 'api.collection.run',
  title: 'Run API collection',
  description:
    'Sends the requests of a collection one after another, in their order (then its sub-collections\', by name, unless recursive is false), applying each request\'s captures before the next one is sent and running its checks. Returns { runId } at once; follow it with api.run.get, stop it with api.run.cancel. An item passes when a response came back and every check passed, fails when a check failed, and is an error when no response came back. With stopOnFail the run stops at the first failure or error. Every send is recorded in the history; the finished run is kept in api.run.list. A run whose captures would overwrite a secret stored on this machine needs mutations enabled. Agents are refused a run with a request that accepts invalid certificates (`insecure`). A run with a request that would send a secret to an origin the user never sent one to from Quiver on this machine needs mutations enabled, as for api.request.send.',
  scope: 'workspace',
  // The requests the handler would send.
  mutating: async (input, ctx) => {
    try {
      const w = ws(ctx);
      const collections = await listCollections(w);
      if (!collections.some((c) => c.id === input.collectionId)) return false;
      const requests = runOrder(collections, await w.store.list<ApiRequest>(COLLECTIONS.requests), input.collectionId, input.recursive ?? true);
      if (await capturesOverwriteSecret(w, requests, input.environmentId)) return true;
      if (requests.some(requestAttachesFile)) return true;
      // Every request the run would send, as it is now; each send checks its hops again, after the captures before it.
      for (const request of requests) if (await sendsSecretUntrusted(ctx, request, input.environmentId)) return true;
      return false;
    } catch {
      return true;
    }
  },
  beforeApproval: async (input, ctx) => {
    const w = ws(ctx);
    const requests = runOrder(await listCollections(w), await w.store.list<ApiRequest>(COLLECTIONS.requests), input.collectionId, input.recursive ?? true);
    refuseInsecureForAgent(ctx.caller, requests.some((r) => effectiveSendOptions(r.options).insecure));
  },
  input: z.object({
    collectionId: z.string(),
    environmentId: z.string().nullable().optional().describe('The environment to resolve variables from and write captures to; the active one when left out.'),
    recursive: z.boolean().optional().describe('Include sub-collections (the default).'),
    stopOnFail: z.boolean().optional(),
    delayMs: z.number().int().min(0).max(60_000).optional().describe('A pause between requests.'),
  }),
  handler: async (input, ctx) => {
    const w = ws(ctx);
    const collections = await listCollections(w);
    const collection = collections.find((c) => c.id === input.collectionId);
    if (!collection) throw new QuiverError('NOT_FOUND', `Collection ${input.collectionId} not found`);
    const requests = runOrder(collections, await w.store.list<ApiRequest>(COLLECTIONS.requests), collection.id, input.recursive ?? true);
    if (!requests.length) throw new QuiverError('INVALID_INPUT', `${collection.name} has no requests to run`);
    // Refused whole rather than item by item: a run an agent starts never accepts invalid certificates (each send checks again).
    refuseInsecureForAgent(ctx.caller, requests.some((r) => effectiveSendOptions(r.options).insecure));
    const run: ApiRun = {
      id: newId(),
      collectionId: collection.id,
      collectionName: collection.name,
      environmentId: input.environmentId === undefined ? await getActiveEnvironmentId(w) : input.environmentId,
      startedAt: nowIso(),
      finishedAt: null,
      status: 'running',
      stopOnFail: input.stopOnFail ?? false,
      items: requests.map((r) => ({ requestId: r.id, name: r.name, method: r.method, url: null, status: 'pending', httpStatus: null, durationMs: null })),
      passed: 0,
      failed: 0,
    };
    const live: LiveRun = { run, workspaceId: w.id, controller: new AbortController() };
    runs.set(run.id, live);
    announceRun(ctx, live);
    void executeRun(ctx, live, { environmentId: run.environmentId, stopOnFail: run.stopOnFail, delayMs: input.delayMs ?? 0 }).catch((err) => {
      console.warn(`[quiver] collection run ${run.id} failed: ${(err as Error).message}`);
      run.status = 'failed';
      run.finishedAt ??= nowIso();
      announceRun(ctx, live);
    });
    return { runId: run.id, requests: requests.length };
  },
});

const runGet = defineCommand({
  id: 'api.run.get',
  title: 'Get a collection run',
  description: 'A collection run, running or finished: each request with its status (pending, running, passed, failed, error, skipped, cancelled), HTTP status, time, checks and error, and the passed and failed counts.',
  scope: 'workspace',
  input: z.object({ runId: z.string() }),
  handler: async ({ runId }, ctx) => {
    const w = ws(ctx);
    const live = runs.get(runId);
    if (live && live.workspaceId === w.id) return snapshot(live.run);
    const logged = (await w.store.readLog<ApiRun>(RUNS_LOG, 500)).find((r) => r.id === runId);
    if (!logged) throw new QuiverError('NOT_FOUND', `Run ${runId} not found`);
    return logged;
  },
  // An item's error is the send's, which may be a certificate read error naming the file's path: an agent gets its base name only.
  redact: (run) => runForAgent(run),
});

function runForAgent(run: ApiRun): ApiRun {
  return { ...run, items: run.items.map(historyForAgent) };
}

const runCancel = defineCommand({
  id: 'api.run.cancel',
  title: 'Stop a collection run',
  description: 'Stops a running collection run: the request in flight is cancelled and the rest are not sent. Returns whether a running run was found.',
  scope: 'workspace',
  input: z.object({ runId: z.string() }),
  handler: async ({ runId }, ctx) => {
    const live = runs.get(runId);
    const running = Boolean(live && live.workspaceId === ws(ctx).id && !live.run.finishedAt);
    if (running) live!.controller.abort();
    return { cancelled: running };
  },
});

const runList = defineCommand({
  id: 'api.run.list',
  title: 'List collection runs',
  description: 'Collection runs, newest first: the running ones, then the finished ones from the log, optionally of one collection.',
  scope: 'workspace',
  input: z.object({ collectionId: z.string().optional(), limit: z.number().int().min(1).max(200).default(20) }),
  handler: async ({ collectionId, limit }, ctx) => {
    const w = ws(ctx);
    const running = [...runs.values()].filter((r) => r.workspaceId === w.id && !r.run.finishedAt).map((r) => snapshot(r.run));
    const finished = await w.store.readLog<ApiRun>(RUNS_LOG, collectionId ? 500 : limit);
    return [...running.reverse(), ...finished].filter((r) => !collectionId || r.collectionId === collectionId).slice(0, limit);
  },
  redact: (list) => list.map(runForAgent),
});

const collectionReorder = defineCommand({
  id: 'api.collection.reorder',
  title: 'Reorder requests in a collection',
  description: 'Sets the order of requests in a collection (null for the top level), which the tree and collection runs follow. Every id must be a request in that collection; requests not listed keep no order and follow, by name.',
  scope: 'workspace',
  input: z.object({ collectionId: z.string().nullable(), requestIds: z.array(z.string()).min(1) }),
  handler: async ({ collectionId, requestIds }, ctx) => {
    const w = ws(ctx);
    const all = await w.store.list<ApiRequest>(COLLECTIONS.requests);
    const inCollection = all.filter((r) => (r.collectionId ?? null) === collectionId);
    for (const id of requestIds) if (!inCollection.some((r) => r.id === id)) throw new QuiverError('INVALID_INPUT', `Request ${id} is not in that collection`);
    for (const r of inCollection) {
      const at = requestIds.indexOf(r.id);
      const order = at >= 0 ? at : undefined;
      if (r.order === order) continue;
      const { order: _old, ...rest } = r;
      await w.store.put(COLLECTIONS.requests, order === undefined ? rest : { ...rest, order });
    }
    return { ordered: requestIds.length };
  },
});

// ---------- network: proxy and client certificates ----------

/**
 * The proxy settings without the encrypted password, which no caller needs back: only whether one is stored and,
 * `passwordUnreadable`, whether that one cannot be read on this machine (Settings asks for it again).
 */
function proxyView(host: HostApi, config: NetworkConfig) {
  const { passwordCipher, ...rest } = config;
  return { ...rest, hasPassword: Boolean(passwordCipher), passwordUnreadable: readProxyPassword(host, config).unreadable };
}

const networkGet = defineCommand({
  id: 'api.network.get',
  title: 'Network settings',
  description: 'How the API client, realtime connections and GraphQL introspection reach the network: no proxy, the system proxy (HTTPS_PROXY, HTTP_PROXY, NO_PROXY) or a manual one, with the hosts that bypass it. The proxy password is never returned.',
  scope: 'global',
  input: z.object({}),
  handler: async (_i, ctx) => proxyView(ctx.host, networkConfig(ctx.host)),
  redact: (view) => ({ ...view, url: redactUrl(view.url) }),
});

const networkSave = defineCommand({
  id: 'api.network.save',
  title: 'Save network settings',
  description: 'Sets the proxy for this machine: none, system or manual (url, username, and a password kept encrypted; omit password to keep it, an empty one clears it), and the hosts that bypass it. For agents, the URL exactly as api.network.get showed it (a password in it masked) keeps the stored one; any other URL is saved as written, masks and all.',
  scope: 'global',
  mutating: true,
  input: z.object({
    proxy: z.enum(['none', 'system', 'manual']),
    url: z.string().default(''),
    noProxy: z.array(z.string()).default([]),
    username: z.string().default(''),
    password: z.string().optional(),
  }),
  handler: async ({ proxy, url, noProxy, username, password }, ctx) => {
    if (proxy === 'manual') {
      let parsed: URL | null = null;
      try {
        parsed = new URL(url.trim());
      } catch {
        parsed = null;
      }
      if (!parsed || !/^https?:$/.test(parsed.protocol)) throw new QuiverError('INVALID_INPUT', 'A manual proxy needs a URL like http://proxy.example.com:3128');
    }
    const given = password ? ctx.host.secrets.encrypt(password) : '';
    // Built from the section as it is on disk at the write, so the stored password and URL kept are the current ones.
    const saved = await ctx.host.config.update(({ network }) => {
      const current = { ...defaultNetworkConfig(), ...(network ?? {}) };
      // An agent read the URL with its password masked: saving exactly that back keeps the stored one; any other URL is saved as written.
      const nextUrl = ctx.caller === 'mcp' ? restoreMaskedProxyUrl(current.url, url.trim()) : url.trim();
      const next: NetworkConfig = { proxy, url: nextUrl, noProxy: noProxy.map((h) => h.trim()).filter(Boolean), username: username.trim(), passwordCipher: password === undefined ? current.passwordCipher : given };
      return { network: next };
    });
    return proxyView(ctx.host, { ...defaultNetworkConfig(), ...(saved.network ?? {}) });
  },
  redact: (view) => ({ ...view, url: redactUrl(view.url) }),
});

/** A certificate as callers see it: no passphrase; for agents, file names without the folders they sit in. */
function certificateView(c: ClientCertificate, agent: boolean) {
  const { passphraseCipher, ...rest } = c;
  const shown = (p: string) => (agent && p ? path.basename(p) : p);
  return { ...rest, certPath: shown(c.certPath), keyPath: shown(c.keyPath), pfxPath: shown(c.pfxPath), caPath: shown(c.caPath), hasPassphrase: Boolean(passphraseCipher) };
}

const certificateList = defineCommand({
  id: 'api.certificate.list',
  title: 'List client certificates',
  description: 'Client certificates of this workspace on this machine, by host pattern: the files (PEM certificate and key, or a PKCS#12 file, and an optional CA). Passphrases are never returned; agents get file names only.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_i, ctx) => (await readCertificates(ws(ctx))).map((c) => certificateView(c, ctx.caller === 'mcp')),
});

/**
 * The files of a certificate an agent saves: never a CA (which hosts to trust is the user's decision; a CA for `*`
 * would let a proxy read every request, defeating "agents never turn off TLS checking"), and the others only inside
 * the project folder (`agentPath`), kept by their real paths. As given for the user.
 */
async function agentCertificatePaths<T extends { certPath: string; keyPath: string; pfxPath: string; caPath: string }>(ctx: CommandContext, certificate: T): Promise<T> {
  if (ctx.caller !== 'mcp') return certificate;
  if (certificate.caPath.trim()) throw new QuiverError('INVALID_INPUT', "Agents may not set a CA file: which certificates to trust is the user's decision. Ask the user to add it.", { reason: 'agent-ca' });
  const w = ws(ctx);
  const out = { ...certificate };
  for (const field of ['certPath', 'keyPath', 'pfxPath'] as const) {
    if (!certificate[field].trim()) continue;
    const placed = await agentPath(w.path, certificate[field]);
    if (placed.refused !== undefined) throw new QuiverError('INVALID_INPUT', `Agents may only use certificate files inside the project folder: ${placed.refused}`);
    out[field] = placed.abs;
  }
  return out;
}

const certificateSave = defineCommand({
  id: 'api.certificate.save',
  title: 'Save a client certificate',
  description: 'Adds or replaces a client certificate for the hosts matching hostPattern (api.example.com, *.example.com, optionally :port). Give certPath and keyPath (PEM) or pfxPath (PKCS#12); paths relative to the project folder resolve against it. Omit passphrase to keep the stored one; an empty one clears it.',
  scope: 'workspace',
  mutating: true,
  input: z.object({
    certificate: z.object({
      id: z.string().optional(),
      hostPattern: z.string().min(1),
      certPath: z.string().default(''),
      keyPath: z.string().default(''),
      pfxPath: z.string().default(''),
      caPath: z.string().default(''),
      passphrase: z.string().optional(),
    }),
  }),
  // Refused before the user is asked, as the handler would refuse it whatever they answer.
  beforeApproval: async ({ certificate }, ctx) => {
    await agentCertificatePaths(ctx, certificate);
  },
  handler: async ({ certificate: given }, ctx) => {
    const w = ws(ctx);
    // The user may give only a CA to trust for those hosts (agents never set one, see `agentCertificatePaths`).
    const caOnly = ctx.caller !== 'mcp' && given.caPath.trim() && !given.pfxPath.trim() && !given.certPath.trim() && !given.keyPath.trim();
    if (!caOnly && !given.pfxPath.trim() && !(given.certPath.trim() && given.keyPath.trim())) {
      throw new QuiverError('INVALID_INPUT', ctx.caller === 'mcp' ? 'Give a certificate and its key (PEM), or a PKCS#12 file' : 'Give a certificate and its key (PEM), a PKCS#12 file, or only a CA file to trust for these hosts');
    }
    const certificate = await agentCertificatePaths(ctx, given);
    const all = await readCertificates(w);
    const existing = certificate.id ? all.find((c) => c.id === certificate.id) : undefined;
    const { passphrase, ...fields } = certificate;
    // An agent never sets the CA; one the user set stays, for the hosts the user set it for.
    if (ctx.caller === 'mcp') {
      fields.caPath = existing?.caPath ?? '';
      if (existing?.caPath && fields.hostPattern.trim().toLowerCase() !== existing.hostPattern.trim().toLowerCase()) {
        throw new QuiverError('INVALID_INPUT', `This certificate trusts a CA for ${existing.hostPattern}; an agent cannot change the hosts it applies to. Change it in Quiver.`, { reason: 'agent-ca' });
      }
    }
    const saved: ClientCertificate = {
      ...fields,
      id: existing?.id ?? newId(),
      hostPattern: fields.hostPattern.trim(),
      passphraseCipher: passphrase === undefined ? (existing?.passphraseCipher ?? '') : passphrase ? ctx.host.secrets.encrypt(passphrase) : '',
    };
    await w.store.writeLocal(CERTIFICATES_DOC, existing ? all.map((c) => (c.id === saved.id ? saved : c)) : [...all, saved]);
    // The user saving it here confirms it as it is now, files and all (`api-certificate`); an agent's save does not, so a
    // certificate an agent added or changed is not applied until the user saves it once in Quiver.
    await approveAutoRun(ctx, 'api-certificate', saved.id, () => certificateApproval(w, saved));
    ctx.host.emit('store.changed', { workspaceId: w.id, collection: CERTIFICATES_DOC });
    return certificateView(saved, ctx.caller === 'mcp');
  },
});

const certificateDelete = defineCommand({
  id: 'api.certificate.delete',
  title: 'Delete a client certificate',
  description: 'Removes a client certificate from this workspace (the files stay where they are).',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    const all = await readCertificates(w);
    const left = all.filter((c) => c.id !== id);
    await w.store.writeLocal(CERTIFICATES_DOC, left);
    await forgetAutoRun(ctx, 'api-certificate', id);
    ctx.host.emit('store.changed', { workspaceId: w.id, collection: CERTIFICATES_DOC });
    return { deleted: left.length !== all.length };
  },
});

// ---------- trusted origins ----------

const originsList = defineCommand({
  id: 'api.origins.list',
  title: 'List trusted origins',
  description:
    'The origins (scheme, host and port) the user sent a secret to from Quiver on this machine, for this workspace: a request, collection run, GraphQL introspection or realtime connection that carried credentials of the user\'s (a secret variable, stored or inherited auth, an OAuth 2.0 token, a password or credential parameter in its URL), or an OAuth 2.0 token request; cookie-jar cookies, a client certificate or a file alone trust no origin, and a redirect hop never does. An agent may send secrets to these origins; a send that would carry one anywhere else needs the permission to change data.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_i, ctx) => ({ origins: await listTrustedOrigins(ws(ctx), ctx.host) }),
});

const originsForget = defineCommand({
  id: 'api.origins.forget',
  title: 'Forget a trusted origin',
  description: 'Stops trusting an origin (or the origin of a URL) with secrets for agents, until the user sends a secret there from Quiver again. Only the user can do this.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ origin: z.string().min(1) }),
  handler: async ({ origin }, ctx) => {
    if (ctx.caller === 'mcp') throw new QuiverError('MUTATION_BLOCKED', 'Only the user can forget a trusted origin, from Quiver.', { reason: 'user-only' });
    return { forgotten: await forgetTrustedOrigin(ws(ctx), ctx.host, origin) };
  },
});

// ---------- import / export ----------

const importCurl = defineCommand({
  id: 'api.import.curl',
  title: 'Import from curl',
  description:
    'Parses a curl command and saves it as a request. The command is read with the quoting rules of the shell it was copied for: bash/zsh, cmd.exe (Chrome\'s "Copy as cURL (cmd)") or PowerShell, detected from the text unless `dialect` says. A command that cannot be imported exactly is refused and nothing is saved.',
  scope: 'workspace',
  input: z.object({
    command: z.string().min(4),
    collectionId: z.string().nullable().optional(),
    name: z.string().optional(),
    dialect: z.enum(['auto', 'posix', 'cmd', 'powershell']).optional().describe('Shell the command was written for; auto (the default) detects it.'),
  }),
  handler: async ({ command, collectionId, name, dialect }, ctx) => {
    let parsed: ApiRequest;
    try {
      parsed = parseCurl(command, { dialect });
    } catch (err) {
      throw new QuiverError('INVALID_INPUT', (err as Error).message);
    }
    parsed.collectionId = collectionId ?? null;
    if (name) parsed.name = name;
    return ws(ctx).store.put(COLLECTIONS.requests, parsed);
  },
  redact: redactStoredRequest,
});

/** Files larger than this are refused before they are read: an API description or a recording is far smaller. */
const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

const ImportSource = z
  .union([z.object({ text: z.string().min(1) }), z.object({ path: z.string().min(1).describe('A file to read; relative paths are relative to the project folder, and agents may only read inside it.') })])
  .describe('The file contents as `text`, or a `path` to read them from.');

const ImportInput = z.object({
  source: ImportSource,
  collectionId: z.string().nullable().optional().describe('The collection to import under; the root of the tree when left out.'),
  name: z.string().optional().describe('A name for the imported collection instead of the one in the file.'),
});

async function importText(ctx: CommandContext, source: z.infer<typeof ImportSource>): Promise<string> {
  if ('text' in source) return source.text;
  const w = ws(ctx);
  const given = source.path.trim();
  let abs = path.isAbsolute(given) ? path.normalize(given) : path.resolve(w.path, given);
  if (ctx.caller === 'mcp') {
    const placed = await agentPath(w.path, given);
    if (placed.refused !== undefined) throw new QuiverError('INVALID_INPUT', `Agents may only import files inside the project folder; ${placed.refused}`);
    abs = placed.abs;
  }
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat?.isFile()) throw new QuiverError('INVALID_INPUT', `The file ${given} does not exist`);
  if (stat.size > MAX_IMPORT_BYTES) throw new QuiverError('INVALID_INPUT', `${given} is ${Math.round(stat.size / 1024 / 1024)} MB; files over ${MAX_IMPORT_BYTES / 1024 / 1024} MB are not imported`);
  return (await fs.readFile(abs, 'utf8')).replace(/^﻿/, '');
}

/**
 * Reads and converts the whole file before anything is saved, so a broken file leaves the
 * workspace as it was. Imports only add: collections, requests and environments are new.
 */
async function runImport(ctx: CommandContext, input: z.infer<typeof ImportInput>, convert: (text: string) => ImportResult) {
  const w = ws(ctx);
  const text = await importText(ctx, input.source);
  let result: ImportResult;
  try {
    result = convert(text);
  } catch (err) {
    if (err instanceof ImportError) throw new QuiverError('INVALID_INPUT', err.message);
    throw err;
  }
  const parentId = input.collectionId ?? null;
  if (parentId && !(await w.store.get<ApiCollection>(COLLECTIONS.collections, parentId))) throw new QuiverError('NOT_FOUND', `Collection ${parentId} not found`);
  const [root] = result.collections;
  if (root) {
    root.parentId = parentId;
    if (input.name?.trim()) root.name = input.name.trim();
  }
  const collections = result.collections.map((c) => ApiCollectionSchema.parse(c));
  const requests = result.requests.map((r) => ApiRequestSchema.parse(r));
  const environments = result.environments.map((e) => EnvironmentSchema.parse(e));
  // Parents before children, so the tree never shows a request without its collection.
  for (const c of collections) await w.store.put(COLLECTIONS.collections, c);
  for (const r of requests) await w.store.put(COLLECTIONS.requests, r);
  const savedEnvironments = [];
  for (const e of environments) savedEnvironments.push(await saveEnvironment(w, ctx.host, e, true));
  return {
    collectionId: root?.id ?? null,
    name: root?.name ?? null,
    requests: requests.length,
    collections: collections.length,
    environments: savedEnvironments.length,
    environmentIds: savedEnvironments.map((e) => e.id),
    skipped: result.skipped,
  };
}

const IMPORT_RESULT = 'Returns the new collection id, how many requests and environments were created, and what was found but not imported (`skipped`). A file that cannot be read is refused and nothing is saved; nothing that exists is changed.';

const importOpenApiCommand = defineCommand({
  id: 'api.import.openapi',
  title: 'Import from OpenAPI',
  description: `Imports an OpenAPI 3.0/3.1 or Swagger 2.0 document (JSON or YAML) as a collection: one collection per tag, one request per operation, the first server as the base URL, path parameters as {{variables}}, bodies from examples or the schema, security schemes as collection auth with credentials as {{variables}}. ${IMPORT_RESULT}`,
  scope: 'workspace',
  input: ImportInput,
  handler: (input, ctx) => runImport(ctx, input, importOpenApi),
});

const importPostmanCommand = defineCommand({
  id: 'api.import.postman',
  title: 'Import from Postman',
  description: `Imports a Postman Collection v2.1 (or v2.0) with its folders, requests, bodies and auth, its variables as an environment; or a Postman environment file. Pre-request and test scripts are listed in skipped, not imported. ${IMPORT_RESULT}`,
  scope: 'workspace',
  input: ImportInput,
  handler: (input, ctx) => runImport(ctx, input, importPostman),
});

const importInsomniaCommand = defineCommand({
  id: 'api.import.insomnia',
  title: 'Import from Insomnia',
  description: `Imports an Insomnia export, v4 (JSON) or v5 (YAML): the workspace's folders and requests, and its environments (each sub-environment with the base merged in). Templates like {{ _.host }} become {{host}}. ${IMPORT_RESULT}`,
  scope: 'workspace',
  input: ImportInput,
  handler: (input, ctx) => runImport(ctx, input, importInsomnia),
});

const importHarCommand = defineCommand({
  id: 'api.import.har',
  title: 'Import from HAR',
  description: `Imports the API calls of a HAR 1.2 recording (a browser's "Save all as HAR"), a collection per host. Page loads and repeated requests are left out, cookies are dropped, and credentials (Authorization, API key headers, token parameters, password fields) are replaced with {{variables}}. ${IMPORT_RESULT}`,
  scope: 'workspace',
  input: ImportInput.extend({ host: z.string().optional().describe('Only requests to this host; a leading dot (.example.com) includes its subdomains.') }),
  handler: (input, ctx) => runImport(ctx, input, (text) => importHar(text, { host: input.host })),
});

const ExportInput = z.object({ requestId: z.string().optional(), request: ApiRequestSchema.optional(), environmentId: z.string().nullable().optional() });

/**
 * What a request sends, ready for code: variables resolved, inheritance and a fresh cached OAuth token
 * applied (never a sign-in, a refresh or a token request for a copy), files as references. For agents, credentials and secret
 * variables are masked, as in `sent`: a command an agent asks for is one it reads, not one pasted.
 */
async function exportInput(ctx: CommandContext, input: z.infer<typeof ExportInput>): Promise<CodeInput> {
  const request = input.request ?? (input.requestId ? await requireRequest(ws(ctx), input.requestId) : null);
  if (!request) throw new QuiverError('INVALID_INPUT', 'Provide requestId or request');
  const vars = await resolveVariableMap(ws(ctx), ctx.host, input.environmentId);
  const written = resolveDeep(await withInheritance(ws(ctx), request), vars);
  const resolved = await applyOAuth(ctx, written, 'optional');
  const prepared = await prepareRequest(resolved);
  const wire = { method: prepared.method, url: prepared.url, headers: prepared.headers, bodyPreview: typeof prepared.body === 'string' ? prepared.body : null };
  const known = ctx.caller === 'mcp' ? await knownSecrets(ctx, resolved, input.environmentId) : null;
  const shown = known ? redactSent(wire, known) : wire;
  // A multipart text field is masked like a header: by its name, and wherever a secret the request resolved to appears.
  const fieldValue = (name: string, value: string) => (!known ? value : isSecretName(name) ? redactLiteral(value) : scrubText(value, known.values));
  const b = resolved.body;
  const body: CodeBody =
    b.type === 'form'
      ? {
          kind: 'form',
          fields: b.fields
            .filter((f) => f.enabled && f.key.trim())
            .map((f) => (f.kind === 'file' ? { name: f.key.trim(), file: f.value.trim(), type: f.contentType?.trim() || undefined, fileName: f.fileName?.trim() || undefined } : ([f.key, fieldValue(f.key, f.value)] as [string, string]))),
        }
      : b.type === 'binary'
        ? { kind: 'file', path: b.path.trim() }
        : shown.bodyPreview !== null && shown.bodyPreview !== ''
          ? { kind: 'text', text: shown.bodyPreview }
          : { kind: 'none' };
  return {
    method: shown.method,
    url: shown.url,
    headers: shown.headers,
    body,
    // Tools' own defaults differ from Quiver's (curl follows no redirects and has no time limit), so say what this request does.
    options: { ...effectiveSendOptions(request.options), timeoutMs: request.options?.timeoutMs },
  };
}

const exportCurl = defineCommand({
  id: 'api.export.curl',
  title: 'Copy as curl',
  description: 'Renders a request as a curl command for bash or zsh with variables resolved (api.export.code has curl for cmd.exe and PowerShell). OAuth 2.0 uses a fresh cached token only, never asking the token URL; without one the command has no auth. For agents, credentials and secret variables are masked in it.',
  scope: 'workspace',
  input: ExportInput,
  handler: async (input, ctx) => ({ command: toCode('curl', await exportInput(ctx, input)) }),
});

const exportCode = defineCommand({
  id: 'api.export.code',
  title: 'Copy as code',
  description: `Renders a request as code that sends it: ${CODE_TARGETS.map((t) => `${t.value} (${t.label})`).join(', ')}. Variables are resolved and files are referenced by path; for agents, credentials and secret variables are masked, as in api.export.curl.`,
  scope: 'workspace',
  input: ExportInput.extend({ target: z.enum(CODE_TARGETS.map((t) => t.value) as [CodeTarget, ...CodeTarget[]]) }),
  handler: async (input, ctx) => ({ target: input.target, code: toCode(input.target, await exportInput(ctx, input)) }),
});

const fileStat = defineCommand({
  id: 'api.file.stat',
  title: 'Look up a file for a request',
  description: 'Resolves a file path the way a request body does (relative to the workspace), with its size, and the path relative to the workspace when the file is inside it.',
  scope: 'workspace',
  hidden: true,
  input: z.object({ path: z.string() }),
  handler: async ({ path: given }, ctx) => {
    const w = ws(ctx);
    const trimmed = given.trim();
    if (!trimmed) return { exists: false, size: null, relative: null, abs: null };
    const abs = path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(w.path, trimmed);
    const back = path.relative(w.path, abs);
    const inside = Boolean(back) && !back.startsWith('..') && !path.isAbsolute(back);
    const stat = await fs.stat(abs).catch(() => null);
    return { exists: Boolean(stat?.isFile()), size: stat?.isFile() ? stat.size : null, relative: inside ? back.split(path.sep).join('/') : null, abs };
  },
});

const suggestName = defineCommand({
  id: 'api.request.suggestName',
  title: 'Suggest request name',
  description: 'Derives a display name from method and URL.',
  scope: 'global',
  hidden: true,
  input: z.object({ method: ApiRequestSchema.shape.method, url: z.string() }),
  handler: async (input) => ({ name: defaultRequestName(input) }),
});

export const apiModule = defineModule({
  id: 'api',
  onWorkspaceOpen: (w) => {
    historyReady.set(
      w.id,
      withHistory(w, () => tidyHistory(w)).catch((err) => console.warn(`[quiver] could not tidy the request history of ${w.path}: ${(err as Error).message}`)),
    );
  },
  onWorkspaceClose: (w) => {
    historyReady.delete(w.id);
    for (const live of runs.values()) if (live.workspaceId === w.id) live.controller.abort();
    for (const live of streams.values()) if (live.workspaceId === w.id) live.controller.abort();
  },
  collections: { [COLLECTIONS.requests]: ApiRequestSchema, [COLLECTIONS.collections]: ApiCollectionSchema, [COLLECTIONS.environments]: EnvironmentSchema },
  commands: [
    requestList,
    requestGet,
    requestCreate,
    requestSave,
    requestDuplicate,
    requestMove,
    requestDelete,
    requestSend,
    requestCancel,
    responseSave,
    cookieList,
    cookieSet,
    cookieDelete,
    cookieClear,
    oauthToken,
    oauthStatusCommand,
    oauthClear,
    graphqlIntrospect,
    graphqlSchema,
    collectionList,
    collectionGet,
    collectionSave,
    collectionCreate,
    collectionRename,
    collectionMove,
    collectionDelete,
    environmentList,
    environmentGet,
    environmentCreate,
    environmentSave,
    environmentDelete,
    environmentActive,
    environmentSetActive,
    variablesList,
    variablesSet,
    variablesDefine,
    historyList,
    historyGet,
    historyClear,
    collectionRun,
    collectionReorder,
    runGet,
    runCancel,
    streamRead,
    streamStop,
    runList,
    networkGet,
    networkSave,
    certificateList,
    certificateSave,
    certificateDelete,
    originsList,
    originsForget,
    importCurl,
    importOpenApiCommand,
    importPostmanCommand,
    importInsomniaCommand,
    importHarCommand,
    exportCurl,
    exportCode,
    fileStat,
    suggestName,
  ],
});
