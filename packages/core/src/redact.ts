import type { ApiAuth, ApiRequest, ApiResponse, FormField, HistoryEntry, KeyValue, RequestBody } from './models/api';
import { findVariableSpans } from './variables';

/** What a masked credential reads as. The same marker environments use for secrets shown to agents. */
export const REDACTED = '••••••••';

/**
 * Shorter values are not scrubbed out of a text by value: they would match half of it (`ab` is in
 * `about`). Such a credential is still masked where it sits by name: in a credential header, parameter
 * or auth field. The README's Agents section says so.
 */
export const MIN_SCRUB_LENGTH = 4;

const SECRET_NAME =
  /^(proxy-)?authorization$|^cookie$|^key$|^sig$|^sid$|^auth$|^jwt$|^otp$|^pin$|^pass$|^x-auth|token|secret|passw(or)?d|passphrase|pwd|api[-_]?key|access[-_]?key|private[-_]?key|subscription[-_]?key|client[-_]?key|app[-_]?key|license[-_]?key|sess(ion|id)|signature|credential/i;

/**
 * Whether a header, parameter, field or variable of this name carries a credential: `Authorization`,
 * `X-API-Key`, `access_token`, `password`, `X-Auth`, `Ocp-Apim-Subscription-Key`, `session`, `sid`, `pwd`.
 */
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name.trim());
}

/**
 * Masks the literal text of a credential. `{{variable}}` references stay as they are:
 * they name a secret rather than hold one, and a request that uses them can be sent again.
 */
export function redactLiteral(value: string): string {
  const mask = (literal: string) => (literal.trim() ? REDACTED : literal);
  let out = '';
  let at = 0;
  for (const span of findVariableSpans(value)) {
    out += mask(value.slice(at, span.from)) + value.slice(span.from, span.to);
    at = span.to;
  }
  return out + mask(value.slice(at));
}

/** An `Authorization` value keeps its scheme, so `Bearer ••••••••` still says what kind of credential was sent. */
function redactAuthorization(value: string): string {
  const scheme = /^(\s*[A-Za-z][\w-]*[ \t]+)(\S[\s\S]*)$/.exec(value);
  return scheme ? scheme[1] + redactLiteral(scheme[2]) : redactLiteral(value);
}

/** A header's value with its credential masked when its name says it carries one; `Authorization` keeps its scheme. */
export function redactHeaderValue(name: string, value: string): string {
  return /^(proxy-)?authorization$/i.test(name.trim()) ? redactAuthorization(value) : redactLiteral(value);
}

/** An auth with its literal credential masked: a bearer token, a basic password, an API key's value, an OAuth 2.0 client secret. */
export function redactAuth<T extends ApiAuth>(auth: T): T;
export function redactAuth(auth: ApiAuth): ApiAuth {
  switch (auth?.type) {
    case 'bearer':
      return { ...auth, token: redactLiteral(auth.token ?? '') };
    case 'basic':
      return { ...auth, password: redactLiteral(auth.password ?? '') };
    case 'apikey':
      return { ...auth, value: redactLiteral(auth.value ?? '') };
    case 'oauth2':
      return {
        ...auth,
        clientSecret: redactLiteral(auth.clientSecret ?? ''),
        tokenUrl: typeof auth.tokenUrl === 'string' ? redactUrl(auth.tokenUrl) : auth.tokenUrl,
        ...(typeof auth.authUrl === 'string' ? { authUrl: redactUrl(auth.authUrl) } : {}),
      };
    default:
      return auth;
  }
}

function redactRows<R extends KeyValue>(rows: R[], redact: (name: string, value: string) => string | null): R[] {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    const value = redact(row.key ?? '', row.value ?? '');
    return value === null || value === row.value ? row : { ...row, value };
  });
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '));
  } catch {
    return text;
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The value as it sits inside a JSON string: `"` and `\` escaped, control characters as `\n` or `\uXXXX`; some encoders write `/` as `\/` too. */
function jsonForms(value: string): string[] {
  const escaped = JSON.stringify(value).slice(1, -1);
  return [escaped, escaped.replace(/\//g, '\\/')];
}

/**
 * Masks every occurrence of the given secret values in a text: as they are, URL-encoded, form-encoded
 * and as a JSON encoder writes them inside a string (a secret holding `"`, `\` or `/` appears escaped in
 * a JSON body). Values of fewer than four characters are left alone (`MIN_SCRUB_LENGTH`).
 */
