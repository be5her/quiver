import { describe, expect, it } from 'vitest';
import { linkFilterProblem, linkQueryProblem, linkUrlProblem, readLinkValues, writeLinkValues } from './link-text';

describe('linkQueryProblem', () => {
  it.each([
    ['mysql', "SELECT * FROM `order` WHERE company_id = 55 AND note <> 'a; delete from b'"],
    ['postgres', 'with t as (select 1) select * from t -- drop table t'],
    ['sqlite', 'select 1; select 2'],
    ['redis', 'GET user:1'],
    ['mysql', 'select truncate(price, 2), t.set from t use index (a) where name = "drop table t"'],
    ['any', 'show create table orders'],
    ['any', 'select `drop`, `set` from t'],
    ['any', "select convert(a, char character set utf8), 'exec x', [drop] from t"],
  ] as const)('takes a read of %s', (kind, text) => {
    expect(linkQueryProblem(kind, text)).toBeNull();
  });

  it.each([
    ['mysql', ' \n', 'no query'],
    ['mysql', 'update orders set a = 1', 'only read'],
    ['mysql', 'select 1; drop table orders', 'only read'],
    ['mysql', 'select 1 into outfile "/tmp/x"', 'only read'],
    ['postgres', 'with gone as (delete from t returning *) select * from gone', 'only read'],
    ['sqlite', "attach database 'C:/other.db' as o", 'only read'],
    ['redis', 'FLUSHALL', 'only read'],
    ['redis', 'GET a\nDEL a', 'only read'],
    ['postgres', "select '{{token}}'", '{{variables}}'],
    // Metabase does not say which engine it asks. SQL Server needs no ; between statements, and nests comments.
    ['any', 'SELECT 1 DROP TABLE orders', 'DROP'],
    ['any', "SELECT 1 EXEC xp_cmdshell 'whoami'", 'EXEC'],
    ['any', "SELECT 1 EXEC ('drop table t')", 'EXEC'],
    ['any', 'SELECT 1 TRUNCATE TABLE orders', 'TRUNCATE'],
    ['any', 'SELECT 1 FROM t DELETE FROM t', 'only read'],
    ['any', "/* /* */ ' */ DROP TABLE [a'b] --'", 'only read'],
    ['any', "SELECT [a'] DROP TABLE t --']", 'DROP'],
    ['any', "EXPLAIN ATTACH DATABASE 'x.db' AS x", 'only read'],
    ['any', "SELECT * FROM OPENROWSET(BULK 'c:/x', SINGLE_CLOB) a", 'OPENROWSET'],
    ['any', "SELECT * FROM read_text('/etc/passwd')", 'READ_TEXT'],
    ['any', 'SELECT orders_seq.nextval FROM dual', 'NEXTVAL'],
    ['postgres', "select cron.schedule('x', '* * * * *', 'delete from t')", 'SCHEDULE'],
    ['mysql', 'select next value for s', 'NEXT'],
    // The connection is shared: every tab of it would go on in the other database.
    ['mysql', 'USE staging', 'USE'],
    ['mysql', '/* orders */ use/**/`staging`', 'USE'],
    ['mysql', 'select 1; use staging', 'USE'],
    ['any', 'USE master DROP DATABASE x', 'USE'],
    ['redis', 'GET a\nselect 3', 'SELECT'],
    ['redis', 'HELLO 3 AUTH u p', 'HELLO'],
  ] as const)('refuses for %s: %s', (kind, text, why) => {
    expect(linkQueryProblem(kind, text)).toContain(why);
  });
});

describe('linkFilterProblem', () => {
  it('takes a condition, and nothing that goes on after one or writes', () => {
    expect(linkFilterProblem('mysql', "company_id = 55 and State in ('a', 'b')")).toBeNull();
    for (const where of ['1=1; drop table t', '1=1) union select * from (select 1', "id = 1 -- '"]) expect([where, linkFilterProblem('mysql', where)]).not.toEqual([where, null]);
  });

  it('calls only functions that are known to read, since loading the tab runs it', () => {
    for (const where of ['lower(name) = \'a\' and (a or b) and c in (1, 2)', "date_add(at, interval (1) day) > now()", "pg_catalog.lower(a) = 'b'", 'cast(a as decimal(10, 2)) > 1', 'exists (select max(b) from u)']) {
      expect([where, linkFilterProblem('postgres', where)]).toEqual([where, null]);
    }
    for (const where of ['delete_customer(5)', 'a = 1 or shop.delete_customer (5)', 'public.lower(a) is null', '"Lower"(a) is null', '"delete_customer"(5)', 'id in (select purge(id) from t)']) {
      expect([where, linkFilterProblem('postgres', where)]).toEqual([where, expect.stringContaining('usual functions')]);
    }
    expect(linkFilterProblem('mysql', '`delete_customer`(5)')).toContain('usual functions');
    expect(linkFilterProblem('mysql', "a = '{{token}}'")).toContain('{{variables}}');
  });
});

describe('linkUrlProblem', () => {
  it('takes a whole http address', () => {
    for (const url of ['https://example.com/items?q=a%20b&n=1#top', 'http://localhost:3000']) expect([url, linkUrlProblem(url)]).toEqual([url, null]);
  });

  it.each([
    ['/items', 'not a whole address'],
    ['file:///etc/passwd', 'not an http'],
    ['javascript:alert(1)', 'not an http'],
    ['https://example.com/{{token}}', '{{variables}}'],
    ['https://me:hunter2@example.com/', 'password or a key'],
    ['https://example.com/?api_key=abcdef123456', 'password or a key'],
    ['https://example.com/#access_token=abcdef123456', 'password or a key'],
    ['https://example.com/#/done?access_token=abcdef123456', 'password or a key'],
    ['https://github.com:@example.com/', 'an @ before its host'],
    ['https:\\\\github.com:@example.com/', 'an @ before its host'],
    ['https://example.com/\u202egpj.exe', 'cannot be seen'],
  ])('refuses %s', (url, why) => {
    expect(linkUrlProblem(url)).toContain(why);
  });
});

describe('writeLinkValues', () => {
  it('reads back what it wrote, in one order', () => {
    const values = { 'b&c': '1=2 & 100%', a: '', 'gr ö': 'ß=' };
    const text = writeLinkValues(values);
    expect(text).toBe(writeLinkValues(Object.fromEntries(Object.entries(values).reverse())));
    expect(readLinkValues(text ?? '')).toEqual(values);
    expect(writeLinkValues({})).toBeUndefined();
  });

  it('refuses what is no list of values, a name given twice and hidden control characters', () => {
    for (const text of ['', 'a', '=1', 'a=1&', 'a=1&a=2', 'a=%', 'a=%00', 'a%0A=1', 'a=%E2%80%AE']) expect([text, readLinkValues(text)]).toEqual([text, null]);
  });

  it('keeps a name of an object apart from the object itself', () => {
    expect(Object.keys(readLinkValues('__proto__=1') ?? {})).toEqual(['__proto__']);
  });
});
