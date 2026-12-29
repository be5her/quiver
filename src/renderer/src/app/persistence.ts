import { DestroyRef, Service, effect, inject, untracked } from '@angular/core';
import { restorableTabs } from '@quiver/core';
import { AppState, HostBridge, TabsState, TreeState, type Tab } from '@quiver/ui';

interface PersistedTabs {
  tabs: Tab[];
  activeTabId: string | null;
}

const TABS_KEY = 'ui.tabs';
const TREE_KEY = 'ui.tree';
const SAVE_DELAY = 400;

function stripDraft(data: Record<string, unknown>): Record<string, unknown> {
  if (!('draft' in data)) return data;
  const { draft: _draft, ...rest } = data;
  return rest;
}

/**
 * Each workspace's tabs and open sidebar nodes, kept per machine under `.quiver/local`: restored when
 * the workspace is shown for the first time, and written back (debounced) whenever they change.
 * Global-scope tabs are not persisted.
 */
@Service()
export class ShellPersistence {
  private readonly app = inject(AppState);
  private readonly host = inject(HostBridge);
  private readonly tabs = inject(TabsState);
  private readonly tree = inject(TreeState);
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly hydratingTabs = new Map<string, Promise<void>>();

  constructor() {
    inject(DestroyRef).onDestroy(() => this.timers.forEach((t) => clearTimeout(t)));
    this.restoreTabs();
    this.saveTabs();
    this.restoreTree();
    this.saveTree();
  }

  /**
   * Restore a workspace's tabs unless they are; shares one read with the effect that does it for the workspace on
   * screen. One closed meanwhile is left alone: its tabs would count as restored, and as none, when it opens again.
   */
  ensureTabsHydrated(id: string): Promise<void> {
    const wanted = () => !this.tabs.scope(id).hydrated && this.app.workspaces().some((w) => w.id === id);
    if (untracked(() => this.tabs.scope(id)).hydrated) return Promise.resolve();
    let pending = this.hydratingTabs.get(id);
    if (!pending) {
      pending = this.host
        .invoke<{ value: PersistedTabs | null }>('workspace.state.get', { key: TABS_KEY }, id)
        .then(({ value }) => {
          if (!untracked(wanted)) return;
          // Drafts (history replays and quick requests) are not persisted, so drop tabs that would load nothing.
          const { tabs, activeTabId } = restorableTabs(value?.tabs ?? [], value?.activeTabId ?? null);
          this.tabs.hydrate(id, tabs, activeTabId);
        })
        .catch(() => {
          if (untracked(wanted)) this.tabs.hydrate(id, [], null);
        })
        .finally(() => {
          if (this.hydratingTabs.get(id) === pending) this.hydratingTabs.delete(id);
        });
      this.hydratingTabs.set(id, pending);
    }
    return pending;
  }

  private restoreTabs(): void {
    effect(() => {
      const id = this.app.activeWorkspaceId();
      if (!id || untracked(() => this.tabs.scope(id)).hydrated) return;
      void this.ensureTabsHydrated(id);
    });
  }

  private saveTabs(): void {
    const seen = new Map<string, unknown>();
    effect(() => {
      const scopes = this.tabs.scopes();
      const workspaces = this.app.workspaces();
      for (const [scope, data] of Object.entries(scopes)) {
        if (!data.hydrated || seen.get(scope) === data) continue;
        seen.set(scope, data);
        if (!workspaces.some((w) => w.id === scope)) continue;
        const persisted: PersistedTabs = {
          tabs: data.tabs.map((t) => ({ ...t, data: t.data ? stripDraft(t.data) : undefined, dirty: undefined })),
          activeTabId: data.activeTabId,
        };
        this.later(`tabs:${scope}`, () => this.host.invoke('workspace.state.set', { key: TABS_KEY, value: persisted }, scope));
      }
    });
  }

  private restoreTree(): void {
    effect((onCleanup) => {
      const id = this.app.activeWorkspaceId();
      if (!id || untracked(this.tree.scopes)[id]?.hydrated) return;
      let cancelled = false;
      onCleanup(() => (cancelled = true));
      this.host
        .invoke<{ value: Record<string, boolean> | null }>('workspace.state.get', { key: TREE_KEY }, id)
        .then(({ value }) => {
          if (!cancelled) this.tree.hydrate(id, value && typeof value === 'object' ? value : {});
        })
        .catch(() => this.tree.hydrate(id, {}));
    });
  }

  private saveTree(): void {
    const seen = new Map<string, unknown>();
    effect(() => {
      const scopes = this.tree.scopes();
      const workspaces = this.app.workspaces();
      for (const [scope, data] of Object.entries(scopes)) {
        // Saving before the stored state is loaded would overwrite it with a partial one.
        if (!data.hydrated || seen.get(scope) === data) continue;
        seen.set(scope, data);
        if (!workspaces.some((w) => w.id === scope)) continue;
        this.later(`tree:${scope}`, () => this.host.invoke('workspace.state.set', { key: TREE_KEY, value: data.expanded }, scope));
      }
    });
  }

  private later(key: string, save: () => Promise<unknown>): void {
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        void save().catch(() => {});
      }, SAVE_DELAY),
    );
  }
}
