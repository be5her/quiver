import { defineCommand, redactRunnerTask, restoreMaskedRunnerTask, withSecretsDropped, type CommandContext, type CommandDefinition, type WorkspaceApi } from '@quiver/core';
import { z } from 'zod';
import { discoverTasks } from './discover';
import { RunnerTaskDraftSchema, TaskIdSchema, deleteTask, discoveredRows, getTask, listTasks, saveTask } from './tasks';

// Lane R1: saved and discovered tasks. Saved tasks are committed under `.quiver/runner/<id>.json`.

function ws(ctx: CommandContext): WorkspaceApi {
  return ctx.workspace!;
}

const taskList = defineCommand({
  id: 'runner.task.list',
  title: 'List saved tasks',
  description: 'Lists the tasks saved with the project (`.quiver/runner`), by name: command, folder (`cwd`, relative to the workspace), env, env profile, auto restart, ready pattern and port. Start one with runner.proc.start.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_input, ctx) => listTasks(ws(ctx)),
  redact: (tasks) => tasks.map(redactRunnerTask),
});

const taskDiscover = defineCommand({
  id: 'runner.task.discover',
  title: 'Discover tasks',
  description:
    'Finds the scripts the project already defines: package.json scripts (run with npm, pnpm or yarn, picked from the packageManager field or the lockfile; lifecycle scripts and pre/post hooks left out), Makefile targets, justfile recipes and docker compose services, in the workspace folder and in every workspace package (package.json `workspaces`, pnpm-workspace.yaml). Only reads files inside the workspace folder and runs nothing; a name a shell would read as something else is left out. Each has `source`, `name`, `command`, `cwd`, `file`, and `taskId` when it is saved already. Pass one to runner.task.save as `task` to save it.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_input, ctx) => discoveredRows(ws(ctx), await discoverTasks(ws(ctx))),
});

const taskGet = defineCommand({
  id: 'runner.task.get',
  title: 'Get saved task',
  description: 'Returns one saved task.',
  scope: 'workspace',
  input: z.object({ id: TaskIdSchema.describe('Id of a saved task (see runner.task.list)') }),
  handler: async ({ id }, ctx) => getTask(ws(ctx), id),
  redact: redactRunnerTask,
});

const taskSave = defineCommand({
  id: 'runner.task.save',
  title: 'Save task',
  description:
    'Creates a task (omit id) or updates one (the fields given replace the saved ones; an empty readyPattern or envProfile, or a null port, clears it). A task runs `command` through the shell in `cwd` (relative to the workspace). `readyPattern` is a case-insensitive regular expression on the output that marks it ready; `port` marks it ready once it accepts connections. `env` entries are committed with the project in plain text, like the rest of the task: put secrets in an env file and name it with `envProfile` instead. A task without a name is named after its command. A discovered task (runner.task.discover) can be passed as it is; saving the same discovered script again updates its task and keeps its name. For agents, values shown masked (••••••••) keep their stored values only while `command` (exactly as shown), `cwd`, `envProfile` and the whole `env` list (no entry added, removed, reordered or changed) are unchanged; otherwise the masks are saved as written (`secretsDropped` in the answer names the fields whose stored secret they replaced, for the user to enter again) and the user has to enter those values again.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ task: RunnerTaskDraftSchema }),
  handler: async ({ task }, ctx) => {
    // What an agent read had the values of its credential env entries masked: saving it back keeps the stored ones.
    const existing = ctx.caller === 'mcp' && task.id ? await getTask(ws(ctx), task.id).catch(() => undefined) : undefined;
    const restored = restoreMaskedRunnerTask(existing, task);
    const saved = await saveTask(ctx, restored);
    // The stored values a save that restored nothing replaced with masks, named for the agent to pass on to the user.
    return existing ? withSecretsDropped(saved, existing, restored) : saved;
  },
  redact: redactRunnerTask,
});

const taskDelete = defineCommand({
  id: 'runner.task.delete',
  title: 'Delete task',
  description:
    'Deletes a saved task. A task that is running, waiting to restart or being started is stopped too, with every process it started (its file goes first, so nothing starts it again meanwhile); `stopped` is that run.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: TaskIdSchema }),
  handler: async ({ id }, ctx) => deleteTask(ctx, id),
});

export const taskCommands: CommandDefinition[] = [taskList, taskDiscover, taskGet, taskSave, taskDelete];
