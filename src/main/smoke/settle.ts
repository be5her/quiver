import childProcess from 'node:child_process';
import { promises as fsPromises } from 'node:fs';
import type { BrowserWindow } from 'electron';
import type { Host } from '../host';

/** Nothing may have happened for this long before the app counts as settled. */
const QUIET_MS = 50;
/** After a write to disk the file watchers need a moment to report it, which nothing else announces. */
const DISK_MS = 120;
/** A child process this young is a command somebody waits for (tsh, gh); an older one is a server or a tunnel. */
const CHILD_MS = 2000;
/** Programs that always end by themselves, so they are waited for however long they take: git, and what stops a process tree. */
const ENDS = /(?:^|[\\/])(?:git|taskkill)(?:\.exe)?$/i;
/** How long a busy machine may take to start and end a process somebody waits for. */
const PROCESS_MS = 10_000;
/** How many times its time a wait may take while a command is still running. */
const LATE = 3;

const realSetTimeout = globalThis.setTimeout;
const pause = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));

/**
 * What the main process is doing, for `Settle`: commands in flight, one-shot timers that are due, children that were
 * just started and writes to disk. The fakes run in this process too, so what they delay counts as well.
 */
class HostActivity {
  private inFlight = 0;
  private lastBeat = 0;
  private lastWrite = 0;
  private readonly timers = new Map<NodeJS.Timeout, number>();
  private readonly children = new Map<childProcess.ChildProcess, { since: number; ends: boolean }>();

  beat(): void {
    this.lastBeat = Date.now();
  }

  watch(host: Host): void {
    const invoke = host.invoke.bind(host);
    host.invoke = async (...args) => {
      this.inFlight++;
      this.beat();
      try {
        return await invoke(...args);
      } finally {
        this.inFlight--;
        this.beat();
      }
    };
    this.watchTimers();
    this.watchChildren();
    this.watchDisk();
  }

  /** Whether a command is running, or something was written just now that a file watcher will report. */
  working(): boolean {
    return this.inFlight > 0 || Date.now() - this.lastWrite < DISK_MS;
  }

  /** Whether it is working or something happened just now. */
  active(): boolean {
    return this.working() || Date.now() - this.lastBeat < QUIET_MS;
  }

  /** Whether something is under way, or a timer comes due before `deadline`. */
  busy(deadline: number): boolean {
    if (this.active()) return true;
    const now = Date.now();
    for (const due of this.timers.values()) if (due <= deadline) return true;
    for (const child of this.children.values()) if (now - child.since < CHILD_MS) return true;
    return this.ending();
  }

  /** Whether a program that always ends by itself is still running, or a command that is running started one not long ago. */
  ending(): boolean {
    const now = Date.now();
    for (const child of this.children.values()) if (child.ends || (this.inFlight > 0 && now - child.since < PROCESS_MS)) return true;
    return false;
  }

  private watchTimers(): void {
    const { timers } = this;
    const clear = globalThis.clearTimeout;
    const tracked = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const timer: NodeJS.Timeout = realSetTimeout(() => {
        timers.delete(timer);
        this.beat();
        fn(...args);
      }, ms);
      timers.set(timer, Date.now() + (ms ?? 0));
      return timer;
    }) as typeof setTimeout;
    // util.promisify(setTimeout) reads its implementation off the function.
    globalThis.setTimeout = Object.defineProperties(tracked, Object.getOwnPropertyDescriptors(realSetTimeout));
    globalThis.clearTimeout = (timer) => {
      timers.delete(timer as NodeJS.Timeout);
      clear(timer);
    };
  }

  private watchChildren(): void {
    const spawn = childProcess.spawn;
    childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
      const child = spawn(...args);
      this.children.set(child, { since: Date.now(), ends: ENDS.test(args[0]) });
      this.beat();
      const gone = () => {
        this.children.delete(child);
        this.beat();
      };
      child.once('close', gone);
      child.once('error', gone);
      return child;
    }) as typeof spawn;
  }

  private watchDisk(): void {
    for (const name of ['writeFile', 'appendFile', 'rename', 'rm', 'mkdir'] as const) {
      const real = fsPromises[name] as (...args: unknown[]) => Promise<unknown>;
      (fsPromises as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => real(...args).finally(() => (this.lastWrite = Date.now()));
    }
  }
}

/**
 * The page's half, run in it before its own scripts: when it last did something (a DOM change, a scroll, a timer),
 * the one-shot timers it has waiting and whether an animation or transition is running.
 */
