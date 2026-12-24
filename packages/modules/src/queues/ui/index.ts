import { inject, untracked } from '@angular/core';
import { AppState, defineModuleUI } from '@quiver/ui';
import { Layers } from 'lucide';
import { QueuesActions } from './queues-actions';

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
});
