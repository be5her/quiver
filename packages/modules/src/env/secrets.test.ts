import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENV_MASK, QuiverError, guardSecrets, maskArguments, type CommandContext, type HostApi, type WorkspaceApi } from '@quiver/core';
import { placeOfExport, suggestedExportPath, writeExport } from './secrets';
import { secretsCommands } from './secrets-commands';

const NOT_HERE = new QuiverError('SECRET_UNAVAILABLE', 'not encrypted on this machine', { reason: 'not-encrypted-here' });

/** Reversible but not readable, so a value found in the stored text means it was written in plain. */
const cipher = {
  available: true,
  encrypt: (plain: string) => `enc:${Buffer.from(plain, 'utf8').toString('hex')}`,
  decrypt: (text: string) => {
    if (!text.startsWith('enc:')) throw NOT_HERE;
    if (!/^([0-9a-f]{2})*$/.test(text.slice(4))) throw new Error('Error while decrypting the ciphertext');
    return Buffer.from(text.slice(4), 'hex').toString('utf8');
  },
};
/** What the app and a headless run do without a keychain. */
const noKeychain = { available: false, encrypt: (plain: string) => `plain:${plain}`, decrypt: (text: string) => text.replace(/^plain:/, '') };

let folder: string;
let docs: Map<string, unknown>;
let writes: number;
let events: string[];

function context(caller: CommandContext['caller'] = 'ui', secrets: HostApi['secrets'] = cipher): CommandContext {
  const store = {
    readLocal: async (name: string, fallback: unknown) => {
      await Promise.resolve();
      const doc = docs.get(name);
      if (doc instanceof Error) throw doc;
      return doc === undefined ? fallback : structuredClone(doc);
    },
    writeLocal: async (name: string, value: unknown) => {
      writes++;
      await new Promise((r) => setTimeout(r, 1));
      docs.set(name, structuredClone(value));
    },
  };
  return {
    caller,
    workspace: { id: 'ws', name: 'ws', path: folder, store } as unknown as WorkspaceApi,
    host: { secrets, emit: (event: string, p: { collection?: string }) => events.push(`${event}:${p.collection ?? ''}`) } as unknown as HostApi,
  };
}

async function run(id: string, input: unknown, ctx = context()): Promise<any> {
  const command = secretsCommands.find((c) => c.id === `env.secrets.${id}`)!;
  return command.handler(command.input.parse(input) as never, ctx);
}

const failure = (promise: Promise<unknown>) => promise.then(() => null, (err: QuiverError) => err);
const stored = () => JSON.stringify(docs.get('env-secrets'));

async function filled(): Promise<string> {
  const { id } = await run('create', { name: 'Production', secretNote: 'fake-note-text' });
  await run('set', { id, entries: [{ key: 'TOKEN', secretValue: 'fake-token-value' }, { key: 'APP_NAME', secretValue: 'fake-plain-looking' }, { key: 'EMPTY', secretValue: '' }] });
  return id;
}

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'quiver-env-secrets-'));
  docs = new Map();
  writes = 0;
  events = [];
});
afterEach(() => rm(folder, { recursive: true, force: true }));

