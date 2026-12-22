import { defineModule, RunnerScriptSchema, RunnerTaskSchema } from '@quiver/core';
import { scriptCommands } from './commands-scripts';
import { taskCommands } from './commands-tasks';
import { procCommands } from './commands-proc';
import { SCRIPTS_COLLECTION, procLifecycle } from './supervisor';
import { TASKS_COLLECTION } from './tasks';

export const runnerModule = defineModule({
  id: 'runner',
  collections: { [TASKS_COLLECTION]: RunnerTaskSchema, [SCRIPTS_COLLECTION]: RunnerScriptSchema },
  commands: [...taskCommands, ...scriptCommands, ...procCommands],
  // Lane R1 adds its own lifecycle object here, if it needs one, rather than editing this one.
  ...procLifecycle,
});
