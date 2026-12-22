import { QuiverError, copyNameFor, defineCommand, newId, nowIso, type AutoRunKind, type CommandContext, type CommandDefinition, type ConnectionCopyResult, type ConnectionCopySecret, type HostApi, type WorkspaceApi } from '@quiver/core';
import { z } from 'zod';
import { approveAutoRun, byUser } from './auto-run';
import { bindSecret, forgetSecret, isSecretUnbound, type SecretKind } from './secret-binding';

/** What every saved connection has. */
interface SavedConnection {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

/** An approval of this machine that covers the copy too: exactly what was approved here is what runs or opens there. */
export interface CarriedApproval {
  kind: AutoRunKind;
  spec: unknown;
}

/** How one module's connections are copied; the rest is the same for all of them (`copyConnectionCommand`). */
export interface ConnectionCopier<C extends SavedConnection> {
  /** The command's id, e.g. `db.connection.copy`. */
  id: string;
  title: string;
  /** The committed collection the connections are in. */
  collection: string;
  /** The saved connection as its file has it (parsed, no summary fields); throws NOT_FOUND. */
  get(w: WorkspaceApi, id: string): Promise<C>;
  /** What reads differently in the other workspace, and the approvals that hold there as they are. Nothing when left out. */
  inspect?(from: WorkspaceApi, to: WorkspaceApi, host: HostApi, connection: C): Promise<{ notes: string[]; approvals: CarriedApproval[] }>;
  secret: {
    kind: SecretKind;
    /** "password", "API key"… */
    what: string;
    /** Whether this machine holds one that this connection uses. */
    stored(w: WorkspaceApi, host: HostApi, connection: C): Promise<boolean>;
    /** The stored secret, only while it is bound to where the connection points in `w` (`assertSecretBound`, which throws). */
    read(w: WorkspaceApi, host: HostApi, connection: C): Promise<string>;
    /** Where the connection sends it in `w`: the spec its binding holds, and the address as the user reads it. Throws when that cannot be told. */
    target(w: WorkspaceApi, host: HostApi, connection: C): Promise<{ spec: unknown; address: string }>;
    /** Encrypt and store it for a connection of `w`, or forget it with null. */
    write(w: WorkspaceApi, host: HostApi, id: string, secret: string | null): Promise<void>;
    /** Tell the views of `w` that it is there now: a write under `.quiver/local` does not announce itself. */
    announce(host: HostApi, w: WorkspaceApi, id: string): void;
  };
}

const NONE = { address: null, addressHere: null, reason: null };

/** What becomes of the stored secret, worked out without writing anything. */
async function inspectSecret<C extends SavedConnection>(copier: ConnectionCopier<C>, host: HostApi, from: WorkspaceApi, to: WorkspaceApi, connection: C): Promise<ConnectionCopySecret> {
  const { secret } = copier;
  const { what } = secret;
  if (!(await secret.stored(from, host, connection))) return { state: 'none', what, ...NONE };
  const unavailable = (reason: string): ConnectionCopySecret => ({ state: 'unavailable', what, ...NONE, reason });
  try {
    if (!(await secret.read(from, host, connection))) return unavailable(`The stored ${what} cannot be read on this machine.`);
  } catch (err) {
    return unavailable(isSecretUnbound(err) ? `The stored ${what} was not saved for the address this connection points at now.` : `The stored ${what} cannot be used here: ${(err as Error).message}`);
  }
  try {
    const [here, there] = await Promise.all([secret.target(from, host, connection), secret.target(to, host, connection)]);
    return { state: 'available', what, address: there.address, addressHere: here.address === there.address ? null : here.address, reason: null };
  } catch (err) {
    return unavailable(`It cannot be told where the copy would send the ${what} in ${to.name}: ${(err as Error).message}`);
  }
}

/**
 * Store the secret for the copy: read here (bound to its address, or it is refused), encrypted again in this process
 * and bound in the other workspace to where the copy points there. One that could not be bound is taken back, so the
 * other workspace never holds a secret nothing says the address of.
 */
async function copySecret<C extends SavedConnection>(copier: ConnectionCopier<C>, ctx: CommandContext, from: WorkspaceApi, to: WorkspaceApi, source: C, copy: C, address: string | null): Promise<ConnectionCopySecret> {
  const { host } = ctx;
  const { secret } = copier;
  const there: CommandContext = { ...ctx, workspace: to };
  try {
    const value = await secret.read(from, host, source);
    const target = await secret.target(to, host, copy);
    if (!value || target.address !== address) throw new Error(`the connection changed while it was being copied`);
    await secret.write(to, host, copy.id, value);
    await bindSecret(there, secret.kind, copy.id, () => target.spec);
    if (!(await host.autoRun?.isApproved(to, secret.kind, copy.id, target.spec))) throw new Error('this machine could not record the address it belongs to');
    secret.announce(host, to, copy.id);
    return { state: 'copied', what: secret.what, address: target.address, addressHere: null, reason: null };
  } catch (err) {
    await secret.write(to, host, copy.id, null).catch(() => {});
    await forgetSecret(there, secret.kind, copy.id);
    return { state: 'unavailable', what: secret.what, ...NONE, reason: `The ${secret.what} could not be copied: ${(err as Error).message}` };
  }
}

/**
 * The command that copies a saved connection of one module into another open workspace: a new item with a new id, its
 * values as written, and nothing kept in step afterwards. The user's only: hidden, so it is no tool, and refused for an
 * agent here too, since an agent is confined to the workspace it is bound to and never moves a secret.
 */
export function copyConnectionCommand<C extends SavedConnection>(copier: ConnectionCopier<C>): CommandDefinition {
  const { what } = copier.secret;
  return defineCommand({
    id: copier.id,
    title: copier.title,
    description: `Copies a saved connection into another workspace open in Quiver, under a new id; the two are independent afterwards. The stored ${what} goes along only with copySecret, encrypted for this machine and bound to where the copy points there. With preview nothing is written and the answer says what a copy would do. Not available to agents.`,
    scope: 'workspace',
    hidden: true,
    mutating: true,
    input: z.object({
      id: z.string().describe('The connection to copy'),
      workspaceId: z.string().describe('The open workspace to copy it into (see workspace.list)'),
      copySecret: z.boolean().default(false).describe(`Also copy the ${what} stored on this machine`),
      secretAddress: z.string().optional().describe('The address the user saw the secret would go to in the other workspace; refused with CONFLICT when that is another one now'),
      preview: z.boolean().default(false),
    }),
    handler: async ({ id, workspaceId, copySecret: withSecret, secretAddress, preview }, ctx): Promise<ConnectionCopyResult> => {
      if (!byUser(ctx)) throw new QuiverError('INVALID_INPUT', 'Agents cannot copy connections into another workspace. The user can, from the connection\'s menu in Quiver.');
      const { host } = ctx;
      const from = ctx.workspace!;
      if (workspaceId === from.id) throw new QuiverError('INVALID_INPUT', 'Choose another workspace than the one the connection is in');
      const to = host.workspaces.get(workspaceId);
      if (!to) throw new QuiverError('NOT_FOUND', `Workspace ${workspaceId} is not open in Quiver`);

      const source = await copier.get(from, id);
      const name = copyNameFor(source.name, (await to.store.list<C>(copier.collection)).map((c) => String(c.name ?? '')));
      const { notes, approvals } = (await copier.inspect?.(from, to, host, source)) ?? { notes: [], approvals: [] };
      const secret = await inspectSecret(copier, host, from, to, source);
      const answer = { name, workspace: { id: to.id, name: to.name }, notes };
      if (preview) return { copied: false, id: null, ...answer, secret };
      if (withSecret && secret.state === 'available' && secretAddress !== undefined && secretAddress !== secret.address) {
        throw new QuiverError('CONFLICT', `The copy now points at ${secret.address} in ${to.name}, not at ${secretAddress}. Check it and copy again.`, { reason: 'target-changed' });
      }

      const ts = nowIso();
      const copy: C = { ...source, id: newId(), name, createdAt: ts, updatedAt: ts };
      await to.store.put(copier.collection, copy);
      for (const { kind, spec } of approvals) await approveAutoRun({ ...ctx, workspace: to }, kind, copy.id, () => spec);
      return {
        copied: true,
        id: copy.id,
        ...answer,
        secret: withSecret && secret.state === 'available' ? await copySecret(copier, ctx, from, to, source, copy, secret.address) : secret,
      };
    },
  });
}
