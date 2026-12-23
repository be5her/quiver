import { inject, untracked } from '@angular/core';
import { AppState, defineModuleUI } from '@quiver/ui';
import { Logs } from 'lucide';
import { LogsActions } from './logs-actions';

export const logsModuleUI = defineModuleUI({
  id: 'logs',
  title: 'Logs',
  icon: Logs,
  order: 27,
  availability: 'workspace',
  sidebar: () => import('./logs-sidebar').then((m) => m.LogsSidebar),
  tabs: {
    'logs.connection': () => import('./connection-tab').then((m) => m.LogsConnectionTab),
  },
  actions: () => {
    const logs = inject(LogsActions);
    const app = inject(AppState);
    return [{ id: 'logs.connection.new', title: 'New logs connection (Grafana or VictoriaLogs)', group: 'Logs', run: () => logs.createConnection(), when: () => untracked(app.hasWorkspace) }];
  },
});
