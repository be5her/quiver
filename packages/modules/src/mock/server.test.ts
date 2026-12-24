import { createServer, type AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { MockServerSchema, type HostApi, type WorkspaceApi } from '@quiver/core';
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
});
