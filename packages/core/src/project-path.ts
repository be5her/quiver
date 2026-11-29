// What a path given to Quiver may reach inside a project folder. Pure: the file system part (links followed, dangling
// ones by where they point) is `resolveProjectPath` in `node/project-path.ts`.

/** Folders no path given by a caller may reach: the repository's own data (hooks, config) and Quiver's (items, secrets). */
export const RESERVED_PROJECT_FOLDERS = ['.git', '.quiver'] as const;

/**
 * A path segment as Windows reads it: case folded and trailing dots and spaces dropped (Win32 strips them, so
 * `.quiver.` and `.git ` open `.quiver` and `.git`). Used everywhere: macOS folds case too, and refusing `.git ` on
 * Linux costs nothing.
 */
export function pathSegmentKey(segment: string): string {
  return segment.replace(/[. ]+$/, '').toLowerCase();
}

/**
 * Why a path relative to the project folder (`path.relative(projectDir, p)`, either separator) is refused, or null:
 * the folder itself, one that leaves it (`..`, another drive), one under `.git` or `.quiver` at any depth, and on
 * Windows a segment holding `:` (an alternate data stream, `file.txt:hidden`).
 */
export function projectPathRefusal(rel: string, options: { windows?: boolean } = {}): string | null {
  if (!rel || rel === '.') return 'is the project folder itself';
  if (/^[\\/]/.test(rel) || /^[A-Za-z]:/.test(rel)) return 'is outside the project folder';
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments[0] === '..') return 'is outside the project folder';
  for (const segment of segments) {
    if (options.windows && segment.includes(':')) return 'names an alternate data stream (a ":" in a file name)';
    const key = pathSegmentKey(segment);
    const reserved = RESERVED_PROJECT_FOLDERS.find((folder) => folder === key);
    if (reserved) return `is inside ${reserved}, which ${reserved === '.git' ? "holds the repository's own data" : "holds Quiver's own data and secrets"}`;
  }
  return null;
}
