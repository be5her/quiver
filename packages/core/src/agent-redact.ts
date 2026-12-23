import { QuiverError } from './errors';
import { maskCookie, maskCookieHeader } from './history-response';
import type { ApiAuth, ApiCollection, ApiRequest, FormField, KeyValue, RequestBody } from './models/api';
import type { McpServer, McpServerDraft } from './models/mcp';
import type { MockCapturedRequest, MockFallback, MockReplayResult, MockRoute, MockRouteDraft, MockServer, MockServerDraft } from './models/mock';
import type { RealtimeConnection, RealtimeConnectionDraft } from './models/realtime';
import type { RunnerScript } from './models/runner';
import {
  REDACTED,
  isSecretName,
  redactAuth,
  redactHeaderValue,
  redactLiteral,
  redactStoredRequest,
  redactUrl,
  scrubCode,
  scrubDeep,
  scrubSecrets,
  scrubText,
  secretMatcher,
  urlScrubValues,
} from './redact';

// What agents read of the definitions saved with a project (requests, collections, MCP servers, realtime connections,
// mock servers, runner tasks and scripts) and of what a mock server captured: the credentials typed into them masked, and the way
// back (`restoreMasked*`): a definition an agent read and saves again keeps the credentials it could not see, as long
// as nothing that decides where they go or what uses them changed.

/** The query parameter an API key auth puts its key in, when it does: also a credential in the URL and the params. */
function keyInQuery(auth: ApiAuth | undefined): string | null {
  return auth?.type === 'apikey' && auth.in === 'query' && auth.key?.trim() ? auth.key.trim().toLowerCase() : null;
}

/** The value a row shows an agent: masked when its name says it carries a credential, otherwise with the credentials of the URLs in it masked (`DATABASE_URL=postgres://u:p@h`). */
type RowMask<R> = (row: R) => string;

const headerMask: RowMask<KeyValue> = (row) => (isSecretName(row.key ?? '') ? redactHeaderValue(row.key, row.value ?? '') : scrubText(row.value ?? ''));
const literalMask: RowMask<KeyValue> = (row) => (isSecretName(row.key ?? '') ? redactLiteral(row.value ?? '') : scrubText(row.value ?? ''));

function maskRows<R extends KeyValue>(rows: R[], mask: RowMask<R>): R[] {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    const value = mask(row);
    return value === row.value ? row : { ...row, value };
  });
}

/** Rows (headers, parameters, env entries) with the values of those named like a credential masked, and the URL credentials in the others; `Authorization` keeps its scheme with `header`. */
export function redactSecretRows<R extends KeyValue>(rows: R[], header = false): R[] {
  return maskRows(rows, (header ? headerMask : literalMask) as RowMask<R>);
}

/** A collection as an agent reads it: the credentials in its base URL, headers and auth masked. */
export function redactCollection<T extends ApiCollection>(collection: T): T {
  if (!collection || typeof collection !== 'object') return collection;
  const key = keyInQuery(collection.auth);
  return {
    ...collection,
    baseUrl: typeof collection.baseUrl === 'string' ? redactUrl(collection.baseUrl, { names: key ? [key] : [] }) : collection.baseUrl,
    headers: redactSecretRows(collection.headers, true),
    auth: collection.auth ? redactAuth(collection.auth) : collection.auth,
  };
}

/** The connection fields that carry credentials, shared by MCP servers and realtime connections. */
interface Endpoint {
  url?: string;
  headers?: KeyValue[];
  auth?: ApiAuth;
  error?: string | null;
}

function redactEndpoint<T extends Endpoint>(item: T, values: string[]): T {
  const key = keyInQuery(item.auth);
  const out: T = { ...item };
  if (typeof item.url === 'string') out.url = redactUrl(item.url, { names: key ? [key] : [], values });
  if (item.headers) out.headers = redactSecretRows(item.headers, true);
  if (item.auth) out.auth = redactAuth(item.auth);
  if (typeof item.error === 'string') out.error = scrubText(item.error, values);
  return out;
}

