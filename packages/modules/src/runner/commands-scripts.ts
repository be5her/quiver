import {
  RunnerScriptIdSchema,
  defineCommand,
  redactRunnerScript,
  restoreMaskedRunnerScript,
  withSecretsDropped,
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
    'Creates a script (omit id) or updates one (the fields given replace the saved ones; an empty envProfile clears it). `language` python runs with the Python on PATH, javascript with node (import and require both work, and packages come from the project\'s node_modules), custom with `interpreter`: the program and its own arguments as a list (["deno", "run"]), which gets the script\'s file, named with `extension` when given. `args` is what the script gets, one entry per argument; no shell reads any of it. The script is committed with the project in plain text: put secrets in an env file and name it with `envProfile`. Saving runs nothing. For agents, URL credentials shown masked (••••••••) keep their stored values only while everything but the name is unchanged; otherwise the masks are saved as written (`secretsDropped` in the answer names the fields whose stored secret they replaced, for the user to enter again).',
  scope: 'workspace',
  mutating: true,
  input: z.object({ script: RunnerScriptDraftSchema }),
  handler: async ({ script }, ctx) => {
    const existing = ctx.caller === 'mcp' && script.id ? await readScript(ctx.workspace!, script.id).catch(() => undefined) : undefined;
    const restored = restoreMaskedRunnerScript(existing, script);
    const saved = await saveScript(ctx, restored);
    return existing ? withSecretsDropped(saved, existing, restored) : saved;
  },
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
