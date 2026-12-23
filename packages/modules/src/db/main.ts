import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  DB_CONNECTION_ORDER_KEY,
  DB_SCHEMA_FILTER_KEY,
  DbConnectionDraftSchema,
  DbConnectionSchema,
  DbKindSchema,
  DbTableEditSchema,
  EXPORT_EXTENSIONS,
  QuiverError,
  REDACTED,
  REDIS_ACTIONS,
  REDIS_ACTION_DESCRIPTIONS,
  SQL_ACTIONS,
  SQL_ACTION_DESCRIPTIONS,
  SavedQueryDraftSchema,
  TABLE_EDITS_ACTIONS,
  SavedQuerySchema,
  buildTableEdits,
  collectRedisKeys,
  dbAcceptsAnyCertificate,
  dbExtraCaPath,
  dbSecretTarget,
  dbAccessProblem,
  dbDataCollection,
  defaultPort,
  defineCommand,
  defineModule,
  formatRows,
  isSqlKind,
  newDbConnection,
  newId,
  newSavedQuery,
  normalizeGrafanaUrl,
  nowIso,
  parseSchemaFilters,
  redisCommandIsReadOnly,
  redisCommandsAction,
  redisScriptIsReadOnly,
  refuseInsecureForAgent,
  reorderDbConnections,
  scrubAgentError,
  scrubDeep,
  scrubText,
  secretMatcher,
  withSecretsDropped,
  scriptAction,
  scriptIsReadOnly,
  sqliteFileStatement,
  tableDatabase,
  tableEditsAction,
  tableFilterClause,
  tableFilterIsRead,
  usesVariables,
  withDbTlsCleared,
  withSchemaFilter,
  type CommandContext,
  type CommandDefinition,
  type DbConnection,
  type DbConnectionDraft,
  type DbConnectionSummary,
  type DbConnectionTest,
  type DbExportFormat,
  type DbExportResult,
  type DbHistoryEntry,
  type DbQueryResult,
  type DbSchemaMatch,
  type DbTableApplyResult,
  type DbTableColumns,
  type DbTableEdit,
  type DbTableRows,
  type GrafanaRedisDatasource,
  type LogsSession,
  type SavedQuery,
  type HostApi,
  type SqlKind,
  type SqliteFileStatement,
  type WorkspaceApi,
} from '@quiver/core';
import { z } from 'zod';
import { approveAutoRun, byUser, forgetAutoRun } from '../auto-run';
import { bindSecret, forgetSecret } from '../secret-binding';
import { connectionCopy } from './copy';
import {
  COLLECTIONS,
  DriverPool,
  HISTORY_LOG,
  agentSqliteRefusal,
  connectionOrder,
  explainAccessError,
  getConnection,
  hasPassword,
  listConnections,
  readPassword,
  refuseInsecureConnection,
  resolvedConnection,
  sqliteAutoRunSpec,
  sqlitePlace,
  sslCaApproval,
  sslCaFor,
  tunnelAutoRunSpec,
  withTemporaryDriver,
  writePassword,
  type DriverPassword,
} from './connections';
import { agentSecretValues } from '../api/env';
import { exportPath } from '../api/paths';
import { grafanaSessions } from '../grafana/sessions';
import { loginForUse } from '../teleport/runtime';
import { grafanaRedisDatasources, sqliteFilePath, type Driver, type RedisDriverApi } from './drivers';

const pool = new DriverPool();

function ws(ctx: CommandContext): WorkspaceApi {
  return ctx.workspace!;
}

/**
 * Run `fn`, and once more when it stopped on an ended Teleport certificate that Quiver could log in again for (the
 * user's own request with Sign in inside Quiver on, see `loginForUse`). Only opening a connection goes through here,
 * never a statement, so nothing runs twice.
 */
async function retryAfterLogin<T>(ctx: CommandContext, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!(await loginForUse(ctx.host, ctx.caller, err))) throw err;
    return fn();
  }
}

/** The pooled driver, logging in through Quiver first when its Teleport certificate ended (see `retryAfterLogin`). */
function acquire(ctx: CommandContext, connectionId: string): ReturnType<DriverPool['acquire']> {
  return retryAfterLogin(ctx, () => pool.acquire(ws(ctx), ctx.host, connectionId, ctx.caller));
}

/** Acquire the pooled driver and translate tunnel/certificate failures into TELEPORT_LOGIN_REQUIRED. */
async function withDriver<T>(ctx: CommandContext, connectionId: string, fn: (driver: Driver, connection: DbConnectionSummary, secretDatabase: boolean) => Promise<T>): Promise<T> {
  const { connection, driver, secretDatabase } = await acquire(ctx, connectionId);
  try {
    return await fn(driver, connection, secretDatabase);
  } catch (err) {
    throw await explainAccessError(ctx.host, connection, err);
  }
}

function requireRedis(driver: { kind: string }): RedisDriverApi {
  if (driver.kind !== 'redis') throw new QuiverError('INVALID_INPUT', 'This command needs a Redis connection');
  return driver as RedisDriverApi;
}

function requireSql(connection: DbConnectionSummary): void {
  if (!isSqlKind(connection.kind)) throw new QuiverError('INVALID_INPUT', 'This command needs a SQL connection (MySQL, PostgreSQL or SQLite)');
}

function beginStatement(kind: DbConnection['kind']): string {
  return kind === 'mysql' ? 'START TRANSACTION' : 'BEGIN';
}

async function recordHistory(ctx: CommandContext, entry: DbHistoryEntry): Promise<void> {
  const w = ws(ctx);
  await w.store.appendLog(HISTORY_LOG, entry);
  ctx.host.emit('store.changed', { workspaceId: w.id, collection: HISTORY_LOG });
}

function announceData(ctx: CommandContext, connectionId: string): void {
  ctx.host.emit('store.changed', { workspaceId: ws(ctx).id, collection: dbDataCollection(connectionId) });
}

/**
 * A connection whose access fits its kind, with the Grafana address normalised (unless it holds
 * {{variables}}, which resolve when the connection opens).
 */
function checkedAccess<T extends DbConnection>(connection: T): T {
  const problem = dbAccessProblem(connection);
  if (problem) throw new QuiverError('INVALID_INPUT', problem);
  const { access } = connection;
  if (access.type !== 'grafana' || access.grafanaUrl.includes('{{') || !access.grafanaUrl.trim()) return connection;
  const grafanaUrl = normalizeGrafanaUrl(access.grafanaUrl);
  if (!grafanaUrl) throw new QuiverError('INVALID_INPUT', `"${access.grafanaUrl}" is not an http(s) address`);
  return { ...connection, access: { ...access, grafanaUrl } };
}

/** Where a connection sends its password: the kind, the address, TLS (whether it verifies the certificate, and the CA file it trusts) and the way in (a tunnel, a Grafana). */
function passwordTarget(c: DbConnection): string {
  return JSON.stringify([c.kind, c.host.trim().toLowerCase(), c.port || defaultPort(c.kind), c.ssl, dbAcceptsAnyCertificate(c), dbExtraCaPath(c), c.access]);
}

/** A draft without the keys it gives as undefined: a field left out keeps the stored value when spread over it. */
function definedOnly<T extends object>(draft: T): T {
  return Object.fromEntries(Object.entries(draft).filter(([, value]) => value !== undefined)) as T;
}

/** What a connection dials with: everything but its name, its production guard and its timestamps. */
function dialled(c: DbConnection): Omit<DbConnection, 'id' | 'name' | 'production' | 'createdAt' | 'updatedAt'> {
  const { id: _id, name: _name, production: _production, createdAt: _created, updatedAt: _updated, ...rest } = c;
  return rest;
}

/** A draft as saving or testing it would have it: over the stored connection it names, the access an agent was shown kept. Null when it does not parse (the handler refuses it). */
async function mergedDraft(w: WorkspaceApi, given: DbConnectionDraft): Promise<{ existing?: DbConnection; draft: DbConnectionDraft; next: DbConnection } | null> {
  const stored = given.id ? await w.store.get<DbConnection>(COLLECTIONS.connections, given.id) : undefined;
  const existing = stored ? DbConnectionSchema.parse(stored) : undefined;
  // The access exactly as an agent was shown it (URL credentials masked) is the stored one, as the save keeps it.
  const draft = existing && given.access && JSON.stringify(connectionForAgent(existing.access)) === JSON.stringify(given.access) ? { ...given, access: existing.access } : given;
  const parsed = DbConnectionSchema.safeParse({ ...(existing ?? newDbConnection(draft.kind)), ...definedOnly(draft), id: draft.id ?? 'draft', createdAt: 'draft', updatedAt: 'draft' });
  return parsed.success ? { existing, draft, next: withDbTlsCleared(parsed.data) } : null;
}

