import {
  scrubText,
  CommittedUrlSchema,
  QueueConnectionSchema,
  QueueConsumeInputSchema,
  QueueCreateInputSchema,
  QueueDestinationInputSchema,
  QueueHostSchema,
  QueueKindSchema,
  QueuePeekInputSchema,
  QueueProduceInputSchema,
  QueueWaitInputSchema,
  QuiverError,
  compact,
  defineCommand,
  newId,
  nowIso,
  queueSecretTarget,
  queueSecretsUsed,
  type CommandContext,
  type CommandDefinition,
  type HostApi,
  type QueueConnection,
  type QueueDriver,
  type QueueSecrets,
  type WorkspaceApi,
} from '@quiver/core';
import { z } from 'zod';
import { byUser } from '../auto-run';
import { assertSecretBound, bindSecret, forgetSecret, isNotEncryptedHere, notEncryptedHereError, storedHere } from '../secret-binding';
import { QueueConsumers, waitForMessage } from './consumers';
import { DRIVERS } from './drivers';
import { kafkaCloseAll } from './drivers/kafka';
import { memoryCloseAll } from './drivers/memory';
import { rabbitCloseAll } from './drivers/rabbit';
import { sqsCloseAll } from './drivers/sqs';

/** `.quiver/queues/<id>.json`, one committed file per connection. */
export const QUEUES_COLLECTION = 'queues';
/** Per machine: produced messages and destructive actions, newest last. */
export const QUEUES_HISTORY_LOG = 'queues-history';
/** Per machine: `{ [connectionId]: { [secretName]: cipher } }`, encrypted with `host.secrets`. */
const SECRETS_DOC = 'queues-secrets';
/** Bytes of a produced body kept in the history. */
const HISTORY_BODY_LIMIT = 64 * 1024;

export const consumers = new QueueConsumers();

/** A connection as the commands hand it out: the committed settings plus the names (never values) of the secrets stored for it. */
export type QueueConnectionSummary = QueueConnection & { secrets: string[] };
/** What a save answers: the summary, and the stored secrets it removed because they were bound elsewhere (`dropped`). */
export type QueueConnectionSaved = QueueConnectionSummary & { droppedSecrets?: string[] };

export interface QueueHistoryEntry {
  id: string;
  at: string;
  connectionId: string;
  connectionName: string;
  kind: QueueConnection['kind'];
  action: 'produce' | 'purge' | 'create' | 'delete';
  destination: string;
  /** For `produce`: what was sent, the body cut at 64 KB, and the id the broker gave it. */
  message?: { key?: string; headers: Record<string, string>; body: string; truncated?: boolean; partition?: number; groupId?: string; exchange?: string; id: string };
}

type SecretsDoc = Record<string, Record<string, string>>;

function ws(ctx: CommandContext): WorkspaceApi {
  return ctx.workspace!;
}

// ---------- secrets (per machine, encrypted, never committed) ----------

/** The stored secrets of a connection; `notHere` names those refused as not encrypted on this machine (see `storedHere`). */
async function readSecrets(w: WorkspaceApi, host: HostApi, connectionId: string): Promise<{ secrets: QueueSecrets; notHere: string[] }> {
  const doc = await w.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  const out: QueueSecrets = {};
  const notHere: string[] = [];
  for (const [name, cipher] of Object.entries(doc[connectionId] ?? {})) {
    try {
      out[name] = host.secrets.decrypt(cipher);
    } catch (err) {
      // Encrypted on another machine or by another user: treat as unset; one not encrypted here is named, so a
      // connection that needs it says why it is not used.
      if (isNotEncryptedHere(err)) notHere.push(name);
    }
  }
  return { secrets: out, notHere };
}

/** Refuse, saying so once, a connection whose settings need a stored secret that was not encrypted on this machine (unless `given` replaces it). */
function refuseNotHere(connection: QueueConnection, notHere: string[], given: Record<string, unknown> = {}): void {
  const used = new Set(queueSecretsUsed(connection));
  const names = notHere.filter((n) => used.has(n) && !(n in given));
  if (names.length) throw notEncryptedHereError(names.length === 1 ? `secret ${names[0]}` : `secrets ${names.join(', ')}`, connection.name, connection.id);
}