/** What a connected server announced of itself (remote-supplied), present on a summary. */
interface McpAnnounced {
  serverInfo?: unknown;
  capabilities?: unknown;
  instructions?: string | null;
}

/**
 * An MCP server (a definition or a summary) as an agent reads it: the values of its credential `env` entries, its
 * credential headers, its auth and the credentials in its URL masked; the URL credentials and `values` (the secrets it
 * resolves to) scrubbed from its command line, its `error` and what the server announced of itself.
 */
export function redactMcpServer<T extends McpServerDraft & McpAnnounced & { error?: string | null }>(server: T, values: string[] = []): T {
  if (!server || typeof server !== 'object') return server;
  const matcher = secretMatcher(values);
  const out = redactEndpoint(server, values);
  if (server.env) out.env = redactSecretRows(server.env);
  if (typeof server.command === 'string') out.command = scrubText(server.command, matcher);
  if (Array.isArray(server.args)) out.args = server.args.map((a) => scrubText(a, matcher));
  if (typeof server.cwd === 'string') out.cwd = scrubText(server.cwd, matcher);
  for (const field of ['serverInfo', 'capabilities', 'instructions'] as const) if (server[field] != null) (out as McpAnnounced)[field] = scrubDeep(server[field], matcher) as never;
  return out;
}

/** A realtime connection (a definition or a summary) as an agent reads it, like an MCP server, its last event id scrubbed too; its saved messages are templates and stay. */
export function redactRealtimeConnection<T extends RealtimeConnectionDraft & { error?: string | null; lastEventId?: string | null }>(connection: T, values: string[] = []): T {
  if (!connection || typeof connection !== 'object') return connection;
  const out = redactEndpoint(connection, values);
  if (typeof connection.lastEventId === 'string') out.lastEventId = scrubText(connection.lastEventId, values);
  return out;
}

export function redactMockRoute<T extends MockRouteDraft>(route: T): T {
  if (!route || typeof route !== 'object' || !route.headers) return route;
  return { ...route, headers: redactSecretRows(route.headers, true) };
}

function redactFallback(fallback: MockFallback): MockFallback {
  if (fallback?.type === 'respond') return { ...fallback, headers: redactSecretRows(fallback.headers, true) };
  if (fallback?.type === 'forward') return { ...fallback, url: redactUrl(fallback.url) };
  return fallback;
}

/** A mock server (a definition or a summary) as an agent reads it: route and fallback headers named like a credential, and the forward URL's credentials, masked. */
export function redactMockServer<T extends MockServerDraft & { error?: string | null }>(server: T): T {
  if (!server || typeof server !== 'object') return server;
  const out: T = { ...server };
  if (server.routes) out.routes = server.routes.map(redactMockRoute);
  if (server.fallback) out.fallback = redactFallback(server.fallback);
  if (typeof server.error === 'string') out.error = scrubText(server.error, server.fallback?.type === 'forward' ? urlScrubValues(server.fallback.url) : []);
  return out;
}

/** Headers as a server received or sent them: credential ones masked (`Authorization` keeps its scheme), `Cookie` and `Set-Cookie` with names kept and values masked. */
export function redactWireHeaders(headers: [string, string][], values: string[] = []): [string, string][] {
  if (!Array.isArray(headers)) return headers;
  const matcher = secretMatcher(values);
  return headers.map(([name, value]): [string, string] => {
    const lower = name.trim().toLowerCase();
    if (lower === 'set-cookie') return [name, maskCookie(value)];
    if (lower === 'cookie') return [name, maskCookieHeader(value)];
    if (isSecretName(name)) return [name, redactHeaderValue(name, value)];
    return [name, /^(content-)?location$/.test(lower) ? redactUrl(value, { matcher }) : scrubSecrets(value, matcher)];
  });
}

