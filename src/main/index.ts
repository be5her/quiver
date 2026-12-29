import { app } from 'electron';

/** Early events that arrived while the rest of the main process was loading. */
export interface MainHandoff {
  secondInstanceArgvs: string[][];
  openUrls: string[];
  onSecondInstance: ((argv: string[]) => void) | null;
  onOpenUrl: ((url: string) => void) | null;
}

// One Quiver per user data folder: a second one would start a second host that fights over the MCP port. A second
// launch hands its command line over to the first and exits before loading the host, modules or dependencies, so
// clicking a quiver:// link pays only Electron's process start and the lock handshake. Development builds share the
// installed app's folder and are run beside it on purpose, and the smoke has its own folder, so neither takes the lock.
const singleInstance = !app.isPackaged || Boolean(process.env.QUIVER_SMOKE) || app.requestSingleInstanceLock();
if (!singleInstance) {
  app.exit(0);
} else {
  const handoff: MainHandoff = { secondInstanceArgvs: [], openUrls: [], onSecondInstance: null, onOpenUrl: null };
  app.on('second-instance', (_event, argv) => {
    if (handoff.onSecondInstance) handoff.onSecondInstance(argv);
    else handoff.secondInstanceArgvs.push(argv);
  });
  // macOS hands links over as an event, also the one that started Quiver; elsewhere they are in the command line.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (handoff.onOpenUrl) handoff.onOpenUrl(url);
    else handoff.openUrls.push(url);
  });
  void import('./boot')
    .then(({ startMain }) => startMain(handoff))
    .catch((err) => {
      console.error('[quiver] fatal', err);
      app.exit(1);
    });
}
