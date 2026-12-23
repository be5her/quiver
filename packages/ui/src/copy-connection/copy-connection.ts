import { Service, computed, effect, inject, signal, untracked } from '@angular/core';
import type { ContextMenuItem } from '../context-menu/context-menu';
import { AppState } from '../state/app-state';

/** A saved connection to copy, and the module's command that copies it. */
export interface CopyConnectionRequest {
  /** The module's copy command: `db.connection.copy`, `metabase.connection.copy`, `logs.connection.copy`. */
  command: string;
  id: string;
  name: string;
}

/** "Copy to workspace…" of a saved connection. The shell's `CopyConnectionDialog` draws the open one. */
@Service()
export class CopyConnection {
  private readonly app = inject(AppState);
  private readonly current = signal<(CopyConnectionRequest & { workspaceId: string }) | null>(null);

  readonly request = this.current.asReadonly();
  /** The workspaces a connection of the active one can be copied into: the others open in Quiver. */
  readonly targets = computed(() => this.app.workspaces().filter((w) => w.id !== this.app.activeWorkspaceId()));

  constructor() {
    // The dialog belongs to a connection of the workspace on screen, and needs one to copy to: it closes without either.
    effect(() => {
      const request = this.current();
      if (request && (request.workspaceId !== this.app.activeWorkspaceId() || !this.targets().length)) untracked(() => this.close());
    });
  }

  /** The entry for the connection's menu, off with the reason under it while no other workspace is open. */
  menuItem(request: CopyConnectionRequest): ContextMenuItem {
    const none = !untracked(this.targets).length;
    return { label: 'Copy to workspace…', testId: 'copy-connection-menu', disabled: none, hint: none ? 'Open another workspace first' : undefined, select: () => this.open(request) };
  }

  open(request: CopyConnectionRequest): void {
    const workspaceId = untracked(this.app.activeWorkspaceId);
    if (workspaceId) this.current.set({ ...request, workspaceId });
  }

  close(): void {
    this.current.set(null);
  }
}
