import { spawnSync } from 'node:child_process';
import { promises as fs, mkdtempSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrowserWindow, Notification, app, clipboard, dialog, safeStorage, shell } from 'electron';
import { QuiverError, deepLinkInArgs, guardSecrets, launchedHidden, quitsWhenMainWindowCloses, trayVisible, type PendingApproval, type SecretsApi } from '@quiver/core';
import { hardenProgramSearch } from '@quiver/core/node';
import { LoginItems, electronLoginItemDriver } from './background';
import { checkedClipboard } from './clipboard';
import { Host } from './host';
import { registerIpc } from './ipc';
import { registerLinkScheme } from './link-scheme';
import { Updater } from './updater';
import { ElectronWebSessions } from './web-sessions';
import { BackgroundTray } from './tray';
import { createMainWindow, iconPath } from './window';

process.env.QUIVER_VERSION = app.getVersion();
// On Windows no program started by a bare name is looked for in the current folder first: for a process started in a
// workspace that folder is the repository's, which could hold a `git.exe`. Runner tasks get the user's own setting back.
hardenProgramSearch();
// Windows groups taskbar entries and notifications by this id; the installer gives the shortcut the same one.
app.setAppUserModelId('dev.quiver.app');
if (process.env.QUIVER_SMOKE) {
  // Smoke runs must never touch the real user configuration or recent workspaces. Set before Electron is ready, so its
  // own processes (GPU, network) keep their caches there too.
  app.setPath('userData', mkdtempSync(path.join(os.tmpdir(), 'quiver-smoke-userdata-')));
  // The smoke's UI checks need a window that keeps painting: Chromium stops drawing one that other windows cover,
  // and then screenshots go stale and wheel and drag input is never delivered.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  // Electron answers an uncaught exception with a dialog and waits for someone to close it; a smoke has nobody there, so
  // it would hang, and every other smoke on the machine would wait for it. It fails with the error instead. Until here,
  // scripts/smoke-crash.cjs did the same for an error while the modules above loaded.
  process.on('uncaughtException', (err) => void endSmoke(`SMOKE FAILED: uncaught exception in the main process: ${err?.stack ?? String(err)}`));
  (globalThis as { quiverSmokeLoaded?: () => void }).quiverSmokeLoaded?.();
  // scripts/smoke.mjs is gone (stopped, or killed): the next smoke may start, so this one must not run on beside it.
  if (process.channel) process.once('disconnect', () => void endSmoke('SMOKE FAILED: the script that started it is gone'));
}

let smokeEnding = false;
/** Ends a smoke run that cannot go on: what it started is stopped, for a few seconds at most, and its app folder removed. */
async function endSmoke(message: string): Promise<void> {
  if (smokeEnding) return;
  smokeEnding = true;
  setTimeout(() => app.exit(1), 5000);
  try {
    writeSync(2, `${message}\n`);
  } catch {
    // Nobody reads the output any more.
  }
  if (process.platform === 'win32') killOwnTree();
  try {
    await host?.stop();
    if (host) await fs.rm(app.getPath('userData'), { recursive: true, force: true });
  } catch {
    // The run has failed either way.
  }
  app.exit(1);
}

/**
 * Windows: ends this process and all it started, at once. The checks go on while the host stops, so stopping the host
 * first could leave a program one of them started just then: its shell is killed, and nothing finds it without. Waiting
 * for taskkill keeps this process from starting more; the script removes the folder (scripts/smoke-folder.mjs).
 */