/**
 * Whether saving or testing `draft` would do what agents need mutations for: run a tunnel command
 * that is not the one already saved (it starts any process), point a connection whose password
 * is stored at another place without giving a password of its own (the stored one would be sent there),
 * dial anything new with `{{variables}}` in it (they resolve from `.env` and the API environment's
 * secrets, which would be sent to wherever the draft points), or open a SQLite file that may be written
 * or created (not read-only, or not there yet). A stored connection dialled as it is saved, or only renamed,
 * is none of the first three.
 */
async function draftNeedsMutations(w: WorkspaceApi, host: HostApi, given: DbConnectionDraft, password: string | undefined, clearPassword = false): Promise<boolean> {
  const merged = await mergedDraft(w, given);
  if (!merged) return false;
  const { existing, draft, next } = merged;
  if (next.kind === 'sqlite') {
    let file: string;
    try {
      file = sqliteFilePath((await resolvedConnection(next, w, host)).file, w.path);
    } catch {
      // Refused by the handler.
      return false;
    }
    if (file !== ':memory:' && (!next.readOnly || !(await fs.stat(file).then(() => true, () => false)))) return true;
  }
  if (next.access.type === 'command' && !(existing?.access.type === 'command' && existing.access.command === next.access.command)) return true;
  // A Redis through Grafana signs in in a Quiver window, as Logs and Metabase do: moving it to another Grafana would open
  // the user's next sign-in there, where a look-alike page could ask for the password.
  // Also a connection switched to Grafana access: the next sign-in window on it would open at the address given.
  if (existing && next.access.type === 'grafana' && (existing.access.type !== 'grafana' || normalizeGrafanaUrl(existing.access.grafanaUrl) !== normalizeGrafanaUrl(next.access.grafanaUrl))) return true;
  if (usesVariables(dialled(next)).size && (!existing || JSON.stringify(dialled(existing)) !== JSON.stringify(dialled(next)))) return true;
  if (!draft.id || password !== undefined || clearPassword || !(await hasPassword(w, draft.id, host))) return false;
  return !existing || passwordTarget(existing) !== passwordTarget(next);
}

/**
 * An agent's SQLite draft opens files inside the project only (not under `.git` or `.quiver`), its `{{variables}}`
 * resolved as they are now: refused before the user is asked, and again in the handler, whatever the permissions.
 * The driver checks once more when it opens the file, so a variable changed in between cannot move it.
 */
async function refuseAgentSqliteDraft(ctx: CommandContext, given: DbConnectionDraft | undefined): Promise<void> {
  if (ctx.caller !== 'mcp' || !given) return;
  const w = ws(ctx);
  const merged = await mergedDraft(w, given);
  if (merged?.next.kind !== 'sqlite') return;
  const place = await sqlitePlace((await resolvedConnection(merged.next, w, ctx.host)).file, w);
  if (!place.inside) throw agentSqliteRefusal(place.refused);
}

const TLS_TRUST_REFUSAL =
  'What a connection\'s TLS trusts ("Accept any certificate" and the CA file) is for the user to set in Quiver: agents can neither set nor change it, though they can use a connection that has a CA file. Leave sslInsecure and sslCa out (or as they are) and ask the user to change them from the Quiver window.';

/**
 * An agent never decides what a connection's TLS trusts: the connection as saving or testing would have it (`next`,
 * its TLS options cleared where they do nothing) must not accept any certificate (`refuseInsecureForAgent`), and its
 * `sslInsecure` and `sslCa` must be those of `before` (the stored connection, or a new one's defaults) in either
 * direction, so an agent neither adds a CA nor drops the user's opt-out. A draft that leaves them out keeps them.
 */
function refuseAgentTlsTrust(caller: string, before: DbConnection | undefined, next: DbConnection): void {
  if (caller !== 'mcp') return;
  const after = withDbTlsCleared(next);
  refuseInsecureForAgent(caller, dbAcceptsAnyCertificate(after));
  const was = withDbTlsCleared(before ?? newDbConnection(next.kind));
  if (after.sslInsecure !== was.sslInsecure || after.sslCa.trim() !== was.sslCa.trim()) throw new QuiverError('INVALID_INPUT', TLS_TRUST_REFUSAL, { reason: 'tls-trust' });
}

/**
 * An agent's draft never sets what TLS trusts (`refuseAgentTlsTrust`, over the stored connection it names): refused
 * before the user is asked and in the handler, whatever the permissions.
 */
async function refuseAgentTlsDraft(ctx: CommandContext, given: DbConnectionDraft | undefined): Promise<void> {
  if (ctx.caller !== 'mcp' || !given) return;
  const merged = await mergedDraft(ws(ctx), given);
  if (merged) return refuseAgentTlsTrust(ctx.caller, merged.existing, merged.next);
  // Not a connection the handler takes; still, nothing that asks for it gets past here.
  refuseInsecureForAgent(ctx.caller, given.ssl !== false && given.sslInsecure === true);
  if (given.sslCa?.trim()) throw new QuiverError('INVALID_INPUT', TLS_TRUST_REFUSAL, { reason: 'tls-trust' });
}

/** What an agent's draft (save, test, list the databases) is refused for before anything else: TLS trust it sets, a SQLite file outside the project. */
async function refuseAgentDraft(ctx: CommandContext, given: DbConnectionDraft | undefined): Promise<void> {
  await refuseAgentTlsDraft(ctx, given);
  await refuseAgentSqliteDraft(ctx, given);
}

/** An agent naming a stored connection that accepts any certificate (where that takes effect) is refused before it is asked about or opened. */
async function refuseAgentInsecureStored(ctx: CommandContext, connectionId: unknown): Promise<void> {
  if (ctx.caller !== 'mcp' || typeof connectionId !== 'string' || !connectionId) return;
  const stored = await ws(ctx).store.get<DbConnection>(COLLECTIONS.connections, connectionId);
  const parsed = stored ? DbConnectionSchema.safeParse(stored) : null;
  if (parsed?.success) refuseInsecureConnection(ctx.caller, parsed.data);
}

/**
 * A draft that names a stored connection and leaves its TLS trust out dials with the stored one (as a save would keep
 * it), not with the defaults: an agent's test of a connection with a CA file uses that file.
 */
async function withStoredTls(w: WorkspaceApi, given: DbConnectionDraft): Promise<DbConnectionDraft> {
  if (!given.id || (given.sslInsecure !== undefined && given.sslCa !== undefined)) return given;
  const stored = await w.store.get<DbConnection>(COLLECTIONS.connections, given.id);
  const parsed = stored ? DbConnectionSchema.safeParse(stored) : null;
  if (!parsed?.success) return given;
  return { ...given, sslInsecure: given.sslInsecure ?? parsed.data.sslInsecure, sslCa: given.sslCa ?? parsed.data.sslCa };
}

/**
 * The user saved or tested a SQLite connection (from Quiver or the command line): its file, as it resolves now, may be
 * opened on this machine from then on even outside the project (`db-sqlite-path`). As `approveTunnel`: a draft only
 * approves the stored connection whose id it carries when both resolve to the same file. Agents never approve one.
 */
async function approveSqlitePath(ctx: CommandContext, connection: DbConnection, saved: boolean): Promise<void> {
  if (connection.kind !== 'sqlite' || !byUser(ctx)) return;
  const w = ws(ctx);
  if (saved) return approveAutoRun(ctx, 'db-sqlite-path', connection.id, () => sqliteAutoRunSpec(connection, w, ctx.host));
  const stored = await w.store.get<DbConnection>(COLLECTIONS.connections, connection.id);
  const parsed = stored ? DbConnectionSchema.safeParse(stored) : null;
  if (!parsed?.success || parsed.data.kind !== 'sqlite') return;
  const [draftSpec, storedSpec] = await Promise.all([sqliteAutoRunSpec(connection, w, ctx.host), sqliteAutoRunSpec(parsed.data, w, ctx.host)].map((p) => p.catch(() => null)));
  if (draftSpec && storedSpec && draftSpec.file === storedSpec.file) await approveAutoRun(ctx, 'db-sqlite-path', parsed.data.id, () => storedSpec);
}

/**
 * The user saving a connection confirms its CA file as it is now, path and content (`db-ssl-ca`); a connection
 * without one has nothing to confirm. A test does not: it would confirm a file changed behind the user's back.
 */
async function approveSslCa(ctx: CommandContext, connection: DbConnection): Promise<void> {
  if (!byUser(ctx)) return;
  if (!dbExtraCaPath(connection)) return forgetAutoRun(ctx, 'db-ssl-ca', connection.id);
  const w = ws(ctx);
  await approveAutoRun(ctx, 'db-ssl-ca', connection.id, async () => {
    const resolved = await resolvedConnection(connection, w, ctx.host);
    const ca = await sslCaFor(w, resolved);
    return ca ? sslCaApproval(resolved, ca) : null;
  });
}

/** The SQL kind of a stored connection, or undefined (none, or Redis). */
async function storedSqlKind(ctx: CommandContext, connectionId: string): Promise<SqlKind | undefined> {
  const kind = (await ws(ctx).store.get<DbConnection>(COLLECTIONS.connections, connectionId))?.kind;
  return kind && isSqlKind(kind) ? kind : undefined;
}

