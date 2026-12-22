import { promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import { projectPathRefusal } from '../project-path';

/** More links than this on the way to one path is a loop, or something built to look like one. */
const MAX_LINK_HOPS = 40;

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function follow(abs: string, hops: number): Promise<string> {
  try {
    return await fs.realpath(abs);
  } catch (err) {
    if (!isMissing(err) && (err as NodeJS.ErrnoException).code !== 'ELOOP') throw err;
  }
  let st: Stats | null = null;
  try {
    st = await fs.lstat(abs);
  } catch (err) {
    if (!isMissing(err)) throw err;
  }
  if (st?.isSymbolicLink()) {
    // A dangling link (or junction): judged by where it points, since writing to it creates its target.
    if (hops >= MAX_LINK_HOPS) throw new Error(`${abs} goes through more than ${MAX_LINK_HOPS} links`);
    const target = await fs.readlink(abs);
    const parent = await follow(path.dirname(abs), hops + 1);
    return walk(parent, target, hops + 1);
  }
  // Under its real parent whether it exists or not: a part made between the two looks above still has its parents'
  // links followed.
  const parent = path.dirname(abs);
  if (parent === abs) return abs;
  return path.join(await follow(parent, hops), path.basename(abs));
}

/**
 * `target` (a link's content, relative to `from` or absolute) followed one part at a time: each part's own links are
 * followed before the next is applied, so `link/..` goes up from where the link really leads, as the file system has
 * it, and not from where the link sits.
 */
async function walk(from: string, target: string, hops: number): Promise<string> {
  const root = path.parse(target).root;
  let at = root ? root : from;
  for (const part of target.slice(root.length).split(/[\\/]+/)) {
    if (!part || part === '.') continue;
    at = part === '..' ? path.dirname(at) : await follow(path.join(at, part), hops);
  }
  return at;
}

/**
 * The real path of `abs`: every link on the way followed, a link whose target does not exist by where it points
 * (read with `lstat` and `readlink`), and a part that does not exist yet kept as it is under its real parent. So a
 * file still to be written resolves to where it would really land.
 */
export function realPathOf(abs: string): Promise<string> {
  return follow(path.resolve(abs), 0);
}

export type ProjectPath = { abs: string; rel: string; refused?: undefined } | { abs?: undefined; rel?: undefined; refused: string };

/**
 * Where `given` (relative to the project folder, or absolute) really is, judged by `projectPathRefusal`: `abs` is the
 * real path (links followed) to read or write, `rel` its project-relative form with forward slashes. Refused: outside
 * the project folder (also through a link, a dangling one by its target), under `.git` or `.quiver` (as typed or as
 * really reached), an alternate data stream on Windows, and with `writing` a link as the last part of the path (a
 * write through it would land wherever it points next).
 */
export async function resolveProjectPath(projectDir: string, given: string, options: { writing?: boolean } = {}): Promise<ProjectPath> {
  const trimmed = given.trim();
  if (!trimmed) return { refused: 'A path is required' };
  const windows = process.platform === 'win32';
  const root = path.resolve(projectDir);
  // `resolve`, not `normalize`: no separator stays at the end, where it would make `lstat` look through a link.
  const abs = path.resolve(root, trimmed);
  const refuse = (why: string): ProjectPath => ({ refused: `${trimmed} ${why}` });
  if (windows && abs.slice(path.parse(abs).root.length).includes(':')) return refuse('names an alternate data stream (a ":" in a file name)');
  // As typed: `.git` reached through a link named otherwise is caught below by the real path, a `.quiver.` that the
  // real path no longer spells that way here.
  const typed = path.relative(root, abs);
  const typedRefusal = projectPathRefusal(typed, { windows });
  if (typedRefusal && typedRefusal !== 'is outside the project folder') return refuse(typedRefusal);
  let realRoot: string;
  let real: string;
  try {
    [realRoot, real] = await Promise.all([realPathOf(root), realPathOf(abs)]);
  } catch (err) {
    return refuse(`cannot be resolved (${(err as Error).message})`);
  }
  const back = path.relative(realRoot, real);
  const realRefusal = projectPathRefusal(back, { windows });
  if (realRefusal) return refuse(realRefusal === 'is outside the project folder' && !typedRefusal ? `${realRefusal} (a link leads out of it)` : realRefusal);
  if (options.writing) {
    const st = await fs.lstat(abs).catch(() => null);
    if (st?.isSymbolicLink()) return refuse('is a link; Quiver does not write through one');
  }
  return { abs: real, rel: back.split(path.sep).join('/') };
}
