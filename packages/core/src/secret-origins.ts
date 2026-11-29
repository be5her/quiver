import type { ApiRequest, KeyValue, RequestAuth } from './models/api';
import { requestWireVariables } from './models/api';
import { toHttpUrl } from './models/realtime';
import { originOf } from './origin';
import { MIN_SCRUB_LENGTH, isSecretName, requestSecretValues, urlSecretValues } from './redact';
import { usesVariables } from './variables';

/**
 * Secret origins: a secret (a secret variable, stored auth, an OAuth token, the cookie jar's cookies, a client
 * certificate, a project file) only goes on the wire to an origin the user sent such a secret to from Quiver on this
 * machine. An agent's call that would carry one anywhere else counts as changing data. The decisions here are
 * structural: what a request references and carries, never a match on values.
 */

/** The approval id of an origin (`originOf`'s form): base64url, so it holds no `:` and reads back as the origin. */
export function secretOriginId(origin: string): string {
  return btoa(origin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The origin an approval id stands for, or null when it is not one `secretOriginId` made. */
export function originFromSecretOriginId(id: string): string | null {
  let decoded: string;
  try {
    decoded = atob(id.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return null;
  }
  return originOf(decoded) === decoded && secretOriginId(decoded) === id ? decoded : null;
}

/**
 * What a request puts on the wire that is secret: anywhere at all, in its body, and in which headers (lower-case
 * names, as they go out). `credentials` is the part that makes the user's send trust the origin it addressed: a
 * secret variable it references, an OAuth 2.0 token, or credentials stored in it or inherited (a file alone is not).
 */
export interface SecretMaterial {
  any: boolean;
  credentials: boolean;
  body: boolean;
  headers: Set<string>;
}

/** Whether a request's body goes on the wire: never for GET, HEAD and OPTIONS (a GraphQL query then goes in the URL). */
export function requestBodyIsSent(request: Pick<ApiRequest, 'method' | 'body'>): boolean {
  if (request.body.type === 'graphql') return true;
  return !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
}

/**
 * Whether a request attaches a file: a binary body, or an enabled form field of kind file, in a body that is sent (a
 * GET, HEAD or OPTIONS leaves its body out, so a file left in it goes nowhere).
 */
export function requestAttachesFile(request: Pick<ApiRequest, 'method' | 'body'>): boolean {
  if (!requestBodyIsSent(request)) return false;
  const b = request.body;
  if (b.type === 'binary') return true;
  return b.type === 'form' && b.fields.some((f) => f.enabled && f.key.trim() && f.kind === 'file');
}

function namesSecret(value: unknown, secretNames: ReadonlySet<string>): boolean {
  for (const name of usesVariables(value)) if (secretNames.has(name)) return true;
  return false;
}

/** The header an auth adds, lower-case, when it adds one. */
function authHeader(auth: RequestAuth | ApiRequest['auth']): string | null {
  switch (auth.type) {
    case 'bearer':
    case 'basic':
    case 'oauth2':
      return 'authorization';
    case 'apikey':
      return auth.in === 'header' && auth.key.trim() ? auth.key.trim().toLowerCase() : null;
    default:
      return null;
  }
}

/**
 * The secret material of a request: `request` with its collection's inheritance merged and before its variables are
 * resolved, `resolved` the same after resolution, `secretNames` the variables that resolve to a secret
 * (`secretNamesIn`). It carries one when it references a secret variable on the wire, uses OAuth 2.0 (a cached token
 * goes along), has literal credentials (`requestSecretValues`, what is sent only) or attaches a file. Only what goes
 * on the wire counts: disabled rows, and a body a GET or HEAD does not send, do not. Header names are the resolved
 * ones (`{{h}}: {{token}}` holds a secret in the header `h` resolves to). The cookie jar and client certificates are
 * per hop and not part of it.
 */
export function requestSecretMaterial(request: ApiRequest, resolved: ApiRequest, secretNames: ReadonlySet<string>): SecretMaterial {
  const bodySent = requestBodyIsSent(request);
  const wire = bodySent ? request : { ...request, body: { type: 'none' as const } };
  const references = [...requestWireVariables(wire)].some((name) => secretNames.has(name));
  const b = request.body;
  const bodyFields = b.type === 'form' ? b.fields.filter((f) => f.enabled).map((f) => [f.key, f.value, f.fileName, f.contentType]) : b.type === 'urlencoded' ? b.fields.filter((f) => f.enabled).map((f) => [f.key, f.value]) : b;
  const body = bodySent && (requestAttachesFile(request) || namesSecret(bodyFields, secretNames));
  const headers = new Set<string>();
  for (const [i, row] of request.headers.entries()) {
    const out = resolved.headers[i] ?? row;
    if (!row.enabled || !out.key.trim()) continue;
    if (namesSecret([row.key, row.value], secretNames) || (isSecretName(out.key) && out.value.trim())) headers.add(out.key.trim().toLowerCase());
  }
  const fromAuth = authHeader(resolved.auth);
  if (fromAuth) headers.add(fromAuth);
  const credentials = references || request.auth.type === 'oauth2' || requestSecretValues(resolved, { sentOnly: true }).length > 0;
  return { any: credentials || body, credentials, body, headers };
}

/** A realtime connection's parts that go on the wire. */
export interface ConnectionWire {
  url: string;
  headers: KeyValue[];
  auth: RequestAuth;
  body: string;
  /** The body goes only with an event stream opened by POST. */
  kind?: 'websocket' | 'sse';
  method?: 'GET' | 'POST';
}

/**
 * Whether a realtime connection carries a secret: its URL, enabled headers, auth or body (when it is sent: an event
 * stream by POST) reference a secret variable, or it has stored auth (a token, a password, an API key value), a
 * credential header with a value, a password in its URL or a credential query parameter. Pass it before its variables
 * are resolved, and `resolved`, the same after, so a header or URL that only resolves to a credential counts too.
 */
export function connectionCarriesSecrets(conn: ConnectionWire, secretNames: ReadonlySet<string>, resolved?: Pick<ConnectionWire, 'url' | 'headers'>): boolean {
  const headers = conn.headers.filter((h) => h.enabled && h.key.trim());
  const body = conn.kind === 'sse' && conn.method === 'POST' ? conn.body : '';
  if (namesSecret([conn.url, headers.map((h) => [h.key, h.value]), conn.auth, body], secretNames)) return true;
  const auth = conn.auth;
  if ((auth.type === 'bearer' && auth.token.trim()) || (auth.type === 'basic' && auth.password.trim()) || (auth.type === 'apikey' && auth.value.trim())) return true;
  const credentialHeader = (rows: KeyValue[]) => rows.some((h) => h.enabled && isSecretName(h.key) && h.value.trim());
  // As http(s), the way it connects: a URL written without a scheme (`user:pass@host/ws`) holds a password too.
  const inUrl = (url: string) => urlSecretValues(toHttpUrl(url)).some((v) => v.trim());
  if (credentialHeader(headers) || inUrl(conn.url)) return true;
  return resolved ? credentialHeader(resolved.headers) || inUrl(resolved.url) : false;
}

/** Whether a text (a realtime message) references a secret variable. */
export function textUsesSecret(text: string, secretNames: ReadonlySet<string>): boolean {
  return namesSecret(text, secretNames);
}

/** A redirect hop as `hopCarriesKnownSecret` reads it: its URL, whether it sends the body again, its own headers. */
export interface RedirectHopWire {
  url: string;
  bodyResent: boolean;
  headers: readonly [string, string][];
}

/**
 * Whether a redirect hop, after a hop of the same send carried secret material, still carries something secret of
 * the request's: the body sent again (a 307 or 308) when it was secret material or a file (`bodySecret`), or a known
 * secret value of the send (`values`, those it scrubs: resolved secret variables, stored or inherited credentials, the
 * OAuth 2.0 token, URL passwords) in the hop's URL, raw or decoded, or in a header that went along. The user's cookies
 * and a client certificate are the caller's to tell. Values shorter than `MIN_SCRUB_LENGTH` are not looked for, as
 * they are not scrubbed either.
 */
export function hopCarriesKnownSecret(hop: RedirectHopWire, request: { bodySecret: boolean; values: readonly string[] }): boolean {
  if (hop.bodyResent && request.bodySecret) return true;
  const values = [...new Set(request.values.map((v) => v.trim()))].filter((v) => v.length >= MIN_SCRUB_LENGTH);
  if (!values.length) return false;
  const texts = [...urlReadings(hop.url), ...hop.headers.map(([, value]) => value)];
  return values.some((value) => texts.some((text) => text.includes(value)));
}

/** How often a URL is decoded again: a URL kept in a `next` or `return_to` parameter is encoded once more each time. */
const URL_DECODE_ROUNDS = 3;

/**
 * A URL as written and as it reads decoded, once and again (a URL carried inside a parameter of another), each also
 * with `+` as a space. Escapes are decoded run by run, so one stray `%` does not keep the rest from being read.
 */
function urlReadings(url: string): Set<string> {
  const decodeRuns = (text: string) =>
    text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  const readings = new Set<string>();
  for (const start of [url, url.replace(/\+/g, ' ')]) {
    let text = start;
    for (let round = 0; round <= URL_DECODE_ROUNDS; round++) {
      readings.add(text);
      const next = decodeRuns(text);
      if (next === text) break;
      text = next;
    }
  }
  return readings;
}
