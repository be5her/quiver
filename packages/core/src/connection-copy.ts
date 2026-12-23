import { escapeUnseen } from './db-path';
import { DB_KIND_LABELS, dbAcceptsAnyCertificate, dbExtraCaPath, defaultPort, type DbConnection } from './models/db';
import { canonicalJson } from './auto-run';
import { isDynamicVariable, usesVariables } from './variables';

/**
 * Copying a saved connection (Databases, Metabase, Logs) into another open workspace: what the copy commands answer,
 * and the pure decisions behind them. The host half is `packages/modules/src/copy-connection.ts`.
 */

/**
 * The stored secret of the connection being copied:
 * - `none`: the connection uses none, or none is stored here;
 * - `available`: it can be copied (a preview), or it was left behind because that was not asked for;
 * - `unavailable`: one is stored, but it cannot be copied (`reason`);
 * - `copied`: it is stored for the copy, bound to `address`.
 */
export type ConnectionCopySecretState = 'none' | 'available' | 'unavailable' | 'copied';

/** What is told of the secret. Never the secret itself. */
export interface ConnectionCopySecret {
  state: ConnectionCopySecretState;
  /** What it is called: "password", "API key", "password or token". */
  what: string;
  /** Where the copy sends it in the other workspace, for the user to check before copying. */
  address: string | null;
  /** Where it goes in this workspace, when that reads differently (a `{{variable}}` resolves differently there). */
  addressHere: string | null;
  /** What else differs between the two targets that `address` does not say (a tunnel command, a CA file, TLS), one line each. Empty when both are the same target. */
  differs: string[];
  /** Why it is not copied, when it cannot be. */
  reason: string | null;
}

/** What a copy command answers, and its preview (`copied` false: nothing was written). */
export interface ConnectionCopyResult {
  copied: boolean;
  /** The copy's id; null in a preview. */
  id: string | null;
  /** The copy's name, changed when the other workspace has a connection of that name (`copyNameFor`). */
  name: string;
  workspace: { id: string; name: string };
  /** What resolves differently in the other project and needs a look there, one line each. */
  notes: string[];
  secret: ConnectionCopySecret;
  /**
   * What the preview was worked out from, as a digest to send back with the copy: the connection as saved, the notes and
   * approvals, the secret's state and where it goes. A copy that would do anything else by then is refused with
   * CONFLICT. Never over the secret itself. Null once copied.
   */
  fingerprint: string | null;
}

/**
 * Where a secret goes: `spec` is all of it, as the secret's binding on this machine holds it, `address` what the user
 * reads, and `details` what `address` leaves out, by name. Two targets are the same only when their specs are.
 */
export interface SecretTarget {
  spec: unknown;
  address: string;
  details?: Record<string, string>;
}

/** How the target in the other workspace differs from the one here, as the user reads it; both empty for the same target (`canonicalJson` of the specs, never the text). */
export function secretTargetChange(here: SecretTarget, there: SecretTarget): Pick<ConnectionCopySecret, 'addressHere' | 'differs'> {
  if (canonicalJson(here.spec) === canonicalJson(there.spec)) return { addressHere: null, differs: [] };
  const addressHere = here.address === there.address ? null : here.address;
  const names = [...new Set([...Object.keys(there.details ?? {}), ...Object.keys(here.details ?? {})])];
  const differs = names
    .map((name) => ({ name, there: there.details?.[name] ?? 'none', here: here.details?.[name] ?? 'none' }))
    .filter((d) => d.there !== d.here)
    .map((d) => `${d.name}: ${d.there} there, ${d.here} here.`);
  // Never silent about a difference no text tells.
  return { addressHere, differs: addressHere || differs.length ? differs : ['The server is reached with other settings there.'] };
}

/** `name`, or the first free "name (2)", "name (3)"… when it is taken. Names are compared as a list shows them: trimmed, without case. */
export function copyNameFor(name: string, taken: readonly string[]): string {
  const key = (n: string) => n.trim().toLowerCase();
  const used = new Set(taken.map(key));
  if (!used.has(key(name))) return name;
  // "db (2)" is taken: count on from "db", not to "db (2) (2)".
  const base = name.trim().replace(/ \(\d+\)$/, '') || name.trim();
  for (let n = 2; ; n++) {
    const next = `${base} (${n})`;
    if (!used.has(key(next))) return next;
  }
}

/** The `{{variables}}` a database connection resolves when it opens, in the fields that count for its kind and access; built-in `$` ones left out. */
export function dbConnectionVariables(c: Pick<DbConnection, 'kind' | 'host' | 'user' | 'database' | 'file' | 'access'>): string[] {
  const fields = c.kind === 'sqlite' ? [c.file] : c.access.type === 'grafana' ? [c.access.grafanaUrl] : [c.host, c.user, c.database, c.access];
  return [...usesVariables(fields)].filter((name) => !isDynamicVariable(name));
}

