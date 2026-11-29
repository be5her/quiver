import { DYNAMIC_VARIABLE_HELP, QuiverError, buildVariableMap, defineVariableIn, newId, secretEnvName, secretNamesIn, setVariableValue, variableSaveTouchesSecrets, type Environment, type HostApi, type Variable, type WorkspaceApi } from '@quiver/core';

export const COLLECTIONS = {
  requests: 'requests',
  collections: 'collections',
  environments: 'environments',
} as const;

const SECRETS_DOC = 'secrets';
const ACTIVE_ENV_KEY = 'api.activeEnvironment';
const MASK = '••••••••';

type SecretsDoc = Record<string, string>;

function secretKey(envId: string, variableId: string): string {
  return `${envId}/${variableId}`;
}

/**
 * Persist an environment. Secret values are encrypted with the OS keychain and kept in
 * `.quiver/local/secrets.json`; the committed environment file only carries an empty value.
 * Returns the saved environment with its secrets masked when `mask` (what an agent gets back) or in plain text.
 */
export async function saveEnvironment(ws: WorkspaceApi, host: HostApi, env: Environment, mask: boolean): Promise<Environment> {
  // On a case-insensitive disk (Windows, macOS) the file of `ABC` is that of `abc`: refused before anything is written.
  const clash = await caseClash(ws, env.id);
  if (clash) throw new QuiverError('INVALID_INPUT', `Environment id ${env.id} differs only in case from the existing environment ${clash}`);
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  const stripped: Environment = {
    ...env,
    variables: env.variables.map((v) => {
      const key = secretKey(env.id, v.id);
      if (v.secret) {
        // A value the host handed in (the headless CLI's QUIVER_SECRET_<NAME>) is never written down.
        if (v.value !== MASK && v.value !== host.secrets.lookup?.(v.key.trim())) secrets[key] = host.secrets.encrypt(v.value);
        return { ...v, value: '' };
      }
      delete secrets[key];
      return v;
    }),
  };
  // Drop secrets of variables that no longer exist.
  const liveIds = new Set(env.variables.map((v) => secretKey(env.id, v.id)));
  for (const key of Object.keys(secrets)) {
    if (key.startsWith(`${env.id}/`) && !liveIds.has(key)) delete secrets[key];
  }
  // The environment first, so one the store refuses (a bad id) leaves the secrets file alone.
  await ws.store.put(COLLECTIONS.environments, stripped);
  await ws.store.writeLocal(SECRETS_DOC, secrets);
  return hydrateEnvironment(stripped, secrets, host, mask);
}

/** The id of an existing environment that equals `id` but for case, if any. */
async function caseClash(ws: WorkspaceApi, id: string): Promise<string | undefined> {
  const lower = id.toLowerCase();
  return (await ws.store.list<Environment>(COLLECTIONS.environments)).find((e) => e.id !== id && e.id.toLowerCase() === lower)?.id;
}

/** The ids of the variables of an environment that have a secret stored on this machine. */
function storedSecretIds(secrets: SecretsDoc, envId: string): Set<string> {
  const prefix = `${envId}/`;
  return new Set(Object.keys(secrets).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));
}

/**
 * Whether saving `env` would change a secret stored on this machine (drop, overwrite, un-secret,
 * rebind or enable it): what an agent needs mutations for. Carrying the masked value back is not.
 */
export async function environmentSaveTouchesSecrets(ws: WorkspaceApi, env: Environment): Promise<boolean> {
  // Another environment's file on a case-insensitive disk: its ciphers are not under this id's prefix.
  if (await caseClash(ws, env.id)) return true;
  const withCipher = storedSecretIds(await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {}), env.id);
  if (!withCipher.size) return false;
  const stored = await ws.store.get<Environment>(COLLECTIONS.environments, env.id);
  return variableSaveTouchesSecrets(stored?.variables ?? [], withCipher, env.variables, MASK);
}