function killOwnTree(): void {
  const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  spawnSync(taskkill, ['/PID', String(process.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
}

/**
 * Secrets encrypted with the OS keychain (`enc:`). Without one they are kept as `plain:`, and read back as they are.
 * With one, anything that is not an `enc:` value was not stored by this machine: `.quiver/local` sits in the project
 * folder, where a repository or an archive can ship it, so a `plain:` or unprefixed value there is someone else's
 * choice of password, token or cookie. It is refused (SECRET_UNAVAILABLE, reason `not-encrypted-here`), and readers
 * treat it as no secret. `guardSecrets` refuses the same way a value encrypted for one place of a secret set.
 */
function makeSecrets(): SecretsApi {
  const available = safeStorage.isEncryptionAvailable();
  return guardSecrets({
    available,
    encrypt: (plain) => (available ? `enc:${safeStorage.encryptString(plain).toString('base64')}` : `plain:${plain}`),
    decrypt: (cipher) => {
      if (cipher.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(cipher.slice(4), 'base64'));
      if (!cipher) return '';
      if (available) {
        throw new QuiverError(
          'SECRET_UNAVAILABLE',
          'A stored secret is not encrypted on this machine (it came with the project, an archive or another machine), so Quiver does not use it. Enter it again in Quiver.',
          { reason: 'not-encrypted-here' },
        );
      }
      if (cipher.startsWith('plain:')) return cipher.slice(6);
      return cipher;
    },
  });
}

function broadcast(message: { event: string; payload: unknown }): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('quiver:event', message);
  }
  // The tray shows the MCP server and the approvals waiting, and comes and goes with Keep running.
  if (message.event === 'config.changed') syncTray();
  else if (message.event === 'mcp.status' || message.event === 'mcp.activity') tray?.refresh();
}

/** A link that came before there was a host to give it to. */
let earlyLink: string | null = null;

/** The system opened a `quiver://` link: bring the window up and let it show what the link names. */
function receiveLink(url: string): void {
  // Quitting: a window opened now would close at once.
  if (quitStage !== 'running') return;
  if (host) host.openLink(url);
  else earlyLink = url;
  if (ready) showMainWindow();
  else windowAsked = true;
}

/** The app window (sign-in windows are BrowserWindows too, so it is tracked rather than looked up). */
let mainWindow: BrowserWindow | null = null;

/** Shows the app window, restoring it when minimized and creating it when there is none (closed, or a hidden start). */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    const win = createMainWindow();
    mainWindow = win;
    win.on('closed', () => {
      if (mainWindow !== win) return;
      mainWindow = null;
      // Only the app window decides whether Quiver quits: sign-in windows close themselves when a sign-in is done.
      const keepRunning = host?.api.config.get().background.keepRunning ?? false;
      if (quitsWhenMainWindowCloses({ platform: process.platform, keepRunning, startedHidden, smoke: Boolean(process.env.QUIVER_SMOKE) })) app.quit();
      else syncTray();
    });
    syncTray();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** This launch was started by the login item: no window until one is asked for. Known once the app is ready. */
let startedHidden = false;
let tray: BackgroundTray | null = null;

/** The tray stays while Keep running is on, and after a hidden start (otherwise nothing on screen would reach Quiver). */
function syncTray(): void {
  if (!tray || !host) return;
  const windowOpen = Boolean(mainWindow && !mainWindow.isDestroyed());
  if (trayVisible({ keepRunning: host.api.config.get().background.keepRunning, startedHidden, windowOpen })) tray.show();
  else tray.hide();
}

async function pickFolder(): Promise<string | undefined> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Open project folder' });
  return result.canceled ? undefined : result.filePaths[0];
}

async function pickFile(options: { title?: string; filters?: { name: string; extensions: string[] }[]; defaultPath?: string } = {}): Promise<string | undefined> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'promptToCreate'],
    title: options.title ?? 'Pick a file',
    filters: options.filters,
    defaultPath: options.defaultPath,
  });
  return result.canceled ? undefined : result.filePaths[0];
}

async function pickSavePath(options: { title?: string; filters?: { name: string; extensions: string[] }[]; defaultPath?: string } = {}): Promise<string | undefined> {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const result = await dialog.showSaveDialog(win, {
    title: options.title,
    filters: options.filters,
    defaultPath: options.defaultPath,
    // Windows and macOS ask by themselves; Linux only when told to.
    properties: ['showOverwriteConfirmation'],
  });
  return result.canceled ? undefined : result.filePath;
}

