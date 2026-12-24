import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DB_CONNECTION_ORDER_KEY,
  DbConnectionSchema,
  dbConnectionOrderOf,
  QuiverError,
  clusterLabel,
  dbAcceptsAnyCertificate,
  dbExtraCaPath,
  dbSecretTarget,
  dotenvToMap,
  findCluster,
  findUnresolved,
  findVariableSpans,
  textUrlScrubValues,
  isLoginRequiredMessage,
  isSecretKey,
  newId,
  parseDotenv,
  refuseInsecureForAgent,
  resolveConnectionTemplate,
  resolveTemplate,
  sortDbConnections,
  usesVariables,
  type DbConnection,
  type DbConnectionSummary,
  type HostApi,
  type TeleportTunnel,
  type WorkspaceApi,
  withStableDynamics,
} from '@quiver/core';
import { resolveProjectPath } from '@quiver/core/node';
import { agentSecretValues, getActiveEnvironmentId, resolveVariableMap, secretVariableNames } from '../api/env';
import { agentPath, realPathOf } from '../api/paths';
import { readEnvFile } from '../env/files';
import { assertSecretBound, storedHere } from '../secret-binding';
import { getTeleport } from '../teleport/runtime';
import type { TunnelSpec } from '../teleport/tunnels';
import { createDriver, sqliteFilePath, type DialConnection, type Driver } from './drivers';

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
    // A host that cannot read this machine's secrets (the headless CLI) says so, rather than connecting without one; so
    // does a value refused as not encrypted on this machine (reason `not-encrypted-here`), which is not reported as
    // stored either (`hasPasswordSet`), so the form asks for it again.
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
 * `ca` is the connection's CA file as read now (`sslCaFor`): its content is part of the target.
 */
export async function storedPasswordFor(ws: WorkspaceApi, host: HostApi, connectionId: string, resolved: DbConnection, ca: SslCa | null = null): Promise<string> {
  if (resolved.kind === 'sqlite' || resolved.access.type === 'grafana') return '';
  const password = await readPassword(ws, host, connectionId);
  if (!password) return '';
  const name = (await ws.store.get<DbConnection>(COLLECTIONS.connections, connectionId))?.name ?? resolved.name;
  await assertSecretBound(host, ws, 'db-secret', connectionId, dbSecretTarget(resolved, ca?.sha256), name, 'password');
  return password;
}

/** The connections with a stored password; with `host`, one refused as not encrypted on this machine does not count (`storedHere`). */
async function hasPasswordSet(ws: WorkspaceApi, host?: HostApi): Promise<Set<string>> {
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  return new Set(Object.entries(secrets).filter(([, cipher]) => !host || storedHere(host, cipher)).map(([id]) => id));
}

export async function hasPassword(ws: WorkspaceApi, connectionId: string, host?: HostApi): Promise<boolean> {
  return (await hasPasswordSet(ws, host)).has(connectionId);
}

// ---------- connections ----------

/** This machine's manual order of the connections (ids), set by `db.connection.reorder`. */
export async function connectionOrder(ws: WorkspaceApi): Promise<string[]> {
  return dbConnectionOrderOf(await ws.getState<unknown>(DB_CONNECTION_ORDER_KEY, []));
}

/** The saved connections in this machine's manual order (see `db.connection.reorder`), the ones never placed by name. */
export async function listConnections(ws: WorkspaceApi, host?: HostApi): Promise<DbConnectionSummary[]> {
  const [items, withPassword, order] = await Promise.all([ws.store.list<DbConnection>(COLLECTIONS.connections), hasPasswordSet(ws, host), connectionOrder(ws)]);
  return sortDbConnections(
    items.map((c) => ({ ...DbConnectionSchema.parse(c), hasPassword: withPassword.has(c.id) })),
    'manual',
    { order },
  );
}

export async function getConnection(ws: WorkspaceApi, id: string, host?: HostApi): Promise<DbConnectionSummary> {
  const item = await ws.store.get<DbConnection>(COLLECTIONS.connections, id);
  if (!item) throw new QuiverError('NOT_FOUND', `Connection ${id} not found`);
  return { ...DbConnectionSchema.parse(item), hasPassword: (await hasPasswordSet(ws, host)).has(id) };
}

