import { Component, inject, input } from '@angular/core';
import { Button } from '../controls/button';
import { TabsState, type Tab } from '../state/tabs-state';

/**
 * The line of a tab that a link opened and that reaches a server when it loads (`Tab.held`): what has not been contacted
 * yet and all of what the link brought for it, as its content, and the button that does it. The tab shows it while
 * `held` is set and loads nothing meanwhile. A long text scrolls, with the keyboard too.
 */
@Component({
  selector: 'q-held-notice',
  imports: [Button],
  template: `
    <span class="min-w-0 max-h-40 overflow-y-auto focus-visible:outline-2 focus-visible:outline-accent" tabindex="0"><ng-content /></span>
    <button qButton size="sm" variant="secondary" class="shrink-0" data-testid="held-load" (click)="load()">Load</button>
  `,
  host: { class: 'flex items-center gap-3 px-3 py-1.5 text-xs text-muted border-b border-edge shrink-0', 'data-testid': 'held-notice' },
})
export class HeldNotice {
  private readonly tabs = inject(TabsState);

  readonly tab = input.required<Tab>();
  readonly scope = input.required<string>();

  protected load(): void {
    this.tabs.updateTab(this.scope(), this.tab().id, { held: false });
  }
}