/**
 * An agent's table filter (db.table.rows, db.export of a table) only reads: one statement in every lexing of the
 * connection's engine (of every engine when it is not known), classified `select` there; anything else is refused, not
 * gated, so no allow rule for the table browser stands in for a deny rule on db.query.run. One that is not a single
 * balanced expression in every lexing of the connection's engine is INVALID_INPUT (the user's filter only has to be one
 * as the server reads it by default). Checked before the user is asked and again in the handler, before anything connects.
 */
async function refuseAgentFilter(ctx: CommandContext, connectionId: string, where: string | null | undefined): Promise<void> {
  if (ctx.caller !== 'mcp' || !where?.trim()) return;
  const kind = await storedSqlKind(ctx, connectionId);
  if (!tableFilterIsRead(where, kind)) {
    throw new QuiverError('MUTATION_BLOCKED', 'A table filter may only read: one condition, with no other statement, writing function, variable assignment or row lock in it. Run anything else with db.query.run.', { reason: 'filter-not-read' });
  }
  if (kind) tableFilterClause(kind, where, { strict: true });
}

const SQLITE_FILE_STATEMENTS: Record<SqliteFileStatement, string> = {
  attach: 'ATTACH a database',
  'vacuum-into': 'VACUUM INTO a file',
  'temp-store-directory': 'set PRAGMA temp_store_directory (a folder anywhere, for the whole app)',
};

/**
 * An agent's SQL on a SQLite connection never opens another file: ATTACH, VACUUM INTO and PRAGMA temp_store_directory
 * are refused outright (the user can run them in Quiver), whatever the permissions.
 */
function refuseAgentSqliteFiles(ctx: CommandContext, kind: string | undefined, sql: string | undefined): void {
  if (ctx.caller !== 'mcp' || kind !== 'sqlite' || !sql) return;
  const found = sqliteFileStatement(sql);
  if (!found) return;
  throw new QuiverError('MUTATION_BLOCKED', `Agents may not ${SQLITE_FILE_STATEMENTS[found]} on a SQLite connection: it reaches other files on this machine. Do it in Quiver.`, { reason: 'sqlite-file-statement' });
}

async function storedKind(ctx: CommandContext, connectionId: string): Promise<string | undefined> {
  return (await ws(ctx).store.get<DbConnection>(COLLECTIONS.connections, connectionId))?.kind;
}

/** A table, schema or column name, quoted as an identifier by the drivers: any characters but NUL, never empty. */
const SqlName = z.string().min(1, 'must not be empty').regex(/^[^\u0000]+$/, 'must not hold a NUL character');

/**
 * The connection form runs `connection` (a save, or a test of its draft, from Quiver or the command line): its tunnel
 * command, which the form shows, is approved to run on this machine as it is now. A saved connection is approved as
 * saved; a draft only when it carries the id of a stored connection whose command resolves to the same, so testing an
 * edit that was not saved never approves the edit or replaces the stored connection's approval. Agents never approve
 * one. Answers whether the user ran it, so a draft may run its command this once either way.
 */
async function approveTunnel(ctx: CommandContext, connection: DbConnection, saved: boolean): Promise<boolean> {
  if (connection.access.type !== 'command' || (ctx.caller !== 'ui' && ctx.caller !== 'cli')) return false;
  const w = ws(ctx);
  if (saved) {
    await approveAutoRun(ctx, 'db-tunnel', connection.id, () => tunnelAutoRunSpec(connection, w, ctx.host));
    return true;
  }
  const stored = await w.store.get<DbConnection>(COLLECTIONS.connections, connection.id);
  if (stored?.access.type !== 'command') return true;
  const [draftSpec, storedSpec] = await Promise.all([tunnelAutoRunSpec(connection, w, ctx.host), tunnelAutoRunSpec(stored, w, ctx.host)].map((p) => p.catch(() => null)));
  if (draftSpec && storedSpec && draftSpec.command === storedSpec.command) await approveAutoRun(ctx, 'db-tunnel', stored.id, () => storedSpec);
  return true;
}

const ConnectionIdInput = z.object({ connectionId: z.string().describe('Id of a saved connection (see db.connection.list)') });

/**
 * What an agent reads of a connection: the credentials of the URLs in it masked (a tunnel command, a Grafana URL). A
 * password is never in it: it is stored encrypted on this machine.
 */
function connectionForAgent<T>(result: T): T {
  return scrubDeep(result);
}

/**
 * What an agent's error from a db command is scrubbed with: the stored password of the connection it names (and a
 * password it passed), and the secret variables a connection's fields resolve from. A driver's error can quote them.
 */
async function dbErrorSecrets(ctx: CommandContext, input: unknown): Promise<string[]> {
  const w = ws(ctx);
  const given = (input ?? {}) as { id?: unknown; connectionId?: unknown; connection?: { id?: unknown }; password?: unknown };
  const out = await agentSecretValues(w, ctx.host).catch(() => [] as string[]);
  for (const id of new Set([given.connectionId, given.id, given.connection?.id])) {
    if (typeof id === 'string' && id) out.push(await readPassword(w, ctx.host, id).catch(() => ''));
  }
  if (typeof given.password === 'string') out.push(given.password);
  return out.filter(Boolean);
}

/**
 * Every db command that names a stored connection (`connectionId`): an agent's call on one that accepts any
 * certificate is refused before the user is asked about it (the handler's driver refuses it again, see
 * `DriverPool.acquire`), so no prompt is shown for a call that cannot run.
 */
function withInsecureRefusal(commands: CommandDefinition[]): CommandDefinition[] {
  return commands.map((command) => {
    if (!('connectionId' in ((command.input as { shape?: object }).shape ?? {}))) return command;
    const before = command.beforeApproval;
    return {
      ...command,
      beforeApproval: async (input: unknown, ctx: CommandContext) => {
        await refuseAgentInsecureStored(ctx, (input as { connectionId?: unknown }).connectionId);
        if (before) await before(input as never, ctx);
      },
    };
  });
}

/** Every db command's errors, as an agent gets them, scrubbed with `dbErrorSecrets` (the registry masks URL credentials on top). */
function withDbErrorScrub(commands: CommandDefinition[]): CommandDefinition[] {
  return commands.map((command) => (command.scrubError ? command : { ...command, scrubError: async (err: unknown, input: unknown, ctx: CommandContext) => scrubAgentError(err, await dbErrorSecrets(ctx, input)) }));
}

// ---------- connections ----------

const connectionList = defineCommand({
  id: 'db.connection.list',
  title: 'List database connections',
  description:
    'Lists saved MySQL, PostgreSQL, SQLite and Redis connections in the manual order kept on this machine (db.connection.reorder), the ones never placed by name. Passwords are never returned; hasPassword says whether one is stored on this machine, connected whether a driver is open, inTransaction whether db.transaction began one. access says how the server is reached; a Redis connection with access.type grafana goes through a Grafana Redis data source, and its commands run with the permissions of the Grafana user signed in on this machine.',
  scope: 'workspace',
  input: z.object({ kind: DbKindSchema.optional() }),
  handler: async ({ kind }, ctx) => {
    const w = ws(ctx);
    const all = await listConnections(w, ctx.host);
    return (kind ? all.filter((c) => c.kind === kind) : all).map((c) => ({ ...c, connected: pool.isOpen(w.id, c.id), inTransaction: pool.isInTransaction(w.id, c.id) }));
  },
  redact: connectionForAgent,
});

const connectionGet = defineCommand({
  id: 'db.connection.get',
  title: 'Get database connection',
  description: 'Returns one saved connection by id.',
  scope: 'workspace',
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => getConnection(ws(ctx), id, ctx.host),
  redact: connectionForAgent,
});

