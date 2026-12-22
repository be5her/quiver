import {
  DbConnectionSchema,
  QuiverError,
  canonicalJson,
  dbAddressText,
  dbConnectionVariables,
  dbCopyNotes,
  dbExtraCaPath,
  dbSecretTarget,
  findUnresolved,
  scrubText,
  withDbTlsCleared,
  type AutoRunKind,
  type DbConnection,
  type HostApi,
  type WorkspaceApi,
} from '@quiver/core';
import { agentSecretValues } from '../api/env';
import { copyConnectionCommand, type CarriedApproval } from '../copy-connection';
import { COLLECTIONS, connectionVariables, hasPassword, resolvedConnection, sqliteAutoRunSpec, sqlitePlace, sslCaApproval, sslCaFor, storedPasswordFor, tunnelAutoRunSpec, writePassword } from './connections';

/** The CA file of a connection as `w` has it, for its approval; null when it uses none. Throws when it cannot be read there. */
async function caSpec(connection: DbConnection, w: WorkspaceApi, host: HostApi): Promise<unknown> {
  const resolved = await resolvedConnection(connection, w, host);
  const ca = await sslCaFor(w, resolved);
  return ca ? sslCaApproval(resolved, ca) : null;
}

/**
 * What of the connection reads differently in the other workspace, and which of this machine's approvals hold there. A
 * save approves the tunnel command, SQLite file and CA file its form shows. A copy shows none of them, and the
 * connection may have come from the project without ever being approved, so it only carries an approval over: the user
 * approved it here, and there it resolves to exactly the same command, file or content. Anything else is confirmed
 * there, by opening the copy and saving it.
 */
async function inspect(from: WorkspaceApi, to: WorkspaceApi, host: HostApi, connection: DbConnection): Promise<{ notes: string[]; approvals: CarriedApproval[] }> {
  const approvals: CarriedApproval[] = [];
  const carry = async (kind: AutoRunKind, specIn: (w: WorkspaceApi) => Promise<unknown>): Promise<boolean> => {
    const [here, there] = await Promise.all([from, to].map((w) => specIn(w).catch(() => null)));
    if (!here || !there || canonicalJson(here) !== canonicalJson(there) || !(await host.autoRun?.isApproved(from, kind, connection.id, here))) return false;
    approvals.push({ kind, spec: there });
    return true;
  };

  const confirm = { tunnel: false, file: false, ca: false };
  if (connection.access.type === 'command') confirm.tunnel = !(await carry('db-tunnel', (w) => tunnelAutoRunSpec(connection, w, host)));
  if (connection.kind === 'sqlite') {
    const carried = await carry('db-sqlite-path', (w) => sqliteAutoRunSpec(connection, w, host));
    // A file inside the other project opens without being confirmed; one with no path yet has nothing to confirm.
    const place = await resolvedConnection(connection, to, host).then((c) => sqlitePlace(c.file, to), () => null).catch(() => null);
    confirm.file = !carried && place !== null && !place.inside;
  }
  const ca = dbExtraCaPath(connection);
  if (ca) confirm.ca = !(await carry('db-ssl-ca', (w) => caSpec(connection, w, host)));

  const known = await connectionVariables(to, host);
  const missing = dbConnectionVariables(connection).filter((name) => !(name in known));
  return { notes: dbCopyNotes(connection, { workspace: to.name, missing, confirm, ca }), approvals };
}

/** Where the connection sends its password in `w`: the spec of its binding there, and the address to show, a secret variable's value masked. */
async function target(w: WorkspaceApi, host: HostApi, connection: DbConnection): Promise<{ spec: unknown; address: string }> {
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
  return { spec: dbSecretTarget(resolved, caSha256), address: scrubText(dbAddressText(resolved), await agentSecretValues(w, host).catch(() => [])) };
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
