import {
  DB_CONNECTION_ORDER_KEY,
  DbConnectionSchema,
  dbConnectionOrderOf,
  QuiverError,
  clusterLabel,
  dbSecretTarget,
  dotenvToMap,
  findCluster,
  findUnresolved,
  findVariableSpans,
  textUrlScrubValues,
  isLoginRequiredMessage,
  newId,
  parseDotenv,
  resolveConnectionTemplate,
  resolveTemplate,
  sortDbConnections,
  type DbConnection,
  type DbConnectionSummary,
  type HostApi,
  type TeleportTunnel,
  type WorkspaceApi,
  withStableDynamics,
} from '@quiver/core';
import { agentSecretValues, resolveVariableMap } from '../api/env';
import { agentPath, realPathOf } from '../api/paths';
import { readEnvFile } from '../env/files';
import { assertSecretBound } from '../secret-binding';
import { getTeleport } from '../teleport/runtime';
import type { TunnelSpec } from '../teleport/tunnels';
import { createDriver, sqliteFilePath, type Driver } from './drivers';

export const COLLECTIONS = {
  connections: 'db-connections',
  queries: 'db-queries',
} as const;

export const HISTORY_LOG = 'db-history';
const SECRETS_DOC = 'db-secrets';

type SecretsDoc = Record<string, string>;

// ---------- passwords (per machine, encrypted, never committed) ----------

export async function readPassword(ws: WorkspaceApi, host: HostApi, connectionId: string): Promise<string> {
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  const cipher = secrets[connectionId];
  if (!cipher) return '';
  try {
    return host.secrets.decrypt(cipher);
  } catch (err) {
    // A host that cannot read this machine's secrets (the headless CLI) says so, rather than connecting without one.
    if (err instanceof QuiverError && err.code === 'SECRET_UNAVAILABLE') throw err;
    return '';
  }
}

export async function writePassword(ws: WorkspaceApi, host: HostApi, connectionId: string, password: string | null): Promise<void> {
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  if (password) secrets[connectionId] = host.secrets.encrypt(password);
  else delete secrets[connectionId];
  await ws.store.writeLocal(SECRETS_DOC, secrets);
}

/**
 * The stored password of a connection, for dialling `resolved` (its `{{variables}}` filled in): only while it points
 * where the user saved the password for (`dbSecretTarget`), otherwise AUTH_REQUIRED with reason `secret-unbound` and
 * nothing is dialled. '' when none is stored, and without looking at it where the dial takes none: SQLite, and Redis
 * through Grafana (the Grafana driver gets no password). A Teleport or command tunnel does pass it on, so it is checked.
 */
export async function storedPasswordFor(ws: WorkspaceApi, host: HostApi, connectionId: string, resolved: DbConnection): Promise<string> {
  if (resolved.kind === 'sqlite' || resolved.access.type === 'grafana') return '';
  const password = await readPassword(ws, host, connectionId);
  if (!password) return '';
  const name = (await ws.store.get<DbConnection>(COLLECTIONS.connections, connectionId))?.name ?? resolved.name;
  await assertSecretBound(host, ws, 'db-secret', connectionId, dbSecretTarget(resolved), name, 'password');
  return password;
}

async function hasPasswordSet(ws: WorkspaceApi): Promise<Set<string>> {
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  return new Set(Object.keys(secrets));
}

export async function hasPassword(ws: WorkspaceApi, connectionId: string): Promise<boolean> {
  return (await hasPasswordSet(ws)).has(connectionId);
}

// ---------- connections ----------

/** This machine's manual order of the connections (ids), set by `db.connection.reorder`. */
export async function connectionOrder(ws: WorkspaceApi): Promise<string[]> {
  return dbConnectionOrderOf(await ws.getState<unknown>(DB_CONNECTION_ORDER_KEY, []));
}

