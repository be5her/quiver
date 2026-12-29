import type { DbKind, SqlKind } from './models/db';
import { redisScriptIsReadOnly, scriptIsReadOnly, sqliteFileStatement, tableFilterClause, tableFilterIsRead } from './sql';
import { toErrorPayload } from './errors';
import { redactUrl } from './redact';
import { findVariableSpans } from './variables';

/**
 * What a `quiver://` link may bring to a database: SQL, Redis commands and table filters that only read, by the rules
 * agents get. The user still has to load or run it; these keep a link from putting a write one click away.
 *
 * Each answers with what is wrong, as the end of a sentence that starts with "it", or null.
 */
export function linkQueryProblem(kind: DbKind, text: string): string | null {
  if (!text.trim()) return 'holds no query';
  // They would be filled in from this machine's environments, secrets included, into a text someone else wrote.
  if (findVariableSpans(text).length) return 'holds {{variables}}, which a link cannot carry: write the values out';
  const reads = kind === 'redis' ? redisScriptIsReadOnly(text) : scriptIsReadOnly(text) && !(kind === 'sqlite' && sqliteFileStatement(text));
  return reads ? null : 'can change data, and a link may only read';
}

export function linkFilterProblem(kind: SqlKind, where: string): string | null {
  if (!tableFilterIsRead(where, kind)) return 'can change data, and a link may only read';
  try {
    tableFilterClause(kind, where, { strict: true });
    return null;
  } catch (err) {
    return `is not one condition. ${toErrorPayload(err).message}`;
  }
}

/** The methods of the requests a link may fill in: those that only read. */
export const LINK_METHODS = ['GET', 'HEAD'] as const;

/** Whether a link may fill in the address of a request that is not saved anywhere. */
export function linkUrlProblem(text: string): string | null {
  if (findVariableSpans(text).length) return 'holds {{variables}}, which a link cannot carry: write the values out';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return 'is not a whole address, such as https://example.com/items';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'is not an http or https address';
  return redactUrl(text) === text ? null : 'holds what looks like a password or a key, which does not belong in a link';
}

/**
 * Names and values in one parameter of a link, for names a link cannot have as its own (`values=company_id%3D55`):
 * `name=value` joined by `&`, with only the characters that would read as part of that encoded.
 */
export function writeLinkValues(values: Record<string, string>): string | undefined {
  const encode = (text: string) => text.replace(/[%&=]/g, (c) => encodeURIComponent(c));
  const pairs = Object.entries(values).map(([name, value]) => `${encode(name)}=${encode(value)}`);
  return pairs.length ? pairs.sort().join('&') : undefined;
}

/** What `writeLinkValues` wrote; null when it is not that. */
export function readLinkValues(text: string): Record<string, string> | null {
  const values = new Map<string, string>();
  for (const pair of text.split('&')) {
    const at = pair.indexOf('=');
    if (at < 1) return null;
    try {
      const name = decodeURIComponent(pair.slice(0, at));
      const value = decodeURIComponent(pair.slice(at + 1));
      // Encoded twice, control characters get past the check of the link itself.
      if (values.has(name) || /[\u0000-\u001f\u007f]/.test(name + value)) return null;
      values.set(name, value);
    } catch {
      return null;
    }
  }
  return Object.fromEntries(values);
}
