import { app } from 'electron';

/** What Windows starts for a link: Quiver, with the link after `--`, so nothing in it is read as a switch. */
const ARGS = ['--'];

/**
 * Make `quiver://` links open this Quiver. On Windows the app registers itself for the user, at a start where the
 * registration is missing or names another executable; the uninstaller removes it (resources/installer.nsh). macOS
 * reads it from the bundle and Linux from the desktop entry of the .deb, both written by electron-builder
 * (`protocols` in electron-builder.yml).
 *
 * Only an installed app does this. A development build would take the links over from it, and so would a packaged copy
 * run beside it with a data folder of its own.
 */
export function registerLinkScheme(): void {
  if (process.platform !== 'win32' || !app.isPackaged || app.commandLine.hasSwitch('user-data-dir')) return;
  if (app.isDefaultProtocolClient('quiver', process.execPath, ARGS)) return;
  if (!app.setAsDefaultProtocolClient('quiver', process.execPath, ARGS)) console.warn('[quiver] could not register quiver:// links');
}
