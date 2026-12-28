import { inject, untracked } from '@angular/core';
import { isUnsavedRequestId, type ApiCollection, type ApiRequest, type Environment } from '@quiver/core';
import { AppState, HostBridge, defineModuleUI, linkTarget, tabId } from '@quiver/ui';
import { Globe } from 'lucide';
import { ApiActions } from './api-actions';

export { ApiActions } from './api-actions';
export { ApiVariables } from './api-variables';
export { AuthEditor } from './auth-editor';
export { HeaderTable } from './header-table';

export const apiModuleUI = defineModuleUI({
  id: 'api',
  title: 'API client',
  icon: Globe,
  order: 10,
  availability: 'workspace',
  sidebar: () => import('./api-sidebar').then((m) => m.ApiSidebar),
  tabs: {
    'api.request': () => import('./request-tab').then((m) => m.RequestTab),
    'api.environment': () => import('./environment-tab').then((m) => m.EnvironmentTab),
    'api.collection': () => import('./collection-tab').then((m) => m.CollectionTab),
    'api.graphql.schema': () => import('./schema-tab').then((m) => m.SchemaTab),
    'api.history': () => import('./history-tab').then((m) => m.HistoryTab),
    'api.cookies': () => import('./cookie-jar-tab').then((m) => m.CookieJarTab),
    'api.run': () => import('./run-tab').then((m) => m.RunTab),
    'api.diff': () => import('./diff-tab').then((m) => m.DiffTab),
    'api.certificates': () => import('./certificates-tab').then((m) => m.CertificatesTab),
  },
  actions: () => {
    const api = inject(ApiActions);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'api.request.new', title: 'New API request', group: 'API', shortcut: 'Ctrl+N', run: () => api.createRequest(), when: hasWorkspace },
      { id: 'api.request.quick', title: 'Quick request (send without saving)', group: 'API', shortcut: 'Ctrl+Shift+N', run: () => api.openQuickRequest(), when: hasWorkspace },
      { id: 'api.request.newGraphql', title: 'New GraphQL request', group: 'API', run: () => api.createGraphqlRequest(), when: hasWorkspace },
      { id: 'api.import.curl', title: 'Import request from curl', group: 'API', run: () => api.importCurl(), when: hasWorkspace },
      { id: 'api.import.openapi', title: 'Import from OpenAPI', group: 'API', run: () => api.importFile('openapi'), when: hasWorkspace },
      { id: 'api.import.postman', title: 'Import from Postman', group: 'API', run: () => api.importFile('postman'), when: hasWorkspace },
      { id: 'api.import.insomnia', title: 'Import from Insomnia', group: 'API', run: () => api.importFile('insomnia'), when: hasWorkspace },
      { id: 'api.import.har', title: 'Import from HAR', group: 'API', run: () => api.importFile('har'), when: hasWorkspace },
      { id: 'api.import.paste', title: 'Import a pasted OpenAPI, Postman, Insomnia or HAR file', group: 'API', run: () => api.importPasted(), when: hasWorkspace },
      { id: 'api.environment.new', title: 'New environment', group: 'API', run: () => api.createEnvironment(), when: hasWorkspace },
      { id: 'api.history.show', title: 'Show request history', group: 'API', run: () => api.openHistoryTab(), when: hasWorkspace },
      { id: 'api.cookies.show', title: 'Show cookie jar', group: 'API', run: () => api.openCookieJar(), when: hasWorkspace },
      { id: 'api.certificates.show', title: 'Client certificates', group: 'API', run: () => api.openCertificates(), when: hasWorkspace },
    ];
  },
  links: () => {
    const api = inject(ApiActions);
    const host = inject(HostBridge);
    return {
      'api.request': linkTarget({
        item: true,
        find: (id, workspaceId) => host.invoke<ApiRequest>('api.request.get', { id }, workspaceId),
        open: (request) => api.openRequestTab(request),
        // A quick request and one opened from the history are nowhere but in their tab.
        ofTab: (data) => (isUnsavedRequestId(tabId(data)?.id) ? null : tabId(data)),
      }),
      'api.collection': linkTarget({ item: true, find: (id, workspaceId) => host.invoke<ApiCollection>('api.collection.get', { id }, workspaceId), open: (collection) => api.openCollectionTab(collection), ofTab: tabId }),
      'api.environment': linkTarget({ item: true, find: (id, workspaceId) => host.invoke<Environment>('api.environment.get', { id }, workspaceId), open: (env) => api.openEnvironmentTab(env), ofTab: tabId }),
    };
  },
});
