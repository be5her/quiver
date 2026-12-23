import { inject, untracked } from '@angular/core';
import { AppState, defineModuleUI } from '@quiver/ui';
import { Radio } from 'lucide';
import { RealtimeActions } from './realtime-actions';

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
});
