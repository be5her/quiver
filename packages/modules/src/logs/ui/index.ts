import { inject, untracked } from '@angular/core';
import { LOGS_RANGES, LogsFilterSchema, type LogsConnectionSummary } from '@quiver/core';
import { AppState, DeepLinks, HostBridge, defineModuleUI, linkJson, linkTarget, linkText } from '@quiver/ui';
import { Logs } from 'lucide';
import { z } from 'zod';
import { LogsActions } from './logs-actions';
import { LOGS_DEFAULTS, LOGS_LIMITS, type LogsTabState } from './logs-format';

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
  links: () => {
    const host = inject(HostBridge);
    const links = inject(DeepLinks);
    const ranges = LOGS_RANGES.map((r) => r.id) as [string, ...string[]];
    return {
      // LogsQL only reads. The range counts back from now, so the same link shows other entries tomorrow.
      'logs.connection': linkTarget({
        item: true,
        connects: true,
        params: z.object({
          query: z.string().optional(),
          filters: linkJson(z.array(LogsFilterSchema).max(50)).optional(),
          range: z.enum(ranges).optional(),
          limit: z.enum(LOGS_LIMITS.map(String) as [string, ...string[]]).transform(Number).optional(),
        }),
        find: (id, workspaceId) => host.invoke<LogsConnectionSummary>('logs.connection.get', { id }, workspaceId),
        open: (conn, state) => links.openTab({ type: 'logs.connection', title: conn.name, held: true, data: { id: conn.id, state } }),
        ofTab: (data) => {
          const { query, filters, range, limit } = (data['state'] ?? {}) as Partial<LogsTabState>;
          const params = {
            query: query === LOGS_DEFAULTS.query ? undefined : linkText(query),
            filters: filters?.length ? JSON.stringify(filters.map(({ field, value, exclude }) => ({ field, value, ...(exclude ? { exclude } : {}) }))) : undefined,
            range: range === LOGS_DEFAULTS.range ? undefined : linkText(range),
            limit: limit === LOGS_DEFAULTS.limit ? undefined : linkText(limit),
          };
          return linkText(data['id']) ? { id: linkText(data['id']), params } : null;
        },
      }),
    };
  },
});
