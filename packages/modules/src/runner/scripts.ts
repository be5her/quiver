import { QuiverError, RunnerScriptIdSchema, RunnerScriptSchema, newId, restoreMaskedRunnerScript, scriptRef, type CommandContext, type RunnerProcInfo, type RunnerScript, type WorkspaceApi } from '@quiver/core';
import { z } from 'zod';
import { forgetAutoRun } from '../auto-run';
import { SCRIPTS_COLLECTION, getProc, readScript, stopTask } from './supervisor';
import { inLine, placedCwd, stoppedBy } from './tasks';
import { removeScriptFiles } from './script-run';
import { trustSaved } from './script-trust';

// Saved scripts: one committed file per script in `.quiver/runner-scripts/<id>.json`, code included, read by the
// supervisor with the same schema each time one starts.

/** A script to save. Without `id` it is a new one; with one, the fields given replace the saved ones and the rest stay. */
export const RunnerScriptDraftSchema = z.object({
  id: RunnerScriptIdSchema.optional(),
  name: z.string().optional(),
  // Without the schema's defaults: an update that leaves a field out must keep the saved one.
  language: RunnerScriptSchema.shape.language.unwrap().optional(),
  code: z.string().optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  envProfile: z.string().optional(),
  interpreter: z.array(z.string()).optional(),
  extension: RunnerScriptSchema.shape.extension.unwrap().optional(),
});
export type RunnerScriptDraft = z.infer<typeof RunnerScriptDraftSchema>;

/** The saved scripts by name, without files that are no valid script. */
export async function listScripts(ws: WorkspaceApi): Promise<RunnerScript[]> {
  const items = await ws.store.list(SCRIPTS_COLLECTION);
  return items
    .flatMap((item) => {
      const parsed = RunnerScriptSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function saveScript(ctx: CommandContext, draft: RunnerScriptDraft): Promise<RunnerScript> {
  const w = ctx.workspace!;
  return inLine(w.id, async () => {
    // Read in line with the other writes, so a save works from what the one before it left.
    const existing = draft.id ? await readScript(w, draft.id) : undefined;
    // An agent saves what it was shown: its masks go back to what they stand for, or the save is refused.
    const { envProfile, ...rest } = ctx.caller === 'mcp' ? restoreMaskedRunnerScript(existing, draft) : draft;
    const fields = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<RunnerScript>;
    if (fields.cwd !== undefined) fields.cwd = await placedCwd(ctx, fields.cwd);
    const merged: Record<string, unknown> = { ...(existing ?? {}), ...fields, id: existing?.id ?? newId() };
    if (envProfile !== undefined) merged['envProfile'] = envProfile.trim() || undefined;
    merged['name'] = (typeof merged['name'] === 'string' ? merged['name'].trim() : '') || 'Script';
    const script = RunnerScriptSchema.parse(merged);
    // No program can be given one, so it would only fail once started.
    if ([...script.args, ...script.interpreter].some((part) => part.includes('\0'))) throw new QuiverError('INVALID_INPUT', 'An argument cannot hold a NUL character');
    await w.store.put(SCRIPTS_COLLECTION, script);
    await trustSaved(ctx, existing, draft, script);
    ctx.host.emit('runner.changed', { workspaceId: w.id, reason: 'tasks', taskId: scriptRef(script.id) });
    return script;
  });
}

/** Deletes a script, then stops it when it runs, as `deleteTask` does, and removes the file it ran from. */
export function deleteScript(ctx: CommandContext, id: string): Promise<{ deleted: boolean; stopped: RunnerProcInfo | null }> {
  const w = ctx.workspace!;
  const ref = scriptRef(id);
  return inLine(w.id, async () => {
    const before = getProc(w, ref);
    const deleted = await w.store.remove(SCRIPTS_COLLECTION, id);
    if (deleted) ctx.host.emit('runner.changed', { workspaceId: w.id, reason: 'tasks', taskId: ref });
    if (deleted) await forgetAutoRun(ctx, 'runner-script', id);
    const stopped = stoppedBy(before, await stopTask(w, ref));
    await removeScriptFiles(w, id).catch(() => undefined);
    return { deleted, stopped };
  });
}
