import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/*.test.ts', 'scripts/**/*.test.mjs'],
    environment: 'node',
    // The default of 5 s runs out on a computer busy with something else: many tests start git or other processes.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
