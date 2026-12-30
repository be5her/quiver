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
    ['any', 'select id as use, t.set from schedule t with (nolock) where deny = 1 order by enable'],
    ['any', "select sum(x) as \"Total (SAR) / day\", y as [Order no.], z as `% of 5` from t where a is not distinct from 'x' and b like '%ü 100%' -- don't /* count */"],
    ['any', "/* it's (a) \"b\" */ select date_trunc('day', at)::date, n'x', x'0f', 1.5e-3, 0xFF, a - -1 from `proj-1.sales.events_*`, t as 'u' join u on u.a = 'x', v"],
    ['any', "select array[1, 2], tags['a'], x[offset(0)], [1, 'b'], list[-1] from t where a = any(array['x'])"],
    ['any', "select /*+ MAX_EXECUTION_TIME(1000) */ date'2026-01-01', interval'1' day, data ->> 'b', a as [Last Update (UTC)] from t for system_time from '2026-01-01' to '2026-02-01', unnest(['a', \"b\"]) u"],
    ['any', "select a from t prewhere a = 'x' where b = 'y' order by a desc, b limit 5 settings x = 'hash', y = 'z'"],
    ['any', "select a from t start with b = 'x' connect by prior a = b minus select 'b' from u"],
    ['any', '(select 1 limit 1) union all ((select 2) limit 1)'],
    ['any', "select begin from events where commit is not null and set in ('a') order by backup desc"],
    ['any', 'select convert(name, char character set utf8mb4) from t'],
    ['any', "select database, table, name from system.columns where table like 'events%'"],
    ['any', "select * from t for system_time between '2026-01-01' and '2026-02-01', u for system_time as of date '2026-01-01'"],
    ['any', "select /*+ BROADCAST(a, b), COALESCE(3) */ [Order Items].x, 'x' from [Order Items] pivot (sum(x) for m in ('a', 'b')) p order by 1 desc, 'b'"],
    ['any', "select a /*, b */, total as [Größe (cm)], create_date(a) from t where tags = ['a', 'b'] and a @> array['x', 'y']"],
    ['any', 'with query(id) as materialized (select 1), url (id) as not materialized (select 2) select * from query'],
    ['any', "select * from (values ('a'), ('b')) v, unnest(['a', 'b']) u, orders for system_time as of timestamp '2026-01-01' union all select 'a', \"b.csv\" from t"],
    ['any', "select v$session.sid, \"it's\", 'say \"hi\"', close, throws, v.open from v$session;\n"],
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
    ['any', 'SELECT 1 loop: SELECT 2 GOTO loop', 'GOTO'],
    ['any', "SELECT 1 THROW 50000, 'x', 1", 'THROW'],
    ['any', 'SELECT 1 CLOSE ALL SYMMETRIC KEYS', 'CLOSE'],
    ['any', "SELECT 1 ADD SENSITIVITY CLASSIFICATION TO t.a WITH (LABEL = 'x')", 'ADD'],
    // What engines read differently is no plain SQL: names, comments and strings that end elsewhere for one of them.
    ['any', "/* /* */ ' */ DROP TABLE [a'b] --'", 'holds another'],
    ['any', "SELECT [a'] DROP TABLE t --']", 'square brackets'],
    ['any', 'SELECT 1 AS [a; SELECT `] DROP TABLE t --`]', 'square brackets'],
    ['any', 'SELECT 1 /* /* */ ; SELECT ` */ */ DROP TABLE t --`', 'holds another'],
    ['any', 'SELECT 1 AS [a] DROP TABLE t -- ]', 'DROP'],
    ['any', 'SELECT 1 AS [a]] DROP TABLE t --]', 'square brackets'],
    ['any', 'SELECT arr[1 -- ]\n] FROM t', 'square brackets'],
    ['any', "SELECT `a\\`'b` ; DROP TABLE t -- '`", 'backticks'],
    ['any', "SELECT `a' ` DROP TABLE t -- '", 'backticks'],
    ['any', 'SELECT `a--`', 'backticks'],
    ['any', "SELECT \"\\\" ; DROP TABLE t --\"", 'a backslash'],
    ['any', "SELECT '\\' FROM '/etc/passwd' -- '", 'a backslash'],
    ['any', "SELECT 1 # 2 FROM '/etc/passwd'", 'a #'],
    ['any', 'SELECT 1 -- a \\\n FROM t', 'a backslash'],
    ['any', 'SELECT 1 -- a\r; DROP TABLE t', 'as it looks'],
    ['any', 'SELECT 1 --a\n, 2', 'without a space'],
    ['any', 'SELECT 1 /*! ; DROP TABLE t */', 'some databases run'],
    ['any', 'SELECT 1 /*M! ; DROP TABLE t */', 'some databases run'],
    ['any', "SELECT 1 /*T! INTO OUTFILE '/tmp/x' */", 'some databases run'],
    ['any', 'SELECT 1 USE [index] SELECT 2', 'USE'],
    ['any', "SELECT b, s.for system_time FROM 'a.csv', (SELECT 1 AS \"for\") s", 'instead of a table'],
    ['mysql', "SELECT LOAD_FILE 1.e('/etc/passwd')", 'only read'],
    // The star that closes the comment for one opens another for the next.
    ['any', 'SELECT 1 /* a /*/ -- */ */ ; DROP TABLE t', 'holds another'],
    ['any', 'SELECT 1 /*/*/ -- */ */ ; DROP TABLE t', 'holds another'],
    ['any', "WITH a AS (SELECT /*+ X(' */ 1) SELECT * FROM a -- ') */ 1) DELETE FROM t", 'some databases run'],
    ['any', "SELECT 1 ->> COMMENT ON TABLE t IS 'x'", 'another statement'],
    ['any', 'WITH a AS (SELECT 1) SELECT * FROM a |> CALL p()', 'another statement'],
    ['any', 'SELECT 1.e-- 1', 'a number'],
    ['any', 'SELECT 1DROP TABLE t', 'a number'],
    ['any', "SELECT $$ ' $$; DROP TABLE t -- '", 'a $'],
    ['any', "SELECT a$b$ ' $b$; DROP TABLE t -- '", 'a $'],
    ['any', "SELECT U&\"!0064\" UESCAPE '!'", 'U&'],
    ['any', "SELECT nq'[ ' ]' FROM dual", 'right before a string'],
    ['any', "SELECT 'a", 'not closed'],
    ['any', 'SELECT {fn now()}', 'a {'],
    ['any', "SELECT '{{ a b }}'", 'Metabase fills in'],
    ['any', '(SELECT 1) UNION (DELETE FROM t)', 'only read'],
    ['any', '(SELECT 1) DROP TABLE t', 'DROP'],
    ['any', '(DROP TABLE t)', 'only read'],
    ['any', 'SELECT 1 IF 1 = 1 COMMIT ELSE SELECT 2', 'COMMIT'],
    ['any', 'SELECT (1) COMMIT', 'COMMIT'],
    ['any', 'SELECT ſleep(5)', 'as it looks'],
    ['any', '-- nothing', 'no query'],
    ['any', "EXPLAIN ATTACH DATABASE 'x.db' AS x", 'only read'],
    // SQL Server fails on the procedure EXPLAIN, and goes on with the rest.
    ['any', 'EXPLAIN DELETE FROM customers', 'has to be a SELECT'],
    ['any', 'HELP x INSERT t VALUES (1)', 'has to be a SELECT'],
    ['any', 'PRAGMA x DELETE FROM t', 'has to be a SELECT'],
    ['any', 'SELECT 1; SHOW TABLES', 'has to be a SELECT'],
    ['any', 'SELECT 1 show CREATE TABLE pwned (x int)', 'CREATE'],
    ['any', 'SELECT 1 character SET ROWCOUNT 1', 'SET'],
    ['any', 'SELECT 1.DROP TABLE t', 'a number'],
    ['any', 'SELECT 1 DISABLE TRIGGER ALL ON orders', 'DISABLE'],
    ['any', 'SELECT 1 RECEIVE * FROM q', 'RECEIVE'],
    ['any', 'SELECT 1 BEGIN TRAN', 'BEGIN'],
    // Where a string or a comment ends differs: BigQuery, Snowflake, Oracle, ClickHouse, MySQL.
    ['any', "SELECT ''' ' '''; DROP TABLE t; SELECT '''a'''", 'three quotes'],
    ['any', "SELECT 1 // '\n; DROP TABLE t -- '", '//'],
    ['any', "SELECT q'[ ' ]' || purge() || q'[ ' ]' FROM dual", 'right before a string'],
    ['any', "SELECT ‘ ' ’; DROP TABLE t; SELECT ‘ ' ’", 'as it looks'],
    ['mysql', "SELECT 1 --  INTO OUTFILE '/tmp/x' FROM (SELECT 1 AS  ) t", 'as it looks'],
    ['postgres', 'SELECT a​ FROM t', 'as it looks'],
    ['any', "SELECT * FROM '/etc/passwd'", 'instead of a table'],
    ['any', "SELECT * FROM t, 'https://example.com/x.parquet'", 'instead of a table'],
    ['any', 'SELECT * FROM (FROM "x.csv")', 'instead of a table'],
    ['any', "SELECT * FROM glob('/etc/*')", 'instead of a table'],
    ...["E'/etc/passwd'", "['/etc/passwd']", "(a CROSS JOIN '/etc/passwd')", '(("a.csv"))', 'text.`/etc/passwd`', "x: 'a.csv'", '@stage/a', "a JOIN b ON a.x = 'y', 'a.csv'", "(DESCRIBE 'a.csv')", "(SELECT 1 WHERE EXISTS (FROM 'a.csv'))"].map((from) => ['any', `SELECT * FROM ${from}`, 'instead of a table'] as const),
    ...["PIVOT 'a.csv' ON b", "PIVOT ['a.csv'] ON b", "PIVOT t CROSS JOIN 'a.csv' ON b", "SUMMARIZE glob('/etc/*')", 'SELECT 1 UNION ALL TABLE text.`/etc/passwd`', 'PIVOT text.`/etc/passwd` ON b'].map((read) => ['any', `WITH a AS (${read}) SELECT * FROM a`, 'instead of a table'] as const),
    ['any', 'SELECT * FROM users@other', 'instead of a table'],
    ['any', "SELECT * FROM t, http_get('https://example.com') AS (values text)", 'HTTP_GET'],
    ...['s.nextval', 's . nextval ', 's.nextval - 1', '1 - NEXT VALUE FOR s'].map((list) => ['any', `SELECT [${list}]`, 'NEXT'] as const),
    ...["DESCRIBE 'a.csv'", "PIVOT glob('/etc/*') ON a", "PIVOT ('a.csv') ON a", "PIVOT 'a.csv' ON c USING first(b)", "SUMMARIZE TABLE 'a.csv'"].map((read) => ['any', `SELECT [(${read})]`, 'instead of a table'] as const),
    ['any', 'SELECT /*+ REPARTITION(1, java_method(chr(106), chr(97))) */ * FROM t', 'some databases run'],
    ['any', 'SELECT ARRAY[NEXT VALUE FOR s]', 'NEXT VALUE FOR'],
    ['any', 'SELECT [NEXT VALUE FOR s, 1]', 'NEXT'],
    ['any', "SELECT DISTINCT a FROM 'a.csv'", 'instead of a table'],
    ...["t start, 'a.csv'", "t AS prewhere JOIN 'a.csv'", "t minus CROSS JOIN 'a.csv'", "t AS connect, u, 'a.csv'", 't AS order, text.`/etc/passwd`', 't AS select, text.`/etc/passwd`', "t order JOIN 'a.csv'", 'a.csv', 't, data.parquet p'].map((from) => ['any', `SELECT * FROM ${from}`, 'instead of a table'] as const),
    ['any', 'WITH a AS (TABLE text.`/etc/passwd`) SELECT * FROM a', 'instead of a table'],
    ['any', "SELECT IDENTIFIER('java_' || 'method')('a')", 'IDENTIFIER'],
    ['any', "SELECT DROP_PARTITIONS('t', 1, 2)", 'DROP_PARTITIONS'],
    ['any', "SELECT LÖAD_FILE('/etc/passwd')", 'LÖAD_FILE'],
    ['any', "SELECT * FROM executablePool('x')", 'EXECUTABLEPOOL'],
    ['any', "SELECT * FROM csvread('a.csv')", 'CSVREAD'],
    ['any', "SELECT TRANSFORM(a) USING 'sh x.sh' FROM t", 'a script or a procedure'],
    ['any', 'SELECT TRANSFORM(a) USING "sh x.sh" FROM t', 'a script or a procedure'],
    ['any', "WITH p AS PROCEDURE () RETURNS STRING LANGUAGE SQL AS 'BEGIN DROP TABLE t; END' CALL p()", 'a script or a procedure'],
    ['any', "SELECT * FROM icebergS3('x')", 'ICEBERGS3'],
    ['any', "SELECT [http_get('https://example.com')]", 'HTTP_GET'],
    ['any', "SELECT HTTPURITYPE.CREATEURI('https://example.com').GETCLOB() FROM dual", 'HTTPURITYPE'],
    ['any', "SELECT BFILENAME('d', 'f') FROM dual", 'BFILENAME'],
    ['any', 'SELECT * FROM t CROSS JOIN http_get(nolock)', 'HTTP_GET'],
    ['postgres', 'SELECT * FROM t CROSS JOIN http_get(nolock)', 'HTTP_GET'],
    ['any', "SELECT * FROM urlCluster('c', 'https://example.com')", 'URLCLUSTER'],
    ['any', "SELECT SYSTEM$CANCEL_QUERY('1')", 'SYSTEM$'],
    ['postgres', "SELECT http_get(nolock) FROM (SELECT 'https://example.com' AS nolock) t", 'HTTP_GET'],
    ['postgres', "SELECT * FROM t, http_get('https://example.com') AS (status int)", 'HTTP_GET'],
    ['any', 'SELECT seq."NEXTVAL" FROM dual', 'NEXTVAL'],
    ['any', "SELECT * FROM fn_trace_gettable('c:/x', 1) a", 'FN_TRACE_GETTABLE'],
    ['any', "SELECT * FROM read_text('/etc/passwd')", 'READ_TEXT'],
    ['any', 'SELECT orders_seq.nextval FROM dual', 'NEXTVAL'],
    ['postgres', "select cron.schedule('x', '* * * * *', 'delete from t')", 'SCHEDULE'],
    ['mysql', 'select next value for s', 'NEXT'],
    // The connection is shared: every tab of it would go on in the other database.
    ['mysql', 'USE staging', 'USE'],
    ['mysql', '/* orders */ use/**/`staging`', 'USE'],
    ['mysql', 'select 1; use staging', 'USE'],
    ['any', 'USE master DROP DATABASE x', 'has to be a SELECT'],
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
    // MySQL leaves the broken number out, and calls the function before it.
    for (const where of ['sleep 1.e-(5) = 0', 'load_file 1.e(0x2f) is null', 'a = 1 or purge .5e-(5)']) expect([where, linkFilterProblem('mysql', where)]).not.toEqual([where, null]);
    expect(linkFilterProblem('mysql', '`delete_customer`(5)')).toContain('usual functions');
    // Words of the language are functions of somebody's where no operator can stand, and so is what another engine has.
    for (const where of ['public.filter(5) = 1', 'filter(5) = 1', 'not like(a, b)', 'a = 1 and match(5)', '"PG_CATALOG".lower(a) = 1', 'other.pg_catalog.lower(a) = 1', 'varying(5)', 'unix_timestamp() > 1']) {
      expect([where, linkFilterProblem('postgres', where)]).toEqual([where, expect.stringContaining('usual functions')]);
    }
    // Neither can what comes before one make it an operator that it is not there.
    for (const where of ['concat(variadic filter(5))', "trim(leading filter(5) from 'x') = 'x'", "overlay('a' placing zone(5) from 1)", 'a between symmetric like(5) and 2', 'a in (select b from u fetch first ilike(5) rows only)', '1 operator(pg_catalog.+) like(5) = 1',
      'a in (select distinct on (b) over() from u)', 'a in (select distinct on (b) like(5) from u)', 'join(5) = 1', 'a = 1 and escape(5)', 'of(5)', 'by(5)', "json_object('a' value like(5)) is null", 'json_object(now()::timestamp with time zone value like(5)) is null', 'json_object(a value (b), key like(5) value 1) is null', 'a > similar(5)']) expect([where, linkFilterProblem('postgres', where)]).toEqual([where, expect.stringContaining('usual functions')]);
    for (const where of ['a = 1 div ilike(5)', 'binary ilike(5) = 1', '1lower(5)', 'exists (select distinctrow ilike(5))', 'json(5) = 1', 'bit(5) = 1', '1and(5) = 1', '1like (5) = 1']) expect([where, linkFilterProblem('mysql', where)]).toEqual([where, expect.stringContaining('usual functions')]);
    for (const word of ['filter', 'zone', 'escape', 'glob', 'similar', 'ilike', 'against', 'over', 'of', 'by', 'any', 'some', 'end', 'offset', 'lateral', 'is']) expect([word, linkFilterProblem('mysql', `${word}(5) = 1`)]).toEqual([word, expect.stringContaining('usual functions')]);
    for (const where of ['shop.match(5) = 1', 'pg_catalog.lower(a) = 1', 'to_tsvector(a) = 1']) expect([where, linkFilterProblem('mysql', where)]).toEqual([where, expect.stringContaining('usual functions')]);
  });

  it('takes the filters people write', () => {
    const filters = {
      postgres: ["timezone('UTC', created_at) > clock_timestamp()", "x::character varying(20) = 'a'", 'array_upper(tags, 1) > 1', "at <@ tstzrange('2026-01-01', '2026-02-01')", "name not like ('a%') and b ilike ('c') escape ('!')", "(select count(*) filter (where a) from u) > 1", 'at at time zone (tz) > now()', "substring(name from 1 for (2)) = 'ab'", 'case when a then 1 end in (1, 2)', 'id in (select a from o group by (a) order by (a))', "array_to_json(tags)::text = '[]' or jsonb_agg(a) is null", 'a = any (array[1, 2])', "a not ilike ('x') or a like all (b) or value ilike ('y') and (key like ('app.%'))", 'a > (select sum(b) over (partition by c) from u limit 1)', 'a in (select b from u left join (select 1) v on true)'],
      mysql: ['created_at > unix_timestamp() - 3600', 'a = uuid() or b = current_user()', "match (name) against ('x')", "name regexp ('a') and not (a xor (b))", 'date_add(at, interval (1) day) > now()', 'a = any (select b from u)', "a > 1 and (b = '5kg (net)')", "5 member of (tags) or name like 'a!%' escape ('!')", 'a in (select b from u group by (b))'],
      sqlite: ["printf('%04d', id) = '0042'", "name glob ('a*')", "strftime('%Y', at) = '2026'"],
    } as const;
    for (const kind of ['postgres', 'mysql', 'sqlite'] as const) for (const where of filters[kind]) expect([where, linkFilterProblem(kind, where)]).toEqual([where, null]);
  });

  it('takes no {{variables}} and no characters that are not what they look like', () => {
    expect(linkFilterProblem('mysql', 'a = 1 or b')).toContain('as it looks');
    // In capitals it looks like MIN.
    expect(linkFilterProblem('postgres', 'mın(5) = 1')).toContain('as it looks');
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
