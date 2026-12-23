import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REDACTED, type Caller, type DbConnectionSummary, type DbTableApplyResult, type DbTableDetail, type DbTableRows } from '@quiver/core';
import { Host } from '../../../../src/main/host';
import { startFakePostgres } from '../../../../src/main/smoke/fake-postgres';
import { databaseNameIsSecret } from './connections';

const secrets = { available: true, encrypt: (s: string) => `enc:${Buffer.from(s).toString('hex')}`, decrypt: (s: string) => Buffer.from(s.slice(4), 'hex').toString() };

let root: string;
let dir: string;
let host: Host;
let ws: string;

async function call<T>(id: string, input: unknown, caller: Caller = 'ui'): Promise<T> {
  const out = await host.invoke(id, input, { caller, workspaceId: ws });
  if (!out.ok) throw new Error(`${id}: ${out.error.message}`);
  return out.result as T;
}

beforeEach(async () => {
  root = mkdtempSync(path.join(os.tmpdir(), 'quiver-tables-'));
  dir = path.join(root, 'project');
  mkdirSync(dir);
  host = new Host({ userDataDir: path.join(root, 'data'), version: 'test', secrets, broadcast: () => {}, serve: false, autoRun: false });
  await host.config.load();
  ws = (await host.workspaces.open(dir)).id;
});
afterEach(async () => {
  await host.stop();
  rmSync(root, { recursive: true, force: true });
});

describe('a SQLite table that shares its name with a temporary or attached one', () => {
  let id: string;
  const sql = (query: string) => call('db.query.run', { connectionId: id, query, record: false });
  const rows = (table: string, database?: string) => call<DbTableRows>('db.table.rows', { connectionId: id, table, database });

  beforeEach(async () => {
    id = (await call<DbConnectionSummary>('db.connection.save', { connection: { kind: 'sqlite', name: 'local', file: 'app.db' } })).id;
    await sql(`CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT); INSERT INTO notes VALUES (1, 'main');
      CREATE TEMP TABLE notes (a TEXT, b TEXT, text TEXT, PRIMARY KEY (a, b)); INSERT INTO temp.notes VALUES ('x', 'y', 'temp');
      ATTACH '${path.join(dir, 'archive.db').replace(/'/g, "''")}' AS archive; CREATE TABLE archive.old (id INTEGER PRIMARY KEY, text TEXT); INSERT INTO archive.old VALUES (1, 'archive')`);
  });

  it('is the main one when no database is given, for its rows, its key and its edits', async () => {
    const page = await rows('notes');
    expect(page).toMatchObject({ location: { database: null }, rows: [[1, 'main']], total: 1 });
    expect((await call<DbTableDetail>('db.schema.table', { connectionId: id, table: 'notes' })).primaryKey).toEqual(['id']);
    const edits = [{ kind: 'update', key: { id: 1 }, values: { text: 'edited' } }];
    expect((await call<DbTableApplyResult>('db.table.apply', { connectionId: id, table: 'notes', edits })).statements).toEqual([`UPDATE "main"."notes" SET "text" = 'edited' WHERE "id" = 1`]);
    expect((await rows('notes', 'main')).rows).toEqual([[1, 'edited']]);
    expect(await rows('notes', 'temp')).toMatchObject({ location: { database: 'temp' }, rows: [['x', 'y', 'temp']] });
  });

  it('is never one of an attached database unless that is named', async () => {
    await expect(rows('old')).rejects.toThrow(/no such table/);
    await expect(call('db.schema.table', { connectionId: id, table: 'old' })).rejects.toThrow(/not found/);
    expect(await rows('old', 'archive')).toMatchObject({ location: { database: 'archive' }, rows: [[1, 'archive']] });
    expect((await call<DbTableDetail>('db.schema.table', { connectionId: id, table: 'old', database: 'archive' })).ddl).toContain('CREATE TABLE');
  });
});

