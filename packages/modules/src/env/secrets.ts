import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realPathOf, resolveProjectPath, withRetry } from '@quiver/core/node';
import {
  ENV_MASK,
  QuiverError,
  decryptBound,
  encryptBound,
  envSecretKeyProblem,
  envSecretValueProblem,
  envSecretsFileName,
  newId,
  normalizeEnvPath,
  nowIso,
  shownEnvSecretKey,
  type EnvGitStatus,
  type EnvSecretFormat,
  type EnvSecretPair,
  type EnvSecretSet,
  type EnvSecretSetSummary,
  type HostApi,
  type SecretPlace,
  type WorkspaceApi,
} from '@quiver/core';
import { z } from 'zod';
import { gitStatus, repositoryAbove } from './files';

/**
 * The secret sets of a project, in `.quiver/local/env-secrets.json`: names and keys readable, every value and note
 * encrypted for this machine with `host.secrets`. No value is ever written there (or anywhere) as plain text: with no
 * encryption nothing is saved, and nothing that is not encrypted here is read. Each cipher holds the set and the key it
 * was made for (`encryptBound`), so one copied to another key, set or store is refused there. There is no other copy of
 * a value, so a file that cannot be understood is reported and left alone, never replaced.
 */
const DOC = 'env-secrets';
/** The collection name `store.changed` carries for the sets. */
export const ENV_SECRETS_CHANGED = 'env-secrets';

// Loose, so a field a newer Quiver adds survives a save by this one.
const StoredEntrySchema = z.looseObject({ key: z.string(), value: z.string() });
const StoredSetSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  note: z.string().nullable(),
  entries: z.array(StoredEntrySchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const DocSchema = z.looseObject({ version: z.literal(1), sets: z.array(StoredSetSchema) });
type StoredSet = z.infer<typeof StoredSetSchema>;
type Doc = z.infer<typeof DocSchema>;

const FILE = `.quiver/local/${DOC}.json`;
const KEEP_A_COPY = 'Quiver leaves the file as it is and there is no other copy of the values, so do not throw it away: to start over, rename it';

/** What went wrong with a file operation, for a message: the system's code, never its text (which holds the whole path). */
const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException | null)?.code ?? 'unknown error';

/** What Quiver never writes, so someone else did: a key that would run as a command in an export, and two values for one key or id. Null when the sets are sound. */
function tampered(doc: Doc): string | null {
  const ids = new Set<string>();
  for (const set of doc.sets) {
    const name = JSON.stringify(set.name.slice(0, 100));
    if (ids.has(set.id)) return `two sets have the same id (the second is ${name})`;
    ids.add(set.id);
    const keys = new Set<string>();
    for (const { key } of set.entries) {
      if (envSecretKeyProblem(key)) return `the set ${name} has an invalid key, ${shownEnvSecretKey(key)}`;
      if (keys.has(key)) return `the set ${name} has the key ${shownEnvSecretKey(key)} twice`;
      keys.add(key);
    }
  }
  return null;
}

async function load(w: WorkspaceApi): Promise<Doc> {
  let raw: unknown;
  try {
    raw = await w.store.readLocal<unknown>(DOC, null);
  } catch (err) {
    // Another program holding the file says nothing about what is in it.
    if (!(err instanceof SyntaxError)) {
      throw new QuiverError('REQUEST_FAILED', `The secret sets of this project could not be read just now: ${FILE} gave ${codeOf(err)}. Another program may be holding it. The file was not changed; try again.`, { reason: 'io', code: codeOf(err) });
    }
    raw = undefined;
  }
  if (raw === null) return { version: 1, sets: [] };
  const parsed = DocSchema.safeParse(raw);
  if (!parsed.success) {
    throw new QuiverError('REQUEST_FAILED', `The secret sets of this project cannot be read: ${FILE} is damaged or from a newer Quiver. ${KEEP_A_COPY}.`, { reason: 'damaged' });
  }
  const wrong = tampered(parsed.data);
  if (wrong) {
    throw new QuiverError('REQUEST_FAILED', `The secret sets of this project are not used: ${FILE} was changed outside Quiver, and ${wrong}. Correct that in the file. ${KEEP_A_COPY}.`, { reason: 'tampered' });
  }
  return parsed.data;
}

