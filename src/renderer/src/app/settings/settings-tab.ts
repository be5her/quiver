import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, Injector, afterNextRender, computed, effect, inject, input, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import { FormField, form } from '@angular/forms/signals';
import { PALETTES, isAutoRenewOn, type BackgroundConfig, type BackgroundStatus, isInAppSignInOn, resolvePalette, workspaceRulesFor, type AgentPermissionMode, type AgentPermissionRule, type GlobalConfig, type TeleportStatus, type Variable } from '@quiver/core';
import {
  AppState,
  Button,
  Checkbox,
  HostBridge,
  Input,
  KeyValueEditor,
  Label,
  Select,
  Theme,
  Toasts,
  injectTabLink,
  invokeResource,
  type Tab,
  type TabComponent,
} from '@quiver/ui';
import { Copy, X } from 'lucide';
import { AgentRulesEditor, type AgentRuleChange } from '../agents/rules-editor';
import { AboutPanel } from './about-panel';
import { CliPanel } from './cli-panel';
import { SETTINGS_SECTIONS, type SettingsSection } from './sections';

type ThemePreference = GlobalConfig['theme'];

/** The proxy settings as api.network.get gives them: the password only as whether one is kept. */
interface NetworkView {
  proxy: 'none' | 'system' | 'manual';
  url: string;
  noProxy: string[];
  username: string;
  hasPassword: boolean;
  /** A password is stored but cannot be read on this machine: requests through the proxy fail until it is entered again or cleared. */
  passwordUnreadable?: boolean;
}

/**
 * Settings, one page of sections with a navigation beside it: appearance, startup and background, the MCP server and
 * agent permissions, the command line, the network, Teleport, global variables, and updates and About. Saved in the
 * global config.
 */
@Component({
  selector: 'q-settings-tab',
  imports: [AboutPanel, AgentRulesEditor, Button, CliPanel, Checkbox, FormField, Input, KeyValueEditor, Label, NgTemplateOutlet, Select],
  templateUrl: './settings-tab.html',
  host: { class: 'flex-1 flex min-h-0 min-w-0 overflow-hidden' },
})
export class SettingsTab implements TabComponent {
  private readonly app = inject(AppState);
  private readonly host = inject(HostBridge);
  private readonly theme = inject(Theme);
  private readonly toasts = inject(Toasts);

  readonly tab = input.required<Tab>();
  readonly scope = input.required<string>();

  protected readonly icons = { Copy, X };
  protected readonly sections = SETTINGS_SECTIONS;
  /** The section at the top of the page, marked in the navigation. */
  protected readonly activeSection = signal<SettingsSection>('appearance');
  private readonly scroller = viewChild<ElementRef<HTMLElement>>('scroller');
  protected readonly background = invokeResource<BackgroundStatus>('app.background.status', () => ({}), { workspaceId: null, refreshOnEvents: ['config.changed'] });
  protected readonly palettes = PALETTES;
  protected readonly variableSyntax = '{{name}}';
  protected readonly config = this.app.config;
  protected readonly mcp = this.app.mcpStatus;
  protected readonly workspace = this.app.activeWorkspace;
  /** The active workspace's own agent rules, kept in the global config on this machine. */
  protected readonly workspaceRules = computed<AgentPermissionRule[]>(() => workspaceRulesFor(this.config()?.mcp ?? { workspaceRules: {} }, this.workspace()?.id));
  protected readonly teleport = invokeResource<TeleportStatus>('teleport.status', () => ({}), { workspaceId: null, refreshOnEvents: ['teleport.changed'] });