/** The credentials a captured request carried: its credential headers (without the scheme), its cookies, its credential query parameters and URL password. */
export function capturedSecretValues(request: Pick<MockCapturedRequest, 'headers' | 'url' | 'query'>): string[] {
  const out: string[] = [];
  for (const [name, value] of request.headers ?? []) {
    const lower = name.trim().toLowerCase();
    if (lower === 'cookie') {
      for (const pair of value.split(';')) {
        const eq = pair.indexOf('=');
        if (eq >= 0) out.push(pair.slice(eq + 1).trim());
      }
    } else if (isSecretName(name)) {
      out.push(/^(proxy-)?authorization$/.test(lower) ? value.replace(/^\s*[A-Za-z][\w-]*[ \t]+/, '') : value);
    }
  }
  for (const [name, value] of Object.entries(request.query ?? {})) if (isSecretName(name)) out.push(String(value));
  if (typeof request.url === 'string') out.push(...urlScrubValues(request.url));
  return out.map((v) => v.trim()).filter(Boolean);
}

/**
 * A captured request as an agent reads it: its credential headers, cookies (sent and set), credential query parameters
 * and URL credentials masked, and those values (and `values`: the workspace's known secrets) scrubbed from its bodies,
 * the answer's included.
 */
export function redactCapturedRequest<T extends MockCapturedRequest>(request: T, values: string[] = []): T {
  if (!request || typeof request !== 'object') return request;
  const known = [...capturedSecretValues(request), ...values];
  const matcher = secretMatcher(known);
  const text = (body: string, encoding: 'utf8' | 'base64') => (encoding === 'utf8' ? scrubText(body, matcher) : body);
  return {
    ...request,
    url: typeof request.url === 'string' ? redactUrl(request.url, { matcher }) : request.url,
    path: typeof request.path === 'string' ? scrubSecrets(request.path, matcher) : request.path,
    query: request.query && Object.fromEntries(Object.entries(request.query).map(([name, value]) => [name, isSecretName(name) ? redactLiteral(String(value)) : scrubSecrets(String(value), matcher)])),
    headers: redactWireHeaders(request.headers, known),
    body: text(request.body, request.bodyEncoding),
    response: request.response && { ...request.response, headers: redactWireHeaders(request.response.headers, known), body: text(request.response.body, request.response.bodyEncoding) },
  };
}

/** What a replay got back, as an agent reads it: the URL's credentials, credential headers and cookies masked, `values` scrubbed from the headers and body. */
export function redactReplayResult<T extends MockReplayResult>(result: T, values: string[] = []): T {
  if (!result || typeof result !== 'object') return result;
  return {
    ...result,
    url: redactUrl(result.url, { values }),
    headers: redactWireHeaders(result.headers, values),
    body: result.bodyEncoding === 'utf8' ? scrubSecrets(result.body, values) : result.body,
  };
}

/** A runner task as an agent reads it: the values of its credential-named env entries masked, and the URL credentials in its command and other env values. */
export function redactRunnerTask<T extends { command?: string; env?: KeyValue[] }>(task: T): T {
  if (!task || typeof task !== 'object') return task;
  const out: T = { ...task };
  if (typeof task.command === 'string') out.command = scrubText(task.command);
  if (task.env) out.env = redactSecretRows(task.env);
  return out;
}

/**
 * A runner script as an agent reads it: the URL credentials in its code, arguments and interpreter command masked, and
 * what only names one (`?token=${token}`, `$TOKEN`, `%s`, `{token}`) left alone (`scrubCode`).
 */
export function redactRunnerScript<T extends { code?: string; args?: string[]; interpreter?: string[] }>(script: T): T {
  if (!script || typeof script !== 'object') return script;
  const out: T = { ...script };
  if (typeof script.code === 'string') out.code = scrubCode(script.code);
  if (Array.isArray(script.args)) out.args = script.args.map(scrubCode);
  if (Array.isArray(script.interpreter)) out.interpreter = script.interpreter.map(scrubCode);
  return out;
}

// ---------- the way back ----------
//
// One rule for every kind of definition: what an agent saves back is compared with what it was shown (the redacted
// form of the stored item). When everything that decides where the credentials go or what uses them is unchanged
// (the URL, the collection, the command, the kind of auth and its token URL...), each mask still sitting in the same
// slot (the same row, by id and position among rows of that id, under the same key and not newly enabled; the same
// auth field) gets the stored value back. When any of it changed, nothing is restored: the masks are saved as written
// and the user enters those credentials again. The save commands' descriptions tell agents so. Runner scripts are the
// exception (`restoreMaskedRunnerScript`): a save that would put a mask in place of code is refused.