describe('the database name agents read with a page of rows', () => {
  let pg: Awaited<ReturnType<typeof startFakePostgres>>;
  beforeAll(async () => {
    pg = await startFakePostgres({ password: 'pw', databases: ['app'] });
  });
  afterAll(() => pg.close());
  afterEach(() => vi.unstubAllEnvs());

  const connect = async (over: object) => (await call<DbConnectionSummary>('db.connection.save', { connection: { kind: 'postgres', name: 'pg', host: '127.0.0.1', port: pg.port, user: 'dev', ...over }, password: 'pw' })).id;
  const location = async (connectionId: string, caller: Caller) => (await call<DbTableRows>('db.table.rows', { connectionId, table: 'orders' }, caller)).location;
  const environment = async (name: string, value: string, secret: boolean) => {
    const { id } = await call<{ id: string }>('api.environment.create', { name: `env ${value}` });
    await call('api.variables.define', { name, value, target: { kind: 'environment', id }, secret });
    await call('api.environment.setActive', { id });
    return id;
  };

  it('is masked when it comes from a secret variable, however short, and stays so when the environment changes under the open driver', async () => {
    await environment('DB', 'ab', true);
    const id = await connect({ database: '{{DB}}' });
    expect(await location(id, 'mcp')).toEqual({ database: REDACTED, schema: 'public' });
    expect(await location(id, 'ui')).toEqual({ database: 'ab', schema: 'public' });
    await call('api.environment.setActive', { id: null }, 'mcp');
    expect((await location(id, 'mcp')).database).toBe(REDACTED);
    await environment('DB', 'plain', false);
    expect((await location(id, 'mcp')).database).toBe(REDACTED);
    // Opened again with the plain one, there is nothing to hide.
    await call('db.connection.disconnect', { id });
    expect((await location(id, 'mcp')).database).toBe('plain');
  });

  it('is masked when it comes from a .env key named like a secret, and shown from another', async () => {
    writeFileSync(path.join(dir, '.env'), 'DB_TOKEN=xy\nDB_NAME=shop\n');
    expect((await location(await connect({ database: '{{DB_TOKEN}}' }), 'mcp')).database).toBe(REDACTED);
    expect((await location(await connect({ database: 'app_{{DB_TOKEN}}' }), 'mcp')).database).toBe(REDACTED);
    expect((await location(await connect({ database: '{{DB_NAME}}' }), 'mcp')).database).toBe('shop');
  });

  it('is shown when it is written in the connection, also when it reads like a secret elsewhere', async () => {
    await environment('OTHER', 'application', true);
    expect((await location(await connect({ database: 'application' }), 'mcp')).database).toBe('application');
  });

  it('is masked when PostgreSQL takes a secret user name or this machine’s PGDATABASE for it', async () => {
    vi.stubEnv('PGDATABASE', '');
    await environment('PG_USER', 'svc', true);
    expect((await location(await connect({ user: '{{PG_USER}}' }), 'mcp')).database).toBe(REDACTED);
    expect((await location(await connect({}), 'mcp')).database).toBe('dev');
    vi.stubEnv('PGDATABASE', 'from-the-machine');
    const id = await connect({});
    expect((await location(id, 'ui')).database).toBe('from-the-machine');
    expect((await location(id, 'mcp')).database).toBe(REDACTED);
  });

  it('asks PostgreSQL for the key columns of an index only, in a way versions before 11 answer too', async () => {
    const id = await connect({ database: 'app' });
    await call('db.schema.table', { connectionId: id, table: 'orders' });
    const query = pg.seen.queries.filter((q) => q.sql.includes('FROM pg_index ix')).pop()!.sql;
    expect(query).toContain("k.ord <= COALESCE((row_to_json(ix)->>'indnkeyatts')::int, ix.indnatts)");
    expect(query).not.toContain('ix.indnkeyatts');
  });
});

describe('databaseNameIsSecret', () => {
  const secret = new Set(['S']);
  const c = (over: object) => ({ kind: 'mysql' as const, database: '', user: '', ...over });
  it('looks at the field the name comes from', () => {
    expect(databaseNameIsSecret(c({ database: '{{S}}', user: '{{P}}' }), 'x', secret, '')).toBe(true);
    expect(databaseNameIsSecret(c({ database: '{{P}}', user: '{{S}}' }), 'x', secret, '')).toBe(false);
    // Only pg takes the user name, or PGDATABASE, for a database not given.
    expect(databaseNameIsSecret(c({ user: '{{S}}' }), '', secret, 'machine')).toBe(false);
    expect(databaseNameIsSecret(c({ kind: 'postgres', database: '{{EMPTY}}', user: '{{S}}' }), '', secret, '')).toBe(true);
    expect(databaseNameIsSecret(c({ kind: 'sqlite', database: '{{S}}' }), '', secret, '')).toBe(false);
  });
});
