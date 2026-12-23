import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';

/**
 * Runtime dependencies that stay outside the main bundle and are resolved from node_modules, most of them only when a
 * module first needs them.
 * Keep in sync with the root package.json "dependencies" so packaging picks them up.
 */
const externalRuntimeDeps = ['mysql2', /^mysql2\//, 'ioredis', 'graphql', /^graphql\//, 'electron-updater', /^node:/, /^@modelcontextprotocol\/sdk/, 'kafkajs', 'amqplib', /^@aws-sdk\//, /^@smithy\//];
/**
 * Loaded at every start, so they go into the bundle: as almost 300 small files they took as long to load as everything
 * else together. (electron-vite leaves the package.json dependencies out of the bundle unless told otherwise.)
 */
const bundledDeps = ['undici', 'zod', 'yaml'];
/** Dev-only: the smoke test's fake WebSocket server. Loaded lazily, never shipped. */
const externalDevDeps = ['ws'];

/**
 * Builds the main process, the `quiver` command line (out/main/cli.js, which must never load Electron) and the
 * preload script. The renderer is an Angular application with its
 * own build (src/renderer, `ng build` into out/renderer); `npm run dev` points Electron at its dev server.
 */
export default defineConfig({
  main: {
    build: {
      externalizeDeps: { exclude: bundledDeps },
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts'), cli: resolve(__dirname, 'src/cli/index.ts') },
        external: [...externalRuntimeDeps, ...externalDevDeps],
      },
    },
  },
  preload: {},
});
