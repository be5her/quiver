/** Schemes the system may open for a link: web pages and mail. Anything else could start a local program. */
export const EXTERNAL_URL_SCHEMES: readonly string[] = ['http:', 'https:', 'mailto:'];

/**
 * The link to hand to the system, or null when it may not be: an absolute http, https or mailto URL, given back as the
 * URL parser reads it. Hand over this, not the text that was checked: the parser drops spaces and control characters
 * around the link and tabs and line breaks inside it, which the system's handler would read its own way.
 */
export function safeExternalUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return EXTERNAL_URL_SCHEMES.includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Whether a link may be handed to the system to open: an absolute http, https or mailto URL. */
export function isSafeExternalUrl(url: string): boolean {
  return safeExternalUrl(url) !== null;
}

/** The scheme of a link, lower case with its colon (`file:`), for messages; null when it has none. */
export function urlScheme(url: string): string | null {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(url.trimStart());
  return match ? `${match[1].toLowerCase()}:` : null;
}

/** Why a sign-in page is not shown, in every place that refuses one (`isSignInUrl`). */
export const SIGN_IN_URL_REFUSED =
  'Sign-in pages must be https, or http on this machine only (127.0.0.1, localhost or [::1]): a password typed into a page served over plain http on the network can be read and replaced on the way. Use the https address.';

/** The refusal for one service's sign-in page: `what` names it (Grafana at grafana.lan). */
export function signInUrlRefused(what: string): string {
  return `${what} is plain http on the network, so Quiver does not sign in to it. ${SIGN_IN_URL_REFUSED}`;
}

const LOOPBACK_SIGN_IN_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Whether a sign-in window may show this address: https, or plain http only on this machine (`127.0.0.1`, `localhost`,
 * `[::1]`, exactly). A sign-in page over http on the network can be read and replaced on the way, so the user would
 * type a password into a page nobody vouches for; anything else (file:, data:, javascript:, a custom scheme) is no page.
 */
export function isSignInUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
  return parsed.protocol === 'http:' && LOOPBACK_SIGN_IN_HOSTS.has(parsed.hostname.toLowerCase());
}
