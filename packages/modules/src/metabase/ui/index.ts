import { inject, untracked } from '@angular/core';
import { AppState, defineModuleUI } from '@quiver/ui';
import { ChartColumnBig } from 'lucide';
import { MetabaseActions } from './metabase-actions';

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
});
