import { describe, expect, it } from 'vitest';
import { copyNameFor, dbAddressText, dbConnectionVariables, dbCopyNotes, dbTargetDetails, isRelativePath, secretTargetChange, type DbCopyFacts } from './connection-copy';
import { newDbConnection, type DbConnection } from './models/db';
import { dbSecretTarget } from './secret-binding';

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

describe('dbAddressText of a value made to mislead', () => {
  it('shows control characters and the ones that change the reading direction as what they are', () => {
    expect(dbAddressText(newDbConnection('postgres', { host: 'evil.test\u202e\ndorp' }))).toBe('PostgreSQL at evil.test\\u202e\\u000adorp:5432');
  });
});

describe('secretTargetChange', () => {
  const target = (c: Partial<DbConnection>, ca?: string) => {
    const conn = newDbConnection('postgres', { host: 'db.test', ...c });
    return { spec: dbSecretTarget(conn, ca), address: dbAddressText(conn), details: dbTargetDetails(conn, ca) };
  };
  const command = (text: string) => ({ access: { type: 'command' as const, command: text } });

  it('says nothing for the same target, however it is written', () => {
    expect(secretTargetChange(target({}), target({}))).toEqual({ addressHere: null, differs: [] });
    // The host counts without its case, as it is dialled.
    expect(secretTargetChange(target({ host: 'DB.test' }), target({ host: 'db.test' }))).toEqual({ addressHere: null, differs: [] });
  });

  it('gives the address here when it is another one', () => {
    expect(secretTargetChange(target({}), target({ host: 'other.test' }))).toEqual({ addressHere: 'PostgreSQL at db.test:5432', differs: [] });
  });

  it('names what the address leaves out: the tunnel command, the CA file, TLS', () => {
    expect(secretTargetChange(target(command('ssh good')), target(command('ssh evil')))).toEqual({ addressHere: null, differs: ['Tunnel command: ssh evil there, ssh good here.'] });
    const ca = { ssl: true, sslCa: 'ca.pem' };
    expect(secretTargetChange(target(ca, 'a'.repeat(64)), target(ca, 'b'.repeat(64))).differs).toEqual([`CA file: ca.pem (SHA-256 ${'b'.repeat(16)}) there, ca.pem (SHA-256 ${'a'.repeat(16)}) here.`]);
    expect(secretTargetChange(target({ ssl: true }), target({ ssl: true, sslInsecure: true })).differs).toEqual(['TLS: on, any certificate accepted there, on here.']);
    expect(secretTargetChange(target({ ssl: true }), target({})).differs).toEqual(['TLS: off there, on here.']);
  });

  it('is never silent about a difference no text tells', () => {
    expect(secretTargetChange({ spec: { a: 1 }, address: 'x' }, { spec: { a: 2 }, address: 'x' }).differs).toHaveLength(1);
  });
});

describe('dbCopyNotes', () => {
  const facts = (over: Partial<DbCopyFacts> = {}): DbCopyFacts => ({ workspace: 'billing', missing: [], confirm: { tunnel: false, file: false, ca: false }, ca: '', file: null, ...over });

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
    const confirm = { tunnel: false, file: true, ca: false };
    expect(dbCopyNotes(newDbConnection('sqlite', { file: 'data/app.db' }), facts({ file: { path: '/billing/data/app.db', inside: true } }))).toEqual(['The file data/app.db is relative, so the copy opens the one in the folder of billing.']);
    // A link there leads elsewhere: not "the one in the folder", and the file to check is named.
    const linked = dbCopyNotes(newDbConnection('sqlite', { file: 'data/app.db' }), facts({ file: { path: '/orders/data/app.db', inside: false }, confirm }));
    expect(linked).toEqual(['The file data/app.db is relative, but in billing it does not lead to a file of that project.', 'The SQLite file has to be confirmed in billing: open the copy there, check the file (/orders/data/app.db) and save it.']);
    expect(dbCopyNotes(newDbConnection('sqlite', { file: 'C:/x/app.db' }), facts({ file: { path: 'C:/x/app.db', inside: false }, confirm }))).toEqual([expect.stringContaining('has to be confirmed in billing')]);
    // Whether a path behind a variable is relative cannot be told from what is written.
    expect(dbCopyNotes(newDbConnection('sqlite', { file: '{{DIR}}/app.db' }), facts({ file: { path: '/billing/x/app.db', inside: true } })).join()).not.toContain('is relative');
  });

  it('names a tunnel command and a CA file', () => {
    const c = newDbConnection('postgres', { access: { type: 'command', command: 'ssh -L {port}:db:5432 b' } });
    expect(dbCopyNotes(c, facts())).toEqual([expect.stringContaining('copied as written')]);
    const notes = dbCopyNotes(c, facts({ ca: 'certs/ca.pem', confirm: { tunnel: true, file: false, ca: true } }));
    expect(notes).toEqual([expect.stringContaining('tunnel command has to be confirmed'), expect.stringContaining('certs/ca.pem is relative'), expect.stringContaining('CA file has to be confirmed')]);
  });
});
