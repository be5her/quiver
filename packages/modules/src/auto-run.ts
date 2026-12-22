import type { AutoRunKind, CommandContext, HostApi, WorkspaceApi } from '@quiver/core';

/** The user's own action in Quiver or the command line, the only thing that approves an item to run by itself. Agents never do. */
export function byUser(ctx: CommandContext): boolean {
  return ctx.caller === 'ui' || ctx.caller === 'cli';
}

/**
 * Record that the user ran this item here as it is now, so it may start by itself from then on. Nothing is recorded
 * for an agent's call, or when the spec cannot be resolved (`spec` throws: a missing variable, a secret this host cannot read).
 */
export async function approveAutoRun(ctx: CommandContext, kind: AutoRunKind, id: string, spec: () => Promise<unknown> | unknown): Promise<void> {
  if (!byUser(ctx) || !ctx.workspace || !ctx.host.autoRun) return;
  let resolved: unknown;
  try {
    resolved = await spec();
  } catch {
    return;
  }
  // The approvals file cannot be read or written (it stays as it was): the command goes on, the item just does not start by itself.
  await ctx.host.autoRun.approve(ctx.workspace, kind, id, resolved).catch((err: unknown) => warnApprovals(kind, id, err));
}

/** Drop an item's approval, when it is deleted. A failure is logged and the command goes on; a stale entry approves nothing that is gone. */
export async function forgetAutoRun(ctx: CommandContext, kind: AutoRunKind, id: string): Promise<void> {
  if (ctx.workspace) await ctx.host.autoRun?.forget(ctx.workspace, kind, id).catch((err: unknown) => warnApprovals(kind, id, err));
}

function warnApprovals(kind: AutoRunKind, id: string, err: unknown): void {
  console.warn(`[quiver] could not update the auto-run approval of ${kind} "${id}": ${err instanceof Error ? err.message : String(err)}`);
}

/** Whether this host starts things when a workspace opens at all (not the headless CLI). */
export function autoRunEnabled(host: HostApi): boolean {
  return host.autoRun?.enabled === true;
}

/**
 * Whether an item marked to start by itself may do so now: the user ran it on this machine with exactly this spec.
 * Otherwise it is skipped with one warning line saying so; `label` names it, e.g. `MCP server "x"`.
 */
export async function mayAutoRun(ws: WorkspaceApi, host: HostApi, kind: AutoRunKind, id: string, label: string, spec: () => Promise<unknown> | unknown): Promise<boolean> {
  let resolved: unknown = null;
  try {
    resolved = await spec();
  } catch {
    resolved = null;
  }
  if (host.autoRun && (await host.autoRun.isApproved(ws, kind, id, resolved))) return true;
  console.warn(`[quiver] ${label} did not start by itself: it comes from the project and has not been run on this machine as it is defined now. Start it here once and it starts by itself from then on.`);
  return false;
}
