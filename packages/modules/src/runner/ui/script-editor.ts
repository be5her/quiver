import { Component, computed, effect, inject, input, linkedSignal, output, signal, untracked } from '@angular/core';
import { FormField, form } from '@angular/forms/signals';
import { joinCommandLine, splitCommandLine, type EnvProfileGroup, type RunnerScript, type RunnerScriptLanguage } from '@quiver/core';
import { CodeEditor, HostBridge, Input, Label, Select, Toasts, invokeResource, type CodeLanguage } from '@quiver/ui';
import { SCRIPT_LANGUAGE } from './runner-format';

/** What the fields edit: the script with its arguments and interpreter command as typed. Its name is changed by Rename. */
export interface ScriptDraft {
  language: RunnerScriptLanguage;
  code: string;
  args: string;
  cwd: string;
  envProfile: string;
  interpreter: string;
  extension: string;
}

function draftOf(s: RunnerScript): ScriptDraft {
  return { language: s.language, code: s.code, args: joinCommandLine('', s.args), cwd: s.cwd, envProfile: s.envProfile ?? '', interpreter: joinCommandLine('', s.interpreter), extension: s.extension };
}

const same = (a: ScriptDraft, b: ScriptDraft) => JSON.stringify(a) === JSON.stringify(b);

const EDITOR_LANGUAGE: Record<RunnerScriptLanguage, CodeLanguage> = { python: 'python', javascript: 'javascript', custom: 'text' };

/**
 * A script's code and how it runs, saved through `runner.script.save`. A change made elsewhere (MCP, a git pull)
 * replaces the fields while they hold no unsaved edits. The tab holds what is not saved (`unsaved`, `unsavedChange`),
 * so switching workspaces or restarting loses no code.
 */
@Component({
  selector: 'q-runner-script-editor',
  imports: [CodeEditor, FormField, Input, Label, Select],
  template: `
    <div class="flex flex-wrap items-end gap-x-2 gap-y-1.5 px-3 py-2 border-b border-edge shrink-0">
      <div>
        <label qLabel [attr.for]="id('language')">Language</label>
        <select qSelect class="h-7 text-xs" [id]="id('language')" [formField]="scriptForm.language" data-testid="runner-script-language">
          @for (l of languages; track l.value) {
            <option [value]="l.value">{{ l.label }}</option>
          }
        </select>
      </div>
      @if (draft().language === 'custom') {
        <div class="flex-1 min-w-32">
          <label qLabel [attr.for]="id('interpreter')">Interpreter</label>
          <input qInput class="h-7 text-xs font-mono" [id]="id('interpreter')" placeholder="bash" title="The program that runs the script, with its own arguments; the script's file follows them. Quote what has spaces." [formField]="scriptForm.interpreter" data-testid="runner-script-interpreter" />
        </div>
        <div class="w-20">
          <label qLabel [attr.for]="id('extension')">Extension</label>
          <input qInput class="h-7 text-xs font-mono" [id]="id('extension')" placeholder="sh" title="The extension of the file the interpreter gets, for one that asks for its own" [formField]="scriptForm.extension" data-testid="runner-script-extension" />
        </div>
      }
      <div class="flex-1 min-w-32">
        <label qLabel [attr.for]="id('args')">Arguments</label>
        <input qInput class="h-7 text-xs font-mono" [id]="id('args')" placeholder='--name "Jane Doe"' title="Quote an argument that has spaces. No shell reads them, so &amp;, $ and % mean nothing special." [formField]="scriptForm.args" data-testid="runner-script-args" />
      </div>
      <div class="w-36">
        <label qLabel [attr.for]="id('cwd')">Folder</label>
        <input qInput class="h-7 text-xs font-mono" [id]="id('cwd')" placeholder="the workspace" [formField]="scriptForm.cwd" data-testid="runner-script-cwd" />
      </div>
      <div class="w-32">
        <label qLabel [attr.for]="id('profile')">Env profile</label>
        <input qInput class="h-7 text-xs font-mono" [id]="id('profile')" placeholder="staging" title="Adds the values of .env.staging. Put secrets there, not in the script." [attr.list]="id('profiles')" [formField]="scriptForm.envProfile" data-testid="runner-script-profile" />
        <datalist [id]="id('profiles')">
          @for (p of profiles(); track p) {
            <option [value]="p"></option>
          }
        </datalist>
      </div>
    </div>
    <q-code-editor class="flex-1 min-h-0 rounded-none border-0" [formField]="scriptForm.code" [language]="editorLanguage()" autofocus data-testid="runner-script-code" (run)="run.emit()" />
  `,
  host: { class: 'flex flex-col min-h-0' },
})
export class RunnerScriptEditor {
  private readonly host = inject(HostBridge);
  private readonly toasts = inject(Toasts);

  readonly script = input.required<RunnerScript>();
  /** Edits the tab kept from before this component was made. */
  readonly unsaved = input<ScriptDraft | null>(null);
  readonly unsavedChange = output<ScriptDraft | null>();
  /** Ctrl+Enter in the code. */
  readonly run = output<void>();

  protected readonly languages = Object.entries(SCRIPT_LANGUAGE).map(([value, { label }]) => ({ value, label }));
  /** As it was last read or saved: a save counts at once, without waiting for the script to be read again. */
  private readonly saved = linkedSignal(() => draftOf(this.script()), { equal: same });
  readonly draft = linkedSignal<ScriptDraft, ScriptDraft>({
    source: this.saved,
    computation: (saved, previous) => {
      if (!previous) return untracked(this.unsaved) ?? saved;
      return same(previous.value, previous.source) ? saved : previous.value;
    },
  });
  protected readonly scriptForm = form(this.draft);
  readonly dirty = computed(() => !same(this.draft(), this.saved()));
  readonly saving = signal(false);
  protected readonly editorLanguage = computed(() => EDITOR_LANGUAGE[this.draft().language]);
  private readonly profileGroups = invokeResource<EnvProfileGroup[]>('env.profile.list', () => ({}));
  protected readonly profiles = computed(() => [...new Set((this.profileGroups.value() ?? []).flatMap((g) => g.profiles.map((p) => p.name)))].sort());

  constructor() {
    effect(() => this.unsavedChange.emit(this.dirty() ? this.draft() : null));
  }

  /** Several script tabs are in the page at once, so a field's id names its script. */
  protected id(field: string): string {
    return `script-${this.script().id}-${field}`;
  }

  revert(): void {
    this.draft.set(this.saved());
  }

  /** Saves what is not saved yet; false when that failed. */
  async save(): Promise<boolean> {
    if (this.saving()) return false;
    if (!this.dirty()) return true;
    const sent = this.draft();
    this.saving.set(true);
    try {
      const { args, interpreter, ...rest } = sent;
      const stored = await this.host.invoke<RunnerScript>('runner.script.save', {
        script: { id: this.script().id, ...rest, extension: rest.extension.trim().replace(/^\./, ''), args: splitCommandLine(args), interpreter: splitCommandLine(interpreter) },
      });
      // What was typed while it was being saved stays, as unsaved.
      const untouched = same(this.draft(), sent);
      this.saved.set(draftOf(stored));
      if (untouched) this.draft.set(draftOf(stored));
      return true;
    } catch (err) {
      this.toasts.error(err);
      return false;
    } finally {
      this.saving.set(false);
    }
  }
}
