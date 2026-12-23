import { scriptIdOf, type RunnerDiscoveredTask, type RunnerProcInfo, type RunnerScriptLanguage } from '@quiver/core';

/**
 * What the panel shows for a task or script: its run's state, or stopped when it has not run or has exited. A script
 * that came to its end by itself, with code 0, is finished.
 */
export type TaskState = 'stopped' | 'finished' | 'starting' | 'ready' | 'running' | 'stopping' | 'crashed' | 'restarting';

export function taskState(proc: RunnerProcInfo | undefined): TaskState {
  if (!proc) return 'stopped';
  if (proc.restartAt) return 'restarting';
  if (proc.state !== 'exited') return proc.state;
  return scriptIdOf(proc.taskId) !== null && proc.exitCode === 0 && !proc.stopped ? 'finished' : 'stopped';
}

/** Whether the task has a process (or a restart pending), so Stop applies rather than Start. */
export function isLive(state: TaskState): boolean {
  return state !== 'stopped' && state !== 'finished' && state !== 'crashed';
}

export const STATE_LABEL: Record<TaskState, string> = {
  stopped: 'Stopped',
  finished: 'Finished',
  starting: 'Starting',
  ready: 'Ready',
  running: 'Running',
  stopping: 'Stopping',
  crashed: 'Crashed',
  restarting: 'Restarting',
};

/** The dot's colour; starting and restarting pulse, and a finished script's is an outline. */
export function stateDot(state: TaskState): string {
  switch (state) {
    case 'ready':
    case 'running':
      return 'bg-success';
    case 'starting':
    case 'restarting':
      return 'bg-warning animate-pulse';
    case 'stopping':
      return 'bg-warning';
    case 'crashed':
      return 'bg-danger';
    case 'finished':
      return 'border-[1.5px] border-success';
    default:
      return 'bg-muted/50';
  }
}

export const SOURCE_BADGE: Record<RunnerDiscoveredTask['source'], string> = { npm: 'NPM', make: 'MAKE', just: 'JUST', compose: 'DC' };

export const SCRIPT_LANGUAGE: Record<RunnerScriptLanguage, { label: string; badge: string }> = {
  javascript: { label: 'JavaScript', badge: 'JS' },
  python: { label: 'Python', badge: 'PY' },
  custom: { label: 'Custom', badge: 'CMD' },
};

/** `1h 02m`, `3m 05s`, `12s`. */
export function formatUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (h) return `${h}h ${pad(m)}m`;
  if (m) return `${m}m ${pad(s % 60)}s`;
  return `${s}s`;
}

/** The link a task's port opens. */
export function portUrl(port: number): string {
  return `http://localhost:${port}`;
}
