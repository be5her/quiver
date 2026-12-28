import type { InputSignal, Type } from '@angular/core';
import type { IconNode } from './icon/icon';
import type { LinkTarget } from './links/links';
import type { UIAction } from './state/ui-actions';
import type { Tab } from './state/tabs-state';

/** What every tab component receives from the shell. */
export interface TabComponent {
  readonly tab: InputSignal<Tab>;
  /** Scope key the tab lives in (workspace id or the global scope). */
  readonly scope: InputSignal<string>;
}

/**
 * Loads a component when it is first shown, so the first screen does not wait for every module's code:
 * `() => import('./query-tab').then((m) => m.QueryTab)`.
 */
export type ComponentLoader<T = unknown> = () => Promise<Type<T>>;

/**
 * The renderer half of a module. The shell reads this to draw the activity bar and the sidebar,
 * and to resolve tab components by type. This is also the future plugin contract.
 */
export interface ModuleUI {
  id: string;
  title: string;
  icon: IconNode;
  /** Sort position in the activity bar. */
  order: number;
  /** `workspace` modules are disabled until a folder is open. */
  availability: 'workspace' | 'always';
  sidebar: ComponentLoader;
  /** Tab components keyed by full tab type, e.g. `api.request`. */
  tabs: Record<string, ComponentLoader<TabComponent>>;
  /** Palette entries. Called once in an injection context, so the actions can inject the module's services. */
  actions?: () => UIAction[];
  /**
   * What `quiver://` links open in this module, by target name, which is the type of the tab it opens. Called once in
   * an injection context like `actions`. Declare each with `linkTarget`; see the rules there on what opening may do.
   */
  links?: () => Record<string, LinkTarget>;
  /**
   * Status bar items: components the shell draws in the status bar, after the environment picker, in the activity
   * bar's order. They are drawn while the module is available (a workspace is open, for `workspace` modules) and shown
   * in the activity bar (or always, with `statusItemsWhenHidden`), render no inputs and live as long as that holds.
   * Each one reads its own data and renders nothing when it has nothing to say, so a quiet module leaves no trace; a
   * click usually opens the module's sidebar (`AppState.setActiveModule`, which works for a hidden module too). Keep
   * them to a word or two at the bar's text size.
   */
  statusItems?: Type<unknown>[];
  /**
   * Draw the status items also while the module is hidden from the activity bar: for what must not go unseen, such
   * as the Runner's processes, which an agent may start while the user has the Runner hidden.
   */
  statusItemsWhenHidden?: boolean;
}

export function defineModuleUI(mod: ModuleUI): ModuleUI {
  return mod;
}
