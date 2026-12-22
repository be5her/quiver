import { QuiverError, originFromSecretOriginId, originOf, secretOriginId, type CommandContext, type HostApi, type WorkspaceApi } from '@quiver/core';
import { byUser } from './auto-run';

/**
 * The origins the user sent a secret to from Quiver on this machine, per workspace (`secret-origin` approvals, outside
 * the project). An agent may send secrets there and nowhere else without the permission to change data. See
 * `packages/core/src/secret-origins.ts`.
 */

/** Whether a secret may go to the origin of `url`: one the user sent a secret to here. A URL with no origin never is. */
export async function isTrustedOrigin(ws: WorkspaceApi, host: HostApi, url: string): Promise<boolean> {
  const origin = originOf(url);
  if (!origin || !host.autoRun) return false;
  return host.autoRun.isApproved(ws, 'secret-origin', secretOriginId(origin), { origin }).catch(() => false);
}

/**
 * Record that the user sent a secret to the origin of `url` (the URL they addressed, never a redirect hop). Nothing is
 * recorded for an agent's call. A failure is logged and the send goes on. An origin trusted for the first time is
 * announced (`secrets.originTrusted`), so the window tells the user once: an agent may have set up what the user sent
 * (a plain `baseUrl`, a saved request), and from now on agents may send this workspace's secrets there.
 */
export async function trustOrigin(ctx: CommandContext, url: string): Promise<void> {
  const origin = originOf(url);
  const w = ctx.workspace;
  if (!origin || !byUser(ctx) || !w || !ctx.host.autoRun) return;
  try {
    const known = await isTrustedOrigin(w, ctx.host, origin);
    await ctx.host.autoRun.approve(w, 'secret-origin', secretOriginId(origin), { origin });
    if (!known) ctx.host.emit('secrets.originTrusted', { workspaceId: w.id, origin });
  } catch (err) {
    console.warn(`[quiver] could not record ${origin} as an origin secrets were sent to: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function listTrustedOrigins(ws: WorkspaceApi, host: HostApi): Promise<string[]> {
  const ids = (await host.autoRun?.list(ws, 'secret-origin')) ?? [];
  return ids.map(originFromSecretOriginId).filter((o): o is string => o !== null).sort();
}

/** Forget a trusted origin (given as an origin or any URL under it). Returns whether it was trusted. */
export async function forgetTrustedOrigin(ws: WorkspaceApi, host: HostApi, url: string): Promise<boolean> {
  const origin = originOf(url);
  if (!origin || !host.autoRun) return false;
  const was = await isTrustedOrigin(ws, host, origin);
  await host.autoRun.forget(ws, 'secret-origin', secretOriginId(origin));
  return was;
}

/** The refusal of an agent's send that would carry a secret to an origin the user never sent one to. */
export function secretOriginRefusal(url: string, what = 'a secret'): QuiverError {
  const origin = originOf(url) ?? url;
  return new QuiverError(
    'MUTATION_BLOCKED',
    `This would send ${what} to ${origin}, where no secret was sent from Quiver on this machine. The user can send it there once from Quiver to trust that origin, or allow agents to change data in Settings > MCP.`,
    { reason: 'secret-origin', origin },
  );
}

/**
 * Whether this call has to keep secrets to trusted origins when it sends: an agent's call that was not let through as
 * changing data. The check before the call cannot see everything (a redirect, a capture changing a later URL).
 */
export function guardsSecretOrigins(ctx: CommandContext): boolean {
  return ctx.caller === 'mcp' && !ctx.mutatingAuthorized;
}

/** Throws `secretOriginRefusal` when a hop that carries a secret goes to an untrusted origin and this call is guarded. */
export async function refuseUntrustedSecret(ctx: CommandContext, url: string, carriesSecrets: boolean, what?: string): Promise<void> {
  if (!carriesSecrets || !guardsSecretOrigins(ctx)) return;
  if (!(await isTrustedOrigin(ctx.workspace!, ctx.host, url))) throw secretOriginRefusal(url, what);
}
