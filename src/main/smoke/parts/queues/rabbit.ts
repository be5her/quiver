import { connect } from 'amqplib';
import type { QueueConnection, QueueDestination, QueueMessage } from '@quiver/core';
import { startFakeRabbitMgmt } from '../../fake-rabbit-mgmt';
import { freePort, outcomeOf, until, type SmokeContext, type SmokeSection } from '../../part';

type Consumer = { id: string; status: string; error: string | null };
type Read = { consumer: Consumer; messages: QueueMessage[] };
type Tested = { ok: boolean; message: string };

// Queues: RabbitMQ. The management API checks always run, against a fake the section starts and stops itself, with
// nothing listening for AMQP. The AMQP checks need a real broker and run only when QUIVER_SMOKE_RABBIT names one
// (`amqp://user:pass@host:5672/vhost`; its management API is QUIVER_SMOKE_RABBIT_MANAGEMENT or port 15672 of that host).
const section: SmokeSection = async (t) => {
  await management(t);
  await live(t);
};

async function management(t: SmokeContext): Promise<void> {
  const { check, run, ws } = t;
  const fake = await startFakeRabbitMgmt();
  // A port nothing listens on, so AMQP fails fast and only the management API answers.
  const fields = { kind: 'rabbit', host: '127.0.0.1', port: await freePort(), username: fake.username, managementUrl: fake.url };
  const conn = await run<QueueConnection>('queues.connection.save', { connection: { name: 'smoke rabbit', ...fields }, secrets: { password: fake.password } }, ws.id);
  const at = (destination: string) => ({ connectionId: conn.id, destination });
  const secrets = { password: fake.password };
  try {
    const tested = await run<Tested>('queues.connection.test', { id: conn.id }, ws.id);
    const wrong = await run<Tested>('queues.connection.test', { connection: fields, secrets: { password: 'nope' } }, ws.id);
    check(
      'rabbit: test reports the management API and the AMQP failure apart, and a wrong password does not get in',
      !tested.ok && tested.message.includes('management API reachable (RabbitMQ 4.2.0-fake)') && tested.message.includes('AMQP failed') && !wrong.ok && !wrong.message.includes('management API reachable') && fake.refused > 0,
      { tested, wrong },
    );
    const listed = await run<QueueDestination[]>('queues.destination.list', { connectionId: conn.id }, ws.id);
    const queue = await run<QueueDestination>('queues.destination.describe', at('orders'), ws.id);
    const exchange = await run<QueueDestination>('queues.destination.describe', at('exchange:shop'), ws.id);
    check(
      'rabbit: queues and exchanges are listed without the built-in ones and tail queues, and described with counts and bindings',
      listed.map((d) => d.name).join() === 'direct-only,events.stream,orders,sharded,exchange:audit,exchange:shard,exchange:shop,exchange:unrouted' && queue.messages === 3 && queue.details?.['binding 2'] === 'shop → order.*' && exchange.kind === 'exchange' && exchange.details?.['binding 1'] === 'order.* → orders',
      { listed: listed.map((d) => d.name), queue, exchange },
    );
    // Each would send the password in the clear, elsewhere, or to a path of the API nobody meant.
    const askedBefore = fake.seen.length + fake.refused;
    const overHttp = await run<Tested>('queues.connection.test', { connection: { ...fields, ssl: true }, secrets }, ws.id);
    const withQuery = await run<Tested>('queues.connection.test', { connection: { ...fields, managementUrl: `${fake.url}/?next=x` }, secrets }, ws.id);
    const smuggled = await outcomeOf(t, 'queues.connection.test', { connection: { ...fields, host: '127.0.0.1?.evil.example', managementUrl: '' }, secrets });
    const climbing = await outcomeOf(t, 'queues.destination.describe', at('..'));
    check(
      'rabbit: an http:// management URL with ssl, one with a query, a host with URL characters and a name that is a path are refused before a request',
      !overHttp.ok && overHttp.message.includes('must be https://') && !withQuery.ok && withQuery.message.includes('query or fragment') && smuggled.code === 'INVALID_INPUT' && climbing.code === 'INVALID_INPUT' && fake.seen.length + fake.refused === askedBefore,
      { overHttp, withQuery, smuggled, climbing },
    );
    // A tail binds a queue of its own: where that would take messages from their readers, it is refused.
    const answers: Record<string, string | undefined> = {};
    for (const name of ['direct-only', 'sharded', 'exchange:shard', 'exchange:unrouted']) answers[name] = (await outcomeOf(t, 'queues.consumer.start', at(name))).code;
    answers.peek = (await outcomeOf(t, 'queues.message.peek', at('exchange:shop'))).code;
    answers.purge = (await outcomeOf(t, 'queues.destination.purge', at('exchange:shop'))).code;
    check('rabbit: a tail that would take messages from their readers, and a peek or purge of an exchange, are not supported', Object.values(answers).every((c) => c === 'NOT_SUPPORTED'), answers);
  } finally {
    await run('queues.connection.delete', { id: conn.id }, ws.id);
    await fake.close();
  }
}

