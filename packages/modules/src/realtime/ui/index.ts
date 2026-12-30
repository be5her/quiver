import { inject, untracked } from '@angular/core';
import type { RealtimeConnectionSummary } from '@quiver/core';
import { AppState, HostBridge, defineModuleUI, linkTarget, tabId } from '@quiver/ui';
import { Radio } from 'lucide';
import { z } from 'zod';
import { CONNECTION_VIEWS, RealtimeActions } from './realtime-actions';

export const realtimeModuleUI = defineModuleUI({
  id: 'realtime',
  title: 'Realtime',
  icon: Radio,
  order: 15,
  availability: 'workspace',
  sidebar: () => import('./realtime-sidebar').then((m) => m.RealtimeSidebar),
  tabs: {
    'realtime.connection': () => import('./connection-tab').then((m) => m.RealtimeConnectionTab),
  },
  actions: () => {
    const realtime = inject(RealtimeActions);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'realtime.websocket.new', title: 'New WebSocket connection', group: 'Realtime', run: () => realtime.createConnection('websocket'), when: hasWorkspace },
      { id: 'realtime.sse.new', title: 'New event stream (SSE)', group: 'Realtime', run: () => realtime.createConnection('sse'), when: hasWorkspace },
    ];
  },
  links: () => {
    const realtime = inject(RealtimeActions);
    const host = inject(HostBridge);
    return {
      'realtime.connection': linkTarget({
        item: true,
        params: z.object({ view: z.enum(CONNECTION_VIEWS).optional(), filter: z.string().optional() }),
        find: (id, workspaceId) => host.invoke<RealtimeConnectionSummary>('realtime.connection.get', { id }, workspaceId),
        // Saved messages are a WebSocket's only.
        open: (conn, { view, filter }) => realtime.openConnectionTab(conn, view === 'saved' && conn.kind !== 'websocket' ? undefined : (view ?? (filter ? 'messages' : undefined)), filter ?? (view === 'messages' ? '' : undefined)),
        ofTab: tabId,
      }),
    };
  },
});