/** Set (a string) or remove (null or empty) secrets by name; the others are kept. */
async function writeSecrets(w: WorkspaceApi, host: HostApi, connectionId: string, changes: Record<string, string | null>): Promise<void> {
  const doc = await w.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  const mine = { ...(doc[connectionId] ?? {}) };
  for (const [name, value] of Object.entries(changes)) {
    if (value) mine[name] = host.secrets.encrypt(value);
    else delete mine[name];
  }
  if (Object.keys(mine).length) doc[connectionId] = mine;
  else delete doc[connectionId];
  await w.store.writeLocal(SECRETS_DOC, doc);
}

/** The stored secrets by connection; with `host`, only those that count as stored here (`storedHere`), as callers are shown. */
async function secretNames(w: WorkspaceApi, host?: HostApi): Promise<SecretsDoc> {
  const doc = await w.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  if (!host) return doc;
  return Object.fromEntries(Object.entries(doc).map(([id, secrets]) => [id, Object.fromEntries(Object.entries(secrets ?? {}).filter(([, cipher]) => storedHere(host, cipher)))]));
}

/**
 * The stored secrets a driver call may send to `target` (the saved connection, or a draft on top of it): only those its
 * settings use (`queueSecretsUsed`; leftovers of other settings are neither sent nor checked), and only while it points
 * where the user stored them for (`queueSecretTarget`, bound per connection id), otherwise AUTH_REQUIRED with reason
 * `secret-unbound` and nothing is sent. The in-memory broker takes no secret.
 */
async function boundSecrets(ctx: CommandContext, connectionId: string, name: string, target: QueueConnection, secrets: QueueSecrets): Promise<QueueSecrets> {
  const used: QueueSecrets = {};
  for (const n of queueSecretsUsed(target)) if (secrets[n]) used[n] = secrets[n];
  if (!Object.keys(used).length) return used;
  await assertSecretBound(ctx.host, ws(ctx), 'queue-secret', connectionId, queueSecretTarget(target), name, 'secret');
  return used;
}

// ---------- connections ----------

