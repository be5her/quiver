import { inject, untracked } from '@angular/core';
import { QuiverError, type EnvFileSummary, type EnvSecretSet } from '@quiver/core';
import { AppState, HostBridge, defineModuleUI, linkTarget, linkText, tabId } from '@quiver/ui';
import { FileKey } from 'lucide';
import { z } from 'zod';
import { EnvActions, FILE_VIEWS } from './env-actions';
import { EnvSecretsActions } from './secrets-actions';

export const envModuleUI = defineModuleUI({
  id: 'env',
  title: 'Env files',
  icon: FileKey,
  order: 50,
  availability: 'workspace',
  sidebar: () => import('./env-sidebar').then((m) => m.EnvSidebar),
  tabs: {
    'env.file': () => import('./file-tab').then((m) => m.EnvFileTab),
    'env.secrets': () => import('./secrets-tab').then((m) => m.EnvSecretsTab),
  },
  actions: () => {
    const env = inject(EnvActions);
    const secrets = inject(EnvSecretsActions);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'env.file.new', title: 'New env file', group: 'Env files', run: () => env.createEnvFile(), when: hasWorkspace },
      { id: 'env.environment.export', title: 'Export environment to an env file', group: 'Env files', run: () => env.exportEnvironment(), when: hasWorkspace },
      { id: 'env.secrets.new', title: 'New secret set', group: 'Env files', run: () => secrets.createSet(), when: hasWorkspace },
    ];
  },
  links: () => {
    const env = inject(EnvActions);
    const secrets = inject(EnvSecretsActions);
    const host = inject(HostBridge);
    return {
      // Only a file the sidebar lists, never another one of the disk. Its secrets stay masked until the user shows them.
      'env.file': linkTarget({
        item: false,
        params: z.object({ path: z.string().min(1), view: z.enum(FILE_VIEWS).optional() }),
        find: async (_id, workspaceId, { path }) => {
          const file = (await host.invoke<EnvFileSummary[]>('env.file.list', {}, workspaceId)).find((f) => f.path === path);
          if (!file) throw new QuiverError('NOT_FOUND', `This project has no env file ${path}`);
          return { id: file.path, name: file.name };
        },
        open: ({ id, name }, { view }) => env.openFileTab({ path: id, name }, view),
        ofTab: ({ path }) => (linkText(path) ? { params: { path: linkText(path) } } : null),
      }),
      'env.secrets': linkTarget({ item: true, find: (id, workspaceId) => host.invoke<EnvSecretSet>('env.secrets.get', { id }, workspaceId), open: (set) => secrets.openSet(set), ofTab: tabId }),
    };
  },
});
