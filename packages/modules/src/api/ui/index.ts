import { inject, untracked } from '@angular/core';
import { HttpMethodSchema, LINK_METHODS, QuiverError, isUnsavedRequestId, linkUrlProblem, newQuickRequest, type ApiCollection, type ApiRequest, type Environment } from '@quiver/core';
import { AppState, DeepLinks, HostBridge, defineModuleUI, linkTarget, linkText, tabId, type LinkParams, type LinkView } from '@quiver/ui';
import { Globe } from 'lucide';
import { z } from 'zod';
import { ApiActions } from './api-actions';
import { REQUEST_SECTIONS, SCHEMA_VIEWS } from './api-views';
import { STATUS_FILTERS } from './history-filters';
import { unsavedRequestLink } from './request-link';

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
    const links = inject(DeepLinks);
    const request = (id: string, workspaceId: string) => host.invoke<ApiRequest>('api.request.get', { id }, workspaceId);
    const collection = (id: string, workspaceId: string) => host.invoke<ApiCollection>('api.collection.get', { id }, workspaceId);
    return {
      // A saved request, whatever its method, or the address of one that is not saved and only reads. Neither is sent.
      'api.request': linkTarget({
        item: 'optional',
        params: z.object({
          section: z.enum(REQUEST_SECTIONS).optional(),
          url: z
            .string()
            .superRefine((url, ctx) => {
              const problem = linkUrlProblem(url);
              if (problem) ctx.addIssue({ code: 'custom', message: `it ${problem}` });
            })
            .optional(),
          method: z.enum(LINK_METHODS, 'a link only carries a GET or HEAD request, which reads').optional(),
        }),
        find: async (id, workspaceId, { url, method }): Promise<ApiRequest> => {
          if (id) return request(id, workspaceId);
          if (!url) throw new QuiverError('INVALID_INPUT', 'It names no request and no address');
          return newQuickRequest({ method: method ?? 'GET', url });
        },
        open: (found, { section }) => {
          if (isUnsavedRequestId(found.id)) links.openTab({ type: 'api.request', title: found.name, data: { id: found.id, draft: found } });
          else if (section) api.openRequestSection(found, section);
          else api.openRequestTab(found);
        },
        // A quick request and one opened from the history are nowhere but in their tab, so the link carries what they are.
        ofTab: (data) => (isUnsavedRequestId(tabId(data)?.id) ? { params: draftLink(data['draft'] as ApiRequest | undefined) } : tabId(data)),
      }),
      'api.collection': linkTarget({ item: true, find: collection, open: (found) => api.openCollectionTab(found), ofTab: tabId }),
      'api.environment': linkTarget({ item: true, find: (id, workspaceId) => host.invoke<Environment>('api.environment.get', { id }, workspaceId), open: (env) => api.openEnvironmentTab(env), ofTab: tabId }),
      // The schema kept from the last time it was fetched; only Refresh asks the server.
      'api.graphql.schema': linkTarget({
        item: true,
        params: z.object({ view: z.enum(SCHEMA_VIEWS).optional(), type: z.string().optional(), search: z.string().optional() }),
        find: request,
        // The text of the schema shows without a type or a search.
        open: (found, { view, type, search }) => links.openTab({ type: 'api.graphql.schema', title: `Schema: ${found.name}`, data: { id: found.id, ...(view === 'sdl' ? { view } : { type, search }) } }),
        ofTab: (data) => tabId(data) && { id: linkText(data['id']), params: { view: linkText(data['view']), type: linkText(data['type']), search: linkText(data['search']) } },
      }),
      'api.history': linkTarget({
        item: false,
        params: z.object({ search: z.string().optional(), method: HttpMethodSchema.optional(), status: z.enum(STATUS_FILTERS.map((s) => s.value)).optional() }),
        open: (_item, { search, method, status }) => links.openTab({ type: 'api.history', title: 'Request history', data: { key: 'history', search, method, status: status === 'all' ? undefined : status } }),
        ofTab: (data) => ({ params: { search: linkText(data['search']), method: linkText(data['method']), status: linkText(data['status']) } }),
      }),
      'api.cookies': linkTarget({
        item: false,
        params: z.object({ filter: z.string().optional() }),
        open: (_item, { filter }) => links.openTab({ type: 'api.cookies', title: 'Cookie jar', data: { key: 'cookies', filter } }),
        ofTab: (data) => ({ params: { filter: linkText(data['filter']) } }),
      }),
      'api.certificates': linkTarget({ item: false, open: () => api.openCertificates(), ofTab: () => ({}) }),
      // The last run on this machine; a link never starts one.
      'api.run': linkTarget({
        item: true,
        find: collection,
        open: (found) => api.openRunTab(found),
        ofTab: ({ collectionId }) => tabId({ id: collectionId }),
      }),
      'api.diff': linkTarget({
        item: true,
        find: request,
        open: (found) => links.openTab({ type: 'api.diff', title: `Compare: ${found.name}`, data: { key: found.id, requestId: found.id } }),
        ofTab: ({ requestId }) => tabId({ id: requestId }),
      }),
    };
  },
});

function draftLink(draft: ApiRequest | undefined): LinkParams {
  const link: LinkView = draft ? unsavedRequestLink(draft) : {};
  return 'cannot' in link ? {} : link;
}
