import { randomBytes } from 'node:crypto';
import { promises as fs, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import type { Entity, StoreApi } from '../types';
import { keepUnknownFields } from '../unknown-fields';
import { withRetry } from './auto-run-store';

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;
/** How many items of a collection are read at once: more than the four file threads Node has gains nothing. */
const READ_AT_ONCE = 16;
/** How much of a log is read at a time, from its end. */
const LOG_CHUNK_BYTES = 256 * 1024;

function assertSafe(name: string, what: string): void {
  if (!SAFE_NAME.test(name)) throw new Error(`Unsafe ${what} name: ${name}`);
}

/** Written beside the file and renamed over it. Windows refuses the rename while another process holds the file for a moment, so it is tried a few times. */
async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, content, 'utf8');
    await withRetry(() => fs.rename(tmp, file));
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await withRetry(() => fs.readFile(file, 'utf8'))) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * JSON-per-item storage rooted at a workspace's `.quiver` folder.
 *
 *   .quiver/<collection>/<id>.json   committed, diffable
 *   .quiver/local/<name>.json        per machine, gitignored
 *   .quiver/local/<name>.jsonl       append-only logs, gitignored
 */
export class FileStore implements StoreApi {
  private readonly cache = new Map<string, Map<string, Entity>>();
  private readonly watchers = new Map<string, FSWatcher>();
  private watching = false;
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  /** This store's own writes in flight, per collection. */
  private readonly writing = new Map<string, number>();
  /** The last reload or write of each collection, queued or under way, so the next waits for it. */
  private readonly busy = new Map<string, Promise<unknown>>();
  /** The read of each collection's folder under way, which a load finding no cache joins rather than starting another. */
  private readonly loading = new Map<string, Promise<Map<string, Entity>>>();

  constructor(
    readonly root: string,
    private readonly onChange: (collection: string) => void = () => {},
    /** The schema of a collection's items, when known: a put keeps the fields of the stored item that it does not know. */
    private readonly schemaOf: (collection: string) => z.ZodType | undefined = () => undefined,
  ) {}

  get localDir(): string {
    return path.join(this.root, 'local');
  }

  async init(): Promise<void> {
    await fs.mkdir(this.localDir, { recursive: true });
    const gitignore = path.join(this.root, '.gitignore');
    if ((await readJsonSafe(gitignore)) === undefined) {
      await fs.writeFile(gitignore, '# Per-machine state: history, secrets, UI layout.\nlocal/\n', 'utf8');
    }
  }

  private collectionDir(collection: string): string {
    assertSafe(collection, 'collection');
    return path.join(this.root, collection);
  }

  private async load(collection: string): Promise<Map<string, Entity>> {
    const cached = this.cache.get(collection);
    if (cached) return cached;
    // Two reads of the folder at once would each cache what they read, and the one finishing last would replace the
    // map a save made meanwhile had put its item in. So a load joins the read under way, and a read that a reload or
    // invalidate superseded caches nothing and hands over to the newer one.
    const inFlight = this.loading.get(collection);
    if (inFlight) return inFlight;
    const read = this.readFolder(collection).then(
      (map) => {
        if (this.loading.get(collection) !== read) return this.load(collection);
        this.loading.delete(collection);
        this.cache.set(collection, map);
        return map;
      },
      (err: unknown) => {
        if (this.loading.get(collection) === read) this.loading.delete(collection);
        throw err;
      },
    );
    this.loading.set(collection, read);
    return read;
  }

