import { inject, untracked } from '@angular/core';
import { AppState, defineModuleUI } from '@quiver/ui';
import { Server } from 'lucide';
import { MockActions } from './mock-actions';

export const mockModuleUI = defineModuleUI({
  id: 'mock',
  title: 'Mock servers',
  icon: Server,
  order: 30,
  availability: 'workspace',
  sidebar: () => import('./mock-sidebar').then((m) => m.MockSidebar),
  tabs: {
    'mock.server': () => import('./server-tab').then((m) => m.MockServerTab),
  },
  actions: () => {
    const mock = inject(MockActions);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'mock.server.new', title: 'New mock server', group: 'Mock servers', run: () => mock.createServer('mock'), when: hasWorkspace },
      { id: 'mock.webhook.new', title: 'New webhook receiver', group: 'Mock servers', run: () => mock.createServer('webhook'), when: hasWorkspace },
    ];
  },
});