/** JSON with the keys of every object sorted: a file written with another key order is the same item. */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
/** A field a partial draft leaves out keeps the stored value, so it counts as unchanged. */
const kept = (incoming: unknown, shown: unknown) => incoming === undefined || same(incoming, shown);

/**
 * A partial draft made whole with what the agent was shown for the fields it left out. A save merges a draft over
 * the stored item, so a field left out would otherwise keep its stored secret whatever else the draft changed (a new
 * URL with the headers left out, a new command with `env` left out). Whole, the fields left out are judged like the
 * rest: restored when nothing that matters changed, saved as the masks when something did.
 */
function whole<T extends object>(shown: object, incoming: T): T {
  const given = Object.fromEntries(Object.entries(incoming).filter(([, value]) => value !== undefined));
  return { ...shown, ...given } as T;
}

/**
 * Rows an agent saves, with the stored value back in each one that still shows the mask the agent was shown for it:
 * the stored row of the same id (the n-th of that id for the n-th of that id), under the same key (and kind), not
 * turned on when it was off.
 */
function restoreRows<R extends KeyValue & { kind?: string }>(existing: R[] | undefined, shown: R[] | undefined, incoming: R[] | undefined): R[] | undefined {
  if (!Array.isArray(existing) || !Array.isArray(shown) || !Array.isArray(incoming)) return incoming;
  const seen = new Map<string, number>();
  return incoming.map((row) => {
    const n = seen.get(row.id) ?? 0;
    seen.set(row.id, n + 1);
    let index = -1;
    for (let i = 0, k = 0; i < existing.length; i++) {
      if (existing[i].id !== row.id) continue;
      if (k++ === n) {
        index = i;
        break;
      }
    }
    if (index < 0) return row;
    const old = existing[index];
    const was = shown[index];
    if (old.key !== row.key || old.kind !== row.kind || (row.enabled && !old.enabled)) return row;
    return was.value !== old.value && row.value === was.value ? { ...row, value: old.value } : row;
  });
}

/** What of an auth decides where its credential goes: its kind, an API key's name and place, OAuth 2.0's token and authorize URLs (as shown). */
function authShape(auth: ApiAuth | undefined): unknown {
  if (!auth) return null;
  const shown = redactAuth(auth);
  switch (shown.type) {
    case 'apikey':
      return [shown.type, shown.key, shown.in];
    case 'oauth2':
      return [shown.type, shown.tokenUrl, shown.authUrl ?? null];
    default:
      return [shown.type];
  }
}

/** An auth's credential back where the saved one still shows its mask; call only once the shape is the same. */
function restoreAuth<T extends ApiAuth>(existing: ApiAuth | undefined, incoming: T): T {
  if (!existing || !incoming || existing.type !== incoming.type) return incoming;
  const shown = redactAuth(existing) as Record<string, unknown>;
  const stored = existing as Record<string, unknown>;
  const out = { ...incoming } as Record<string, unknown>;
  for (const field of ['token', 'password', 'value', 'clientSecret', 'tokenUrl', 'authUrl']) {
    if (typeof stored[field] === 'string' && shown[field] !== stored[field] && out[field] === shown[field]) out[field] = stored[field];
  }
  return out as T;
}

function restoreBody(existing: RequestBody | undefined, shown: RequestBody | undefined, incoming: RequestBody): RequestBody {
  if (!existing || !shown || !incoming || existing.type !== incoming.type || (incoming.type !== 'urlencoded' && incoming.type !== 'form')) return incoming;
  const fields = restoreRows((existing as { fields: FormField[] }).fields, (shown as { fields: FormField[] }).fields, incoming.fields as FormField[]);
  return { ...incoming, fields } as RequestBody;
}

/**
 * A request an agent saves, with the credentials it was shown masked (`redactStoredRequest`) taken from the stored one
 * of the same id: only while its URL, its collection (whose base URL and auth it inherits) and its kind of auth (an API
 * key's name and place, OAuth 2.0's URLs) are as shown. Otherwise it is saved as written, masks and all.
 */
