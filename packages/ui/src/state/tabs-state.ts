import { Service, computed, linkedSignal, signal, untracked, type Signal, type WritableSignal } from '@angular/core';
import { moveItem, newId } from '@quiver/core';

export interface Tab {
  id: string;
  /** Registered by a module (or the shell) as `<module>.<kind>`. */
  type: string;
  title: string;
  /** Free-form payload the tab component reads, e.g. `{ requestId }`. */
  data?: Record<string, unknown>;
  dirty?: boolean;
  /**
   * Opened by a `quiver://` link, and not yet loaded by the user: a tab that reaches a server when it opens waits while
   * this is set (see `HeldNotice`). Any web page can fire a link, so it must not make Quiver connect.
   */
  held?: boolean;
}

export interface TabScope {
  tabs: Tab[];
  activeTabId: string | null;
  /** Whether persisted tabs were restored for this scope. */
  hydrated: boolean;
}

/** Shared frozen instance, so a scope that has no tabs yet reads the same value every time. */
const EMPTY_SCOPE: TabScope = Object.freeze({ tabs: [], activeTabId: null, hydrated: false }) as TabScope;

/**
 * Stable identity for "one tab per item" behaviour. `data.copy` tells a further tab of the same item apart: one a link
 * opened beside a tab that shows something else of it (`DeepLinks.openTab`).
 */
export function singletonKey(tab: Pick<Tab, 'type' | 'data'>): string {
  const key = tab.data && ('id' in tab.data ? tab.data.id : (tab.data.key ?? ''));
  const copy = tab.data?.copy;
  return `${tab.type}:${String(key ?? '')}${typeof copy === 'string' ? `#${copy}` : ''}`;
}

/**
 * A control of a tab that starts as the tab's data says (what a link asked for), and is the user's from then on. Other
 * changes to the tab, such as its title or `held`, leave it alone.
 */
export function tabSignal<T>(tab: Signal<Tab>, read: (data: Record<string, unknown>) => T): WritableSignal<T> {
  const given = computed(() => read(tab().data ?? {}), { equal: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
  return linkedSignal(given);
}

/**
 * A control of a tab that is opened once and holds the user's edits, so a link or a menu changes it in place. Each ask
 * comes with a new `data.nonce`; one that `read` finds nothing in leaves the control as it is.
 */
export function askedSignal<T>(tab: Signal<Tab>, read: (data: Record<string, unknown>) => T | undefined, fallback: T): WritableSignal<T> {
  return linkedSignal<unknown, T>({
    source: () => tab().data?.['nonce'],
    computation: (_nonce, previous) => untracked(() => read(tab().data ?? {})) ?? previous?.value ?? fallback,
  });
}

/** The text a tab's data holds under `key`, for `tabSignal`. */
export function tabText(key: string, fallback = ''): (data: Record<string, unknown>) => string {
  return (data) => (typeof data[key] === 'string' ? data[key] : fallback);
}

/** The one of `options` a tab's data holds under `key`, for `tabSignal`. */
export function tabChoice<const T extends string>(key: string, options: readonly T[], fallback: T): (data: Record<string, unknown>) => T {
  return (data) => options.find((option) => option === data[key]) ?? fallback;
}

/** The open tabs of every scope (each workspace, plus the global scope). */
@Service()
export class TabsState {
  private readonly state = signal<Record<string, TabScope>>({});

  readonly scopes = this.state.asReadonly();

  /** The tabs of one scope; reactive when read in a template or computed. */
  scope(scope: string): TabScope {
    return this.state()[scope] ?? EMPTY_SCOPE;
  }

  openTab(scope: string, tab: Omit<Tab, 'id'> & { id?: string }, options?: { singletonKey?: string }): Tab {
    const current = untracked(this.state)[scope] ?? EMPTY_SCOPE;
    if (options?.singletonKey) {
      const existing = current.tabs.find((t) => singletonKey(t) === options.singletonKey);
      if (existing) {
        // Opened by the user this time, so what a link left waiting loads.
        const shown = existing.held && !tab.held ? { ...existing, held: false } : existing;
        this.withScope(scope, (sc) => ({ ...sc, tabs: shown === existing ? sc.tabs : sc.tabs.map((t) => (t.id === shown.id ? shown : t)), activeTabId: shown.id }));
        return shown;
      }
    }
    const created: Tab = { ...tab, id: tab.id ?? newId() };
    this.withScope(scope, (sc) => ({ ...sc, tabs: [...sc.tabs, created], activeTabId: created.id }));
    return created;
  }

  closeTab(scope: string, id: string): void {
    this.withScope(scope, (sc) => {
      const index = sc.tabs.findIndex((t) => t.id === id);
      if (index < 0) return sc;
      const tabs = sc.tabs.filter((t) => t.id !== id);
      let activeTabId = sc.activeTabId;
      if (activeTabId === id) activeTabId = tabs[Math.min(index, tabs.length - 1)]?.id ?? null;
      return { ...sc, tabs, activeTabId };
    });
  }

  closeOthers(scope: string, id: string): void {
    this.withScope(scope, (sc) => ({ ...sc, tabs: sc.tabs.filter((t) => t.id === id), activeTabId: id }));
  }

  closeAll(scope: string): void {
    this.withScope(scope, (sc) => ({ ...sc, tabs: [], activeTabId: null }));
  }

  setActiveTab(scope: string, id: string | null): void {
    this.withScope(scope, (sc) => ({ ...sc, activeTabId: id }));
  }

  /** Reorder: the tab ends up at index `to`. */
  moveTab(scope: string, id: string, to: number): void {
    this.withScope(scope, (sc) => {
      const from = sc.tabs.findIndex((t) => t.id === id);
      return from < 0 || from === to ? sc : { ...sc, tabs: moveItem(sc.tabs, from, to) };
    });
  }

  updateTab(scope: string, id: string, patch: Partial<Tab>): void {
    this.withScope(scope, (sc) => ({ ...sc, tabs: sc.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));
  }

  hydrate(scope: string, tabs: Tab[], activeTabId: string | null): void {
    this.withScope(scope, () => ({ tabs, activeTabId: activeTabId ?? tabs[0]?.id ?? null, hydrated: true }));
  }

  /** Close the tabs that match, e.g. after deleting the item they show. */
  closeWhere(scope: string, predicate: (tab: Tab) => boolean): void {
    this.withScope(scope, (sc) => {
      const tabs = sc.tabs.filter((t) => !predicate(t));
      const activeTabId = tabs.some((t) => t.id === sc.activeTabId) ? sc.activeTabId : (tabs[0]?.id ?? null);
      return { ...sc, tabs, activeTabId };
    });
  }

  private withScope(scope: string, fn: (current: TabScope) => TabScope): void {
    this.state.update((scopes) => {
      const current = scopes[scope] ?? EMPTY_SCOPE;
      const next = fn(current);
      return next === current ? scopes : { ...scopes, [scope]: next };
    });
  }
}
