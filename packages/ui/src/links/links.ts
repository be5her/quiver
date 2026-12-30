import { DestroyRef, Service, inject, signal, untracked, type Signal } from '@angular/core';
import { DEEP_LINK_MAX_LENGTH, DEEP_LINK_RESERVED, QuiverError, REORDERING, brokenLinkParam, formatDeepLink, newId, parseDeepLink, readLinkValues, toErrorPayload } from '@quiver/core';
import { z } from 'zod';
import type { ContextMenuItem } from '../context-menu/context-menu';
import { HostBridge } from '../host/host-bridge';
import { AppState } from '../state/app-state';
import { TabsState, singletonKey, type Tab } from '../state/tabs-state';
import { Toasts } from '../toasts/toasts';

/** The parameters of a link as they are written: text, or left out. */
export type LinkParams = Record<string, string | undefined>;

/** The id of a saved item, which is the name of its file. Anything else is not looked up, nor repeated in a message. */
export const LinkItemIdSchema = z.string().regex(/^[\w.-]{1,128}$/, 'it is not the id of an item');

/** A whole number of a link, from 1. */
export const LinkNumberSchema = z.string().regex(/^[1-9]\d{0,8}$/, 'it is not a number from 1').transform(Number);

/** Names and values in one parameter (`writeLinkValues`). */
export const LinkValuesSchema = z.string().transform((text, ctx) => {
  const values = readLinkValues(text);
  if (values) return values;
  ctx.addIssue({ code: 'custom', message: 'it is not a list of names and values' });
  return z.NEVER;
});

/** A list or an object of a link, written as JSON. An escape in it (`\u202e`) gets past the check of the link itself, so its texts are checked again. */
export function linkJson<T>(schema: z.ZodType<T>) {
  return z.string().transform((text, ctx): T => {
    try {
      let hidden = false;
      const value: unknown = JSON.parse(text, (key, item: unknown) => {
        hidden ||= [key, item].some((part) => typeof part === 'string' && (/\p{Cc}/u.test(part) || REORDERING.test(part)));
        return item;
      });
      const result = schema.safeParse(value);
      if (hidden) {
        ctx.addIssue({ code: 'custom', message: 'it holds characters that cannot be seen' });
        return z.NEVER;
      }
      if (result.success) return result.data;
    } catch {
      // Not JSON: the same answer.
    }
    ctx.addIssue({ code: 'custom', message: 'it is not written as it should be' });
    return z.NEVER;
  });
}