describe('secret sets', () => {
  it('store every value and the note encrypted, whatever the key is called, and say so to the UI', async () => {
    const id = await filled();
    expect(stored()).not.toMatch(/fake-/);
    expect(stored()).toContain('APP_NAME');
    expect(events).toEqual(['store.changed:env-secrets', 'store.changed:env-secrets']);
    const set = await run('get', { id });
    expect(set.note).toBe('fake-note-text');
    expect(set.entries).toEqual([
      { key: 'TOKEN', secretValue: ENV_MASK, empty: false, readable: true },
      { key: 'APP_NAME', secretValue: ENV_MASK, empty: false, readable: true },
      { key: 'EMPTY', secretValue: ENV_MASK, empty: true, readable: true },
    ]);
    expect(await run('reveal', { id, keys: ['TOKEN'] })).toEqual([{ key: 'TOKEN', value: 'fake-token-value' }]);
  });

  it('are not saved or read without encryption', async () => {
    const ctx = context('ui', noKeychain);
    const refused = [await failure(run('create', { name: 'A', secretNote: 'fake-x' }, ctx)), await failure(run('import', { name: 'A', secretText: 'A=fake-x' }, ctx))];
    expect(refused.map((e) => e?.code)).toEqual(['SECRET_UNAVAILABLE', 'SECRET_UNAVAILABLE']);
    expect(writes).toBe(0);
    const id = await filled();
    const before = stored();
    expect((await failure(run('set', { id, entries: [{ key: 'B', secretValue: 'fake-x' }] }, ctx)))?.code).toBe('SECRET_UNAVAILABLE');
    expect((await failure(run('update', { id, secretNote: 'fake-x' }, ctx)))?.code).toBe('SECRET_UNAVAILABLE');
    expect((await failure(run('reveal', { id }, ctx)))?.code).toBe('SECRET_UNAVAILABLE');
    for (const [name, input] of [['delete', { id }], ['rename', { id, key: 'TOKEN', to: 'B' }], ['unset', { id, keys: ['TOKEN'] }]] as const) {
      expect((await failure(run(name, input, ctx)))?.code).toBe('SECRET_UNAVAILABLE');
    }
    expect(stored()).toBe(before);
  });

  it('a value not encrypted on this machine is not read, revealed or exported until it is entered again', async () => {
    const id = await filled();
    const doc = docs.get('env-secrets') as { sets: { entries: { key: string; value: string }[] }[] };
    doc.sets[0].entries[0].value = 'plain:planted';
    doc.sets[0].entries[1].value = 'enc:broken';
    const set = await run('get', { id });
    expect(set.entries.map((e: { readable: boolean }) => e.readable)).toEqual([false, false, true]);
    expect(await run('reveal', { id })).toEqual([{ key: 'EMPTY', value: '' }]);
    for (const err of [await failure(run('reveal', { id, keys: ['TOKEN'] })), await failure(run('export', { id, format: 'json' }))]) {
      expect(err?.code).toBe('SECRET_UNAVAILABLE');
      expect(err?.message).toContain('TOKEN');
      expect(err?.message).not.toContain('planted');
    }
    // Without a keychain the host would hand the planted text back; it is not taken there either.
    expect((await run('get', { id }, context('ui', noKeychain))).entries.some((e: { readable: boolean }) => e.readable)).toBe(false);
    await run('set', { id, entries: [{ key: 'TOKEN', secretValue: 'x' }, { key: 'APP_NAME', secretValue: 'y' }] });
    expect((await run('export', { id, format: 'dotenv' })).text).toBe('TOKEN=x\nAPP_NAME=y\nEMPTY=\n');
  });

  it('keep the stored value for the mask, and refuse it for a key that has none', async () => {
    const id = await filled();
    await run('set', { id, entries: [{ key: 'TOKEN', secretValue: ENV_MASK }, { key: 'APP_NAME', secretValue: 'new' }] });
    await run('update', { id, secretNote: ENV_MASK, name: 'Prod' });
    expect((await run('export', { id, format: 'dotenv' })).text).toBe('TOKEN=fake-token-value\nAPP_NAME=new\nEMPTY=\n');
    expect((await run('get', { id })).note).toBe('fake-note-text');
    const before = stored();
    expect((await failure(run('set', { id, entries: [{ key: 'APP_NAME', secretValue: 'z' }, { key: 'NEW', secretValue: ENV_MASK }] })))?.code).toBe('INVALID_INPUT');
    expect((await failure(run('import', { id, secretText: `NEW='${ENV_MASK}'` })))?.code).toBe('INVALID_INPUT');
    expect(stored()).toBe(before);
  });

  it('leave a file they cannot understand alone', async () => {
    for (const bad of [{ version: 2, sets: [] }, [], { version: 1, sets: [{ id: 1 }] }, new SyntaxError('Unexpected token in "fake-content"')]) {
      docs.set('env-secrets', bad);
      const errors = [await failure(run('list', {})), await failure(run('create', { name: 'A' }))];
      for (const err of errors) expect(err?.message).toMatch(/damaged or from a newer Quiver/);
      expect(errors[0]?.message).not.toContain('fake-content');
      expect(docs.get('env-secrets')).toBe(bad);
    }
    expect(writes).toBe(0);
  });

  it('tell a file another program holds from a damaged one, and never say to delete it', async () => {
    const id = await filled();
    const good = docs.get('env-secrets');
    const messages: string[] = [];
    for (const code of ['EBUSY', 'EPERM', 'EACCES', 'EMFILE']) {
      docs.set('env-secrets', Object.assign(new Error('C:\\fake\\path'), { code }));
      const err = await failure(run('get', { id }));
      expect(err?.message).toMatch(new RegExp(`${code}.*try again`));
      expect(err?.message).not.toMatch(/damaged|fake/);
      messages.push(err!.message);
    }
    docs.set('env-secrets', new SyntaxError('x'));
    messages.push((await failure(run('get', { id })))!.message);
    expect(messages.at(-1)).toContain('rename it');
    for (const message of messages) expect(message).not.toMatch(/delete/i);
    docs.set('env-secrets', good);
    expect((await run('get', { id })).entries).toHaveLength(3);
  });

  it('are not used while the file holds an invalid key, a key twice or an id twice, and the file stays', async () => {
    const id = await filled();
    const good = docs.get('env-secrets') as { sets: { id: string; entries: { key: string; value: string }[] }[] };
    const broken: [(doc: typeof good) => void, RegExp][] = [
      [(d) => (d.sets[0].entries[0].key = "A} = 1; whoami; ${env:B\nX"), /the set "Production" has an invalid key, "A} = 1; whoami; \$\{env:B\\nX"/],
      [(d) => d.sets[0].entries.push(structuredClone(d.sets[0].entries[0])), /has the key TOKEN twice/],
      [(d) => d.sets.push(structuredClone(d.sets[0])), /two sets have the same id/],
    ];
    writes = 0;
    for (const [change, why] of broken) {
      const doc = structuredClone(good);
      change(doc);
      docs.set('env-secrets', doc);
      const errors = [await failure(run('list', {})), await failure(run('reveal', { id })), await failure(run('export', { id, format: 'powershell' })), await failure(run('set', { id, entries: [{ key: 'N', secretValue: '1' }] }))];
      for (const err of errors) {
        expect(err?.message).toMatch(why);
        expect(err?.message).toContain('.quiver/local/env-secrets.json');
      }
      expect(docs.get('env-secrets')).toBe(doc);
    }
    expect(writes).toBe(0);
  });

  it('read a cipher only for the set and key it was made for, and no other store reads one', async () => {
    const id = await filled();
    const { id: other } = await run('create', { name: 'Other', secretNote: 'fake-other-note' });
    await run('set', { id: other, entries: [{ key: 'TOKEN', secretValue: 'fake-other' }] });
    const doc = docs.get('env-secrets') as { sets: { note: string; entries: { key: string; value: string }[] }[] };
    const [first, second] = doc.sets;
    const token = first.entries[0].value;
    // To another key, to another set, a note to a value, and a cipher of another store.
    first.entries[1].value = token;
    second.entries[0].value = token;
    first.entries[2].value = first.note;
    second.note = cipher.encrypt('fake-from-elsewhere');
    expect((await run('get', { id })).entries.map((e: { readable: boolean }) => e.readable)).toEqual([true, false, false]);
    expect(await run('get', { id: other })).toMatchObject({ note: null, noteReadable: false, entries: [{ readable: false }] });
    expect(await run('reveal', { id })).toEqual([{ key: 'TOKEN', value: 'fake-token-value' }]);
    expect((await failure(run('export', { id, format: 'json' })))?.code).toBe('SECRET_UNAVAILABLE');
    // The way out reviewers found: over a secret variable of an API environment, which the host decrypts for exports.
    expect(() => guardSecrets(cipher).decrypt(token)).toThrow(/belongs to a secret set/);
    // Behind the host's guard the module works the same.
    expect(await run('reveal', { id, keys: ['TOKEN'] }, context('ui', guardSecrets(cipher)))).toEqual([{ key: 'TOKEN', value: 'fake-token-value' }]);
  });

  it('keep a note that cannot be read until it is replaced on purpose', async () => {
    const id = await filled();
    const doc = docs.get('env-secrets') as { sets: { note: string }[] };
    doc.sets[0].note = 'enc:broken';
    expect(await run('get', { id })).toMatchObject({ note: null, noteReadable: false });
    expect(await run('get', { id }, context('mcp'))).toMatchObject({ note: null, noteReadable: false });
    for (const secretNote of ['new', '', null]) expect((await failure(run('update', { id, secretNote })))?.details).toEqual({ reason: 'note-unreadable' });
    await run('update', { id, name: 'Renamed' });
    await run('update', { id, secretNote: ENV_MASK });
    expect((docs.get('env-secrets') as typeof doc).sets[0].note).toBe('enc:broken');
    expect(await run('update', { id, secretNote: 'new', replaceUnreadableNote: true })).toMatchObject({ note: 'new', noteReadable: true });
    expect(await run('update', { id, secretNote: '' })).toMatchObject({ note: null, noteReadable: true });
  });

  it('do not lose a change made at the same time, nor a field of a newer Quiver', async () => {
    const id = await filled();
    (docs.get('env-secrets') as { sets: Record<string, unknown>[] }).sets[0].later = 'kept';
    await Promise.all(Array.from({ length: 8 }, (_, i) => run('set', { id, entries: [{ key: `K${i}`, secretValue: `${i}` }] })));
    expect((await run('get', { id })).entries).toHaveLength(11);
    expect(stored()).toContain('"later":"kept"');
  });

  it('rename and remove keys, and refuse clashes', async () => {
    const id = await filled();
    await run('rename', { id, key: 'TOKEN', to: 'API_TOKEN' });
    const doc = docs.get('env-secrets') as { sets: { entries: { key: string; value: string }[] }[] };
    doc.sets[0].entries.push({ key: 'FOREIGN', value: 'enc:broken' });
    expect((await failure(run('rename', { id, key: 'FOREIGN', to: 'MINE' })))?.code).toBe('SECRET_UNAVAILABLE');
    await run('unset', { id, keys: ['FOREIGN'] });
    expect((await failure(run('rename', { id, key: 'API_TOKEN', to: 'EMPTY' })))?.code).toBe('INVALID_INPUT');
    expect((await failure(run('create', { name: ' production ' })))?.code).toBe('INVALID_INPUT');
    expect((await run('unset', { id, keys: ['APP_NAME', 'NOPE'] })).removed).toEqual(['APP_NAME']);
    expect((await run('export', { id, format: 'dotenv' })).text).toBe('API_TOKEN=fake-token-value\nEMPTY=\n');
    await run('delete', { id });
    expect(await run('list', {})).toEqual([]);
  });
});

