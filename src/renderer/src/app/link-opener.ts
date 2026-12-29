import { Injector, Service, effect, inject, runInInjectionContext, untracked } from '@angular/core';
import { QuiverError, parseDeepLink, toErrorPayload, type DeepLink, type RecentWorkspace, type WorkspaceInfo } from '@quiver/core';
import { AppState, DeepLinks, Dialogs, HostBridge, LinkItemIdSchema, checkLinkPart, readLinkParams, type LinkTarget } from '@quiver/ui';
import { moduleById, modules, preload, tabLoader } from './modules';
import { ShellPersistence } from './persistence';
import { shellLinks } from './shell-links';

/** The folders `git.repo.find` found for a repository. */
interface RepoFolders {
  open: WorkspaceInfo[];
  recent: RecentWorkspace[];
  /** When none has it: the paths of those that could not be reached, so nobody knows. */
  unanswered?: string[];
}

/** The user said no, or went elsewhere meanwhile: the link is dropped without a word. */
class Dropped extends Error {}

/**
 * Opens the `quiver://` links the system hands to Quiver: reads the link, finds the workspace it is for, waits for its
 * tabs to be restored and passes the item to the module that registered the target. Links come from anywhere, a web
 * page included, so Quiver leaves the project on screen only when the user says so, and a module only shows things (see
 * `LinkTarget`).
 */
@Service()
export class LinkOpener {
  private readonly app = inject(AppState);
  private readonly host = inject(HostBridge);
  private readonly dialogs = inject(Dialogs);
  private readonly links = inject(DeepLinks);
  private readonly persistence = inject(ShellPersistence);
  private readonly injector = inject(Injector);
  private busy = false;
  /** A link came while another was being opened. */
  private more = false;
  /** A link that did not wait in the host (`openUrl`), until its turn; the last one, as there. */
  private given: string | null = null;

  /** Register what the modules' links open; returns the function that takes them out. */
  register(): () => void {
    const targets = runInInjectionContext(this.injector, () => [shellLinks(), ...modules.map((m) => m.links?.() ?? {})]);
    return this.links.register(Object.assign({}, ...targets) as Record<string, LinkTarget>);
  }

  /**
   * Open a link that was pasted into Quiver, or taken from the host already. It gets the questions of any other: the
   * user pasted it, but someone else wrote it.
   */
  openUrl(url: string): Promise<void> {
    this.given = url;
    return this.take();
  }

