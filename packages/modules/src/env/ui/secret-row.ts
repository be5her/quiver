import { Component, inject, input, output, signal } from '@angular/core';
import { ENV_MASK, type EnvSecretEntry } from '@quiver/core';
import { Autofocus, Dialogs, HostBridge, Icon, IconButton, TextArea, Toasts } from '@quiver/ui';
import { Check, Copy, Eye, EyeOff, Pencil, Trash2, X } from 'lucide';
import { EnvSecretsActions } from './secrets-actions';

/**
 * One key of a secret set. A hidden value is not here at all, so changing it means typing a new one; a revealed one is
 * edited as it is. Enter saves, Shift+Enter breaks the line (a pasted key keeps its lines), Escape gives up.
 */
@Component({
  selector: 'tr[qEnvSecret]',
  imports: [Autofocus, Icon, IconButton, TextArea],
  templateUrl: './secret-row.html',
  host: {
    class: 'border-t border-edge/60 hover:bg-elevated/60 group align-top',
    'data-testid': 'env-secret',
    '[attr.data-key]': 'entry().key',
    '[attr.data-shown]': 'value() !== undefined',
  },
})
export class EnvSecretRow {
  private readonly host = inject(HostBridge);
  private readonly dialogs = inject(Dialogs);
  private readonly toasts = inject(Toasts);
  protected readonly secrets = inject(EnvSecretsActions);

  readonly setId = input.required<string>();
  readonly entry = input.required<EnvSecretEntry>();
  /** The plain value while it is revealed. */
  readonly value = input<string>();
  readonly toggle = output<void>();

  protected readonly icons = { Check, Copy, Eye, EyeOff, Pencil, Trash2, X };
  protected readonly mask = ENV_MASK;
  /** What is being typed, null while the value is not being changed. `touched` tells an emptied field from one left alone. */
  protected readonly draft = signal<{ text: string; touched: boolean } | null>(null);
  protected readonly saving = signal(false);

  protected edit(): void {
    this.draft.set({ text: this.value() ?? '', touched: false });
  }

  protected typed(event: Event): void {
    this.draft.set({ text: (event.target as HTMLTextAreaElement).value, touched: true });
  }

  protected cancel(): void {
    this.draft.set(null);
  }

  protected keydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') this.cancel();
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.commit();
    }
  }

  protected async commit(): Promise<void> {
    const draft = this.draft();
    if (!draft?.touched) return this.cancel();
    this.saving.set(true);
    try {
      await this.host.invoke('env.secrets.set', { id: this.setId(), entries: [{ key: this.entry().key, secretValue: draft.text }] });
      this.draft.set(null);
    } catch (err) {
      this.toasts.error(err);
    } finally {
      this.saving.set(false);
    }
  }

  protected async rename(): Promise<void> {
    const key = this.entry().key;
    const to = (await this.dialogs.prompt({ title: `Rename ${key}`, label: 'Key', defaultValue: key, confirmLabel: 'Rename' }))?.trim();
    if (!to || to === key) return;
    await this.host.invoke('env.secrets.rename', { id: this.setId(), key, to }).catch((err: unknown) => this.toasts.error(err));
  }

  protected async remove(): Promise<void> {
    const key = this.entry().key;
    if (!(await this.dialogs.confirm({ title: `Remove ${key}?`, message: 'Its value is deleted from this machine and cannot be brought back.', danger: true, confirmLabel: 'Remove' }))) return;
    await this.host.invoke('env.secrets.unset', { id: this.setId(), keys: [key] }).catch((err: unknown) => this.toasts.error(err));
  }
}