describe('import', () => {
  it('asks before replacing stored values, by key alone', async () => {
    const id = await filled();
    const same = await failure(run('import', { id, secretText: 'TOKEN=fake-token-value\nNEW=1' }));
    const other = await failure(run('import', { id, secretText: 'TOKEN=other\nNEW=1' }));
    // The same answer whether or not the value is the stored one, so it says nothing about it.
    expect(same?.code).toBe('CONFLICT');
    expect([same?.message, same?.details]).toEqual([other?.message, other?.details]);
    const done = await run('import', { name: 'PRODUCTION', secretText: '{"TOKEN": "other", "NEW": 1}', overwrite: true });
    expect(done).toMatchObject({ created: false, added: ['NEW'], replaced: ['TOKEN'], format: 'json', path: null, notice: null });
  });

  it('from a file leaves it there and says so', async () => {
    await writeFile(path.join(folder, '.env.production'), 'A=fake-a\nbroken\n');
    const done = await run('import', { name: 'Prod', path: '.env.production' });
    expect(done).toMatchObject({ created: true, added: ['A'], invalidLines: [2], path: '.env.production' });
    expect(done.notice).toContain('.env.production is still in the project, in plain text');
    expect(JSON.stringify(done)).not.toContain('fake-a');
    expect(await readFile(path.join(folder, '.env.production'), 'utf8')).toBe('A=fake-a\nbroken\n');
    docs.set('env-backups', { '.env.production': [{ id: 'b', at: '', size: 1, reason: 'edited', text: 'A=0' }] });
    expect((await run('import', { name: 'Prod', path: '.env.production', overwrite: true })).notice).toContain('holds 1 earlier version in plain text');
    expect((await failure(run('import', { name: 'Prod', path: '../.env' })))?.code).toBe('INVALID_INPUT');
  });
});

