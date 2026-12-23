import { QuiverError, RUNNER_SCRIPT_SPEC_FIELDS, runnerScriptSpec, type CommandContext, type HostApi, type RunnerScript, type WorkspaceApi } from '@quiver/core';
import { autoRunHash } from '@quiver/core/node';

// Which scripts run without asking: those saved through Quiver on this machine, or confirmed by the user, exactly as
// they are now (`host.autoRun`, kind `runner-script`). Any other came with the project, or a pull or another program
// changed it, and nobody here may have seen its code.

const KIND = 'runner-script';

/** Names exactly what a script runs: what the user confirms, so a change in between is asked about again. */
export function scriptDigest(script: RunnerScript): string {
  return autoRunHash(runnerScriptSpec(script));
}

async function isTrusted(ws: WorkspaceApi, host: HostApi, script: RunnerScript): Promise<boolean> {
  return (await host.autoRun?.isApproved(ws, KIND, script.id, runnerScriptSpec(script))) ?? false;
}

async function trust(ws: WorkspaceApi, host: HostApi, script: RunnerScript): Promise<void> {
  // When it cannot be written down the script still saves or runs; the next start asks (again).
  await host.autoRun?.approve(ws, KIND, script.id, runnerScriptSpec(script)).catch((err: Error) => console.warn(`[quiver] could not record the script "${script.id}" as known on this machine: ${err.message}`));
}

/**
 * Records a script saved through Quiver. A save that gives only some fields of one nobody confirmed (a rename of a
 * pulled script) says nothing about the others, so it does not count: whoever saved it may not have seen them.
 */
export async function trustSaved(ctx: CommandContext, before: RunnerScript | undefined, given: Partial<RunnerScript>, saved: RunnerScript): Promise<void> {
  const ws = ctx.workspace!;
  const unseen = before && RUNNER_SCRIPT_SPEC_FIELDS.some((field) => given[field] === undefined && before[field] !== undefined && before[field].length > 0);
  if (!unseen || (await isTrusted(ws, ctx.host, before))) await trust(ws, ctx.host, saved);
}

/**
 * Lets a script start, or refuses with what the caller can do about it. The window gets the script and its digest to
 * show and send back as `confirm`; the command line passes the digest itself; an agent can only ask the user.
 */
export async function assertMayRun(ctx: CommandContext, script: RunnerScript, confirm?: string): Promise<void> {
  const ws = ctx.workspace!;
  if (ctx.caller === 'mcp' && confirm !== undefined) throw new QuiverError('INVALID_INPUT', 'Only the user confirms a script, in Quiver: leave confirm out');
  if (await isTrusted(ws, ctx.host, script)) return;
  const digest = scriptDigest(script);
  if (confirm === digest) return trust(ws, ctx.host, script);
  const why = `The script "${script.name}" is not as it was last saved in Quiver on this machine: it came with the project, or a pull or another program changed it.`;
  if (ctx.caller === 'mcp') {
    throw new QuiverError('MUTATION_BLOCKED', `${why} Only the user can confirm it. Ask them to open it in Quiver (Runner > Scripts), look at it and run it once; then try again.`, { reason: SCRIPT_UNCONFIRMED });
  }
  const next = ctx.caller === 'cli' ? `Read it with runner.script.get; to run it as it is now, pass confirm: "${digest}".` : 'Look at it and confirm to run it.';
  throw new QuiverError('INVALID_INPUT', `${why} ${next}`, { reason: SCRIPT_UNCONFIRMED, digest, script });
}

/** `details.reason` of the refusal; the window's dialog goes by it (`ui/script-actions.ts`). */
const SCRIPT_UNCONFIRMED = 'script-unconfirmed';
