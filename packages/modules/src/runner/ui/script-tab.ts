import { Component, computed, effect, inject, input, linkedSignal, signal, untracked, viewChild } from '@angular/core';
import { scriptRef, type RunnerProcInfo, type RunnerScript } from '@quiver/core';
import { Button, ContextMenu, IconButton, Icon, TabsState, Toasts, invokeResource, type Tab, type TabComponent } from '@quiver/ui';
import { Ellipsis, Play, RotateCw, Save, Square } from 'lucide';
import { RunnerOutput } from './output-pane';
import { injectRunnerChanged } from './runner-events';
import { SCRIPT_LANGUAGE, STATE_LABEL, formatUptime, isLive, stateDot, taskState } from './runner-format';
import { ScriptActions } from './script-actions';
import { RunnerScriptEditor, type ScriptDraft, type UnsavedScript } from './script-editor';

/** A draft a tab kept, when it is whole: the file it comes from may be an older Quiver's, or have come with the project. */
function keptDraft(value: unknown): ScriptDraft | null {
  const d = value as ScriptDraft | null | undefined;
  const whole = d && ['language', 'code', 'args', 'cwd', 'envProfile', 'interpreter', 'extension'].every((key) => typeof d[key as keyof ScriptDraft] === 'string');
  return whole && Object.hasOwn(SCRIPT_LANGUAGE, d.language) ? d : null;
}

/** A saved script: Run and Stop with the run's state, how it runs and its code, and its output below. Ctrl+S saves, Ctrl+Enter saves and runs. */
@Component({
  selector: 'q-runner-script-tab',
  imports: [Button, Icon, IconButton, RunnerOutput, RunnerScriptEditor],
  template: `
    @if (script.error(); as error) {
      <div class="p-4 text-sm text-danger" data-testid="runner-script-error">{{ error.message }}</div>
    } @else if (script.value(); as s) {
      @let st = state();
      @let p = proc();
      <div class="flex flex-col h-full min-h-0 w-full" data-testid="runner-script-tab" [attr.data-id]="s.id" [attr.data-state]="st">
        <div class="flex items-center gap-3 px-3 h-10 border-b border-edge shrink-0 text-xs">
          @if (p) {
            <span class="flex items-center gap-1.5 shrink-0" data-testid="runner-script-state"><span class="size-2 rounded-full" [class]="dot(st)"></span><span class="font-medium">{{ label[st] }}</span></span>
            <dl class="flex items-center gap-3 text-muted shrink-0">
              @if (p.pid && live()) {
                <div class="flex gap-1"><dt>pid</dt><dd class="font-mono text-fg">{{ p.pid }}</dd></div>
              }
              @if (elapsed(); as time) {
                <div class="flex gap-1"><dt>{{ live() ? 'up' : 'took' }}</dt><dd class="font-mono text-fg">{{ time }}</dd></div>
              }
              @if (!live() && p.exitCode !== undefined && p.exitCode !== null) {
                <div class="flex gap-1"><dt>exit</dt><dd class="font-mono" [class]="st === 'crashed' ? 'text-danger' : 'text-fg'" data-testid="runner-script-exit">{{ p.exitCode }}</dd></div>
              }
            </dl>
          }
          <span class="flex-1 min-w-2"></span>
          @if (dirty()) {
            <button qButton size="sm" variant="ghost" title="Drop the unsaved changes" data-testid="runner-script-revert" (click)="editor()?.revert()">Revert</button>
          }
          <button qButton size="sm" [variant]="dirty() ? 'secondary' : 'ghost'" [icon]="icons.Save" [title]="'Ctrl+S. Saved as .quiver/runner-scripts/' + s.id + '.json'" data-testid="runner-script-save" (click)="save()">Save{{ dirty() ? '*' : '' }}</button>
          @if (live()) {
            <button qButton size="sm" variant="ghost" [icon]="icons.RotateCw" [disabled]="busy()" title="Save, stop it and run it again" data-testid="runner-script-restart" (click)="start(s, true)">Restart</button>
            <button qButton size="sm" variant="secondary" [icon]="icons.Square" [loading]="busy()" data-testid="runner-script-tab-stop" (click)="stop(s)">Stop</button>
          } @else {
            <button qButton size="sm" variant="primary" [icon]="icons.Play" [loading]="busy()" title="Ctrl+Enter. Saves first" data-testid="runner-script-tab-run" (click)="start(s)">Run</button>
          }
          <button qIconButton label="More actions" size="sm" data-testid="runner-script-tab-menu" (click)="menu($event, s)"><svg [qIcon]="icons.Ellipsis" class="size-3.5"></svg></button>
        </div>
        <q-runner-script-editor class="basis-[55%] min-h-[160px] border-b border-edge" [script]="s" [unsaved]="kept()" (unsavedChange)="keep($event)" (run)="start(s)" />
        <q-runner-output class="flex-1 min-h-0" what="script" [taskId]="ref()" [live]="hasProcess()" />
      </div>
    }
  `,
  host: { class: 'flex flex-col h-full min-h-0', '(keydown)': 'shortcut($event)' },
})
export class RunnerScriptTab implements TabComponent {
  private readonly tabs = inject(TabsState);
  private readonly toasts = inject(Toasts);
  private readonly contextMenu = inject(ContextMenu);
  private readonly actions = inject(ScriptActions);
  protected readonly editor = viewChild(RunnerScriptEditor);