/** The saved connections in this machine's manual order (see `db.connection.reorder`), the ones never placed by name. */
export async function listConnections(ws: WorkspaceApi): Promise<DbConnectionSummary[]> {
  const [items, withPassword, order] = await Promise.all([ws.store.list<DbConnection>(COLLECTIONS.connections), hasPasswordSet(ws), connectionOrder(ws)]);
  return sortDbConnections(
    items.map((c) => ({ ...DbConnectionSchema.parse(c), hasPassword: withPassword.has(c.id) })),
    'manual',
    { order },
  );
}

export async function getConnection(ws: WorkspaceApi, id: string): Promise<DbConnectionSummary> {
  const item = await ws.store.get<DbConnection>(COLLECTIONS.connections, id);
  if (!item) throw new QuiverError('NOT_FOUND', `Connection ${id} not found`);
  return { ...DbConnectionSchema.parse(item), hasPassword: (await hasPasswordSet(ws)).has(id) };
}

// ---------- {{variables}} in connection fields ----------

/**
 * The values `{{name}}` in a connection resolves with: the workspace's root `.env` underneath,
 * then the API module's global variables and its active environment on top. Missing files,
 * unreadable env files and a `.env` the env module refuses (a link out of the project) count as empty.
 */
export async function connectionVariables(ws: WorkspaceApi, host: HostApi): Promise<Record<string, string>> {
  let fromEnvFile: Record<string, string> = {};
  try {
    fromEnvFile = dotenvToMap(parseDotenv((await readEnvFile(ws, '.env')) ?? ''));
  } catch {
    fromEnvFile = {};
  }
  const api = await resolveVariableMap(ws, host).catch(() => ({}) as Record<string, string>);
  return { ...fromEnvFile, ...api };
}

/** A connection with its `{{variables}}` filled in, as the driver should dial it. */
export async function resolvedConnection<T extends DbConnection>(connection: T, ws: WorkspaceApi, host: HostApi): Promise<T> {
  return { ...connection, ...resolveConnectionTemplate(connection, await connectionVariables(ws, host)) };
}

// ---------- the file of a SQLite connection ----------

/**
 * Where a SQLite connection's file (its `{{variables}}` resolved) really is: `:memory:`, or its real path (links
 * followed), `inside` the project as `agentPath` judges it (not under `.git` or `.quiver`), else with the reason it is not.
 */
export async function sqlitePlace(file: string, ws: Pick<WorkspaceApi, 'path'>): Promise<{ file: string; inside: boolean; refused?: string }> {
  const abs = sqliteFilePath(file, ws.path);
  if (abs === ':memory:') return { file: abs, inside: true };
  const placed = await agentPath(ws.path, abs);
  if (placed.refused === undefined) return { file: placed.abs, inside: true };
  return { file: await realPathOf(abs), inside: false, refused: placed.refused };
}

/** An agent's SQLite file outside the project folder, or in `.git` or `.quiver`. */
export function agentSqliteRefusal(refused: string | undefined): QuiverError {
  return new QuiverError('INVALID_INPUT', `Agents may only open SQLite files inside the project folder (not under .git or .quiver): ${refused ?? 'outside the project folder'}. The user can add the connection in Quiver.`, { reason: 'path-refused' });
}

/** What the approval of a SQLite file outside the project holds: its real path, `{{variables}}` resolved. Null for `:memory:`. */
export async function sqliteAutoRunSpec(template: DbConnection, ws: WorkspaceApi, host: HostApi): Promise<{ file: string } | null> {
  if (template.kind !== 'sqlite') return null;
  const place = await sqlitePlace((await resolvedConnection(template, ws, host)).file, ws);
  return place.file === ':memory:' ? null : { file: place.file };
}

/**
 * Who opens a SQLite file: an agent's draft (only inside the project), the user's draft in the connection form
 * (anywhere, as typed), or a stored connection, which comes from the project: inside it, or a file outside it the user
 * opened on this machine (`db-sqlite-path`, recorded by a save or test from Quiver or the command line).
 */
export type SqliteOpener = 'agent' | 'user' | 'stored';

/**
 * The connection a SQLite driver opens: its file as a plain real path, checked for `opener` with its `{{variables}}`
 * resolved (so a variable changed later cannot move it), and whether the driver may create folders outside the project.
 */
