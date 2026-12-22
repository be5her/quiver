const SCHEMES: Record<string, string> = { 'http:': 'http', 'https:': 'https', 'ws:': 'http', 'wss:': 'https' };

/**
 * Where a URL sends what it carries: `scheme://host[:port]`, lower-cased, the default port left out, and a WebSocket
 * URL under the HTTP origin it shares a server with (ws → http, wss → https). Null for anything else (a file URL, a
 * mailto, text that is no URL), so a caller comparing origins never matches on one.
 */
export function originOf(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  const scheme = SCHEMES[parsed.protocol];
  if (!scheme || !parsed.hostname) return null;
  // The URL parser drops a scheme's own default port (ws:80, wss:443 too), so `host` keeps only a port that matters.
  const port = parsed.port && !(scheme === 'http' && parsed.port === '80') && !(scheme === 'https' && parsed.port === '443') ? `:${parsed.port}` : '';
  return `${scheme}://${parsed.hostname.toLowerCase()}${port}`;
}