export function restoreMaskedRequest<T extends ApiRequest>(existing: ApiRequest | undefined, incoming: T): T {
  if (!existing || !incoming || existing.id !== incoming.id) return incoming;
  const shown = redactStoredRequest(existing);
  if (incoming.url !== shown.url || (incoming.collectionId ?? null) !== (existing.collectionId ?? null) || !same(authShape(incoming.auth), authShape(existing.auth))) return incoming;
  return {
    ...incoming,
    url: existing.url,
    headers: restoreRows(existing.headers, shown.headers, incoming.headers) ?? incoming.headers,
    params: restoreRows(existing.params, shown.params, incoming.params) ?? incoming.params,
    body: restoreBody(existing.body, shown.body, incoming.body),
    auth: restoreAuth(existing.auth, incoming.auth),
  };
}

/** A collection an agent saves, like a request: only while its base URL, its parent and its kind of auth are as shown. */
export function restoreMaskedCollection<T extends ApiCollection>(existing: ApiCollection | undefined, incoming: T): T {
  if (!existing || !incoming || existing.id !== incoming.id) return incoming;
  const shown = redactCollection(existing);
  if (!same(incoming.baseUrl, shown.baseUrl) || (incoming.parentId ?? null) !== (existing.parentId ?? null) || !same(authShape(incoming.auth), authShape(existing.auth))) return incoming;
  return {
    ...incoming,
    baseUrl: existing.baseUrl,
    headers: restoreRows(existing.headers, shown.headers, incoming.headers) ?? incoming.headers,
    auth: incoming.auth && restoreAuth(existing.auth, incoming.auth),
  };
}

function restoreEndpoint<T extends Endpoint>(existing: Endpoint, shown: Endpoint, incoming: T): T {
  const out: T = { ...incoming };
  if (incoming.url !== undefined) out.url = existing.url;
  if (incoming.headers) out.headers = restoreRows(existing.headers, shown.headers, incoming.headers);
  if (incoming.auth) out.auth = restoreAuth(existing.auth, incoming.auth);
  return out;
}

const endpointKept = (existing: Endpoint, shown: Endpoint, incoming: Endpoint) => kept(incoming.url, shown.url) && (incoming.auth === undefined || same(authShape(incoming.auth), authShape(existing.auth)));

/**
 * An MCP server draft an agent saves (only the fields it gives), with the masks it was shown back to the stored values
 * in the same place: only while its transport, command, arguments, folder, URL, kind of auth and whole `env` list are
 * as shown (`values`: the secrets its reads were scrubbed with). An added, removed, reordered or changed env row
 * (`NODE_OPTIONS=--require ./x.js`, `LD_PRELOAD`, `PATH`, `HTTPS_PROXY`) changes what runs with the secrets, so then
 * nothing is restored.
 */
export function restoreMaskedMcpServer<T extends McpServerDraft>(existing: McpServer | undefined, incoming: T, values: string[] = []): T {
  if (!existing || !incoming || incoming.id !== existing.id) return incoming;
  const shown = redactMcpServer(existing, values);
  incoming = whole(shown, incoming);
  const unchanged = endpointKept(existing, shown, incoming) && kept(incoming.transport, shown.transport) && kept(incoming.command, shown.command) && kept(incoming.args, shown.args) && kept(incoming.cwd, shown.cwd) && kept(incoming.env, shown.env);
  if (!unchanged) return incoming;
  const out = restoreEndpoint(existing, shown, incoming);
  if (incoming.command !== undefined) out.command = existing.command;
  if (incoming.args !== undefined) out.args = existing.args;
  if (incoming.cwd !== undefined) out.cwd = existing.cwd;
  if (incoming.env) out.env = restoreRows(existing.env, shown.env, incoming.env);
  return out;
}