async function listConnections(w: WorkspaceApi, host: HostApi): Promise<QueueConnectionSummary[]> {
  const [items, secrets] = await Promise.all([w.store.list<QueueConnection>(QUEUES_COLLECTION), secretNames(w, host)]);
  const out: QueueConnectionSummary[] = [];
  for (const item of items) {
    const parsed = QueueConnectionSchema.safeParse(item);
    if (parsed.success) out.push({ ...parsed.data, secrets: Object.keys(secrets[parsed.data.id] ?? {}).sort() });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function getConnection(w: WorkspaceApi, id: string, host?: HostApi): Promise<QueueConnectionSummary> {
  const item = await w.store.get<QueueConnection>(QUEUES_COLLECTION, id);
  if (!item) throw new QuiverError('NOT_FOUND', `Queue connection ${id} not found`);
  const parsed = QueueConnectionSchema.safeParse(item);
  if (!parsed.success) throw new QuiverError('INVALID_INPUT', `Queue connection ${id} is not valid: ${parsed.error.issues[0]?.message ?? 'unreadable'}`);
  return { ...parsed.data, secrets: Object.keys((await secretNames(w, host))[id] ?? {}).sort() };
}

function driverFor(c: QueueConnection): QueueDriver {
  return DRIVERS[c.kind];
}

/**
 * Drivers keep state per connection id (the memory broker's topics, Kafka's pooled clients), and a connection file is
 * committed, so two checkouts of one repository opened at once carry the same id. The id a driver sees is scoped by
 * workspace, so closing one checkout cannot wipe the other's broker.
 */
function driverId(w: WorkspaceApi, connectionId: string): string {
  return `${w.id}/${connectionId}`;
}

/** The connection, its driver and its secrets, ready for a driver call; `target` is the connection as the driver gets it (scoped id). */
async function open(ctx: CommandContext, connectionId: string): Promise<{ connection: QueueConnection; target: QueueConnection; driver: QueueDriver; secrets: QueueSecrets }> {
  const connection = await getConnection(ws(ctx), connectionId);
  const stored = await readSecrets(ws(ctx), ctx.host, connectionId);
  refuseNotHere(connection, stored.notHere);
  const secrets = await boundSecrets(ctx, connectionId, connection.name, connection, stored.secrets);
  return { connection, target: { ...connection, id: driverId(ws(ctx), connectionId) }, driver: driverFor(connection), secrets };
}

function unsupported(c: QueueConnection, what: string): never {
  throw new QuiverError('NOT_SUPPORTED', `${c.kind} connections cannot ${what}`);
}

function changed(ctx: CommandContext, reason: 'connections' | 'messages', connectionId?: string, destination?: string): void {
  ctx.host.emit('queues.changed', { workspaceId: ws(ctx).id, reason, connectionId, ...(destination !== undefined ? { destination } : {}) });
}

/**
 * Whether reading a destination changes it on the broker. SQS has no read that leaves a message alone: every receive
 * adds to its receive count, which moves it to the dead-letter queue past maxReceiveCount. A RabbitMQ peek (and a tail
 * replaying from earliest) gets and requeues, which marks messages redelivered and, on a quorum queue, counts toward
 * its delivery limit. Agents get those refused until mutations are enabled; Kafka and memory reads stay open.
 */
async function readTouchesBroker(ctx: CommandContext, connectionId: string, replays: boolean): Promise<boolean> {
  const item = await ws(ctx).store.get<QueueConnection>(QUEUES_COLLECTION, connectionId);
  const kind = QueueKindSchema.safeParse(item?.kind);
  if (!kind.success) return false;
  return kind.data === 'sqs' || (kind.data === 'rabbit' && replays);
}

async function record(ctx: CommandContext, c: QueueConnection, entry: Pick<QueueHistoryEntry, 'action' | 'destination' | 'message'>): Promise<void> {
  const full: QueueHistoryEntry = { id: newId(), at: nowIso(), connectionId: c.id, connectionName: c.name, kind: c.kind, ...entry };
  await ws(ctx).store.appendLog(QUEUES_HISTORY_LOG, full);
}

/** Every field optional and without defaults, so a save changes only what it names. */
const QueueConnectionDraftSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  kind: QueueKindSchema.optional(),
  brokers: z.array(z.string()).optional(),
  clientId: z.string().optional(),
  ssl: z.boolean().optional(),
  sasl: z.enum(['none', 'plain', 'scram-sha-256', 'scram-sha-512']).optional(),
  username: z.string().optional(),
  region: z.string().optional(),
  profile: z.string().optional(),
  accessKeyId: z.string().optional(),
  endpoint: CommittedUrlSchema.optional(),
  host: QueueHostSchema.optional(),
  /** null removes a stored port, back to the default. */
  port: z.number().int().min(1).max(65535).nullable().optional(),
  vhost: z.string().optional(),
  managementUrl: CommittedUrlSchema.optional(),
});
type QueueConnectionDraft = z.infer<typeof QueueConnectionDraftSchema>;

const SecretsInput = z
  .record(z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/), z.string().nullable())
  .describe('Secrets by name (`password` for Kafka SASL and RabbitMQ, `secretAccessKey` for SQS); null or empty removes one. Stored encrypted on this machine, never committed or returned.');

function merge(existing: QueueConnection | undefined, draft: QueueConnectionDraft, id: string): QueueConnection {
  const { port, ...rest } = draft;
  const base: Partial<QueueConnection> = { ...(existing ?? {}) };
  if (port === null) delete base.port;
  const merged = QueueConnectionSchema.parse({ ...base, ...compact({ ...rest, ...(port !== null ? { port } : {}) }), id });
  if (!merged.name.trim()) merged.name = 'Connection';
  merged.brokers = merged.brokers.map((b) => b.trim()).filter(Boolean);
  return merged;
}

/** A connection's settings apart from its name, in a stable order, to tell whether a save changed where or how it connects. */
function settingsKey(c: QueueConnection): string {
  const sorted = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)])) : v;
  const { name: _name, ...rest } = c;
  return JSON.stringify(sorted(rest));
}