async function sqliteAccess(ws: WorkspaceApi, host: HostApi, template: DbConnection, resolved: DbConnection, opener: SqliteOpener): Promise<{ connection: DbConnection; confined: boolean }> {
  if (resolved.kind !== 'sqlite') return { connection: resolved, confined: false };
  const place = await sqlitePlace(resolved.file, ws);
  if (!place.inside) {
    if (opener === 'agent') throw agentSqliteRefusal(place.refused);
    if (opener === 'stored' && !(host.autoRun && (await host.autoRun.isApproved(ws, 'db-sqlite-path', template.id, { file: place.file })))) {
      throw new QuiverError(
        'AUTH_REQUIRED',
        // Says what the file is: outside the project, under .git or .quiver, reached through a link that leads out.
        `The SQLite file of "${template.name}" is not a project file Quiver opens on its own (${place.refused ?? `${place.file} is outside the project folder`}), and it has not been opened on this machine. Open the connection, check the file, and save or test it to open it.`,
        { reason: 'sqlite-path-not-approved', connectionId: template.id },
      );
    }
  }
  return { connection: { ...resolved, file: place.file }, confined: opener === 'agent' || place.inside };
}

// ---------- access: direct, Teleport tunnel, or a tunnel command ----------

/**
 * The tunnel a Teleport-backed connection needs. PostgreSQL goes through `tsh proxy db` with the
 * database name (`--db-name`), which tsh requires; that is the connection's Database field.
 */
export function teleportSpec(connection: Pick<DbConnection, 'kind' | 'database' | 'access'>): Extract<TunnelSpec, { kind: 'teleport' }> {
  const { access } = connection;
  if (access.type !== 'teleport') throw new QuiverError('INVALID_INPUT', 'Not a Teleport connection');
  const dbName = connection.kind === 'postgres' ? connection.database.trim() : '';
  if (connection.kind === 'postgres' && !dbName) {
    throw new QuiverError('INVALID_INPUT', `PostgreSQL through Teleport needs the database name: fill in the Database field of the connection (tsh proxy db passes it as --db-name).`, { needs: 'dbName' });
  }
  return { kind: 'teleport', proxy: access.proxy, database: access.database, dbUser: access.dbUser, dbName: dbName || null };
}

/**
 * What a tunnel command connection runs: its command with `{{variables}}` resolved (dynamic ones kept as they are),
 * the spec its approval on this machine is taken over. Throws when a variable is missing.
 */
export async function tunnelAutoRunSpec(template: Pick<DbConnection, 'access'>, ws: WorkspaceApi, host: HostApi): Promise<{ command: string }> {
  if (template.access.type !== 'command') throw new QuiverError('INVALID_INPUT', 'Not a tunnel command connection');
  const vars = withStableDynamics(await connectionVariables(ws, host));
  const command = resolveTemplate(template.access.command, vars).trim();
  const missing = findUnresolved(command, vars);
  if (missing.length) throw new QuiverError('UNRESOLVED_VARIABLES', `Unresolved variables: ${missing.join(', ')}`, { missing });
  return { command };
}

/**
 * A tunnel command comes from the project, so it only runs on a machine where the user saved or tested the connection
 * with exactly this command (`db.connection.save`, or `db.connection.test`/`db.connection.databases` with the form's draft).
 */
async function assertTunnelApproved(template: DbConnection, ws: WorkspaceApi, host: HostApi): Promise<void> {
  const spec = await tunnelAutoRunSpec(template, ws, host).catch(() => null);
  if (spec && host.autoRun && (await host.autoRun.isApproved(ws, 'db-tunnel', template.id, spec))) return;
  throw new QuiverError(
    'AUTH_REQUIRED',
    `The tunnel command of "${template.name}" comes from the project and has not been run on this machine. Open the connection, check the command, and save or test it to let it run.`,
    { reason: 'tunnel-not-approved', connectionId: template.id },
  );
}