async function live(t: SmokeContext): Promise<void> {
  const { check, run, ws } = t;
  const url = process.env.QUIVER_SMOKE_RABBIT?.trim();
  if (!url) {
    console.log('SKIP queues: rabbit AMQP checks (set QUIVER_SMOKE_RABBIT=amqp://user:pass@host:5672/vhost to run them against a broker)');
    return;
  }
  const parsed = new URL(url);
  const ssl = parsed.protocol === 'amqps:';
  const vhost = decodeURIComponent(parsed.pathname.slice(1)) || '/';
  const managementUrl = process.env.QUIVER_SMOKE_RABBIT_MANAGEMENT?.trim() || `${ssl ? 'https' : 'http'}://${parsed.hostname}:${ssl ? 15671 : 15672}`;
  const conn = await run<QueueConnection>(
    'queues.connection.save',
    {
      connection: { name: 'smoke rabbit live', kind: 'rabbit', host: parsed.hostname, port: parsed.port ? Number(parsed.port) : undefined, vhost, ssl, username: decodeURIComponent(parsed.username), managementUrl },
      secrets: { password: decodeURIComponent(parsed.password) },
    },
    ws.id,
  );
  const stamp = Date.now().toString(36);
  const queue = `quiver-smoke-${stamp}`;
  const exchange = `quiver-smoke-x-${stamp}`;
  const at = (destination: string) => ({ connectionId: conn.id, destination });
  // The smoke binds with amqplib itself: Quiver has no command for bindings.
  const admin = await connect(url);
  const ch = await admin.createChannel();
  ch.on('error', () => undefined);
  try {
    const tested = await run<Tested>('queues.connection.test', { id: conn.id }, ws.id);
    await run('queues.destination.create', at(queue), ws.id);
    await run('queues.destination.create', at(`exchange:${exchange}`), ws.id);
    await ch.bindQueue(queue, exchange, 'smoke.#');
    const tail = await run<Consumer>('queues.consumer.start', at(queue), ws.id);
    for (let i = 1; i <= 3; i++) await run('queues.message.produce', { ...at(`smoke.${i}`), exchange, headers: { n: String(i) }, body: `rabbit ${i}` }, ws.id);
    const unrouted = await outcomeOf(t, 'queues.message.produce', { ...at('nowhere'), exchange, headers: {}, body: 'lost' });
    let read: Read = { consumer: tail, messages: [] };
    await until(async () => (read = await run<Read>('queues.consumer.read', { consumerId: tail.id }, ws.id)).messages.length >= 3);
    check(
      'rabbit live: a tail of a queue gets a copy of what its exchange routes, and a publish nothing routes is still refused',
      tested.ok && read.messages.map((m) => m.body).join() === 'rabbit 1,rabbit 2,rabbit 3' && read.consumer.status === 'running' && unrouted.code === 'REQUEST_FAILED',
      { tested, read, unrouted },
    );
    const oldest = await run<QueueMessage[]>('queues.message.peek', { ...at(queue), limit: 2, from: 'earliest' }, ws.id);
    const again = await run<QueueMessage[]>('queues.message.peek', { ...at(queue), limit: 10 }, ws.id);
    check('rabbit live: peek reads messages with routing key and headers and puts them back', oldest.map((m) => m.body).join() === 'rabbit 1,rabbit 2' && oldest[0].key === 'smoke.1' && oldest[0].headers.n === '1' && again.length === 3, { oldest, again });
    await run('queues.destination.purge', at(queue), ws.id);
    const purged = await run<QueueDestination>('queues.destination.describe', at(queue), ws.id);
    await run('queues.destination.delete', at(queue), ws.id);
    const gone = await outcomeOf(t, 'queues.destination.describe', at(queue));
    check('rabbit live: purge empties the queue and delete removes it', purged.messages === 0 && gone.code === 'NOT_FOUND', { purged, gone });
  } finally {
    await ch.deleteQueue(queue).catch(() => undefined);
    await ch.deleteExchange(exchange).catch(() => undefined);
    await admin.close().catch(() => undefined);
    await run('queues.connection.delete', { id: conn.id }, ws.id);
  }
}

export default section;