const connectionSave = defineCommand({
  id: 'db.connection.save',
  title: 'Save database connection',
  description:
      'Creates or updates a connection. Omit id to create. A password given here is encrypted with the OS keychain and stored only on this machine; omit it to keep the stored one, pass clearPassword to remove it. Host, user, database, file and tunnel fields may hold {{variables}} resolved from the API variables and the workspace .env when the connection opens. access is direct, teleport (tsh proxy db), command (a tunnel command with {port}) or, for Redis only, grafana: { type: "grafana", grafanaUrl, datasourceUid, datasourceName } sends every command through that Grafana Redis data source with the Grafana user signed in on this machine (db.grafana.redis.datasources lists them; no password, database index 0). A SQLite file is a path (absolute, or relative to the project), never a file: URI. For agents, a new tunnel command, a repointed connection with a stored password, {{variables}} in a connection that dials anything new, or a SQLite file that is not readOnly or does not exist yet need mutations enabled, and a SQLite file must be inside the project folder (not under .git or .quiver). ssl verifies the server certificate (chain and host name; through a command tunnel host is the server name the certificate is checked against). sslInsecure (accept any certificate) and sslCa (a PEM file of extra CAs) are for the user to set in Quiver: agents can neither set nor change them (leave them out to keep them), cannot use a connection with sslInsecure, and can use one with sslCa.',
  scope: 'workspace',
  input: z.object({
    connection: DbConnectionDraftSchema,
    password: z.string().optional(),
    clearPassword: z.boolean().optional(),
  }),
  // A new tunnel command starts a process, and repointing a connection with a stored password would send it elsewhere.
  mutating: async ({ connection, password, clearPassword }, ctx) => draftNeedsMutations(ws(ctx), ctx.host, connection, password, clearPassword),
  beforeApproval: async ({ connection }, ctx) => refuseAgentDraft(ctx, connection),
  handler: async ({ connection: given, password, clearPassword }, ctx): Promise<DbConnectionSummary & { secretsDropped?: string[] }> => {
    const w = ws(ctx);
    await refuseAgentDraft(ctx, given);
    const stored = given.id ? await w.store.get<DbConnection>(COLLECTIONS.connections, given.id) : undefined;
    // Read through the schema, as the input is: a file written with another key order or without a default still
    // compares equal to what the agent was shown and saves back.
    const parsedStored = stored ? DbConnectionSchema.safeParse(stored) : null;
    const existing = parsedStored?.success ? parsedStored.data : stored;
    const before = parsedStored?.success ? parsedStored.data : undefined;
    // An agent read the access with its URL credentials masked: saving exactly that back keeps the stored one.
    const keepAccess = ctx.caller === 'mcp' && existing?.access && given.access && JSON.stringify(connectionForAgent(existing.access)) === JSON.stringify(given.access);
    const connection = keepAccess ? { ...given, access: existing.access } : given;
    const ts = nowIso();
    // A field the draft leaves out keeps the stored value; TLS options are cleared where they do nothing (SQLite,
    // Teleport, Grafana), so none stays set where no form shows it.
    const merged: DbConnection = withDbTlsCleared(
      checkedAccess(
        DbConnectionSchema.parse({
          ...(existing ?? newDbConnection(connection.kind)),
          ...definedOnly(connection),
          id: connection.id ?? newId(),
          createdAt: existing?.createdAt ?? connection.createdAt ?? ts,
          updatedAt: ts,
        }),
      ),
    );
    // The connection as it will be stored, an agent's draft over the stored one: its TLS trust is the user's, as it was.
    refuseAgentTlsTrust(ctx.caller, before, merged);
    // The user's CA file is read now when the password is bound to it or the path changed, so a wrong one says so at once.
    const caPath = dbExtraCaPath(merged);
    if (byUser(ctx) && caPath && (password || caPath !== (before ? dbExtraCaPath(before) : ''))) await sslCaFor(w, merged);
    if (!merged.name.trim()) merged.name = `${merged.kind} connection`;
    // A file: URI is refused for everyone (when it holds no {{variables}} yet; the driver refuses a resolved one).
    if (merged.kind === 'sqlite' && merged.file.trim() && !usesVariables({ file: merged.file }).size) sqliteFilePath(merged.file, w.path);
    await w.store.put(COLLECTIONS.connections, merged);
    await approveTunnel(ctx, merged, true);
    await approveSqlitePath(ctx, merged, true);
    await approveSslCa(ctx, merged);
    if (clearPassword || password === '') {
      await writePassword(w, ctx.host, merged.id, null);
      await forgetSecret(ctx, 'db-secret', merged.id);
    } else if (password !== undefined) {
      await writePassword(w, ctx.host, merged.id, password);
      // The password the user typed goes where the connection points as saved, its {{variables}} resolved; an agent's binds nothing.
      await bindSecret(ctx, 'db-secret', merged.id, async () => {
        const resolved = await resolvedConnection(merged, w, ctx.host);
        // The CA file's content is part of the target: a swapped file asks for the password again.
        return dbSecretTarget(resolved, (await sslCaFor(w, resolved))?.sha256);
      });
    }
    await pool.close(w.id, merged.id, ctx.host, { immediate: false });
    const summary = await getConnection(w, merged.id, ctx.host);
    // An agent's save that changed the access keeps the masks it was shown: the stored credentials they replaced, named.
    return ctx.caller === 'mcp' && existing ? withSecretsDropped(summary, existing, merged) : summary;
  },
  redact: connectionForAgent,
});

const connectionReorder = defineCommand({
  id: 'db.connection.reorder',
  title: 'Reorder database connections',
  description:
    'Sets the manual order of the saved connections, which db.connection.list and the sidebar follow. The order is kept on this machine (workspace state), not committed. The ids given go first, in that order; connections placed before and not given keep their order after them, and connections never placed follow by name. Every id must be a saved connection.',
  scope: 'workspace',
  input: z.object({ connectionIds: z.array(z.string()).min(1).describe('Connection ids, first to last') }),
  handler: async ({ connectionIds }, ctx) => {
    const w = ws(ctx);
    const existing = (await w.store.list<DbConnection>(COLLECTIONS.connections)).map((c) => c.id);
    for (const id of connectionIds) if (!existing.includes(id)) throw new QuiverError('NOT_FOUND', `Connection ${id} not found`);
    const order = reorderDbConnections(await connectionOrder(w), connectionIds, existing);
    // Announced as state.changed, which the connection lists reload on.
    await w.setState(DB_CONNECTION_ORDER_KEY, order);
    return { order };
  },
});

const connectionDelete = defineCommand({
  id: 'db.connection.delete',
  title: 'Delete database connection',
  description: 'Deletes a saved connection, its stored password, and its place in the manual order and the schemas the tree shows for it on this machine.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    await pool.close(w.id, id, ctx.host);
    await writePassword(w, ctx.host, id, null);
    await forgetSecret(ctx, 'db-secret', id);
    await forgetAutoRun(ctx, 'db-tunnel', id);
    await forgetAutoRun(ctx, 'db-sqlite-path', id);
    await forgetAutoRun(ctx, 'db-ssl-ca', id);
    // The connection goes first, so a list reloaded on the state writes below never shows it unplaced.
    const deleted = await w.store.remove(COLLECTIONS.connections, id);
    const filters = parseSchemaFilters(await w.getState<unknown>(DB_SCHEMA_FILTER_KEY, null));
    if (id in filters) await w.setState(DB_SCHEMA_FILTER_KEY, withSchemaFilter(filters, id, null));
    const order = await connectionOrder(w);
    if (order.includes(id)) await w.setState(DB_CONNECTION_ORDER_KEY, order.filter((placed) => placed !== id));
    return { deleted };
  },
});

const connectionTest = defineCommand({
  id: 'db.connection.test',
  title: 'Test database connection',
  description:
    'Opens a connection and reports the server version and latency. Pass a saved id, or an inline connection (with optional password) to test before saving. For agents, an inline connection with {{variables}} in what it dials needs mutations enabled, since they resolve from .env and the API environment, and so does a SQLite file that is not readOnly or does not exist yet; a SQLite file must be inside the project folder.',
  scope: 'workspace',
  input: z.object({
    id: z.string().optional(),
    connection: DbConnectionDraftSchema.optional(),
    password: z.string().optional(),
  }),
  // An inline connection with a saved id reuses the stored password, and a tunnel command in it runs: the same rule as a save.
  mutating: async ({ connection, password }, ctx) => (connection ? draftNeedsMutations(ws(ctx), ctx.host, connection, password) : false),
  beforeApproval: async ({ id, connection }, ctx) => {
    await refuseAgentDraft(ctx, connection);
    if (!connection) await refuseAgentInsecureStored(ctx, id);
  },
  handler: async (input, ctx): Promise<DbConnectionTest> => {
    const w = ws(ctx);
    const started = performance.now();
    let serverVersion: string;
    if (input.connection) {
      await refuseAgentDraft(ctx, input.connection);
      const draft = withDbTlsCleared(checkedAccess(DbConnectionSchema.parse({ ...newDbConnection(input.connection.kind), ...definedOnly(await withStoredTls(w, input.connection)), id: input.connection.id ?? 'draft' })));
      // Reuse the stored password when editing an existing connection and the field was left untouched (only where it was saved for).
      const password: DriverPassword = input.password ?? (input.connection.id ? { storedFor: input.connection.id } : '');
      const userRan = await approveTunnel(ctx, draft, false);
      await approveSqlitePath(ctx, draft, false);
      serverVersion = (await retryAfterLogin(ctx, () => withTemporaryDriver(draft, password, w, ctx.host, (d) => d.ping(), { caller: ctx.caller, userRan, sqlite: byUser(ctx) ? 'user' : 'agent' }))).serverVersion;
    } else if (input.id) {
      // The user testing a saved connection opens its file as it is: that is the approval a file outside the project needs.
      if (byUser(ctx)) await approveSqlitePath(ctx, await getConnection(w, input.id), true);
      serverVersion = (await withDriver(ctx, input.id, (d) => d.ping())).serverVersion;
    } else {
      throw new QuiverError('INVALID_INPUT', 'Provide id or connection');
    }
    return { ok: true, serverVersion, latencyMs: Math.round(performance.now() - started) };
  },
});

