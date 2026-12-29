import { DestroyRef, Service, effect, inject, untracked } from '@angular/core';
import { arrangeActivityBar, type GlobalConfig, type UpdateState, type WorkspaceInfo } from '@quiver/core';
import { AppState, GLOBAL_SCOPE, HostBridge, Theme, Toasts } from '@quiver/ui';
import { LinkOpener } from './link-opener';
import { modules, preloadViews } from './modules';
import { ShellPersistence } from './persistence';
import { ShellActions } from './shell-actions';
import { Updates } from './updates';

/**
 * Brings the shell up: loads what the host knows (config, commands, workspaces, MCP and updater
 * status), follows the host's events, and keeps the host told which workspace is on screen.
 */
@Service()
export class ShellStartup {
  private readonly app = inject(AppState);
  private readonly host = inject(HostBridge);
  private readonly theme = inject(Theme);
  private readonly updates = inject(Updates);
  private readonly actions = inject(ShellActions);
  private readonly toasts = inject(Toasts);
  private readonly links = inject(LinkOpener);
  private readonly destroyRef = inject(DestroyRef);
  /** What the host has announced already: newer than what `load` was answered. */
  private readonly heard = new Set<'mcp.status' | 'app.update' | 'link.opened'>();

  constructor() {
    inject(ShellPersistence);
    const offs = [
      this.host.on('workspace.changed', ({ workspaces }) => this.app.setWorkspaces(workspaces)),
      this.host.on('config.changed', ({ config }) => {
        this.app.config.set(config);
        this.theme.apply(config.theme, config.palette);
      }),
      this.host.on('mcp.status', (status) => {
        this.heard.add('mcp.status');
        this.app.mcpStatus.set(status);
      }),
      this.host.on('app.update', (state) => {
        this.heard.add('app.update');
        this.updates.handleEvent(state);
      }),
      // The user's send made an origin trusted with secrets: an agent may have set that up, so say so once.
      this.host.on('secrets.originTrusted', ({ workspaceId, origin }) => {
        const other = workspaceId !== this.app.activeWorkspaceId() ? this.app.workspaces().find((w) => w.id === workspaceId)?.name : undefined;
        this.toasts.notify(`Agents may now send ${other ? `the secrets of ${other}` : "this workspace's secrets"} to ${origin}`, 'info');
      }),
      // An agent's generated secret replaced whatever the user had copied; the value itself never comes this way.
      this.host.on('tools.random.copied', ({ agent, length, strengthBits }) => {
        const who = agent === 'unknown' ? 'An agent' : agent;
        this.toasts.notify(`${who} put a generated value (${length} characters, ${strengthBits} bits) in your clipboard, replacing what was there`, 'info', { replaces: 'tools.random.copied' });
      }),
      this.actions.register(),
      this.links.register(),
      // One that comes while the page loads is taken by `load`.
      this.host.on('link.opened', () => {
        this.heard.add('link.opened');
        if (this.app.ready()) this.takeLink();
      }),
    ];
    this.destroyRef.onDestroy(() => offs.forEach((off) => off()));
    this.theme.followSystem(this.destroyRef);

    // Tell the host which workspace the UI is showing, so MCP clients follow it.
    effect(() => {
      const id = this.app.activeWorkspaceId();
      if (this.app.ready()) void this.host.invoke('workspace.setActive', { id }, null).catch(() => {});
    });

    // Pick a module when a scope is shown for the first time, following the user's activity bar order.
    effect(() => {
      const workspaceId = this.app.activeWorkspaceId();
      const layout = this.app.config()?.activityBar;
      if (this.app.activeModuleByScope()[workspaceId ?? GLOBAL_SCOPE] || !layout) return;
      const shown = arrangeActivityBar(
        modules.map((m) => m.id),
        layout,
      ).visible.map((id) => modules.find((m) => m.id === id)!);
      const candidate = shown.find((m) => (workspaceId ? true : m.availability === 'always'));
      if (candidate) untracked(() => this.app.setActiveModule(candidate.id));
    });
  }

  /** Load the initial state; the shell renders once this resolves. */
  async load(): Promise<void> {
    const [config, commands, workspaces, info, initialLink] = await Promise.all([
      this.host.invoke<GlobalConfig>('config.get', {}, null),
      this.host.listCommands(),
      this.host.invoke<WorkspaceInfo[]>('workspace.list', {}, null),
      this.host.invoke<{ mcp: { running: boolean; port: number }; update: UpdateState }>('app.info', {}, null),
      this.host.invoke<{ url: string | null }>('link.take', {}, null),
    ]);
    this.app.config.set(config);
    this.theme.apply(config.theme, config.palette);
    this.app.commands.set(commands);
    this.app.setWorkspaces(workspaces);
    // The host still starts while the shell loads, so either may have changed since it answered.
    if (!this.heard.has('mcp.status')) this.app.mcpStatus.set(info.mcp);
    if (!this.heard.has('app.update')) this.app.update.set(info.update);
    this.app.ready.set(true);
    // Taken from the host above, so it is nowhere else; opening it also looks for one that came since.
    if (initialLink.url) void this.links.openUrl(initialLink.url).catch((err) => this.toasts.error(err));
    else if (this.heard.has('link.opened')) this.takeLink();
    void preloadViews();
  }

  private takeLink(): void {
    void this.links.take().catch((err) => this.toasts.error(err));
  }
}
