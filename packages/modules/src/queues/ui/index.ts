import { inject, untracked } from '@angular/core';
import { AppState, HostBridge, defineModuleUI, linkTarget, tabId } from '@quiver/ui';
import { Layers } from 'lucide';
import { z } from 'zod';
import { DESTINATION_VIEWS, QueuesActions } from './queues-actions';
import type { QueueConnectionSummary } from './queues-format';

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
    const host = inject(HostBridge);
    const find = (id: string, workspaceId: string) => host.invoke<QueueConnectionSummary>('queues.connection.get', { id }, workspaceId);
    return {
      'queues.connection': linkTarget({ item: true, connects: true, find, open: (conn) => queues.openConnectionTab(conn), ofTab: tabId }),
      // A topic or queue of a connection. The broker is not asked about it until the user loads the tab.
      'queues.destination': linkTarget({
        item: true,
        connects: true,
        params: z.object({ destination: z.string().min(1), view: z.enum(DESTINATION_VIEWS).optional() }),
        find,
        open: (conn, { destination, view }) => queues.openDestinationHeld(conn, destination, view === 'groups' && conn.kind !== 'kafka' ? undefined : view),
        ofTab: ({ connectionId, destination }) => (typeof connectionId === 'string' && typeof destination === 'string' ? { id: connectionId, params: { destination } } : null),
      }),
    };
  },
});
