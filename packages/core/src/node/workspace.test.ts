import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceManager, WorkspaceSession } from './workspace';

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.rm(folder, { recursive: true, force: true });
});

async function session() {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-ws-'));
  folders.push(folder);
  const onStateChange = vi.fn();
  const ws = new WorkspaceSession(folder, { onStoreChange: () => {}, onStateChange });
  await ws.store.init();
  const onDisk = async () => JSON.parse(await fs.readFile(path.join(folder, '.quiver', 'local', 'state.json'), 'utf8')) as Record<string, unknown>;
  return { ws, onStateChange, onDisk };
}

describe('WorkspaceSession state', () => {
  it('saves changes made at once in few writes, each announced only when it is on disk', async () => {
    const { ws, onStateChange, onDisk } = await session();
    const write = vi.spyOn(ws.store, 'writeLocal');
    await ws.getState('warm', null);
    await Promise.all(Array.from({ length: 40 }, (_, i) => ws.setState(`k${i % 4}`, i).then(async () => expect((await onDisk())[`k${i % 4}`]).toBe(36 + (i % 4)))));
    expect(write.mock.calls.length).toBeLessThanOrEqual(2);
    expect(onStateChange).toHaveBeenCalledTimes(40);
    expect(await onDisk()).toEqual({ k0: 36, k1: 37, k2: 38, k3: 39 });
  });

  it('keeps every change made while the state is read for the first time', async () => {
    const { ws, onDisk } = await session();
    await Promise.all([ws.setState('a', 1), ws.getState('c', null), ws.setState('b', 2)]);
    await ws.setState('c', 3);
    expect(await onDisk()).toEqual({ a: 1, b: 2, c: 3 });
  });

  it('a write that failed rejects, and the next one still saves everything', async () => {
    const { ws, onDisk } = await session();
    vi.spyOn(ws.store, 'writeLocal').mockRejectedValueOnce(new Error('disk full'));
    await expect(ws.setState('a', 1)).rejects.toThrow('disk full');
    await ws.setState('b', 2);
    expect(await onDisk()).toEqual({ a: 1, b: 2 });
    await ws.dispose();
  });
});

describe('WorkspaceManager opening and closing', () => {
  const folder = async () => {
    const made = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-ws-'));
    folders.push(made);
    return made;
  };
  const gate = () => {
    let open = () => {};
    return { opened: new Promise<void>((r) => (open = r)), open: () => open() };
  };
  const quiet = { onListChange: () => {}, onStoreChange: () => {}, onStateChange: () => {} };

  it('restore lists the workspaces in the order given before their hooks are done, and leaves out a folder that is gone', async () => {
    const [a, b] = [await folder(), await folder()];
    const hooks = gate();
    const errors: string[] = [];
    const manager = new WorkspaceManager({ ...quiet, onOpen: () => hooks.opened });
    const { prepared } = await manager.restore([b, path.join(a, 'gone'), a, b], (where) => errors.push(where));
    expect(manager.list().map((w) => w.path)).toEqual([b, a]);
    expect(errors).toEqual([path.join(a, 'gone')]);
    let done = false;
    void prepared.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    hooks.open();
    await prepared;
    await manager.closeAll();
  });

  it('open waits for onOpen and not for onOpened, which runs after it', async () => {
    const steps: string[] = [];
    const connecting = gate();
    const manager = new WorkspaceManager({
      ...quiet,
      onOpen: async () => void steps.push('open'),
      onOpened: async () => {
        steps.push('opened');
        await connecting.opened;
        steps.push('connected');
      },
    });
    const session = await manager.open(await folder());
    expect(steps).not.toContain('connected');
    connecting.open();
    await manager.whenOpened(session.id);
    expect(steps).toEqual(['open', 'opened', 'connected']);
    await manager.closeAll();
  });

  it('closing during the open hooks closes what they started later too, skips onOpened, and a new open waits for it', async () => {
    const hooks = gate();
    const running = new Set<string>();
    const opened = vi.fn();
    const manager = new WorkspaceManager({
      ...quiet,
      onOpen: async (ws) => {
        await hooks.opened;
        running.add(ws.id);
      },
      onOpened: opened,
      onClose: (ws) => void running.delete(ws.id),
    });
    const where = await folder();
    await manager.restore([where], () => {});
    const closed = manager.close(manager.list()[0].id);
    expect(manager.list()).toEqual([]);
    const again = manager.open(where);
    hooks.open();
    await closed;
    expect(opened).not.toHaveBeenCalled();
    const session = await again;
    expect(manager.get(session.id)).toBe(session);
    expect(running).toEqual(new Set([session.id]));
    await manager.closeAll();
    expect(running.size).toBe(0);
  });
});
