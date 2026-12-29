import { describe, expect, it } from 'vitest';
import { linkFilterProblem, linkQueryProblem, linkUrlProblem, readLinkValues, writeLinkValues } from './link-text';

describe('linkQueryProblem', () => {
  it.each([
    ['mysql', "SELECT * FROM `order` WHERE company_id = 55 AND note <> 'a; delete from b'"],
    ['postgres', 'with t as (select 1) select * from t -- drop table t'],
    ['sqlite', 'select 1; select 2'],
    ['redis', 'GET user:1'],
    ['mysql', 'select truncate(price, 2), t.set from t use index (a) where name = "drop table t"'],
    ['mysql', 'show create table orders'],
    ['mysql', "select convert(a, char character set utf8), 'exec x' from t"],
    ['any', 'select `drop`, `set` from t'],
    ['any', "select 'exec x', [drop] from t"],
    ['any', "with query(id) as (select 1) select * from query where url like 'https://%' and note = 'it''s'"],
    ['any', 'select id as use, t.set from schedule (nolock) t where deny = 1 order by enable'],
    ['any', "select trim(' ' from 'abc'), extract(year from at) from \"public\".\"orders\", b offset 5 rows fetch next 5 rows only"],
    ['any', 'select case when a = 1 then 2 end from t'],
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
    // SQL Server fails on the procedure EXPLAIN, and goes on with the rest.
    ['any', 'EXPLAIN DELETE FROM customers', 'has to be a SELECT'],
    ['any', 'HELP x INSERT t VALUES (1)', 'has to be a SELECT'],
    ['any', 'PRAGMA x DELETE FROM t', 'has to be a SELECT'],
    ['any', 'SELECT 1; SHOW TABLES', 'has to be a SELECT'],
    ['any', 'SELECT 1 show CREATE TABLE pwned (x int)', 'CREATE'],
    ['any', 'SELECT 1 character SET ROWCOUNT 1', 'SET'],
    ['any', 'SELECT 1.DROP TABLE t', 'DROP'],
    ['any', 'SELECT 1 DISABLE TRIGGER ALL ON orders', 'DISABLE'],
    ['any', 'SELECT 1 RECEIVE * FROM q', 'RECEIVE'],
    ['any', 'SELECT 1 BEGIN TRAN', 'BEGIN'],
    // Where a string or a comment ends differs: BigQuery, Snowflake, Oracle, ClickHouse, MySQL.
    ['any', "SELECT ''' ' '''; DROP TABLE t; SELECT '''a'''", 'three quotes'],
    ['any', "SELECT 1 // '\n; DROP TABLE t -- '", '//'],
    ['any', "SELECT q'[ ' ]' || purge() || q'[ ' ]' FROM dual", "q'"],
    ['any', "SELECT ‘ ' ’; DROP TABLE t; SELECT ‘ ' ’", 'as it looks'],
    ['mysql', "SELECT 1 --  INTO OUTFILE '/tmp/x' FROM (SELECT 1 AS  ) t", 'as it looks'],
    ['postgres', 'SELECT a​ FROM t', 'as it looks'],
    ['any', "SELECT * FROM '/etc/passwd'", 'instead of a table'],
    ['any', "SELECT * FROM t, 'https://example.com/x.parquet'", 'instead of a table'],
    ['any', 'SELECT * FROM (FROM "x.csv")', 'instead of a table'],
    ['any', "SELECT * FROM glob('/etc/*')", 'instead of a table'],
    ['any', "SELECT * FROM urlCluster('c', 'https://example.com')", 'URLCLUSTER'],
    ['any', "SELECT SYSTEM$CANCEL_QUERY('1')", 'SYSTEM$'],
    ['postgres', "SELECT http_get(nolock) FROM (SELECT 'https://example.com' AS nolock) t", 'HTTP_GET'],
    ['postgres', "SELECT * FROM t, http_get('https://example.com') AS (status int)", 'HTTP_GET'],
    ['any', 'SELECT seq."NEXTVAL" FROM dual', 'NEXTVAL'],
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
    for (const where of ['lower(name) = \'a\' and (a or b) and c in (1, 2)', "date_add(at, interval '1 day') > now()", "pg_catalog.lower(a) = 'b'", 'cast(a as decimal(10, 2)) > 1', 'exists (select max(b) from u)']) {
      expect([where, linkFilterProblem('postgres', where)]).toEqual([where, null]);
    }
    for (const where of ['delete_customer(5)', 'a = 1 or shop.delete_customer (5)', 'public.lower(a) is null', '"Lower"(a) is null', '"delete_customer"(5)', 'id in (select purge(id) from t)']) {
      expect([where, linkFilterProblem('postgres', where)]).toEqual([where, expect.stringContaining('usual functions')]);
    }
    expect(linkFilterProblem('mysql', '`delete_customer`(5)')).toContain('usual functions');
    // Words of the language are functions of somebody's where no operator can stand, and so is what another engine has.
    for (const where of ['public.filter(5) = 1', 'filter(5) = 1', 'not like(a, b)', 'a = 1 and match(5)', '"PG_CATALOG".lower(a) = 1', 'other.pg_catalog.lower(a) = 1', 'varying(5)', 'unix_timestamp() > 1']) {
      expect([where, linkFilterProblem('postgres', where)]).toEqual([where, expect.stringContaining('usual functions')]);
    }
    for (const where of ['shop.match(5) = 1', 'pg_catalog.lower(a) = 1', 'to_tsvector(a) = 1']) expect([where, linkFilterProblem('mysql', where)]).toEqual([where, expect.stringContaining('usual functions')]);
  });

  it('takes the filters people write', () => {
    const filters = {
      postgres: ["timezone('UTC', created_at) > clock_timestamp()", "x::character varying(20) = 'a'", 'array_upper(tags, 1) > 1', "at <@ tstzrange('2026-01-01', '2026-02-01')", "name not like ('a%') and b ilike ('c') escape ('!')", "(select count(*) filter (where a) from u) > 1", 'at at time zone (tz) > now()', "substring(name from 1 for (2)) = 'ab'", 'case when a then 1 end in (1, 2)'],
      mysql: ['created_at > unix_timestamp() - 3600', 'a = uuid() or b = current_user()', "match (name) against ('x')", "name regexp ('a') and not (a xor (b))", 'date_add(at, interval (1) day) > now()'],
      sqlite: ["printf('%04d', id) = '0042'", "name glob ('a*')", "strftime('%Y', at) = '2026'"],
    } as const;
    for (const kind of ['postgres', 'mysql', 'sqlite'] as const) for (const where of filters[kind]) expect([where, linkFilterProblem(kind, where)]).toEqual([where, null]);
  });

  it('takes no {{variables}} and no characters that are not what they look like', () => {
    expect(linkFilterProblem('mysql', 'a = 1 or b')).toContain('as it looks');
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
    ['https://example.com/#access_token=abcdef123456&next=/app?page=1', 'password or a key'],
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
