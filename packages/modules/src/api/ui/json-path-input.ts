import { Component, ElementRef, afterRenderEffect, computed, effect, input, linkedSignal, model, signal, untracked, viewChild } from '@angular/core';
import { suggestJsonPath, type JsonPathSuggestion } from '@quiver/core';
import { Input } from '@quiver/ui';

interface Asked {
  text: string;
  caret: number;
  /** Asked for with Ctrl+Space rather than by typing. */
  explicit: boolean;
}

let instances = 0;

/**
 * A JSON path field that completes from the document the path is for: a list of the keys, indexes and wildcards that
 * exist at the caret opens while typing, or with Ctrl+Space. Up and Down move, Enter or Tab accept, Escape closes it.
 * After a path that is whole already the list is only an offer: nothing is picked until Down is pressed, so Enter
 * and Tab do what they always do.
 */
@Component({
  selector: 'q-json-path-input',
  imports: [Input],
  templateUrl: './json-path-input.html',
  host: { class: 'block' },
})
export class JsonPathInput {
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  private readonly panel = viewChild<ElementRef<HTMLDivElement>>('panel');

  readonly value = model('');
  /** The parsed document to complete from; null when there is none. */
  readonly json = input<{ value: unknown } | null>(null);
  readonly label = input('JSON path');
  readonly placeholder = input('');
  readonly hint = input('');
  readonly error = input<string | null>(null);
  readonly testId = input('json-path');

  private readonly asked = signal<Asked | null>(null);
  private readonly suggestions = computed(() => {
    const asked = this.asked();
    const json = this.json();
    return asked && json ? suggestJsonPath(json.value, asked.text, asked.caret) : null;
  });
  protected readonly items = computed(() => this.suggestions()?.items ?? []);
  protected readonly more = computed(() => this.suggestions()?.more ?? false);
  protected readonly open = computed(() => this.items().length > 0);
  /** The highlighted suggestion, -1 for none: the first of every new list, unless the path is whole without it, or may be. */
  protected readonly active = linkedSignal<number>(() => {
    const suggestions = this.suggestions();
    return (suggestions?.complete || suggestions?.exhausted) && !this.asked()?.explicit ? -1 : 0;
  });
  protected readonly listId = `json-path-suggestions-${instances++}`;

  constructor() {
    // Below the field, or above it when there is no room, always inside the window; the highlighted row in view.
    afterRenderEffect({
      write: () => {
        this.items();
        const active = this.active();
        const panel = this.panel()?.nativeElement;
        if (!panel) return;
        const anchor = this.field().nativeElement.getBoundingClientRect();
        panel.style.minWidth = `${anchor.width}px`;
        const { width, height } = panel.getBoundingClientRect();
        const below = anchor.bottom + 4;
        panel.style.top = `${below + height > window.innerHeight - 4 ? Math.max(4, anchor.top - height - 4) : below}px`;
        panel.style.left = `${Math.max(4, Math.min(anchor.left, window.innerWidth - width - 4))}px`;
        panel.style.visibility = 'visible';
        panel.querySelectorAll('[role=option]')[Math.max(active, 0)]?.scrollIntoView({ block: 'nearest' });
      },
    });

    // The list is placed by the window, so it closes when what is under it moves.
    effect((onCleanup) => {
      if (!this.open()) return;
      const close = () => this.close();
      window.addEventListener('resize', close);
      onCleanup(() => window.removeEventListener('resize', close));
    });
  }

  protected optionId(index: number): string {
    return `${this.listId}-${index}`;
  }

  protected typed(event?: Event): void {
    const field = this.field().nativeElement;
    this.value.set(field.value);
    // Half a word of an input method is no path yet, and its own list of candidates is open there.
    if (field.value.trim() && !(event as InputEvent | undefined)?.isComposing) this.suggest(false);
    else this.close();
  }

  /** While the list is open it follows the caret; a selection closes it. */
  protected caretMoved(event?: Event): void {
    if ((event as KeyboardEvent | undefined)?.isComposing) return;
    const asked = this.asked();
    const { selectionStart, selectionEnd } = this.field().nativeElement;
    if (!asked || (selectionStart === asked.caret && selectionEnd === asked.caret)) return;
    if (selectionStart === selectionEnd) this.suggest(false);
    else this.close();
  }

  protected close(): void {
    this.asked.set(null);
  }

  protected accept(item: JsonPathSuggestion): void {
    const field = this.field().nativeElement;
    const caret = item.from + item.insert.length;
    const next = field.value.slice(0, item.from) + item.insert + field.value.slice(item.to);
    // As if it were typed, so Ctrl+Z takes it back; setting the value would throw away the field's undo history.
    field.focus();
    field.setSelectionRange(item.from, item.to);
    document.execCommand('insertText', false, item.insert);
    if (field.value !== next) field.value = next;
    field.setSelectionRange(caret, caret);
    if (caret === field.value.length) field.scrollLeft = field.scrollWidth;
    this.value.set(field.value);
    this.suggest(false);
  }

  protected keydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    const modified = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
    if (event.code === 'Space' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      this.suggest(true);
      return;
    }
    if (modified || !untracked(this.open)) return;
    const count = untracked(this.items).length;
    const active = untracked(this.active);
    switch (event.key) {
      case 'ArrowDown':
        this.active.set((active + 1) % count);
        break;
      case 'ArrowUp':
        this.active.set(active > 0 ? active - 1 : count - 1);
        break;
      case 'Enter':
      case 'Tab': {
        const item = untracked(this.items)[active];
        if (!item) return this.close();
        this.accept(item);
        break;
      }
      case 'Escape':
        this.close();
        // Escape also stops a send, further up; here it only closes the list.
        event.stopPropagation();
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  /** Opens the list for the caret as it is now, if anything fits there. */
  private suggest(explicit: boolean): void {
    const field = this.field().nativeElement;
    // Only for someone in the field: nothing would close the list otherwise.
    if (document.activeElement !== field) return this.close();
    this.asked.set({ text: field.value, caret: field.selectionStart ?? field.value.length, explicit });
    // With nothing to offer, a later response must not open it by itself.
    if (!untracked(this.open)) this.close();
  }
}
