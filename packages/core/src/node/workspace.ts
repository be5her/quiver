import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import type { WorkspaceApi, WorkspaceInfo } from '../types';
import { FileStore } from './file-store';

export const WORKSPACE_DIR = '.quiver';

export function workspaceIdFor(folder: string): string {
  const normalized = path.resolve(folder).replace(/\\/g, '/').toLowerCase();
  return createHash('sha1').update(normalized).digest('hex').slice(0, 12);
}

interface StateDoc {
  [key: string]: unknown;
}

export class WorkspaceSession implements WorkspaceApi {
  readonly id: string;
  readonly name: string;
  readonly store: FileStore;
  private state: Promise<StateDoc> | null = null;
  private stateWrite: Promise<void> = Promise.resolve();
  /** A write that has not started yet; it saves the document as it is when it does, so later changes join it. */
  private stateQueued: Promise<void> | null = null;

  constructor(
    readonly path: string,
    private readonly events: {
      onStoreChange(workspaceId: string, collection: string): void;
      onStateChange(workspaceId: string, key: string): void;
      /** The schema of a committed collection's items, so saves keep the fields this version does not know. */
      schemaOf?(collection: string): z.ZodType | undefined;
    },
  ) {
    this.id = workspaceIdFor(path);
    this.name = pathBasename(path);
    this.store = new FileStore(
      pathJoin(path, WORKSPACE_DIR),
      (collection) => events.onStoreChange(this.id, collection),
      (collection) => events.schemaOf?.(collection),
    );
  }

  async init(): Promise<void> {
    await this.store.init();
    this.store.watch();
  }

  info(): WorkspaceInfo {
    return { id: this.id, path: this.path, name: this.name };
  }

  /** Read once and shared: two reads at the same time would each keep a document of their own and lose the other's changes. */
  private loadState(): Promise<StateDoc> {
    this.state ??= this.store.readLocal<StateDoc>('state', {}).catch((err) => {
      this.state = null;
      throw err;
    });
    return this.state;
  }

  async getState<T>(key: string, fallback: T): Promise<T> {
    const doc = await this.loadState();
    return (doc[key] as T | undefined) ?? fallback;
  }

  async setState<T>(key: string, value: T): Promise<void> {
    const doc = await this.loadState();
    doc[key] = value;
    // One write at a time, so rapid UI updates never interleave. A failed one does not stop the next.
    this.stateQueued ??= this.stateWrite = this.stateWrite
      .catch(() => {})
      .then(() => {
        this.stateQueued = null;
        return this.store.writeLocal('state', doc);
      });
    await this.stateQueued;
    this.events.onStateChange(this.id, key);
  }

  async dispose(): Promise<void> {
    this.store.unwatch();
    await this.stateWrite;
  }
}

export class WorkspaceManager {
  private readonly sessions = new Map<string, WorkspaceSession>();
  /** The open hooks still running for a session: `prepared` is onOpen, `all` includes onOpened. */
  private readonly opening = new Map<WorkspaceSession, { prepared: Promise<void>; all: Promise<void> }>();
  /** Folders being closed: opening one again waits until the old session has let go of everything. */
  private readonly closing = new Map<string, Promise<void>>();

  constructor(
    private readonly events: {
      onListChange(workspaces: WorkspaceInfo[]): void;
      onStoreChange(workspaceId: string, collection: string): void;
      onStateChange(workspaceId: string, key: string): void;
      schemaOf?(collection: string): z.ZodType | undefined;
      /** Prepares the workspace; `open` waits for it. */
      onOpen?(ws: WorkspaceSession): Promise<void> | void;
      /** After onOpen: what may take long (connecting to a server) and nobody waits for. */
      onOpened?(ws: WorkspaceSession): Promise<void> | void;
      onClose?(ws: WorkspaceSession): Promise<void> | void;
    },
  ) {}

  list(): WorkspaceInfo[] {
    return [...this.sessions.values()].map((s) => s.info());
  }