/** Whether giving `{{name}}` a value in an environment (the active one by default) overwrites a secret stored on this machine. */
export async function variableOverwritesSecret(ws: WorkspaceApi, name: string, environmentId?: string): Promise<boolean> {
  const envId = environmentId ?? (await getActiveEnvironmentId(ws));
  const env = envId ? await ws.store.get<Environment>(COLLECTIONS.environments, envId) : undefined;
  // The row setVariableValue and defineVariableIn change: the last enabled one with that key.
  const row = env?.variables.filter((v) => v.enabled && v.key.trim() === name).pop();
  return Boolean(env && row && storedSecretIds(await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {}), env.id).has(row.id));
}

function hydrateEnvironment(env: Environment, secrets: SecretsDoc, host: HostApi, mask: boolean): Environment {
  return {
    ...env,
    variables: env.variables.map((v) => {
      if (!v.secret) return v;
      const supplied = host.secrets.lookup?.(v.key.trim());
      if (supplied !== undefined) return { ...v, value: mask ? MASK : supplied };
      const cipher = secrets[secretKey(env.id, v.id)];
      if (cipher === undefined) return v;
      return { ...v, value: mask ? MASK : safeDecrypt(host, cipher, env, v) };
    }),
  };
}

function safeDecrypt(host: HostApi, cipher: string, env: Environment, v: Variable): string {
  try {
    return host.secrets.decrypt(cipher);
  } catch (err) {
    // A value not encrypted on this machine (it came with the project) is no secret of the user's: treated as unset,
    // so the editor shows it empty for the user to enter again.
    if (err instanceof QuiverError && (err.details as { reason?: unknown } | undefined)?.reason === 'not-encrypted-here') return '';
    // A host that cannot read this machine's secrets says so, rather than sending an empty value.
    if (err instanceof QuiverError && err.code === 'SECRET_UNAVAILABLE') {
      throw new QuiverError('SECRET_UNAVAILABLE', `The secret variable "${v.key}" of environment "${env.name}" is encrypted for the Quiver app on this machine. ${err.message} Pass it as ${secretEnvName(v.key)}.`);
    }
    return '';
  }
}

export async function getEnvironment(ws: WorkspaceApi, host: HostApi, id: string, mask: boolean): Promise<Environment | undefined> {
  const env = await ws.store.get<Environment>(COLLECTIONS.environments, id);
  if (!env) return undefined;
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  return hydrateEnvironment(env, secrets, host, mask);
}

export async function listEnvironments(ws: WorkspaceApi, host: HostApi, mask: boolean): Promise<Environment[]> {
  const envs = await ws.store.list<Environment>(COLLECTIONS.environments);
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  return envs.map((e) => hydrateEnvironment(e, secrets, host, mask)).sort((a, b) => a.name.localeCompare(b.name));
}

export async function deleteEnvironment(ws: WorkspaceApi, id: string): Promise<boolean> {
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {});
  for (const key of Object.keys(secrets)) if (key.startsWith(`${id}/`)) delete secrets[key];
  await ws.store.writeLocal(SECRETS_DOC, secrets);
  if ((await ws.getState<string | null>(ACTIVE_ENV_KEY, null)) === id) await ws.setState(ACTIVE_ENV_KEY, null);
  return ws.store.remove(COLLECTIONS.environments, id);
}

export async function getActiveEnvironmentId(ws: WorkspaceApi): Promise<string | null> {
  return ws.getState<string | null>(ACTIVE_ENV_KEY, null);
}

export async function setActiveEnvironmentId(ws: WorkspaceApi, id: string | null): Promise<void> {
  await ws.setState(ACTIVE_ENV_KEY, id);
}

