import { ApplicationRef, Component, ElementRef, EnvironmentInjector, Service, computed, createComponent, inject, input, output, viewChild } from '@angular/core';
import { joinCommandLine, visibleCode, type RunnerScript, type RunnerScriptUnconfirmed } from '@quiver/core';
import { Autofocus, Button } from '@quiver/ui';
import { SCRIPT_LANGUAGE } from './runner-format';

/**
 * Shows a script nobody saved or confirmed on this machine as it is now, all of it, before it runs: the user confirms
 * exactly this (its digest goes back to the host). Cancel has the focus, so a repeated Ctrl+Enter runs nothing, and
 * keeps it from the page underneath: the script's tab opens at the same time and its editor asks for the focus too.
 */
@Component({
  selector: 'q-runner-script-confirm',
  imports: [Autofocus, Button],
  template: `
    <div class="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-[10vh]">
      <div class="w-[720px] max-w-[92vw] rounded-lg border border-warning/50 bg-canvas shadow-xl p-4 flex flex-col gap-3" role="alertdialog" aria-labelledby="script-confirm-title" data-testid="runner-script-confirm" [attr.data-digest]="details().digest" (keydown.escape)="answered.emit(false)">
        <div>
          <h2 id="script-confirm-title" class="text-sm font-semibold">Run "{{ script().name }}"?</h2>
          <p class="text-xs text-muted mt-1">It is not as it was last saved in Quiver on this machine: it came with the project, or a pull or another program changed it. It runs with your rights, so read it first.</p>
        </div>
        <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs max-h-40 overflow-auto" data-testid="runner-script-confirm-facts">
          @for (fact of facts(); track fact.label) {
            <dt class="text-muted">{{ fact.label }}</dt>
            <dd class="font-mono whitespace-pre-wrap break-all">{{ fact.value }}</dd>
          }
        </dl>
        <div>
          <p class="text-[11px] text-muted mb-1">Code, {{ lines() }} {{ lines() === 1 ? 'line' : 'lines' }}</p>
          <pre class="text-xs font-mono bg-surface border border-edge rounded-md px-2 py-1.5 max-h-[45vh] overflow-auto whitespace-pre-wrap break-all" tabindex="0" data-testid="runner-script-confirm-code">{{ code() }}</pre>
        </div>
        <div class="flex justify-end gap-2">
          <button #cancel qButton variant="ghost" qAutofocus data-testid="runner-script-confirm-cancel" (click)="answered.emit(false)">Cancel</button>
          <button qButton variant="primary" data-testid="runner-script-confirm-run" (click)="answered.emit(true)">Run it</button>
        </div>
      </div>
    </div>
  `,
  host: { class: 'contents', '(document:focusin)': 'hold($event)' },
})
export class ScriptConfirmDialog {
  readonly details = input.required<RunnerScriptUnconfirmed>();
  readonly answered = output<boolean>();

  private readonly cancel = viewChild.required('cancel', { read: ElementRef<HTMLElement> });
  protected readonly script = computed(() => this.details().script);
  protected readonly code = computed(() => visibleCode(this.script().code));
  protected readonly lines = computed(() => this.script().code.replace(/\n$/, '').split('\n').length);
  protected readonly facts = computed(() => factsOf(this.script()).map(({ label, value }) => ({ label, value: visibleCode(value) })));

  protected hold(event: Event): void {
    // An agent's approval may open over this one and has the focus then.
    if (event.target instanceof Element && !event.target.closest('[role=alertdialog]')) this.cancel().nativeElement.focus();
  }
}

/** Everything that decides what runs, besides the code. */
function factsOf(s: RunnerScript): { label: string; value: string }[] {
  const custom = s.language === 'custom';
  return [
    { label: 'Language', value: SCRIPT_LANGUAGE[s.language].label },
    { label: 'Interpreter', value: custom ? joinCommandLine('', s.interpreter) : '' },
    { label: 'Extension', value: custom ? s.extension : '' },
    { label: 'Arguments', value: joinCommandLine('', s.args) },
    { label: 'Folder', value: s.cwd },
    { label: 'Env profile', value: s.envProfile ?? '' },
  ].filter(({ value }) => value !== '');
}

/** Opens the dialog over the window from anywhere in the Runner: its sidebar, a tab or the palette. */
@Service()
export class ScriptConfirm {
  private readonly app = inject(ApplicationRef);
  private readonly injector = inject(EnvironmentInjector);

  /** Whether the user confirmed the script as shown. */
  ask(details: RunnerScriptUnconfirmed): Promise<boolean> {
    return new Promise((resolve) => {
      const dialog = createComponent(ScriptConfirmDialog, { environmentInjector: this.injector });
      dialog.setInput('details', details);
      dialog.instance.answered.subscribe((yes) => {
        this.app.detachView(dialog.hostView);
        dialog.destroy();
        resolve(yes);
      });
      document.body.appendChild(dialog.location.nativeElement as HTMLElement);
      this.app.attachView(dialog.hostView);
    });
  }
}