describe('agents', () => {
  it('are refused every command that hands out a value, in the handler as well', async () => {
    const id = await filled();
    for (const [name, input] of [['reveal', { id }], ['export', { id, format: 'json' }], ['exportPath', { id, format: 'json' }]] as const) {
      expect(secretsCommands.find((c) => c.id === `env.secrets.${name}`)?.hidden).toBe(true);
      expect((await failure(run(name, input, context('mcp'))))?.message).toContain('never given to agents');
    }
  });

  it('read no value or note in any result, and change sets only as mutations', async () => {
    const id = await filled();
    const ctx = context('mcp');
    await writeFile(path.join(folder, '.env'), 'F=fake-file\n');
    const results = [
      await run('list', {}, ctx),
      await run('get', { id }, ctx),
      await run('set', { id, entries: [{ key: 'X', secretValue: 'fake-x' }] }, ctx),
      await run('update', { id, name: 'Prod 2' }, ctx),
      await run('rename', { id, key: 'X', to: 'Y' }, ctx),
      await run('unset', { id, keys: ['Y'] }, ctx),
      await run('import', { id, path: '.env' }, ctx),
      await run('create', { name: 'Other', secretNote: 'fake-n' }, ctx),
      await run('delete', { id }, ctx),
    ];
    expect(JSON.stringify(results)).not.toMatch(/fake-/);
    expect((results[1] as { note: string }).note).toBe(ENV_MASK);
    const reads = ['env.secrets.list', 'env.secrets.get'];
    for (const c of secretsCommands) if (!c.hidden) expect([c.id, Boolean(c.mutating)]).toEqual([c.id, !reads.includes(c.id)]);
  });

  it('pass values under names the approval dialog and the call recording mask', () => {
    expect(JSON.stringify(maskArguments({ entries: [{ key: 'APP_NAME', secretValue: 'fake-x' }], secretText: 'A=fake-x', secretNote: 'fake-n' }))).not.toContain('fake-');
    for (const name of ['create', 'update']) expect(Object.keys(secretsCommands.find((c) => c.id === `env.secrets.${name}`)!.input.shape)).not.toContain('note');
  });
});

