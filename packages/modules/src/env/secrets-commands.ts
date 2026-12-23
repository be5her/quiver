import {
  ENV_SECRET_FORMATS,
  QuiverError,
  defineCommand,
  envSecretsFileText,
  formatEnvSecrets,
  isEnvFileName,
  parseDotenvSecrets,
  parseEnvSecrets,
  type CommandContext,
  type CommandDefinition,
  type WorkspaceApi,
} from '@quiver/core';
import path from 'node:path';
import { z } from 'zod';
import { listBackups, readEnvFile, resolveEnvPath } from './files';
import {
  createSecretSet,
  deleteSecretSet,
  getSecretSet,
  importSecretPairs,
  listSecretSets,
  placeOfExport,
  readSecretPairs,
  renameSecretEntry,
  setSecretEntries,
  suggestedExportPath,
  unsetSecretEntries,
  updateSecretSet,
  writeExport,
} from './secrets';

// What takes a value names the argument `secret…`: the approval dialog and the recording of agent calls mask arguments
// by name, so a value an agent passes shows in neither.

const ws = (ctx: CommandContext): WorkspaceApi => ctx.workspace!;
const isAgent = (ctx: CommandContext): boolean => ctx.caller === 'mcp';

/** The commands that hand out plain values are hidden, which the registry refuses to agents whatever the permissions say; this says so again where the value is read. */
function refuseAgent(ctx: CommandContext): void {
  if (isAgent(ctx)) throw new QuiverError('INVALID_INPUT', 'Secret values are never given to agents. Ask the user to do this in the Quiver window.', { reason: 'hidden' });
}

const IdInput = z.object({ id: z.string().min(1).describe('Id of the secret set, from env.secrets.list') });
const Name = z.string().trim().min(1).max(100);
/** `secretNote`, not `note`: anything may be written in one, so it is masked like a value. */
const Note = z.string().max(4000).nullable();

const secretsList = defineCommand({
  id: 'env.secrets.list',
  title: 'List secret sets',
  description: 'The secret sets of this project on this machine: named key/value sets kept encrypted under `.quiver/local`, never as a file. Returns their ids, names and key names, no values.',
  scope: 'workspace',
  input: z.object({}),
  handler: async (_input, ctx) => listSecretSets(ws(ctx)),
});

const secretsGet = defineCommand({
  id: 'env.secrets.get',
  title: 'Read secret set',
  description:
    'A secret set with every value masked (`secretValue` is always the mask), whether it is empty, and whether this machine can read it. `noteReadable` is false for a stored note this machine cannot read. Agents get the note masked too and have no way to read a value.',
  scope: 'workspace',
  input: IdInput,
  handler: async ({ id }, ctx) => getSecretSet(ws(ctx), ctx.host, id, isAgent(ctx)),
});

const secretsCreate = defineCommand({
  id: 'env.secrets.create',
  title: 'New secret set',
  description: 'Creates an empty secret set. Its values exist only encrypted on this machine, for this OS account: they cannot be recovered elsewhere.',
  scope: 'workspace',
  mutating: true,
  input: z.object({ name: Name, secretNote: Note.optional() }),
  handler: async (input, ctx) => createSecretSet(ws(ctx), ctx.host, input, isAgent(ctx)),
});

const secretsUpdate = defineCommand({
  id: 'env.secrets.update',
  title: 'Rename secret set or change its note',
  description: 'Changes the name or the note (`secretNote`) of a secret set. A note given as the mask is kept, an empty one dropped. A stored note this machine cannot read is only replaced or dropped with `replaceUnreadableNote`.',
  scope: 'workspace',
  mutating: true,
  input: IdInput.extend({ name: Name.optional(), secretNote: Note.optional(), replaceUnreadableNote: z.boolean().default(false) }),
  handler: async ({ id, ...input }, ctx) => updateSecretSet(ws(ctx), ctx.host, id, input, isAgent(ctx)),
});