async function save(w: WorkspaceApi, doc: Doc): Promise<void> {
  try {
    await w.store.writeLocal(DOC, doc);
  } catch (err) {
    throw new QuiverError('REQUEST_FAILED', `The secret sets of this project could not be saved: ${FILE} gave ${codeOf(err)}. Another program may be holding it. Nothing was changed; try again.`, { reason: 'io', code: codeOf(err) });
  }
}

/** The last change of each workspace's file: each one reads what the one before it wrote. */
const writing = new Map<string, Promise<unknown>>();

async function change<T>(w: WorkspaceApi, host: HostApi, apply: (doc: Doc) => T | Promise<T>): Promise<T> {
  const run = (writing.get(w.id) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const doc = await load(w);
      const result = await apply(doc);
      await save(w, doc);
      host.emit('store.changed', { workspaceId: w.id, collection: ENV_SECRETS_CHANGED });
      return result;
    });
  writing.set(w.id, run);
  try {
    return await run;
  } finally {
    if (writing.get(w.id) === run) writing.delete(w.id);
  }
}

function assertEncryption(host: HostApi): void {
  if (host.secrets.available) return;
  throw new QuiverError('SECRET_UNAVAILABLE', 'Quiver cannot encrypt here (the system offers no keychain, or this is a headless run), so secret sets can be neither changed nor read. Nothing was changed.', { reason: 'no-encryption' });
}

/** Where a value and a note belong: encrypted with them, so a cipher moved elsewhere is not read. */
const valueOf = (set: Pick<StoredSet, 'id'>, key: string): SecretPlace => ['env-secrets.value', set.id, key];
const noteOf = (set: Pick<StoredSet, 'id'>): SecretPlace => ['env-secrets.note', set.id];

/** The text of a cipher, or null when this machine did not encrypt it for this place (or cannot decrypt it any more). */
function decrypt(host: HostApi, place: SecretPlace, cipher: string): string | null {
  // Without a keychain the host hands back `plain:` values as they are; no such value was stored by this module.
  if (!host.secrets.available || !cipher) return null;
  try {
    return decryptBound(host.secrets, place, cipher);
  } catch {
    return null;
  }
}

function find(doc: Doc, id: string): StoredSet {
  const set = doc.sets.find((s) => s.id === id);
  if (!set) throw new QuiverError('NOT_FOUND', `Secret set ${id} not found`);
  return set;
}

function summaryOf(set: StoredSet): EnvSecretSetSummary {
  return { id: set.id, name: set.name, keys: set.entries.map((e) => e.key), createdAt: set.createdAt, updatedAt: set.updatedAt };
}

/** A set with every value masked, whoever asks; for an agent the note too, since anything may be written in one. */
function viewOf(host: HostApi, set: StoredSet, agent: boolean): EnvSecretSet {
  const note = set.note === null ? null : decrypt(host, noteOf(set), set.note);
  return {
    id: set.id,
    name: set.name,
    note: note && agent ? ENV_MASK : note,
    noteReadable: set.note === null || note !== null,
    entries: set.entries.map((e) => {
      const value = decrypt(host, valueOf(set, e.key), e.value);
      return { key: e.key, secretValue: ENV_MASK, empty: value === '', readable: value !== null };
    }),
    createdAt: set.createdAt,
    updatedAt: set.updatedAt,
  };
}

function cleanName(doc: Doc, name: string, except?: string): string {
  const clean = name.trim();
  if (!clean) throw new QuiverError('INVALID_INPUT', 'A secret set needs a name');
  if (doc.sets.some((s) => s.id !== except && s.name.toLowerCase() === clean.toLowerCase())) throw new QuiverError('INVALID_INPUT', `There is already a secret set named "${clean}"`);
  return clean;
}

/**
 * Set the note: the mask keeps what is there, blank drops it. A stored note that cannot be read is not replaced or
 * dropped unless that is asked for: it reads as no note, so whoever writes one may not know there is something to lose.
 */
function putNote(host: HostApi, set: StoredSet, note: string | null | undefined, replaceUnreadable = false): void {
  if (note === undefined || note === ENV_MASK) return;
  if (set.note !== null && !replaceUnreadable && decrypt(host, noteOf(set), set.note) === null) {
    throw new QuiverError('CONFLICT', `"${set.name}" has a note this machine cannot read (it was not encrypted here, or not for this set). It was left as it is; pass replaceUnreadableNote to replace it, which cannot be undone.`, { reason: 'note-unreadable' });
  }
  set.note = note?.trim() ? encryptBound(host.secrets, noteOf(set), note.trim()) : null;
}