/** PostgreSQL always connects to one database. These are tried in turn when the one named does not exist or refuses this user. */
const POSTGRES_MAINTENANCE_DATABASES = ['postgres', 'template1'];
const DATABASE_UNAVAILABLE = new Set(['3D000', '42501']);

const connectionDatabases = defineCommand({
  id: 'db.connection.databases',
  title: 'List the databases on a server',
  description:
    'Lists the databases on a MySQL or PostgreSQL server, to pick the one a connection should use. Pass a saved id, or an inline connection (with optional password) before saving; its database may be empty or wrong. For PostgreSQL, which has to connect to some database, it tries the one named and then postgres and template1. The server decides what the user may see.',
  scope: 'workspace',
  input: z.object({
    id: z.string().optional(),
    connection: DbConnectionDraftSchema.optional(),
    password: z.string().optional(),
  }),
  // The same rule as db.connection.test: it connects with the same details.
  mutating: async ({ connection, password }, ctx) => (connection ? draftNeedsMutations(ws(ctx), ctx.host, connection, password) : false),
  beforeApproval: async ({ id, connection }, ctx) => {
    await refuseAgentDraft(ctx, connection);
    if (!connection) await refuseAgentInsecureStored(ctx, id);
  },
  handler: async (input, ctx): Promise<string[]> => {
    const w = ws(ctx);
    await refuseAgentDraft(ctx, input.connection);
    let draft: DbConnection;
    let password: DriverPassword;
    let userRan = false;
    if (input.connection) {
      draft = withDbTlsCleared(checkedAccess(DbConnectionSchema.parse({ ...newDbConnection(input.connection.kind), ...definedOnly(await withStoredTls(w, input.connection)), id: input.connection.id ?? 'draft' })));
      password = input.password ?? (input.connection.id ? { storedFor: input.connection.id } : '');
      userRan = await approveTunnel(ctx, draft, false);
    } else if (input.id) {
      draft = await getConnection(w, input.id);
      password = { storedFor: input.id };
    } else {
      throw new QuiverError('INVALID_INPUT', 'Provide id or connection');
    }
    if (draft.kind === 'mysql') return retryAfterLogin(ctx, () => withTemporaryDriver({ ...draft, database: '' }, password, w, ctx.host, (d) => d.databases(), { caller: ctx.caller, userRan }));
    if (draft.kind !== 'postgres') throw new QuiverError('INVALID_INPUT', `A ${draft.kind} connection has no databases to pick from`);
    const names = [...new Set([draft.database.trim(), ...POSTGRES_MAINTENANCE_DATABASES].filter(Boolean))];
    let firstRefusal: unknown;
    for (const database of names) {
      try {
        return await retryAfterLogin(ctx, () => withTemporaryDriver({ ...draft, database }, password, w, ctx.host, (d) => d.serverDatabases!(), { caller: ctx.caller, userRan }));
      } catch (err) {
        const code = err instanceof QuiverError ? (err.details as { code?: unknown } | undefined)?.code : undefined;
        if (typeof code !== 'string' || !DATABASE_UNAVAILABLE.has(code)) throw err;
        firstRefusal ??= err;
      }
    }
    // What was asked for says more than "permission denied for template1".
    throw firstRefusal;
  },
});

const connectionDisconnect = defineCommand({
  id: 'db.connection.disconnect',
  title: 'Disconnect database',
  description: 'Closes the live connection and stops its tunnel; both reopen on the next query. An open transaction is rolled back by the server.',
  scope: 'workspace',
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const closed = await pool.close(ws(ctx).id, id, ctx.host);
    ctx.host.emit('store.changed', { workspaceId: ws(ctx).id, collection: COLLECTIONS.connections });
    return { closed };
  },
});

// ---------- Redis through Grafana ----------

const GrafanaUrlInput = z.object({ grafanaUrl: z.string().min(1).describe('The Grafana address, e.g. https://grafana.example.com') });

const grafanaSession = defineCommand({
  id: 'db.grafana.session',
  title: 'Check Grafana sign-in for Redis',
  description:
    "Asks a Grafana whether this machine is signed in, and as whom. The session is the one the Logs module uses: one per Grafana, shared. Agents cannot sign in; when state is signed-out, ask the user to sign in from Quiver (the connection's Access section, or the Logs view).",
  scope: 'workspace',
  input: GrafanaUrlInput,
  handler: async ({ grafanaUrl }, ctx): Promise<LogsSession> => grafanaSessions.check(ctx.host, grafanaUrl),
});

const grafanaSignIn = defineCommand({
  id: 'db.grafana.signin',
  title: 'Sign in to Grafana for Redis',
  description: "Opens Grafana's login page in a window and resolves once the user is signed in or closes it.",
  scope: 'workspace',
  // A window on the user's screen that only the user can complete: the UI's to open, not an agent's.
  hidden: true,
  input: GrafanaUrlInput,
  handler: async ({ grafanaUrl }, ctx): Promise<LogsSession> => grafanaSessions.signIn(ctx.host, grafanaUrl),
});

const grafanaRedisSources = defineCommand({
  id: 'db.grafana.redis.datasources',
  title: 'List Grafana Redis data sources',
  description:
    'The Redis data sources (redis-datasource plugin) the signed-in Grafana user can query, with uid and name for a connection whose access is grafana. cliDisabled means the admin turned the CLI off: such a connection only reads (key browser, info).',
  scope: 'workspace',
  input: GrafanaUrlInput,
  handler: async ({ grafanaUrl }, ctx): Promise<GrafanaRedisDatasource[]> => grafanaRedisDatasources(ctx.host, grafanaUrl),
});

// ---------- schema ----------

const schemaDatabases = defineCommand({
  id: 'db.schema.databases',
  title: 'List databases',
  description: 'Lists schemas on a MySQL server, schemas of the connected PostgreSQL database, or attached databases in SQLite.',
  scope: 'workspace',
  input: ConnectionIdInput,
  handler: async ({ connectionId }, ctx) => withDriver(ctx, connectionId, (d) => d.databases()),
});

const schemaTables = defineCommand({
  id: 'db.schema.tables',
  title: 'List tables',
  description: 'Lists tables and views. For MySQL and PostgreSQL pass database to pick a schema other than the connection default (PostgreSQL: public).',
  scope: 'workspace',
  input: ConnectionIdInput.extend({ database: z.string().nullable().optional() }),
  handler: async ({ connectionId, database }, ctx) => withDriver(ctx, connectionId, (d) => d.tables(database)),
});

const schemaTable = defineCommand({
  id: 'db.schema.table',
  title: 'Describe table',
  description: 'Columns, primary key, indexes, foreign keys (both directions) and the CREATE statement of a table or view.',
  scope: 'workspace',
  input: ConnectionIdInput.extend({ table: z.string(), database: z.string().nullable().optional() }),
  handler: async ({ connectionId, table, database }, ctx) => withDriver(ctx, connectionId, (d) => d.table(table, database)),
});

const schemaColumns = defineCommand({
  id: 'db.schema.columns',
  title: 'List all columns',
  description: 'Every table and view of a database with its columns and their types, in one call. Feeds the SQL editor completion and the schema search.',
  scope: 'workspace',
  input: ConnectionIdInput.extend({ database: z.string().nullable().optional() }),
  handler: async ({ connectionId, database }, ctx): Promise<DbTableColumns[]> => withDriver(ctx, connectionId, (d) => d.columns(database)),
});

const SEARCH_LIMIT = 200;

/** Schemas every MySQL server has; nobody searches them for their own tables. */
const MYSQL_SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);