  /** Fields saved when they lose focus; they follow the stored values whenever the config changes. */
  protected readonly fields = linkedSignal(() => ({ port: this.config()?.mcp.port ?? 0, tshPath: this.config()?.teleport.tshPath ?? '' }));
  protected readonly fieldsForm = form(this.fields);
  protected readonly cluster = signal({ proxy: '' });
  protected readonly clusterForm = form(this.cluster);
  /**
   * Unsaved edits to the global variables survive other config changes (the theme, a variable edited
   * from its hover card); an untouched list follows the stored one.
   */
  protected readonly globals = linkedSignal<Variable[] | undefined, Variable[]>({
    source: () => this.config()?.globalVariables,
    computation: (stored, previous) => (!previous || JSON.stringify(previous.value) === JSON.stringify(previous.source) ? (stored ?? []) : previous.value),
  });
  private readonly storedNetwork = invokeResource<NetworkView>('api.network.get', () => ({}), { workspaceId: null, refreshOnEvents: ['config.changed'] });
  /** The proxy settings being edited; they follow the stored ones until changed. */
  protected readonly network = linkedSignal<NetworkView | undefined, NetworkView>({
    source: () => this.storedNetwork.value(),
    computation: (stored, previous) =>
      !previous || previous.source === undefined || JSON.stringify(previous.value) === JSON.stringify(previous.source) ? (stored ??{ proxy: 'none', url: '', noProxy: [], username: '', hasPassword: false }) : previous.value,
  });
  /** Typed only to change it; the stored one is never shown. */
  protected readonly proxyPassword = signal('');
  /** The user cleared the stored password: saved as an empty one (a blank field otherwise keeps it). */
  protected readonly clearProxyPassword = signal(false);
  protected readonly networkChanged = computed(() => Boolean(this.proxyPassword()) || this.clearProxyPassword() || JSON.stringify(this.network()) !== JSON.stringify(this.storedNetwork.value()));
  protected readonly globalsChanged = computed(() => JSON.stringify(this.globals()) !== JSON.stringify(this.config()?.globalVariables));
  protected readonly selectedPalette = computed(() => resolvePalette(this.config()?.palette).key);
  protected readonly httpUrl = computed(() => `http://127.0.0.1:${this.config()?.mcp.port}/mcp`);
  protected readonly snippet = computed(() => `claude mcp add --transport http quiver "${this.httpUrl()}"`);
  protected readonly tshNote = computed(() => {
    const status = this.teleport.value();
    if (status?.tsh) return `using ${status.tsh.join(' ')}${status.tshVersion ? ` (v${status.tshVersion})` : ''}`;
    return status ? 'tsh not found' : '';
  });

  constructor() {
    injectTabLink(this.tab, () => ({ section: this.activeSection() === 'appearance' ? undefined : this.activeSection() }));
    // A link asks for a section through the tab's data; `nonce` asks for it again.
    const injector = inject(Injector);
    const asked = computed(() => this.tab().data?.['nonce']);
    effect(() => {
      if (!asked()) return;
      const section = untracked(() => SETTINGS_SECTIONS.find((s) => s.key === this.tab().data?.['section']));
      if (section) afterNextRender(() => this.scrollToSection(section.key), { injector });
    });
  }

  protected scrollToSection(key: SettingsSection): void {
    this.scroller()?.nativeElement.querySelector(`[data-settings-section="${key}"]`)?.scrollIntoView({ block: 'start' });
    this.activeSection.set(key);
  }