function newSet(name: string): StoredSet {
  const at = nowIso();
  return { id: newId(), name, note: null, entries: [], createdAt: at, updatedAt: at };
}

/** Store the pairs over the set's entries; the mask keeps the stored value of its key. */
function putPairs(host: HostApi, set: StoredSet, pairs: readonly EnvSecretPair[]): void {
  const entries = set.entries.map((e) => ({ ...e }));
  for (const { key, value } of pairs) {
    const problem = envSecretKeyProblem(key) ?? (envSecretValueProblem(value) ? `${key} ${envSecretValueProblem(value)}` : null);
    if (problem) throw new QuiverError('INVALID_INPUT', problem);
    const existing = entries.find((e) => e.key === key);
    if (value === ENV_MASK) {
      if (!existing) throw new QuiverError('INVALID_INPUT', `${key} has no stored value to keep: ${ENV_MASK} stands for one`);
      continue;
    }
    const cipher = encryptBound(host.secrets, valueOf(set, key), value);
    if (existing) existing.value = cipher;
    else entries.push({ key, value: cipher });
  }
  set.entries = entries;
  set.updatedAt = nowIso();
}

// ---------- reading ----------

export async function listSecretSets(w: WorkspaceApi): Promise<EnvSecretSetSummary[]> {
  return (await load(w)).sets.map(summaryOf).sort((a, b) => a.name.localeCompare(b.name));
}

export async function getSecretSet(w: WorkspaceApi, host: HostApi, id: string, agent: boolean): Promise<EnvSecretSet> {
  return viewOf(host, find(await load(w), id), agent);
}

/**
 * The values of a set in plain text, for the user only (the commands on top of it refuse agents). With `keys` or
 * `strict`, a value this machine cannot read is an error naming its key; otherwise it is left out.
 */
export async function readSecretPairs(w: WorkspaceApi, host: HostApi, id: string, options: { keys?: string[]; strict?: boolean } = {}): Promise<{ name: string; pairs: EnvSecretPair[] }> {
  assertEncryption(host);
  const set = find(await load(w), id);
  const { keys } = options;
  const missing = keys?.filter((k) => !set.entries.some((e) => e.key === k)) ?? [];
  if (missing.length) throw new QuiverError('NOT_FOUND', `"${set.name}" has no ${missing.join(', ')}`);
  const pairs: EnvSecretPair[] = [];
  const unreadable: string[] = [];
  for (const e of set.entries) {
    if (keys && !keys.includes(e.key)) continue;
    const value = decrypt(host, valueOf(set, e.key), e.value);
    if (value === null) unreadable.push(e.key);
    else pairs.push({ key: e.key, value });
  }
  if (unreadable.length && (keys || options.strict)) {
    throw new QuiverError('SECRET_UNAVAILABLE', `${unreadable.join(', ')} of "${set.name}" ${unreadable.length > 1 ? 'were' : 'was'} not encrypted on this machine, so Quiver cannot read ${unreadable.length > 1 ? 'them' : 'it'}. Enter ${unreadable.length > 1 ? 'the values' : 'the value'} again, or remove the key.`, { reason: 'not-encrypted-here', keys: unreadable });
  }
  return { name: set.name, pairs };
}

// ---------- changing ----------

export async function createSecretSet(w: WorkspaceApi, host: HostApi, input: { name: string; secretNote?: string | null }, agent: boolean): Promise<EnvSecretSet> {
  assertEncryption(host);
  return change(w, host, (doc) => {
    const set = newSet(cleanName(doc, input.name));
    putNote(host, set, input.secretNote);
    doc.sets.push(set);
    return viewOf(host, set, agent);
  });
}

export async function updateSecretSet(w: WorkspaceApi, host: HostApi, id: string, input: { name?: string; secretNote?: string | null; replaceUnreadableNote?: boolean }, agent: boolean): Promise<EnvSecretSet> {
  assertEncryption(host);
  return change(w, host, (doc) => {
    const set = find(doc, id);
    if (input.name !== undefined) set.name = cleanName(doc, input.name, id);
    putNote(host, set, input.secretNote, input.replaceUnreadableNote);
    set.updatedAt = nowIso();
    return viewOf(host, set, agent);
  });
}