const secretsDelete = defineCommand({
  id: 'env.secrets.delete',
  title: 'Delete secret set',
  description: 'Deletes a secret set and its values. There is no backup: they cannot be brought back.',
  scope: 'workspace',
  mutating: true,
  input: IdInput,
  handler: async ({ id }, ctx) => deleteSecretSet(ws(ctx), ctx.host, id),
});

const secretsSet = defineCommand({
  id: 'env.secrets.set',
  title: 'Set secret values',
  description: 'Sets one or more keys of a secret set, encrypted. Other keys are kept, and so is the stored value of a key whose `secretValue` is the mask. A replaced value cannot be brought back.',
  scope: 'workspace',
  mutating: true,
  input: IdInput.extend({ entries: z.array(z.object({ key: z.string().min(1), secretValue: z.string() })).min(1) }),
  handler: async ({ id, entries }, ctx) => setSecretEntries(ws(ctx), ctx.host, id, entries.map((e) => ({ key: e.key.trim(), value: e.secretValue })), isAgent(ctx)),
});

const secretsRename = defineCommand({
  id: 'env.secrets.rename',
  title: 'Rename secret key',
  description: 'Gives a value of a secret set another key. A value this machine cannot read cannot be renamed.',
  scope: 'workspace',
  mutating: true,
  input: IdInput.extend({ key: z.string().min(1), to: z.string().trim().min(1) }),
  handler: async ({ id, key, to }, ctx) => renameSecretEntry(ws(ctx), ctx.host, id, key, to, isAgent(ctx)),
});

const secretsUnset = defineCommand({
  id: 'env.secrets.unset',
  title: 'Remove secret keys',
  description: 'Removes keys and their values from a secret set. They cannot be brought back.',
  scope: 'workspace',
  mutating: true,
  input: IdInput.extend({ keys: z.array(z.string().min(1)).min(1) }),
  handler: async ({ id, keys }, ctx) => unsetSecretEntries(ws(ctx), ctx.host, id, keys, isAgent(ctx)),
});

const secretsImport = defineCommand({
  id: 'env.secrets.import',
  title: 'Import into a secret set',
  description:
    'Stores the keys of an env file of the project (`path`) or of a text (`secretText`: dotenv lines or a flat JSON object) encrypted in a secret set: the one given by `id`, else the one named `name`, created when missing. Keys the set already has are refused unless `overwrite`. The result names the keys, never a value. The env file is left where it is, in plain text: `notice` says so.',
  scope: 'workspace',
  mutating: true,
  input: z.object({
    id: z.string().optional(),
    name: Name.optional(),
    path: z.string().optional().describe('Project-relative path of an env file, e.g. `.env.production`'),
    secretText: z.string().max(1_000_000).optional(),
    overwrite: z.boolean().default(false),
  }),
  handler: async ({ id, name, path: rel, secretText, overwrite }, ctx) => {
    const w = ws(ctx);
    if (!id === !name) throw new QuiverError('INVALID_INPUT', 'Give either the id of a secret set or a name');
    if ((rel === undefined) === (secretText === undefined)) throw new QuiverError('INVALID_INPUT', 'Give either the path of an env file or a text');
    let file: string | null = null;
    let text = secretText ?? '';
    if (rel !== undefined) {
      file = (await resolveEnvPath(w, rel)).rel;
      const read = await readEnvFile(w, rel);
      if (read === null) throw new QuiverError('NOT_FOUND', `${file} does not exist`);
      text = read;
    }
    const parsed = file === null ? parseEnvSecrets(text) : parseDotenvSecrets(text);
    const { set, created, added, replaced } = await importSecretPairs(w, ctx.host, { id, name, overwrite }, parsed.pairs, isAgent(ctx));
    let notice: string | null = null;
    if (file !== null) {
      const copies = (await listBackups(w, file)).length;
      notice =
        `${file} is still in the project, in plain text. Quiver did not delete it; delete it yourself when you no longer need it.` +
        (copies ? ` Quiver's history of ${file} holds ${copies} earlier version${copies > 1 ? 's' : ''} in plain text (.quiver/local/env-backups.json), and deleting the file in Quiver adds one.` : ` Deleting it in Quiver keeps a plain text copy in the file history (.quiver/local/env-backups.json); deleting it outside Quiver does not.`);
    }
    return { set, created, added, replaced, format: parsed.format, invalidLines: parsed.invalidLines, path: file, notice };
  },
});

