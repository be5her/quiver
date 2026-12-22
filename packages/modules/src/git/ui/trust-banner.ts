import { Component, inject, input, signal } from '@angular/core';
import { gitConfigEntryName, type GitConfigCommandEntry } from '@quiver/core';
import { Button, Icon } from '@quiver/ui';
import { ShieldAlert } from 'lucide';
import { GitActions } from './git-actions';

/** A value shown in the banner is cut to this many characters; the tooltip has it whole. */
const VALUE_CHARS = 80;

/**
 * In place of the sidebar while the repository's own git config defines commands git would run and the user has not
 * trusted them on this machine (`details.reason` "untrusted-git-config"): what they are, and Trust this repository.
 */
@Component({
  selector: 'q-git-trust-banner',
  imports: [Button, Icon],
  template: `
    <div class="mx-3 mt-3 px-2.5 py-2 rounded bg-warning/10 text-xs flex flex-col gap-2" data-testid="git-trust-banner">
      <div class="flex items-start gap-1.5 text-warning">
        <svg [qIcon]="icons.ShieldAlert" class="size-3.5 shrink-0 mt-px"></svg>
        <span>This repository's own git config defines commands git would run. Quiver runs no git command here until you trust it.</span>
      </div>
      <ul class="flex flex-col gap-1 font-mono text-[11px] text-fg min-w-0">
        @for (e of entries(); track $index) {
          <li class="break-all" data-testid="git-trust-entry" [attr.data-key]="e.key" [title]="e.key + ' = ' + e.value + '\nfrom ' + e.origin">{{ name(e) }} = {{ short(e.value) }}</li>
        }
      </ul>
      <div class="flex items-center gap-1.5">
        <button qButton size="sm" variant="secondary" [loading]="trusting()" data-testid="git-trust" (click)="trust()">Trust this repository</button>
      </div>
    </div>
  `,
  host: { class: 'block' },
})
export class GitTrustBanner {
  private readonly actions = inject(GitActions);
  readonly entries = input.required<GitConfigCommandEntry[]>();
  protected readonly icons = { ShieldAlert };
  protected readonly trusting = signal(false);
  protected readonly name = gitConfigEntryName;

  protected short(value: string): string {
    return value.length > VALUE_CHARS ? `${value.slice(0, VALUE_CHARS)}…` : value;
  }

  protected async trust(): Promise<void> {
    this.trusting.set(true);
    await this.actions.trustRepository();
    this.trusting.set(false);
  }
}