/** Stop the running consumers of a connection, or of one of its destinations; their buffers stay readable. */
async function stopConsumers(workspaceId: string, connectionId: string, destination?: string): Promise<void> {
  const running = consumers.list(workspaceId, connectionId).filter((s) => s.status === 'running' && (destination === undefined || s.destination === destination));
  await Promise.all(running.map((s) => consumers.get(workspaceId, s.id)).map((l) => (l ? consumers.stop(l) : undefined)));
}

const ConnectionIdInput = z.object({ id: z.string().describe('Id of a queue connection (see queues.connection.list)') });
const ConnectionInput = z.object({ connectionId: z.string().describe('Id of a queue connection (see queues.connection.list)') });

const connectionList = defineCommand({
  id: 'queues.connection.list',
  title: 'List queue connections',
  description: 'Lists the queue connections of this workspace (Kafka, SQS, RabbitMQ or the in-memory broker) with the names of the secrets stored for each; secret values are never returned.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_input, ctx) => listConnections(ws(ctx), ctx.host),
});

const connectionGet = defineCommand({
  id: 'queues.connection.get',
  title: 'Get queue connection',
  description: 'Returns one queue connection with the names of its stored secrets.',
  scope: 'workspace',
  input: ConnectionIdInput,
  handler: async ({ id }, ctx) => getConnection(ws(ctx), id, ctx.host),
});

const connectionSave = defineCommand({
  id: 'queues.connection.save',
  title: 'Save queue connection',
  description:
    'Creates or updates a queue connection; omit id to create. Only the fields given change. Kafka uses `brokers` (host:port), `clientId`, `ssl`, `sasl` and `username`; SQS `region`, `profile` or `accessKeyId`, and `endpoint` for LocalStack; RabbitMQ `host`, `port`, `vhost`, `ssl`, `username` and `managementUrl`. Passwords and keys go in `secrets`, never in the connection: URLs with a user or password are refused. A change other than the name stops the connection\'s running tails.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ connection: QueueConnectionDraftSchema, secrets: SecretsInput.optional() }),
  handler: async ({ connection, secrets }, ctx): Promise<QueueConnectionSaved> => {
    const w = ws(ctx);
    const id = connection.id ?? newId();
    const existing = connection.id ? await w.store.get<QueueConnection>(QUEUES_COLLECTION, connection.id) : undefined;
    const merged = merge(existing, connection, id);
    const newSecrets = Boolean(secrets && Object.keys(secrets).length);
    const binds = byUser(ctx) && Object.values(secrets ?? {}).some(Boolean);
    let dropped: string[] = [];
    if (newSecrets) {
      if (!ctx.host.secrets.available) throw new QuiverError('NOT_SUPPORTED', 'Secret storage is not available on this machine');
      const changes: Record<string, string | null> = { ...(secrets ?? {}) };
      // One binding covers every secret of the connection: binding the typed ones to a target the stored ones were not
      // saved for (a pull moved it, or they predate bindings) would let those go there too. They are removed instead.
      const target = queueSecretTarget(merged);
      if (binds && target !== null && !(await ctx.host.autoRun?.isApproved(w, 'queue-secret', id, target))) {
        dropped = Object.keys((await secretNames(w))[id] ?? {}).filter((n) => !secrets?.[n]);
        for (const n of dropped) changes[n] = null;
      }
      await writeSecrets(w, ctx.host, id, changes);
    }
    await w.store.put(QUEUES_COLLECTION, merged);
    // A secret the user typed here is bound to where the connection points as saved; an agent's binds nothing. A save
    // without one (a rename, a new host) leaves the binding as it is, so a moved connection needs its secret typed again.
    if (binds) await bindSecret(ctx, 'queue-secret', id, () => queueSecretTarget(merged));
    else if (newSecrets && !Object.keys((await secretNames(w))[id] ?? {}).length) await forgetSecret(ctx, 'queue-secret', id);
    // A running tail keeps the client it started with, so after a change of host, keys or settings it would go on
    // reading from where the connection used to point; it is stopped instead (its buffer stays readable). A rename is not a change.
    if (existing && (newSecrets || settingsKey(existing) !== settingsKey(merged))) await stopConsumers(w.id, id);
    // The store announces the file; the secrets live outside it.
    if (secrets) changed(ctx, 'connections', id);
    return { ...(await getConnection(w, id, ctx.host)), ...(dropped.length ? { droppedSecrets: dropped.sort() } : {}) };
  },
});