export function scrubSecrets(text: string, values: SecretValues = []): string {
  if (!text) return text;
  const { pattern } = matcherOf(values);
  return pattern ? text.replace(pattern, REDACTED) : text;
}

/** The secret values to scrub, prepared once (`secretMatcher`) for many texts. */
export interface SecretMatcher {
  readonly pattern: RegExp | null;
}

/** The secret values a scrub takes: as a list, or prepared once with `secretMatcher`. */
export type SecretValues = readonly string[] | SecretMatcher;

/**
 * One pattern for every form of the given secret values (as they are, URL-encoded, form-encoded, inside a JSON
 * string), longest first so a secret that holds another is masked whole. Built once to scrub many texts.
 */
export function secretMatcher(values: readonly string[] = []): SecretMatcher {
  const forms = new Set<string>();
  for (const value of new Set(values)) {
    if (typeof value !== 'string' || value.length < MIN_SCRUB_LENGTH || value === REDACTED) continue;
    for (const form of [value, encodeURIComponent(value), new URLSearchParams([['', value]]).toString().slice(1), ...jsonForms(value)]) forms.add(form);
  }
  const sorted = [...forms].filter(Boolean).sort((a, b) => b.length - a.length);
  return { pattern: sorted.length ? new RegExp(sorted.map(escapeRegExp).join('|'), 'g') : null };
}

function matcherOf(values: SecretValues | undefined): SecretMatcher {
  if (values && !Array.isArray(values)) return values as SecretMatcher;
  return secretMatcher((values as readonly string[] | undefined) ?? []);
}

export interface RedactUrlOptions {
  /** Query parameters that carry a credential besides the ones named like one, e.g. the key of an API key sent in the query. */
  names?: string[];
  /** Secret values to mask wherever they appear, as they are or encoded. */
  values?: string[];
  /** The same values prepared once (`secretMatcher`): used instead of `values` when given. */
  matcher?: SecretMatcher;
}

/**
 * A URL's userinfo: everything up to the last `@` before the path (a user name may hold an `@`, a password too). A
 * backslash ends it, as it ends the authority for the URL parser.
 */
