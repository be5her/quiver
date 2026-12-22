import type { BrowserWindow } from 'electron';

/**
 * Keeps the person at the computer out of the smoke's window, and the smoke out of their way. The real mouse passes
 * through it (a pointer resting on it would hover rows, end drags and scroll lists), it never takes the keyboard, and
 * it opens behind nobody's typing. What the checks send with `sendInputEvent` goes to the page directly and is not
 * affected.
 */
export function isolateWindow(win: BrowserWindow, options: { show: boolean }): void {
  win.setIgnoreMouseEvents(true);
  win.setFocusable(false);
  if (options.show) win.once('ready-to-show', () => win.showInactive());
}

/** The page takes itself for focused though its window never is. Needs a loaded page to answer the debugger. */
export async function emulateFocus(win: BrowserWindow): Promise<void> {
  win.webContents.debugger.attach('1.3');
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
}
