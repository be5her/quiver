import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { defaultGlobalConfig } from '../defaults';
import { migrateTeleportConfig } from '../models/teleport';
import { migrateMcpConfig } from '../permissions';
import type { ActivityBarLayout } from '../activity-bar';
import { normalizeBackground } from '../background';
import type { NetworkConfig } from '../network';
import type { ConfigUpdate, GlobalConfig, UpdatesConfig } from '../types';
import { withRetry } from './auto-run-store';

/** Shallow merge with the nested sections merged one level deeper, so a partial `mcp`, `teleport`, `mock`, `updates`, `activityBar`, `network` or `background` patch keeps the other keys. */
function mergeConfig(base: GlobalConfig, patch: Partial<GlobalConfig>, loaded = false): GlobalConfig {
  return {
    ...base,
    ...patch,
    mcp: migrateMcpConfig({ ...base.mcp, ...(patch.mcp ?? {}) }, base.mcp, loaded),
    teleport: migrateTeleportConfig({ ...base.teleport, ...(patch.teleport ?? {}) }),
    mock: { ...base.mock, ...(patch.mock ?? {}) },
    updates: normalizeUpdates({ ...base.updates, ...(patch.updates ?? {}) }),
    activityBar: normalizeActivityBar({ ...base.activityBar, ...(patch.activityBar ?? {}) }),
    network: normalizeNetwork({ ...base.network, ...(patch.network ?? {}) }),
    background: normalizeBackground({ ...base.background, ...(patch.background ?? {}) }),
  };
}

/** A hand-edited file may hold an unknown mode or a list that is not one. */
function normalizeNetwork(network: NetworkConfig): NetworkConfig {
  return {
    proxy: network.proxy === 'system' || network.proxy === 'manual' ? network.proxy : 'none',
    url: typeof network.url === 'string' ? network.url : '',
    noProxy: Array.isArray(network.noProxy) ? network.noProxy.filter((x): x is string => typeof x === 'string') : [],
    username: typeof network.username === 'string' ? network.username : '',
    passwordCipher: typeof network.passwordCipher === 'string' ? network.passwordCipher : '',
  };
}

/** A hand-edited or older file may lack the lists or hold something else. */
function normalizeActivityBar(layout: Partial<ActivityBarLayout>): ActivityBarLayout {
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return { order: ids(layout.order), hidden: ids(layout.hidden) };
}

/** An unknown channel (a hand-edited file, an older or newer build) falls back to stable. */
function normalizeUpdates(updates: UpdatesConfig): UpdatesConfig {
  return { ...updates, channel: updates.channel === 'beta' ? 'beta' : 'stable' };
}

/**
 * Global, per-user configuration stored as one JSON file in the app data folder. The app and the headless CLI share
 * it, so every update re-reads the file inside one write queue, merges onto what is there now and lands with a rename
 * of a temp file of its own: neither process clobbers the other's change. A file that cannot be read (other than
 * missing or not JSON) rejects the update instead of merging onto defaults, which would wipe the agent rules.
 */
export class GlobalStore {
  private config: GlobalConfig = defaultGlobalConfig();
  private writing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly onChange: (config: GlobalConfig) => void = () => {},
  ) {}

  async load(): Promise<GlobalConfig> {
    try {
      this.config = (await this.read()) ?? defaultGlobalConfig();
    } catch {
      this.config = defaultGlobalConfig();
    }
    return this.config;
  }

  get(): GlobalConfig {
    return this.config;
  }

  /**
   * Merge a patch onto the config as it is on disk now. A function is given that config (re-read inside the queue)
   * and returns the patch, for a caller that changes a nested section and passes the whole section back. A function
   * that returns an empty patch (it found nothing to change) writes nothing.
   */
  update(patch: ConfigUpdate): Promise<GlobalConfig> {
    let wrote = false;
    const next = this.writing.then(async () => {
      const current = (await this.read()) ?? this.config;
      const given = typeof patch === 'function' ? patch(current) : patch;
      if (typeof patch === 'function' && Object.keys(given).length === 0) {
        this.config = current;
        return current;
      }
      const merged = mergeConfig(current, given);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await fs.writeFile(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
        await withRetry(() => fs.rename(tmp, this.file));
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
      this.config = merged;
      wrote = true;
      return merged;
    });
    // One failed write must not wedge the ones after it.
    this.writing = next.catch(() => {});
    return next.then((config) => {
      if (wrote) this.onChange(config);
      return config;
    });
  }

  /** The config on disk now; null when there is no file or it is not JSON. Any other error (after a few tries for the moment Windows holds the file) rejects. */
  private async read(): Promise<GlobalConfig | null> {
    let text: string;
    try {
      text = await withRetry(() => fs.readFile(this.file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return mergeConfig(defaultGlobalConfig(), raw as Partial<GlobalConfig>, true);
  }
}