const schemaSearch = defineCommand({
  id: 'db.schema.search',
  title: 'Search tables and columns',
  description:
    'Finds tables and columns whose name contains the text, across every database of every SQL connection of the workspace (MySQL system schemas left out) or one connection. Connections that cannot be reached are reported under errors, not thrown.',
  scope: 'workspace',
  input: z.object({ query: z.string().min(1), connectionId: z.string().optional(), limit: z.number().int().min(1).max(1000).default(SEARCH_LIMIT) }),
  handler: async ({ query, connectionId, limit }, ctx): Promise<{ matches: DbSchemaMatch[]; errors: { connectionId: string; connectionName: string; message: string }[] }> => {
    const needle = query.trim().toLowerCase();
    const connections = (await listConnections(ws(ctx))).filter((c) => isSqlKind(c.kind) && (!connectionId || c.id === connectionId));
    const matches: DbSchemaMatch[] = [];
    const errors: { connectionId: string; connectionName: string; message: string }[] = [];
    for (const conn of connections) {
      try {
        // Every database of the connection: MySQL schemas (minus the server's own), PostgreSQL schemas, SQLite's attached databases.
        const databases = (await withDriver(ctx, conn.id, (d) => d.databases())).filter((name) => conn.kind !== 'mysql' || !MYSQL_SYSTEM_SCHEMAS.has(name.toLowerCase()));
        for (const database of databases.length ? databases : [null]) {
          const tables = await withDriver(ctx, conn.id, (d) => d.columns(database));
          for (const t of tables) {
            if (t.name.toLowerCase().includes(needle)) matches.push({ connectionId: conn.id, connectionName: conn.name, kind: conn.kind, database, table: t.name, column: null, type: t.type });
            for (const c of t.columns) {
              if (c.name.toLowerCase().includes(needle)) matches.push({ connectionId: conn.id, connectionName: conn.name, kind: conn.kind, database, table: t.name, column: c.name, type: c.type });
            }
            if (matches.length >= limit) break;
          }
          if (matches.length >= limit) break;
        }
      } catch (err) {
        errors.push({ connectionId: conn.id, connectionName: conn.name, message: err instanceof Error ? err.message : String(err) });
      }
      if (matches.length >= limit) break;
    }
    return { matches: matches.slice(0, limit), errors };
  },
  // Driver errors land in the result, not in a thrown error: scrubbed for agents as `withDbErrorScrub` scrubs errors,
  // with the stored password of each connection that failed.
  redact: async (result, input, ctx) => {
    if (!result.errors.length) return result;
    const values = await dbErrorSecrets(ctx, input);
    for (const id of new Set(result.errors.map((e) => e.connectionId))) values.push(await readPassword(ws(ctx), ctx.host, id).catch(() => ''));
    const matcher = secretMatcher(values.filter(Boolean));
    return { ...result, errors: result.errors.map((e) => ({ ...e, message: scrubText(e.message, matcher) })) };
  },
});

/**
 * The pages of rows whose `location.database` an agent may read, noted when they are read: by then it is known what the
 * driver was opened with, which the connection and its variables may no longer say. One not in here is masked.
 */
const readableLocation = new WeakSet<DbTableRows>();

const tableRows = defineCommand({
  id: 'db.table.rows',
  title: 'Browse table rows',
  description:
    'Pages through a table with optional WHERE filter and ordering. Returns rows as arrays in column order plus the total count, and the location they came from (the database connected to and, for PostgreSQL, the schema; for agents a database name that comes from a secret variable is masked). A SQLite table given without a database is one of the main file. The filter is one condition, as written after WHERE (it goes in parentheses): no semicolons or comments, parentheses balanced. For agents it must only read (no writing function or variable assignment); anything else is refused, run it with db.query.run.',
  scope: 'workspace',
  input: ConnectionIdInput.extend({
    table: SqlName,
    database: SqlName.nullable().optional(),
    limit: z.number().int().min(1).max(5000).default(100),
    offset: z.number().int().min(0).default(0),
    orderBy: SqlName.nullable().optional(),
    direction: z.enum(['asc', 'desc']).optional(),
    where: z.string().nullable().optional().describe('One condition, as written after WHERE, e.g. status = \'open\' AND total > 10'),
  }),
  beforeApproval: async ({ connectionId, where }, ctx) => refuseAgentFilter(ctx, connectionId, where),
  handler: async (input, ctx) => {
    await refuseAgentFilter(ctx, input.connectionId, input.where);
    return withDriver(ctx, input.connectionId, async (d, connection, secretDatabase) => {
      const rows = await d.tableRows(input.table, input);
      // On MySQL a database given with the call is the one reported: the agent's own word.
      if (!secretDatabase || (connection.kind === 'mysql' && input.database)) readableLocation.add(rows);
      return rows;
    });
  },
  // By where the name comes from, not by its text: a secret may be too short to be told apart, or a word that is also in the rows.
  redact: (rows) => (rows.location.database === null || readableLocation.has(rows) ? rows : { ...rows, location: { ...rows.location, database: REDACTED } }),
});

const tableApply = defineCommand({
  id: 'db.table.apply',
  title: 'Apply row edits',
  description:
    'Inserts, updates and deletes rows of a table, each edit keyed by the primary key, inside one transaction. Pass preview to get the statements without running them. An update or delete that matches anything but exactly one row rolls everything back.',
  scope: 'workspace',
  mutating: ({ preview }) => !preview,
  actions: {
    list: TABLE_EDITS_ACTIONS,
    of: ({ edits }) => tableEditsAction(edits),
    describe: { insert: 'Only inserts rows', update: 'Only updates rows', delete: 'Only deletes rows', mixed: 'Edits of more than one kind (deny it too when denying delete)' },
  },
  input: ConnectionIdInput.extend({
    table: z.string(),
    database: z.string().nullable().optional(),
    edits: z.array(DbTableEditSchema).min(1),
    preview: z.boolean().default(false),
  }),
  handler: async ({ connectionId, table, database, edits, preview }, ctx): Promise<DbTableApplyResult> => {
    const { connection, driver } = await acquire(ctx, connectionId);
    requireSql(connection);
    const kind = connection.kind as 'mysql' | 'postgres' | 'sqlite';
    // The table its rows were read from (`db.table.rows`), named with its database so nothing else of that name is written to.
    const target = tableDatabase(kind, database);
    const planned = edits.map((edit) => ({ edit, statement: buildTableEdits(kind, table, target, [edit])[0] ?? null })).filter((p): p is { edit: DbTableEdit; statement: string } => p.statement !== null);
    const statements = planned.map((p) => p.statement);
    if (preview || !statements.length) return { statements, applied: false, affectedRows: 0, durationMs: 0 };

    const started = performance.now();
    const entry: DbHistoryEntry = {
      id: newId(),
      at: nowIso(),
      connectionId: connection.id,
      connectionName: connection.name,
      database: database ?? (connection.database || null),
      text: statements.map((s) => `${s};`).join('\n'),
      ok: false,
      error: null,
      durationMs: 0,
      rowCount: null,
    };
    let affectedRows = 0;
    const options = { database, maxRows: 1 };
    try {
      await driver.run(beginStatement(kind), options);
      try {
        for (const { edit, statement } of planned) {
          const [result] = await driver.run(statement, options);
          const affected = result?.affectedRows ?? 0;
          if (edit.kind !== 'insert' && affected !== 1) {
            throw new QuiverError('CONFLICT', `${edit.kind === 'update' ? 'Update' : 'Delete'} matched ${affected} rows instead of one; nothing was changed. The row may have been changed elsewhere, reload and try again.`, { statement, affected });
          }
          affectedRows += affected;
        }
        await driver.run('COMMIT', options);
      } catch (err) {
        await driver.run('ROLLBACK', options).catch(() => {});
        throw err;
      }
      entry.ok = true;
      entry.rowCount = affectedRows;
    } catch (err) {
      const explained = await explainAccessError(ctx.host, connection, err);
      entry.error = explained instanceof Error ? explained.message : String(explained);
      throw explained;
    } finally {
      entry.durationMs = Math.round(performance.now() - started);
      await recordHistory(ctx, entry);
      announceData(ctx, connection.id);
    }
    return { statements, applied: true, affectedRows, durationMs: entry.durationMs };
  },
});

// ---------- queries ----------

const RunInput = ConnectionIdInput.extend({
  query: z.string().min(1).describe('SQL statements separated by semicolons, or Redis commands one per line'),
  database: z.string().nullable().optional().describe('MySQL schema to USE first, or the PostgreSQL schema to put on search_path'),
  maxRows: z.number().int().min(1).max(50_000).default(500),
  /** Record in workspace query history. Defaults to true. */
  record: z.boolean().optional(),
});

