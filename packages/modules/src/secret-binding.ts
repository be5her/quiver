import { QuiverError, canonicalJson, type AutoRunKind, type CommandContext, type HostApi, type WorkspaceApi } from '@quiver/core';
import { approveAutoRun, forgetAutoRun } from './auto-run';

/**
 * A stored secret is bound on this machine to the target it was saved for (`dbSecretTarget`, `logsSecretTarget`,
 * `metabaseSecretTarget`, `queueSecretTarget` in core), so a pulled change or an agent's edit that points the committed
 * connection elsewhere does not take the secret along. Only the user binds one, by storing the secret from Quiver or
 * the command line; agents, connects, tests and passive views never do.
 */
export type SecretKind = Extract<AutoRunKind, 'db-secret' | 'logs-secret' | 'metabase-secret' | 'queue-secret'>;

/** Bind the secret the user just stored to where the connection points now. Nothing for an agent, or when `spec` cannot be resolved. */
export function bindSecret(ctx: CommandContext, kind: SecretKind, id: string, spec: () => Promise<unknown> | unknown): Promise<void> {
  return approveAutoRun(ctx, kind, id, spec);
}

/** Drop the binding, when the secret is cleared or the connection deleted. */
export function forgetSecret(ctx: CommandContext, kind: SecretKind, id: string): Promise<void> {
  return forgetAutoRun(ctx, kind, id);
}

/**
 * Refuse to use a stored secret unless it was bound to exactly this target (`spec`, null when it cannot be worked out).
 * Called right before the secret is sent, for every caller. `what` names the secret: "password", "API key"…
 */
export async function assertSecretBound(host: HostApi, ws: WorkspaceApi, kind: SecretKind, id: string, spec: unknown, name: string, what: string): Promise<void> {
  if (spec !== null && spec !== undefined && host.autoRun && (await host.autoRun.isApproved(ws, kind, id, spec))) return;
  const bound = host.autoRun ? (await host.autoRun.list(ws, kind).catch(() => [] as string[])).includes(id) : false;
  const when = bound ? 'for a different address than the one it points at now' : 'before Quiver recorded the address a secret belongs to';
  throw new QuiverError(
    'AUTH_REQUIRED',
    `The stored ${what} of "${name}" was saved ${when}, so it was not sent. Open the connection and enter the ${what} again to use it there.`,
    { reason: 'secret-unbound', connectionId: id },
  );
}

/** Whether `err` is the refusal of `assertSecretBound`: a stored secret not sent because it is bound to another target. */
export function isSecretUnbound(err: unknown): boolean {
  return err instanceof QuiverError && err.code === 'AUTH_REQUIRED' && (err.details as { reason?: unknown } | undefined)?.reason === 'secret-unbound';
}

/**
 * Refuse to store a secret for a target other than the one the user saw while typing it: `seen` is the spec of what
 * the form showed, `current` that of the stored definition now (a pull or an agent may have changed it meanwhile), and
 * `now` says readably where it points. Nothing to compare when the caller did not say what it saw (`seen` undefined).
 */
export function assertTargetUnchanged(seen: unknown, current: unknown, now: string): void {
  if (seen === undefined || canonicalJson(seen) === canonicalJson(current)) return;
  throw new QuiverError('CONFLICT', `This connection's address changed while you were entering the secret (now ${now || 'no address'}). Check it and enter the secret again.`, { reason: 'target-changed' });
}

/** Whether `err` is the host refusing a stored value that was not encrypted on this machine (reason `not-encrypted-here`). */
export function isNotEncryptedHere(err: unknown): boolean {
  return err instanceof QuiverError && err.code === 'SECRET_UNAVAILABLE' && (err.details as { reason?: unknown } | undefined)?.reason === 'not-encrypted-here';
}

/**
 * Whether a stored cipher counts as a secret stored on this machine: not one the host refuses as not encrypted here
 * (one that came with the project, an archive or another machine), which is never used and so is reported as not
 * stored, for the forms to ask for it again. A value this host merely cannot read (the headless CLI) is still stored.
 */
export function storedHere(host: HostApi, cipher: string | undefined): boolean {
  if (!cipher) return false;
  try {
    host.secrets.decrypt(cipher);
    return true;
  } catch (err) {
    return !isNotEncryptedHere(err);
  }
}

/** The error a connection shows, once, when its stored secret was refused as not encrypted on this machine. */
export function notEncryptedHereError(what: string, name: string, connectionId: string): QuiverError {
  return new QuiverError(
    'AUTH_REQUIRED',
    `The stored ${what} of "${name}" was not encrypted on this machine (it came with the project, an archive or another machine), so it is not used. Enter it again in Quiver.`,
    { reason: 'not-encrypted-here', connectionId },
  );
}
