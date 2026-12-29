import { inject, untracked } from '@angular/core';
import { MetabaseTableFilterSchema, QuiverError, linkQueryProblem, newId, writeLinkValues, type MetabaseConnectionSummary } from '@quiver/core';
import { AppState, DeepLinks, HostBridge, LinkNumberSchema, LinkValuesSchema, defineModuleUI, linkJson, linkTarget, linkText, tabId } from '@quiver/ui';
import { ChartColumnBig } from 'lucide';
import { z } from 'zod';
import { MetabaseActions } from './metabase-actions';
import { TABLE_LIMIT, type TableTabState } from './metabase-format';

export const metabaseModuleUI = defineModuleUI({
  id: 'metabase',
  title: 'Metabase',
  icon: ChartColumnBig,
  order: 28,
  availability: 'workspace',
  sidebar: () => import('./metabase-sidebar').then((m) => m.MetabaseSidebar),
  tabs: {
    'metabase.connection': () => import('./connection-tab').then((m) => m.MetabaseConnectionTab),
    'metabase.question': () => import('./question-tab').then((m) => m.MetabaseQuestionTab),
    'metabase.query': () => import('./query-tab').then((m) => m.MetabaseQueryTab),
    'metabase.table': () => import('./table-tab').then((m) => m.MetabaseTableTab),
  },
  actions: () => {
    const metabase = inject(MetabaseActions);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'metabase.connection.new', title: 'New Metabase connection', group: 'Metabase', run: () => metabase.createConnection(), when: hasWorkspace },
      { id: 'metabase.query.new', title: 'New Metabase native query', group: 'Metabase', keywords: ['sql'], run: () => metabase.newQueryForFirstConnection(), when: hasWorkspace },
    ];
  },
  // Every one names its connection as the item. Metabase is asked nothing until the user loads the tab.
  links: () => {
    const host = inject(HostBridge);
    const links = inject(DeepLinks);
    const find = (id: string, workspaceId: string) => host.invoke<MetabaseConnectionSummary>('metabase.connection.get', { id }, workspaceId);
    return {
      'metabase.connection': linkTarget({ item: true, connects: true, find, open: (conn) => links.openTab({ type: 'metabase.connection', title: conn.name, held: true, data: { id: conn.id } }), ofTab: tabId }),
      // A saved question with the values of its parameters; Load runs it.
      'metabase.question': linkTarget({
        item: true,
        connects: true,
        params: z.object({ question: LinkNumberSchema, values: LinkValuesSchema.optional() }),
        find,
        open: (conn, { question, values }) =>
          links.openTab({ type: 'metabase.question', title: `Question ${question}`, held: true, data: { id: `${conn.id}:${question}`, connectionId: conn.id, cardId: question, given: Object.keys(values ?? {}), state: { parameters: values ?? {} } } }),
        ofTab: (data) => {
          const values = (data['state'] as { parameters?: Record<string, string> } | undefined)?.parameters;
          return linkText(data['connectionId']) ? { id: linkText(data['connectionId']), params: { question: linkText(data['cardId']), values: values && writeLinkValues(values) } } : null;
        },
      }),
      'metabase.table': linkTarget({
        item: true,
        connects: true,
        params: z.object({
          database: LinkNumberSchema,
          table: LinkNumberSchema,
          filters: linkJson(z.array(MetabaseTableFilterSchema).max(50)).optional(),
          sort: LinkNumberSchema.optional(),
          order: z.enum(['asc', 'desc']).optional(),
          page: LinkNumberSchema.optional(),
          limit: LinkNumberSchema.refine((n) => n <= 2000, 'it is more than 2000').optional(),
        }),
        find,
        open: (conn, { database, table, filters, sort, order, page, limit }) => {
          const state = { filters, orderBy: sort ? { fieldId: sort, direction: order ?? 'asc' } : undefined, page, limit };
          links.openTab({ type: 'metabase.table', title: `Table ${table}`, held: true, data: { id: `${conn.id}:${table}`, connectionId: conn.id, databaseId: database, tableId: table, name: `Table ${table}`, state } });
        },
        ofTab: (data) => {
          const { filters, orderBy, page, limit } = (data['state'] ?? {}) as Partial<TableTabState>;
          const params = {
            database: linkText(data['databaseId']),
            table: linkText(data['tableId']),
            filters: filters?.length ? JSON.stringify(filters) : undefined,
            sort: linkText(orderBy?.fieldId),
            order: orderBy?.direction === 'desc' ? 'desc' : undefined,
            page: page === 1 ? undefined : linkText(page),
            limit: limit === TABLE_LIMIT ? undefined : linkText(limit),
          };
          return linkText(data['connectionId']) ? { id: linkText(data['connectionId']), params } : null;
        },
      }),
      // Native SQL that only reads; it runs when the user presses Run.
      'metabase.query': linkTarget({
        item: true,
        connects: true,
        params: z.object({ database: LinkNumberSchema.optional(), sql: z.string().min(1) }),
        lines: ['sql'],
        find: async (id, workspaceId, { sql }) => {
          const conn = await find(id, workspaceId);
          // Metabase says which engine it is only once it is asked, so the query has to be a read for every one.
          const problem = linkQueryProblem('any', sql);
          if (problem) throw new QuiverError('INVALID_INPUT', `The query of this link ${problem}.`);
          return conn;
        },
        open: (conn, { database, sql }) => links.openTab({ type: 'metabase.query', title: 'Metabase query', held: true, data: { id: newId(), connectionId: conn.id, databaseId: database ?? null, sql } }),
        ofTab: (data) => {
          const sql = linkText(data['sql'])?.trim();
          return sql && linkText(data['connectionId']) ? { id: linkText(data['connectionId']), params: { database: linkText(data['databaseId']), sql } } : null;
        },
      }),
    };
  },
});
