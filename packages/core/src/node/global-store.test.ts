import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GlobalStore } from './global-store';

const dirs: string[] = [];
async function tempFile(content?: unknown): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-global-store-'));
  dirs.push(dir);
  const file = path.join(dir, 'config.json');
  if (content !== undefined) await fs.writeFile(file, JSON.stringify(content), 'utf8');
  return file;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('GlobalStore updates channel', () => {
  it('defaults to stable, including for a config written before the setting existed', async () => {
    expect((await new GlobalStore(await tempFile()).load()).updates).toEqual({ channel: 'stable' });
    expect((await new GlobalStore(await tempFile({ theme: 'dark' })).load()).updates).toEqual({ channel: 'stable' });
  });

  it('keeps beta across a reload and falls back to stable for an unknown channel', async () => {
    const file = await tempFile();
    await new GlobalStore(file).load();
    const store = new GlobalStore(file);
    await store.load();
    await store.update({ updates: { channel: 'beta' } });
    expect((await new GlobalStore(file).load()).updates.channel).toBe('beta');
    await fs.writeFile(file, JSON.stringify({ updates: { channel: 'nightly' } }), 'utf8');
    expect((await new GlobalStore(file).load()).updates.channel).toBe('stable');
  });

  it('leaves the channel alone when another section is patched', async () => {
    const store = new GlobalStore(await tempFile({ updates: { channel: 'beta' } }));
    await store.load();
    const next = await store.update({ theme: 'light' });
    expect(next.updates.channel).toBe('beta');
  });
});

describe('GlobalStore agent permissions', () => {
  it('turns the allowMutating of an older config into the mode', async () => {
    expect((await new GlobalStore(await tempFile({ mcp: { enabled: true, port: 7411, allowMutating: true } })).load()).mcp).toMatchObject({
      allowMutating: true,
      paused: false,
      permissions: { mode: 'allow', rules: [] },
    });
    expect((await new GlobalStore(await tempFile({ mcp: { enabled: true, port: 7411, allowMutating: false } })).load()).mcp.permissions.mode).toBe('read-only');
    expect((await new GlobalStore(await tempFile()).load()).mcp.permissions).toEqual({ mode: 'read-only', rules: [] });
  });

  it('keeps an ask mode and its rules across a reload, and a patch flipping allowMutating switches the mode', async () => {
    const file = await tempFile();
    const store = new GlobalStore(file);
    await store.load();
    await store.update({ mcp: { ...store.get().mcp, permissions: { mode: 'ask', rules: [{ match: 'git.*', action: 'deny' }] } } });
    const reloaded = await new GlobalStore(file).load();
    expect(reloaded.mcp).toMatchObject({ allowMutating: false, permissions: { mode: 'ask', rules: [{ match: 'git.*', action: 'deny' }] } });
    const flipped = await store.update({ mcp: { ...store.get().mcp, allowMutating: true } });
    expect(flipped.mcp.permissions.mode).toBe('allow');
  });

  it('loads mode allow as read-only when an older build switched allowMutating off, and keeps it when the file agrees', async () => {
    const off = { mcp: { enabled: true, port: 7411, allowMutating: false, permissions: { mode: 'allow', rules: [] } } };
    expect((await new GlobalStore(await tempFile(off)).load()).mcp).toMatchObject({ allowMutating: false, permissions: { mode: 'read-only' } });
    const on = { mcp: { enabled: true, port: 7411, allowMutating: true, permissions: { mode: 'allow', rules: [] } } };
    expect((await new GlobalStore(await tempFile(on)).load()).mcp).toMatchObject({ allowMutating: true, permissions: { mode: 'allow' } });
    // An update from the settings, which picks allow while allowMutating is still false, is not a downgrade.
    const store = new GlobalStore(await tempFile());
    await store.load();
    expect((await store.update({ mcp: { ...store.get().mcp, permissions: { mode: 'allow', rules: [] } } })).mcp).toMatchObject({ allowMutating: true, permissions: { mode: 'allow' } });
  });

  it('keeps the workspace rules, by workspace id, and drops what is not a rule', async () => {
    const file = await tempFile({
      mcp: { enabled: true, port: 7411, allowMutating: false, workspaceRules: { abc: [{ match: 'git.*', action: 'deny' }, { match: 'bad match', action: 'allow' }], empty: [], odd: 'x' } },
    });
    expect((await new GlobalStore(file).load()).mcp.workspaceRules).toEqual({ abc: [{ match: 'git.*', action: 'deny' }] });
    expect((await new GlobalStore(await tempFile()).load()).mcp.workspaceRules).toEqual({});
  });
});

