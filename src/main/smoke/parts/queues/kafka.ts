import type { QueueConnection, QueueConsumerGroup, QueueDestination, QueueMessage } from '@quiver/core';
import { until, type SmokeSection } from '../../part';

type Consumer = { id: string; status: string; error: string | null };
type Read = { consumer: Consumer; messages: QueueMessage[] };
type Wait = { message: QueueMessage | null; timedOut: boolean };

// Queues: a real Kafka broker, only when QUIVER_SMOKE_KAFKA=host:port names one (CI starts no broker).
// The topic it makes has a fresh name and is deleted again.
const section: SmokeSection = async ({ check, run, ws }) => {
  const broker = process.env.QUIVER_SMOKE_KAFKA?.trim();
  if (!broker) {
    console.log('SKIP queues: kafka checks (set QUIVER_SMOKE_KAFKA=host:port to run them against a broker)');
    return;
  }
  const conn = await run<QueueConnection>('queues.connection.save', { connection: { name: 'smoke kafka live', kind: 'kafka', brokers: [broker] } }, ws.id);
  const topic = { connectionId: conn.id, destination: `quiver-smoke-${Date.now().toString(36)}` };
  try {
    const tested = await run<{ ok: boolean; message: string }>('queues.connection.test', { id: conn.id }, ws.id);
    const created = await run<QueueDestination>('queues.destination.create', { ...topic, partitions: 2 }, ws.id);
    check('kafka: test connects to the broker, and create makes a topic with partitions', tested.ok && created.partitions === 2 && created.messages === 0, { tested, created });

    const tail = await run<Consumer>('queues.consumer.start', topic, ws.id);
    const waiting = run<Wait>('queues.message.wait', { ...topic, match: 'kafka 4', timeoutMs: 60_000 }, ws.id);
    // The wait starts from the end offsets at the time of the call, so producing soon after it is safe.
    await new Promise((r) => setTimeout(r, 300));
    for (let i = 1; i <= 4; i++) {
      await run('queues.message.produce', { ...topic, key: `k${i % 2}`, headers: { n: String(i) }, body: `kafka ${i}` }, ws.id);
      await new Promise((r) => setTimeout(r, 5));
    }
    const waited = await waiting;
    let read: Read = { consumer: tail, messages: [] };
    await until(async () => (read = await run<Read>('queues.consumer.read', { consumerId: tail.id }, ws.id)).messages.length >= 4);
    check('kafka: a live tail gets every new message, and wait the one that matches', read.messages.length === 4 && read.consumer.status === 'running' && waited.message?.body === 'kafka 4', { read, waited });

    const newest = await run<QueueMessage[]>('queues.message.peek', { ...topic, limit: 2 }, ws.id);
    const all = await run<QueueMessage[]>('queues.message.peek', { ...topic, limit: 10, from: 'earliest' }, ws.id);
    const groups = await run<QueueConsumerGroup[]>('queues.group.list', { connectionId: conn.id }, ws.id);
    await run('queues.consumer.stop', { consumerId: tail.id, forget: true }, ws.id);
    await run('queues.destination.purge', topic, ws.id);
    const purged = await run<QueueDestination>('queues.destination.describe', topic, ws.id);
    check(
      "kafka: peek reads the newest or all messages with key and headers and consumes none, the group list leaves out Quiver's own, and purge deletes the records",
      newest.map((m) => m.body).join() === 'kafka 3,kafka 4' && newest[1].key === 'k0' && newest[1].headers.n === '4' && all.length === 4 && !groups.some((g) => g.id.startsWith('quiver-')) && purged.messages === 0,
      { newest, all: all.length, groups: groups.map((g) => g.id), purged },
    );
  } finally {
    await run('queues.destination.delete', topic, ws.id).catch(() => undefined);
    await run('queues.connection.delete', { id: conn.id }, ws.id);
  }
};

export default section;
