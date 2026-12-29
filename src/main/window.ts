import { join } from 'node:path';
import { BrowserWindow, app } from 'electron';
import { openExternal } from './external';

/** Windows and macOS take the window icon from the executable and the bundle; Linux and dev runs need it here. */
export const iconPath = app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(app.getAppPath(), 'resources', 'icon.png');

/** `prepare` runs before the page loads; the smoke hooks into the page there, and shows its window without taking the focus. */
export function createMainWindow(options: { show?: boolean; prepare?: (win: BrowserWindow) => Promise<void> } = {}): BrowserWindow {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 900,
    minHeight: 560,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#14181d',
    title: 'Quiver',
    icon: process.platform === 'darwin' ? undefined : iconPath,
    webPreferences: {
      preload: join(app.getAppPath(), 'out/preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => {
    if (options.show === false) return;
    if (options.prepare) win.showInactive();
    else win.show();
  });

  // Links open in the system browser, never inside the app; only http, https and mailto (see openExternal).
  win.webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url).catch((err) => console.warn('[quiver] could not open link', err));
    return { action: 'deny' };
  });
  // A plain anchor navigates the window itself; the page has the host bridge, so it never leaves the app's own page.
  win.webContents.on('will-navigate', (event, url) => {
    if (withoutHash(url) === withoutHash(win.webContents.getURL())) return;
    event.preventDefault();
    void openExternal(url).catch((err) => console.warn('[quiver] could not open link', err));
  });

  const forwardConsole = process.env.QUIVER_SMOKE || process.env.ELECTRON_RENDERER_URL;
  if (forwardConsole) {
    win.webContents.on('console-message', (event) => {
      console.log(`[renderer:${event.level}] ${event.message}`);
    });
  }

  const load = () => (process.env.ELECTRON_RENDERER_URL ? win.loadURL(process.env.ELECTRON_RENDERER_URL) : win.loadFile(join(app.getAppPath(), 'out/renderer/index.html')));
  if (options.prepare) void options.prepare(win).then(load);
  else void load();
  return win;
}

function withoutHash(url: string): string {
  const i = url.indexOf('#');
  return i < 0 ? url : url.slice(0, i);
}
