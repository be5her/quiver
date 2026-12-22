import {
  RunnerInputInputSchema,
  RunnerOutputInputSchema,
  RunnerTaskRefInputSchema,
  RunnerWaitInputSchema,
  defineCommand,
  scrubText,
  secretMatcher,
  type CommandContext,
  type RunnerOutputLine,
  type CommandDefinition,
  type WorkspaceApi,
} from '@quiver/core';
import { z } from 'zod';
import { agentSecretValues } from '../api/env';
import { listProcs, readOutput, restartTask, runAgentSecrets, startTask, stopTask, waitFor, writeInput } from './supervisor';

// Lane R2: the process supervisor's commands. Processes and their output live in memory on this machine.

function ws(ctx: CommandContext): WorkspaceApi {
  return ctx.workspace!;
}

/**
 * Output lines as an agent reads them: the values of the credential-named variables the run was started with, and the
 * credentials of every URL (the command line Quiver echoes as `$ <command>` among them), masked. Only what an agent
 * reads: the output itself, which the user's terminal shows and ready patterns look at, stays as printed.
 */
function linesForAgent(lines: RunnerOutputLine[], values: string[]): RunnerOutputLine[] {
  const matcher = secretMatcher(values);
  return lines.map((line) => {
    const text = scrubText(line.text, matcher);
    return text === line.text ? line : { ...line, text };
  });
}

/** What an agent's reads of a run are scrubbed with: the run's credential-named variables and every secret variable of the workspace. */
async function agentValues(ctx: CommandContext, taskId: string, runId?: string): Promise<string[]> {
  return [...runAgentSecrets(ws(ctx), taskId, runId), ...(await agentSecretValues(ws(ctx), ctx.host).catch(() => [] as string[]))];
}

/**
 * A line's text as an agent reads it, for `runner.proc.wait`: the agent's pattern is matched against this, never the
 * raw line, or matched / timed out would let it binary-search a printed secret. The run's own variables are read at
 * each line (they are known once the process starts, which may be after the wait began).
 */
function agentLineScrub(ctx: CommandContext, taskId: string, workspaceValues: string[]): (text: string) => string {
  let seen: string[] | undefined;
  let matcher = secretMatcher(workspaceValues);
  return (text) => {
    const own = runAgentSecrets(ws(ctx), taskId);
    if (own !== seen) {
      seen = own;
      matcher = secretMatcher([...own, ...workspaceValues]);
    }
    return scrubText(text, matcher);
  };
}

const procList = defineCommand({
  id: 'runner.proc.list',
  title: 'List running tasks',
  description:
    'Lists the latest run of every task and script (`taskId` is then `script:<id>`) started since the workspace opened: `state` (starting, ready, running, stopping, exited, crashed), `pid`, `uptimeMs` while it runs, `port`, `restarts` (automatic restarts of this run) and `restartAt` when a crashed task with auto restart is waiting to start again. A task with a ready pattern or a port stays `starting` until the pattern prints or the port accepts connections; one without either is `running`, and so is a script. `stopped` marks a run that exited because it was asked to.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_input, ctx) => listProcs(ws(ctx)),
});

const procStart = defineCommand({
  id: 'runner.proc.start',
  title: 'Start task',
  description:
    'Starts a saved task through the shell in its folder, or a script (`script:<id>`) with its interpreter, as a new run with its own output. A task already running (or waiting to restart) is left alone and its run returned. Returns at once; use runner.proc.wait to wait until it is ready.',
  scope: 'workspace',
  mutating: true,
  input: RunnerTaskRefInputSchema,
  handler: async ({ taskId }, ctx) => startTask(ws(ctx), ctx.host, taskId),
});

const procStop = defineCommand({
  id: 'runner.proc.stop',
  title: 'Stop task',
  description: 'Stops the task and every process it started, waits until they exited and returns the run; null when the task has not run. A pending automatic restart is cancelled.',
  scope: 'workspace',
  mutating: true,
  input: RunnerTaskRefInputSchema,
  handler: async ({ taskId }, ctx) => stopTask(ws(ctx), taskId),
});

const procRestart = defineCommand({
  id: 'runner.proc.restart',
  title: 'Restart task',
  description: 'Stops the task (if it runs) and starts it again as a new run, with the saved task as it is now.',
  scope: 'workspace',
  mutating: true,
  input: RunnerTaskRefInputSchema,
  handler: async ({ taskId }, ctx) => restartTask(ws(ctx), ctx.host, taskId),
});

const procOutput = defineCommand({
  id: 'runner.proc.output',
  title: 'Read task output',
  description:
    'Reads the output of the latest run of a task (or the run `runId`; the last five runs are kept), oldest first, from the cursor `after` (0 for the start). Pass the answer\'s `next` as `after` to read on. Each run keeps its last 5000 lines; `dropped` counts lines that fell out before they were read. `stream` is stdout, stderr or system (Quiver\'s own notes: the command, exits, restarts).',
  scope: 'workspace',
  input: RunnerOutputInputSchema,
  handler: async ({ taskId, ...opts }, ctx) => readOutput(ws(ctx), taskId, opts),
  redact: async (chunk, { taskId }, ctx) => ({ ...chunk, lines: linesForAgent(chunk.lines, await agentValues(ctx, taskId, chunk.runId)) }),
});

const procWait = defineCommand({
  id: 'runner.proc.wait',
  title: 'Wait for task',
  description:
    'Waits until the task\'s current run is ready (its ready pattern printed or its port opened; a task with neither counts once started), or, with `pattern`, until a line of the run matches that regular expression (case-insensitive; lines printed before the call count). Answers `matched`, `timedOut`, the matching `line` and the run. Ends early with `matched: false` when the run exits without a restart pending, so a pattern the output never has waits for a script to end.',
  scope: 'workspace',
  input: RunnerWaitInputSchema,
  // The user's pattern is matched against the line as printed; an agent's against the line as it reads it (scrubbed),
  // and the line returned is scrubbed.
  handler: async ({ taskId, ...opts }, ctx) =>
    waitFor(ws(ctx), taskId, { ...opts, scrub: ctx.caller === 'mcp' ? agentLineScrub(ctx, taskId, await agentSecretValues(ws(ctx), ctx.host).catch(() => [])) : undefined }),
  redact: async (result, { taskId }, ctx) => (result.line ? { ...result, line: linesForAgent([result.line], await agentValues(ctx, taskId, result.proc?.runId))[0] } : result),
});

const procInput = defineCommand({
  id: 'runner.proc.input',
  title: 'Send input to task',
  description: 'Writes text to the stdin of the task\'s running process, as given: end it with "\\n" to send a line.',
  scope: 'workspace',
  mutating: true,
  input: RunnerInputInputSchema,
  handler: async ({ taskId, text }, ctx) => writeInput(ws(ctx), taskId, text),
});

export const procCommands: CommandDefinition[] = [procList, procStart, procStop, procRestart, procOutput, procWait, procInput];