  readonly tab = input.required<Tab>();
  readonly scope = input.required<string>();

  protected readonly icons = { Ellipsis, Play, RotateCw, Save, Square };
  protected readonly label = STATE_LABEL;
  protected readonly dot = stateDot;

  private readonly scriptId = computed(() => String(this.tab().data?.['id'] ?? ''));
  protected readonly ref = computed(() => scriptRef(this.scriptId()));
  protected readonly script = invokeResource<RunnerScript>('runner.script.get', () => ({ id: this.scriptId() }), { refreshOn: ['runner-scripts'] });
  private readonly procs = invokeResource<RunnerProcInfo[]>('runner.proc.list', () => ({}));
  protected readonly proc = computed(() => (this.procs.value() ?? []).find((p) => p.taskId === this.ref()));
  protected readonly state = computed(() => taskState(this.proc()));
  protected readonly live = computed(() => isLive(this.state()));
  protected readonly hasProcess = computed(() => this.state() === 'starting' || this.state() === 'running');
  /** Told by the editor, whose inputs are not set yet when this template first asks. */
  protected readonly dirty = signal(false);
  protected readonly busy = signal(false);
  protected readonly kept = computed<UnsavedScript | null>(() => {
    const data = this.tab().data;
    const draft = keptDraft(data?.['unsaved']);
    return draft && { draft, base: keptDraft(data?.['unsavedBase']) };
  });

  /** When the proc list was read, so the time counts on between reads. */
  private readonly readAt = linkedSignal(() => (this.procs.value(), Date.now()));
  private readonly now = signal(Date.now());
  protected readonly elapsed = computed(() => {
    const p = this.proc();
    if (!p) return null;
    if (this.live()) return p.uptimeMs === undefined ? null : formatUptime(p.uptimeMs + Math.max(0, this.now() - this.readAt()));
    return p.endedAt && p.exitCode !== null ? formatUptime(Date.parse(p.endedAt) - Date.parse(p.startedAt)) : null;
  });

  private keepTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    injectRunnerChanged((p) => {
      if (p.reason === 'state' && p.taskId === untracked(this.ref)) this.procs.reload();
    });
    effect((onCleanup) => {
      if (!this.live()) return;
      const timer = setInterval(() => this.now.set(Date.now()), 1000);
      onCleanup(() => clearInterval(timer));
    });
    effect(() => {
      const name = this.script.value()?.name;
      const tab = this.tab();
      if (name && tab.title !== name) untracked(() => this.tabs.updateTab(this.scope(), tab.id, { title: name }));
    });
  }

  /** Marks the tab and keeps the unsaved edits in it, a moment after the last key. */
  protected keep(unsaved: UnsavedScript | null): void {
    this.dirty.set(unsaved !== null);
    const { id, dirty } = untracked(this.tab);
    const scope = untracked(this.scope);
    if (Boolean(dirty) !== (unsaved !== null)) this.tabs.updateTab(scope, id, { dirty: unsaved !== null });
    clearTimeout(this.keepTimer);
    const write = () => {
      const data = this.tabs.scope(scope).tabs.find((t) => t.id === id)?.data;
      if (data && (unsaved || data['unsaved'])) this.tabs.updateTab(scope, id, { data: { ...data, unsaved: unsaved?.draft, unsavedBase: unsaved?.base ?? undefined } });
    };
    this.keepTimer = setTimeout(() => untracked(write), 300);
  }

  protected shortcut(event: KeyboardEvent): void {
    if (!event.ctrlKey && !event.metaKey) return;
    if (event.key.toLowerCase() === 's') {
      event.preventDefault();
      void this.save();
    } else if (event.key === 'Enter' && !event.defaultPrevented) {
      // In the code the editor has handled it already; this is for the fields above it.
      event.preventDefault();
      const script = this.script.value();
      if (script) void this.start(script);
    }
  }

  protected async save(): Promise<void> {
    const editor = this.editor();
    if (editor?.dirty() && (await editor.save(this.actions.here().workspaceId))) this.toasts.notify('Saved', 'success');
  }

  /** Saves, then runs. One that is running already is left to finish unless `again` says to start over. */
  protected async start(s: RunnerScript, again = false): Promise<void> {
    const editor = this.editor();
    if (!editor || this.busy()) return;
    // Once: the user may switch to another checkout, with the same script, while it is saved or asked about.
    const at = this.actions.here();
    this.busy.set(true);
    try {
      if (!(await editor.save(at.workspaceId))) return;
      const { language, interpreter } = editor.draft();
      if (language === 'custom' && !interpreter.trim()) {
        this.toasts.notify('Give the interpreter that runs the script, such as bash', 'error');
        return;
      }
      if (this.live() && !again) {
        this.toasts.notify('It is still running: stop it, or use Restart');
        return;
      }
      await this.actions.launch(again ? 'restart' : 'start', s, at);
      this.procs.reload();
    } finally {
      this.busy.set(false);
    }
  }

  protected async stop(s: RunnerScript): Promise<void> {
    this.busy.set(true);
    try {
      await this.actions.stop(s);
      this.procs.reload();
    } finally {
      this.busy.set(false);
    }
  }

  protected menu(event: MouseEvent, s: RunnerScript): void {
    this.contextMenu.open(event, this.actions.fileItems(s, this.live()));
  }
}