const connectionDelete = defineCommand({
  id: 'queues.connection.delete',
  title: 'Delete queue connection',
  description: 'Stops the live consumers of a queue connection, closes its clients, and deletes it with its stored secrets.',
  scope: 'workspace',
  mutating: true,
  input: ConnectionIdInput,
  handler: async ({ id }, ctx) => {
    const w = ws(ctx);
    const item = await w.store.get<QueueConnection>(QUEUES_COLLECTION, id);
    await consumers.stopConnection(w.id, id);
    const kind = QueueKindSchema.safeParse(item?.kind);
    await DRIVERS[kind.success ? kind.data : 'memory'].close?.(driverId(w, id));
    await writeSecrets(w, ctx.host, id, Object.fromEntries(Object.keys((await secretNames(w))[id] ?? {}).map((n) => [n, null])));
    await forgetSecret(ctx, 'queue-secret', id);
    const deleted = await w.store.remove(QUEUES_COLLECTION, id);
    changed(ctx, 'connections', id);
    return { deleted };
  },
});

const connectionTest = defineCommand({
  id: 'queues.connection.test',
  title: 'Test queue connection',
  description:
    'Connects to the broker and reports `{ ok, message }`. Give `id` to test a saved connection, `connection` (and `secrets`) to test unsaved settings, or both to test changes on top of a saved one. The last form is mutating: it sends the saved secrets to whatever the changes point at.',
  scope: 'workspace',
  // A draft on top of a saved connection reaches the stored password; pointing the draft at another broker would hand
  // it over (SASL plain sends it as is). Testing a saved connection as it is, or a draft with secrets of its own, does not.
  mutating: ({ id, connection }) => Boolean(id && connection),
  input: z.object({ id: z.string().optional(), connection: QueueConnectionDraftSchema.optional(), secrets: SecretsInput.optional() }),
  handler: async ({ id, connection, secrets }, ctx) => {
    const w = ws(ctx);
    const base = id ? await getConnection(w, id) : undefined;
    if (!base && !connection) throw new QuiverError('INVALID_INPUT', 'Give id or connection');
    // An unsaved connection gets an id of its own so it never shares a pooled client.
    const target = merge(base, connection ?? {}, base?.id ?? `test-${newId()}`);
    const read = base ? await readSecrets(w, ctx.host, base.id) : { secrets: {}, notHere: [] };
    const stored = read.secrets;
    // The secrets given for this test replace or remove stored ones; the stored ones left go by their binding to where the target points.
    for (const name of Object.keys(secrets ?? {})) delete stored[name];
    // The message is returned inside a normal result: the secrets it was tested with (as they are and as a Basic
    // auth header's base64 `user:password`) and URL credentials are never in it, whatever the broker quoted back.
    const values = [...Object.values(stored), ...Object.values(secrets ?? {})].filter((v): v is string => typeof v === 'string' && v !== '');
    const scrub = (text: string) => scrubText(text, [...values, ...values.map((v) => Buffer.from(`${target.username ?? ''}:${v}`).toString('base64'))]);
    try {
      if (base) refuseNotHere({ ...target, name: base.name, id: base.id }, read.notHere, secrets ?? {});
      const merged: QueueSecrets = base ? await boundSecrets(ctx, base.id, base.name, target, stored) : {};
      for (const [name, value] of Object.entries(secrets ?? {})) if (value) merged[name] = value;
      const result = await driverFor(target).test(target, merged);
      return { ...result, message: scrub(result.message) };
    } catch (err) {
      return { ok: false, message: scrub((err as Error).message || String(err)) };
    }
  },
});

// ---------- destinations ----------

const destinationList = defineCommand({
  id: 'queues.destination.list',
  title: 'List topics and queues',
  description: 'Lists the topics (Kafka, memory) or queues (SQS, RabbitMQ) of a connection with message counts and partitions where the broker reports them.',
  scope: 'workspace',
  input: ConnectionInput,
  handler: async ({ connectionId }, ctx) => {
    const { target, driver, secrets } = await open(ctx, connectionId);
    return driver.listDestinations(target, secrets);
  },
});