const USERINFO = /^(\s*[A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#\\]*)@/;

/**
 * Masks the credentials in a URL: the userinfo's password (after its first `:`, so `https://alice@corp.com:pw@host`
 * keeps `alice@corp.com`), a userinfo without `:` whole (a token: `https://ghp_x@github.com`), the values of query
 * parameters named like a credential (or listed in `names`), and any of the given secret values. Works on a URL that
 * still has `{{variables}}` in it as well as on a resolved one; the rest of the URL is left untouched.
 */
export function redactUrl(url: string, options: RedactUrlOptions = {}): string {
  if (!url) return url;
  const names = new Set((options.names ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean));
  let out = url.replace(USERINFO, (_whole, scheme: string, info: string) => {
    const colon = info.indexOf(':');
    return colon < 0 ? `${scheme}${redactLiteral(info)}@` : `${scheme}${info.slice(0, colon + 1)}${redactLiteral(info.slice(colon + 1))}@`;
  });

  const queryAt = out.indexOf('?');
  if (queryAt >= 0) {
    const hashAt = out.indexOf('#', queryAt);
    const query = out.slice(queryAt + 1, hashAt < 0 ? undefined : hashAt);
    const masked = query
      .split('&')
      .map((pair) => {
        const eq = pair.indexOf('=');
        if (eq < 0) return pair;
        const name = decoded(pair.slice(0, eq));
        return isSecretName(name) || names.has(name.trim().toLowerCase()) ? `${pair.slice(0, eq + 1)}${redactLiteral(pair.slice(eq + 1))}` : pair;
      })
      .join('&');
    out = out.slice(0, queryAt + 1) + masked + (hashAt < 0 ? '' : out.slice(hashAt));
  }

  return scrubSecrets(out, options.matcher ?? options.values);
}

/**
 * The credentials written into a URL itself: the values of its credential query parameters (`?api_key=abc` holds the
 * secret `abc`) and a password in its userinfo (`https://user:pass@host`).
 */
export function urlSecretValues(url: string): string[] {
  const out: string[] = [];
  // Up to the last `@` before the path: a user name may hold one (`alice@corp.com:pass@host`). A userinfo without `:`
  // is masked where a URL is shown (`redactUrl`), but is no password here: what decides the trusted origins stays as it was.
  const userinfo = USERINFO.exec(url.trim());
  if (userinfo && userinfo[2].includes(':')) out.push(decoded(userinfo[2].slice(userinfo[2].indexOf(':') + 1)));
  const queryAt = url.indexOf('?');
  if (queryAt < 0) return out;
  for (const pair of url.slice(queryAt + 1).split('#')[0].split('&')) {
    const eq = pair.indexOf('=');
    if (eq > 0 && isSecretName(decoded(pair.slice(0, eq)))) out.push(decoded(pair.slice(eq + 1)));
  }
  return out;
}

/** How long a userinfo without `:` must be to count as a token rather than a user name (`https://ghp_x…@github.com`, not `https://git@host`). */
const USERINFO_TOKEN_LENGTH = 8;

/**
 * The credentials of a URL to scrub by value from what agents read: `urlSecretValues`, and a userinfo without `:` of
 * at least eight characters (a token used as the whole userinfo: `https://ghp_xxx@github.com`, `wss://tok@host`).
 * Shorter ones are user names. Only for scrubbing: what decides the trusted origins is `urlSecretValues`.
 */
export function urlScrubValues(url: string): string[] {
  const out = urlSecretValues(url);
  const userinfo = USERINFO.exec(url.trim());
  // The password as written too (`p%40ss`), which a URL carrying this one in its query encodes again (`p%2540ss`).
  if (userinfo?.[2].includes(':')) out.push(userinfo[2].slice(userinfo[2].indexOf(':') + 1));
  if (userinfo && !userinfo[2].includes(':')) {
    const token = decoded(userinfo[2]);
    if (token.length >= USERINFO_TOKEN_LENGTH && !findVariableSpans(token).length) out.push(token);
  }
  return [...new Set(out)];
}

/** The URL credentials (`urlScrubValues`) of every URL inside a text: a header `X-Upstream: postgres://u:pw@db/app`. */
export function textUrlScrubValues(text: string): string[] {
  if (!text) return [];
  return [...text.matchAll(URL_IN_TEXT)].flatMap((m) => urlScrubValues(m[0]));
}

function base64Utf8(text: string): string {
  let binary = '';
  for (const b of new TextEncoder().encode(text)) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * The forms a Basic credential goes on the wire in, to scrub besides the raw password: base64 `user:password`,
 * standard and URL-safe (with and without padding). A server that echoes the `Authorization` header quotes them.
 */
export function basicAuthForms(username: string | undefined, password: string | undefined): string[] {
  if (!password) return [];
  const standard = base64Utf8(`${username ?? ''}:${password}`);
  const urlSafe = standard.replace(/\+/g, '-').replace(/\//g, '_');
  return [...new Set([standard, urlSafe, urlSafe.replace(/=+$/, '')])];
}

/**
 * A request as it may be written to a log: the token, password or API key of its auth, the values of
 * credential headers (`Authorization`, `Cookie`, `X-API-Key` and the like) and of credential query
 * parameters, and a password in the URL are masked. Bodies and everything else stay as they are.
 */
export function redactRequest(request: ApiRequest): ApiRequest {
  if (!request || typeof request !== 'object') return request;
  const auth = redactAuth(request.auth);
  const keyInQuery = auth?.type === 'apikey' && auth.in === 'query' ? (auth.key ?? '').trim().toLowerCase() : null;
  return {
    ...request,
    url: typeof request.url === 'string' ? redactUrl(request.url, { names: keyInQuery ? [keyInQuery] : [] }) : request.url,
    // Any other row with the credentials of a URL in it masked: `DATABASE_URL=postgres://user:pass@host`.
    headers: redactRows(request.headers, (name, value) => (isSecretName(name) ? redactHeaderValue(name, value) : scrubText(value))),
    params: redactRows(request.params, (name, value) => (isSecretName(name) || name.trim().toLowerCase() === keyInQuery ? redactLiteral(value) : scrubText(value))),
    auth,
  };
}

/** A body field as it is shown: a text field named like a credential masked, a file field (a path) as it is, any other with its URL credentials masked. */
export function redactFieldValue(field: KeyValue & { kind?: string }): string {
  const value = field.value ?? '';
  if (field.kind === 'file') return value;
  return isSecretName(field.key ?? '') ? redactLiteral(value) : scrubText(value);
}

/** A urlencoded or multipart body with its credential fields (`password`, `client_secret`) masked; other bodies as they are. */
export function redactBody<B extends RequestBody>(body: B): B {
  if ((body?.type !== 'urlencoded' && body?.type !== 'form') || !Array.isArray(body.fields)) return body;
  const fields = (body.fields as FormField[]).map((f) => {
    const value = redactFieldValue(f);
    return value === f.value ? f : { ...f, value };
  });
  return { ...body, fields } as B;
}

/** A saved request as an agent reads it and the history keeps it: `redactRequest` and its credential body fields. */
export function redactStoredRequest<T extends ApiRequest>(request: T): T {
  if (!request || typeof request !== 'object') return request;
  return { ...redactRequest(request), body: redactBody(request.body) } as T;
}

/**
 * The secret values a request resolved to: its auth's token, password and API key, and the values of its
 * credential headers and parameters, in the URL too. Pass the request after variable resolution. With `sentOnly`,
 * only what goes on the wire: disabled headers and parameters are left out (masking keeps them in).
 */
/**
 * The Basic credential an OAuth 2.0 client sends to its token URL (`clientAuth: 'basic'`): id and secret form-encoded
 * before they are joined, as the token request does, and as written. A token endpoint that echoes the header shows it.
 */
export function oauthClientBasicForms(clientId: string | undefined, clientSecret: string | undefined): string[] {
  if (!clientSecret) return [];
  const encode = (v: string) => encodeURIComponent(v).replace(/%20/g, '+');
  const id = (clientId ?? '').trim();
  return [...new Set([...basicAuthForms(encode(id), encode(clientSecret)), ...basicAuthForms(id, clientSecret)])];
}

export function requestSecretValues(resolved: ApiRequest, options: { sentOnly?: boolean } = {}): string[] {
  const sent = (row: { enabled: boolean; key: string }) => !options.sentOnly || (row.enabled && row.key.trim() !== '');
  const out: string[] = [];
  const auth = resolved.auth;
  if (auth.type === 'bearer') out.push(auth.token);
  if (auth.type === 'basic') out.push(auth.password, ...basicAuthForms(auth.username, auth.password));
  if (auth.type === 'apikey') out.push(auth.value);
  if (auth.type === 'oauth2' && auth.clientSecret) out.push(auth.clientSecret, ...oauthClientBasicForms(auth.clientId, auth.clientSecret));
  for (const header of resolved.headers) {
    if (!isSecretName(header.key) || !sent(header)) continue;
    // Without the scheme: `Bearer abc` holds the secret `abc`.
    out.push(/^(proxy-)?authorization$/i.test(header.key.trim()) ? header.value.replace(/^\s*[A-Za-z][\w-]*[ \t]+/, '') : header.value);
  }
  for (const param of resolved.params) if (isSecretName(param.key) && sent(param)) out.push(param.value);
  // The URL credentials inside any row (`X-Upstream: postgres://u:pw@db/app`, a parameter `next=https://u:pw@host`, a
  // form field): a parameter's goes percent-encoded into the URL, where only the by-value scrub finds it.
  const body = resolved.body;
  const fields = body && (body.type === 'urlencoded' || body.type === 'form') ? (body.fields as FormField[]).filter((f) => f.kind !== 'file') : [];
  for (const row of [...resolved.headers, ...resolved.params, ...fields]) if (sent(row)) out.push(...(options.sentOnly ? textUrlSecretValues : textUrlScrubValues)(row.value ?? ''));
  // What decides the trusted origins (`sentOnly`) keeps to `urlSecretValues`; a scrub takes a token userinfo too.
  out.push(...(options.sentOnly ? urlSecretValues : urlScrubValues)(resolved.url));
  return out.map((v) => v.trim()).filter(Boolean);
}

/**
 * What went on the wire, as an agent may read it back: credential headers and parameters masked, and the
 * secret values in `known` masked wherever else they appear: in the URL, in other headers, in the body.
 */
export function redactSent(sent: ApiResponse['sent'], known: RedactUrlOptions = {}): ApiResponse['sent'] {
  return {
    ...sent,
    url: redactUrl(sent.url, known),
    // `scrubText`: a URL in another header or the body has its credentials masked too.
    headers: sent.headers.map(([name, value]): [string, string] => [name, isSecretName(name) ? redactHeaderValue(name, value) : scrubText(value, known.matcher ?? known.values)]),
    bodyPreview: sent.bodyPreview === null ? null : scrubText(sent.bodyPreview, known.matcher ?? known.values),
  };
}

/**
 * A response's headers and body with the known secret values scrubbed, a `Location` masked as a URL
 * is (its credential parameters too), and a binary body left as it is. Set-Cookie values are the
 * server's own and stay; the history masks those itself.
 */
export function scrubResponse<T extends Pick<ApiResponse, 'headers' | 'body' | 'bodyEncoding'>>(response: T, known: RedactUrlOptions = {}): T {
  const values = known.values ?? [];
  if (!values.length && !known.names?.length) return response;
  return {
    ...response,
    headers: response.headers.map(([name, value]): [string, string] => [name, /^(content-)?location$/i.test(name.trim()) ? redactUrl(value, known) : scrubSecrets(value, values)]),
    body: response.bodyEncoding === 'utf8' ? scrubSecrets(response.body, values) : response.body,
  };
}

/**
 * A history entry as it is stored: its request redacted, and its URL (the one that went on the wire, with
 * variables resolved) with credential parameters, a password and the secret values in `known` masked.
 * An error message can quote that URL, so the secret values are masked in it as well.
 * Redacting an entry twice changes nothing, so entries written before masking existed can be cleaned too.
 */
export function redactHistoryEntry(entry: HistoryEntry, known: RedactUrlOptions = {}): HistoryEntry {
  const request = redactStoredRequest(entry.request);
  const auth = entry.request?.auth;
  const names = [...(known.names ?? []), ...(auth?.type === 'apikey' && auth.in === 'query' ? [auth.key ?? ''] : [])];
  return {
    ...entry,
    url: typeof entry.url === 'string' ? redactUrl(entry.url, { names, values: known.values }) : entry.url,
    error: typeof entry.error === 'string' ? scrubText(entry.error, known.values) : entry.error,
    request,
  };
}

function textUrlSecretValues(text: string): string[] {
  if (!text) return [];
  return [...text.matchAll(URL_IN_TEXT)].flatMap((m) => urlSecretValues(m[0]));
}

/** A URL inside free text: an error message, a log line. Ends at whitespace, a quote or a bracket. */
const URL_IN_TEXT = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>()[\]{}`]+/g;

/**
 * A free text (an error message, a log line) with the credentials of every URL in it masked (`redactUrl`: a password
 * before `@`, credential query parameters) and the given secret values scrubbed wherever they appear.
 */
export function scrubText(text: string, values: SecretValues = []): string {
  if (!text) return text;
  return scrubSecrets(text.replace(URL_IN_TEXT, (url) => redactUrl(url)), values);
}

/**
 * Every string in a value scrubbed (`scrubText`: URL credentials and the given secret values), recursively through
 * arrays and plain objects. A copy; the value given is left as it is. An object with `toJSON` (a URL, a Date) comes
 * out as its JSON form; other objects are kept as they are. An object met again inside itself (a cycle), or what lies
 * deeper than 20 levels, is replaced by the mask; one referenced from two places is scrubbed in both.
 */
export function scrubDeep<T>(value: T, values: SecretValues = []): T {
  const matcher = matcherOf(values);
  // The objects on the way down to the current one only: a shared object (a JSON Schema node) is no cycle.
  const path = new Set<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return scrubText(v, matcher);
    if (!v || typeof v !== 'object') return v;
    if (depth > 20 || path.has(v)) return REDACTED;
    const toJSON = (v as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      const json: unknown = toJSON.call(v);
      return json === v ? v : walk(json, depth + 1);
    }
    const proto = Object.getPrototypeOf(v);
    if (!Array.isArray(v) && proto !== Object.prototype && proto !== null) return v;
    path.add(v);
    try {
      if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1));
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([key, inner]) => [key, walk(inner, depth + 1)]));
    } finally {
      path.delete(v);
    }
  };
  return walk(value, 0) as T;
}