const queryRun = defineCommand({
  id: 'db.query.run',
  title: 'Run query',
  description:
    'Runs SQL against a MySQL, PostgreSQL or SQLite connection, or commands against Redis. Returns one result per statement: rows (as arrays with columns), affected row counts, or the raw Redis reply. Result sets are capped at maxRows. db.query.cancel stops a statement that is still running.',
  scope: 'workspace',
  mutating: async ({ connectionId, query }, ctx) => {
    const conn = await ws(ctx).store.get<DbConnection>(COLLECTIONS.connections, connectionId);
    if (!conn) return false;
    return conn.kind === 'redis' ? !redisScriptIsReadOnly(query) : scriptAction(query) !== 'select';
  },
  // SQL by its most severe statement. Redis commands through the query runner are select when they only read and
  // other otherwise; db.redis.command names their actions finely.
  actions: {
    list: SQL_ACTIONS,
    of: async ({ connectionId, query }, ctx) => {
      const conn = await ws(ctx).store.get<DbConnection>(COLLECTIONS.connections, connectionId);
      if (conn?.kind === 'redis') return redisScriptIsReadOnly(query) ? 'select' : 'other';
      return scriptAction(query);
    },
    describe: { ...SQL_ACTION_DESCRIPTIONS, other: `${SQL_ACTION_DESCRIPTIONS.other}; a Redis command that writes` },
  },
  input: RunInput,
  beforeApproval: async ({ connectionId, query }, ctx) => refuseAgentSqliteFiles(ctx, await storedKind(ctx, connectionId), query),
  handler: async (input, ctx): Promise<DbQueryResult[]> => {
    const w = ws(ctx);
    // Before anything connects, and again for the connection acquired when its kind is not the one checked.
    const kind = await storedKind(ctx, input.connectionId);
    refuseAgentSqliteFiles(ctx, kind, input.query);
    const { connection, driver } = await acquire(ctx, input.connectionId);
    if (connection.kind !== kind) refuseAgentSqliteFiles(ctx, connection.kind, input.query);
    const started = performance.now();
    const entry: DbHistoryEntry = {
      id: newId(),
      at: nowIso(),
      connectionId: connection.id,
      connectionName: connection.name,
      database: input.database ?? (connection.database || null),
      text: input.query,
      ok: false,
      error: null,
      durationMs: 0,
      rowCount: null,
    };
    try {
      const results = await driver.run(input.query, { database: input.database, maxRows: input.maxRows });
      entry.ok = true;
      entry.rowCount = results.reduce((n, r) => n + (r.kind === 'rows' ? r.rowCount : (r.affectedRows ?? 0)), 0);
      return results;
    } catch (err) {
      const explained = await explainAccessError(ctx.host, connection, err);
      entry.error = explained instanceof Error ? explained.message : String(explained);
      throw explained;
    } finally {
      entry.durationMs = Math.round(performance.now() - started);
      if (input.record !== false) await recordHistory(ctx, entry);
      // Classified as for agents; a failed script may still have run its first statements.
      const wrote = connection.kind === 'redis' ? !redisScriptIsReadOnly(input.query) : !scriptIsReadOnly(input.query);
      if (wrote) announceData(ctx, connection.id);
      // A COMMIT or ROLLBACK typed by hand ends the transaction the toggle began.
      if (connection.kind !== 'redis' && /^\s*(COMMIT|ROLLBACK)\b/i.test(input.query) && pool.isInTransaction(w.id, connection.id)) {
        pool.setTransaction(w.id, connection.id, false);
        ctx.host.emit('store.changed', { workspaceId: w.id, collection: COLLECTIONS.connections });
      }
    }
  },
});

const queryCancel = defineCommand({
  id: 'db.query.cancel',
  title: 'Cancel running query',
  description:
    'Stops the statement running on a connection, from a second connection to the same server (MySQL KILL QUERY, PostgreSQL pg_cancel_backend). The running db.query.run then fails with QUERY_CANCELLED. SQLite and Redis cannot be interrupted: supported is false.',
  scope: 'workspace',
  input: ConnectionIdInput,
  handler: async ({ connectionId }, ctx): Promise<{ supported: boolean; cancelled: boolean }> => {
    // Cancelling dials the server again with the connection's settings and password.
    await refuseAgentInsecureStored(ctx, connectionId);
    const driver = pool.peek(ws(ctx).id, connectionId);
    if (!driver?.cancel) return { supported: false, cancelled: false };
    return { supported: true, cancelled: await driver.cancel() };
  },
});

const transaction = defineCommand({
  id: 'db.transaction',
  title: 'Begin, commit or roll back a transaction',
  description:
    'Runs BEGIN, COMMIT or ROLLBACK on the pooled connection, so every statement sent to that connection until commit or rollback is part of the transaction, from any tab or agent. Commit is the mutating step.',
  scope: 'workspace',
  mutating: ({ action }) => action === 'commit',
  input: ConnectionIdInput.extend({ action: z.enum(['begin', 'commit', 'rollback']) }),
  handler: async ({ connectionId, action }, ctx): Promise<{ inTransaction: boolean }> => {
    const w = ws(ctx);
    const { connection, driver } = await acquire(ctx, connectionId);
    requireSql(connection);
    const inTransaction = pool.isInTransaction(w.id, connection.id);
    if (action === 'begin' && inTransaction) return { inTransaction: true };
    if (action !== 'begin' && !inTransaction) throw new QuiverError('INVALID_INPUT', 'No transaction is open on this connection');
    try {
      await driver.run(action === 'begin' ? beginStatement(connection.kind) : action === 'commit' ? 'COMMIT' : 'ROLLBACK', { maxRows: 1 });
    } catch (err) {
      throw await explainAccessError(ctx.host, connection, err);
    }
    pool.setTransaction(w.id, connection.id, action === 'begin');
    ctx.host.emit('store.changed', { workspaceId: w.id, collection: COLLECTIONS.connections });
    if (action !== 'begin') announceData(ctx, connection.id);
    return { inTransaction: action === 'begin' };
  },
});

const queryList = defineCommand({
  id: 'db.query.list',
  title: 'List saved queries',
  description: 'Lists saved SQL and Redis queries in the workspace.',
  scope: 'workspace',
  input: z.object({ connectionId: z.string().optional() }),
  handler: async ({ connectionId }, ctx) => {
    const all = (await ws(ctx).store.list<SavedQuery>(COLLECTIONS.queries)).map((q) => SavedQuerySchema.parse(q));
    return (connectionId ? all.filter((q) => q.connectionId === connectionId) : all).sort((a, b) => a.name.localeCompare(b.name));
  },
});

const queryGet = defineCommand({
  id: 'db.query.get',
  title: 'Get saved query',
  description: 'Returns one saved query by id.',
  scope: 'workspace',
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => {
    const q = await ws(ctx).store.get<SavedQuery>(COLLECTIONS.queries, id);
    if (!q) throw new QuiverError('NOT_FOUND', `Query ${id} not found`);
    return SavedQuerySchema.parse(q);
  },
});

const querySave = defineCommand({
  id: 'db.query.save',
  title: 'Save query',
  description: 'Creates or updates a saved query (omit id to create). The text may hold {{parameters}}; the UI asks for their values when it runs the query.',
  scope: 'workspace',
  input: z.object({ query: SavedQueryDraftSchema }),
  handler: async ({ query }, ctx) => {
    const w = ws(ctx);
    const existing = query.id ? await w.store.get<SavedQuery>(COLLECTIONS.queries, query.id) : undefined;
    const merged = SavedQuerySchema.parse({ ...(existing ?? newSavedQuery()), ...query, id: query.id ?? newId(), updatedAt: nowIso() });
    return w.store.put(COLLECTIONS.queries, merged);
  },
});

const queryDelete = defineCommand({
  id: 'db.query.delete',
  title: 'Delete saved query',
  description: 'Deletes a saved query.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: z.string() }),
  handler: async ({ id }, ctx) => ({ deleted: await ws(ctx).store.remove(COLLECTIONS.queries, id) }),
});

// ---------- export ----------

const EXPORT_MAX_ROWS = 1_000_000;

const exportRows = defineCommand({
  id: 'db.export',
  title: 'Export rows',
  description:
    'Runs a query or reads a table (with optional filter and ordering) and renders the rows as csv, json, markdown or sql (INSERT statements). Returns the text, or writes it to path (relative to the workspace) and returns the file. Writing a file, or a query that writes, is mutating. A table filter is one condition as in db.table.rows; for agents it must only read.',
  scope: 'workspace',
  mutating: async ({ path: target, query, table, where, connectionId }, ctx) => {
    if (target) return true;
    if (!query) return Boolean(table && where?.trim() && !tableFilterIsRead(where, await storedSqlKind(ctx, connectionId)));
    const conn = await ws(ctx).store.get<DbConnection>(COLLECTIONS.connections, connectionId);
    return conn ? !scriptIsReadOnly(query) : false;
  },
  input: ConnectionIdInput.extend({
    format: z.enum(['csv', 'json', 'markdown', 'sql']),
    query: z.string().optional().describe('A SELECT; its first result set is exported'),
    table: SqlName.optional().describe('Instead of query: the table to read'),
    database: SqlName.nullable().optional(),
    where: z.string().nullable().optional().describe('With table: one condition, as written after WHERE'),
    orderBy: SqlName.nullable().optional(),
    direction: z.enum(['asc', 'desc']).optional(),
    maxRows: z.number().int().min(1).max(EXPORT_MAX_ROWS).default(10_000),
    path: z.string().optional().describe('Write to this file instead of returning the text; agents only inside the project folder (not .git or .quiver)'),
  }),
  // An agent's file is refused before the user is asked, and before any query runs.
  beforeApproval: async (input, ctx) => {
    if (input.path) await exportPath(ws(ctx).path, input.path, EXPORT_EXTENSIONS[input.format as DbExportFormat], ctx.caller);
    if (input.query) refuseAgentSqliteFiles(ctx, await storedKind(ctx, input.connectionId), input.query);
    else if (input.table) await refuseAgentFilter(ctx, input.connectionId, input.where);
  },
  handler: async (input, ctx): Promise<DbExportResult> => {
    const w = ws(ctx);
    const named = input.path ? await exportPath(w.path, input.path, EXPORT_EXTENSIONS[input.format as DbExportFormat], ctx.caller) : null;
    const storedAs = await storedKind(ctx, input.connectionId);
    if (input.query) refuseAgentSqliteFiles(ctx, storedAs, input.query);
    else if (input.table) await refuseAgentFilter(ctx, input.connectionId, input.where);
    const { connection, driver } = await acquire(ctx, input.connectionId);
    requireSql(connection);
    if (input.query && connection.kind !== storedAs) refuseAgentSqliteFiles(ctx, connection.kind, input.query);
    const kind = connection.kind as 'mysql' | 'postgres' | 'sqlite';
    let columns: { name: string }[];
    let rows: unknown[][];
    let truncated = false;
    try {
      if (input.query) {
        const results = await driver.run(input.query, { database: input.database, maxRows: input.maxRows });
        const set = results.find((r) => r.kind === 'rows');
        if (!set) throw new QuiverError('INVALID_INPUT', 'The query returned no rows to export');
        columns = set.columns;
        rows = set.rows;
        truncated = set.truncated;
      } else if (input.table) {
        const page = await driver.tableRows(input.table, { database: input.database, limit: input.maxRows, offset: 0, where: input.where, orderBy: input.orderBy, direction: input.direction });
        columns = page.columns;
        rows = page.rows;
        truncated = page.total !== null && page.total > rows.length;
      } else {
        throw new QuiverError('INVALID_INPUT', 'Pass query or table');
      }
    } catch (err) {
      throw await explainAccessError(ctx.host, connection, err);
    }
    const format = input.format as DbExportFormat;
    const text = formatRows({ format, columns, rows, kind, table: input.table ?? 'export', database: input.table ? input.database : null });
    if (!named) return { format, rows: rows.length, text, path: null, bytes: Buffer.byteLength(text), truncated };
    await fs.mkdir(path.dirname(named), { recursive: true });
    await fs.writeFile(named, text, 'utf8');
    return { format, rows: rows.length, text: null, path: named, bytes: Buffer.byteLength(text), truncated };
  },
});

