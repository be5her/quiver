import { inject, untracked } from '@angular/core';
import type { RunnerScript, RunnerTask } from '@quiver/core';
import { AppState, HostBridge, defineModuleUI, linkTarget, tabId } from '@quiver/ui';
import { SquareTerminal } from 'lucide';
import { z } from 'zod';
import { RunnerActions, TASK_VIEWS } from './runner-actions';
import { RunnerStatusItem } from './runner-status-item';
import { ScriptActions } from './script-actions';

export const runnerModuleUI = defineModuleUI({
  id: 'runner',
  title: 'Runner',
  icon: SquareTerminal,
  order: 45,
  availability: 'workspace',
  sidebar: () => import('./runner-sidebar').then((m) => m.RunnerSidebar),
  statusItems: [RunnerStatusItem],
  // Running processes stay in sight while the Runner is hidden: an agent may have started them.
  statusItemsWhenHidden: true,
  tabs: {
    'runner.task': () => import('./task-tab').then((m) => m.RunnerTaskTab),
    'runner.script': () => import('./script-tab').then((m) => m.RunnerScriptTab),
  },
  actions: () => {
    const runner = inject(RunnerActions);
    const scripts = inject(ScriptActions);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'runner.task.run', title: 'Run task', group: 'Runner', keywords: ['start', 'process', 'dev server', 'script'], run: () => runner.pickTask('run'), when: hasWorkspace },
      { id: 'runner.task.open', title: 'Open task', group: 'Runner', keywords: ['output', 'logs', 'process'], run: () => runner.pickTask('open'), when: hasWorkspace },
      { id: 'runner.task.stopAll', title: 'Stop all tasks', group: 'Runner', keywords: ['kill', 'process'], run: () => runner.stopAll(), when: hasWorkspace },
      { id: 'runner.task.new', title: 'New task', group: 'Runner', keywords: ['process', 'command'], run: () => runner.createTask(), when: hasWorkspace },
      { id: 'runner.script.new', title: 'New script', group: 'Runner', keywords: ['python', 'javascript', 'node', 'code'], run: () => scripts.create(), when: hasWorkspace },
      { id: 'runner.script.run', title: 'Run script', group: 'Runner', keywords: ['python', 'javascript', 'node', 'start'], run: () => scripts.pickAndRun(), when: hasWorkspace },
    ];
  },
  links: () => {
    const runner = inject(RunnerActions);
    const scripts = inject(ScriptActions);
    const host = inject(HostBridge);
    return {
      // Shows a task or a script; starting one takes a click in Quiver.
      'runner.task': linkTarget({
        item: true,
        params: z.object({ view: z.enum(TASK_VIEWS).optional() }),
        find: (id, workspaceId) => host.invoke<RunnerTask>('runner.task.get', { id }, workspaceId),
        open: (task, { view }) => runner.openTask(task, view),
        ofTab: tabId,
      }),
      'runner.script': linkTarget({ item: true, find: (id, workspaceId) => host.invoke<RunnerScript>('runner.script.get', { id }, workspaceId), open: (script) => scripts.open(script), ofTab: tabId }),
    };
  },
});