  /** The last section whose top has reached the top of the page, or the last one once the page is scrolled to the end. */
  protected followScroll(): void {
    const el = this.scroller()?.nativeElement;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    const nodes = [...el.querySelectorAll<HTMLElement>('[data-settings-section]')];
    let active = nodes[0]?.dataset['settingsSection'];
    for (const node of nodes) if (node.getBoundingClientRect().top - top <= 32) active = node.dataset['settingsSection'];
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 4) active = nodes.at(-1)?.dataset['settingsSection'];
    if (active) this.activeSection.set(active as SettingsSection);
  }

  protected setBackground(patch: Partial<BackgroundConfig>, event: Event): void {
    const box = event.target as HTMLInputElement;
    this.host
      .invoke('app.background.set', patch, null)
      .then(() => this.background.reload())
      .catch((err) => {
        // Nothing changed (a login item or autostart file that could not be written): the box goes back.
        box.checked = !box.checked;
        this.toasts.error(err);
      });
  }

  protected async update(patch: Partial<GlobalConfig>): Promise<void> {
    try {
      await this.host.invoke('config.update', { patch }, null);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  protected setTheme(event: Event): void {
    const theme = (event.target as HTMLSelectElement).value as ThemePreference;
    this.theme.apply(theme);
    void this.update({ theme });
  }

  protected setPalette(config: GlobalConfig, key: string): void {
    this.theme.apply(config.theme, key);
    void this.update({ palette: key });
  }

  protected toggleMcp(config: GlobalConfig, event: Event): void {
    // Only the field that changed: the host merges it, so a rule or a pause written since this view last read the
    // config is not undone by an older copy of the section.
    void this.update({ mcp: { enabled: (event.target as HTMLInputElement).checked } } as Partial<GlobalConfig>);
  }

  // The host applies each change to the permissions it holds, so two quick changes (a rule added, then the mode
  // picked) never undo one another the way a whole section written back from this view could.
  protected setMode(mode: AgentPermissionMode): void {
    this.host.invoke('mcp.permissions.setMode', { mode }, null).catch((err) => this.toasts.error(err));
  }

  protected setRule(level: 'global' | 'workspace', change: AgentRuleChange): void {
    this.host
      .invoke('mcp.permissions.setRule', { level, ...change }, level === 'global' ? null : (untracked(this.workspace)?.id ?? null))
      .catch((err) => this.toasts.error(err));
  }

  protected setPaused(event: Event): void {
    this.host.invoke('mcp.pause', { paused: (event.target as HTMLInputElement).checked }, null).catch((err) => this.toasts.error(err));
  }

  protected savePort(config: GlobalConfig): void {
    const port = Number(this.fields().port);
    if (port !== config.mcp.port) void this.update({ mcp: { port } } as Partial<GlobalConfig>);
  }

  protected saveTshPath(config: GlobalConfig): void {
    const tshPath = this.fields().tshPath.trim();
    if (tshPath !== config.teleport.tshPath) void this.update({ teleport: { tshPath } } as Partial<GlobalConfig>);
  }

  protected toggleLoginOnLaunch(config: GlobalConfig, event: Event): void {
    void this.update({ teleport: { loginOnLaunch: (event.target as HTMLInputElement).checked } } as Partial<GlobalConfig>);
  }

  protected isAutoRenew(config: GlobalConfig, proxy: string): boolean {
    return isAutoRenewOn(config.teleport, proxy);
  }

  protected toggleAutoRenew(proxy: string, event: Event): void {
    const enabled = (event.target as HTMLInputElement).checked;
    this.host.invoke('teleport.cluster.autoRenew', { proxy, enabled }, null).catch((err) => this.toasts.error(err));
  }

  protected isInAppSignIn(config: GlobalConfig, proxy: string): boolean {
    return isInAppSignInOn(config.teleport, proxy);
  }

  protected toggleInAppSignIn(proxy: string, event: Event): void {
    const enabled = (event.target as HTMLInputElement).checked;
    this.host.invoke('teleport.cluster.inAppSignIn', { proxy, enabled }, null).catch((err) => this.toasts.error(err));
  }

  protected toggleAgentsOnProtected(config: GlobalConfig, event: Event): void {
    void this.update({ teleport: { agentActionsOnProtected: (event.target as HTMLInputElement).checked } } as Partial<GlobalConfig>);
  }

  protected async addCluster(): Promise<void> {
    const proxy = this.cluster().proxy.trim();
    if (!proxy) return;
    try {
      await this.host.invoke('teleport.cluster.add', { proxy }, null);
      this.cluster.set({ proxy: '' });
    } catch (err) {
      this.toasts.error(err);
    }
  }

  protected removeCluster(proxy: string): void {
    this.host.invoke('teleport.cluster.remove', { proxy }, null).catch((err) => this.toasts.error(err));
  }

  protected async saveGlobals(): Promise<void> {
    await this.update({ globalVariables: this.globals() });
    this.toasts.notify('Global variables saved', 'success');
  }

  protected splitHosts(text: string): string[] {
    return text
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean);
  }

  protected setNetwork(patch: Partial<NetworkView>): void {
    this.network.update((n) => ({ ...n, ...patch }));
  }

  protected async saveNetwork(): Promise<void> {
    const n = this.network();
    try {
      await this.host.invoke('api.network.save', { proxy: n.proxy, url: n.url, noProxy: n.noProxy.map((h) => h.trim()).filter(Boolean), username: n.username, ...(this.proxyPassword() ? { password: this.proxyPassword() } : this.clearProxyPassword() ? { password: '' } : {}) }, null);
      this.proxyPassword.set('');
      this.clearProxyPassword.set(false);
      this.storedNetwork.reload();
      this.toasts.notify('Network settings saved', 'success');
    } catch (err) {
      this.toasts.error(err);
    }
  }

  protected copy(text: string): void {
    this.toasts.copy(text);
  }
}