async function revealFolder(folder: string): Promise<void> {
  const error = await shell.openPath(folder);
  if (error) throw new Error(error);
}

/** An agent's call waits for an answer while Quiver is behind other windows: a click on the notification brings it up. */
function notifyApproval(pending: PendingApproval): void {
  if (BrowserWindow.getFocusedWindow() || !Notification.isSupported()) return;
  const where = pending.workspace ? ` in ${pending.workspace.name}` : '';
  const notification = new Notification({ title: `${pending.agent.name} asks to run ${pending.title}`, body: `${pending.commandId}${where}. Open Quiver to allow or deny it.` });
  // With Quiver in the background there may be no window: the click opens one.
  notification.on('click', () => showMainWindow());
  notification.show();
}

let host: Host | null = null;

async function main(): Promise<void> {
  await app.whenReady();
  startedHidden =
    !process.env.QUIVER_SMOKE && launchedHidden({ argv: process.argv, wasOpenedAtLogin: process.platform === 'darwin' ? app.getLoginItemSettings().wasOpenedAtLogin : false });

  // The smoke test checks the "no updater" path; with QUIVER_UPDATE_FEED it drives the real one against a local feed instead.
  const updates =
    process.env.QUIVER_SMOKE && !process.env.QUIVER_UPDATE_FEED
      ? undefined
      : new Updater({
          version: app.getVersion(),
          channel: () => host?.api.config.get().updates.channel ?? 'stable',
          emit: (state) => broadcast({ event: 'app.update', payload: state }),
        });
  // The smoke must never register a real login item: a recorder stands in for the calls, posing as an installed app.
  const loginItems = new LoginItems(process.env.QUIVER_SMOKE ? (await import('./smoke/fake-login-item')).fakeLoginItemDriver() : electronLoginItemDriver());
  host = new Host({
    userDataDir: app.getPath('userData'),
    version: app.getVersion(),
    secrets: makeSecrets(),
    broadcast,
    pickFolder,
    pickFile,
    pickSavePath,
    // The smoke must never touch what the user has copied: a recorder stands in for the system clipboard.
    clipboard: process.env.QUIVER_SMOKE ? (await import('./smoke/fake-clipboard')).fakeClipboard : checkedClipboard(clipboard),
    revealFolder: process.env.QUIVER_SMOKE ? undefined : revealFolder,
    updates,
    // The smoke signs in against a local fake that needs no hands, so its window stays hidden.
    web: new ElectronWebSessions({ show: !process.env.QUIVER_SMOKE }),
    notifyApproval: process.env.QUIVER_SMOKE ? undefined : notifyApproval,
    // The `quiver` shims electron-builder puts beside app.asar (resources/cli in this repository).
    cliShims: app.isPackaged ? path.join(process.resourcesPath, 'cli') : undefined,
    background: loginItems,
  });
  registerIpc(host);
  if (earlyLink) host.openLink(earlyLink);
  // The window opens as soon as the settings are read, and loads its page while the host reopens the workspaces.
  const started = host.start();
  await Promise.race([host.configLoaded, started]);

  if (process.env.QUIVER_SMOKE) {
    await started;
    const code =
      updates && process.env.QUIVER_UPDATE_FEED ? await (await import('./smoke-update')).runUpdateSmoke(updates) : await (await import('./smoke')).runSmokeTest(host, (prepare) => createMainWindow({ show: Boolean(process.env.QUIVER_SMOKE_SHOTS), prepare }));
    await host.stop();
    await fs.rm(app.getPath('userData'), { recursive: true, force: true }).catch(() => {});
    // Tells scripts/smoke.mjs that nothing is left to do: Windows can take many seconds to end the process.
    console.log('[smoke] stopped');
    // Piped stdout is asynchronous on Windows; give the final summary line a moment to leave the process.
    await new Promise((r) => setTimeout(r, 150));
    app.exit(code);
    return;
  }

  registerLinkScheme();

  tray = new BackgroundTray({
    icon: iconPath,
    status: () => {
      const mcp = host!.mcpStatus();
      return { mcpEnabled: host!.api.config.get().mcp.enabled, listening: mcp.running, url: `http://127.0.0.1:${mcp.port}/mcp`, pending: host!.approvals.list().length };
    },
    open: () => showMainWindow(),
    quit: () => app.quit(),
  });
  // A hidden start stops here: the host reopens the workspaces and starts the MCP server without a window.
  ready = true;
  if (!startedHidden || windowAsked) showMainWindow();
  syncTray();
  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) showMainWindow();
  });
  await started;

  // An installed app makes its login item match the setting at each start: it follows the executable after an update,
  // and one left behind (turned off from a development build) goes. Nothing is written when it already matches.
  await loginItems.sync(host.api.config.get().background.startAtLogin).catch((err) => console.warn(`[quiver] could not update the login item: ${(err as Error).message}`));

  // Look for a newer release shortly after launch, then every six hours, or every hour on the beta
  // channel so a merged change reaches testers soon. Nothing is downloaded until asked.
  if (updates?.state().supported) {
    const hour = 60 * 60 * 1000;
    let lastCheck = Date.now();
    setTimeout(() => void updates.check('auto'), 10_000);
    setInterval(() => {
      const state = updates.state();
      if (!(state.betaSupported && state.channel === 'beta') && Date.now() - lastCheck < 6 * hour - 60_000) return;
      lastCheck = Date.now();
      void updates.check('auto');
    }, hour);
  }
}