const destinationDescribe = defineCommand({
  id: 'queues.destination.describe',
  title: 'Describe topic or queue',
  description: 'One topic or queue in detail: counts, partitions with their offsets, and broker settings that differ from the defaults.',
  scope: 'workspace',
  input: QueueDestinationInputSchema,
  handler: async ({ connectionId, destination }, ctx) => {
    const { target, driver, secrets } = await open(ctx, connectionId);
    return driver.describe(target, secrets, destination);
  },
});

const destinationPurge = defineCommand({
  id: 'queues.destination.purge',
  title: 'Purge topic or queue',
  description: 'Deletes every message in a topic or queue. Kafka deletes records up to the end of each partition; offsets keep counting from there.',
  scope: 'workspace',
  mutating: true,
  input: QueueDestinationInputSchema,
  handler: async ({ connectionId, destination }, ctx) => {
    const { connection, target, driver, secrets } = await open(ctx, connectionId);
    if (!driver.purge) unsupported(connection, 'purge');
    await driver.purge(target, secrets, destination);
    await record(ctx, connection, { action: 'purge', destination });
    changed(ctx, 'messages', connectionId, destination);
    return { purged: true };
  },
});

const destinationCreate = defineCommand({
  id: 'queues.destination.create',
  title: 'Create topic or queue',
  description: 'Creates a topic (with `partitions`, default 1) or a queue (`fifo` for an SQS FIFO queue, whose name must end in .fifo).',
  scope: 'workspace',
  mutating: true,
  input: QueueCreateInputSchema,
  handler: async ({ connectionId, destination, partitions, fifo }, ctx) => {
    const { connection, target, driver, secrets } = await open(ctx, connectionId);
    if (!driver.create) unsupported(connection, 'create destinations');
    if (!destination.trim()) throw new QuiverError('INVALID_INPUT', 'Give the name of the topic or queue');
    await driver.create(target, secrets, destination, { partitions, fifo });
    await record(ctx, connection, { action: 'create', destination });
    changed(ctx, 'connections', connectionId, destination);
    return driver.describe(target, secrets, destination);
  },
});

const destinationDelete = defineCommand({
  id: 'queues.destination.delete',
  title: 'Delete topic or queue',
  description: 'Deletes a topic or queue together with its messages, and stops its live tails.',
  scope: 'workspace',
  mutating: true,
  input: QueueDestinationInputSchema,
  handler: async ({ connectionId, destination }, ctx) => {
    const { connection, target, driver, secrets } = await open(ctx, connectionId);
    if (!driver.remove) unsupported(connection, 'delete destinations');
    await driver.remove(target, secrets, destination);
    // A RabbitMQ tail reads through bindings copied from the queue and would outlive it; every tail of it stops here.
    await stopConsumers(ws(ctx).id, connectionId, destination);
    await record(ctx, connection, { action: 'delete', destination });
    changed(ctx, 'connections', connectionId, destination);
    return { deleted: true };
  },
});

// ---------- messages ----------

const messagePeek = defineCommand({
  id: 'queues.message.peek',
  title: 'Peek at messages',
  description:
    'Reads up to `limit` messages without consuming them: the newest (`from: latest`) or the oldest (`earliest`), across partitions or from one. Kafka reads with a throwaway consumer group that commits nothing; SQS with a zero visibility timeout, which still adds to the receive count of each message (and can move it to a dead-letter queue); RabbitMQ gets and requeues, which marks the messages redelivered and counts toward the delivery limit of a quorum queue. Mutating on SQS and RabbitMQ for that reason.',
  scope: 'workspace',
  mutating: ({ connectionId }, ctx) => readTouchesBroker(ctx, connectionId, true),
  input: QueuePeekInputSchema,
  handler: async ({ connectionId, destination, ...options }, ctx) => {
    const { target, driver, secrets } = await open(ctx, connectionId);
    return driver.peek(target, secrets, destination, options);
  },
});

