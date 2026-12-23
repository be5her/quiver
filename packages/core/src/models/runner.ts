import { z } from 'zod';
import { KeyValueSchema } from './api';

// Process runner contract. Saved tasks are committed under `.quiver/runner/<id>.json` and scripts under
// `.quiver/runner-scripts/<id>.json`; running processes and their output live only in memory on this machine.

/** A command line saved with the project, run in the workspace folder (or `cwd` relative to it) through the shell. */
export const RunnerTaskSchema = z.object({
  id: z.string(),
  name: z.string().default('Task'),
  command: z.string().default(''),
  /** Relative to the workspace folder; empty is the folder itself. */
  cwd: z.string().default(''),
  env: z.array(KeyValueSchema).default([]),
  /** An env file profile whose values are added to the environment. */
  envProfile: z.string().optional(),
  autoRestart: z.boolean().default(false),
  /** A regular expression on the output that marks the process as ready. */
  readyPattern: z.string().optional(),
  /** A port that marks the process as ready once it accepts connections, and is shown as a link. */
  port: z.number().int().min(1).max(65535).optional(),
  /** Where it came from when it was saved from a discovered script. */
  source: z.enum(['saved', 'npm', 'make', 'just', 'compose']).default('saved'),
});
export type RunnerTask = z.infer<typeof RunnerTaskSchema>;

export const RunnerScriptLanguageSchema = z.enum(['python', 'javascript', 'custom']);
export type RunnerScriptLanguage = z.infer<typeof RunnerScriptLanguageSchema>;

/**
 * A script's id: it names its file (`.quiver/runner-scripts/<id>.json`) and the folder it runs from
 * (`.quiver/local/scripts/<id>/`), so it has no dots at all (`..` would be the folder above).
 */
export const RunnerScriptIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/, 'A script id has only letters, digits, dashes and underscores');

/** A small program written in Quiver and saved with the project, run by its language's interpreter. */
export const RunnerScriptSchema = z.object({
  id: RunnerScriptIdSchema,
  name: z.string().default('Script'),
  language: RunnerScriptLanguageSchema.default('javascript'),
  code: z.string().default(''),
  /** What the script gets as its arguments, one entry each; no shell reads them. */
  args: z.array(z.string()).default([]),
  /** Where it runs, relative to the workspace folder; empty is the folder itself. */
  cwd: z.string().default(''),
  /** An env file profile whose values are added to the environment. */
  envProfile: z.string().optional(),
  /** Custom only: the program that runs the script, then its own arguments; the script's file comes after them. */
  interpreter: z.array(z.string()).default([]),
  /** Custom only: the extension of the file the interpreter gets, for one that asks for its own (`ps1`). */
  extension: z.string().regex(/^[A-Za-z0-9]{0,16}$/, 'A file extension has only letters and digits').default(''),
});
export type RunnerScript = z.infer<typeof RunnerScriptSchema>;

/** A row of `runner.script.list`: the script without its code. */
export type RunnerScriptRow = Omit<RunnerScript, 'code'>;

const SCRIPT_REF = 'script:';

/** What the `runner.proc.*` commands call a script's runs (their `taskId`): no task id has a colon. */
export function scriptRef(id: string): string {
  return SCRIPT_REF + id;
}

/** The script a `taskId` of `runner.proc.*` names, or null when it names a task. */
export function scriptIdOf(taskId: string): string | null {
  return taskId.startsWith(SCRIPT_REF) ? taskId.slice(SCRIPT_REF.length) : null;
}

const SCRIPT_TEMPLATES: Record<RunnerScriptLanguage, string> = {
  python: 'import sys\n\nprint("Hello from Quiver", sys.argv[1:])\n',
  javascript: "import { argv } from 'node:process';\n\nconsole.log('Hello from Quiver', argv.slice(2));\n",
  custom: 'echo "Hello from Quiver"\n',
};

/** The code a new script starts from. */
export function scriptTemplate(language: RunnerScriptLanguage): string {
  return SCRIPT_TEMPLATES[language];
}

