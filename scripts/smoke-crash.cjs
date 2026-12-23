// Loaded into Electron before the app (`electron -r`), only by `npm run smoke`. An error while the app's own modules load
// (a package missing from node_modules, a broken top level) would open Electron's error dialog and wait for someone to
// close it, with every other smoke on the machine waiting too. It ends the run instead. Once the app has loaded, its
// own handler takes over (src/main/index.ts), which also stops what the run started.
const { writeSync } = require('node:fs');
const { app } = require('electron');

const crashed = (err) => {
  try {
    writeSync(2, `SMOKE FAILED: Quiver could not load: ${(err && err.stack) || String(err)}\n`);
  } finally {
    app.exit(1);
  }
};
process.on('uncaughtException', crashed);
process.on('unhandledRejection', crashed);
globalThis.quiverSmokeLoaded = () => {
  process.off('uncaughtException', crashed);
  process.off('unhandledRejection', crashed);
};
