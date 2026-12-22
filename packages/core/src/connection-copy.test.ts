import { describe, expect, it } from 'vitest';
import { copyNameFor, dbAddressText, dbConnectionVariables, dbCopyNotes, isRelativePath, type DbCopyFacts } from './connection-copy';
import { newDbConnection } from './models/db';

describe('copyNameFor', () => {
  it('keeps a free name and counts up from a taken one', () => {
    expect(copyNameFor('orders', [])).toBe('orders');
    expect(copyNameFor('orders', ['users'])).toBe('orders');
    expect(copyNameFor('orders', ['orders'])).toBe('orders (2)');
    expect(copyNameFor('orders', ['orders', 'orders (2)', 'orders (4)'])).toBe('orders (3)');
  });

  it('compares names as a list shows them, and does not stack suffixes', () => {
    expect(copyNameFor('Orders', [' orders '])).toBe('Orders (2)');
    expect(copyNameFor('orders (2)', ['orders'])).toBe('orders (2)');
    expect(copyNameFor('orders (2)', ['orders (2)'])).toBe('orders (3)');
  });
});

describe('dbConnectionVariables', () => {
  it('reads the fields that count for the kind and access, without the built-in ones', () => {
    expect(dbConnectionVariables(newDbConnection('postgres', { host: '{{DB_HOST}}', database: '{{DB}}', user: '{{$uuid}}', file: '{{OTHER}}' }))).toEqual(['DB_HOST', 'DB']);
    expect(dbConnectionVariables(newDbConnection('sqlite', { host: '{{DB_HOST}}', file: '{{DIR}}/app.db' }))).toEqual(['DIR']);
    expect(dbConnectionVariables(newDbConnection('redis', { access: { type: 'command', command: 'ssh -L {port}:{{REDIS}}:6379 b' } }))).toEqual(['REDIS']);
    expect(dbConnectionVariables(newDbConnection('redis', { host: '{{H}}', access: { type: 'grafana', grafanaUrl: 'https://{{G}}', datasourceUid: '', datasourceName: '' } }))).toEqual(['G']);
  });
});

describe('isRelativePath', () => {
  it('knows absolute paths of every platform', () => {
    for (const file of ['data/app.db', './app.db', '../shared/app.db', 'C:app.db']) expect(isRelativePath(file)).toBe(true);
    for (const file of ['', '  ', ':memory:', '/var/app.db', 'C:\\data\\app.db', 'd:/app.db', '\\\\server\\share\\app.db']) expect(isRelativePath(file)).toBe(false);
  });
});

describe('dbAddressText', () => {
  it('says where the password goes', () => {
    expect(dbAddressText(newDbConnection('postgres', { host: 'db.test' }))).toBe('PostgreSQL at db.test:5432');
    expect(dbAddressText(newDbConnection('redis', { host: 'cache', port: 6400, access: { type: 'command', command: 'x {port}' } }))).toBe('cache:6400 through the tunnel command');
    expect(dbAddressText(newDbConnection('mysql', { access: { type: 'teleport', proxy: 'tp.test:443', database: 'orders', dbUser: 'reader' } }))).toBe('reader@orders through Teleport (tp.test:443)');
  });
});

describe('dbCopyNotes', () => {
  const facts = (over: Partial<DbCopyFacts> = {}): DbCopyFacts => ({ workspace: 'billing', missing: [], confirm: { tunnel: false, file: false, ca: false }, ca: '', ...over });

  it('has nothing to say about a plain connection', () => {
    expect(dbCopyNotes(newDbConnection('postgres', { host: 'db.test' }), facts())).toEqual([]);
    expect(dbCopyNotes(newDbConnection('sqlite', { file: ':memory:' }), facts())).toEqual([]);
  });

  it('names the variables, and the ones not set there', () => {
    const notes = dbCopyNotes(newDbConnection('postgres', { host: '{{DB_HOST}}', database: '{{DB}}' }), facts({ missing: ['DB'] }));
    expect(notes).toHaveLength(2);
    expect(notes[0]).toBe('{{DB_HOST}}: resolved from the .env and API variables of billing, not from here.');
    expect(notes[1]).toBe('{{DB}}: not set in billing yet. Add it to its .env or API variables.');
  });

  it('names a relative SQLite file, and one to confirm', () => {
    expect(dbCopyNotes(newDbConnection('sqlite', { file: 'data/app.db' }), facts()).join()).toContain('data/app.db is relative');
    expect(dbCopyNotes(newDbConnection('sqlite', { file: 'C:/x/app.db' }), facts({ confirm: { tunnel: false, file: true, ca: false } }))).toEqual([expect.stringContaining('has to be confirmed in billing')]);
    // Whether a path behind a variable is relative cannot be told from what is written.
    expect(dbCopyNotes(newDbConnection('sqlite', { file: '{{DIR}}/app.db' }), facts()).join()).not.toContain('is relative');
  });

  it('names a tunnel command and a CA file', () => {
    const c = newDbConnection('postgres', { access: { type: 'command', command: 'ssh -L {port}:db:5432 b' } });
    expect(dbCopyNotes(c, facts())).toEqual([expect.stringContaining('copied as written')]);
    const notes = dbCopyNotes(c, facts({ ca: 'certs/ca.pem', confirm: { tunnel: true, file: false, ca: true } }));
    expect(notes).toEqual([expect.stringContaining('tunnel command has to be confirmed'), expect.stringContaining('certs/ca.pem is relative'), expect.stringContaining('CA file has to be confirmed')]);
  });
});
