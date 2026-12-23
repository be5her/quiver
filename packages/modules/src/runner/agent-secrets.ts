import { isSecretKey, isSecretName, type HostApi, type WorkspaceApi } from '@quiver/core';
import { listSecretSets, readSecretPairs } from '../env/secrets';

// The values an agent never reads in the Runner's output, besides the secret variables every module masks.

/** Values that say nothing by themselves: masking each `true` or `3000` would only make the output unreadable. */
const PLAIN_VALUE = /^(?:true|false|yes|no|on|off|none|null|default|enabled|disabled|\d{1,5})$/i;
/** From this length on, a value kept in a secret set is masked whatever its key is called. */
const LONG_ENOUGH = 16;

/** The values of the variables that carry a credential, by the names `env.file.read` masks too. */
export function secretVariables(vars: Record<string, string>): string[] {
  return Object.entries(vars)
    .filter(([key, value]) => value.trim() !== '' && (isSecretName(key) || (isSecretKey(key, value) && !PLAIN_VALUE.test(value.trim()))))
    .flatMap(([, value]) => byLine(value));
}

/** The values of the workspace's secret sets this machine can read, without the ordinary settings kept in one (`NODE_ENV=production`). */
export async function secretSetValues(ws: WorkspaceApi, host: HostApi): Promise<string[]> {
  if (!host.secrets.available) return [];
  const out: string[] = [];
  for (const { id } of await listSecretSets(ws).catch(() => [])) {
    const { pairs } = await readSecretPairs(ws, host, id).catch(() => ({ pairs: [] }));
    for (const { key, value } of pairs) out.push(...(value.length >= LONG_ENOUGH ? byLine(value) : secretVariables({ [key]: value })));
  }
  return [...new Set(out)];
}

/** Output is read line by line, so a value of several (a private key) is looked for as its lines. */
function byLine(value: string): string[] {
  if (!/[\r\n]/.test(value)) return [value];
  return value.split(/[\r\n]+/).filter((line) => line.length >= LONG_ENOUGH);
}
