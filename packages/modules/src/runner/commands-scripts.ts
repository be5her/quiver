import {
  RunnerScriptIdSchema,
  defineCommand,
  redactRunnerScript,
  type CommandDefinition,
  type RunnerScriptRow,
} from '@quiver/core';
import { z } from 'zod';
import { RunnerScriptDraftSchema, deleteScript, listScripts, saveScript } from './scripts';
import { readScript } from './supervisor';

// Saved scripts. They run through `runner.proc.*` as `script:<id>`, like tasks.

const scriptList = defineCommand({
  id: 'runner.script.list',
  title: 'List saved scripts',
  description:
    'Lists the scripts saved with the project (`.quiver/runner-scripts`), by name, without their code: language (python, javascript, custom), args, folder (`cwd`, relative to the workspace), env profile, and for custom the interpreter command. Read one with runner.script.get. Run one with runner.proc.start and the taskId `script:<id>`, which the other runner.proc commands take too.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_input, ctx): Promise<RunnerScriptRow[]> => (await listScripts(ctx.workspace!)).map(({ code: _code, ...row }) => row),
  redact: (rows) => rows.map(redactRunnerScript),
});

const scriptGet = defineCommand({
  id: 'runner.script.get',
  title: 'Get saved script',
  description: 'Returns one saved script with its code.',
  scope: 'workspace',
  input: z.object({ id: RunnerScriptIdSchema.describe('Id of a saved script (see runner.script.list)') }),
  handler: async ({ id }, ctx) => readScript(ctx.workspace!, id),
  redact: redactRunnerScript,
});

const scriptSave = defineCommand({
  id: 'runner.script.save',
  title: 'Save script',
  description:
    'Creates a script (omit id) or updates one (the fields given replace the saved ones; an empty envProfile clears it). `language` python runs with the Python on PATH, javascript with node (import and require both work, and packages come from the project\'s node_modules), custom with `interpreter`: the program and its own arguments as a list (["deno", "run"]), which gets the script\'s file, named with `extension` when given. `args` is what the script gets, one entry per argument; no shell reads any of it. The script is committed with the project in plain text: put secrets in an env file and name it with `envProfile`. Saving runs nothing. For agents: send only the fields to change. A field sent back exactly as it was read keeps its stored value, URL credentials shown masked (••••••••) included; a changed `code`, `args` or `interpreter` that holds such a mask is refused, so a credential is never replaced by one. Changing only some fields of a script the user has not confirmed on this machine leaves it unconfirmed (see runner.proc.start).',
  scope: 'workspace',
  mutating: true,
  input: z.object({ script: RunnerScriptDraftSchema }),
  handler: async ({ script }, ctx) => saveScript(ctx, script),
  redact: redactRunnerScript,
});

const scriptDelete = defineCommand({
  id: 'runner.script.delete',
  title: 'Delete script',
  description: 'Deletes a saved script. One that is running is stopped too, with every process it started; `stopped` is that run.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ id: RunnerScriptIdSchema }),
  handler: async ({ id }, ctx) => deleteScript(ctx, id),
});

export const scriptCommands: CommandDefinition[] = [scriptList, scriptGet, scriptSave, scriptDelete];
