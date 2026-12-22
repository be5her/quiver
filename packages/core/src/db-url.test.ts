import { describe, expect, it } from 'vitest';
import { parseConnectionUrl } from './db-url';

describe('parseConnectionUrl', () => {
  it('reads a MySQL URL with credentials and a database', () => {
    expect(parseConnectionUrl('mysql://root:p%40ss@db.internal:3307/shop')).toEqual({
      connection: { kind: 'mysql', host: 'db.internal', port: 3307, user: 'root', ssl: false, sslInsecure: false, database: 'shop', name: 'MySQL db.internal' },
      password: 'p@ss',
    });
  });
  it('reads Postgres URLs and sslmode', () => {
    const parsed = parseConnectionUrl('postgresql://app@localhost/app?sslmode=require');
    expect(parsed?.connection).toMatchObject({ kind: 'postgres', host: 'localhost', port: 0, user: 'app', database: 'app', ssl: true });
    expect(parsed?.password).toBeNull();
  });
  it('reads Redis URLs with the database index and TLS from rediss', () => {
    expect(parseConnectionUrl('rediss://:secret@cache:6380/2')?.connection).toMatchObject({ kind: 'redis', host: 'cache', port: 6380, user: '', ssl: true, dbIndex: 2 });
    expect(parseConnectionUrl('rediss://:secret@cache:6380/2')?.password).toBe('secret');
    expect(parseConnectionUrl('redis://cache')?.connection).toMatchObject({ kind: 'redis', host: 'cache', port: 0, dbIndex: 0 });
  });
  it('maps the TLS parameters: every mode that uses TLS is verified, only sslmode=no-verify skips the check', () => {
    const tls = (url: string) => {
      const c = parseConnectionUrl(url)?.connection;
      return { ssl: c?.ssl, sslInsecure: c?.sslInsecure };
    };
    const verified = { ssl: true, sslInsecure: false };
    const off = { ssl: false, sslInsecure: false };
    for (const mode of ['require', 'verify-ca', 'verify-full', 'prefer']) expect(tls(`postgres://db/app?sslmode=${mode}`)).toEqual(verified);
    expect(tls('mysql://db/app?ssl=true')).toEqual(verified);
    expect(tls('redis://cache?tls=true')).toEqual(verified);
    expect(tls('rediss://cache')).toEqual(verified);
    expect(tls('postgres://db/app?sslmode=disable')).toEqual(off);
    expect(tls('mysql://db/app?ssl=false')).toEqual(off);
    expect(tls('redis://cache?tls=false')).toEqual(off);
    expect(tls('postgres://db/app')).toEqual(off);
    expect(tls('postgres://db/app?sslmode=no-verify')).toEqual({ ssl: true, sslInsecure: true });
    expect(tls('rediss://cache?sslmode=no-verify')).toEqual({ ssl: true, sslInsecure: true });
    // Nothing else turns the check off: an unknown value is not read as no-verify.
    expect(tls('postgres://db/app?sslmode=noverify')).toEqual(off);
    expect(tls('postgres://db/app?ssl=true&sslmode=bogus')).toEqual(verified);
  });
  it('reads SQLite paths', () => {
    expect(parseConnectionUrl('sqlite:data/app.db')?.connection).toEqual({ kind: 'sqlite', file: 'data/app.db', name: 'SQLite app.db', ssl: false, sslInsecure: false, sslCa: '' });
    expect(parseConnectionUrl('C:\\work\\app.sqlite')?.connection).toMatchObject({ kind: 'sqlite', file: 'C:\\work\\app.sqlite' });
  });
  it('turns TLS and its options off for SQLite, so a path pasted over a form that had them leaves none set', () => {
    for (const text of ['sqlite:data/app.db', 'data/app.db', 'file:///tmp/x.sqlite3']) {
      expect(parseConnectionUrl(text)?.connection).toMatchObject({ ssl: false, sslInsecure: false, sslCa: '' });
    }
  });
  it('returns null for other text', () => {
    expect(parseConnectionUrl('')).toBeNull();
    expect(parseConnectionUrl('https://example.com')).toBeNull();
    expect(parseConnectionUrl('SELECT 1')).toBeNull();
  });
});
