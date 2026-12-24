import { ipcMain } from 'electron';
import type { Host } from './host';

interface InvokePayload {
  id: string;
  input: unknown;
  workspaceId: string | null;
}

export function registerIpc(host: Host): void {
  let restored = false;
  void host.restored.then(() => (restored = true));
  ipcMain.handle('quiver:invoke', async (_event, payload: InvokePayload) => {
    // At startup the window loads while the host restores the workspaces: its first commands wait for that.
    if (!restored) await host.restored;
    return host.invoke(payload.id, payload.input, { caller: 'ui', workspaceId: payload.workspaceId });
  });
  ipcMain.handle('quiver:commands', () => host.registry.list());
}