/** The text that a tab's data holds under a name, for `ofTab`; anything else is left out of the link. */
export function linkText(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

/**
 * Something a `quiver://` link opens. The module says which parameters it takes and what opening means; the shell has
 * parsed the link, found its project and checked the parameters against `params` before it calls anything here.
 *
 * Any web page can fire a link, so opening one only shows something: it reads what its id names and never sends, runs,
 * starts, connects or saves anything. A query or a filter that comes with it waits for the user (`Tab.held`), and may
 * only read: `find` or `params` refuse any other, so that a write is never one click away.
 */
export interface LinkTarget<P = unknown, T = unknown> {
  /** Whether a link names an item (`quiver://open/<target>/<id>`), the target alone, or either. */
  item: boolean | 'optional';
  /** What an id must look like, for one that `find` does not look up. */
  id?: z.ZodType<string>;
  /**
   * The module's tabs or sidebar reach a server by being shown. `open` must leave such a tab waiting for the user
   * (`Tab.held`), and the shell leaves the sidebar as it is: its expanded nodes would connect.
   */
  connects?: boolean;
  /**
   * It belongs to the app, not to a project: its links name none, and open where the user is. Without a workspace open
   * `find` gets '' for one.
   */
  global?: boolean;
  /** An object schema over text. Parameters it does not know are ignored, so links from a newer Quiver still open. */
  params?: z.ZodType<P, LinkParams>;
  /** The parameters that may have several lines, such as a query. */
  lines?: readonly string[];
  /**
   * Read the item from the host, and check what only it can tell about the parameters; what is not there or not right
   * throws, and the user is told. Without it `open` gets just the id, which is '' when the link has none. The workspace
   * is not on screen yet, so it goes with every command. Copy link asks it too, so it never writes a link that would be
   * refused.
   */
  find?(id: string, workspaceId: string, params: P): Promise<T>;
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

/** Read the parameters of a link as its target takes them, or throw INVALID_INPUT naming the one that is wrong. */
export function readLinkParams(target: LinkTarget, params: LinkParams): unknown {
  const broken = brokenLinkParam(params, target.lines);
  if (broken) throw new QuiverError('INVALID_INPUT', `Its parameter "${broken}" is not right: it has more than one line`);
  return target.params ? checkLinkPart(target.params, params, 'Its parameter') : {};
}

export function checkLinkPart(schema: z.ZodType, value: unknown, what: string): unknown {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const { path, message } = result.error.issues[0];
  throw new QuiverError('INVALID_INPUT', `${what}${path.length ? ` "${path.join('.')}"` : ''} is not right: ${message}`);
}

/** Without the parameters that are left out, and with the line breaks a link has. */
function written(params: LinkParams | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(params ?? {}).flatMap(([key, value]) => (value ? [[key, value.replace(/\r\n?/g, '\n')]] : [])));
}

/** Whether two links open the same thing. */
function sameLink(a: LinkSource, b: LinkSource): boolean {
  const flat = ({ target, id, params }: LinkSource) => JSON.stringify([target, id ?? '', Object.entries(written(params)).sort(([x], [y]) => (x < y ? -1 : 1))]);
  return flat(a) === flat(b);
}

export interface LinkSource {
  /** A registered target; named like the tab type it opens. */
  target: string;
  id?: string;
  params?: LinkParams;
  /** What is on screen cannot be put in a link; Copy link says why. */
  problem?: string;
}

/** What a tab adds to its link for what is on screen, or why it cannot have one. */
export type LinkView = LinkParams | { cannot: string };

function cannotLink(view: LinkView): view is { cannot: string } {
  return 'cannot' in view && typeof view.cannot === 'string';
}

/** The link targets of every module, and the links written to them. */
@Service()
export class DeepLinks {
  private readonly host = inject(HostBridge);
  private readonly app = inject(AppState);
  private readonly tabs = inject(TabsState);
  private readonly toasts = inject(Toasts);
  private readonly list = signal<ReadonlyMap<string, LinkTarget>>(new Map());
  private readonly views = new Set<{ tab: Signal<Tab>; params: () => LinkView }>();

  register(targets: Record<string, LinkTarget>): () => void {
    this.list.update((list) => new Map([...list, ...Object.entries(targets)]));
    return () => this.list.update((list) => new Map([...list].filter(([name]) => !(name in targets))));
  }

  target(name: string): LinkTarget | undefined {
    return untracked(this.list).get(name);
  }

  /** What an open tab adds to its link (see `injectTabLink`). */
  addView(view: { tab: Signal<Tab>; params: () => LinkView }): () => void {
    this.views.add(view);
    return () => this.views.delete(view);
  }

  /** The link of an open tab, with what it shows now; null when it has none. */
  ofTab(tab: Tab): LinkSource | null {
    const own = this.target(tab.type)?.ofTab?.(tab.data ?? {});
    if (!own) return null;
    const view = [...this.views].find((v) => untracked(v.tab).id === tab.id);
    const shown = view ? untracked(view.params) : {};
    if (cannotLink(shown)) return { target: tab.type, id: own.id, problem: shown.cannot };
    return { target: tab.type, id: own.id, params: { ...own.params, ...shown } };
  }

  /**
   * Show what a link names, for an `open` whose tab has a state of its own (a filter, a query, a page). A tab that
   * shows just that already comes up as it is; any other is left alone, and the link gets a tab beside it.
   */
  openTab(tab: Omit<Tab, 'id'>): Tab {
    const scope = untracked(this.app.scope);
    const { tabs } = untracked(() => this.tabs.scope(scope));
    const own = this.target(tab.type)?.ofTab?.(tab.data ?? {});
    const same = own && tabs.find((t) => {
      const shown = t.type === tab.type && this.ofTab(t);
      return shown && !shown.problem && sameLink(shown, { target: tab.type, ...own });
    });
    if (same) {
      this.tabs.setActiveTab(scope, same.id);
      return same;
    }
    const taken = tabs.some((t) => singletonKey(t) === singletonKey(tab));
    return this.tabs.openTab(scope, taken ? { ...tab, data: { ...tab.data, copy: newId() } } : tab);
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
      const { target, id } = source;
      if (source.problem) throw new QuiverError('INVALID_INPUT', `This cannot be a link: ${source.problem}.`);
      const global = this.target(target)?.global === true;
      const workspace = untracked(this.app.activeWorkspaceId);
      if (!workspace && !global) throw new QuiverError('NO_WORKSPACE', 'Open a workspace first');
      const params = written(source.params);
      await this.check({ target, id, params }, workspace ?? '');
      const { repo } = workspace && !global ? await this.host.invoke<{ repo: string | null }>('git.repo.get', {}, workspace) : { repo: null };
      const reserved = Object.keys(params).find((key) => (DEEP_LINK_RESERVED as readonly string[]).includes(key));
      if (reserved) throw new QuiverError('INTERNAL', `The link target ${target} uses ${reserved}, which every link has`);
      const link = formatDeepLink({ target, id, params, ...(global ? {} : repo ? { repo } : { workspace }) });
      if (link.length > DEEP_LINK_MAX_LENGTH) throw new QuiverError('INVALID_INPUT', 'This is too long for a link');
      // Read back as it will be when it is opened, which also finds what only the link as a whole can have wrong.
      await this.linkable(() => parseDeepLink(link));
      this.toasts.copy(link, repo || global ? 'Link copied' : 'Link copied. It only works on this machine: the project has no git remote');
    } catch (err) {
      this.toasts.error(err);
    }
  }

  /** Refuse to write a link that opening would refuse, such as one with a query that writes. */
  private async check({ target: name, id, params }: LinkSource, workspaceId: string): Promise<void> {
    const target = this.target(name);
    if (!target) return;
    await this.linkable(async () => target.find?.(id ?? '', workspaceId, readLinkParams(target, params ?? {})));
  }

  private async linkable(check: () => unknown): Promise<void> {
    try {
      await check();
    } catch (err) {
      throw new QuiverError('INVALID_INPUT', `This cannot be a link. ${toErrorPayload(err).message}`);
    }
  }
}

/** From a tab component: what Copy link adds to the tab's link for what is on screen, such as the view picked. */
export function injectTabLink(tab: Signal<Tab>, params: () => LinkView): void {
  inject(DestroyRef).onDestroy(inject(DeepLinks).addView({ tab, params }));
}