export async function deleteSecretSet(w: WorkspaceApi, host: HostApi, id: string): Promise<{ deleted: true; id: string; name: string }> {
  assertEncryption(host);
  return change(w, host, (doc) => {
    const set = find(doc, id);
    doc.sets = doc.sets.filter((s) => s !== set);
    return { deleted: true as const, id, name: set.name };
  });
}

export async function setSecretEntries(w: WorkspaceApi, host: HostApi, id: string, pairs: EnvSecretPair[], agent: boolean): Promise<EnvSecretSet> {
  assertEncryption(host);
  return change(w, host, (doc) => {
    const set = find(doc, id);
    putPairs(host, set, pairs);
    return viewOf(host, set, agent);
  });
}

/** Give a value another key. It is encrypted for its key, so it is encrypted again, and one that cannot be read cannot move. */
export async function renameSecretEntry(w: WorkspaceApi, host: HostApi, id: string, key: string, to: string, agent: boolean): Promise<EnvSecretSet> {
  assertEncryption(host);
  return change(w, host, (doc) => {
    const set = find(doc, id);
    const entry = set.entries.find((e) => e.key === key);
    if (!entry) throw new QuiverError('NOT_FOUND', `"${set.name}" has no ${key}`);
    const problem = envSecretKeyProblem(to);
    if (problem) throw new QuiverError('INVALID_INPUT', problem);
    if (to !== key && set.entries.some((e) => e.key === to)) throw new QuiverError('INVALID_INPUT', `"${set.name}" already has ${to}`);
    const value = decrypt(host, valueOf(set, key), entry.value);
    if (value === null) throw new QuiverError('SECRET_UNAVAILABLE', `${key} of "${set.name}" was not encrypted on this machine for this key, so Quiver cannot read it to give it another one. Add ${to} with the value, and remove ${key}.`, { reason: 'not-encrypted-here', keys: [key] });
    entry.value = encryptBound(host.secrets, valueOf(set, to), value);
    entry.key = to;
    set.updatedAt = nowIso();
    return viewOf(host, set, agent);
  });
}

export async function unsetSecretEntries(w: WorkspaceApi, host: HostApi, id: string, keys: string[], agent: boolean): Promise<EnvSecretSet & { removed: string[] }> {
  assertEncryption(host);
  return change(w, host, (doc) => {
    const set = find(doc, id);
    const removed = set.entries.filter((e) => keys.includes(e.key)).map((e) => e.key);
    set.entries = set.entries.filter((e) => !keys.includes(e.key));
    if (removed.length) set.updatedAt = nowIso();
    return { ...viewOf(host, set, agent), removed };
  });
}

/**
 * Store pairs in the set given by `id`, else in the one named `name`, created when there is none. A value the set
 * already has is only replaced with `overwrite`, since nothing brings the old one back; the refusal names the keys
 * whatever their values are, so it says nothing about them.
 */
export async function importSecretPairs(
  w: WorkspaceApi,
  host: HostApi,
  target: { id?: string; name?: string; overwrite: boolean },
  pairs: EnvSecretPair[],
  agent: boolean,
): Promise<{ set: EnvSecretSet; created: boolean; added: string[]; replaced: string[] }> {
  assertEncryption(host);
  return change(w, host, (doc) => {
    const wanted = target.name?.trim().toLowerCase();
    let set = target.id ? find(doc, target.id) : doc.sets.find((s) => s.name.toLowerCase() === wanted);
    const created = !set;
    if (!set) {
      set = newSet(cleanName(doc, target.name ?? ''));
      doc.sets.push(set);
    }
    const had = new Set(set.entries.map((e) => e.key));
    const replaced = pairs.map((p) => p.key).filter((k) => had.has(k));
    if (replaced.length && !target.overwrite) {
      throw new QuiverError('CONFLICT', `"${set.name}" already has ${replaced.join(', ')}. Importing would replace the stored ${replaced.length > 1 ? 'values' : 'value'}, which cannot be brought back; pass overwrite to do it.`, { reason: 'keys-exist', set: set.name, keys: replaced });
    }
    // Text holding the mask came from something that hid the value: storing the dots would lose what it stands for.
    const masked = pairs.filter((p) => p.value === ENV_MASK && !had.has(p.key)).map((p) => p.key);
    if (masked.length) throw new QuiverError('INVALID_INPUT', `${masked.join(', ')}: the value is only the mask (${ENV_MASK}), not a real value`);
    putPairs(host, set, pairs);
    return { set: viewOf(host, set, agent), created, added: pairs.map((p) => p.key).filter((k) => !had.has(k)), replaced };
  });
}

