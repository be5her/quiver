import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { QueueConnection, QueueDestination, QueueMessage } from '@quiver/core';
import { outcomeOf, secretBindings, until, type SmokeSection } from '../../part';

type Summary = QueueConnection & { secrets: string[] };
type Consumer = { id: string; status: string; error: string | null; received: number };
type Read = { consumer: Consumer; messages: QueueMessage[]; cursor: number };
type Wait = { message: QueueMessage | null; timedOut: boolean };
type History = { action: string; message?: { body: string; id: string } };

// Queues: connections, their secrets, what agents may do, and the commands over the in-memory broker, which needs
// nothing outside the app, so these checks always run.
const section: SmokeSection = async (t) => {
  const { host, check, run, ws, folder, toolNames } = t;
  const connDir = path.join(folder, '.quiver', 'queues');
  const secretsPath = path.join(folder, '.quiver', 'local', 'queues-secrets.json');
  const save = (connection: Record<string, unknown>, secrets?: Record<string, string>) => run<Summary>('queues.connection.save', { connection, secrets }, ws.id);
  const kafkaFields = { kind: 'kafka', brokers: [' 127.0.0.1:1 ', ''], sasl: 'plain', username: 'smoke' };

  // ---------- connections and secrets ----------
  const mem = await save({ name: 'smoke memory', kind: 'memory' });
  const kafka = await save({ name: 'smoke kafka', ...kafkaFields }, { password: 'k4fka-pass' });
  const file = await fs.readFile(path.join(connDir, `${kafka.id}.json`), 'utf8');
  const secrets = await fs.readFile(secretsPath, 'utf8');
  const agentGets = await outcomeOf(t, 'queues.connection.get', { id: kafka.id }, 'mcp');
  check(
    'queues: a password is stored encrypted on this machine, bound to its broker and never in the committed file; an agent sees its name only',
    file.includes('"smoke kafka"') && kafka.brokers.join() === '127.0.0.1:1' && kafka.secrets.join() === 'password' && !file.includes('k4fka-pass') && secrets.includes(kafka.id) && !secrets.includes('k4fka-pass') && (await secretBindings(t, 'queue-secret')).includes(kafka.id) && agentGets.ok && (agentGets.result as Summary).secrets.join() === 'password' && !JSON.stringify(agentGets.result).includes('k4fka-pass'),
    { file, agentGets },
  );
  // A secret not encrypted on this machine (shipped with the project) is not reported as stored; using it says why.
  if (host.api.secrets.available) {
    const shipped = await save({ name: 'smoke kafka shipped', ...kafkaFields });
    await fs.writeFile(secretsPath, JSON.stringify({ ...(JSON.parse(secrets) as object), [shipped.id]: { password: 'plain:shipped-pass' } }, null, 2));
    const shown = await run<Summary>('queues.connection.get', { id: shipped.id }, ws.id);
    const tested = await run<{ ok: boolean; message: string }>('queues.connection.test', { id: shipped.id }, ws.id);
    await run('queues.connection.delete', { id: shipped.id }, ws.id);
    check('queues: a secret shipped with the project, not encrypted on this machine, is reported as not stored and not used', shown.secrets.length === 0 && !tested.ok && tested.message.includes('not encrypted on this machine'), { secrets: shown.secrets, tested });
  }
  const filesBefore = (await fs.readdir(connDir)).length;
  const refused = [];
  for (const wrong of [{ managementUrl: 'http://user:pa55-in-url@localhost:15672' }, { host: 'amqp://user:pa55-in-url@127.0.0.1' }, { host: '127.0.0.1\\evil.example' }]) {
    refused.push((await outcomeOf(t, 'queues.connection.save', { connection: { kind: 'rabbit', ...wrong } })).code);
  }
  check('queues: an address holding a password, or a host a URL parser would read as another one, is refused and nothing is committed', refused.every((c) => c === 'INVALID_INPUT') && (await fs.readdir(connDir)).length === filesBefore, refused);

  // ---------- produce, peek, tail and wait ----------
  const orders = { connectionId: mem.id, destination: 'orders' };
  const created = await run<QueueDestination>('queues.destination.create', { ...orders, partitions: 3 }, ws.id);
  const tail = await run<Consumer>('queues.consumer.start', orders, ws.id);
  const ids: string[] = [];
  for (let i = 1; i <= 5; i++) {
    ids.push((await run<{ id: string }>('queues.message.produce', { ...orders, key: `customer-${i % 2}`, headers: { trace: `t-${i}` }, body: `{"order":${i}}` }, ws.id)).id);
    // Messages of different partitions are ordered by their time in milliseconds.
    await new Promise((r) => setTimeout(r, 2));
  }
  const newest = await run<QueueMessage[]>('queues.message.peek', { ...orders, limit: 2 }, ws.id);
  const oldest = await run<QueueMessage[]>('queues.message.peek', { ...orders, limit: 2, from: 'earliest' }, ws.id);
  const listed = await run<QueueDestination[]>('queues.destination.list', { connectionId: mem.id }, ws.id);
  const history = await run<History[]>('queues.history.list', { connectionId: mem.id }, ws.id);
  check(
    'queues: messages sent to a topic are peeked newest or oldest across its partitions, with key and headers, without being consumed, and kept in the history',
    created.partitions === 3 && newest.map((m) => m.body).join() === '{"order":4},{"order":5}' && newest[1].key === 'customer-1' && newest[1].headers.trace === 't-5' && oldest.map((m) => m.body).join() === '{"order":1},{"order":2}' && listed[0]?.messages === 5 && history.map((h) => h.action).join() === 'produce,produce,produce,produce,produce,create' && history[0].message?.id === ids[4],
    { created, newest, oldest, listed, history },
  );
  const read = await run<Read>('queues.consumer.read', { consumerId: tail.id }, ws.id);
  const readOn = await run<Read>('queues.consumer.read', { consumerId: tail.id, cursor: read.cursor }, ws.id);
  check('queues: a live tail gets each new message, and is read on from its cursor', read.messages.length === 5 && read.consumer.status === 'running' && readOn.messages.length === 0, { read, readOn });
  let waited: Wait | undefined;
  const waiting = run<Wait>('queues.message.wait', { ...orders, match: 'NEEDLE', timeoutMs: 60_000 }, ws.id).then((w) => (waited = w));
  // Sent until one comes back: nothing tells when the wait is listening.
  await until(async () => {
    await run('queues.message.produce', { ...orders, body: 'hay', headers: {} }, ws.id);
    await run('queues.message.produce', { ...orders, key: 'with-needle', body: 'found', headers: {} }, ws.id);
    return waited !== undefined;
  });
  check('queues: wait returns the first new message that matches', (await waiting).message?.body === 'found', waited);

  // ---------- agents ----------
  // Saved only to ask about: receiving from SQS moves messages towards a dead-letter queue, and RabbitMQ requeues them.
  const sqs = { connectionId: (await save({ name: 'smoke agents sqs', kind: 'sqs', endpoint: 'http://127.0.0.1:1' })).id, destination: 'orders' };
  const rabbit = { connectionId: (await save({ name: 'smoke agents rabbit', kind: 'rabbit', host: '127.0.0.1', port: 1 })).id, destination: 'orders' };
  const gated: [string, unknown][] = [
    ['queues.message.produce', { ...orders, body: 'x' }],
    ['queues.destination.purge', orders],
    ['queues.destination.create', { ...orders, destination: 'agents' }],
    ['queues.destination.delete', orders],
    ['queues.connection.save', { connection: { name: 'agent' } }],
    ['queues.connection.delete', { id: mem.id }],
    // A draft on top of a saved connection would send its stored password to the draft's broker.
    ['queues.connection.test', { id: kafka.id, connection: { brokers: ['evil.example:9092'], sasl: 'plain', ssl: false } }],
    ['queues.history.clear', {}],
    ['queues.message.peek', sqs],
    ['queues.consumer.start', sqs],
    ['queues.message.wait', { ...sqs, timeoutMs: 100 }],
    ['queues.message.peek', rabbit],
    ['queues.consumer.start', { ...rabbit, from: 'earliest' }],
  ];
  const notBlocked: unknown[] = [];
  for (const [id, input] of gated) {
    const out = await outcomeOf(t, id, input, 'mcp');
    if (out.code !== 'MUTATION_BLOCKED' || !toolNames.includes(id.replaceAll('.', '_'))) notBlocked.push({ id, input, out });
  }
  check('queues: agents may not send, purge, create, delete, save, try a saved password elsewhere, or read where reading changes the queue (SQS, RabbitMQ)', notBlocked.length === 0, notBlocked);
  const agentPeek = await outcomeOf(t, 'queues.message.peek', { ...orders, limit: 1 }, 'mcp');
  const agentDraft = await outcomeOf(t, 'queues.connection.test', { connection: { kind: 'kafka', brokers: [] } }, 'mcp');
  check('queues: an agent may peek where that changes nothing, and test a connection of its own', agentPeek.ok && (agentPeek.result as QueueMessage[]).length === 1 && agentDraft.ok, { agentPeek, agentDraft });

  // ---------- tails end, connections go ----------
  // Agents may start tails, so their number is capped.
  for (let i = 1; i < 20; i++) await run('queues.consumer.start', orders, ws.id);
  const capped = await outcomeOf(t, 'queues.consumer.start', orders, 'mcp');
  await save({ id: mem.id, clientId: 'smoke-changed' });
  const tails = await run<Consumer[]>('queues.consumer.list', { connectionId: mem.id }, ws.id);
  check('queues: at most 20 tails run in a workspace, and a change of their connection stops them', capped.code === 'CONFLICT' && tails.length === 20 && tails.every((c) => c.status === 'stopped'), { capped, tails: tails.map((c) => c.status) });
  await run('queues.destination.purge', orders, ws.id);
  const purged = await run<QueueMessage[]>('queues.message.peek', { ...orders, limit: 50 }, ws.id);
  const last = await run<Consumer>('queues.consumer.start', orders, ws.id);
  await run('queues.destination.delete', orders, ws.id);
  const ended = await run<Read>('queues.consumer.read', { consumerId: last.id }, ws.id);
  const left = await run<QueueDestination[]>('queues.destination.list', { connectionId: mem.id }, ws.id);
  check('queues: purge empties a topic; deleting it removes it and ends its tails', purged.length === 0 && ended.consumer.status === 'stopped' && left.length === 0, { purged, ended, left });
  for (const id of [kafka.id, mem.id, sqs.connectionId, rabbit.connectionId]) await run('queues.connection.delete', { id }, ws.id);
  const secretsLeft = await fs.readFile(secretsPath, 'utf8').catch(() => '{}');
  const kafkaFile = await fs.stat(path.join(connDir, `${kafka.id}.json`)).catch(() => null);
  check('queues: deleting a connection drops its file, its secrets and what they were bound to', !kafkaFile && !secretsLeft.includes(kafka.id) && !(await secretBindings(t, 'queue-secret')).includes(kafka.id), { kafkaFile, secretsLeft });
};

export default section;