  /**
   * Open the link that waits in the host, if one does. One at a time, so two never ask or switch at once: those that
   * come meanwhile wait in the host, which keeps the last.
   */
  async take(): Promise<void> {
    this.more = true;
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.more) {
        this.more = false;
        const given = this.given;
        this.given = null;
        if (given) await this.open(given);
        const { url } = await this.host.invoke<{ url: string | null }>('link.take', {}, null);
        if (url) await this.open(url);
      }
    } finally {
      this.busy = false;
    }
  }

  private async open(url: string): Promise<void> {
    try {
      const link = parseDeepLink(url);
      const target = this.links.target(link.target);
      if (!target) throw new QuiverError('NOT_FOUND', `This Quiver does not know how to open "${link.target}". A newer version may.`);
      if (target.item !== 'optional' && target.item !== (link.id !== null)) throw new QuiverError('INVALID_INPUT', target.item ? 'The link does not say which item to open.' : 'The link names an item where there is none.');
      // All that can be wrong with the link itself is known before anything on screen changes.
      if (link.id !== null) checkLinkPart(target.id ?? LinkItemIdSchema, link.id, 'Its id');
      const params = readLinkParams(target, link.params);
      // Start loading the local JS chunks for the tab (and sidebar when it will switch) while IPC or a question runs.
      const loader = tabLoader(link.target);
      if (loader) void preload(loader);
      if (!target.connects) {
        const mod = moduleById(link.target.split('.')[0]);
        if (mod) void preload(mod.sidebar);
      }
      if (target.global) return await this.openHere(link, target, params);
      const { workspaceId, agreed } = await this.workspaceOf(link);
      // Only hydrate tabs in parallel with `target.find` when this workspace is already on screen or the user already
      // agreed to open it; never start reading another project's state before the user agrees.
      const mayHydrate = agreed || untracked(this.app.activeWorkspaceId) === workspaceId;
      const hydrating = mayHydrate ? this.persistence.ensureTabsHydrated(workspaceId) : null;
      const item = target.find ? await target.find(link.id ?? '', workspaceId, params) : { id: link.id ?? '' };
      if (!agreed) await this.askToSwitch(workspaceId);
      // Hydrate the workspace's tabs before switching to it so the previous active tab is never mounted for a frame.
      const beforeSwitch = untracked(this.app.activeWorkspaceId);
      const restored = await (hydrating ?? this.persistence.ensureTabsHydrated(workspaceId));
      // Closed or closing, or the user switched somewhere else while tabs were restoring.
      if (!restored || !untracked(this.app.workspaces).some((w) => w.id === workspaceId)) return;
      if (untracked(this.app.activeWorkspaceId) !== beforeSwitch && untracked(this.app.activeWorkspaceId) !== workspaceId) return;
      this.app.activeWorkspaceId.set(workspaceId);
      // At once, so a project shown for the first time does not bring up another module's sidebar meanwhile.
      if (!target.connects) this.app.setActiveModule(link.target.split('.')[0]);
      target.open(item, params);
    } catch (err) {
      if (err instanceof Dropped) return;
      await this.dialogFree();
      await this.dialogs.notice({ title: 'The link could not be opened', message: toErrorPayload(err).message });
    }
  }

  /** What belongs to the app opens where the user is, also with no project open. */
  private async openHere(link: DeepLink, target: LinkTarget, params: unknown): Promise<void> {
    const workspaceId = untracked(this.app.activeWorkspaceId);
    const item = target.find ? await target.find(link.id ?? '', workspaceId ?? '', params) : { id: link.id ?? '' };
    if (workspaceId && !(await this.persistence.ensureTabsHydrated(workspaceId))) return;
    if (untracked(this.app.activeWorkspaceId) !== workspaceId) return;
    const mod = moduleById(link.target.split('.')[0]);
    // Without a project, the sidebar of a module that needs one would only say so.
    if (mod && !target.connects && (workspaceId || mod.availability === 'always')) this.app.setActiveModule(mod.id);
    target.open(item, params);
  }

  /**
   * The workspace a link is for: the one on screen when it fits, else another open one, else a recent folder, which is
   * opened here once the user has agreed.
   */
  private async workspaceOf(link: DeepLink): Promise<{ workspaceId: string; agreed: boolean }> {
    let folders: RepoFolders;
    let missing: string;
    if (link.repo) {
      folders = await this.host.invoke<RepoFolders>('git.repo.find', { repo: link.repo, prefer: untracked(this.app.activeWorkspaceId) }, null);
      const silent = folders.unanswered ?? [];
      missing = silent.length
        ? `It is for ${link.repo}. Quiver could not tell whether you have it, because this could not be reached:\n${silent.slice(0, 3).join('\n')}${silent.length > 3 ? `\nand ${silent.length - 3} more` : ''}\nCheck that the drive is connected, then open the link again.`
        : `It is for ${link.repo}, and no folder opened in Quiver is a clone of it. Open the project's folder, then the link again.`;
    } else if (link.workspace) {
      const is = (w: WorkspaceInfo) => w.id === link.workspace;
      folders = { open: untracked(this.app.workspaces).filter(is), recent: (await this.host.invoke<RecentWorkspace[]>('workspace.recent', {}, null)).filter(is) };
      missing = 'It is for a project without a git remote, and only works on the machine it was copied on. If this is that machine, open the project’s folder, then the link again.';
    } else throw new QuiverError('INVALID_INPUT', 'The link does not say which project it is for.');
    const active = untracked(this.app.activeWorkspaceId);
    const open = folders.open.find((w) => w.id === active) ?? folders.open[0];
    if (open) return { workspaceId: open.id, agreed: false };
    const recent = folders.recent[0];
    if (!recent) throw new QuiverError('NOT_FOUND', missing);
    await this.dialogFree();
    if (!(await this.dialogs.confirm({ title: `Open ${recent.name}?`, message: `A link leads to this project, which is not open:\n${recent.path}`, confirmLabel: 'Open project' }))) throw new Dropped();
    return { workspaceId: (await this.host.invoke<WorkspaceInfo>('workspace.open', { path: recent.path }, null)).id, agreed: true };
  }

  /**
   * Another project coming on screen loads the tabs and the sidebar left open in it, which may connect, and agents that
   * follow the window work in it from then on. A link must not do that by itself.
   */
  private async askToSwitch(workspaceId: string): Promise<void> {
    if (untracked(this.app.activeWorkspaceId) === workspaceId) return;
    await this.dialogFree();
    const workspace = untracked(this.app.workspaces).find((w) => w.id === workspaceId);
    if (!workspace || untracked(this.app.activeWorkspaceId) === workspaceId) return;
    const message = `A link leads to this project. Going there loads the tabs you left open in it, as switching to it does:\n${workspace.path}`;
    if (!(await this.dialogs.confirm({ title: `Go to ${workspace.name}?`, message, confirmLabel: 'Go to project' }))) throw new Dropped();
  }

  /** A link must not take the place of a question the user is being asked. */
  private dialogFree(): Promise<void> {
    if (untracked(this.dialogs.pending) === null) return Promise.resolve();
    return new Promise((resolve) => {
      const ref = effect(
        () => {
          if (this.dialogs.pending() !== null) return;
          ref.destroy();
          resolve();
        },
        { injector: this.injector },
      );
    });
  }
}
