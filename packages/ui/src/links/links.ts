import { DestroyRef, Service, inject, signal, untracked, type Signal } from '@angular/core';
import { DEEP_LINK_MAX_LENGTH, DEEP_LINK_RESERVED, QuiverError, formatDeepLink } from '@quiver/core';
import type { z } from 'zod';
import type { ContextMenuItem } from '../context-menu/context-menu';
import { HostBridge } from '../host/host-bridge';
import { AppState } from '../state/app-state';
import type { Tab } from '../state/tabs-state';
import { Toasts } from '../toasts/toasts';

/** The parameters of a link as they are written: text, or left out. */
export type LinkParams = Record<string, string | undefined>;

/**
 * Something a `quiver://` link opens. The module says which parameters it takes and what opening means; the shell has
 * parsed the link, found its project and checked the parameters against `params` before it calls anything here.
 *
 * Any web page can fire a link, so opening one only shows something: it reads what its id names and never sends, runs,
 * starts, connects or saves anything, nor runs text that came with it (a query, a filter).
 */
export interface LinkTarget<P = unknown, T = unknown> {
  /** Whether a link names an item (`quiver://open/<target>/<id>`) or the target alone. */
  item: boolean;
  /** What an id must look like, for one that `find` does not look up. */
  id?: z.ZodType<string>;
  /**
   * The module's tabs or sidebar reach a server by being shown. `open` must leave its tab waiting for the user
   * (`Tab.held`), and the shell leaves the sidebar as it is: its expanded nodes would connect.
   */
  connects?: boolean;
  /** An object schema over text. Parameters it does not know are ignored, so links from a newer Quiver still open. */
  params?: z.ZodType<P, LinkParams>;
  /**
   * Read the item from the host; one that is not there throws, and the user is told. Without it `open` gets just the id.
   * The workspace is not on screen yet, so it goes with every command.
   */
  find?(id: string, workspaceId: string): Promise<T>;
  /** Show it in the active workspace. */
  open(item: T, params: P): void;
  /** The link of an open tab of this type, from its data; null when it shows something no link can name (a draft, a stash). */
  ofTab?(data: Record<string, unknown>): { id?: string; params?: LinkParams } | null;
}

/** Declares a target with its parameters and item typed. */
export function linkTarget<P = Record<string, never>, T extends { id: string } = { id: string }>(target: LinkTarget<P, T>): LinkTarget {
  return target as unknown as LinkTarget;
}

/** The `ofTab` of a tab whose data holds the id of a saved item under `id`. */
export function tabId(data: Record<string, unknown>): { id: string } | null {
  return typeof data['id'] === 'string' && data['id'] ? { id: data['id'] } : null;
}

export interface LinkSource {
  /** A registered target; named like the tab type it opens. */
  target: string;
  id?: string;
  params?: LinkParams;
}

/** The link targets of every module, and the links written to them. */
@Service()
export class DeepLinks {
  private readonly host = inject(HostBridge);
  private readonly app = inject(AppState);
  private readonly toasts = inject(Toasts);
  private readonly list = signal<ReadonlyMap<string, LinkTarget>>(new Map());
  private readonly views = new Set<{ tab: Signal<Tab>; params: () => LinkParams }>();

  register(targets: Record<string, LinkTarget>): () => void {
    this.list.update((list) => new Map([...list, ...Object.entries(targets)]));
    return () => this.list.update((list) => new Map([...list].filter(([name]) => !(name in targets))));
  }

  target(name: string): LinkTarget | undefined {
    return untracked(this.list).get(name);
  }

  /** What an open tab adds to its link (see `injectTabLink`). */
  addView(view: { tab: Signal<Tab>; params: () => LinkParams }): () => void {
    this.views.add(view);
    return () => this.views.delete(view);
  }

  /** The link of an open tab, with what it shows now; null when it has none. */
  ofTab(tab: Tab): LinkSource | null {
    const own = this.target(tab.type)?.ofTab?.(tab.data ?? {});
    if (!own) return null;
    const view = [...this.views].find((v) => untracked(v.tab).id === tab.id);
    return { target: tab.type, id: own.id, params: { ...own.params, ...(view && untracked(view.params)) } };
  }

  /** "Copy link" of an item, for its menu. */
  menuItem(source: LinkSource): ContextMenuItem {
    return { label: 'Copy link', testId: 'copy-link', select: () => void this.copy(source) };
  }

  /**
   * Copy the link of something in the active workspace. It names the project by its git remote, so it works for
   * everyone who has the project; without one it can only name this machine's workspace, and the notice says so.
   */
  async copy(source: LinkSource): Promise<void> {
    try {
      const workspace = untracked(this.app.activeWorkspaceId);
      if (!workspace) throw new QuiverError('NO_WORKSPACE', 'Open a workspace first');
      const { repo } = await this.host.invoke<{ repo: string | null }>('git.repo.get', {}, workspace);
      const { target, id, params } = source;
      const reserved = Object.keys(params ?? {}).find((key) => (DEEP_LINK_RESERVED as readonly string[]).includes(key));
      if (reserved) throw new QuiverError('INTERNAL', `The link target ${target} uses ${reserved}, which every link has`);
      const link = formatDeepLink({ target, id, params, ...(repo ? { repo } : { workspace }) });
      if (link.length > DEEP_LINK_MAX_LENGTH) throw new QuiverError('INVALID_INPUT', 'This is too long for a link');
      this.toasts.copy(link, repo ? 'Link copied' : 'Link copied. It only works on this machine: the project has no git remote');
    } catch (err) {
      this.toasts.error(err);
    }
  }
}

/** From a tab component: what Copy link adds to the tab's link for what is on screen, such as the view picked. */
export function injectTabLink(tab: Signal<Tab>, params: () => LinkParams): void {
  inject(DestroyRef).onDestroy(inject(DeepLinks).addView({ tab, params }));
}