// ---------- history ----------

const historyList = defineCommand({
  id: 'db.history.list',
  title: 'Query history',
  description: 'Most recent queries run in this workspace with timing and outcome. search matches the query text and connection name; ok keeps only successes (true) or failures (false).',
  scope: 'workspace',
  input: z.object({
    limit: z.number().int().min(1).max(2000).default(50),
    connectionId: z.string().optional(),
    search: z.string().optional(),
    ok: z.boolean().optional(),
  }),
  handler: async ({ limit, connectionId, search, ok }, ctx) => {
    const filtered = Boolean(connectionId || search || ok !== undefined);
    const entries = await ws(ctx).store.readLog<DbHistoryEntry>(HISTORY_LOG, filtered ? Math.max(limit * 4, 2000) : limit);
    const needle = search?.trim().toLowerCase();
    return entries
      .filter((e) => !connectionId || e.connectionId === connectionId)
      .filter((e) => ok === undefined || e.ok === ok)
      .filter((e) => !needle || e.text.toLowerCase().includes(needle) || e.connectionName.toLowerCase().includes(needle))
      .slice(0, limit);
  },
});

const historyClear = defineCommand({
  id: 'db.history.clear',
  title: 'Clear query history',
  description: 'Clears the query history for this workspace.',
  scope: 'workspace',
  mutating: true,
  input: z.object({}),
  handler: async (_i, ctx) => {
    await ws(ctx).store.clearLog(HISTORY_LOG);
    ctx.host.emit('store.changed', { workspaceId: ws(ctx).id, collection: HISTORY_LOG });
    return { cleared: true };
  },
});

// ---------- redis ----------

const redisKeys = defineCommand({
  id: 'db.redis.keys',
  title: 'Scan Redis keys',
  description: 'Scans keys matching a glob pattern with SCAN (never KEYS). Returns type and TTL per key plus the cursor for the next page; done is true on the last page.',
  scope: 'workspace',
  input: ConnectionIdInput.extend({
    pattern: z.string().default('*'),
    cursor: z.string().default('0'),
    count: z.number().int().min(1).max(10_000).default(200),
  }),
  handler: async ({ connectionId, pattern, cursor, count }, ctx) => withDriver(ctx, connectionId, (d) => requireRedis(d).scanKeys(pattern, cursor, count)),
});

/** Key suggestions stop at the first of these: enough keys, enough SCAN calls, or enough time. */
const SUGGEST_SCAN_COUNT = 1000;
const SUGGEST_MAX_CALLS = 20;
const SUGGEST_BUDGET_MS = 1500;

const redisSuggest = defineCommand({
  id: 'db.redis.suggest',
  title: 'Suggest Redis keys',
  description: `Key names starting with prefix, for completion: SCAN with MATCH <prefix>* (glob characters in the prefix escaped, so it matches only itself), names only, sorted. Stops at limit keys, ${SUGGEST_MAX_CALLS} SCAN calls of COUNT ${SUGGEST_SCAN_COUNT} or ${SUGGEST_BUDGET_MS} ms, so a huge keyspace never stalls; complete is true when the scan reached the end and every match is listed.`,
  scope: 'workspace',
  input: ConnectionIdInput.extend({ prefix: z.string().default(''), limit: z.number().int().min(1).max(1000).default(200) }),
  // Not through retryAfterLogin: typing in the console must never start a Teleport login.
  handler: async ({ connectionId, prefix, limit }, ctx) => {
    const { connection, driver } = await pool.acquire(ws(ctx), ctx.host, connectionId, ctx.caller);
    const redis = requireRedis(driver);
    try {
      return await collectRedisKeys((cursor, pattern, count) => redis.scanNames(pattern, cursor, count), prefix, { limit, maxCalls: SUGGEST_MAX_CALLS, count: SUGGEST_SCAN_COUNT, budgetMs: SUGGEST_BUDGET_MS });
    } catch (err) {
      throw await explainAccessError(ctx.host, connection, err);
    }
  },
});

const redisKey = defineCommand({
  id: 'db.redis.key',
  title: 'Inspect Redis key',
  description: 'Returns a key with its type, TTL, encoding, memory usage and value (hash as object, list/set as arrays, zset as [member, score] pairs, stream as entries). Large collections are capped by limit.',
  scope: 'workspace',
  input: ConnectionIdInput.extend({ key: z.string(), limit: z.number().int().min(1).max(10_000).default(200) }),
  handler: async ({ connectionId, key, limit }, ctx) => withDriver(ctx, connectionId, (d) => requireRedis(d).keyDetail(key, limit)),
});

const redisCommand = defineCommand({
  id: 'db.redis.command',
  title: 'Run Redis commands',
  description:
    'Runs Redis commands given as argument lists (no quoting rules: a value may hold spaces, quotes or line breaks), e.g. [["SET", "k", "v", "KEEPTTL"]]. Read-only commands always work; anything that writes is gated. The key browser uses it for its edits.',
  scope: 'workspace',
  mutating: ({ commands }) => !commands.every(redisCommandIsReadOnly),
  actions: { list: REDIS_ACTIONS, of: ({ commands }) => redisCommandsAction(commands), describe: REDIS_ACTION_DESCRIPTIONS },
  input: ConnectionIdInput.extend({ commands: z.array(z.array(z.string()).min(1)).min(1).max(100) }),
  handler: async ({ connectionId, commands }, ctx): Promise<DbQueryResult[]> => {
    const results = await withDriver(ctx, connectionId, (d) => requireRedis(d).exec(commands));
    if (!commands.every(redisCommandIsReadOnly)) announceData(ctx, connectionId);
    return results;
  },
});

const redisInfo = defineCommand({
  id: 'db.redis.info',
  title: 'Redis server info',
  description: 'Version, uptime, connected clients, memory, key count, ops per second and the keyspace hit rate, from INFO and DBSIZE.',
  scope: 'workspace',
  input: ConnectionIdInput,
  handler: async ({ connectionId }, ctx) => withDriver(ctx, connectionId, (d) => requireRedis(d).info()),
});

export const dbModule = defineModule({
  id: 'db',
  collections: { [COLLECTIONS.connections]: DbConnectionSchema, [COLLECTIONS.queries]: SavedQuerySchema },
  commands: withInsecureRefusal(withDbErrorScrub([
    connectionList,
    connectionGet,
    connectionSave,
    connectionReorder,
    connectionDelete,
    connectionCopy,
    connectionTest,
    connectionDatabases,
    connectionDisconnect,
    schemaDatabases,
    schemaTables,
    schemaTable,
    schemaColumns,
    schemaSearch,
    tableRows,
    tableApply,
    queryRun,
    queryCancel,
    transaction,
    queryList,
    queryGet,
    querySave,
    queryDelete,
    exportRows,
    historyList,
    historyClear,
    redisKeys,
    redisSuggest,
    redisKey,
    redisCommand,
    redisInfo,
    grafanaSession,
    grafanaSignIn,
    grafanaRedisSources,
  ])),
  onWorkspaceClose: (workspace, host) => pool.closeWorkspace(workspace.id, host),
});