const messageProduce = defineCommand({
  id: 'queues.message.produce',
  title: 'Produce message',
  description:
    'Sends one message to a topic or queue, with an optional key, headers and partition (Kafka), group and deduplication ids and delay (SQS), or exchange (RabbitMQ, with the destination as routing key). Returns the id the broker gave it. The message is kept in the history. A Kafka topic that does not exist is created by the first message when the broker allows it; the memory broker always creates it.',
  scope: 'workspace',
  mutating: true,
  input: QueueProduceInputSchema,
  handler: async ({ connectionId, destination, ...message }, ctx) => {
    const { connection, target, driver, secrets } = await open(ctx, connectionId);
    const result = await driver.produce(target, secrets, destination, message);
    const truncated = message.body.length > HISTORY_BODY_LIMIT;
    await record(ctx, connection, {
      action: 'produce',
      destination,
      message: {
        key: message.key,
        headers: message.headers,
        body: truncated ? message.body.slice(0, HISTORY_BODY_LIMIT) : message.body,
        ...(truncated ? { truncated } : {}),
        partition: message.partition,
        groupId: message.groupId,
        exchange: message.exchange,
        id: result.id,
      },
    });
    changed(ctx, 'messages', connectionId, destination);
    return result;
  },
});

const messageWait = defineCommand({
  id: 'queues.message.wait',
  title: 'Wait for a message',
  description:
    'Blocks until a new message arrives on a topic or queue whose body, key or a header value contains `match` (ignoring case; any message when empty), or until `timeoutMs`, counted from when the consumer is in place (a Kafka group join takes a few seconds). Only messages that arrive after the call count. Returns `{ message, timedOut }`. Nothing is consumed: Kafka reads with a throwaway group, RabbitMQ with a queue of its own bound like the destination, SQS with a zero visibility timeout (which adds to receive counts, so it is mutating on SQS).',
  scope: 'workspace',
  mutating: ({ connectionId }, ctx) => readTouchesBroker(ctx, connectionId, false),
  input: QueueWaitInputSchema,
  handler: async ({ connectionId, destination, match, timeoutMs }, ctx) => {
    const { target, driver, secrets } = await open(ctx, connectionId);
    try {
      return await waitForMessage(driver, target, secrets, destination, match, timeoutMs);
    } catch (err) {
      if (err instanceof QuiverError) throw err;
      throw new QuiverError('REQUEST_FAILED', (err as Error).message || String(err));
    }
  },
});

// ---------- live consumers ----------

const ConsumerIdInput = z.object({ consumerId: z.string().describe('Id from queues.consumer.start or queues.consumer.list') });

async function liveConsumer(ctx: CommandContext, consumerId: string) {
  const l = consumers.get(ws(ctx).id, consumerId);
  if (!l) throw new QuiverError('NOT_FOUND', `Consumer ${consumerId} not found`);
  return l;
}

const consumerStart = defineCommand({
  id: 'queues.consumer.start',
  title: 'Start a live tail',
  description:
    'Starts a live consumer on a topic or queue, from new messages (`latest`) or from the start (`earliest`), and returns it. Read what arrives with queues.consumer.read; the last 1000 messages are kept. At most 20 tails run per workspace, and one nobody read for 10 minutes is stopped (its messages stay readable). Kafka tails use a throwaway group that commits nothing; RabbitMQ tails a queue of their own bound like the destination. Mutating on SQS (receives add to receive counts) and on RabbitMQ from earliest (the replay requeues).',
  scope: 'workspace',
  mutating: ({ connectionId, from }, ctx) => readTouchesBroker(ctx, connectionId, from === 'earliest'),
  input: QueueConsumeInputSchema,
  handler: async ({ connectionId, destination, from }, ctx) => {
    const { connection, target, driver, secrets } = await open(ctx, connectionId);
    return consumers.start(ctx.host, ws(ctx).id, connection.id, destination, from, (onMessage, onEnd) => driver.consume(target, secrets, destination, { from }, onMessage, onEnd));
  },
});

const consumerStop = defineCommand({
  id: 'queues.consumer.stop',
  title: 'Stop a live tail',
  description: 'Stops a live consumer. Its messages stay readable until `forget` is set or the workspace closes.',
  scope: 'workspace',
  input: ConsumerIdInput.extend({ forget: z.boolean().default(false) }),
  handler: async ({ consumerId, forget }, ctx) => consumers.stop(await liveConsumer(ctx, consumerId), forget),
});

