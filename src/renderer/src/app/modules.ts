import { signal, type Signal, type Type } from '@angular/core';
import { uiModules } from '@quiver/modules/ui';
import type { ComponentLoader, ModuleUI, TabComponent } from '@quiver/ui';

/** Tabs the shell itself owns, outside any module. */
const shellTabs: Record<string, ComponentLoader<TabComponent>> = {
  'shell.settings': () => import('./settings/settings-tab').then((m) => m.SettingsTab),
  'shell.agents': () => import('./agents/agent-activity-tab').then((m) => m.AgentActivityTab),
};

export const modules: ModuleUI[] = uiModules;

/** A component on its way: neither field while it loads. */
export interface Loadable<T> {
  component?: Type<T>;
  error?: string;
}

const loads = new Map<unknown, { state: Signal<Loadable<unknown>>; done: Promise<void> }>();

function ensureLoad<T>(loader: ComponentLoader<T>): { state: Signal<Loadable<unknown>>; done: Promise<void> } {
  let entry = loads.get(loader);
  if (!entry) {
    const loading = signal<Loadable<unknown>>({});
    const done = loader().then(
      (component) => loading.set({ component }),
      (err: unknown) => {
        console.error('[quiver] could not load a view', err);
        loading.set({ error: err instanceof Error ? err.message : String(err) });
      },
    );
    loads.set(loader, (entry = { state: loading, done }));
  }
  return entry;
}

/** The component behind a loader, loaded once and shared by every place that shows it. Reading it in a template redraws when it arrives. */
export function load<T>(loader: ComponentLoader<T>): Loadable<T> {
  return ensureLoad(loader).state() as Loadable<T>;
}

/** Start loading a view ahead of time without subscribing to its signal, so it is ready when first shown. */
export function preload<T>(loader: ComponentLoader<T>): Promise<void> {
  return ensureLoad(loader).done;
}

export function tabLoader(type: string): ComponentLoader<TabComponent> | undefined {
  return shellTabs[type] ?? modules.find((mod) => mod.tabs[type])?.tabs[type];
}

/** Load the views not shown yet while the window is idle, one at a time, so opening one later does not wait for its code. */
export async function preloadViews(): Promise<void> {
  const loaders = [...modules.map((m) => m.sidebar), ...Object.values(shellTabs), ...modules.flatMap((m) => Object.values(m.tabs))];
  for (const loader of loaders) {
    await new Promise<void>((resolve) => requestIdleCallback(() => resolve(), { timeout: 2000 }));
    await preload(loader);
  }
}

export function moduleById(id: string | undefined): ModuleUI | undefined {
  return modules.find((m) => m.id === id);
}