/** A realtime connection draft an agent saves, like an MCP server's: only while its URL, kind and kind of auth are as shown. */
export function restoreMaskedRealtimeConnection<T extends RealtimeConnectionDraft>(existing: RealtimeConnection | undefined, incoming: T, values: string[] = []): T {
  if (!existing || !incoming || incoming.id !== existing.id) return incoming;
  const shown = redactRealtimeConnection(existing, values);
  incoming = whole(shown, incoming);
  if (!endpointKept(existing, shown, incoming) || !kept(incoming.kind, shown.kind)) return incoming;
  return restoreEndpoint(existing, shown, incoming);
}

/** A mock route an agent saves: its headers back where the route (same id) still shows the masks. */
export function restoreMaskedMockRoute<T extends MockRouteDraft>(existing: MockRoute | undefined, incoming: T): T {
  if (!existing || !incoming || incoming.id !== existing.id || !incoming.headers) return incoming;
  return { ...incoming, headers: restoreRows(existing.headers, redactMockRoute(existing).headers, incoming.headers) };
}

/**
 * A mock server draft an agent saves: only while its fallback keeps its kind and (forwarding) its URL as shown, route
 * headers by route (id, then position among routes of that id) and the fallback's headers or URL.
 */
export function restoreMaskedMockServer<T extends MockServerDraft>(existing: MockServer | undefined, incoming: T): T {
  if (!existing || !incoming || incoming.id !== existing.id) return incoming;
  const shown = redactMockServer(existing);
  incoming = whole(shown, incoming);
  const fallback = incoming.fallback;
  if (fallback && (fallback.type !== shown.fallback.type || (fallback.type === 'forward' && shown.fallback.type === 'forward' && fallback.url !== shown.fallback.url))) return incoming;
  const out: T = { ...incoming };
  if (incoming.routes) {
    const seen = new Map<string, number>();
    out.routes = incoming.routes.map((route) => {
      const n = seen.get(route.id ?? '') ?? 0;
      seen.set(route.id ?? '', n + 1);
      return restoreMaskedMockRoute(existing.routes.filter((r) => r.id === route.id)[n], route);
    });
  }
  if (fallback?.type === 'respond' && existing.fallback.type === 'respond' && shown.fallback.type === 'respond') out.fallback = { ...fallback, headers: restoreRows(existing.fallback.headers, shown.fallback.headers, fallback.headers) ?? fallback.headers };
  if (fallback?.type === 'forward' && existing.fallback.type === 'forward') out.fallback = { ...fallback, url: existing.fallback.url };
  return out;
}

/**
 * A runner task draft an agent saves: only while its command, folder, env profile and whole `env` list (no row added,
 * removed, reordered or changed) are as shown, the values of its env entries back where the same row still shows the mask.
 */
export function restoreMaskedRunnerTask<T extends { id?: string; command?: string; cwd?: string; envProfile?: string; env?: KeyValue[] }>(
  existing: { id: string; command: string; cwd?: string; envProfile?: string; env: KeyValue[] } | undefined,
  incoming: T,
): T {
  if (!existing || !incoming || incoming.id !== existing.id) return incoming;
  const shown = redactRunnerTask(existing);
  incoming = whole(shown, incoming);
  const unchanged = kept(incoming.command, shown.command) && kept(incoming.cwd, existing.cwd ?? '') && (incoming.envProfile === undefined || (incoming.envProfile.trim() || undefined) === (existing.envProfile || undefined)) && kept(incoming.env, shown.env);
  if (!unchanged) return incoming;
  const out: T = { ...incoming };
  if (incoming.command !== undefined) out.command = existing.command;
  if (incoming.env) out.env = restoreRows(existing.env, shown.env, incoming.env);
  return out;
}

/**
 * A runner script draft an agent saves, unlike the other definitions never with a mask in place of what the user had:
 * code has no history here, so a credential written over is gone. A field it did not send stays out of the draft (the
 * save keeps the stored one), one it sends back as it was shown is the stored one, and one that would put a mask
 * somewhere new is refused.
 */
