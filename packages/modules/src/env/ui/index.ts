import { inject, untracked } from '@angular/core';
import { AppState, defineModuleUI } from '@quiver/ui';
import { FileKey } from 'lucide';
import { EnvActions } from './env-actions';
import { EnvSidebar } from './env-sidebar';
import { EnvFileTab } from './file-tab';
import { EnvSecretsActions } from './secrets-actions';
import { EnvSecretsTab } from './secrets-tab';

export const envModuleUI = defineModuleUI({
  id: 'env',
  title: 'Env files',
  icon: FileKey,
  order: 50,
  availability: 'workspace',
  sidebar: EnvSidebar,
  tabs: {
    'env.file': EnvFileTab,
    'env.secrets': EnvSecretsTab,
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
});
