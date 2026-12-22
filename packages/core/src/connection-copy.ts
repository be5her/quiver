import { DB_KIND_LABELS, defaultPort, type DbConnection } from './models/db';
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
  /** Where it goes in this workspace, when that is somewhere else (a `{{variable}}` resolves differently there). */
  addressHere: string | null;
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

/** Where a database connection (its `{{variables}}` resolved) sends its password, as the user reads it. */
export function dbAddressText(c: Pick<DbConnection, 'kind' | 'host' | 'port' | 'access'>): string {
  const server = `${c.host.trim()}:${c.port || defaultPort(c.kind)}`;
  switch (c.access.type) {
    case 'teleport':
      return `${c.access.dbUser}@${c.access.database} through Teleport${c.access.proxy.trim() ? ` (${c.access.proxy.trim()})` : ''}`;
    case 'command':
      return `${server} through the tunnel command`;
    default:
      return `${DB_KIND_LABELS[c.kind]} at ${server}`;
  }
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
}

/** What to check on a copied database connection, one line each: everything that reads differently in the other project. */
export function dbCopyNotes(c: Pick<DbConnection, 'kind' | 'host' | 'user' | 'database' | 'file' | 'access'>, facts: DbCopyFacts): string[] {
  const { workspace, missing, confirm, ca } = facts;
  const notes: string[] = [];
  const variables = dbConnectionVariables(c);
  const braces = (names: string[]) => names.map((name) => `{{${name}}}`).join(', ');
  const set = variables.filter((name) => !missing.includes(name));
  if (set.length) notes.push(`${braces(set)}: resolved from the .env and API variables of ${workspace}, not from here.`);
  if (missing.length) notes.push(`${braces(missing)}: not set in ${workspace} yet. Add ${missing.length === 1 ? 'it' : 'them'} to its .env or API variables.`);
  if (c.kind === 'sqlite') {
    if (isRelativePath(c.file) && !c.file.includes('{{')) notes.push(`The file ${c.file.trim()} is relative, so the copy opens the one in the folder of ${workspace}.`);
    if (confirm.file) notes.push(`The SQLite file has to be confirmed in ${workspace}: open the copy there, check the file and save it.`);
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
    if (isRelativePath(ca)) notes.push(`The CA file ${ca} is relative, so the copy reads the one in the folder of ${workspace}.`);
    if (confirm.ca) notes.push(`The CA file has to be confirmed in ${workspace}: open the copy there, check the file and save it.`);
  }
  return notes;
}
