import { inject, untracked } from '@angular/core';
import { QuiverError, findVariableSpans, newId, linkFilterProblem, linkQueryProblem, type DbConnectionSummary, type SavedQuery } from '@quiver/core';
import { AppState, DeepLinks, HostBridge, LinkItemIdSchema, defineModuleUI, linkTarget, linkText, tabId } from '@quiver/ui';
import { Database } from 'lucide';
import { z } from 'zod';
import { DbActions } from './db-actions';
import { HISTORY_OUTCOMES, TABLE_VIEWS, firstLine, redisPatternLink } from './db-format';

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
    const links = inject(DeepLinks);
    const connection = (id: string, workspaceId: string) => host.invoke<DbConnectionSummary>('db.connection.get', { id }, workspaceId);
    const refuse = (what: string, problem: string | null) => {
      if (problem) throw new QuiverError('INVALID_INPUT', `${what} ${problem}.`);
    };
    return {
      // The settings of the connection. Its Access section stays folded: it asks Grafana or Teleport what there is.
      'db.connection': linkTarget({
        item: true,
        connects: true,
        find: connection,
        open: (conn) => db.openConnectionTab(conn, true),
        ofTab: (data) => (tabId(data)?.id.startsWith('new-') ? null : tabId(data)),
      }),
      // A saved query by its id, or a text on a connection, which may only read. It connects once the user loads or runs it.
      'db.query': linkTarget({
        item: 'optional',
        connects: true,
        params: z.object({ connection: LinkItemIdSchema.optional(), database: z.string().optional(), sql: z.string().optional() }),
        lines: ['sql'],
        find: async (id, workspaceId, { connection: connectionId, sql }) => {
          if (id) return { id, saved: await host.invoke<SavedQuery>('db.query.get', { id }, workspaceId), schemas: true };
          if (!connectionId || !sql) throw new QuiverError('INVALID_INPUT', 'The link names neither a saved query nor a query and its connection.');
          const { kind } = await connection(connectionId, workspaceId);
          refuse('The query of this link', linkQueryProblem(kind, sql));
          return { id: '', saved: null, schemas: kind === 'mysql' || kind === 'postgres' };
        },
        // SQLite and Redis have no database to pick, so one in the link would neither show nor count.
        open: ({ saved: query, schemas }, { connection: connectionId, database, sql }) => {
          if (query) db.openQueryTab({ queryId: query.id, connectionId: query.connectionId, database: query.database, text: query.text, title: query.name, held: true });
          else links.openTab({ type: 'db.query', title: firstLine(sql ?? '', 32), held: true, data: { id: newId(), connectionId, database: (schemas && database) || null, text: sql } });
        },
        ofTab: (data) => {
          if (linkText(data['queryId'])) return { id: linkText(data['queryId']) };
          const sql = linkText(data['text'])?.trim();
          return sql && linkText(data['connectionId']) ? { params: { connection: linkText(data['connectionId']), database: linkText(data['database']), sql } } : null;
        },
      }),
      // A table's rows, filtered and sorted, or its structure. The filter may only read, as an agent's.
      'db.table': linkTarget({
        item: true,
        connects: true,
        params: z.object({
          table: z.string().min(1),
          database: z.string().optional(),
          where: z.string().optional(),
          sort: z.string().optional(),
          order: z.enum(['asc', 'desc']).optional(),
          view: z.enum(TABLE_VIEWS).optional(),
        }),
        find: async (id, workspaceId, { table, database, where }) => {
          const conn = await connection(id, workspaceId);
          // They go into the text of a query with the Query button, where they would be filled in.
          if (findVariableSpans(`${database ?? ''} ${table}`).length) throw new QuiverError('INVALID_INPUT', 'The table of this link holds {{variables}}, which a link cannot carry.');
          if (conn.kind === 'redis') throw new QuiverError('INVALID_INPUT', `${conn.name} is a Redis connection, which has no tables.`);
          if (where) refuse('The filter of this link', linkFilterProblem(conn.kind, where));
          return conn;
        },
        // The structure shows without a filter or an order, so they are not kept for a look at the rows later.
        open: (conn, { table, database, view, ...rows }) =>
          links.openTab({ type: 'db.table', title: table, held: true, data: { ...db.tableData(conn.id, table, database ?? null), view, ...(view === 'structure' ? {} : rows) } }),
        ofTab: (data) => {
          const params = { database: linkText(data['database']), table: linkText(data['table']) };
          if (!linkText(data['connectionId']) || !params.table) return null;
          if (data['view'] === 'structure') return { id: linkText(data['connectionId']), params: { ...params, view: 'structure' } };
          const sort = linkText(data['sort']);
          return { id: linkText(data['connectionId']), params: { ...params, where: linkText(data['where'])?.trim(), sort, order: sort && data['order'] === 'desc' ? 'desc' : undefined } };
        },
      }),
      // The keys of a Redis connection that match a pattern, and one of them.
      'db.redis': linkTarget({
        item: true,
        connects: true,
        params: z.object({ pattern: z.string().optional(), key: z.string().optional() }),
        find: async (id, workspaceId) => {
          const conn = await connection(id, workspaceId);
          if (conn.kind !== 'redis') throw new QuiverError('INVALID_INPUT', `${conn.name} is not a Redis connection.`);
          return conn;
        },
        open: (conn, { pattern, key }) => links.openTab({ type: 'db.redis', title: `${conn.name} keys`, held: true, data: { id: conn.id, connectionId: conn.id, pattern, key } }),
        ofTab: (data) => (linkText(data['connectionId']) ? { id: linkText(data['connectionId']), params: { pattern: redisPatternLink(linkText(data['pattern'])), key: linkText(data['key']) } } : null),
      }),
      // Asks every SQL connection of the project, so it waits too.
      'db.search': linkTarget({
        item: false,
        connects: true,
        params: z.object({ query: z.string().optional() }),
        open: (_item, { query }) => links.openTab({ type: 'db.search', title: 'Schema search', held: Boolean(query), data: { id: 'search', query } }),
        ofTab: (data) => ({ params: { query: linkText(data['query']) } }),
      }),
      // What ran on this machine; nothing is asked of a database.
      'db.history': linkTarget({
        item: false,
        connects: true,
        params: z.object({ search: z.string().optional(), connection: LinkItemIdSchema.optional(), outcome: z.enum(HISTORY_OUTCOMES).optional() }),
        find: async (_id, workspaceId, { connection: id }) => {
          if (id) await connection(id, workspaceId);
          return { id: '' };
        },
        open: (_item, shown) => links.openTab({ type: 'db.history', title: 'Query history', data: { id: 'history', ...shown } }),
        ofTab: (data) => ({ params: { search: linkText(data['search']), connection: linkText(data['connection']), outcome: linkText(data['outcome']) } }),
      }),
    };
  },
});
