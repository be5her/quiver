import path from 'node:path';
import { QuiverError } from '@quiver/core';
import { resolveProjectPath, type ProjectPath } from '@quiver/core/node';

export { realPathOf } from '@quiver/core/node';

/**
 * Where `given` (as typed: relative to the project folder, or absolute) is, for an agent: `abs`, its real path (links
 * followed, a dangling one by its target), for one inside the project, else a reason it is refused. `.git` and
 * `.quiver` are refused for reading and writing alike, however spelled (`.GIT`, `.quiver.`), and so is an alternate
 * data stream on Windows; with `writing`, a link as the last part of the path too. Read or write `abs`, never the path
 * as given: that is the one checked.
 */
export function agentPath(projectDir: string, given: string, options: { writing?: boolean } = {}): Promise<ProjectPath> {
  return resolveProjectPath(projectDir, given, options);
}

/**
 * The file an export (db.export, metabase.export) writes: `given` against the project folder, with `.<extension>`
 * added when it has none. The user may pick any path; an agent only one `agentPath` lets it write, and the real path
 * it gives back is the one written, so check it before anything runs (in `beforeApproval` too).
 */
export async function exportPath(projectDir: string, given: string, extension: string, caller: string): Promise<string> {
  const target = path.isAbsolute(given) ? given : path.resolve(projectDir, given);
  const named = path.extname(target) ? target : `${target}.${extension}`;
  if (caller !== 'mcp') return named;
  const placed = await agentPath(projectDir, named, { writing: true });
  if (placed.refused !== undefined) throw new QuiverError('INVALID_INPUT', `Agents may only export inside the project folder: ${placed.refused}`, { reason: 'path-refused' });
  return placed.abs;
}