const PAGE_SCRIPT = `(() => {
  if (window.__smokeState) return;
  const set = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window);
  const due = new Map();
  let beat = performance.now();
  const mark = () => { beat = performance.now(); };
  window.setTimeout = (fn, ms, ...args) => {
    const id = set(() => { due.delete(id); mark(); if (typeof fn === 'function') fn(...args); }, ms);
    due.set(id, performance.now() + (Number(ms) || 0));
    return id;
  };
  window.clearTimeout = (id) => { due.delete(id); clear(id); };
  new MutationObserver(mark).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  for (const type of ['scroll', 'click', 'input', 'change', 'keydown', 'pointerdown', 'pointermove', 'pointerup', 'wheel']) window.addEventListener(type, mark, { capture: true, passive: true });
  // A sidebar or tab whose code is still being loaded.
  const loading = () => Boolean(document.querySelector('[data-testid=view-loading]'));
  const moving = (a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity);
  // Read after a painted frame, so what the last change scheduled for that frame has run.
  window.__smokeLoading = loading;
  window.__smokeState = (budget) => new Promise((done) => {
    const read = () => {
      const now = performance.now();
      done(now - beat >= ${QUIET_MS} && ![...due.values()].some((t) => t <= now + budget) && !loading() && !document.getAnimations().some(moving));
    };
    const frame = requestAnimationFrame(() => set(read, 0));
    set(() => { cancelAnimationFrame(frame); read(); }, 250);
  });
})()`;

/**
 * Lets the smoke wait for the app instead of the clock. `settled(ms)` resolves once everything the last action set off
 * is done, and sees what a plain sleep of `ms` would: a timer due within that time is waited for, one due after it is
 * not. A command still running after `ms` (a busy machine) gets up to LATE times as long, or PROCESS_MS when it is a
 * process that keeps it waiting.
 */
export class Settle {
  private readonly host = new HostActivity();
  private ask: BrowserWindow['webContents']['executeJavaScript'] = () => Promise.resolve(false);

  constructor(host: Host) {
    this.host.watch(host);
  }

  /** Follow a window from its next load on. */
  async attach(win: BrowserWindow): Promise<void> {
    // The person at the computer stays out of the checks: the real mouse passes through the window, and it never takes
    // the keyboard. What the checks send with `sendInputEvent` goes to the page directly.
    win.setIgnoreMouseEvents(true);
    win.setFocusable(false);
    const contents = win.webContents;
    // What reaches the page counts: an event, a click or a key, and a script, which mostly clicks or types something.
    const counted = <A extends unknown[], R>(call: (...args: A) => R) => (...args: A): R => {
      this.host.beat();
      return call(...args);
    };
    contents.send = counted(contents.send.bind(contents));
    contents.sendInputEvent = counted(contents.sendInputEvent.bind(contents));
    this.ask = contents.executeJavaScript.bind(contents);
    contents.executeJavaScript = counted(this.ask);
    // A window that has loaded nothing has no page to answer the debugger.
    await contents.loadURL('about:blank');
    contents.debugger.attach('1.3');
    await contents.debugger.sendCommand('Page.enable');
    await contents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_SCRIPT });
    // The page takes itself for focused whichever window the user works in, so runs side by side do not fight over focus.
    await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  }

  async settled(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const left = deadline - Date.now();
      if (this.host.busy(deadline)) {
        await pause(Math.min(10, left));
        continue;
      }
      const quiet = await Promise.race([this.page(left), pause(left).then(() => false)]);
      // Asked again: a command the page sent just before it went quiet has arrived by now.
      if (quiet && !this.host.active()) return;
      if (!quiet) await pause(10);
    }
    // Out of time: only a command still running is worth more of it, and what it answered has to reach the screen.
    for (const now = Date.now(); (this.host.working() && Date.now() < now + ms * (LATE - 1)) || (this.host.ending() && Date.now() < now + PROCESS_MS); ) await pause(10);
    for (const now = Date.now(); Date.now() < now + PROCESS_MS && (await this.loading()); ) await pause(20);
    await Promise.race([this.page(0), pause(ms)]);
  }

  private loading(): Promise<boolean> {
    return this.ask('window.__smokeLoading?.() ?? false').catch(() => false) as Promise<boolean>;
  }

  /** Whether nothing happens in the page and no timer of its is due within `budget`; answers after a painted frame. */
  private page(budget: number): Promise<boolean> {
    return this.ask(`window.__smokeState?.(${budget}) ?? false`).catch(() => false) as Promise<boolean>;
  }

  /** Sleep for exactly this long, for a check that something does not happen or that has nothing to wait on. */
  readonly pause = pause;
}