  get(id: string): WorkspaceSession | undefined {
    return this.sessions.get(id);
  }

  findByPath(folder: string): WorkspaceSession | undefined {
    return this.sessions.get(workspaceIdFor(folder));
  }

  async open(folder: string): Promise<WorkspaceSession> {
    const resolved = path.resolve(folder);
    await this.closing.get(workspaceIdFor(resolved));
    const existing = this.findByPath(resolved);
    if (existing) return existing;

    const session = await this.load(resolved);
    const raced = this.findByPath(resolved);
    if (raced) {
      await session.dispose();
      return raced;
    }
    this.sessions.set(session.id, session);
    await this.begin(session);
    this.events.onListChange(this.list());
    return session;
  }

  /**
   * Open several folders at once, listed in the order given. Resolves as soon as every session is there; `prepared`
   * resolves when `onOpen` is done for all of them. A folder that cannot be opened goes to `onError` and is left out.
   */
  async restore(folders: string[], onError: (folder: string, err: Error) => void): Promise<{ prepared: Promise<void> }> {
    const loaded = await Promise.all(
      folders.map((folder) =>
        this.load(path.resolve(folder)).catch((err: Error) => {
          onError(folder, err);
          return null;
        }),
      ),
    );
    const added: WorkspaceSession[] = [];
    for (const session of loaded) {
      if (!session) continue;
      if (this.sessions.has(session.id)) await session.dispose();
      else {
        this.sessions.set(session.id, session);
        added.push(session);
      }
    }
    this.events.onListChange(this.list());
    const prepared = Promise.all(added.map((session) => this.begin(session).catch((err: Error) => onError(session.path, err)))).then(() => {});
    return { prepared };
  }

  /** Resolves when nothing that opening this workspace set off is still running. */
  async whenOpened(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) await this.opening.get(session)?.all;
  }

  private async load(resolved: string): Promise<WorkspaceSession> {
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat?.isDirectory()) throw new Error(`Not a folder: ${resolved}`);
    const session = new WorkspaceSession(resolved, this.events);
    await session.init();
    return session;
  }

  /** Run the open hooks; resolves when `onOpen` is done, with `onOpened` going on behind it. */
  private begin(session: WorkspaceSession): Promise<void> {
    const prepared = (async () => this.events.onOpen?.(session))();
    const all = prepared
      .then(() => (this.sessions.get(session.id) === session ? this.events.onOpened?.(session) : undefined))
      .catch(() => {})
      .then(() => void this.opening.delete(session));
    this.opening.set(session, { prepared, all });
    return prepared;
  }

  async close(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return this.closing.get(id);
    this.sessions.delete(id);
    const closed = this.end(session).finally(() => this.closing.delete(id));
    this.closing.set(id, closed);
    await closed;
    this.events.onListChange(this.list());
  }

  private async end(session: WorkspaceSession): Promise<void> {
    await this.events.onClose?.(session);
    const opening = this.opening.get(session);
    if (opening) {
      // Closed while it was still opening: what onOpen started after the first pass goes too. What runs behind it
      // (onOpened) is not waited for, it may be connecting: it looks whether the workspace is still open by itself.
      await opening.prepared.catch(() => {});
      await this.events.onClose?.(session);
    }
    await session.dispose();
  }

  /** Put the open workspaces in this order; ids left out keep their relative order after the listed ones. */
  reorder(ids: string[]): WorkspaceInfo[] {
    const listed = ids.filter((id, i) => this.sessions.has(id) && ids.indexOf(id) === i);
    const order = [...listed, ...[...this.sessions.keys()].filter((id) => !listed.includes(id))];
    const sessions = order.map((id) => [id, this.sessions.get(id)!] as const);
    this.sessions.clear();
    for (const [id, session] of sessions) this.sessions.set(id, session);
    const list = this.list();
    this.events.onListChange(list);
    return list;
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
}

function pathBasename(p: string): string {
  return path.basename(p) || p;
}

function pathJoin(...parts: string[]): string {
  return path.join(...parts);
}