// ---------- export files ----------

/**
 * Where a file to be written lies: in the project, or outside it, where `repository` is the folder of the git repository
 * around it, if any. `git` is null when git cannot tell. `abs` is the path as given, `real` the file to write, every
 * link followed.
 */
export type ExportPlace =
  | { inside: false; abs: string; real: string; repository: string | null; git: EnvGitStatus | null }
  | { inside: true; abs: string; real: string; rel: string; git: EnvGitStatus | null };

async function gitOf(root: string, rel: string): Promise<EnvGitStatus | null> {
  return (await gitStatus(root, [rel]))?.get(rel) ?? null;
}

function relativeInside(root: string, abs: string): string | null {
  const rel = path.relative(root, abs);
  return rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel;
}

/**
 * Whether a path leads into the project, as written or through links. Inside, the rules for project files apply:
 * nothing under `.git` or `.quiver`, and not through a link the repository may hold.
 */
export async function placeOfExport(w: WorkspaceApi, file: string): Promise<ExportPlace> {
  if (!path.isAbsolute(file)) throw new QuiverError('INVALID_INPUT', 'The file to export to needs an absolute path');
  const abs = path.resolve(file);
  let rel = relativeInside(path.resolve(w.path), abs);
  let real = abs;
  if (rel === null) {
    let root: string;
    [root, real] = await Promise.all([realPathOf(w.path), realPathOf(abs)]).catch((err: Error) => {
      throw new QuiverError('INVALID_INPUT', `${abs} cannot be resolved (${err.message})`);
    });
    rel = relativeInside(root, real);
  }
  if (rel === null) {
    const repository = await repositoryAbove(path.dirname(real));
    return { inside: false, abs, real, repository, git: repository === null ? null : await gitOf(repository, normalizeEnvPath(path.relative(repository, real))) };
  }
  const placed = await resolveProjectPath(w.path, rel, { writing: true });
  if (placed.refused !== undefined) throw new QuiverError('INVALID_INPUT', `Cannot export there: ${placed.refused}`, { reason: 'path-refused' });
  const clean = normalizeEnvPath(placed.rel);
  return { inside: true, abs: placed.abs, real: placed.abs, rel: clean, git: await gitOf(w.path, clean) };
}

/** Where the save dialog starts: the Downloads folder or the home folder, never a folder of the project. */
export async function suggestedExportPath(w: WorkspaceApi, name: string, format: EnvSecretFormat): Promise<string> {
  const fileName = envSecretsFileName(name, format);
  const home = os.homedir();
  const root = await realPathOf(w.path).catch(() => path.resolve(w.path));
  for (const folder of [path.join(home, 'Downloads'), home, path.dirname(root)]) {
    const real = await realPathOf(folder).catch(() => null);
    if (!real || real === root || relativeInside(root, real) !== null) continue;
    if (await fs.stat(real).then((s) => s.isDirectory(), () => false)) return path.join(folder, fileName);
  }
  return path.join(path.dirname(root), fileName);
}

/**
 * Written beside the file and renamed over it, so a failed write leaves the old file whole, and the new one is readable
 * by the user only (where the system has file modes) whatever the old one was. An export is never kept in the history
 * of env files.
 */
export async function writeExport(file: string, text: string): Promise<void> {
  // Not named after the file: `.env.…` would show up as an env file for a moment.
  const tmp = path.join(path.dirname(file), `.quiver-export-${randomBytes(8).toString('hex')}.tmp`);
  try {
    const old = await fs.stat(file).catch(() => null);
    if (old && !old.isFile()) throw Object.assign(new Error(), { code: 'it is not a file' });
    await fs.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await withRetry(() => fs.rename(tmp, file));
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw new QuiverError('REQUEST_FAILED', `Cannot write ${file}: ${codeOf(err)}`);
  }
}
