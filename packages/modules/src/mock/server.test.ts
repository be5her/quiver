import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { MockServerSchema, type CommandContext, type HostApi, type MockServer, type MockServerSummary, type WorkspaceApi } from '@quiver/core';
import { mockModule } from './main';
import { MockRuntime } from './server';

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

describe('MockRuntime', () => {
  const ws = { id: 'w1', store: { readLocal: async (_name: string, fallback: unknown) => fallback, writeLocal: async () => undefined } } as unknown as WorkspaceApi;
  const host = { emit: () => undefined, config: { get: () => ({ mock: { ports: [] } }) } } as unknown as HostApi;

  it('starts a server once when it is started again before it listens, as by a click while it starts by itself', async () => {
    const runtime = new MockRuntime();
    const definition = MockServerSchema.parse({ id: 'm1', name: 'm', port: await freePort(), createdAt: '', updatedAt: '' });
    try {
      const [first, second] = await Promise.all([runtime.start(ws, host, definition), runtime.start(ws, host, definition)]);
      expect([first.running, second.running, first.error, second.error]).toEqual([true, true, null, null]);
      await runtime.stop(ws, 'm1');
      expect((await runtime.start(ws, host, definition)).running).toBe(true);
    } finally {
      await runtime.stop(ws, 'm1');
    }
  });

  it('stops, and moves to another port, a server that is still starting', async () => {
    const runtime = new MockRuntime();
    const definition = MockServerSchema.parse({ id: 'm2', name: 'm', port: await freePort(), createdAt: '', updatedAt: '' });
    try {
      const starting = runtime.start(ws, host, definition);
      expect(runtime.isRunning('w1', 'm2')).toBe(true);
      expect(await runtime.stop(ws, 'm2')).toBe(true);
      await starting;
      expect(runtime.isRunning('w1', 'm2')).toBe(false);
      const moved = { ...definition, port: await freePort() };
      void runtime.start(ws, host, definition);
      await runtime.apply(ws, host, moved);
      expect((await runtime.summary(ws, moved)).url).toContain(String(moved.port));
      // Deleted while it moves back: nothing is started for it any more.
      const moving = runtime.apply(ws, host, definition);
      await runtime.remove(ws, 'm2');
      await moving;
      expect(runtime.isRunning('w1', 'm2')).toBe(false);
    } finally {
      await runtime.stop(ws, 'm2');
    }
  });
});

describe('mock servers that start when the workspace opens', () => {
  /** A workspace being opened: `during` runs while the approval of the first server is looked up, as a command would. */
  async function open(during: (run: (id: string, input: unknown) => Promise<unknown>, saved: Map<string, MockServer>) => Promise<unknown>) {
    const saved = new Map<string, MockServer>();
    for (const id of ['a', 'b']) saved.set(id, MockServerSchema.parse({ id, name: id, port: await freePort(), autoStart: true, createdAt: '', updatedAt: '' }));
    const ws = {
      id: `opening-${Math.random()}`,
      path: '/opening',
      store: {
        list: async () => [...saved.values()],
        get: async (_c: string, id: string) => saved.get(id),
        put: async (_c: string, item: MockServer) => (saved.set(item.id, item), item),
        remove: async (_c: string, id: string) => saved.delete(id),
        readLocal: async (_name: string, fallback: unknown) => fallback,
        writeLocal: async () => undefined,
      },
    } as unknown as WorkspaceApi;
    const ports = { mock: { ports: [] } };
    let first = true;
    const host = {
      emit: () => undefined,
      workspaces: { get: () => ws, list: () => [] },
      config: { get: () => ports, update: async (change: (c: typeof ports) => unknown) => void change(ports) },
      autoRun: {
        enabled: true,
        approve: async () => undefined,
        forget: async () => undefined,
        isApproved: async () => {
          if (first) {
            first = false;
            await during(run, saved);
          }
          return true;
        },
      },
    } as unknown as HostApi;
    const run = (id: string, input: unknown) => mockModule.commands.find((c) => c.id === id)!.handler(input as never, { caller: 'ui', host, workspace: ws } as unknown as CommandContext) as Promise<unknown>;
    try {
      await mockModule.onWorkspaceOpened!(ws, host);
      const servers = (await run('mock.server.list', {})) as MockServerSummary[];
      return Object.fromEntries(servers.map((s) => [s.id, s.running ? s.url : null]));
    } finally {
      await mockModule.onWorkspaceClose!(ws, host);
    }
  }

  it('starts them as they are saved', async () => {
    const running = await open(async () => undefined);
    expect(Object.values(running).every(Boolean) && Object.keys(running)).toEqual(['a', 'b']);
  });

  it('leaves out one deleted or switched off meanwhile, and starts one that was changed as it is now', async () => {
    const port = await freePort();
    let gonePort = 0;
    const running = await open(async (run, saved) => {
      gonePort = saved.get('a')!.port;
      await run('mock.server.delete', { id: 'a' });
      await run('mock.server.save', { server: { id: 'b', port } });
    });
    expect(Object.keys(running)).toEqual(['b']);
    expect(running.b).toContain(String(port));
    // Nothing is left listening for the deleted one.
    await new Promise<void>((resolve, reject) => {
      const probe = createServer().once('error', reject).listen(gonePort, '127.0.0.1', () => probe.close(() => resolve()));
    });
    expect(await open((run) => run('mock.server.save', { server: { id: 'b', autoStart: false } }))).toMatchObject({ b: null });
  });
});