  private async readFolder(collection: string): Promise<Map<string, Entity>> {
    const map = new Map<string, Entity>();
    const dir = this.collectionDir(collection);
    let files: string[] = [];
    try {
      files = await fs.readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    files = files.filter((file) => file.endsWith('.json'));
    const items: (Entity | undefined)[] = [];
    for (let at = 0; at < files.length; at += READ_AT_ONCE) {
      items.push(...(await Promise.all(files.slice(at, at + READ_AT_ONCE).map((file) => readJson<Entity>(path.join(dir, file))))));
    }
    for (const [i, file] of files.entries()) {
      const item = items[i];
      if (!item || typeof item.id !== 'string') continue;
      // put and remove act on `<id>.json`, so an item in a file of another name (a committed `z.json` saying it is
      // `b`) would win over `b.json` on every load: edits and deletes of `b` would not stick. Such files are left out.
      if (!SAFE_NAME.test(item.id) || file !== `${item.id}.json`) {
        console.warn(`[quiver] ignored .quiver/${collection}/${file}: its id ${JSON.stringify(item.id.slice(0, 100))} is not its file name`);
        continue;
      }
      map.set(item.id, item);
    }
    return map;
  }

  /**
   * Watch the folder for changes made outside Quiver (an agent editing the JSON files,
   * a git pull or checkout) and reload the collections they touch. A change is reported
   * through onChange only when the content differs from the cache, so Quiver's own writes
   * do not report twice.
   */
  watch(debounceMs = 150): void {
    if (this.watching) return;
    this.watching = true;
    // Linux has no native recursive watch; Node's emulation watches each file's inode and loses a
    // file once it is replaced by a rename (how every save here lands), so watch the folders instead.
    if (process.platform === 'linux') {
      this.watchDir('', debounceMs);
      void fs
        .readdir(this.root, { withFileTypes: true })
        .then((entries) => entries.forEach((e) => e.isDirectory() && collectionOf(e.name) && this.watchDir(e.name, debounceMs)))
        .catch(() => {});
    } else {
      this.watchDir('', debounceMs, true);
    }
  }

  /** Watch one folder: the root (`''`) or a collection. The root also picks up new collection folders. */
  private watchDir(name: string, debounceMs: number, recursive = false): void {
    if (!this.watching || this.watchers.has(name)) return;
    try {
      const watcher = watch(path.join(this.root, name), { recursive, persistent: false }, (_event, filename) => {
        const collection = filename ? collectionOf(name ? `${name}/${String(filename)}` : String(filename)) : null;
        if (!collection) return;
        // The collection folder itself was created, deleted or replaced: watch the one there now.
        if (!recursive && !name) {
          this.unwatchDir(collection);
          this.watchDir(collection, debounceMs);
        }
        this.scheduleReload(collection, debounceMs);
      });
      // A deleted collection folder ends its watcher; the root sees it come back.
      watcher.on('error', () => (name ? this.unwatchDir(name) : this.unwatch()));
      this.watchers.set(name, watcher);
    } catch {
      // A folder that cannot be watched keeps working; it just misses external edits.
    }
  }

  private unwatchDir(name: string): void {
    this.watchers.get(name)?.close();
    this.watchers.delete(name);
  }

  unwatch(): void {
    this.watching = false;
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  private scheduleReload(collection: string, debounceMs: number): void {
    clearTimeout(this.pending.get(collection));
    this.pending.set(
      collection,
      setTimeout(() => {
        this.pending.delete(collection);
        // One of our own saves is still landing. The watcher can fire on its mkdir before the item
        // is cached, and reloading then would report the save twice: look again once it is done.
        if (this.writing.has(collection)) return this.scheduleReload(collection, debounceMs);
        void this.reload(collection).catch(() => {});
      }, debounceMs),
    );
  }

  /**
   * Run reloads and this store's own writes of one collection one at a time. A second reload started while the first
   * has dropped the cache would find nothing cached and report a change that is not there (the watcher can fire twice
   * that close together). A save landing while a reload reads the folder would be cached in a map the reload then
   * replaces with what it read before the save's file was there, so the saved item would be missing until the next
   * reload.
   */
  private async serial<T>(collection: string, run: () => Promise<T>): Promise<T> {
    const next = (this.busy.get(collection) ?? Promise.resolve()).catch(() => {}).then(run);
    this.busy.set(collection, next);
    try {
      return await next;
    } finally {
      if (this.busy.get(collection) === next) this.busy.delete(collection);
    }
  }

  /** Re-read a collection from disk; reports a change when it differs from what was cached. */
  async reload(collection: string): Promise<boolean> {
    return this.serial(collection, () => this.reloadNow(collection));
  }

  private async reloadNow(collection: string): Promise<boolean> {
    const before = this.cache.get(collection);
    this.drop(collection);
    const after = await this.load(collection);
    // Nothing was known and nothing is there: no change. macOS reports events for the watched
    // folder itself, which reads as a collection named after the root that has no folder.
    if (before ? sameEntities(before, after) : after.size === 0) return false;
    this.onChange(collection);
    return true;
  }

  /** Drop caches so the next read hits disk. Used after external edits. */
  invalidate(collection?: string): void {
    if (collection) this.drop(collection);
    else {
      this.cache.clear();
      this.loading.clear();
    }
  }

  /** Forget the cached items and any read under way, so the next load reads the folder afresh. */
  private drop(collection: string): void {
    this.cache.delete(collection);
    this.loading.delete(collection);
  }

  async list<T extends Entity>(collection: string): Promise<T[]> {
    return [...(await this.load(collection)).values()] as T[];
  }

  async get<T extends Entity>(collection: string, id: string): Promise<T | undefined> {
    return (await this.load(collection)).get(id) as T | undefined;
  }

  async put<T extends Entity>(collection: string, item: T): Promise<T> {
    assertSafe(item.id, 'id');
    const dir = this.collectionDir(collection);
    return this.write(collection, async () => {
      const map = await this.load(collection);
      const schema = this.schemaOf(collection);
      const saved = schema ? keepUnknownFields(schema, map.get(item.id), item) : item;
      await fs.mkdir(dir, { recursive: true });
      await writeAtomic(path.join(dir, `${item.id}.json`), JSON.stringify(saved, null, 2) + '\n');
      map.set(item.id, saved);
      this.onChange(collection);
      // The caller gets back what it saved; the fields kept for a newer Quiver stay in the file and the cache.
      return item;
    });
  }

  async remove(collection: string, id: string): Promise<boolean> {
    assertSafe(id, 'id');
    return this.write(collection, async () => {
      const map = await this.load(collection);
      if (!map.has(id)) return false;
      map.delete(id);
      await fs.rm(path.join(this.collectionDir(collection), `${id}.json`), { force: true });
      this.onChange(collection);
      return true;
    });
  }

  /** Run one of this store's own writes, so the watcher holds off on that collection until it lands. */
  private async write<T>(collection: string, run: () => Promise<T>): Promise<T> {
    this.writing.set(collection, (this.writing.get(collection) ?? 0) + 1);
    try {
      return await this.serial(collection, run);
    } finally {
      const left = (this.writing.get(collection) ?? 1) - 1;
      if (left) this.writing.set(collection, left);
      else this.writing.delete(collection);
    }
  }

  async readLocal<T>(name: string, fallback: T): Promise<T> {
    assertSafe(name, 'local document');
    return (await readJson<T>(path.join(this.localDir, `${name}.json`))) ?? fallback;
  }

  async writeLocal<T>(name: string, value: T): Promise<void> {
    assertSafe(name, 'local document');
    await fs.mkdir(this.localDir, { recursive: true });
    await writeAtomic(path.join(this.localDir, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
  }

  async appendLog(name: string, entry: unknown): Promise<void> {
    assertSafe(name, 'log');
    await fs.mkdir(this.localDir, { recursive: true });
    await fs.appendFile(path.join(this.localDir, `${name}.jsonl`), JSON.stringify(entry) + '\n', 'utf8');
  }

  /** The newest `limit` entries, newest first. Read from the end of the file, so an old, long log costs no more than its last entries. */
  async readLog<T>(name: string, limit: number): Promise<T[]> {
    assertSafe(name, 'log');
    let file: Awaited<ReturnType<typeof fs.open>>;
    try {
      file = await fs.open(path.join(this.localDir, `${name}.jsonl`), 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const out: T[] = [];
    const take = (parts: Buffer[]) => {
      const line = Buffer.concat(parts).toString('utf8');
      if (!line || out.length >= limit) return;
      try {
        out.push(JSON.parse(line) as T);
      } catch {
        // skip corrupt line
      }
    };
    try {
      let at = (await file.stat()).size;
      // The start of the line whose end was read already, in file order.
      let rest: Buffer[] = [];
      while (at > 0 && out.length < limit) {
        const size = Math.min(LOG_CHUNK_BYTES, at);
        at -= size;
        const chunk = Buffer.allocUnsafe(size);
        for (let got = 0; got < size; ) {
          const { bytesRead } = await file.read(chunk, got, size - got, at + got);
          // Cut short meanwhile (the log was cleared): nothing below is known to be whole.
          if (!bytesRead) return out;
          got += bytesRead;
        }
        let end = size;
        for (let i = chunk.lastIndexOf(10, end - 1); i !== -1 && out.length < limit; i = end > 0 ? chunk.lastIndexOf(10, end - 1) : -1) {
          take([chunk.subarray(i + 1, end), ...rest]);
          rest = [];
          end = i;
        }
        rest.unshift(chunk.subarray(0, end));
      }
      if (at === 0) take(rest);
      return out;
    } finally {
      await file.close();
    }
  }

  async writeLog(name: string, entries: unknown[]): Promise<void> {
    assertSafe(name, 'log');
    await fs.mkdir(this.localDir, { recursive: true });
    // Written beside the log and renamed over it, so a crash midway leaves the old log whole.
    await writeAtomic(path.join(this.localDir, `${name}.jsonl`), entries.map((entry) => JSON.stringify(entry) + '\n').join(''));
  }

  async clearLog(name: string): Promise<void> {
    assertSafe(name, 'log');
    await fs.rm(path.join(this.localDir, `${name}.jsonl`), { force: true });
  }
}

async function readJsonSafe(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** The collection a watched path belongs to: `requests/abc.json` -> `requests`. Local state and temp files are ignored. */
export function collectionOf(filename: string): string | null {
  const parts = filename.split(/[\\/]/).filter(Boolean);
  const [collection, file] = parts;
  if (!collection || parts.length > 2 || collection === 'local' || !SAFE_NAME.test(collection)) return null;
  if (file === undefined) return collection.includes('.') ? null : collection;
  return file.endsWith('.json') ? collection : null;
}

function sameEntities(a: Map<string, Entity>, b: Map<string, Entity>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, item] of a) {
    const other = b.get(id);
    if (!other || JSON.stringify(item) !== JSON.stringify(other)) return false;
  }
  return true;
}
