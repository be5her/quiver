import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { QueueConnection, QueueDestination, QueueMessage } from '@quiver/core';
import { outcomeOf, pullChange, until, type Outcome, type SmokeSection } from '../../part';
import { startFakeSqs } from '../../fake-sqs';

type Saved = QueueConnection & { secrets: string[]; droppedSecrets?: string[] };
type Consumer = { id: string; status: string; error: string | null };
type Read = { consumer: Consumer; messages: QueueMessage[] };
type Tested = { ok: boolean; message: string };

// Queues: the SQS driver against a fake of the SQS JSON protocol, which this section starts and closes itself.
const section: SmokeSection = async (t) => {
  const { check, run, ws, folder } = t;
  const fake = await startFakeSqs();
  const save = (connection: Record<string, unknown>, secrets?: Record<string, string>) => run<Saved>('queues.connection.save', { connection, secrets }, ws.id);
  const test = (input: unknown) => run<Tested>('queues.connection.test', input, ws.id);
  const own = { kind: 'sqs', endpoint: fake.url, accessKeyId: fake.accessKeyId };
  const ids: string[] = [];
  try {
    // ---------- the key, and where signed requests go ----------
    const conn = await save({ name: 'smoke sqs', region: 'eu-west-1', ...own }, { secretAccessKey: fake.secretAccessKey });
    ids.push(conn.id);
    const file = await fs.readFile(path.join(folder, '.quiver', 'queues', `${conn.id}.json`), 'utf8');
    const tested = await test({ id: conn.id });
    const wrongKey = await test({ connection: { ...own, accessKeyId: 'AKIDWRONG' }, secrets: { secretAccessKey: 'x' } });
    check('sqs: a connection signs with its stored key, which is not in the committed file, and a refused key is reported', tested.ok && !file.includes(fake.secretAccessKey) && !wrongKey.ok && wrongKey.message.includes('security token'), { file, tested, wrongKey });

    const at = (destination: string) => ({ connectionId: conn.id, destination });
    const askedBefore = fake.seen.hosts.length;
    // Neither an AWS profile nor the credentials around the app go to an endpoint a committed file names.
    const borrowed = [await test({ connection: { kind: 'sqs', endpoint: fake.url, profile: 'smoke-sqs' } }), await test({ connection: { kind: 'sqs', endpoint: fake.url } })];
    const elsewhere = [await outcomeOf(t, 'queues.message.peek', at('http://127.0.0.1:9/000000000000/orders')), await outcomeOf(t, 'queues.consumer.start', at('https://sqs.eu-west-1.amazonaws.com/000000000000/orders'))];
    check(
      "sqs: an endpoint never gets the user's AWS profile or environment credentials, and a queue URL of another host is refused, all before a request",
      borrowed.every((b) => !b.ok && b.message.includes('access key of its own')) && elsewhere.every((e) => e.code === 'INVALID_INPUT') && fake.seen.hosts.length === askedBefore,
      { borrowed, elsewhere, hosts: fake.seen.hosts.slice(askedBefore) },
    );

    // ---------- produce, peek, tail, purge ----------
    const send = async (destination: string, message: Record<string, unknown>) => {
      await run('queues.message.produce', { ...at(destination), ...message }, ws.id);
      // Messages are ordered by when they were sent, in milliseconds.
      await new Promise((r) => setTimeout(r, 3));
    };
    const readUntil = async (consumerId: string, done: (r: Read) => boolean): Promise<Read> => {
      let read = await run<Read>('queues.consumer.read', { consumerId }, ws.id);
      await until(async () => done((read = await run<Read>('queues.consumer.read', { consumerId }, ws.id))));
      return read;
    };
    await run('queues.destination.create', at('orders'), ws.id);
    for (let i = 1; i <= 2; i++) await send('orders', { headers: { trace: `t-${i}` }, body: `order ${i}` });
    const tail = await run<Consumer>('queues.consumer.start', at('orders'), ws.id);
    await send('orders', { headers: { trace: 't-3' }, body: 'order 3' });
    const tailed = await readUntil(tail.id, (r) => r.messages.length > 0);
    const newest = await run<QueueMessage[]>('queues.message.peek', { ...at('orders'), limit: 2 }, ws.id);
    const listed = await run<QueueDestination[]>('queues.destination.list', { connectionId: conn.id }, ws.id);
    check('sqs: a live tail gets only the messages sent after it started', tailed.messages.map((m) => m.body).join() === 'order 3' && tailed.consumer.status === 'running', tailed);
    check(
      'sqs: peek reads the newest messages with their headers and leaves all of them visible on the queue',
      newest.map((m) => m.body).join() === 'order 2,order 3' && newest[1].headers.trace === 't-3' && listed.find((d) => d.name === 'orders')?.messages === 3 && fake.seen.visibility.every((v) => v === 0) && !fake.seen.ops.includes('DeleteMessage'),
      { newest, listed, visibility: [...new Set(fake.seen.visibility)] },
    );
    await run('queues.consumer.stop', { consumerId: tail.id, forget: true }, ws.id);
    await run('queues.destination.purge', at('orders'), ws.id);
    await run('queues.destination.create', { ...at('jobs.fifo'), fifo: true }, ws.id);
    const noGroup = await outcomeOf(t, 'queues.message.produce', { ...at('jobs.fifo'), body: 'x' });
    await send('jobs.fifo', { body: 'job 1', groupId: 'g1', dedupId: 'd1' });
    const jobs = await run<QueueMessage[]>('queues.message.peek', { ...at('jobs.fifo'), from: 'earliest' }, ws.id);
    check('sqs: purge empties a queue, and a FIFO queue takes messages with a group', fake.messages('orders').length === 0 && noGroup.code === 'INVALID_INPUT' && jobs.map((m) => `${m.key}:${m.body}`).join() === 'g1:job 1', { noGroup, jobs });

    // Every receive counts towards maxReceiveCount, even at visibility 0: reading must not send a message to the DLQ.
    fake.addQueue('retries-dlq');
    fake.addQueue('retries', { RedrivePolicy: JSON.stringify({ deadLetterTargetArn: 'arn:aws:sqs:us-east-1:000000000000:retries-dlq', maxReceiveCount: 3 }) });
    await send('retries', { body: 'flaky' });
    const guarded = await run<Consumer>('queues.consumer.start', { ...at('retries'), from: 'earliest' }, ws.id);
    const stopped = await readUntil(guarded.id, (r) => r.consumer.status !== 'running');
    check(
      'sqs: a tail ends one receive before SQS would move the message to the dead-letter queue, and says so',
      stopped.messages.map((m) => m.body).join() === 'flaky' && stopped.consumer.status === 'error' && Boolean(stopped.consumer.error?.includes('dead-letter queue retries-dlq')) && fake.messages('retries')[0]?.received === 2 && fake.messages('retries-dlq').length === 0,
      { stopped, received: fake.messages('retries')[0]?.received },
    );

    // ---------- a stored key stays with the endpoint it was saved for ----------
    // localhost instead of 127.0.0.1: another origin, the same fake.
    const two = await save({ name: 'smoke sqs moved', ...own }, { secretAccessKey: fake.secretAccessKey, sessionToken: 'token-1' });
    ids.push(two.id);
    const pulledUrl = fake.url.replace('127.0.0.1', 'localhost');
    const list = (caller: 'ui' | 'mcp' = 'ui') => outcomeOf(t, 'queues.destination.list', { connectionId: two.id }, caller);
    const before = await list();
    const pulled = await pullChange(t, 'queues', two.id, { endpoint: pulledUrl }, async () => (await run<Saved>('queues.connection.get', { id: two.id }, ws.id)).endpoint === pulledUrl);
    const unbound = (o: Outcome) => o.code === 'AUTH_REQUIRED' && o.reason === 'secret-unbound';
    const answers = [await list(), await list('mcp')];
    const testPulled = await test({ id: two.id });
    const agentSave = await outcomeOf(t, 'queues.connection.save', { connection: { id: two.id }, secrets: { secretAccessKey: fake.secretAccessKey } }, 'mcp', true);
    answers.push(await list());
    const toPulled = () => fake.seen.hosts.filter((h) => h.startsWith('localhost')).length;
    check(
      'sqs: a stored key does not go to an endpoint a pull brought, for the user or an agent, and an agent allowed to save one does not change that',
      before.ok && pulled && answers.every(unbound) && !testPulled.ok && testPulled.message.includes('different address') && agentSave.ok && toPulled() === 0,
      { before, pulled, answers, testPulled, agentSave, toPulled: toPulled() },
    );
    // One binding covers both secrets, so typing one for the new endpoint must not take the other along.
    const rebound = await save({ id: two.id }, { sessionToken: 'token-2' });
    const withoutKey = await list();
    const sentWithout = toPulled();
    await save({ id: two.id }, { secretAccessKey: fake.secretAccessKey, sessionToken: 'token-2' });
    const reentered = await list();
    check(
      'sqs: typing one secret for the new endpoint removes the stored one saved for the old, and typing both again connects',
      rebound.droppedSecrets?.join() === 'secretAccessKey' && rebound.secrets.join() === 'sessionToken' && !withoutKey.ok && sentWithout === 0 && reentered.ok && toPulled() > 0,
      { rebound, withoutKey, sentWithout, reentered },
    );
  } finally {
    for (const id of ids) await run('queues.connection.delete', { id }, ws.id).catch(() => undefined);
    await fake.close();
  }
};

export default section;