/** A script found in the project's own files, ready to run or to save as a task. */
export interface RunnerDiscoveredTask {
  source: 'npm' | 'make' | 'just' | 'compose';
  name: string;
  command: string;
  /** Relative to the workspace folder. */
  cwd: string;
  /** The file it was found in, relative to the workspace folder. */
  file: string;
}

export type RunnerProcState = 'starting' | 'ready' | 'running' | 'stopping' | 'exited' | 'crashed';

export interface RunnerProc {
  /** The saved task's id, or `script:<id>` for a script (`scriptRef`). */
  taskId: string;
  runId: string;
  state: RunnerProcState;
  pid?: number;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  /** Set when it exited because it was asked to stop, rather than by itself. */
  stopped?: boolean;
  restarts: number;
  port?: number;
}

/** A row of `runner.proc.list`: the run with how long its process has been up. */
export interface RunnerProcInfo extends RunnerProc {
  /** The task's name when the run started. */
  name: string;
  /** Milliseconds since the current process started, while it runs. */
  uptimeMs?: number;
  /** When a crashed run starts again by itself, while it waits for that. */
  restartAt?: string;
}

/** A row of `runner.task.discover`: a discovered task, with the saved task it was saved as, if any. */
export interface RunnerDiscoveredRow extends RunnerDiscoveredTask {
  taskId?: string;
}

export interface RunnerOutputLine {
  /** Increasing per run; the cursor for the next read. */
  seq: number;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
  at: string;
}

export interface RunnerOutputChunk {
  runId: string;
  lines: RunnerOutputLine[];
  /** Pass as `after` to read on. */
  next: number;
  /** Lines that fell out of the buffer before they were read. */
  dropped: number;
}

/** What `runner.proc.wait` returns. */
export interface RunnerWaitResult {
  /** True when the task became ready or the pattern matched. */
  matched: boolean;
  timedOut: boolean;
  /** The line that matched the pattern (or the ready pattern). */
  line?: RunnerOutputLine;
  proc: RunnerProcInfo | null;
}

/** A saved task's id, which names its file (`.quiver/runner/<id>.json`); anything else is invalid input. */
export const RunnerTaskIdSchema = z.string().regex(/^[A-Za-z0-9._-]+$/, 'A task id has only letters, digits, dots, dashes and underscores');

/** `details` of the refusal to start a script that is not as it was last saved or confirmed here: what the user is shown and confirms. */
export interface RunnerScriptUnconfirmed {
  reason: 'script-unconfirmed';
  /** Passed back as `confirm`. */
  digest: string;
  script: RunnerScript;
}

/** The actions agent rules can name for starting, stopping and writing to a run: `runner.proc.start#script`. */
export const RUNNER_RUN_ACTIONS = ['task', 'script'] as const;

/** What the `runner.proc.*` commands take: a saved task's id, or `script:<id>` for a script. */
export const RunnerProcRefSchema = z
  .string()
  .regex(/^(?:script:)?[A-Za-z0-9._-]+$/, 'A task id has only letters, digits, dots, dashes and underscores; a script is script:<id>')
  .describe('Id of a saved task (runner.task.list), or script:<id> for a script (runner.script.list)');

export const RunnerTaskRefInputSchema = z.object({ taskId: RunnerProcRefSchema });
export const RunnerStartInputSchema = RunnerTaskRefInputSchema.extend({
  confirm: z.string().max(100).optional().describe('Only for the user: the digest of a changed script as they were shown it, which confirms running exactly that. Refused from agents'),
});
export const RunnerOutputInputSchema = z.object({
  taskId: RunnerProcRefSchema,
  /** A past run; default the latest. */
  runId: z.string().optional(),
  after: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(5000).default(500),
});
export const RunnerWaitInputSchema = z.object({
  taskId: RunnerProcRefSchema,
  /** Wait for this regular expression on the output; default until the task is ready. */
  pattern: z.string().optional(),
  timeoutMs: z.number().int().min(100).max(600_000).default(30_000),
});
export const RunnerInputInputSchema = z.object({ taskId: RunnerProcRefSchema, text: z.string() });