describe('export files', () => {
  it('are placed inside the project by path and through links, never under .quiver or .git', async () => {
    const { workspace } = context();
    const outside = await mkdtemp(path.join(os.tmpdir(), 'quiver-env-secrets-out-'));
    try {
      await mkdir(path.join(folder, 'sub'));
      expect(await placeOfExport(workspace!, path.join(folder, 'sub', 'x.env'))).toMatchObject({ inside: true, rel: 'sub/x.env' });
      expect(await placeOfExport(workspace!, path.join(outside, 'x.env'))).toMatchObject({ inside: false });
      // A sibling that only starts with the same name is not inside.
      expect(await placeOfExport(workspace!, `${folder}-other.env`)).toMatchObject({ inside: false });
      await symlink(path.join(folder, 'sub'), path.join(outside, 'back'), 'junction');
      expect(await placeOfExport(workspace!, path.join(outside, 'back', 'x.env'))).toMatchObject({ inside: true, rel: 'sub/x.env' });
      for (const bad of ['.quiver/x.env', '.git/x.env']) expect((await failure(placeOfExport(workspace!, path.join(folder, bad))))?.code).toBe('INVALID_INPUT');
      expect((await failure(placeOfExport(workspace!, 'x.env')))?.code).toBe('INVALID_INPUT');
    } finally {
      await rm(path.join(outside, 'back'), { force: true, recursive: false }).catch(() => {});
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('are written inside the project only once that is confirmed', async () => {
    const id = await filled();
    const file = path.join(folder, 'prod.env');
    const err = await failure(run('export', { id, format: 'dotenv', path: file }));
    expect(err?.code).toBe('CONFLICT');
    expect(err?.details).toMatchObject({ reason: 'inside-project', path: 'prod.env', tracked: false });
    expect(await readFile(file, 'utf8').catch(() => null)).toBeNull();
    expect(await run('export', { id, format: 'dotenv', path: file, insideProject: true })).toMatchObject({ keys: 3, text: null });
    expect(await readFile(file, 'utf8')).toContain('TOKEN=fake-token-value\n');
    expect(docs.has('env-backups')).toBe(false);
  });

  it('replace a file in one step: private to the user, the old one whole when it fails, nothing left beside it', async () => {
    const file = path.join(folder, 'out.env');
    await writeFile(file, 'OLD=1\n', { mode: 0o644 });
    await chmod(file, 0o644);
    await writeExport(file, 'NEW=1\n');
    expect(await readFile(file, 'utf8')).toBe('NEW=1\n');
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    await mkdir(path.join(folder, 'taken.env'));
    expect((await failure(writeExport(path.join(folder, 'taken.env'), 'fake-x')))?.message).toMatch(/^Cannot write .*taken\.env/);
    expect((await failure(writeExport(path.join(folder, 'missing', 'x.env'), 'fake-x')))?.message).toContain('ENOENT');
    expect((await readdir(folder)).sort()).toEqual(['out.env', 'taken.env']);
  });

  it('outside the project ask first in a git repository that would commit them', async () => {
    const id = await filled();
    const repo = await realpath(await mkdtemp(path.join(os.tmpdir(), 'quiver-env-secrets-repo-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore', windowsHide: true });
    try {
      git('init', '-q');
      await mkdir(path.join(repo, 'sub'));
      await writeFile(path.join(repo, '.gitignore'), 'ignored.env\n');
      await writeFile(path.join(repo, 'tracked.env'), '');
      git('add', 'tracked.env');
      const save = (name: string, more = {}) => run('export', { id, format: 'dotenv', path: path.join(repo, 'sub', '..', name), ...more });
      expect((await failure(save('sub/open.env')))?.details).toMatchObject({ reason: 'inside-repository', tracked: false, covered: false });
      expect((await failure(save('tracked.env', { insideProject: true })))?.details).toMatchObject({ reason: 'inside-repository', tracked: true, covered: false });
      expect(await readFile(path.join(repo, 'tracked.env'), 'utf8')).toBe('');
      expect(await save('ignored.env')).toMatchObject({ keys: 3 });
      expect(await save('sub/open.env', { insideRepository: true })).toMatchObject({ keys: 3 });
      // Git that cannot say is no reason to go ahead.
      await writeFile(path.join(repo, '.git', 'index'), 'broken');
      expect((await failure(save('ignored.env')))?.details).toMatchObject({ reason: 'inside-repository', covered: null });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('are suggested outside the project, also when the home folder is the project', async () => {
    const { workspace } = context();
    const suggested = await suggestedExportPath(workspace!, 'Prod', 'json');
    expect(path.basename(suggested)).toBe('prod.json');
    expect(path.relative(folder, suggested).startsWith('..')).toBe(true);
    const home = await suggestedExportPath({ ...workspace!, path: os.homedir() }, 'Prod', 'json');
    expect(path.relative(os.homedir(), home).startsWith('..')).toBe(true);
  });
});
