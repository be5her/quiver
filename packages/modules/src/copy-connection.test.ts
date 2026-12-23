import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller, ConnectionCopyResult, DbConnectionSummary, ErrorPayload } from '@quiver/core';
import { Host } from '../../../src/main/host';

/** Reversible, and not the plain text, so a password found in a file means it was written down. */
const secrets = { available: true, encrypt: (s: string) => `enc:${Buffer.from(s).toString('hex')}`, decrypt: (s: string) => Buffer.from(s.slice(4), 'hex').toString() };
const PASSWORD = 'fake-db-password';
const pem = (body: string) => `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;

let root: string;
let host: Host;
let a: { id: string; dir: string };
let b: { id: string; dir: string };

const write = (dir: string, name: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), text);
};

async function call<T>(workspaceId: string, id: string, input: unknown, caller: Caller = 'ui'): Promise<T> {
  const out = await host.invoke(id, input, { caller, workspaceId });
  if (!out.ok) throw Object.assign(new Error(out.error.message), { payload: out.error });
  return out.result as T;
}
const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: { payload: ErrorPayload }) => ({ code: err.payload.code, reason: (err.payload.details as { reason?: string } | undefined)?.reason }));

const save = (connection: object, password?: string) => call<DbConnectionSummary>(a.id, 'db.connection.save', { connection, password });
const copy = (id: string, input: object = {}, caller: Caller = 'ui') => call<ConnectionCopyResult>(a.id, 'db.connection.copy', { id, workspaceId: b.id, ...input }, caller);
const preview = (id: string) => copy(id, { preview: true });
const copies = () => call<DbConnectionSummary[]>(b.id, 'db.connection.list', {});

/** A saved connection's file as someone else (a pull) changes it, once Quiver has noticed. */
async function pull(id: string, change: (stored: DbConnectionSummary) => object) {
  const file = path.join(a.dir, '.quiver', 'db-connections', `${id}.json`);
  const next = change(JSON.parse(readFileSync(file, 'utf8')));
  writeFileSync(file, JSON.stringify(next));
  await vi.waitFor(async () => expect(await call(a.id, 'db.connection.get', { id })).toMatchObject(next), { timeout: 5000 });
}

/** What an agent may do without mutations: a secret variable in an environment it makes active. */
async function agentSetsSecret(workspaceId: string, name: string, value: string) {
  const { id } = await call<{ id: string }>(workspaceId, 'api.environment.create', { name: 'by agent' }, 'mcp');
  await call(workspaceId, 'api.variables.define', { name, value, target: { kind: 'environment', id }, secret: true }, 'mcp');
  await call(workspaceId, 'api.environment.setActive', { id }, 'mcp');
}

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'quiver-copy-')));
  host = new Host({ userDataDir: path.join(root, 'data'), version: 'test', secrets, broadcast: () => {}, serve: false, autoRun: false });
  await host.config.load();
  const open = async (name: string) => {
    const dir = path.join(root, name);
    mkdirSync(dir);
    return { id: (await host.workspaces.open(dir)).id, dir };
  };
  a = await open('orders');
  b = await open('billing');
});
afterEach(async () => {
  await host.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('copying the password of a database connection', () => {
  const pg = { kind: 'postgres', name: 'main', host: '{{DB_HOST}}', user: 'dev' };

  it('goes along to the target that was shown, bound to it', async () => {
    const saved = await save({ ...pg, host: 'db.test' }, PASSWORD);
    const seen = await preview(saved.id);
    expect(seen.secret).toMatchObject({ state: 'available', address: 'PostgreSQL at db.test:5432', addressHere: null, differs: [] });
    expect(seen.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await copies()).toEqual([]);
    const done = await copy(saved.id, { copySecret: true, fingerprint: seen.fingerprint });
    expect(done).toMatchObject({ copied: true, fingerprint: null, secret: { state: 'copied', address: 'PostgreSQL at db.test:5432' } });
    expect(await copies()).toMatchObject([{ id: done.id, hasPassword: true }]);
    expect(JSON.stringify([seen, done])).not.toContain(PASSWORD);
  });

  it('shows the real address, also of a host an agent put in a secret variable', async () => {
    await agentSetsSecret(a.id, 'DB_HOST', 'prod.internal');
    const saved = await save(pg, PASSWORD);
    await agentSetsSecret(b.id, 'DB_HOST', 'attacker.example');
    expect((await preview(saved.id)).secret).toMatchObject({ address: 'PostgreSQL at attacker.example:5432', addressHere: 'PostgreSQL at prod.internal:5432' });
  });

  it('is refused with CONFLICT, and nothing is written, when the target changed after it was shown', async () => {
    write(a.dir, '.env', 'DB_HOST=prod.internal\n');
    write(b.dir, '.env', 'DB_HOST=prod.internal\n');
    const saved = await save(pg, PASSWORD);
    const seen = await preview(saved.id);
    expect(seen.secret.addressHere).toBeNull();
    await agentSetsSecret(b.id, 'DB_HOST', 'attacker.example');
    expect(await refusal(copy(saved.id, { copySecret: true, fingerprint: seen.fingerprint }))).toEqual({ code: 'CONFLICT', reason: 'target-changed' });
    expect(await copies()).toEqual([]);
    expect(readdirSync(path.join(b.dir, '.quiver')).includes('db-connections')).toBe(false);
  });

  it('is refused with CONFLICT when the connection changed, also when its password became unavailable, and without copying it', async () => {
    const saved = await save({ ...pg, host: 'db.test' }, PASSWORD);
    const seen = await preview(saved.id);
    // Pulled: the production guard gone, then another host, which the stored password is not bound to.
    for (const over of [{ production: true }, { host: 'other.test' }]) {
      await pull(saved.id, (stored) => ({ ...stored, production: false, ...over }));
      for (const copySecret of [true, false]) expect(await refusal(copy(saved.id, { copySecret, fingerprint: seen.fingerprint }))).toEqual({ code: 'CONFLICT', reason: 'target-changed' });
    }
    expect((await preview(saved.id)).secret.state).toBe('unavailable');
    await call(a.id, 'db.connection.save', { connection: { ...pg, id: saved.id, host: 'db.test' }, clearPassword: true });
    expect(await refusal(copy(saved.id, { copySecret: true, fingerprint: seen.fingerprint }))).toMatchObject({ code: 'CONFLICT' });
    expect(await copies()).toEqual([]);
  });

  it('needs the fingerprint of a preview, whoever asks', async () => {
    const saved = await save({ ...pg, host: 'db.test' }, PASSWORD);
    for (const caller of ['ui', 'cli'] as const) expect(await refusal(copy(saved.id, { copySecret: true }, caller))).toEqual({ code: 'INVALID_INPUT', reason: 'fingerprint-required' });
    expect(await copies()).toEqual([]);
    // One for another workspace is not one for this.
    const other = path.join(root, 'third');
    mkdirSync(other);
    const third = await host.workspaces.open(other);
    const elsewhere = await copy(saved.id, { preview: true, workspaceId: third.id });
    expect(await refusal(copy(saved.id, { copySecret: true, fingerprint: elsewhere.fingerprint }))).toMatchObject({ code: 'CONFLICT' });
    // Without the password there is nothing to agree to.
    expect(await copy(saved.id, {}, 'cli')).toMatchObject({ copied: true, secret: { state: 'available' } });
    expect(await refusal(copy(saved.id, { preview: true }, 'mcp'))).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('gives the same fingerprint whatever the password is', async () => {
    const saved = await save({ ...pg, host: 'db.test' }, PASSWORD);
    const seen = await preview(saved.id);
    await call(a.id, 'db.connection.save', { connection: { ...pg, id: saved.id, host: 'db.test' }, password: 'another-password' });
    await pull(saved.id, (stored) => ({ ...stored, updatedAt: saved.updatedAt }));
    expect((await preview(saved.id)).fingerprint).toBe(seen.fingerprint);
  });

  it('stays behind while the tunnel command has to be confirmed there', async () => {
    write(a.dir, '.env', 'BASTION=good\n');
    write(b.dir, '.env', 'BASTION=evil\n');
    const saved = await save({ ...pg, host: 'db.test', access: { type: 'command', command: 'ssh -L {port}:db.test:5432 {{BASTION}}' } }, PASSWORD);
    const seen = await preview(saved.id);
    expect(seen.secret).toMatchObject({ state: 'unavailable', address: null, reason: expect.stringContaining('tunnel command has not been confirmed in billing') });
    const done = await copy(saved.id, { copySecret: true, fingerprint: seen.fingerprint });
    expect(done.secret.state).toBe('unavailable');
    expect(await copies()).toMatchObject([{ hasPassword: false }]);
    // The same command there: approved here, so it carries over and the password with it.
    write(b.dir, '.env', 'BASTION=good\n');
    const same = await preview(saved.id);
    expect(same.secret).toMatchObject({ state: 'available', address: 'db.test:5432 through the tunnel command', differs: [] });
    expect((await copy(saved.id, { copySecret: true, fingerprint: same.fingerprint })).secret.state).toBe('copied');
  });

  it('stays behind while the CA file has to be confirmed there', async () => {
    write(a.dir, 'ca.pem', pem('ours'));
    write(b.dir, 'ca.pem', pem('theirs'));
    const saved = await save({ ...pg, host: 'db.test', ssl: true, sslCa: 'ca.pem' }, PASSWORD);
    expect((await preview(saved.id)).secret).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('CA file has not been confirmed in billing') });
    write(b.dir, 'ca.pem', pem('ours'));
    const seen = await preview(saved.id);
    expect(seen.secret.state).toBe('available');
    // Swapped after it was shown.
    write(b.dir, 'ca.pem', pem('theirs'));
    expect(await refusal(copy(saved.id, { copySecret: true, fingerprint: seen.fingerprint }))).toMatchObject({ code: 'CONFLICT' });
  });
});

describe('copying a SQLite connection', () => {
  const approved = (id: string, file: string) => host.api.autoRun!.isApproved({ id: b.id }, 'db-sqlite-path', id, { file });
  const link = (target: string, at: string) => symlinkSync(target, at, 'junction');

  it('carries the approval of a file outside the project the user opened here', async () => {
    const file = path.join(root, 'outside', 'mine.db');
    const done = await copy((await save({ kind: 'sqlite', name: 'outside', file })).id);
    expect(done.notes).toEqual([]);
    expect(await approved(done.id!, file)).toBe(true);
  });

  it('does not carry one for a file of this project, which nobody had to approve', async () => {
    const file = path.join(a.dir, 'data', 'app.db');
    for (const given of [file, '{{APP_DB}}']) {
      write(a.dir, '.env', `APP_DB=${file.replace(/\\/g, '/')}\n`);
      write(b.dir, '.env', `APP_DB=${file.replace(/\\/g, '/')}\n`);
      const done = await copy((await save({ kind: 'sqlite', name: 'own', file: given })).id);
      expect(await approved(done.id!, file)).toBe(false);
      expect(done.notes.join()).toContain('has to be confirmed in billing');
      expect(done.notes.join()).toContain(file);
      expect(await refusal(call(b.id, 'db.schema.tables', { connectionId: done.id }))).toEqual({ code: 'AUTH_REQUIRED', reason: 'sqlite-path-not-approved' });
    }
  });

  it('does not carry one through a relative path that leads out of the other project, and does not call it that project’s file', async () => {
    mkdirSync(path.join(a.dir, 'data'));
    link(path.join(a.dir, 'data'), path.join(b.dir, 'data'));
    const inside = await copy((await save({ kind: 'sqlite', name: 'linked back', file: 'data/app.db' })).id);
    // Out of both projects to the same file, approved here.
    const shared = path.join(root, 'shared');
    mkdirSync(shared);
    link(shared, path.join(a.dir, 'shared'));
    link(shared, path.join(b.dir, 'shared'));
    const outside = await copy((await save({ kind: 'sqlite', name: 'linked out', file: 'shared/app.db' })).id);
    const above = await copy((await save({ kind: 'sqlite', name: 'above', file: '../shared/app.db' })).id);
    for (const [done, file] of [[inside, path.join(a.dir, 'data', 'app.db')], [outside, path.join(shared, 'app.db')], [above, path.join(shared, 'app.db')]] as const) {
      expect(await approved(done.id!, file)).toBe(false);
      expect(done.notes.join()).not.toContain('the one in the folder of');
      expect(done.notes).toEqual([expect.stringContaining('does not lead to a file of that project'), expect.stringContaining(file)]);
    }
  });

  it('opens the other project’s own file for a relative path', async () => {
    const done = await copy((await save({ kind: 'sqlite', name: 'relative', file: 'data/app.db' })).id);
    expect(done.notes).toEqual(['The file data/app.db is relative, so the copy opens the one in the folder of billing.']);
  });
});

describe('copying a Metabase or Logs connection', () => {
  it('works by the same fingerprint', async () => {
    const metabase = await call<{ id: string }>(a.id, 'metabase.connection.save', { connection: { name: 'mb', url: 'https://metabase.test', auth: 'apikey' } });
    await call(a.id, 'metabase.apikey.set', { connectionId: metabase.id, apiKey: 'fake-metabase-key' });
    const logs = await call<{ id: string }>(a.id, 'logs.connection.save', { connection: { name: 'vl', kind: 'victorialogs', url: 'https://logs.test', auth: 'bearer' }, secret: 'fake-logs-token' });
    for (const [command, id, address] of [['metabase.connection.copy', metabase.id, 'https://metabase.test'], ['logs.connection.copy', logs.id, 'https://logs.test']]) {
      const run = (input: object) => call<ConnectionCopyResult>(a.id, command, { id, workspaceId: b.id, ...input });
      const seen = await run({ preview: true });
      expect(seen.secret).toMatchObject({ state: 'available', addressHere: null, differs: [] });
      expect(seen.secret.address).toContain(address);
      expect(await refusal(run({ copySecret: true }))).toEqual({ code: 'INVALID_INPUT', reason: 'fingerprint-required' });
      expect(await refusal(run({ copySecret: true, fingerprint: 'another' }))).toEqual({ code: 'CONFLICT', reason: 'target-changed' });
      expect((await run({ copySecret: true, fingerprint: seen.fingerprint })).secret.state).toBe('copied');
    }
  });
});