describe('GlobalStore shared by two processes', () => {
  it('keeps both changes when two stores on one file interleave updates', async () => {
    const file = await tempFile();
    const app = new GlobalStore(file);
    const cli = new GlobalStore(file);
    await app.load();
    await cli.load();
    await app.update({ theme: 'dark' });
    await cli.update({ updates: { channel: 'beta' } });
    // A section built from a stale read, passed as an updater, merges onto the other store's change.
    await app.update((current) => ({ mcp: { ...current.mcp, permissions: { ...current.mcp.permissions, rules: [{ match: 'git.*', action: 'deny' }] } } }));
    await cli.update((current) => ({ mcp: { ...current.mcp, paused: true } }));
    // Within one store, concurrent updaters each see the other's change.
    await Promise.all([
      app.update((current) => ({ mock: { ports: [...current.mock.ports, { port: 4001, workspace: 'a', serverId: 'x', name: 'x' }] } })),
      app.update((current) => ({ mock: { ports: [...current.mock.ports, { port: 4002, workspace: 'b', serverId: 'y', name: 'y' }] } })),
    ]);
    const reloaded = await new GlobalStore(file).load();
    expect(reloaded.theme).toBe('dark');
    expect(reloaded.updates.channel).toBe('beta');
    expect(reloaded.mcp.paused).toBe(true);
    expect(reloaded.mcp.permissions.rules).toEqual([{ match: 'git.*', action: 'deny' }]);
    expect(reloaded.mock.ports.map((p) => p.port).sort()).toEqual([4001, 4002]);
    expect((await fs.readdir(path.dirname(file))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('merges a partial teleport patch field by field, and an updater that changes nothing writes nothing', async () => {
    const file = await tempFile();
    const app = new GlobalStore(file);
    const cli = new GlobalStore(file);
    await app.load();
    await cli.load();
    await cli.update({ teleport: { loginOnLaunch: true } as never });
    // What the settings page sends: only the field it changed, onto the section the other process just wrote.
    await app.update({ teleport: { tshPath: 'C:/tools/tsh.exe' } as never });
    const reloaded = await new GlobalStore(file).load();
    expect(reloaded.teleport.tshPath).toBe('C:/tools/tsh.exe');
    expect(reloaded.teleport.loginOnLaunch).toBe(true);
    const changes: unknown[] = [];
    const quiet = new GlobalStore(file, (c) => changes.push(c));
    await quiet.load();
    const before = await fs.stat(file);
    const same = await quiet.update(() => ({}));
    expect(same.teleport.tshPath).toBe('C:/tools/tsh.exe');
    expect((await fs.stat(file)).mtimeMs).toBe(before.mtimeMs);
    expect(changes).toEqual([]);
  });

  it('rejects an update it cannot read the file for, leaves the file as it was, and keeps taking updates after', async () => {
    const file = await tempFile({ mcp: { enabled: true, port: 7411, allowMutating: false, permissions: { mode: 'ask', rules: [{ match: 'git.*', action: 'deny' }] } } });
    const store = new GlobalStore(file);
    await store.load();
    const before = await fs.readFile(file, 'utf8');
    const readFile = fs.readFile;
    let failures = 1;
    (fs as { readFile: unknown }).readFile = async (...args: Parameters<typeof fs.readFile>) => {
      if (failures-- > 0) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      return readFile(...args);
    };
    try {
      await expect(store.update({ theme: 'dark' })).rejects.toThrow(/EIO/);
      expect(await readFile(file, 'utf8')).toBe(before);
      const next = await store.update({ theme: 'light' });
      expect(next.theme).toBe('light');
      expect(next.mcp.permissions).toEqual({ mode: 'ask', rules: [{ match: 'git.*', action: 'deny' }] });
    } finally {
      (fs as { readFile: unknown }).readFile = readFile;
    }
  });
});

describe('GlobalStore background', () => {
  it('reads an older config with the background settings off, and keeps one setting when the other changes', async () => {
    const file = await tempFile({ theme: 'dark' });
    const store = new GlobalStore(file);
    expect((await store.load()).background).toEqual({ startAtLogin: false, keepRunning: false });
    await store.update({ background: { keepRunning: true } as never });
    await store.update({ background: { startAtLogin: true } as never });
    expect((await new GlobalStore(file).load()).background).toEqual({ startAtLogin: true, keepRunning: true });
  });
});