// ---------- {{variables}} in connection fields ----------

/**
 * The values `{{name}}` in a connection resolves with: the workspace's root `.env` underneath,
 * then the API module's global variables and its active environment on top. Missing files,
 * unreadable env files and a `.env` the env module refuses (a link out of the project) count as empty.
 */
export async function connectionVariables(ws: WorkspaceApi, host: HostApi): Promise<Record<string, string>> {
  const api = await resolveVariableMap(ws, host).catch(() => ({}) as Record<string, string>);
  return { ...(await envFileVariables(ws)), ...api };
}

async function envFileVariables(ws: WorkspaceApi): Promise<Record<string, string>> {
  try {
    return dotenvToMap(parseDotenv((await readEnvFile(ws, '.env')) ?? ''));
  } catch {
    return {};
  }
}

/**
 * `connectionVariables`, with the names whose value an agent only ever sees masked: a secret API variable, and a
 * `.env` key the env module masks (`isSecretKey`). Both are read for one environment, so switching it meanwhile cannot
 * pair one environment's values with another's secrets.
 */
async function variablesWithSecrets(ws: WorkspaceApi, host: HostApi): Promise<{ values: Record<string, string>; secret: Set<string> }> {
  const environmentId = await getActiveEnvironmentId(ws);
  const fromFile = await envFileVariables(ws);
  const api = await resolveVariableMap(ws, host, environmentId).catch(() => ({}) as Record<string, string>);
  // Not to be told which of them are secret: then all of them are.
  const secret = await secretVariableNames(ws, host, environmentId).catch(() => new Set(Object.keys(api)));
  for (const [name, value] of Object.entries(fromFile)) if (!(name in api) && isSecretKey(name, value)) secret.add(name);
  return { values: { ...fromFile, ...api }, secret };
}

/**
 * Whether the name of the database a connection opens comes from what agents may not read: a secret variable in its
 * Database field or, for PostgreSQL without one, what `pg` takes instead: this machine's PGDATABASE, then the user name.
 */