// Closing the app window decides whether Quiver quits (see showMainWindow); the last sign-in window closing never
// does. The listener stays, since without one Electron quits whenever every window is closed. The smoke destroys its
// window itself and exits with the check result.
app.on('window-all-closed', () => {});

// Quitting waits for the host to stop (port forwards, tunnels and the processes behind them, the MCP server), at
// most QUIT_STOP_MS, then quits for real: a stop left running would end with the process, and forwards and tunnels
// on macOS and Linux lead their own process groups, so they would outlive Quiver. The smoke exits with app.exit,
// which skips this.
const QUIT_STOP_MS = 8000;
let quitStage: 'running' | 'stopping' | 'stopped' = 'running';
app.on('before-quit', (event) => {
  if (!host || quitStage === 'stopped') return;
  event.preventDefault();
  if (quitStage === 'stopping') return;
  quitStage = 'stopping';
  const stopping = host.stop().catch((err) => console.warn(`[quiver] stopping before quit failed: ${(err as Error).message}`));
  void Promise.race([stopping, new Promise((r) => setTimeout(r, QUIT_STOP_MS))]).finally(() => {
    quitStage = 'stopped';
    app.quit();
  });
});

/** The settings are read, so the window may be shown; a second launch before that only asks for the window. */
let ready = false;
let windowAsked = false;

// One Quiver per user data folder: a second one would start a second host that fights over the MCP port. A second
// launch hands over to the first, which shows its window. Development builds share the installed app's folder and
// are run beside it on purpose, and the smoke has its own folder, so neither takes the lock.
const singleInstance = !app.isPackaged || Boolean(process.env.QUIVER_SMOKE) || app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const link = deepLinkInArgs(argv);
    if (link) return receiveLink(link);
    // A second login item (two autostart entries) starting Quiver hidden again asks for nothing.
    if (launchedHidden({ argv })) return;
    if (ready) showMainWindow();
    else windowAsked = true;
  });
  // macOS hands links over as an event, also the one that started Quiver; elsewhere they are in the command line.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    receiveLink(url);
  });
  const link = process.env.QUIVER_SMOKE ? null : deepLinkInArgs(process.argv);
  if (link) receiveLink(link);
  void main().catch((err) => {
    console.error('[quiver] fatal', err);
    app.exit(1);
  });
}