/**
 * Make sure the tunnel behind `connection.access` is running and return the connection
 * the driver should actually dial (127.0.0.1 and the tunnel port). `user` keeps the tunnel open.
 * `origin` is the stored connection (its `{{variables}}` as written) and its workspace, for the tunnel command's
 * approval; `userRan` skips that check for a draft the user is testing in the connection form right now.
 */
export async function resolveAccess(connection: DbConnection, host: HostApi, user: string, origin: { ws: WorkspaceApi; template: DbConnection; userRan?: boolean }): Promise<DbConnection> {
  const { access } = connection;
  // A Grafana data source is no tunnel: the driver talks to Grafana itself.
  if (access.type === 'direct' || access.type === 'grafana') return connection;
  const { tunnels } = getTeleport(host);
  if (access.type === 'teleport') {
    const tunnel = await tunnels.ensure(teleportSpec(connection), user);
    // Teleport's local tunnel is plaintext and already authenticated as --db-user: no TLS, MySQL and
    // PostgreSQL still need a handshake user, and Redis must not send AUTH at all.
    const dialUser = connection.kind === 'redis' ? '' : connection.user || access.dbUser;
    return { ...connection, host: '127.0.0.1', port: tunnel.port, ssl: false, user: dialUser };
  }
  if (!origin.userRan) await assertTunnelApproved(origin.template, origin.ws, host);
  // Shown (teleport.status) and named in errors as saved: the resolved command can hold a secret variable's value.
  const saved = origin.template.access.type === 'command' ? origin.template.access.command : undefined;
  const tunnel = await tunnels.ensure({ kind: 'command', command: access.command, display: saved, secrets: await tunnelSecrets(saved, origin.ws, host) }, user);
  return { ...connection, host: '127.0.0.1', port: tunnel.port };
}

/**
 * What a command tunnel's errors and what agents read of it are scrubbed with: the values the `{{variables}}` its saved
 * command references resolve to (`--token={{tok}}` gives the token itself, not the whole word), and the workspace's
 * secret variables.
 */
async function tunnelSecrets(saved: string | undefined, ws: WorkspaceApi, host: HostApi): Promise<string[]> {
  const out = await agentSecretValues(ws, host).catch(() => [] as string[]);
  if (!saved) return out;
  out.push(...textUrlScrubValues(saved));
  const vars = await connectionVariables(ws, host);
  for (const span of findVariableSpans(saved)) {
    const value = vars[span.name] ?? vars[span.name.trim()];
    if (value?.trim()) out.push(value);
  }
  return out;
}

/** Let go of the tunnel a driver was using. */
export async function releaseAccess(connection: Pick<DbConnection, 'access'>, host: HostApi, user: string, immediate: boolean): Promise<void> {
  if (connection.access.type === 'direct' || connection.access.type === 'grafana') return;
  await getTeleport(host).tunnels.release(user, { immediate });
}

/**
 * Turn a driver error on a Teleport-backed connection into TELEPORT_LOGIN_REQUIRED when the
 * real cause is a missing or expired certificate, so the UI can offer "Log in again".
 */
export async function explainAccessError(host: HostApi, connection: Pick<DbConnection, 'kind' | 'database' | 'access'>, err: unknown): Promise<unknown> {
  if (connection.access.type !== 'teleport') return err;
  if (err instanceof QuiverError && err.code === 'TELEPORT_LOGIN_REQUIRED') return err;
  const { session, tunnels } = getTeleport(host);
  const { proxy, database, dbUser } = connection.access;
  const cause = err instanceof Error ? err.message : String(err);
  let tunnel: TeleportTunnel | null = null;
  try {
    tunnel = tunnels.find(teleportSpec(connection));
  } catch {
    tunnel = null;
  }
  if (tunnel && isLoginRequiredMessage(tunnel.output.join('\n'))) {
    return new QuiverError('TELEPORT_LOGIN_REQUIRED', `Teleport rejected the tunnel for ${database}: ${cause}`, { output: tunnel.output, proxy: tunnel.proxy });
  }
  const status = await session.refresh().catch(() => null);
  const cluster = status ? findCluster(status.clusters, proxy) : undefined;
  if (status && (!cluster || cluster.state === 'expired' || cluster.state === 'logged-out')) {
    const label = cluster ? clusterLabel(cluster) : proxy || 'the current tsh profile';
    return new QuiverError(
      'TELEPORT_LOGIN_REQUIRED',
      `Your Teleport certificate for ${label} ${cluster?.state === 'expired' ? 'has expired' : 'is missing'}; the query failed with: ${cause}`,
      { cause, proxy: cluster?.proxy ?? proxy },
    );
  }
  return err;
}

