import { Service, inject, untracked } from '@angular/core';
import { QuiverError, scriptRef, scriptTemplate, type RunnerScript, type RunnerScriptLanguage, type RunnerScriptRow, type RunnerScriptUnconfirmed } from '@quiver/core';
import { AppState, DeepLinks, Dialogs, HostBridge, TabsState, Toasts, type ContextMenuItem } from '@quiver/ui';
import { RunnerActions, pickByName, type Place } from './runner-actions';
import { SCRIPT_LANGUAGE, isLive, type TaskState } from './runner-format';
import { ScriptConfirm } from './script-confirm';

type ScriptItem = Pick<RunnerScript, 'id' | 'name'>;

/** What a start refused for want of the user's confirmation says about the script, or null for any other failure. */
function unconfirmed(err: unknown): RunnerScriptUnconfirmed | null {
  const details = err instanceof QuiverError ? (err.details as Partial<RunnerScriptUnconfirmed> | undefined) : undefined;
  return details?.reason === 'script-unconfirmed' && details.script && details.digest ? (details as RunnerScriptUnconfirmed) : null;
}

/** Creates, opens, runs, renames, duplicates and deletes scripts; their runs are a task's, under `script:<id>`. */
@Service()
export class ScriptActions {
  private readonly app = inject(AppState);
  private readonly host = inject(HostBridge);
  private readonly tabs = inject(TabsState);
  private readonly dialogs = inject(Dialogs);
  private readonly toasts = inject(Toasts);
  private readonly tasks = inject(RunnerActions);
  private readonly confirmation = inject(ScriptConfirm);
  private readonly links = inject(DeepLinks);

  /** The workspace on screen, taken before anything is awaited (see `RunnerActions.here`). */
  here(): Place {
    return this.tasks.here();
  }

  open(script: ScriptItem, scope = this.here().scope): void {
    this.tabs.openTab(scope, { type: 'runner.script', title: script.name, data: { id: script.id } }, { singletonKey: `runner.script:${script.id}` });
  }

  /** Ask for a name and a language, and save a script that starts from the language's template. */
  async create(): Promise<void> {
    const { scope, workspaceId } = this.here();
    const answer = await this.dialogs.promptWithChoice({
      title: 'New script',
      label: 'Name',
      placeholder: 'Clean up test data',
      confirmLabel: 'Create',
      choice: { label: 'Language', options: Object.entries(SCRIPT_LANGUAGE).map(([value, { label }]) => ({ value, label })), defaultValue: 'javascript' },
    });
    if (!answer?.value.trim()) return;
    const language = answer.choice as RunnerScriptLanguage;
    await this.add({ name: answer.value, language, code: scriptTemplate(language) }, scope, workspaceId);
  }

  private async add(script: Partial<RunnerScript>, scope: string, workspaceId: string | null): Promise<void> {
    try {
      this.open(await this.host.invoke<RunnerScript>('runner.script.save', { script }, workspaceId), scope);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  /** Runs the script as it is saved and shows it; its own tab saves first instead, so edits left there are pointed out. */
  async run(script: ScriptItem, at = this.here()): Promise<void> {
    const { scope } = at;
    const edited = untracked(() => this.tabs.scope(scope).tabs.some((t) => t.type === 'runner.script' && t.data?.['id'] === script.id && t.dirty));
    if (edited) this.toasts.notify(`"${script.name}" has unsaved changes: this runs the saved version`);
    const ran = this.launch('start', script, at);
    this.open(script, scope);
    await ran;
  }

  /**
   * Starts or restarts the saved script. One that nobody saved or confirmed on this machine as it is now is shown
   * first; the confirmation names exactly what was shown, so when it changed meanwhile the host refuses again and it
   * is shown again.
   */
  async launch(how: 'start' | 'restart', script: ScriptItem, { workspaceId }: Place): Promise<void> {
    let confirm: string | undefined;
    for (;;) {
      try {
        await this.host.invoke(`runner.proc.${how}`, { taskId: scriptRef(script.id), confirm }, workspaceId);
        return;
      } catch (err) {
        const ask = unconfirmed(err);
        if (!ask) return this.toasts.error(err);
        if (!(await this.confirmation.ask(ask))) return;
        confirm = ask.digest;
      }
    }
  }

  stop(script: ScriptItem): Promise<void> {
    return this.tasks.stop({ id: scriptRef(script.id), name: script.name });
  }

  async rename(script: ScriptItem): Promise<void> {
    const { workspaceId } = this.here();
    const name = await this.dialogs.prompt({ title: 'Rename script', label: 'Name', defaultValue: script.name, confirmLabel: 'Rename' });
    if (!name?.trim() || name.trim() === script.name) return;
    try {
      await this.host.invoke('runner.script.save', { script: { id: script.id, name } }, workspaceId);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  /** A second script with everything the saved one has, opened. */
  async duplicate(script: ScriptItem): Promise<void> {
    const { scope, workspaceId } = this.here();
    try {
      const { id: _id, ...rest } = await this.host.invoke<RunnerScript>('runner.script.get', { id: script.id }, workspaceId);
      await this.add({ ...rest, name: `${rest.name} copy` }, scope, workspaceId);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  async remove(script: ScriptItem, running: boolean): Promise<void> {
    const { scope, workspaceId } = this.here();
    const sure = await this.dialogs.confirm({
      title: `Delete script "${script.name}"?`,
      message: `Its file under .quiver/runner-scripts is removed from the project, code included.${running ? ' It is running, so it is stopped too, with every process it started.' : ''}`,
      danger: true,
      confirmLabel: 'Delete',
    });
    if (!sure) return;
    try {
      await this.host.invoke('runner.script.delete', { id: script.id }, workspaceId);
      this.tabs.closeWhere(scope, (t) => t.type === 'runner.script' && t.data?.['id'] === script.id);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  /** The palette's "Run script". */
  async pickAndRun(): Promise<void> {
    const at = this.here();
    const { workspaceId } = at;
    try {
      const scripts = await this.host.invoke<RunnerScriptRow[]>('runner.script.list', {}, workspaceId);
      if (!scripts.length) {
        this.app.setActiveModule('runner');
        this.toasts.notify('No saved script yet: make one with New script');
        return;
      }
      const script = await pickByName(this.dialogs, scripts.map((s) => ({ ...s, text: SCRIPT_LANGUAGE[s.language].label })), 'script', 'run');
      if (script) await this.run(script, at);
    } catch (err) {
      this.toasts.error(err);
    }
  }

  /** The `…` and right-click menu of a script. */
  menu(script: ScriptItem, state: TaskState): ContextMenuItem[] {
    const live = isLive(state);
    return [
      live ? { label: 'Stop', select: () => void this.stop(script) } : { label: 'Run', select: () => void this.run(script) },
      { label: 'Open', select: () => this.open(script) },
      this.links.menuItem({ target: 'runner.script', id: script.id }),
      'separator',
      ...this.fileItems(script, live),
    ];
  }

  /** The part of the menu the script's own tab has too. */
  fileItems(script: ScriptItem, live: boolean): ContextMenuItem[] {
    return [
      { label: 'Rename…', testId: 'runner-script-rename', select: () => void this.rename(script) },
      { label: 'Duplicate', testId: 'runner-script-duplicate', select: () => void this.duplicate(script) },
      'separator',
      { label: 'Delete script…', testId: 'runner-script-delete', danger: true, select: () => void this.remove(script, live) },
    ];
  }
}