/** Whether a path is relative to the project: not absolute on any platform, not SQLite's `:memory:`, not empty. */
export function isRelativePath(file: string): boolean {
  const given = file.trim();
  return given !== '' && given !== ':memory:' && !/^(?:[\\/]|[A-Za-z]:[\\/])/.test(given);
}

/** Where a database connection (its `{{variables}}` resolved) sends its password, as the user reads it. What it leaves out is in `dbTargetDetails`. */
export function dbAddressText(c: Pick<DbConnection, 'kind' | 'host' | 'port' | 'access'>): string {
  const server = `${c.host.trim()}:${c.port || defaultPort(c.kind)}`;
  const text = () => {
    switch (c.access.type) {
      case 'teleport':
        return `${c.access.dbUser}@${c.access.database} through Teleport${c.access.proxy.trim() ? ` (${c.access.proxy.trim()})` : ''}`;
      case 'command':
        return `${server} through the tunnel command`;
      default:
        return `${DB_KIND_LABELS[c.kind]} at ${server}`;
    }
  };
  // The values come from the project's files: nothing in them may hide or reorder what the user checks.
  return escapeUnseen(text());
}

/** The rest of a database connection's target (`dbSecretTarget`), its `{{variables}}` resolved: what `dbAddressText` does not say. `caSha256` is the content of its CA file. */
export function dbTargetDetails(c: Pick<DbConnection, 'kind' | 'host' | 'port' | 'ssl' | 'sslInsecure' | 'sslCa' | 'access'>, caSha256?: string | null): Record<string, string> {
  const ca = dbExtraCaPath(c);
  const details: Record<string, string> = {
    ...(c.access.type === 'command' ? { 'Tunnel command': c.access.command } : {}),
    ...(c.access.type === 'teleport' ? { 'Saved server': `${c.host.trim()}:${c.port || defaultPort(c.kind)}` } : {}),
    TLS: !c.ssl ? 'off' : dbAcceptsAnyCertificate(c) ? 'on, any certificate accepted' : 'on',
    'CA file': ca ? `${ca} (SHA-256 ${caSha256?.slice(0, 16) ?? 'unknown'})` : 'none',
  };
  return Object.fromEntries(Object.entries(details).map(([name, value]) => [name, escapeUnseen(value)]));
}

/** What the host found out about a database connection in the other workspace, for `dbCopyNotes`. */
export interface DbCopyFacts {
  /** The other workspace's name. */
  workspace: string;
  /** The connection's variables that have no value there. */
  missing: string[];
  /** What the user has to confirm there before it is used, because this machine's approval here does not cover it. */
  confirm: { tunnel: boolean; file: boolean; ca: boolean };
  /** The CA file it trusts, as saved; '' when none is used. */
  ca: string;
  /** Where its SQLite file really is there (links followed), and whether that is a file of the project; null when it has none or that cannot be told. */
  file: { path: string; inside: boolean } | null;
}

/** What to check on a copied database connection, one line each: everything that reads differently in the other project. */
export function dbCopyNotes(c: Pick<DbConnection, 'kind' | 'host' | 'user' | 'database' | 'file' | 'access'>, facts: DbCopyFacts): string[] {
  const { workspace, missing, confirm, ca, file } = facts;
  const notes: string[] = [];
  const variables = dbConnectionVariables(c);
  const braces = (names: string[]) => names.map((name) => `{{${name}}}`).join(', ');
  const set = variables.filter((name) => !missing.includes(name));
  if (set.length) notes.push(`${braces(set)}: resolved from the .env and API variables of ${workspace}, not from here.`);
  if (missing.length) notes.push(`${braces(missing)}: not set in ${workspace} yet. Add ${missing.length === 1 ? 'it' : 'them'} to its .env or API variables.`);
  if (c.kind === 'sqlite') {
    if (file && isRelativePath(c.file) && !c.file.includes('{{')) {
      notes.push(
        file.inside
          ? `The file ${escapeUnseen(c.file.trim())} is relative, so the copy opens the one in the folder of ${workspace}.`
          : `The file ${escapeUnseen(c.file.trim())} is relative, but in ${workspace} it does not lead to a file of that project.`,
      );
    }
    if (confirm.file) notes.push(`The SQLite file has to be confirmed in ${workspace}: open the copy there, check the file${file ? ` (${escapeUnseen(file.path)})` : ''} and save it.`);
    return notes;
  }
  if (c.access.type === 'command') {
    notes.push(
      confirm.tunnel
        ? `The tunnel command has to be confirmed in ${workspace}: open the copy there, check the command and save it.`
        : `The tunnel command is copied as written; it may count on this project's files or variables.`,
    );
  }
  if (ca) {
    if (isRelativePath(ca)) notes.push(`The CA file ${escapeUnseen(ca)} is relative, so the copy reads the one in the folder of ${workspace}.`);
    if (confirm.ca) notes.push(`The CA file has to be confirmed in ${workspace}: open the copy there, check the file and save it.`);
  }
  return notes;
}