/** Global variables, then the chosen (or active) environment. */
export async function resolveVariableMap(ws: WorkspaceApi, host: HostApi, environmentId?: string | null): Promise<Record<string, string>> {
  const envId = environmentId === undefined ? await getActiveEnvironmentId(ws) : environmentId;
  const layers: Variable[][] = [host.config.get().globalVariables];
  if (envId) {
    const env = await getEnvironment(ws, host, envId, false);
    if (env) layers.push(env.variables);
  }
  return buildVariableMap(layers);
}

/** The values of the secret variables a request sent with this environment can resolve: what must never be written down in plain text. */
export async function secretVariableValues(ws: WorkspaceApi, host: HostApi, environmentId?: string | null): Promise<string[]> {
  const envId = environmentId === undefined ? await getActiveEnvironmentId(ws) : environmentId;
  const env = envId ? await getEnvironment(ws, host, envId, false) : undefined;
  return [...host.config.get().globalVariables, ...(env?.variables ?? [])].filter((v) => v.enabled && v.secret && v.value).map((v) => v.value);
}

/**
 * The values of every secret variable of the workspace, in all its environments, and the global secret variables: what
 * is scrubbed from what agents read. Not only the active environment's: an agent can switch environments (or to none)
 * and must not read another environment's secrets unmasked. One that cannot be decrypted here is left out.
 */
export async function agentSecretValues(ws: WorkspaceApi, host: HostApi): Promise<string[]> {
  const out = host.config.get().globalVariables.filter((v) => v.enabled && v.secret && v.value).map((v) => v.value);
  const secrets = await ws.store.readLocal<SecretsDoc>(SECRETS_DOC, {}).catch(() => ({}) as SecretsDoc);
  for (const env of await ws.store.list<Environment>(COLLECTIONS.environments).catch(() => [] as Environment[])) {
    for (const v of env.variables ?? []) {
      if (!v.secret) continue;
      try {
        const value = hydrateEnvironment({ ...env, variables: [v] }, secrets, host, false).variables[0]?.value;
        if (value) out.push(value);
      } catch {
        // Encrypted for another machine: not readable here, so not sent from here either.
      }
    }
  }
  return [...new Set(out)];
}

/**
 * The names `{{name}}` resolves to a secret for, with this environment (the active one when undefined, none with
 * null): those whose winning enabled row, global variables then the environment as resolveVariableMap layers them,
 * is secret and not empty. A secret the environment shadows with a plain row is not one.
 */
export async function secretVariableNames(ws: WorkspaceApi, host: HostApi, environmentId?: string | null): Promise<Set<string>> {
  const envId = environmentId === undefined ? await getActiveEnvironmentId(ws) : environmentId;
  // Masked: a stored secret reads as the mask, not empty, and nothing is decrypted to learn that.
  const env = envId ? await getEnvironment(ws, host, envId, true) : undefined;
  return secretNamesIn([host.config.get().globalVariables, env?.variables ?? []]);
}

export const ACTIVE_ENVIRONMENT_STATE_KEY = ACTIVE_ENV_KEY;

export interface ResolvedVariable {
  name: string;
  /** Null for built-in dynamic variables, which get a new value on every send. */
  value: string | null;
  secret: boolean;
  source: 'global' | 'environment' | 'dynamic';
  /** Set when an environment value hides a global one of the same name. */
  overridesGlobal?: boolean;
  help?: string;
}