// ---------- live drivers ----------

interface PooledDriver {
  driver: Driver;
  /** Config revision the driver was opened with; a newer save reopens it. */
  updatedAt: string;
  /** Tunnel user key, when the connection goes through one. */
  accessUser: string | null;
  /** The access the driver was opened with, its `{{variables}}` resolved: the cluster and tunnel it really runs on. */
  access: DbConnection['access'];
  /** Set by `db.transaction begin`, cleared by commit, rollback or a reopen. */
  inTransaction: boolean;
}

/**
 * Keeps one open driver per (workspace, connection). Drivers open lazily on first use,
 * reopen after a config change or a dropped connection, and close with the workspace.
 */
export class DriverPool {
  private readonly pools = new Map<string, Map<string, PooledDriver>>();
  private readonly opening = new Map<string, Promise<PooledDriver>>();

  /**
   * The pooled driver and its connection, whose access comes back as the driver was opened with (`{{variables}}`
   * resolved), so a failure on it is explained against the cluster and tunnel it really uses, not the template.
   */
  async acquire(ws: WorkspaceApi, host: HostApi, connectionId: string): Promise<{ connection: DbConnectionSummary; driver: Driver }> {
    const connection = await getConnection(ws, connectionId);
    const pool = this.poolFor(ws.id);
    const existing = pool.get(connectionId);
    if (existing && existing.updatedAt === connection.updatedAt && existing.driver.isAlive()) {
      // Its tunnel's tsh must not meet an ended certificate: it would log in by itself in the system browser. The pooled
      // access names the cluster the tunnel runs on; the stored one may be a {{variable}} no cluster is known by.
      if (existing.access.type === 'teleport') getTeleport(host).session.assertCertificate(existing.access.proxy);
      return { connection: { ...connection, access: existing.access }, driver: existing.driver };
    }
    if (existing) {
      pool.delete(connectionId);
      await existing.driver.close().catch(() => {});
      if (existing.accessUser) await releaseAccess(existing, host, existing.accessUser, false);
    }
    const key = `${ws.id}/${connectionId}`;
    let pending = this.opening.get(key);
    if (!pending) {
      pending = (async () => {
        const accessUser = connection.access.type === 'direct' || connection.access.type === 'grafana' ? null : key;
        const resolved = await resolvedConnection(connection, ws, host);
        // Before any driver: a SQLite file outside the project only opens where the user opened it.
        const sqlite = await sqliteAccess(ws, host, connection, resolved, 'stored');
        // Before any tunnel starts: a stored password only goes where it was saved for.
        const password = await storedPasswordFor(ws, host, connectionId, resolved);
        const effective = await resolveAccess(sqlite.connection, host, key, { ws, template: connection });
        const driver = createDriver(effective, password, ws.path, host, { confined: sqlite.confined });
        try {
          await driver.connect();
        } catch (err) {
          if (accessUser) await releaseAccess(connection, host, accessUser, false);
          throw await explainAccessError(host, resolved, err);
        }
        const pooled: PooledDriver = { driver, updatedAt: connection.updatedAt, accessUser, access: resolved.access, inTransaction: false };
        pool.set(connectionId, pooled);
        return pooled;
      })().finally(() => this.opening.delete(key));
      this.opening.set(key, pending);
    }
    const pooled = await pending;
    return { connection: { ...connection, access: pooled.access }, driver: pooled.driver };
  }

