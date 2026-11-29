import type { HostApi, WorkspaceApi } from '@quiver/core';
import { isNotEncryptedHere, notEncryptedHereError, storedHere } from '../secret-binding';

const SECRETS_DOC = 'metabase-secrets';

/** Connection id to its API key, encrypted for this machine. Never committed, never returned to a caller. */
type SecretsDoc = Record<string, string>;

/**
 * The API key stored on this machine for a connection, or '' when there is none (or it no longer decrypts). One refused
 * as not encrypted on this machine throws, saying it must be entered again (`name` names the connection).
 */
export async function readApiKey(ws: WorkspaceApi, host: HostApi, connectionId: string, name = connectionId): Promise<string> {
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  const cipher = secrets[connectionId];
  if (!cipher) return '';
  try {
    return host.secrets.decrypt(cipher);
  } catch (err) {
    if (isNotEncryptedHere(err)) throw notEncryptedHereError('API key', name, connectionId);
    return '';
  }
}

/** Store a key for a connection, or forget it with null. The caller announces the change. */
export async function writeApiKey(ws: WorkspaceApi, host: HostApi, connectionId: string, apiKey: string | null): Promise<void> {
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  if (apiKey) secrets[connectionId] = host.secrets.encrypt(apiKey);
  else delete secrets[connectionId];
  await ws.store.writeLocal(SECRETS_DOC, secrets);
}

/** The connections with any key stored, usable here or not (for removing it). */
export async function storedKeyIds(ws: WorkspaceApi): Promise<Set<string>> {
  return new Set(Object.keys(await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {})));
}

/** The connections that have a key on this machine (one refused as not encrypted here does not count). */
export async function connectionsWithApiKey(ws: WorkspaceApi, host: HostApi): Promise<Set<string>> {
  return new Set(Object.entries(await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {})).filter(([, cipher]) => storedHere(host, cipher)).map(([id]) => id));
}

export async function hasApiKey(ws: WorkspaceApi, host: HostApi, connectionId: string): Promise<boolean> {
  return (await connectionsWithApiKey(ws, host)).has(connectionId);
}
