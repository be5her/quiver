import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { autoRunKey, canonicalJson, parseAutoRunFile, type AutoRunApi, type AutoRunFile, type AutoRunKind } from '../auto-run';
import type { WorkspaceInfo } from '../types';

export const AUTO_RUN_FILE = 'auto-run-approvals.json';

/** The SHA-256 (hex) of a spec's canonical JSON: what an approval stores. */
export function autoRunHash(spec: unknown): string {
  return createHash('sha256').update(canonicalJson(spec)).digest('hex');
}

/**
 * This machine's auto-run approvals (see `AutoRunApi`), in their own file in the app data folder: not `.quiver/local`,
 * which a repository can ship, and not the global config. Every write re-reads the file first and lands with a rename,
 * one at a time, so the app and the headless CLI sharing a data folder keep each other's entries. Without a file
 * (unit tests) the approvals live in memory.
 */
export class AutoRunApprovals implements AutoRunApi {
  private readonly memory: AutoRunFile = parseAutoRunFile(null);
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: string | null,
    readonly enabled = true,
  ) {}

  /** A file that cannot be read (after a few tries) approves nothing. */
  async isApproved(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind, id: string, spec: unknown): Promise<boolean> {
    if (spec === null || spec === undefined) return false;
    try {
      const approved = (await this.read()).approved[autoRunKey(ws.id, kind, id)];
      return approved === autoRunHash(spec);
    } catch {
      return false;
    }
  }

  /** A file that cannot be read (after a few tries) has none. */
  async has(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind, id: string): Promise<boolean> {
    try {
      return typeof (await this.read()).approved[autoRunKey(ws.id, kind, id)] === 'string';
    } catch {
      return false;
    }
  }

  approve(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind, id: string, spec: unknown): Promise<void> {
    if (spec === null || spec === undefined) return Promise.resolve();
    const hash = autoRunHash(spec);
    return this.change((approved) => {
      const key = autoRunKey(ws.id, kind, id);
      if (approved[key] === hash) return false;
      approved[key] = hash;
      return true;
    });
  }

  /** The ids approved for this kind in this workspace; a file that cannot be read lists none. */
  async list(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind): Promise<string[]> {
    const prefix = autoRunKey(ws.id, kind, '');
    try {
      return Object.keys((await this.read()).approved)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
    } catch {
      return [];
    }
  }

  forget(ws: Pick<WorkspaceInfo, 'id'>, kind: AutoRunKind, id: string): Promise<void> {
    return this.change((approved) => {
      const key = autoRunKey(ws.id, kind, id);
      if (!(key in approved)) return false;
      delete approved[key];
      return true;
    });
  }

  /**
   * The approvals on disk now. No file yet, or one that is not JSON, holds none; any other error (after a few tries
   * for the moment Windows holds the file) rejects, so a write never replaces approvals it could not read.
   */
  private async read(): Promise<AutoRunFile> {
    if (!this.file) return this.memory;
    const file = this.file;
    let text: string;
    try {
      text = await withRetry(() => fs.readFile(file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return parseAutoRunFile(null);
      throw err;
    }
    try {
      return parseAutoRunFile(JSON.parse(text));
    } catch (err) {
      if (err instanceof SyntaxError) return parseAutoRunFile(null);
      throw err;
    }
  }

  /** Apply `edit` to the approvals as they are on disk now and write them back if it changed something. */
  private change(edit: (approved: Record<string, string>) => boolean): Promise<void> {
    const next = this.queue.then(async () => {
      const current = await this.read();
      if (!edit(current.approved) || !this.file) return;
      const file = this.file;
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
      try {
        await withRetry(() => fs.rename(tmp, file));
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }
}

/** Windows refuses a read of, or a rename over, a file another process has open for a moment (EPERM, EBUSY); try a few times. */
export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
