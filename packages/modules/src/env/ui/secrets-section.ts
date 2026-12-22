import { Component, inject, input } from '@angular/core';
import type { EnvSecretSetSummary } from '@quiver/core';
import { Button, Icon, IconButton, SectionHeader, invokeResource } from '@quiver/ui';
import { LockKeyhole, Plus, Trash2 } from 'lucide';
import { EnvSecretsActions } from './secrets-actions';

/** One secret set: its name and how many keys it holds; delete on hover. */
@Component({
  selector: 'q-env-secret-set-row',
  imports: [Icon, IconButton],
  template: `
    <svg [qIcon]="icons.LockKeyhole" class="size-3.5 shrink-0 text-accent"></svg>
    <span class="truncate text-[13px]">{{ set().name }}</span>
    <span class="flex-1"></span>
    <span class="text-[10px] rounded-full bg-elevated px-1.5 text-muted shrink-0 group-hover:hidden">{{ set().keys.length }}</span>
    <span class="hidden group-hover:flex items-center">
      <button qIconButton label="Delete secret set" size="sm" (click)="remove($event)"><svg [qIcon]="icons.Trash2" class="size-3.5"></svg></button>
    </span>
  `,
  host: {
    role: 'button',
    tabindex: '0',
    class: 'group flex items-center gap-1.5 pl-3 pr-1 h-7 cursor-pointer hover:bg-elevated min-w-0',
    'data-testid': 'env-secret-set',
    '[attr.data-name]': 'set().name',
    '[attr.title]': "set().name + ' · ' + set().keys.length + ' keys, encrypted on this machine'",
    '(click)': 'secrets.openSet(set())',
    '(keydown.enter)': 'secrets.openSet(set())',
  },
})
export class EnvSecretSetRow {
  protected readonly secrets = inject(EnvSecretsActions);

  readonly set = input.required<EnvSecretSetSummary>();
  protected readonly icons = { LockKeyhole, Trash2 };

  protected remove(event: Event): void {
    event.stopPropagation();
    const { id, name, keys } = this.set();
    void this.secrets.deleteSet({ id, name, keys: keys.length });
  }
}

/** The project's secret sets, below its env files. */
@Component({
  selector: 'q-env-secrets-section',
  imports: [Button, EnvSecretSetRow, Icon, IconButton, SectionHeader],
  template: `
    <q-section-header title="Secrets">
      <button qIconButton label="New secret set" size="sm" data-testid="env-secrets-new" (click)="secrets.createSet()"><svg [qIcon]="plus" class="size-3.5"></svg></button>
    </q-section-header>
    @for (set of sets.current(); track set.id) {
      <q-env-secret-set-row [set]="set" />
    }
    @if (sets.current()?.length === 0) {
      <div class="px-3 py-2 flex flex-col gap-2">
        <p class="text-xs text-muted">Real values without a plain text file in the project: encrypted on this machine, exported when you need them.</p>
        <div><button qButton size="sm" variant="secondary" [icon]="plus" (click)="secrets.createSet()">New secret set</button></div>
      </div>
    }
    @if (sets.currentError(); as error) {
      <p class="px-3 py-2 text-xs text-danger">{{ error.message }}</p>
    }
  `,
  host: { class: 'block mt-2 pt-1 border-t border-edge', 'data-testid': 'env-secrets-section' },
})
export class EnvSecretsSection {
  protected readonly secrets = inject(EnvSecretsActions);
  protected readonly plus = Plus;
  protected readonly sets = invokeResource<EnvSecretSetSummary[]>('env.secrets.list', () => ({}), { refreshOn: ['env-secrets'] });
}
