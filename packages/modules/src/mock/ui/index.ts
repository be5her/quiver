import { inject, untracked } from '@angular/core';
import type { MockServerSummary } from '@quiver/core';
import { AppState, HostBridge, defineModuleUI, linkTarget, tabId } from '@quiver/ui';
import { Server } from 'lucide';
import { z } from 'zod';
import { MockActions, SERVER_VIEWS } from './mock-actions';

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
  links: () => {
    const mock = inject(MockActions);
    const host = inject(HostBridge);
    return {
      'mock.server': linkTarget({
        item: true,
        params: z.object({ view: z.enum(SERVER_VIEWS).optional(), route: z.string().optional(), filter: z.string().optional() }),
        find: (id, workspaceId) => host.invoke<MockServerSummary>('mock.server.get', { id }, workspaceId),
        open: (server, { view, route, filter }) => mock.openServerTab(server, view ?? (route ? 'routes' : filter ? 'requests' : undefined), route, filter ?? (view === 'requests' ? '' : undefined)),
        ofTab: tabId,
      }),
    };
  },
});