export function restoreMaskedRunnerScript<T extends Partial<RunnerScript>>(existing: RunnerScript | undefined, incoming: T): T {
  const stored = existing && incoming.id === existing.id ? existing : undefined;
  const shown = stored && redactRunnerScript(stored);
  const out: Record<string, unknown> = { ...incoming };
  for (const field of ['code', 'args', 'interpreter'] as const) {
    if (incoming[field] === undefined) continue;
    if (stored && same(incoming[field], shown![field])) out[field] = stored[field];
    // Masks the user's own text holds (a script that prints some) may stay on their line.
    else if (maskedLines(incoming[field]!).some((line) => !maskedLines(stored?.[field] ?? []).includes(line))) {
      throw new QuiverError(
        'INVALID_INPUT',
        `Not saved: ${field} holds the mask ${REDACTED}, which stands for a credential you were not shown, and saving it would replace the credential with the mask. ${
          stored ? `Leave ${field} out to keep it as it is, or write that part without the credential, such as a variable of an env profile` : 'Write the script without the credential, such as with a variable of an env profile'
        }; or ask the user to make this change in Quiver.`,
      );
    }
  }
  return out as T;
}

/** The lines (of code) or entries (of a list) that hold a mask. */
function maskedLines(value: string | string[]): string[] {
  return (typeof value === 'string' ? value.split(/\r?\n/) : value).filter((line) => line.includes(REDACTED));
}

/** A proxy URL an agent saves: the stored one when it is exactly what the agent was shown (its password masked), otherwise as written. */
export function restoreMaskedProxyUrl(existing: string | undefined, incoming: string): string {
  return typeof existing === 'string' && typeof incoming === 'string' && incoming === redactUrl(existing) ? existing : incoming;
}

// ---------- what a save dropped ----------

/** Every string of an item by where it sits: `url`, `auth.token`, `headers.Authorization` (a row by its key), `args[1]`. */
function slotsOf(value: unknown, path: string, out: Map<string, Set<string>>, depth = 0): void {
  if (depth > 12) return;
  if (typeof value === 'string') {
    const set = out.get(path) ?? new Set<string>();
    set.add(value);
    out.set(path, set);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const join = (name: string) => (path ? `${path}.${name}` : name);
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      const key = item && typeof item === 'object' && typeof (item as { key?: unknown }).key === 'string' ? (item as { key: string }).key.trim() : null;
      slotsOf(item, key ? join(key) : `${path}[${i}]`, out, depth + 1);
    });
    return;
  }
  const row = typeof (value as { key?: unknown }).key === 'string' && 'value' in value;
  for (const [name, inner] of Object.entries(value as Record<string, unknown>)) {
    if (row && (name === 'key' || name === 'id')) continue;
    slotsOf(inner, row && name === 'value' ? path : join(name), out, depth + 1);
  }
}

/**
 * The slots of a definition an agent saved whose stored secret was replaced by the mask: each one that holds the mask
 * (••••••••) now and did not hold that same text before. What a save that restored nothing (a gate field changed) or
 * could not place a mask leaves behind, for the agent to tell the user to enter those credentials again.
 */
export function secretsDropped(stored: unknown, saved: unknown): string[] {
  if (!stored || !saved) return [];
  const before = new Map<string, Set<string>>();
  const after = new Map<string, Set<string>>();
  slotsOf(stored, '', before);
  slotsOf(saved, '', after);
  const out: string[] = [];
  for (const [slot, values] of after) {
    if ([...values].some((v) => v.includes(REDACTED) && !before.get(slot)?.has(v))) out.push(slot);
  }
  return out;
}

/** A save result with `secretsDropped` added for an agent when the save replaced stored secrets with masks. */
export function withSecretsDropped<T extends object>(result: T, stored: unknown, saved: unknown): T & { secretsDropped?: string[] } {
  const dropped = secretsDropped(stored, saved);
  return dropped.length ? { ...result, secretsDropped: dropped } : result;
}

/** Whether a request holds literal credentials (typed in, not `{{variables}}`) that would go wherever it is moved: anything an agent's read of it masks. */
export function requestHoldsLiteralCredentials(request: ApiRequest): boolean {
  return !same(redactStoredRequest(request), request);
}

/** Whether a collection holds literal credentials in its base URL, headers or auth that its requests send wherever it is moved. */
export function collectionHoldsLiteralCredentials(collection: ApiCollection): boolean {
  return !same(redactCollection(collection), collection);
}
