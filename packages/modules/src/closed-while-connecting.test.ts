import { describe, expect, it } from 'vitest';
import { McpServerSchema, RealtimeConnectionSchema, type HostApi, type WorkspaceApi } from '@quiver/core';
import { McpRuntime } from './mcp/runtime';
import { RealtimeRuntime } from './realtime/runtime';

// Connections that open by themselves do so behind the opening of a workspace, which does not wait for them, and neither
// does closing it. A folder opened again has the same id, so a state left behind would be used with the closed workspace.

const host = { emit: () => undefined } as unknown as HostApi;
const dates = { createdAt: '', updatedAt: '' };
/** The same folder opened once more; `reads` counts what its own store is asked for. */
const openFolder = () => {
  const ws = { id: 'w1', reads: 0, store: { readLocal: async (_name: string, fallback: unknown) => (ws.reads++, fallback), writeLocal: async () => undefined } };
  return ws as typeof ws & WorkspaceApi;
};

describe('a workspace closed while something in it still connects', () => {
  it('leaves nothing of an MCP server for the folder opened again', async () => {
    const runtime = new McpRuntime();
    const server = McpServerSchema.parse({ id: 's1', name: 's', transport: 'stdio', command: 'never-started', ...dates });
    const closed = openFolder();
    const connecting = runtime.connect(closed, host, server, { transport: 'stdio', command: 'never-started', args: [], env: {}, cwd: '.' });
    await runtime.closeWorkspace(closed);
    expect((await connecting).status).toBe('disconnected');
    const again = openFolder();
    await runtime.summary(again, server);
    expect(again.reads).toBe(1);
  });

  it('leaves nothing of a realtime connection for the folder opened again', async () => {
    const runtime = new RealtimeRuntime();
    const connection = RealtimeConnectionSchema.parse({ id: 'c1', name: 'c', kind: 'websocket', url: 'ws://127.0.0.1:9', ...dates });
    const closed = openFolder();
    const connecting = runtime.connect(closed, host, connection, { url: connection.url, headers: [], body: '' });
    await runtime.closeWorkspace(closed);
    expect((await connecting).status).toBe('disconnected');
    const again = openFolder();
    await runtime.summary(again, connection);
    expect(again.reads).toBe(1);
  });
});
