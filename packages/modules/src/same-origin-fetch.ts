import { QuiverError, REDIRECT_STATUSES, originOf } from '@quiver/core';

/** Same-origin redirects followed before giving up: a trailing slash, a login path, never a chain. */
const MAX_REDIRECTS = 5;

const BODY_HEADERS = new Set(['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location', 'transfer-encoding']);

interface RedirectableResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: { cancel(): Promise<void> } | null;
}

/** What a redirect changes in the request: 303 makes everything but HEAD a GET, 301 and 302 a POST; such a GET has no body. */
function redirected<I>(init: I, status: number): I {
  const given = init as { method?: string; body?: unknown; headers?: unknown };
  const method = (given.method ?? 'GET').toUpperCase();
  if (!((status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST'))) return init;
  // A Headers object has no own entries: it is read through its iterator, or every header would be dropped.
  const iterable = given.headers && typeof (given.headers as { entries?: unknown }).entries === 'function' && !Array.isArray(given.headers);
  const headers = iterable
    ? [...(given.headers as { entries(): Iterable<[string, string]> }).entries()].filter(([name]) => !BODY_HEADERS.has(name.toLowerCase()))
    : Array.isArray(given.headers)
    ? (given.headers as [string, string][]).filter(([name]) => !BODY_HEADERS.has(name.toLowerCase()))
    : given.headers && typeof given.headers === 'object'
      ? Object.fromEntries(Object.entries(given.headers as Record<string, string>).filter(([name]) => !BODY_HEADERS.has(name.toLowerCase())))
      : given.headers;
  return { ...init, method: 'GET', body: undefined, headers };
}

/**
 * A fetch that carries credentials (an Authorization header, an API key, a client secret in the body) and so must
 * reach nobody but the origin it names. Redirects are taken by hand: one within the origin (a trailing slash, a
 * moved path) is followed, as a browser would; one to another origin is REQUEST_FAILED naming that origin, and
 * nothing is sent there. `what` names the service in the error, e.g. `The token URL`.
 */
export async function fetchSameOrigin<I extends object, R extends RedirectableResponse>(fetcher: (url: string, init: I) => Promise<R>, url: string, init: I, what: string): Promise<R> {
  const origin = originOf(url);
  let current = url;
  let request = init;
  for (let hop = 0; ; hop++) {
    const res = await fetcher(current, { ...request, redirect: 'manual' });
    const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get('location') : null;
    if (!location) return res;
    await res.body?.cancel().catch(() => undefined);
    let target: string | null = null;
    try {
      target = new URL(location, current).toString();
    } catch {
      target = null;
    }
    const to = target ? originOf(target) : null;
    if (!target || !to || to !== origin) {
      throw new QuiverError(
        'REQUEST_FAILED',
        `${what} redirected to ${to ?? 'a URL that is not http(s)'}, another origin than ${origin ?? url}. Quiver does not follow it, so the credentials are not sent there; use the address it moved to if that server is to be trusted.`,
        { status: res.status, redirectOrigin: to },
      );
    }
    if (hop >= MAX_REDIRECTS) throw new QuiverError('REQUEST_FAILED', `${what} redirected more than ${MAX_REDIRECTS} times`, { status: res.status });
    current = target;
    request = redirected(request, res.status);
  }
}