// ---------- the user's own: plain values ----------

const secretsReveal = defineCommand({
  id: 'env.secrets.reveal',
  title: 'Reveal secret values',
  description: 'The values of a secret set in plain text, all or those of `keys`. For the user: the Quiver window and the command line. Never available to agents.',
  scope: 'workspace',
  hidden: true,
  input: IdInput.extend({ keys: z.array(z.string()).min(1).optional() }),
  handler: async ({ id, keys }, ctx) => {
    refuseAgent(ctx);
    return (await readSecretPairs(ws(ctx), ctx.host, id, { keys })).pairs;
  },
});

const Format = z.enum(ENV_SECRET_FORMATS);

const secretsExportPath = defineCommand({
  id: 'env.secrets.exportPath',
  title: 'Suggest a file for an export',
  description: 'Where the save dialog of an export starts: a file named after the set in the Downloads or home folder, never in the project.',
  scope: 'workspace',
  hidden: true,
  input: IdInput.extend({ format: Format }),
  handler: async ({ id, format }, ctx) => {
    refuseAgent(ctx);
    const { name } = await getSecretSet(ws(ctx), ctx.host, id, true);
    return { path: await suggestedExportPath(ws(ctx), name, format) };
  },
});

const secretsExport = defineCommand({
  id: 'env.secrets.export',
  title: 'Export secret set',
  description:
    'A secret set in plain text as dotenv, JSON, YAML, shell `export` lines or PowerShell `$env:` lines: written to `path` (absolute), or returned as `text` without one. A path inside the project is refused with CONFLICT, saying whether .gitignore covers it, unless `insideProject` is set; one in a git repository outside the project is refused the same way unless .gitignore covers it or `insideRepository` is set. For the user: the Quiver window and the command line. Never available to agents.',
  scope: 'workspace',
  hidden: true,
  input: IdInput.extend({ format: Format, path: z.string().optional(), insideProject: z.boolean().default(false), insideRepository: z.boolean().default(false) }),
  handler: async ({ id, format, path: file, insideProject, insideRepository }, ctx) => {
    refuseAgent(ctx);
    const w = ws(ctx);
    const { pairs } = await readSecretPairs(w, ctx.host, id, { strict: true });
    if (file === undefined) return { format, keys: pairs.length, path: null, text: formatEnvSecrets(format, pairs) };
    const text = envSecretsFileText(format, pairs);
    const place = await placeOfExport(w, file);
    const covered = place.git ? place.git.ignored && !place.git.tracked : null;
    const confirmed = place.inside ? insideProject : insideRepository || place.repository === null || covered === true;
    if (!confirmed) {
      const why = place.git?.tracked ? 'git tracks it, so the values go into the next commit' : covered ? '.gitignore covers it' : covered === false ? '.gitignore does not cover it, so the next `git add .` commits the values' : 'git could not say whether it is ignored';
      const details = { tracked: place.git?.tracked ?? false, covered };
      if (place.inside) throw new QuiverError('CONFLICT', `${place.rel} is inside the project folder (${why}). Pass insideProject to write the values there in plain text.`, { reason: 'inside-project', path: place.rel, ...details });
      throw new QuiverError('CONFLICT', `${place.abs} is inside the git repository ${place.repository} (${why}). Pass insideRepository to write the values there in plain text.`, { reason: 'inside-repository', path: place.abs, ...details });
    }
    await writeExport(place.real, text);
    if (place.inside && isEnvFileName(path.basename(place.abs))) ctx.host.emit('env.changed', { workspaceId: w.id, reason: 'files', path: place.rel });
    return { format, keys: pairs.length, path: place.abs, text: null };
  },
});

export const secretsCommands: CommandDefinition[] = [secretsList, secretsGet, secretsCreate, secretsUpdate, secretsDelete, secretsSet, secretsRename, secretsUnset, secretsImport, secretsReveal, secretsExportPath, secretsExport];