  /** Close the live driver. `immediate` also stops its tunnel now instead of after the grace period. */
  async close(workspaceId: string, connectionId: string, host?: HostApi, options: { immediate?: boolean } = {}): Promise<boolean> {
    const pool = this.pools.get(workspaceId);
    const entry = pool?.get(connectionId);
    if (!pool || !entry) return false;
    pool.delete(connectionId);
    await entry.driver.close().catch(() => {});
    if (entry.accessUser && host) await releaseAccess(entry, host, entry.accessUser, options.immediate ?? true);
    return true;
  }

  async closeWorkspace(workspaceId: string, host?: HostApi): Promise<void> {
    const pool = this.pools.get(workspaceId);
    if (!pool) return;
    this.pools.delete(workspaceId);
    await Promise.all(
      [...pool.values()].map(async (p) => {
        await p.driver.close().catch(() => {});
        if (p.accessUser && host) await releaseAccess(p, host, p.accessUser, true);
      }),
    );
  }

  isOpen(workspaceId: string, connectionId: string): boolean {
    const entry = this.pools.get(workspaceId)?.get(connectionId);
    return Boolean(entry?.driver.isAlive());
  }

  /** The open driver, without opening one: for cancelling a statement that is running on it. */
  peek(workspaceId: string, connectionId: string): Driver | null {
    const entry = this.pools.get(workspaceId)?.get(connectionId);
    return entry?.driver.isAlive() ? entry.driver : null;
  }

  isInTransaction(workspaceId: string, connectionId: string): boolean {
    const entry = this.pools.get(workspaceId)?.get(connectionId);
    return Boolean(entry?.driver.isAlive() && entry.inTransaction);
  }

  setTransaction(workspaceId: string, connectionId: string, open: boolean): void {
    const entry = this.pools.get(workspaceId)?.get(connectionId);
    if (entry) entry.inTransaction = open;
  }

  private poolFor(workspaceId: string): Map<string, PooledDriver> {
    let pool = this.pools.get(workspaceId);
    if (!pool) {
      pool = new Map();
      this.pools.set(workspaceId, pool);
    }
    return pool;
  }
}

/** The password a throwaway driver dials with: one given for this call, or the one stored for a saved connection (`storedFor`, its id). */
export type DriverPassword = string | { storedFor: string };

/**
 * Open a throwaway driver for an unsaved connection, e.g. the "Test" button in the editor. `userRan` says the user
 * runs this draft from the form themselves, so its tunnel command needs no earlier approval. A stored password is
 * only used while the draft points where it was saved for (`storedPasswordFor`). `sqlite` says who opens a SQLite
 * draft's file: `user` (the form, from Quiver or the command line) anywhere, an `agent` only inside the project.
 */
export async function withTemporaryDriver<T>(
  connection: DbConnection,
  password: DriverPassword,
  ws: WorkspaceApi,
  host: HostApi,
  fn: (driver: Driver) => Promise<T>,
  userRan = false,
  sqlite: Exclude<SqliteOpener, 'stored'> = 'agent',
): Promise<T> {
  const user = `temp/${newId()}`;
  const workspacePath = ws.path;
  const resolved = await resolvedConnection(connection, ws, host);
  // Checked with the variables resolved as they are now, before any driver exists.
  const opened = await sqliteAccess(ws, host, connection, resolved, sqlite);
  const secret = typeof password === 'string' ? password : await storedPasswordFor(ws, host, password.storedFor, resolved);
  const effective = await resolveAccess(opened.connection, host, user, { ws, template: connection, userRan });
  const driver = createDriver(effective, secret, workspacePath, host, { confined: opened.confined });
  try {
    await driver.connect();
    return await fn(driver);
  } catch (err) {
    // The resolved connection, so the error names the cluster and tunnel, not a {{variable}}.
    throw await explainAccessError(host, resolved, err);
  } finally {
    await driver.close().catch(() => {});
    // Keep the tunnel around briefly: Test is usually followed by Save and a first query.
    await releaseAccess(connection, host, user, false);
  }
}
