import { Component, computed, inject, signal } from '@angular/core';
import { FormField, form } from '@angular/forms/signals';
import { DEFAULT_RANDOM_STRING, LOOK_ALIKES, RANDOM_STRING_MAX_COUNT, RANDOM_STRING_MAX_LENGTH, RANDOM_STRING_SETS, toErrorPayload } from '@quiver/core';
import { Button, Checkbox, HostBridge, Input, Toasts } from '@quiver/ui';
import { Copy } from 'lucide';

/** What `tools.random.string` returns with output `return`. */
interface RandomStringResult {
  text: string;
  values: string[];
  length: number;
  count: number;
  alphabetSize: number;
  seeded: boolean;
  /** Null for a seeded string, which is only as secret as its seed. */
  strengthBits: number | null;
}

/** What that many bits stand up to. 112 is the least NIST accepts for a key today; an offline guesser gets through 64. */
function strengthWord(bits: number): string {
  if (bits < 64) return 'weak for a secret';
  return bits < 112 ? 'good for a password' : 'strong enough for a key';
}

/**
 * The random string tool: the options in the header, the strings below with their strength. Not live: each Generate is a
 * new value. What it generates lives in this tab only, until the next Generate or until the tab closes.
 */
@Component({
  selector: 'q-random-string',
  imports: [Button, Checkbox, FormField, Input],
  template: `
    <div class="flex flex-col gap-2 px-3 py-2 border-b border-edge shrink-0 text-xs">
      <div class="flex items-center gap-x-4 gap-y-2 flex-wrap">
        <span class="text-sm font-medium shrink-0">Random string</span>
        <label class="flex items-center gap-1.5 text-muted">
          Length
          <input type="number" class="h-7 w-18 rounded-md border border-edge bg-surface px-2 text-xs text-fg" [formField]="optionsForm.length" [title]="'1 to ' + maxLength" data-testid="random-length" (keydown.enter)="generate()" />
        </label>
        <label class="flex items-center gap-1.5 text-muted">
          Count
          <input type="number" class="h-7 w-16 rounded-md border border-edge bg-surface px-2 text-xs text-fg" [formField]="optionsForm.count" [title]="'1 to ' + maxCount" data-testid="random-count" (keydown.enter)="generate()" />
        </label>
        <div class="flex-1"></div>
        <button qButton variant="primary" size="sm" class="shrink-0" [loading]="running()" data-testid="random-generate" (click)="generate()">Generate</button>
      </div>
      <div class="flex items-center gap-x-4 gap-y-2 flex-wrap" role="group" aria-label="Characters">
        <label class="flex items-center gap-1.5"><input type="checkbox" qCheckbox [formField]="optionsForm.lowercase" data-testid="random-lowercase" /> Lowercase</label>
        <label class="flex items-center gap-1.5"><input type="checkbox" qCheckbox [formField]="optionsForm.uppercase" data-testid="random-uppercase" /> Uppercase</label>
        <label class="flex items-center gap-1.5"><input type="checkbox" qCheckbox [formField]="optionsForm.digits" data-testid="random-digits" /> Digits</label>
        <label class="flex items-center gap-1.5" [title]="symbols"><input type="checkbox" qCheckbox [formField]="optionsForm.symbols" data-testid="random-symbols" /> Symbols</label>
        <label class="flex items-center gap-1.5 text-muted">
          Also
          <input qInput class="h-7 max-w-32 text-xs font-mono" placeholder="your own" title="Characters of your own to pick from as well" [formField]="optionsForm.extra" data-testid="random-extra" (keydown.enter)="generate()" />
        </label>
        <label class="flex items-center gap-1.5" [title]="'Leaves out ' + lookAlikes"><input type="checkbox" qCheckbox [formField]="optionsForm.excludeLookAlikes" data-testid="random-look-alikes" /> No look-alikes</label>
        <label class="flex items-center gap-1.5" title="Every string holds at least one character of each selected type, in no fixed position"><input type="checkbox" qCheckbox [formField]="optionsForm.requireEach" data-testid="random-require-each" /> At least one of each</label>
      </div>
      <div class="flex items-center gap-x-3 gap-y-1 flex-wrap">
        <label class="flex items-center gap-1.5 text-muted shrink-0">
          Seed
          <input qInput class="h-7 w-48 text-xs font-mono" placeholder="none: truly random" [formField]="optionsForm.seed" data-testid="random-seed" (keydown.enter)="generate()" />
        </label>
        @if (optionsForm.seed().value()) {
          <span class="text-warning" data-testid="random-seed-warning">Anyone who knows the seed can generate the same value. Use a seed for test data, not for secrets.</span>
        } @else {
          <span class="text-muted">Optional. The same seed and options always give the same value.</span>
        }
      </div>
    </div>
    <div class="flex-1 min-h-0 overflow-auto p-3 flex flex-col gap-2">
      @if (error(); as error) {
        <p class="text-xs text-danger" data-testid="random-error">{{ error }}</p>
      } @else if (result(); as r) {
        <div class="flex items-center gap-3 text-xs">
          <span class="text-muted" data-testid="random-strength">{{ strength() }}</span>
          <div class="flex-1"></div>
          <button qButton size="sm" class="shrink-0" [icon]="Copy" data-testid="random-copy" (click)="copy(r)">{{ r.count === 1 ? 'Copy' : 'Copy all' }}</button>
        </div>
        <pre class="rounded border border-edge bg-surface p-3 text-sm font-mono whitespace-pre-wrap break-all select-text" data-testid="random-output">{{ r.text }}</pre>
      } @else {
        <p class="text-xs text-muted">Press Generate. The value stays in this tab only: Quiver keeps no history of it.</p>
      }
    </div>
  `,
  host: { class: 'flex flex-col h-full min-h-0', 'data-testid': 'random-string-tool' },
})
export class RandomString {
  private readonly host = inject(HostBridge);
  private readonly toasts = inject(Toasts);

  protected readonly Copy = Copy;
  protected readonly maxLength = RANDOM_STRING_MAX_LENGTH;
  protected readonly maxCount = RANDOM_STRING_MAX_COUNT;
  protected readonly symbols = RANDOM_STRING_SETS.symbols;
  protected readonly lookAlikes = [...LOOK_ALIKES].join(' ');

  protected readonly optionsForm = form(signal({ ...DEFAULT_RANDOM_STRING, seed: '' }));
  protected readonly running = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly result = signal<RandomStringResult | null>(null);

  /** About the strings on screen, not the options as they are now. */
  protected readonly strength = computed(() => {
    const r = this.result();
    if (!r) return '';
    const drawn = `${r.length} character${r.length === 1 ? '' : 's'} from ${r.alphabetSize}`;
    if (r.strengthBits === null) return `${drawn} · from a seed: not a secret`;
    return `${drawn} · ${r.strengthBits} bits${r.count > 1 ? ' each' : ''}, ${strengthWord(r.strengthBits)}`;
  });

  protected async generate(): Promise<void> {
    if (this.running()) return;
    const { seed, ...options } = this.optionsForm().value();
    this.running.set(true);
    try {
      this.result.set(await this.host.invoke<RandomStringResult>('tools.random.string', { ...options, ...(seed ? { seed } : {}) }, null));
      this.error.set(null);
    } catch (err) {
      this.error.set(toErrorPayload(err).message);
      this.result.set(null);
    } finally {
      this.running.set(false);
    }
  }

  protected copy(result: RandomStringResult): void {
    this.toasts.copy(result.text, result.count === 1 ? 'Copied' : `Copied ${result.count} values`);
  }
}
