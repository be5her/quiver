import { inject, untracked } from '@angular/core';
import type { DbConnectionSummary, SavedQuery } from '@quiver/core';
import { AppState, HostBridge, defineModuleUI, linkTarget, tabId } from '@quiver/ui';
import { Database } from 'lucide';
import { DbActions } from './db-actions';

export { DbActions } from './db-actions';
export { DbError } from './db-error';
export { formatDuration } from './db-format';
export { GrafanaSignIn } from './grafana-signin';
export { TeleportLogin } from './teleport-login';

export const dbModuleUI = defineModuleUI({
  id: 'db',
  title: 'Databases',
  icon: Database,
  order: 20,
  availability: 'workspace',
  sidebar: () => import('./db-sidebar').then((m) => m.DbSidebar),
  tabs: {
    'db.connection': () => import('./connection-tab').then((m) => m.ConnectionTab),
    'db.query': () => import('./query-tab').then((m) => m.QueryTab),
    'db.table': () => import('./table-tab').then((m) => m.TableTab),
    'db.redis': () => import('./redis-tab').then((m) => m.RedisTab),
    'db.history': () => import('./history-tab').then((m) => m.HistoryTab),
    'db.search': () => import('./search-tab').then((m) => m.SearchTab),
  },
  actions: () => {
    const db = inject(DbActions);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'db.connection.new', title: 'New database connection', group: 'Databases', run: () => db.openNewConnectionTab('mysql'), when: hasWorkspace },
      { id: 'db.query.new', title: 'New query', group: 'Databases', shortcut: 'Ctrl+Shift+Q', run: () => db.newQueryForFirstConnection(), when: hasWorkspace },
      { id: 'db.schema.search', title: 'Search tables and columns', group: 'Databases', keywords: ['schema', 'find', 'column', 'table'], run: () => db.openSearchTab(), when: hasWorkspace },
      { id: 'db.history.open', title: 'Query history', group: 'Databases', keywords: ['sql', 'log'], run: () => db.openHistoryTab(), when: hasWorkspace },
    ];
  },
  links: () => {
    const db = inject(DbActions);
    const host = inject(HostBridge);
    return {
      // The settings of the connection. Its Access section stays folded: it asks Grafana or Teleport what there is.
      'db.connection': linkTarget({
        item: true,
        connects: true,
        find: (id, workspaceId) => host.invoke<DbConnectionSummary>('db.connection.get', { id }, workspaceId),
        open: (conn) => db.openConnectionTab(conn, true),
        ofTab: (data) => (tabId(data)?.id.startsWith('new-') ? null : tabId(data)),
      }),
      // A saved query, by its id only: a link never carries SQL. The tab connects once the user loads or runs it.
      'db.query': linkTarget({
        item: true,
        connects: true,
        find: (id, workspaceId) => host.invoke<SavedQuery>('db.query.get', { id }, workspaceId),
        open: (query) => db.openQueryTab({ queryId: query.id, connectionId: query.connectionId, database: query.database, text: query.text, title: query.name, held: true }),
        ofTab: (data) => (typeof data['queryId'] === 'string' && data['queryId'] ? { id: data['queryId'] } : null),
      }),
    };
  },
});