const consumerRead = defineCommand({
  id: 'queues.consumer.read',
  title: 'Read a live tail',
  description:
    'Messages a live consumer received after `cursor` (0 for all it still holds), oldest first, at most `limit`, optionally only those containing `match`. Pass the returned `cursor` next time; `dropped` counts messages that left the buffer unread. Also returns the consumer and its status.',
  scope: 'workspace',
  input: ConsumerIdInput.extend({
    cursor: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(1000).default(200),
    match: z.string().default(''),
  }),
  handler: async ({ consumerId, cursor, limit, match }, ctx) => consumers.read(await liveConsumer(ctx, consumerId), cursor, limit, match),
});

const consumerList = defineCommand({
  id: 'queues.consumer.list',
  title: 'List live tails',
  description: 'The live consumers of this workspace, running or stopped, optionally of one connection.',
  scope: 'workspace',
  input: z.object({ connectionId: z.string().optional() }),
  handler: async ({ connectionId }, ctx) => consumers.list(ws(ctx).id, connectionId),
});

// ---------- groups and history ----------

const groupList = defineCommand({
  id: 'queues.group.list',
  title: 'List consumer groups',
  description: "Kafka consumer groups with their state, member count and lag per topic partition (committed offset against the partition's end). Quiver's own throwaway groups (peeks, tails and waits) are left out.",
  scope: 'workspace',
  input: ConnectionInput,
  handler: async ({ connectionId }, ctx) => {
    const { connection, target, driver, secrets } = await open(ctx, connectionId);
    if (!driver.groups) unsupported(connection, 'list consumer groups');
    return driver.groups(target, secrets);
  },
});

const historyList = defineCommand({
  id: 'queues.history.list',
  title: 'List queue history',
  description: 'Messages produced and destinations purged, created or deleted on this machine, newest first, optionally for one connection or destination.',
  scope: 'workspace',
  input: z.object({ connectionId: z.string().optional(), destination: z.string().optional(), limit: z.number().int().min(1).max(1000).default(100) }),
  handler: async ({ connectionId, destination, limit }, ctx) => {
    const all = await ws(ctx).store.readLog<QueueHistoryEntry>(QUEUES_HISTORY_LOG, connectionId || destination ? 5000 : limit);
    return all.filter((e) => (!connectionId || e.connectionId === connectionId) && (!destination || e.destination === destination)).slice(0, limit);
  },
});

const historyClear = defineCommand({
  id: 'queues.history.clear',
  title: 'Clear queue history',
  description: 'Clears the queue history of this workspace on this machine.',
  scope: 'workspace',
  mutating: true,
  input: z.object({}),
  handler: async (_input, ctx) => {
    await ws(ctx).store.clearLog(QUEUES_HISTORY_LOG);
    changed(ctx, 'messages');
    return { cleared: true };
  },
});

/** Close every client of the workspace's connections and stop its tails; the memory broker's topics go with them. */
export async function closeQueues(w: WorkspaceApi): Promise<void> {
  await consumers.stopWorkspace(w.id);
  const items = await w.store.list<QueueConnection>(QUEUES_COLLECTION).catch(() => [] as QueueConnection[]);
  await Promise.all(
    items.map((c) => {
      const kind = QueueKindSchema.safeParse(c.kind);
      return DRIVERS[kind.success ? kind.data : 'memory'].close?.(driverId(w, c.id)).catch(() => undefined);
    }),
  );
}

/** Stop every tail and release every broker client, when the app quits. */
export async function stopQueues(): Promise<void> {
  await consumers.stopAll();
  await Promise.all([kafkaCloseAll(), memoryCloseAll(), rabbitCloseAll(), sqsCloseAll()]);
}

export const queueCommands: CommandDefinition[] = [
  connectionList,
  connectionGet,
  connectionSave,
  connectionDelete,
  connectionTest,
  destinationList,
  destinationDescribe,
  destinationPurge,
  destinationCreate,
  destinationDelete,
  messagePeek,
  messageProduce,
  messageWait,
  consumerStart,
  consumerStop,
  consumerRead,
  consumerList,
  groupList,
  historyList,
  historyClear,
] as CommandDefinition[];
