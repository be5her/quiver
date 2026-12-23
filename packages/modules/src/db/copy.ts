import path from 'node:path';
import {
  DbConnectionSchema,
  QuiverError,
  canonicalJson,
  dbAddressText,
  dbConnectionVariables,
  dbCopyNotes,
  dbExtraCaPath,
  dbSecretTarget,
  dbTargetDetails,
  findUnresolved,
  isRelativePath,
  withDbTlsCleared,
  type AutoRunKind,
  type DbConnection,
  type HostApi,
  type SecretTarget,
  type WorkspaceApi,
} from '@quiver/core';
import { realPathOf } from '@quiver/core/node';
import { copyConnectionCommand, type CarriedApproval, type CopyInspection } from '../copy-connection';
import { COLLECTIONS, connectionVariables, hasPassword, resolvedConnection, sqlitePlace, sslCaApproval, sslCaFor, storedPasswordFor, tunnelAutoRunSpec, writePassword } from './connections';

/** The CA file of a connection as `w` has it, for its approval; null when it uses none. Throws when it cannot be read there. */
async function caSpec(connection: DbConnection, w: WorkspaceApi, host: HostApi): Promise<unknown> {
  const resolved = await resolvedConnection(connection, w, host);
  const ca = await sslCaFor(w, resolved);
  return ca ? sslCaApproval(resolved, ca) : null;
}

/** The SQLite file of a connection as `w` has it, its `{{variables}}` resolved; null when it cannot be told (no path yet, a `file:` URI). */
async function sqliteFileIn(connection: DbConnection, w: WorkspaceApi, host: HostApi): Promise<{ path: string; inside: boolean; outside: boolean; relative: boolean } | null> {
  try {
    const { file } = await resolvedConnection(connection, w, host);
    const place = await sqlitePlace(file, w);
    // `inside` is not under .git or .quiver either; `outside` is outside the folder altogether.
    const back = path.relative(await realPathOf(w.path), place.file);
    const outside = !place.inside && (path.isAbsolute(back) || back === '..' || back.startsWith(`..${path.sep}`));
    return { path: place.file, inside: place.inside, outside, relative: isRelativePath(file) };
  } catch {
    return null;
  }
}

/**
 * What of the connection reads differently in the other workspace, and which of this machine's approvals hold there. A
 * save approves the tunnel command, SQLite file and CA file its form shows. A copy shows none of them, and the
 * connection may have come from the project without ever being approved, so it only carries an approval over: the user
 * approved it here, and there it resolves to exactly the same command, file or content. Anything else is confirmed
 * there, by opening the copy and saving it. While a tunnel command or a CA file is not, the password stays behind: a
 * later save confirming it would otherwise send along a password the user never typed for it.
 */
async function inspect(from: WorkspaceApi, to: WorkspaceApi, host: HostApi, connection: DbConnection): Promise<CopyInspection> {
  const approvals: CarriedApproval[] = [];
  const carry = async (kind: AutoRunKind, specIn: (w: WorkspaceApi) => Promise<unknown>): Promise<boolean> => {
    const [here, there] = await Promise.all([from, to].map((w) => specIn(w).catch(() => null)));
    if (!here || !there || canonicalJson(here) !== canonicalJson(there) || !(await host.autoRun?.isApproved(from, kind, connection.id, here))) return false;
    approvals.push({ kind, spec: there });
    return true;
  };

  const confirm = { tunnel: false, file: false, ca: false };
  if (connection.access.type === 'command') confirm.tunnel = !(await carry('db-tunnel', (w) => tunnelAutoRunSpec(connection, w, host)));
  let file: { path: string; inside: boolean } | null = null;
  if (connection.kind === 'sqlite') {
    const [here, there] = await Promise.all([from, to].map((w) => sqliteFileIn(connection, w, host)));
    file = there;
    // A file inside the other project opens without being confirmed; one with no path yet has nothing to confirm.
    if (there && !there.inside) {
      // Saving a connection records its file also when it is in the project, where nobody had to agree to it: only a
      // file outside was. And a relative path that leads out of the other project is that project's doing.
      const spec = { file: there.path };
      const agreed = here?.outside && here.path === there.path && !there.relative && (await host.autoRun?.isApproved(from, 'db-sqlite-path', connection.id, spec));
      if (agreed) approvals.push({ kind: 'db-sqlite-path', spec });
      else confirm.file = true;
    }
  }
  const ca = dbExtraCaPath(connection);
  if (ca) confirm.ca = !(await carry('db-ssl-ca', (w) => caSpec(connection, w, host)));

  const known = await connectionVariables(to, host);
  const missing = dbConnectionVariables(connection).filter((name) => !(name in known));
  const unconfirmed = confirm.tunnel ? 'tunnel command' : confirm.ca ? 'CA file' : null;
  return {
    notes: dbCopyNotes(connection, { workspace: to.name, missing, confirm, ca, file }),
    approvals,
    ...(unconfirmed ? { secretBlocked: `The ${unconfirmed} has not been confirmed in ${to.name}: open the copy there, check it, type the password and save.` } : {}),
  };
}

/** Where the connection sends its password in `w`: the spec of its binding there, and the real address. Only the user can ask (`copyConnectionCommand`), so a secret variable's value is not masked: it would hide the address from the one who has to check it. */
async function target(w: WorkspaceApi, host: HostApi, connection: DbConnection): Promise<SecretTarget> {
  const resolved = await resolvedConnection(connection, w, host);
  // Only what is still a placeholder after resolving: the address would be the placeholder itself.
  const missing = findUnresolved(JSON.stringify([resolved.host, resolved.access]), {});
  if (missing.length) throw new QuiverError('UNRESOLVED_VARIABLES', `${missing.map((name) => `{{${name}}}`).join(', ')} ${missing.length === 1 ? 'has' : 'have'} no value in ${w.name}`, { missing });
  let caSha256: string | undefined;
  try {
    caSha256 = (await sslCaFor(w, resolved))?.sha256;
  } catch {
    throw new QuiverError('INVALID_INPUT', `its CA file ${dbExtraCaPath(resolved)} cannot be read in ${w.name}`);
  }
  return { spec: dbSecretTarget(resolved, caSha256), address: dbAddressText(resolved), details: dbTargetDetails(resolved, caSha256) };
}

export const connectionCopy = copyConnectionCommand<DbConnection>({
  id: 'db.connection.copy',
  title: 'Copy database connection to another workspace',
  collection: COLLECTIONS.connections,
  get: async (w, id) => {
    const item = await w.store.get<DbConnection>(COLLECTIONS.connections, id);
    if (!item) throw new QuiverError('NOT_FOUND', `Connection ${id} not found`);
    // As every save on the host stores it: no TLS option where it does nothing.
    return withDbTlsCleared(DbConnectionSchema.parse(item));
  },
  inspect,
  secret: {
    kind: 'db-secret',
    what: 'password',
    // SQLite and Redis through Grafana send none: one left from other settings stays where it is.
    stored: async (w, host, c) => c.kind !== 'sqlite' && c.access.type !== 'grafana' && hasPassword(w, c.id, host),
    read: async (w, host, c) => {
      const resolved = await resolvedConnection(c, w, host);
      return storedPasswordFor(w, host, c.id, resolved, await sslCaFor(w, resolved));
    },
    target,
    write: writePassword,
    announce: (host, w) => host.emit('store.changed', { workspaceId: w.id, collection: COLLECTIONS.connections }),
  },
});
