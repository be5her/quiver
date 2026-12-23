import type { MockServer } from './models/mock';
import type { RunnerScript } from './models/runner';
import type { WorkspaceInfo } from './types';
import { listDynamicVariables } from './variables';

/**
 * Starting by itself: what a committed item may do when its workspace opens (connect an MCP server or a realtime
 * connection, start a mock server) or on first use (a database tunnel command). Everything under `.quiver/` comes
 * from whoever wrote the repository, so an item only runs by itself on a machine where the user ran it, as it is
 * now: an approval holds the hash of the item's execution spec (what actually runs, its variables resolved), and
 * any change to that spec, in the item or in the variables it resolves, needs the user to run it here once more.
 *
 * `git-config` is not an item but a repository: the commands its own git config defines (`gitConfigTrustSpec`), which
 * Quiver's git calls only run under once the user trusted them here.
 *
 * `secret-origin`, `db-secret`, `logs-secret`, `metabase-secret` and `queue-secret` record where the user sent a
 * secret on this machine (an origin, a connection's address), so an agent's call may send it there and nowhere else.
 *
 * `db-ssl-ca` records the CA file (its path and content) the user gave a database connection here, so a file changed
 * since (by a pull, by an agent writing project files) is not trusted until the user looks at the connection again.
 *
 * `api-certificate` records a client certificate of the API client as the user saved it here (its host pattern, and
 * each file's path and content), since `.quiver/local/certificates.json` sits in the project folder where a repository
 * or an archive can ship one: an entry or file not as the user saved it here is not applied.
 *
 * `runner-script` records a Runner script (its code, interpreter, arguments, folder and env profile) as it was last
 * saved through Quiver here or as the user confirmed it, so one that a pull or another program changed does not run
 * before the user has seen it (`runnerScriptSpec`).
 *
 * `db-sqlite-path` records that the user opened a SQLite connection's file outside the project here (its real path,
 * `{{variables}}` resolved), so a committed connection cannot point Quiver at any other file on the machine.
 */
export const AUTO_RUN_KINDS = ['mcp-server', 'mock-server', 'realtime-connection', 'db-tunnel', 'db-sqlite-path', 'db-ssl-ca', 'api-certificate', 'git-config', 'runner-script', 'secret-origin', 'db-secret', 'logs-secret', 'metabase-secret', 'queue-secret'] as const;
export type AutoRunKind = (typeof AUTO_RUN_KINDS)[number];

/** The approvals of this machine, kept by the host in its data folder (never in the project). */
export interface AutoRunApi {
  /** False in hosts where nothing starts when a workspace opens (the headless CLI). Approvals still apply to first use. */
  readonly enabled: boolean;
  /** Whether the user ran this item here with exactly this spec. A null spec (it could not be resolved) is never approved. */
  isApproved(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind, id: string, spec: unknown): Promise<boolean>;
  /** Whether this item has an approval here at all, whatever its spec: a cheap first check before reading what the spec is made of. */
  has(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind, id: string): Promise<boolean>;
  /** Record that the user ran this item here with this spec; replaces the item's earlier approval. A null spec records nothing. */
  approve(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind, id: string, spec: unknown): Promise<void>;
  /** The ids of the items of this kind approved in this workspace (approvals keep a hash of the spec, so only the ids). */
  list(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind): Promise<string[]>;
  /** Drop the item's approval, e.g. when it is deleted. */
  forget(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind, id: string): Promise<void>;
}

/** The approvals file: one entry per item, the SHA-256 (hex) of its spec's canonical JSON. Never plaintext. */
export interface AutoRunFile {
  version: 1;
  approved: Record<string, string>;
}

export function autoRunKey(workspaceId: string, kind: AutoRunKind, id: string): string {
  // The workspace id and kind hold no colon, so the key reads back unambiguously whatever the item id is.
  return `${workspaceId}:${kind}:${id}`;
}

/** What `autoRunKey` makes: a workspace id, a known kind and a non-empty item id. */
const AUTO_RUN_KEY = new RegExp(`^[^:]+:(?:${AUTO_RUN_KINDS.join('|')}):.+$`, 's');

/**
 * The approvals a file holds; anything unreadable counts as none. Only keys `autoRunKey` could have made are kept,
 * in a map with no prototype, so a key such as `__proto__` from the file is never an entry or a lookup's answer.
 */
export function parseAutoRunFile(raw: unknown): AutoRunFile {
  const approved = Object.create(null) as Record<string, string>;
  const given = (raw as { approved?: unknown } | null)?.approved;
  if (given && typeof given === 'object' && !Array.isArray(given)) {
    for (const [key, hash] of Object.entries(given as Record<string, unknown>)) {
      if (AUTO_RUN_KEY.test(key) && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) approved[key] = hash;
    }
  }
  return { version: 1, approved };
}

/** JSON with object keys sorted at every level and undefined members left out, so equal specs give equal text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null';
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : sortKeys(v)));
  if (value && typeof value === 'object') {
    // No prototype: an own `__proto__` key (an environment variable of that name) is kept like any other.
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

/**
 * The variables to resolve an execution spec with: these, plus every built-in dynamic variable (`{{$uuid}}`,
 * `{{$timestamp}}`…) standing for itself, so the spec keeps the placeholder instead of a value that changes on every run.
 */
export function withStableDynamics(vars: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of listDynamicVariables()) out[name] = `{{${name}}}`;
  return { ...out, ...vars };
}

/** What a mock server runs: where it listens and everything it answers. Name, log size and descriptions are not part of it. */
export function mockAutoRunSpec(server: MockServer): unknown {
  return {
    host: server.host,
    port: server.port,
    cors: server.cors,
    fallback: server.fallback,
    routes: server.routes.map((r) => ({ enabled: r.enabled, method: r.method, path: r.path, status: r.status, headers: r.headers, body: r.body, delayMs: r.delayMs })),
  };
}

/** The fields of a Runner script that decide what it does; its name is not one. */
export const RUNNER_SCRIPT_SPEC_FIELDS = ['language', 'code', 'interpreter', 'args', 'cwd', 'envProfile', 'extension'] as const;

/** What a Runner script runs. */
export function runnerScriptSpec(script: RunnerScript): unknown {
  return Object.fromEntries(RUNNER_SCRIPT_SPEC_FIELDS.map((field) => [field, script[field] || undefined]));
}