export function databaseNameIsSecret(template: Pick<DbConnection, 'kind' | 'database' | 'user'>, resolvedDatabase: string, secret: ReadonlySet<string>, pgDatabase = process.env['PGDATABASE']): boolean {
  const namesSecret = (field: string) => [...usesVariables(field)].some((name) => secret.has(name));
  if (template.kind === 'sqlite') return false;
  if (resolvedDatabase || template.kind !== 'postgres') return namesSecret(template.database);
  return Boolean(pgDatabase) || namesSecret(template.user);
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

// ---------- TLS: any certificate accepted, a CA file of the connection's own ----------

/**
 * An agent (`caller` 'mcp') never uses a connection that accepts any certificate (`sslInsecure` where it takes effect:
 * TLS on, a kind and access that dial with TLS, `dbAcceptsAnyCertificate`), whoever opened it or saved it: the setting
 * comes from the project, and turning the check off is the user's call (`refuseInsecureForAgent`). A flag left where it
 * does nothing (a SQLite connection, TLS off) refuses nothing.
 */
export function refuseInsecureConnection(caller: string, connection: Pick<DbConnection, 'kind' | 'access' | 'ssl' | 'sslInsecure'>): void {
  refuseInsecureForAgent(caller, dbAcceptsAnyCertificate(connection));
}

/** A connection's CA file as read: its PEM text for the driver and the SHA-256 of its bytes for the password binding. */
export interface SslCa {
  pem: string;
  sha256: string;
}

/**
 * The CA file a connection trusts on top of the default list (`sslCa`, when it takes effect: `dbExtraCaPath`), read
 * now, or null. A relative path is a project file (`resolveProjectPath`: not outside the project, not under .git or
 * .quiver); an absolute one is the user's choice. One that cannot be read, or holds no PEM certificate, is an error
 * before anything is dialled.
 */
export async function sslCaFor(ws: Pick<WorkspaceApi, 'path'>, connection: Pick<DbConnection, 'name' | 'kind' | 'access' | 'ssl' | 'sslInsecure' | 'sslCa'>): Promise<SslCa | null> {
  const given = dbExtraCaPath(connection);
  if (!given) return null;
  const refuse = (why: string) =>
    new QuiverError('INVALID_INPUT', `The CA file of "${connection.name}" (${given}) ${why}, so nothing was dialled. Open the connection and choose the CA file again under Use TLS.`, { reason: 'ssl-ca-unreadable', file: given });
  let file = given;
  if (!path.isAbsolute(given)) {
    const placed = await resolveProjectPath(ws.path, given);
    if (placed.refused !== undefined) throw refuse(`is not a file in the project (${placed.refused}); give a path inside the project or an absolute one`);
    file = placed.abs;
  }
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file);
  } catch (err) {
    throw refuse(`cannot be read: ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'there is no such file' : (err as Error).message}`);
  }
  const pem = bytes.toString('utf8');
  if (!/-----BEGIN CERTIFICATE-----/.test(pem)) throw refuse('holds no PEM certificate (-----BEGIN CERTIFICATE-----)');
  return { pem, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** What the approval of a connection's CA file is bound to: the path as saved and the file's content. */
export function sslCaApproval(connection: Pick<DbConnection, 'kind' | 'access' | 'ssl' | 'sslInsecure' | 'sslCa'>, ca: SslCa): { file: string; sha256: string } {
  return { file: dbExtraCaPath(connection), sha256: ca.sha256 };
}

/**
 * The CA file of a stored connection (`sslCaFor`), trusted only as the user gave it on this machine: its path and
 * content were recorded when the user saved the connection (`db-ssl-ca`). A file that changed since, or one
 * a pulled connection names, is refused before anything is dialled, with or without a stored password, so whoever can
 * write the file (a pull, an agent writing project files) cannot decide which servers the connection trusts.
 */
export async function approvedSslCa(ws: WorkspaceApi, host: HostApi, template: Pick<DbConnection, 'id' | 'name'>, resolved: DbConnection): Promise<SslCa | null> {
  const ca = await sslCaFor(ws, resolved);
  if (!ca) return null;
  if (!(host.autoRun && (await host.autoRun.isApproved(ws, 'db-ssl-ca', template.id, sslCaApproval(resolved, ca))))) {
    throw new QuiverError(
      'AUTH_REQUIRED',
      `The CA file of "${template.name}" (${dbExtraCaPath(resolved)}) is not the one confirmed on this machine (it changed, or the connection came with it), so nothing was dialled. Open the connection, check the CA file, and save it.`,
      { reason: 'ssl-ca-not-approved', connectionId: template.id },
    );
  }
  return ca;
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
export async function resolveAccess(connection: DbConnection, host: HostApi, user: string, origin: { ws: WorkspaceApi; template: DbConnection; userRan?: boolean }): Promise<DialConnection> {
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
  // The tunnel forwards raw TCP to the server: TLS still runs end to end with it, and its certificate names the host as saved.
  return { ...connection, host: '127.0.0.1', port: tunnel.port, tlsHost: connection.host };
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
  /** The database name it opened with is one agents may not read (`databaseNameIsSecret`), as the variables were then. */
  secretDatabase: boolean;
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
   * The pooled driver and its connection (refused to an agent when it accepts any certificate), whose access comes back as the driver was opened with (`{{variables}}`
   * resolved), so a failure on it is explained against the cluster and tunnel it really uses, not the template.
   * `secretDatabase` also is as it was opened: an agent switching the environment since changes neither.
   */
  async acquire(ws: WorkspaceApi, host: HostApi, connectionId: string, caller: string): Promise<{ connection: DbConnectionSummary; driver: Driver; secretDatabase: boolean }> {
    const connection = await getConnection(ws, connectionId);
    // Before a pooled driver is handed out: the pool is shared, so one the user opened must not reach an agent.
    refuseInsecureConnection(caller, connection);
    const pool = this.poolFor(ws.id);
    const existing = pool.get(connectionId);
    if (existing && existing.updatedAt === connection.updatedAt && existing.driver.isAlive()) {
      // Its tunnel's tsh must not meet an ended certificate: it would log in by itself in the system browser. The pooled
      // access names the cluster the tunnel runs on; the stored one may be a {{variable}} no cluster is known by.
      if (existing.access.type === 'teleport') getTeleport(host).session.assertCertificate(existing.access.proxy);
      return { connection: { ...connection, access: existing.access }, driver: existing.driver, secretDatabase: existing.secretDatabase };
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
        const variables = await variablesWithSecrets(ws, host);
        const resolved = { ...connection, ...resolveConnectionTemplate(connection, variables.values) };
        const secretDatabase = databaseNameIsSecret(connection, resolved.database, variables.secret);
        // Before any driver: a SQLite file outside the project only opens where the user opened it.
        const sqlite = await sqliteAccess(ws, host, connection, resolved, 'stored');
        // Before any tunnel starts: the CA file is read, and a stored password only goes where it was saved for (the CA's content included).
        const ca = await approvedSslCa(ws, host, connection, resolved);
        const password = await storedPasswordFor(ws, host, connectionId, resolved, ca);
        const effective = await resolveAccess(sqlite.connection, host, key, { ws, template: connection });
        const driver = await createDriver(ca ? { ...effective, tlsCa: ca.pem } : effective, password, ws.path, host, { confined: sqlite.confined });
        try {
          await driver.connect();
        } catch (err) {
          if (accessUser) await releaseAccess(connection, host, accessUser, false);
          throw await explainAccessError(host, resolved, err);
        }
        const pooled: PooledDriver = { driver, updatedAt: connection.updatedAt, accessUser, access: resolved.access, secretDatabase, inTransaction: false };
        pool.set(connectionId, pooled);
        return pooled;
      })().finally(() => this.opening.delete(key));
      this.opening.set(key, pending);
    }
    const pooled = await pending;
    return { connection: { ...connection, access: pooled.access }, driver: pooled.driver, secretDatabase: pooled.secretDatabase };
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
 * `caller` is who runs it: an agent's draft that accepts any certificate is refused before anything is resolved.
 */
export async function withTemporaryDriver<T>(
  connection: DbConnection,
  password: DriverPassword,
  ws: WorkspaceApi,
  host: HostApi,
  fn: (driver: Driver) => Promise<T>,
  options: { caller: string; userRan?: boolean; sqlite?: Exclude<SqliteOpener, 'stored'> },
): Promise<T> {
  const { caller, userRan = false, sqlite = 'agent' } = options;
  refuseInsecureConnection(caller, connection);
  const user = `temp/${newId()}`;
  const workspacePath = ws.path;
  const resolved = await resolvedConnection(connection, ws, host);
  // Checked with the variables resolved as they are now, before any driver exists.
  const opened = await sqliteAccess(ws, host, connection, resolved, sqlite);
  // The user testing a CA file they just chose in the form reads it as it is. A draft that names the stored
  // connection's own CA file (a test of the connection as saved, an agent's draft) is held to the confirmed file.
  const stored = await ws.store.get<DbConnection>(COLLECTIONS.connections, connection.id);
  const ownChoice = (caller === 'ui' || caller === 'cli') && (!stored || dbExtraCaPath(DbConnectionSchema.parse(stored)) !== dbExtraCaPath(connection));
  const ca = ownChoice ? await sslCaFor(ws, resolved) : await approvedSslCa(ws, host, connection, resolved);
  const secret = typeof password === 'string' ? password : await storedPasswordFor(ws, host, password.storedFor, resolved, ca);
  const effective = await resolveAccess(opened.connection, host, user, { ws, template: connection, userRan });
  const driver = await createDriver(ca ? { ...effective, tlsCa: ca.pem } : effective, secret, workspacePath, host, { confined: opened.confined });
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
