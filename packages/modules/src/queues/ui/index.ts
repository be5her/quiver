import { inject, untracked } from '@angular/core';
import { AppState, DeepLinks, HostBridge, defineModuleUI, linkTarget, linkText, tabId } from '@quiver/ui';
import { Layers } from 'lucide';
import { z } from 'zod';
import { DESTINATION_VIEWS, QueuesActions } from './queues-actions';
import { PEEK_LIMIT, PEEK_LIMITS, type QueueConnectionSummary } from './queues-format';

export const queuesModuleUI = defineModuleUI({
  id: 'queues',
  title: 'Queues',
  icon: Layers,
  order: 29,
  availability: 'workspace',
  sidebar: () => import('./queues-sidebar').then((m) => m.QueuesSidebar),
  tabs: {
    'queues.connection': () => import('./connection-tab').then((m) => m.QueuesConnectionTab),
    'queues.destination': () => import('./destination-tab').then((m) => m.QueuesDestinationTab),
  },
  actions: () => {
    const queues = inject(QueuesActions);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'queues.connection.new', title: 'New queue connection', group: 'Queues', keywords: ['kafka', 'sqs', 'rabbitmq', 'amqp'], run: () => queues.createConnection(), when: hasWorkspace },
      { id: 'queues.destination.open', title: 'Open topic or queue', group: 'Queues', keywords: ['kafka', 'sqs', 'rabbitmq', 'peek', 'produce', 'tail'], run: () => queues.pickDestination(), when: hasWorkspace },
    ];
  },
  links: () => {
    const queues = inject(QueuesActions);
    const links = inject(DeepLinks);
    const host = inject(HostBridge);
    const find = (id: string, workspaceId: string) => host.invoke<QueueConnectionSummary>('queues.connection.get', { id }, workspaceId);
    return {
      'queues.connection': linkTarget({ item: true, connects: true, find, open: (conn) => queues.openConnectionTab(conn), ofTab: tabId }),
      // A topic or queue of a connection. The broker is not asked about it until the user loads the tab.
      'queues.destination': linkTarget({
        item: true,
        connects: true,
        params: z.object({
          destination: z.string().min(1),
          view: z.enum(DESTINATION_VIEWS).optional(),
          from: z.enum(['latest', 'earliest']).optional(),
          limit: z.enum(PEEK_LIMITS.map(String) as [string, ...string[]]).transform(Number).optional(),
          partition: z.string().regex(/^\d{1,6}$/, 'it is not the number of a partition').transform(Number).optional(),
        }),
        find,
        // How messages are read counts for their view only, and only Kafka and the memory broker have partitions.
        open: (conn, { destination, view: asked, from, limit, partition }) => {
          const view = asked === 'groups' && conn.kind !== 'kafka' ? undefined : asked;
          const peek = (view ?? 'messages') === 'messages' ? { from, limit, partition: conn.kind === 'kafka' || conn.kind === 'memory' ? partition : undefined } : {};
          links.openTab({
            type: 'queues.destination',
            title: destination,
            held: true,
            data: { id: `${conn.id}:${destination}`, connectionId: conn.id, destination, view, ...peek, nonce: Date.now() },
          });
        },
        ofTab: (data) => {
          const view = linkText(data['view']) ?? 'messages';
          const peek = { from: data['from'] === 'earliest' ? 'earliest' : undefined, limit: data['limit'] === PEEK_LIMIT ? undefined : linkText(data['limit']), partition: linkText(data['partition']) };
          return linkText(data['connectionId']) && linkText(data['destination'])
            ? { id: linkText(data['connectionId']), params: { destination: linkText(data['destination']), view, ...(view === 'messages' ? peek : {}) } }
            : null;
        },
      }),
    };
  },
});
