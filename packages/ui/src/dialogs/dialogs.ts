import { Service, signal, untracked } from '@angular/core';

export interface PromptOptions {
  title: string;
  label?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmLabel?: string;
  /** Multi-line text area instead of a single input. */
  multiline?: boolean;
  /** A select shown under the text, whose value comes back with it (see `promptWithChoice`). */
  choice?: PromptChoice;
}

export interface PromptChoice {
  label: string;
  options: { value: string; label: string }[];
  defaultValue: string;
  /** A line shown next to the select, recomputed as the text and the choice change. */
  hint?(text: string, choice: string): string | null;
}

export interface PromptResult {
  value: string;
  choice: string;
}

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  danger?: boolean;
  /** Only an OK button: something to read, not a choice. */
  notice?: boolean;
}

export type PendingDialog =
  | { kind: 'prompt'; options: PromptOptions; resolve(value: string | null, choice?: string): void }
  | { kind: 'confirm'; options: ConfirmOptions; resolve(value: boolean): void };

/**
 * Prompt and confirm dialogs as promises. The shell's dialog host draws the pending one. A dialog opened over another
 * takes its place, and the one that had it is cancelled: whoever waits for its answer always gets one.
 */
@Service()
export class Dialogs {
  private readonly current = signal<PendingDialog | null>(null);

  readonly pending = this.current.asReadonly();

  prompt(options: PromptOptions): Promise<string | null> {
    return new Promise((resolve) => {
      const dialog: PendingDialog = {
        kind: 'prompt',
        options,
        resolve: (value) => {
          this.close(dialog);
          resolve(value);
        },
      };
      this.show(dialog);
    });
  }

  /** A prompt with a select next to the text; resolves with both, or null when cancelled. */
  promptWithChoice(options: PromptOptions & { choice: PromptChoice }): Promise<PromptResult | null> {
    return new Promise((resolve) => {
      const dialog: PendingDialog = {
        kind: 'prompt',
        options,
        resolve: (value, choice) => {
          this.close(dialog);
          resolve(value === null ? null : { value, choice: choice ?? options.choice.defaultValue });
        },
      };
      this.show(dialog);
    });
  }

  /** A message with an OK button, resolved when it is closed. Line breaks in the message are kept. */
  notice(options: Omit<ConfirmOptions, 'danger' | 'notice'>): Promise<void> {
    return this.confirm({ ...options, notice: true }).then(() => undefined);
  }

  confirm(options: ConfirmOptions): Promise<boolean> {
    return new Promise((resolve) => {
      const dialog: PendingDialog = {
        kind: 'confirm',
        options,
        resolve: (value) => {
          this.close(dialog);
          resolve(value);
        },
      };
      this.show(dialog);
    });
  }

  private show(dialog: PendingDialog): void {
    const replaced = untracked(this.current);
    this.current.set(dialog);
    if (replaced?.kind === 'prompt') replaced.resolve(null);
    else replaced?.resolve(false);
  }

  /** Off the screen, unless another has taken its place already. */
  private close(dialog: PendingDialog): void {
    if (untracked(this.current) === dialog) this.current.set(null);
  }
}
