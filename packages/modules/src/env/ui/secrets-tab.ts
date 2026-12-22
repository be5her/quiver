import { Component, DestroyRef, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { ENV_SECRET_FORMATS, ENV_SECRET_FORMAT_LABELS, type EnvFileSummary, type EnvSecretFormat, type EnvSecretPair, type EnvSecretSet } from '@quiver/core';
import { Button, HostBridge, Icon, IconButton, Input, Select, Spinner, TabsState, TextArea, Toasts, injectHostEvent, invokeResource, type Tab, type TabComponent } from '@quiver/ui';
import { Copy, Download, Eye, EyeOff, LockKeyhole, Pencil, Plus, Save, Trash2, TriangleAlert } from 'lucide';
import { EnvSecretRow } from './secret-row';
import { EnvSecretsActions, SECRETS_NOT_A_BACKUP } from './secrets-actions';

/**
 * A secret set: its values masked until revealed, one at a time or all. The host sends no plain value until one is
 * asked for; the revealed ones live in this component only and go when the tab closes, so a reopened tab hides them.
 */
@Component({
  selector: 'q-env-secrets-tab',
  imports: [Button, EnvSecretRow, Icon, IconButton, Input, Select, Spinner, TextArea],
  templateUrl: './secrets-tab.html',
  host: { class: 'contents' },
})
export class EnvSecretsTab implements TabComponent {
  private readonly host = inject(HostBridge);
  private readonly tabs = inject(TabsState);
  private readonly toasts = inject(Toasts);
  protected readonly secrets = inject(EnvSecretsActions);

  readonly tab = input.required<Tab>();
  readonly scope = input.required<string>();

  protected readonly icons = { Copy, Download, Eye, EyeOff, LockKeyhole, Pencil, Plus, Save, Trash2, TriangleAlert };
  protected readonly warning = SECRETS_NOT_A_BACKUP;
  protected readonly formats = ENV_SECRET_FORMATS;
  protected readonly formatLabels = ENV_SECRET_FORMAT_LABELS;
  private readonly id = computed(() => String(this.tab().data?.['id'] ?? ''));
  protected readonly formatId = `env-secrets-format-${Math.random().toString(36).slice(2)}`;

  protected readonly set = invokeResource<EnvSecretSet>('env.secrets.get', () => ({ id: this.id() }), { workspaceId: () => this.scope(), refreshOn: ['env-secrets'] });
  protected readonly files = invokeResource<EnvFileSummary[]>('env.file.list', () => ({}), { workspaceId: () => this.scope(), refreshOnEvents: ['env.changed'] });

  /** The plain values on screen, by key. */
  protected readonly revealed = signal<ReadonlyMap<string, string>>(new Map());
  protected readonly allShown = computed(() => {
    const readable = this.set.value()?.entries.filter((e) => e.readable) ?? [];
    return readable.length > 0 && readable.every((e) => this.revealed().has(e.key));
  });
  protected readonly exporting = signal(false);
  protected readonly format = signal<EnvSecretFormat>('dotenv');
  protected readonly newKey = signal('');
  protected readonly newValue = signal('');
  protected readonly adding = signal(false);
  private closed = false;

  constructor() {
    // A change elsewhere may have replaced a value on screen or removed its key.
    injectHostEvent('store.changed', (p) => {
      if (p.workspaceId === this.scope() && p.collection === 'env-secrets' && this.revealed().size) void this.refreshRevealed();
    });
    effect(() => {
      const name = this.set.value()?.name;
      const tab = this.tab();
      if (name && tab.title !== name) untracked(() => this.tabs.updateTab(this.scope(), tab.id, { title: name }));
    });
    inject(DestroyRef).onDestroy(() => {
      this.closed = true;
      this.revealed.set(new Map());
      this.newValue.set('');
    });
  }

  private async read(keys?: string[]): Promise<ReadonlyMap<string, string>> {
    const pairs = await this.host.invoke<EnvSecretPair[]>('env.secrets.reveal', keys ? { id: this.id(), keys } : { id: this.id() }, this.scope());
    return new Map(pairs.map((p) => [p.key, p.value]));
  }

  protected async toggle(key: string): Promise<void> {
    if (this.revealed().has(key)) {
      this.revealed.update((shown) => new Map([...shown].filter(([k]) => k !== key)));
      return;
    }
    try {
      const got = await this.read([key]);
      if (!this.closed) this.revealed.update((shown) => new Map([...shown, ...got]));
    } catch (err) {
      this.toasts.error(err);
    }
  }

  protected async toggleAll(): Promise<void> {
    if (this.allShown()) {
      this.revealed.set(new Map());
      return;
    }
    try {
      const got = await this.read();
      if (!this.closed) this.revealed.set(got);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  private async refreshRevealed(): Promise<void> {
    const got = await this.read().catch(() => new Map<string, string>());
    if (!this.closed) this.revealed.update((shown) => new Map([...got].filter(([key]) => shown.has(key))));
  }

  protected textOf(event: Event): string {
    return (event.target as HTMLInputElement | HTMLTextAreaElement).value;
  }

  protected pickFormat(event: Event): void {
    this.format.set(this.textOf(event) as EnvSecretFormat);
  }

  /** Import from the picked source; the picker goes back to its prompt. */
  protected pickImport(event: Event): void {
    const select = event.target as HTMLSelectElement;
    const picked = select.value;
    select.value = '';
    if (picked === 'text') void this.secrets.importText(this.id());
    else if (picked) void this.secrets.importFile(this.id(), picked.slice('file:'.length));
  }

  protected addKeys(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    void this.add();
  }

  protected async add(): Promise<void> {
    const key = this.newKey().trim();
    if (!key) return;
    if (this.set.value()?.entries.some((e) => e.key === key)) {
      this.toasts.notify(`${key} already exists; change it in the table`, 'error');
      return;
    }
    this.adding.set(true);
    try {
      await this.host.invoke('env.secrets.set', { id: this.id(), entries: [{ key, secretValue: this.newValue() }] });
      this.newKey.set('');
      this.newValue.set('');
    } catch (err) {
      this.toasts.error(err);
    } finally {
      this.adding.set(false);
    }
  }
}
