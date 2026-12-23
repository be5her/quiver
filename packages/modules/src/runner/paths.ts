import path from 'node:path';

/**
 * Whether a path relative to a folder (`path.relative(folder, p)`) leaves it: `..` or `../x`, or another drive. A
 * folder named `..cache` inside it does not. The runner's one test for this, for saved, started and discovered paths.
 */
export function leavesFolder(back: string): boolean {
  return back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back);
}
