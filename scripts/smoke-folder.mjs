// The one temporary folder a smoke run puts everything in (`TEMP` or `TMPDIR` of what it starts), so nothing of it stays
// behind. The app removes its folders itself, but not what the browser still has open: that goes when the processes have
// ended. A run that was killed cannot clean up; the next one does it, as only one runs at a time (smoke-lock.mjs).
import { mkdtempSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PREFIX = 'quiver-smoke-run-';

/**
 * Removes the folders of this run and of earlier ones, at the start and at the end of a run. Only for the run that has the
 * lock. Windows frees a file a moment after its process ended, so it tries again for `waitMs`; what is still held then is
 * left to the next time.
 */
export async function clearRunFolders(base = os.tmpdir(), waitMs = 3000) {
  const until = Date.now() + waitMs;
  const folders = (await readdir(base).catch(() => [])).filter((name) => name.startsWith(PREFIX));
  await Promise.all(folders.map((name) => remove(path.join(base, name), until)));
}

/** Not with `maxRetries` of `rm`: that tries again at every level, so one program in a folder a few levels down takes minutes. */
async function remove(folder, until) {
  for (;;) {
    try {
      return await rm(folder, { recursive: true, force: true });
    } catch {
      if (Date.now() >= until) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

/** Makes the folder of this run. */
export function makeRunFolder(base = os.tmpdir()) {
  return mkdtempSync(path.join(base, PREFIX));
}

/** The environment with `folder` as the place for temporary files, whatever way Windows spells the names that are there. */
export function withTempFolder(env, folder) {
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(temp|tmp|tmpdir)$/i.test(name)));
  return { ...rest, TEMP: folder, TMP: folder, TMPDIR: folder };
}