/** Every variable a `{{name}}` can reach right now, in resolution order, with where it comes from. */
export async function listResolvedVariables(
  ws: WorkspaceApi,
  host: HostApi,
  mask: boolean,
): Promise<{ environment: { id: string; name: string } | null; environments: { id: string; name: string }[]; variables: ResolvedVariable[] }> {
  const byName = new Map<string, ResolvedVariable>();
  for (const v of host.config.get().globalVariables) {
    if (!v.enabled || !v.key.trim()) continue;
    const secret = Boolean(v.secret);
    byName.set(v.key.trim(), { name: v.key.trim(), value: secret && mask ? MASK : v.value, secret, source: 'global' });
  }
  const envId = await getActiveEnvironmentId(ws);
  const env = envId ? await getEnvironment(ws, host, envId, mask) : undefined;
  for (const v of env?.variables ?? []) {
    if (!v.enabled || !v.key.trim()) continue;
    const name = v.key.trim();
    byName.set(name, { name, value: v.value, secret: Boolean(v.secret), source: 'environment', overridesGlobal: byName.get(name)?.source === 'global' || undefined });
  }
  for (const [name, help] of Object.entries(DYNAMIC_VARIABLE_HELP)) {
    if (!byName.has(name)) byName.set(name, { name, value: null, secret: false, source: 'dynamic', help });
  }
  const environments = (await ws.store.list<Environment>(COLLECTIONS.environments)).map((e) => ({ id: e.id, name: e.name })).sort((a, b) => a.name.localeCompare(b.name));
  return { environment: env ? { id: env.id, name: env.name } : null, environments, variables: [...byName.values()] };
}

/** Where `{{name}}` resolves from right now: the active environment wins over the globals. */
export async function variableSource(ws: WorkspaceApi, host: HostApi, name: string): Promise<'environment' | 'global' | null> {
  const envId = await getActiveEnvironmentId(ws);
  const env = envId ? await ws.store.get<Environment>(COLLECTIONS.environments, envId) : undefined;
  if (env && setVariableValue(env.variables, name, '')) return 'environment';
  if (setVariableValue(host.config.get().globalVariables, name, '')) return 'global';
  return null;
}

/**
 * Change the value `{{name}}` resolves to, where it is defined: the active environment (secrets
 * stay encrypted) or the global variables. Unknown names are refused rather than created.
 */
export async function setResolvedVariable(ws: WorkspaceApi, host: HostApi, name: string, value: string): Promise<{ name: string; source: 'environment' | 'global' }> {
  const envId = await getActiveEnvironmentId(ws);
  // Masked: the save keeps the secrets this does not change.
  const env = envId ? await getEnvironment(ws, host, envId, true) : undefined;
  const envRows = env && setVariableValue(env.variables, name, value);
  if (env && envRows) {
    await saveEnvironment(ws, host, { ...env, variables: envRows }, true);
    return { name, source: 'environment' };
  }
  // Decided on the global variables as they are on disk at the write, so one changed meanwhile is kept.
  let found = false;
  await host.config.update(({ globalVariables }) => {
    const rows = setVariableValue(globalVariables, name, value);
    found = Boolean(rows);
    return rows ? { globalVariables: rows } : {};
  });
  if (found) return { name, source: 'global' };
  throw new QuiverError('NOT_FOUND', `No variable named ${name} in the active environment or the global variables`);
}

export type VariableTarget = { kind: 'environment'; id: string } | { kind: 'global' };

/**
 * Give `{{name}}` a value in a chosen place: any environment (a secret there is encrypted on
 * this machine) or the global variables, which are plain config and so take no secrets.
 * An existing definition in that place is updated rather than duplicated.
 */
export async function defineVariable(
  ws: WorkspaceApi,
  host: HostApi,
  name: string,
  value: string,
  target: VariableTarget,
  secret?: boolean,
): Promise<{ name: string; target: VariableTarget; environmentName?: string }> {
  if (target.kind === 'global') {
    if (secret) throw new QuiverError('INVALID_INPUT', 'Global variables are stored in plain config; keep secrets in an environment');
    await host.config.update(({ globalVariables }) => ({ globalVariables: defineVariableIn(globalVariables, name, value, newId()) }));
    return { name, target };
  }
  const env = await getEnvironment(ws, host, target.id, true);
  if (!env) throw new QuiverError('NOT_FOUND', `Environment ${target.id} not found`);
  await saveEnvironment(ws, host, { ...env, variables: defineVariableIn(env.variables, name, value, newId(), secret) }, true);
  return { name, target, environmentName: env.name };
}
