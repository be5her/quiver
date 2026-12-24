import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { QueueConnection, QueueMessage } from '@quiver/core';
import { until, type SmokeSection } from '../../part';

type Summary = QueueConnection & { secrets: string[] };

// The Queues panel, driven on the in-memory broker: a connection made from the sidebar, a password saved through the
// secret box and cleared when the connection moves, a topic created from a dialog, a message sent from the composer
// and seen in the live tail and the peek table, the confirmations before purging and deleting, and the tail stopped when
// its tab closes.
const section: SmokeSection = async ({ check, run, ws, folder }) => ({
  ui: async ({ js, see, shot }) => {
    const byId = (testId: string) => `document.querySelector('[data-testid=${testId}]')`;
    const tab = `[...document.querySelectorAll('[data-testid=queues-destination-tab]')].find((e) => e.offsetParent !== null)`;
    const inTab = (testId: string) => `${tab}?.querySelector('[data-testid=${testId}]')`;
    const click = (target: string) => js(`(() => { const el = ${target}; el?.click(); return Boolean(el); })()`);
    const set = (target: string, value: string) =>
      js(`(() => { const el = ${target}; const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const dialog = `document.querySelector('.fixed.inset-0')`;
    const titled = (title: string) => see(`${dialog}?.querySelector('h2')?.textContent.trim() === ${JSON.stringify(title)}`);
    const dialogButton = (label: string) => click(`[...document.querySelectorAll('.fixed.inset-0 button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`);
    /** Fill the open prompt's text and choice, then press Create. */
    const answerPrompt = async (text: string, choice: string) => {
      await set(`${dialog}.querySelector('form input')`, text);
      await set(`${dialog}.querySelector('form select')`, choice);
      await dialogButton('Create');
    };

    // ---------- a connection and its password ----------
    await click(`document.querySelector('[data-testid=activity-item][data-drag-id=queues]')`);
    await see(byId('queues-new-connection'));
    await click(byId('queues-new-connection'));
    const asked = await titled('New queue connection');
    await answerPrompt('ui memory', 'memory');
    const opened = await see(`${byId('queues-connection-tab')}?.getAttribute('data-kind') === 'memory' && ${byId('queues-memory-note')}`);
    const conn = (await run<Summary[]>('queues.connection.list', {}, ws.id)).find((c) => c.name === 'ui memory');
    await click(byId('queues-test'));
    const tested = await see(`${byId('queues-test-result')}?.getAttribute('data-ok') === 'true'`);
    check('queues ui: New connection asks for a name and broker, saves it and opens its settings, where Test connects', asked && opened && conn?.kind === 'memory' && tested, { asked, opened, conn, tested });
    if (!conn) return;

    await set(byId('queues-kind'), 'kafka');
    await see(byId('queues-sasl'));
    await set(byId('queues-sasl'), 'plain');
    await see(`${byId('queues-secret')}?.type === 'password'`);
    await set(byId('queues-secret'), 'ui-s3cret-pass');
    await see(`${byId('queues-save')}?.textContent.trim() === 'Save*'`);
    await shot('30a-queues-kafka-form-light');
    await click(byId('queues-save'));
    const cleared = await see(`${byId('queues-save')}?.textContent.trim() === 'Save' && ${byId('queues-secret')}?.value === '' && ${byId('queues-secret-state')}?.textContent.trim() === 'Stored on this machine'`);
    const saved = await run<Summary>('queues.connection.get', { id: conn.id }, ws.id);
    const committed = await fs.readFile(path.join(folder, '.quiver', 'queues', `${conn.id}.json`), 'utf8');
    const local = await fs.readFile(path.join(folder, '.quiver', 'local', 'queues-secrets.json'), 'utf8').catch(() => '');
    check(
      'queues ui: a password typed in the form is stored encrypted, not in the committed file, and the box clears',
      cleared && saved.kind === 'kafka' && saved.secrets.join() === 'password' && committed.includes('"kafka"') && !committed.includes('ui-s3cret-pass') && local.includes(conn.id) && !local.includes('ui-s3cret-pass'),
      { cleared, saved, committed },
    );
    // A change made elsewhere (a pull, an agent) points the connection at another broker while a password is typed: it
    // was meant for the broker shown before.
    await set(byId('queues-secret'), 'typed-for-shown');
    await see(`${byId('queues-save')}?.textContent.trim() === 'Save*'`);
    await run('queues.connection.save', { connection: { id: conn.id, brokers: ['elsewhere:9092'] } }, ws.id);
    const noted = await see(`/changed elsewhere while you typed/.test(${byId('queues-secret-note')}?.textContent ?? '')`);
    const now = (await js(`({ brokers: ${byId('queues-brokers')}?.value, secret: ${byId('queues-secret')}?.value })`)) as { brokers?: string; secret?: string };
    check('queues ui: a password typed while the connection is pointed elsewhere is cleared, with a note', noted && now.brokers === 'elsewhere:9092' && now.secret === '', { noted, now });
    await run('queues.connection.save', { connection: { id: conn.id, kind: 'memory', brokers: [], sasl: 'none' } }, ws.id);
    await see(byId('queues-memory-note'));

    // ---------- a topic, its live tail and the composer ----------
    const connRow = `[...document.querySelectorAll('[data-testid=queues-connection-row]')].find((r) => r.textContent.includes('ui memory'))`;
    await click(`${connRow}?.querySelector('[data-testid=queues-new-destination]')`);
    const askedTopic = await titled('New topic on ui memory');
    await answerPrompt('ui-orders', '3');
    const topicOpened = await see(`${tab}?.getAttribute('data-destination') === 'ui-orders' && ${inTab('queues-destination-info')}?.textContent.includes('3 partitions')`);
    check('queues ui: New topic asks for a name and partitions, creates it and opens it', askedTopic && topicOpened, { askedTopic, topicOpened });

    await click(inTab('queues-view-tail'));
    await see(inTab('queues-tail-start'));
    await click(inTab('queues-tail-start'));
    const running = await see(`${inTab('queues-tail-status')}?.getAttribute('data-status') === 'running'`);
    await click(inTab('queues-view-produce'));
    const body = `${inTab('queues-produce-body')}?.querySelector('.cm-content')`;
    await see(`${body} && ${inTab('queues-produce-key')} && ${inTab('queues-produce-partition')}?.querySelector('option[value="2"]')`);
    await set(inTab('queues-produce-key'), 'order-1');
    await set(inTab('queues-produce-partition'), '2');
    // Pasted through the editor's own handler: no window focus needed.
    await js(`(() => { const data = new DataTransfer(); data.setData('text/plain', '{"id":1,"item":"quiver","qty":2}'); ${body}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); })()`);
    const headers = `[...(${tab}?.querySelectorAll('q-key-value-editor input') ?? [])].filter((i) => i.type !== 'checkbox')`;
    await click(`[...(${tab}?.querySelectorAll('q-key-value-editor button') ?? [])].find((b) => b.textContent.includes('Add row'))`);
    await see(`${headers}.length >= 2`);
    await set(`${headers}[0]`, 'source');
    await set(`${headers}[1]`, 'smoke-ui');
    await see(`${body}?.textContent.includes('quiver')`);
    await shot('30b-queues-producer-light');
    await click(inTab('queues-produce-send'));
    const sent = await see(`${inTab('queues-produce-result')}?.textContent.includes('2:0')`);
    const topic = { connectionId: conn.id, destination: 'ui-orders' };
    const held = () => run<QueueMessage[]>('queues.message.peek', topic, ws.id);
    const [message] = await held();
    check(
      'queues ui: Send in the composer sends the key, header, partition and body',
      sent && message?.key === 'order-1' && message.partition === 2 && message.headers.source === 'smoke-ui' && message.body === '{"id":1,"item":"quiver","qty":2}',
      { sent, message },
    );
    await click(inTab('queues-view-tail'));
    const tailed = await see(`[...(${tab}?.querySelectorAll('[data-testid=queues-tail-list] [data-testid=queues-message]') ?? [])].some((r) => r.textContent.includes('order-1'))`);
    await shot('30c-queues-tail-light');
    await click(inTab('queues-view-messages'));
    const peeked = `${tab}?.querySelector('[data-testid=queues-peek-list] [data-testid=queues-message]')`;
    const listed = await see(`${peeked}?.textContent.includes('order-1')`);
    await click(peeked);
    const detailed = await see(`${inTab('queues-message-detail')}?.textContent.includes('smoke-ui') && [...(${tab}?.querySelectorAll('[data-testid=queues-message-body] .cm-line') ?? [])].some((l) => l.textContent.includes('"item": "quiver"'))`);
    check('queues ui: the running tail shows the message, and Messages lists it and opens it in full with its JSON laid out', running && tailed && listed && detailed, { running, tailed, listed, detailed });
    await shot('30d-queues-peek-light');

    // ---------- purge and delete ask first ----------
    await click(inTab('queues-purge'));
    const purgeAsked = await titled('Purge topic "ui-orders"?');
    await shot('30f-queues-purge-confirm-light');
    await dialogButton('Cancel');
    await see(`!${dialog}`);
    await click(inTab('queues-purge'));
    const askedAgain = await titled('Purge topic "ui-orders"?');
    const kept = (await held()).length;
    await dialogButton('Purge');
    const emptied = (await until(async () => (await held()).length === 0)) && (await see(`!(${peeked})`));
    check('queues ui: Purge asks first; Cancel keeps the messages, Purge empties the topic and the table', purgeAsked && askedAgain && kept === 1 && emptied, { purgeAsked, askedAgain, kept, emptied });

    await click(`document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]')`);
    const tails = () => run<unknown[]>('queues.consumer.list', { connectionId: conn.id }, ws.id);
    const tailGone = (await see(`!${byId('queues-destination-tab')}`)) && (await until(async () => (await tails()).length === 0));
    check('queues ui: closing the tab of a topic stops its live tail', tailGone, await tails());
    await click(`${connRow}?.querySelector('[data-testid=queues-connection-menu]')`);
    await see(byId('queues-menu-delete'));
    await click(byId('queues-menu-delete'));
    const deleteAsked = await titled('Delete "ui memory"?');
    const stillThere = (await run<Summary[]>('queues.connection.list', {}, ws.id)).some((c) => c.id === conn.id);
    await dialogButton('Delete');
    const closed = await see(`!${byId('queues-connection-tab')}`);
    const left = (await run<Summary[]>('queues.connection.list', {}, ws.id)).some((c) => c.id === conn.id);
    check('queues ui: Delete connection asks first, then removes it and closes its tab', deleteAsked && stillThere && closed && !left, { deleteAsked, stillThere, closed, left });
  },
});

export default section;
