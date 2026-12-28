import { Injector, Service, effect, inject, runInInjectionContext, untracked } from '@angular/core';
import { QuiverError, parseDeepLink, toErrorPayload, type DeepLink, type RecentWorkspace, type WorkspaceInfo } from '@quiver/core';
import { AppState, DeepLinks, Dialogs, HostBridge, TabsState, type LinkTarget } from '@quiver/ui';
import { modules } from './modules';

/** The folders `git.repo.find` found for a repository. */
interface RepoFolders {
  open: WorkspaceInfo[];
  recent: RecentWorkspace[];
}

/** Another link was opened meanwhile, or the user went elsewhere: this one is dropped without a word. */
class Superseded extends Error {}

/**
 * Opens the `quiver://` links the system hands to Quiver: reads the link, finds the workspace it is for, waits for its
 * tabs to be restored and passes the item to the module that registered the target. Links come from anywhere, a web
 * page included, so a folder that is not open is only opened when the user says so, and a module only shows things
 * (see `LinkTarget`).
 */
@Service()
export class LinkOpener {
  private readonly app = inject(AppState);
  private readonly host = inject(HostBridge);
  private readonly tabs = inject(TabsState);
  private readonly dialogs = inject(Dialogs);
  private readonly links = inject(DeepLinks);
  private readonly injector = inject(Injector);
  private latest = 0;

  /** Register what the modules' links open; returns the function that takes them out. */
  register(): () => void {
    const targets = runInInjectionContext(this.injector, () => modules.map((m) => m.links?.() ?? {}));
    return this.links.register(Object.assign({}, ...targets) as Record<string, LinkTarget>);
  }

  /** Open the link that waits in the host, if one does. */
  async take(): Promise<void> {
    const { url } = await this.host.invoke<{ url: string | null }>('link.take', {}, null);
    if (url) await this.open(url);
  }

  async open(url: string): Promise<void> {
    const turn = ++this.latest;
    const current = () => {
      if (turn !== this.latest) throw new Superseded();
    };
    try {
      const link = parseDeepLink(url);
      const target = this.links.target(link.target);
      if (!target) throw new QuiverError('NOT_FOUND', `This Quiver does not know how to open "${link.target}". A newer version may.`);
      if (target.item && !link.id) throw new QuiverError('INVALID_INPUT', 'The link does not say which item to open.');
      const params = checkedParams(target, link.params);
      const workspaceId = await this.workspaceOf(link, current);
      current();
      this.app.activeWorkspaceId.set(workspaceId);
      // Restoring a workspace's tabs replaces the ones it has, so a tab opened before that would be gone.
      await this.when(() => this.tabs.scope(workspaceId).hydrated);
      const item = link.id && target.find ? await target.find(link.id) : { id: link.id ?? '' };
      current();
      // Tabs open in the workspace on screen: not in another one the user turned to meanwhile.
      if (untracked(this.app.activeWorkspaceId) !== workspaceId) return;
      this.app.setActiveModule(link.target.split('.')[0]);
      target.open(item, params);
    } catch (err) {
      if (err instanceof Superseded) return;
      await this.dialogFree();
      await this.dialogs.notice({ title: 'The link could not be opened', message: toErrorPayload(err).message });
    }
  }

  /** The workspace a link is for: the one on screen when it fits, else another open one, else a recent folder the user agrees to open. */
  private async workspaceOf(link: DeepLink, current: () => void): Promise<string> {
    const active = untracked(this.app.activeWorkspaceId);
    let folders: RepoFolders;
    let missing: string;
    if (link.repo) {
      folders = await this.host.invoke<RepoFolders>('git.repo.find', { repo: link.repo }, null);
      missing = `It is for ${link.repo}, and no folder opened in Quiver is a clone of it. Open the project's folder, then the link again.`;
    } else if (link.workspace) {
      const is = (w: WorkspaceInfo) => w.id === link.workspace;
      folders = { open: untracked(this.app.workspaces).filter(is), recent: (await this.host.invoke<RecentWorkspace[]>('workspace.recent', {}, null)).filter(is) };
      missing = 'It is for a project without a git remote, and only works on the machine it was copied on. If this is that machine, open the project’s folder, then the link again.';
    } else throw new QuiverError('INVALID_INPUT', 'The link does not say which project it is for.');
    const open = folders.open.find((w) => w.id === active) ?? folders.open[0];
    if (open) return open.id;
    const recent = folders.recent[0];
    if (!recent) throw new QuiverError('NOT_FOUND', missing);
    await this.dialogFree();
    current();
    if (!(await this.dialogs.confirm({ title: `Open ${recent.name}?`, message: `A link leads to this project, which is not open:\n${recent.path}`, confirmLabel: 'Open project' }))) throw new Superseded();
    current();
    return (await this.host.invoke<WorkspaceInfo>('workspace.open', { path: recent.path }, null)).id;
  }

  /** A link must not take the place of a question the user is being asked. */
  private dialogFree(): Promise<void> {
    return this.when(() => this.dialogs.pending() === null);
  }

  private when(ready: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const ref = effect(
        () => {
          if (!ready()) return;
          ref.destroy();
          resolve();
        },
        { injector: this.injector },
      );
    });
  }
}

function checkedParams(target: LinkTarget, params: Record<string, string>): unknown {
  if (!target.params) return {};
  const checked = target.params.safeParse(params);
  if (checked.success) return checked.data;
  const { path, message } = checked.error.issues[0];
  throw new QuiverError('INVALID_INPUT', path.length ? `Its parameter "${path.join('.')}" is not right: ${message}` : message);
}
