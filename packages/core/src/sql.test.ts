import { describe, expect, it } from 'vitest';
import {
  LEXINGS,
  SQL_ACTIONS,
  assertOneStatement,
  buildTableEdits,
  classifyStatement,
  coerceCellInput,
  isSelectLike,
  metabaseSqlIsReadOnly,
  parseRedisCommands,
  redisCommandAction,
  redisCommandIsReadOnly,
  redisCommandsAction,
  scriptAction,
  scriptIsReadOnly,
  splitStatementRanges,
  splitStatements,
  sqlLiteral,
  sqliteFileStatement,
  statementAction,
  statementAt,
  stripComments,
  tableEditsAction,
  tableFilterClause,
  tableFilterIsRead,
  tableFilterProblem,
  tokenStatements,
  tokenizeSql,
  wrapForPage,
} from './sql';

describe('splitStatements', () => {
  it('splits on semicolons outside strings and comments', () => {
    const script = `SELECT 'a;b' AS x; -- trailing; comment
      INSERT INTO t VALUES ("q;q"); /* block; comment */ SELECT 2`;
    expect(splitStatements(script)).toEqual([`SELECT 'a;b' AS x`, `-- trailing; comment
      INSERT INTO t VALUES ("q;q")`, `/* block; comment */ SELECT 2`]);
  });

  it('keeps trigger bodies together', () => {
    const script = `CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE t SET a = 1; DELETE FROM u; END; SELECT 1;`;
    const parts = splitStatements(script);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatch(/^CREATE TRIGGER[\s\S]*END$/);
    expect(parts[1]).toBe('SELECT 1');
  });

  it('drops blank and comment-only fragments', () => {
    expect(splitStatements(`;; -- nothing\n; SELECT 1;;`)).toEqual(['SELECT 1']);
  });

  it('handles escaped quotes', () => {
    expect(splitStatements(`SELECT 'it''s; here'; SELECT "a\\"; b"`)).toEqual([`SELECT 'it''s; here'`, `SELECT "a\\"; b"`]);
  });
});

describe('stripComments', () => {
  it('leaves strings alone', () => {
    expect(stripComments(`SELECT '-- not a comment' -- real\nFROM t`)).toBe(`SELECT '-- not a comment'  \nFROM t`);
  });
});

describe('classifyStatement', () => {
  const ro = (s: string) => classifyStatement(s).readOnly;
  it('recognises reads', () => {
    expect(ro('SELECT * FROM t')).toBe(true);
    expect(ro('  /* c */ select 1;')).toBe(true);
    expect(ro('SHOW TABLES')).toBe(true);
    expect(ro('DESCRIBE t')).toBe(true);
    expect(ro('EXPLAIN SELECT 1')).toBe(true);
    expect(ro('PRAGMA table_info(t)')).toBe(false);
    expect(ro('PRAGMA foreign_keys')).toBe(true);
    expect(ro('USE db')).toBe(true);
  });
  it('recognises writes', () => {
    expect(ro('INSERT INTO t VALUES (1)')).toBe(false);
    expect(ro('UPDATE t SET a = 1')).toBe(false);
    expect(ro('delete from t')).toBe(false);
    expect(ro('DROP TABLE t')).toBe(false);
    expect(ro('WITH x AS (SELECT 1) DELETE FROM t WHERE a IN (SELECT * FROM x)')).toBe(false);
    expect(ro('PRAGMA foreign_keys = ON')).toBe(false);
    expect(ro("SELECT * FROM t INTO OUTFILE '/tmp/x'")).toBe(false);
    expect(ro('CALL proc()')).toBe(false);
    expect(ro('SET @a = 1')).toBe(false);
    // A PostgreSQL data-modifying CTE runs its INSERT even though the statement ends in a SELECT.
    expect(ro('WITH x AS (INSERT INTO a VALUES (1) RETURNING *) SELECT * FROM x')).toBe(false);
  });
  it('reports the verb', () => {
    expect(classifyStatement('WITH a AS (SELECT 1) UPDATE t SET x = 1').verb).toBe('UPDATE');
    expect(classifyStatement('').verb).toBe('');
  });
});

describe('scriptIsReadOnly', () => {
  it('requires every statement to be read-only', () => {
    expect(scriptIsReadOnly('SELECT 1; SELECT 2')).toBe(true);
    expect(scriptIsReadOnly('SELECT 1; DELETE FROM t')).toBe(false);
  });
});

describe('redis', () => {
  it('parses command lines with quoting', () => {
    expect(parseRedisCommands(`SET "my key" 'v 1'\n# comment\n\nHGETALL h`)).toEqual([['SET', 'my key', 'v 1'], ['HGETALL', 'h']]);
  });
  it('classifies commands', () => {
    expect(redisCommandIsReadOnly(['get', 'k'])).toBe(true);
    expect(redisCommandIsReadOnly(['SCAN', '0'])).toBe(true);
    expect(redisCommandIsReadOnly(['SET', 'k', 'v'])).toBe(false);
    expect(redisCommandIsReadOnly(['FLUSHALL'])).toBe(false);
    expect(redisCommandIsReadOnly(['CLIENT', 'LIST'])).toBe(true);
    expect(redisCommandIsReadOnly(['CLIENT', 'KILL', 'x'])).toBe(false);
  });
});

describe('splitStatementRanges and statementAt', () => {
  const script = `SELECT 1;

  -- second
  SELECT 'a;b';
INSERT INTO t VALUES (1)`;
  it('reports where each statement sits', () => {
    const ranges = splitStatementRanges(script);
    expect(ranges.map((r) => r.text)).toEqual(['SELECT 1', `-- second
  SELECT 'a;b'`, 'INSERT INTO t VALUES (1)']);
    for (const r of ranges) expect(script.slice(r.from, r.to)).toBe(r.text);
  });
  it('picks the statement under the cursor, or the one before the whitespace the cursor is in', () => {
    expect(statementAt(script, 3)?.text).toBe('SELECT 1');
    expect(statementAt(script, 10)?.text).toBe('SELECT 1');
    expect(statementAt(script, script.indexOf("'a;b'"))?.text).toContain("SELECT 'a;b'");
    expect(statementAt(script, script.length)?.text).toBe('INSERT INTO t VALUES (1)');
    expect(statementAt('   ', 1)).toBeNull();
  });
});

describe('sqlLiteral and buildTableEdits', () => {
  it('quotes per dialect', () => {
    expect(sqlLiteral('mysql', "it's a \\ path")).toBe("'it''s a \\\\ path'");
    expect(sqlLiteral('postgres', "it's")).toBe("'it''s'");
    expect(sqlLiteral('sqlite', null)).toBe('NULL');
    expect(sqlLiteral('sqlite', true)).toBe('1');
    expect(sqlLiteral('postgres', false)).toBe('FALSE');
    expect(sqlLiteral('mysql', 12)).toBe('12');
    expect(sqlLiteral('mysql', { a: 1 })).toBe(`'{"a":1}'`);
    expect(sqlLiteral('mysql', { $bytes: 2, hex: 'abcd' })).toBe("X'abcd'");
    expect(sqlLiteral('mysql', { $bytes: 200, hex: 'ab' })).toBe('NULL');
  });
  it('builds insert, update and delete statements with the key in the WHERE clause', () => {
    const statements = buildTableEdits('mysql', 'users', 'app', [
      { kind: 'insert', values: { name: 'Ada', age: 36 } },
      { kind: 'update', key: { id: 1 }, values: { name: "O'Hara", nick: null } },
      { kind: 'update', key: { id: 2 }, values: {} },
      { kind: 'delete', key: { id: 3, tenant: null } },
      { kind: 'insert', values: {} },
    ]);
    expect(statements).toEqual([
      "INSERT INTO `app`.`users` (`name`, `age`) VALUES ('Ada', 36)",
      "UPDATE `app`.`users` SET `name` = 'O''Hara', `nick` = NULL WHERE `id` = 1",
      'DELETE FROM `app`.`users` WHERE `id` = 3 AND `tenant` IS NULL',
      'INSERT INTO `app`.`users` () VALUES ()',
    ]);
    expect(buildTableEdits('sqlite', 't', null, [{ kind: 'insert', values: {} }])).toEqual(['INSERT INTO "t" DEFAULT VALUES']);
  });
  it('refuses an edit without a key', () => {
    expect(() => buildTableEdits('sqlite', 't', null, [{ kind: 'delete', key: {} }])).toThrow(/no primary key/);
  });
});

describe('coerceCellInput', () => {
  it('turns typed text into the column type', () => {
    expect(coerceCellInput('42', 'int(11)')).toBe(42);
    expect(coerceCellInput('12345678901234567890', 'bigint')).toBe('12345678901234567890');
    expect(coerceCellInput('abc', 'int')).toBe('abc');
    expect(coerceCellInput('true', 'boolean')).toBe(true);
    expect(coerceCellInput('0', 'bool')).toBe(false);
    expect(coerceCellInput('42', 'varchar(10)')).toBe('42');
  });
});

describe('wrapForPage and isSelectLike', () => {
  it('wraps a select as a page', () => {
    expect(wrapForPage('SELECT * FROM t ORDER BY id; -- x', 500, 500)).toBe('SELECT * FROM (SELECT * FROM t ORDER BY id) AS q LIMIT 500 OFFSET 500');
  });
  it('tells selects from the rest', () => {
    expect(isSelectLike('SELECT 1')).toBe(true);
    expect(isSelectLike('WITH x AS (SELECT 1) SELECT * FROM x')).toBe(true);
    expect(isSelectLike('SHOW TABLES')).toBe(false);
    expect(isSelectLike('UPDATE t SET a = 1')).toBe(false);
  });
});

describe('actions for agent rules', () => {
  it('names the action of one statement', () => {
    const cases: [string, string][] = [
      ['SELECT 1', 'select'],
      ['show tables', 'select'],
      ['EXPLAIN SELECT * FROM t', 'select'],
      ['WITH x AS (SELECT 1) SELECT * FROM x', 'select'],
      ['PRAGMA table_info(t)', 'other'],
      ['PRAGMA foreign_keys', 'select'],
      ['INSERT INTO t VALUES (1)', 'insert'],
      ['replace into t values (1)', 'insert'],
      ['WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x', 'insert'],
      ['UPDATE t SET a = 1', 'update'],
      ['MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1', 'update'],
      ['DELETE FROM t', 'delete'],
      ['WITH old AS (SELECT id FROM t) DELETE FROM t WHERE id IN (SELECT id FROM old)', 'delete'],
      ['EXPLAIN ANALYZE DELETE FROM t', 'delete'],
      ['CREATE TABLE t (id int)', 'ddl'],
      ['/* c */ drop table t', 'ddl'],
      ['ALTER TABLE t ADD c int', 'ddl'],
      ['TRUNCATE t', 'ddl'],
      ['GRANT SELECT ON t TO u', 'ddl'],
      ['SET search_path = x', 'other'],
      ['CALL p()', 'other'],
      ['SELECT * INTO OUTFILE "/tmp/x" FROM t', 'other'],
      ['VACUUM', 'other'],
    ];
    expect(cases.map(([sql]) => [sql, statementAction(sql)])).toEqual(cases);
  });

  it('gives a script its most severe action, and select exactly when it is read-only', () => {
    expect(scriptAction('SELECT 1; INSERT INTO t VALUES (1)')).toBe('insert');
    expect(scriptAction('INSERT INTO t VALUES (1); DELETE FROM t; UPDATE t SET a = 1')).toBe('delete');
    expect(scriptAction('DELETE FROM t; SET x = 1')).toBe('other');
    expect(scriptAction('SET x = 1; DROP TABLE t; SELECT 1')).toBe('ddl');
    expect(scriptAction('')).toBe('select');
    for (const sql of ['SELECT 1; SHOW tables', 'SELECT 1; DELETE FROM t', "SELECT 'DROP TABLE t'", '-- DROP TABLE t\nSELECT 1']) {
      expect(scriptAction(sql) === 'select').toBe(scriptIsReadOnly(sql));
    }
    expect(SQL_ACTIONS).toEqual(['select', 'insert', 'update', 'delete', 'ddl', 'other']);
  });

  it('finds the writes a read-looking statement makes', () => {
    const cases: [string, string][] = [
      // Data-modifying CTEs (PostgreSQL), upserts and MERGE branches take their most severe change.
      ['WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'delete'],
      ['WITH u AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM u', 'update'],
      ['INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = 1', 'update'],
      ['INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 1', 'update'],
      ['MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE', 'delete'],
      // SELECT INTO a table creates it; INTO OUTFILE or a variable writes elsewhere.
      ['SELECT * INTO t2 FROM t', 'ddl'],
      ['WITH x AS (SELECT 1) SELECT * INTO TEMP t2 FROM x', 'ddl'],
      ['SELECT 1 INTO @a', 'other'],
      // EXPLAIN ANALYZE runs the statement, however it is spelled.
      ['EXPLAIN (ANALYZE) DELETE FROM t', 'delete'],
      ['EXPLAIN (ANALYZE, BUFFERS) WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'delete'],
      ['EXPLAIN ANALYSE UPDATE t SET a = 1', 'update'],
      // Built-in functions that write.
      ["SELECT nextval('s')", 'other'],
      ['SELECT pg_terminate_backend(42)', 'other'],
      ["SELECT * FROM dblink('db', 'DELETE FROM t') AS x(a int)", 'other'],
      // Text that one engine reads as a comment or a string and another runs.
      ['SELECT 1 # 2; DROP TABLE t', 'ddl'],
      ["SELECT '\\'; DROP TABLE t; --'", 'ddl'],
      ["SELECT $$'$$; DROP TABLE t; -- '", 'ddl'],
      ['SELECT $$; DROP TABLE t; $$', 'ddl'],
      ["/* /* */ ' */ DROP TABLE t; -- '", 'ddl'],
      ["SELECT E'\\'', '\\'; DROP TABLE t; --'", 'ddl'],
      ["WITH a AS (SELECT '\\'') DELETE FROM t WHERE c = ') SELECT '", 'delete'],
      ['SELECT $$; SELECT 1 # 1; DROP TABLE t; -- $$', 'ddl'],
    ];
    expect(cases.map(([sql]) => [sql, scriptAction(sql)])).toEqual(cases);
  });

  it('keeps ordinary reads select', () => {
    for (const sql of [
      "SELECT 'it''s; fine', \"col\" FROM t WHERE a = 'x;y' -- trailing; comment",
      "SELECT replace(name, 'a', 'b') FROM t",
      'SELECT `a`, [b] FROM t',
      'SELECT $1::int',
      'WITH x AS (SELECT 1) SELECT * FROM x',
      'EXPLAIN SELECT * FROM t',
      'EXPLAIN DELETE FROM t',
      'SELECT deleted_at, updated_by FROM t',
    ]) {
      expect([sql, scriptAction(sql)]).toEqual([sql, 'select']);
    }
  });

  it('names the action of Redis commands: admin beats write beats read', () => {
    expect(redisCommandAction(['GET', 'k'])).toBe('read');
    expect(redisCommandAction(['set', 'k', 'v'])).toBe('write');
    expect(redisCommandAction(['DEL', 'k'])).toBe('write');
    expect(redisCommandAction(['FLUSHALL'])).toBe('admin');
    expect(redisCommandAction(['config', 'set', 'maxmemory', '1'])).toBe('admin');
    expect(redisCommandAction(['CLIENT', 'LIST'])).toBe('read');
    expect(redisCommandAction(['CLIENT', 'KILL', 'ID', '1'])).toBe('admin');
    expect(redisCommandsAction([['GET', 'a'], ['TTL', 'a']])).toBe('read');
    expect(redisCommandsAction([['GET', 'a'], ['SET', 'a', '1']])).toBe('write');
    expect(redisCommandsAction([['SET', 'a', '1'], ['FLUSHDB']])).toBe('admin');
    // Scripts can call anything; subcommands outside the read list act on the server.
    expect(redisCommandAction(['EVAL', "return redis.call('FLUSHALL')", '0'])).toBe('admin');
    expect(redisCommandAction(['FCALL', 'f', '0'])).toBe('admin');
    expect(redisCommandAction(['CLIENT', 'UNBLOCK', '7'])).toBe('admin');
    expect(redisCommandAction(['DEBUG', 'LOADAOF'])).toBe('admin');
    expect(redisCommandAction(['debug', 'object', 'k'])).toBe('read');
    expect(redisCommandAction(['MEMORY', 'USAGE', 'k'])).toBe('read');
    expect(redisCommandAction(['SORT', 'k', 'STORE', 'd'])).toBe('write');
    expect(redisCommandAction(['MULTI'])).toBe('write');
  });

  it('names the action of a batch of table edits', () => {
    expect(tableEditsAction([{ kind: 'insert' }, { kind: 'insert' }])).toBe('insert');
    expect(tableEditsAction([{ kind: 'delete' }])).toBe('delete');
    expect(tableEditsAction([{ kind: 'update' }, { kind: 'delete' }])).toBe('mixed');
  });
});

describe('functions a read must not call', () => {
  it('sees a function named by a quoted identifier, schema-qualified or not, in any case', () => {
    for (const sql of [
      'SELECT "pg_terminate_backend"(42)',
      'SELECT pg_catalog."lo_export"(1, \'/tmp/x\')',
      'SELECT "pg_catalog"."lo_export"(1, \'/tmp/x\')',
      "SELECT `load_file`('/etc/passwd')",
      "SELECT [writefile]('x', 'y')",
      'SELECT "PG_SLEEP"(10)',
      'SELECT * FROM t WHERE "pg_sleep" (10) IS NULL',
      'SELECT U&"pg\\005fsleep"(10)',
    ]) {
      expect([sql, scriptAction(sql)]).toEqual([sql, 'other']);
    }
    // A quoted name that is no call, or calls nothing that writes, is still a read.
    for (const sql of ['SELECT "pg_sleep" FROM t', 'SELECT `sleep`, [load_file] FROM t', 'SELECT "lower"(name) FROM t']) {
      expect([sql, scriptAction(sql)]).toEqual([sql, 'select']);
    }
  });

  it('counts every server-side file, lock, sleep and admin function as other', () => {
    const names = [
      // PostgreSQL
      'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_ls_logdir', 'pg_ls_waldir', 'pg_ls_tmpdir', 'pg_ls_archive_statusdir', 'pg_stat_file',
      'lo_get', 'loread', 'lo_open', 'lo_write', 'lowrite', 'lo_close',
      'dblink_connect_u', 'dblink_open', 'dblink_fetch', 'dblink_close', 'dblink_disconnect', 'dblink_get_result', 'dblink_cancel_query',
      'pg_advisory_lock', 'pg_advisory_xact_lock', 'pg_try_advisory_lock', 'pg_advisory_unlock', 'pg_advisory_unlock_all',
      'pg_sleep', 'pg_sleep_for', 'pg_sleep_until',
      'pg_logical_slot_get_changes', 'pg_logical_slot_get_binary_changes', 'pg_replication_slot_advance', 'pg_export_snapshot', 'pg_backup_start', 'pg_backup_stop',
      'pg_stat_reset_single_table_counters', 'pg_stat_reset_single_function_counters', 'pg_stat_reset_slru', 'pg_stat_reset_replication_slot', 'pg_file_sync', 'setseed',
      // MySQL
      'load_file', 'get_lock', 'release_lock', 'release_all_locks', 'sleep', 'benchmark', 'sys_exec', 'sys_eval', 'wait_for_executed_gtid_set', 'master_pos_wait', 'source_pos_wait',
      // SQLite
      'writefile', 'readfile',
    ];
    for (const name of names) {
      expect([name, scriptAction(`SELECT ${name}(1)`), scriptAction(`SELECT * FROM t WHERE ${name.toUpperCase()} (1) IS NOT NULL`), scriptAction(`SELECT pg_catalog."${name}"(1)`)]).toEqual([name, 'other', 'other', 'other']);
    }
    // In a read with another verb too, which MySQL evaluates (SHOW … WHERE).
    expect(scriptAction('SHOW TABLES WHERE sleep(10)')).toBe('other');
    expect(scriptAction('SELECT sleep_count FROM t')).toBe('select');
  });

  it('counts a MySQL user-variable assignment as other, and keeps named arguments a read', () => {
    expect(scriptAction('SELECT @a := 1')).toBe('other');
    expect(scriptAction('SELECT @a:=id FROM t')).toBe('other');
    expect(scriptAction("SELECT * FROM t WHERE (@`x` := 'y') IS NOT NULL")).toBe('other');
    expect(scriptAction('SELECT make_interval(days := 10)')).toBe('select');
    expect(scriptAction('SELECT 1::int')).toBe('select');
    // The same action as SELECT … INTO @a.
    expect(scriptAction('SELECT 1 INTO @a')).toBe(scriptAction('SELECT @a := 1'));
  });
});

describe('the table browser filter', () => {
  it('lets a balanced expression through, strings holding ) and -- included', () => {
    for (const where of ["name = 'a)b'", "note = '-- not a comment'", '(a = 1) OR (b = 2)', "name = 'x;y'", '"we(ird" = 1', "note LIKE '%/*%'", 'id IN (SELECT id FROM t WHERE x = 1)', "`a)` = 1"]) {
      for (const kind of ['mysql', 'postgres', 'sqlite'] as const) {
        if (kind !== 'mysql' && where.startsWith('`')) continue;
        expect([kind, where, tableFilterProblem(kind, where)]).toEqual([kind, where, null]);
      }
    }
    expect(tableFilterClause('sqlite', "  name = 'Ada'  ")).toBe(" WHERE (name = 'Ada')");
    expect(tableFilterClause('postgres', '   ')).toBe('');
    expect(tableFilterClause('mysql', null)).toBe('');
    // PostgreSQL's # operators are not MySQL comments there.
    expect(tableFilterProblem('postgres', "data #>> '{a}' = 'x'")).toBeNull();
  });

  it('refuses a filter that could end the parenthesis, comment out what follows or add a statement', () => {
    const cases: [kind: 'mysql' | 'postgres' | 'sqlite', where: string][] = [
      ['sqlite', '1=1 --'],
      ['postgres', '1=1 -- x'],
      ['mysql', '1=1 # x'],
      ['sqlite', '1=1 /* x */'],
      ['sqlite', 'a = 1) OR (1 = 1'],
      ['postgres', '(a = 1'],
      ['postgres', 'true; DELETE FROM users'],
      ['sqlite', "name = 'open"],
      ['sqlite', '"open = 1'],
      ['postgres', 'a = $$x'],
      ['sqlite', 'a = 1 /* open'],
      // A backslash before a quote, read with and without backslash escapes.
      ['mysql', "name = 'x' -- y"],
      ['postgres', "name = '\\' --'"],
      ['sqlite', 'a = 1\u0000) ; DELETE FROM t'],
    ];
    for (const [kind, where] of cases) {
      expect([kind, where, tableFilterProblem(kind, where) !== null]).toEqual([kind, where, true]);
      expect(() => tableFilterClause(kind, where)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
  });

  it('takes a filter for a read only when the composed statement is one select in every lexing', () => {
    for (const where of ['id = 1', "name = 'it''s'", 'id IN (SELECT id FROM t)', "data #>> '{a}' = 'x'", 'lower(name) = \'ada\'']) {
      expect([where, tableFilterIsRead(where)]).toEqual([where, true]);
      const sql = `SELECT 1 FROM t WHERE (${where})`;
      expect(LEXINGS.map((lex) => tokenStatements(tokenizeSql(sql, lex)).length)).toEqual(LEXINGS.map(() => 1));
    }
    for (const where of [
      'true; DELETE FROM users; --',
      "a = '\\'; DELETE FROM t; --'",
      '1 = 1) ; DROP TABLE t; SELECT (1',
      '"pg_sleep"(10) IS NULL',
      'pg_catalog."pg_read_file"(\'/etc/passwd\') IS NOT NULL',
      "`load_file`('/etc/passwd') IS NOT NULL",
      '(@x := 1) = 1',
      'id IN (WITH d AS (DELETE FROM t RETURNING id) SELECT id FROM d)',
      'nextval(\'s\') > 0',
    ]) {
      expect([where, tableFilterIsRead(where)]).toEqual([where, false]);
    }
  });

  it('reads the user filter as the server does by default, and an agent filter in every lexing of its engine only', () => {
    // Quiver's own "Filter by value" and "Follow" build these with sqlLiteral.
    const pgBackslash = `col = ${sqlLiteral('postgres', 'foo\\')}`;
    expect(pgBackslash).toBe("col = 'foo\\'");
    for (const [kind, where] of [
      ['postgres', pgBackslash],
      ['postgres', "col = 'a\\''b'"],
      ['mysql', "name = 'it\\'s'"],
      ['mysql', `name = ${sqlLiteral('mysql', 'it\'s \\')}`],
    ] as const) {
      expect([kind, where, tableFilterProblem(kind, where)]).toEqual([kind, where, null]);
      expect(tableFilterClause(kind, where)).toBe(` WHERE (${where})`);
      // An agent's must suit every setting of the server.
      expect([kind, where, tableFilterProblem(kind, where, { strict: true }) !== null]).toEqual([kind, where, kind === 'postgres' || where.includes("'it\\'s'")]);
    }
    // A $$ string is one to both PostgreSQL lexings; how MySQL would read it does not matter there.
    expect(tableFilterIsRead('a = $$x;y$$', 'postgres')).toBe(true);
    expect(tableFilterProblem('postgres', 'a = $$x;y$$', { strict: true })).toBeNull();
    expect(tableFilterIsRead('a = $$x;y$$')).toBe(false);
    expect(tableFilterIsRead("name = 'it\\'s'", 'mysql')).toBe(true);
  });

  it('matches a dollar-quote tag of any length', () => {
    const T = '$' + 'a'.repeat(63) + '$';
    expect(tableFilterIsRead(`${T}'${T} IS NOT NULL AND pg_sleep(5) IS NOT NULL AND ${T}'${T} IS NOT NULL`)).toBe(false);
    expect(tableFilterIsRead(`${T}'${T} IS NOT NULL AND pg_sleep(5) IS NOT NULL AND ${T}'${T} IS NOT NULL`, 'postgres')).toBe(false);
    expect(tableFilterProblem('postgres', `${T}'${T} IS NOT NULL) -- '`)).not.toBeNull();
    expect(tableFilterProblem('postgres', `${T}'${T} IS NOT NULL) -- '`, { strict: true })).not.toBeNull();
    expect(scriptAction(`SELECT ${T}'${T}; DELETE FROM users; SELECT ${T}'${T}`)).toBe('delete');
    const long = '$' + 'b'.repeat(500) + '$';
    expect(tokenizeSql(`SELECT ${long}x;y${long}`, LEXINGS[2]).filter((t) => t.kind === 'string')).toHaveLength(1);
  });

  it('takes any U&"…" identifier in a read for a write', () => {
    expect(scriptAction(`SELECT * FROM t WHERE U&"pg_!0073leep" UESCAPE '!'(5) IS NULL`)).toBe('other');
    expect(tableFilterIsRead(`U&"pg_!0073leep" UESCAPE '!'(5) IS NULL`, 'postgres')).toBe(false);
    expect(scriptAction('SELECT U&"d\\0061ta" FROM t')).toBe('other');
    expect(scriptAction("SELECT U&'d\\0061ta'")).toBe('select');
  });

  it('takes := for an assignment unless it is a PostgreSQL named argument', () => {
    expect(tableFilterIsRead('(@a.b := 1) = 1')).toBe(false);
    expect(tableFilterIsRead('(@a.b := 1) = 1', 'mysql')).toBe(false);
    expect(scriptAction('SELECT @a.b := 1')).toBe('other');
    expect(scriptAction('SELECT f(1, @x := 2)')).toBe('other');
    expect(scriptAction('SELECT make_interval(days := 10)')).toBe('select');
    expect(scriptAction('SELECT make_interval(years := 1, days := 10)')).toBe('select');
  });

  it('takes a row lock in a read for a write, also in a subquery', () => {
    for (const sql of [
      'SELECT * FROM t FOR UPDATE',
      'SELECT * FROM t FOR NO KEY UPDATE',
      'SELECT * FROM t FOR SHARE',
      'SELECT * FROM t FOR KEY SHARE SKIP LOCKED',
      'SELECT * FROM t LOCK IN SHARE MODE',
      'WITH x AS (SELECT * FROM t FOR UPDATE) SELECT * FROM x',
    ]) {
      expect([sql, scriptAction(sql)]).toEqual([sql, 'other']);
    }
    expect(tableFilterIsRead('EXISTS (SELECT 1 FROM users FOR UPDATE)')).toBe(false);
    expect(tableFilterIsRead('EXISTS (SELECT 1 FROM users FOR UPDATE)', 'postgres')).toBe(false);
    expect(scriptAction("SELECT substring(name FROM 1 FOR 2) FROM t")).toBe('select');
  });

  it('ends a number where a valid one ends, so a keyword right after it is seen', () => {
    expect(scriptAction("SELECT 1INTO OUTFILE '/tmp/x'")).toBe('other');
    expect(scriptAction('SELECT 1INTO new_tbl FROM t')).toBe('ddl');
    expect(scriptAction('SELECT 1.5e3, 0x1F, 0b101, 2E-4 FROM t')).toBe('select');
    expect(tokenizeSql('1.5e+3INTO 0xFFINTO 0b1INTO', LEXINGS[2]).map((t) => t.text)).toEqual(['0', 'INTO', '0', 'INTO', '0', 'INTO']);
    expect(tokenizeSql('1ELSE', LEXINGS[2]).map((t) => t.text)).toEqual(['0', 'ELSE']);
  });

  it('reads MySQL executable comments as code, and -- as a comment there only before whitespace', () => {
    expect(scriptAction('SELECT 1 /*!50000 , SLEEP(5) */')).toBe('other');
    expect(scriptAction('SELECT 1 /*! , SLEEP(5) */')).toBe('other');
    expect(scriptAction("SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */")).toBe('other');
    expect(scriptAction('SELECT 1 /* , SLEEP(5) */')).toBe('select');
    expect(scriptAction('SELECT 1--1 + SLEEP(5)')).toBe('other');
    expect(scriptAction('SELECT 1 -- + SLEEP(5)')).toBe('select');
    // A no-break space looks like one, but MySQL reads on.
    expect(scriptAction('SELECT 1 --\u00a0+ SLEEP(5)')).toBe('other');
    expect(tokenizeSql('SELECT 1--1', LEXINGS[0]).map((t) => t.text)).toEqual(['SELECT', '0', '-', '-', '0']);
    expect(tokenizeSql('SELECT 1--1', LEXINGS[2]).map((t) => t.text)).toEqual(['SELECT', '0']);
    expect(tableFilterProblem('mysql', 'a = 1 /*!50000 OR 1 = 1 */')).not.toBeNull();
  });

  it('ends a PostgreSQL comment at a carriage return, as the server does', () => {
    expect(scriptAction('SELECT 1 -- x\r; DROP TABLE t')).toBe('ddl');
    expect(scriptAction('SELECT 1 -- x\r\n FROM t -- y')).toBe('select');
    expect(tokenizeSql('SELECT 1 -- x\r, 2', LEXINGS[2]).map((t) => t.text)).toEqual(['SELECT', '0', ',', '0']);
    expect(tokenizeSql('SELECT 1 -- x\r, 2', LEXINGS[0]).map((t) => t.text)).toEqual(['SELECT', '0']);
  });

  it('goes on after the sign of a number MySQL gives up on, so 1.e-- starts no comment', () => {
    for (const number of ['1.e', '1.5E', '.5e']) expect([number, scriptAction(`SELECT ${number}-- 1 INTO OUTFILE '/tmp/x'`)]).toEqual([number, 'other']);
    for (const sql of ['SELECT SLEEP 1.e(1)', 'SELECT SLEEP 1.e-(1)', "SELECT GET_LOCK 1.5e+('a', 1)", "SELECT LOAD_FILE .5e('/etc/passwd')"]) expect([sql, scriptAction(sql)]).toEqual([sql, 'other']);
    for (const sql of ['SELECT 1.5e-3 -- INTO x', 'SELECT t.1e-- INTO x', 'SELECT 1e-- INTO x', 'SELECT 1.e--- INTO x', 'SELECT 1.e+-- INTO x']) expect([sql, tokenizeSql(sql, LEXINGS[0]).some((t) => t.text === 'INTO')]).toEqual([sql, false]);
  });

  it('reads SQL for Metabase as SQL Server does too', () => {
    for (const sql of ['SELECT 1 DROP TABLE t', "SELECT 1 EXEC ('drop table t')", 'SELECT 1 AS [a]] `] DROP TABLE t', 'SELECT 1 AS [a]] (] DROP TABLE t', "SELECT 1 AS [a]] '] DELETE FROM t --'", "EXPLAIN SELECT * FROM OPENQUERY(other, 'DELETE t')", 'SHOW TABLES SELECT * INTO u FROM t',
      'USE master SELECT * INTO copy FROM users', 'SELECT 1eDROP TABLE t', 'SELECT 1e+DROP TABLE t', 'SELECT 0xTRUNCATE TABLE t', 'SELECT 0xSHUTDOWN', 'SELECT £1DROP TABLE t', 'SELECT 1 a\u200bDROP TABLE t', 'SELECT 1\u0085DROP TABLE t', 'SELECT 1 USE [index] SELECT 2',
      "SELECT '[[ {{x}} ' ]]'; DROP TABLE t --'", 'SELECT 1 GOTO x', '(SELECT 1) DROP TABLE t', 'SELECT 1 IF 1 = 1 COMMIT ELSE SELECT 2', 'EXPLAIN DELETE FROM t', 'SHOW CREATE USER x', 'SHOW CREATE TABLE t (a int)', 'SHOW TABLES DROP TABLE t', 'USE master DROP DATABASE x',
      "SELECT [a'] DROP TABLE t --']", "/* /* */ ' */ DROP TABLE [a'b] --'", 'SELECT 1 AS [a; SELECT `] DROP TABLE t --`]', 'SELECT 1 /* /* */ ; SELECT ` */ */ DROP TABLE t --`', 'SELECT 1 -- x\r DROP TABLE t', "SELECT * FROM OPENQUERY(other, 'DELETE t')", 'UPDATE t SET a = 1']) {
      expect([sql, metabaseSqlIsReadOnly(sql)]).toEqual([sql, false]);
    }
    for (const sql of ['SELECT * FROM [dbo].[Order set] WITH (NOLOCK)', 'SHOW CHARACTER SET', "SHOW CHARACTER SET LIKE 'utf8%'", 'SELECT begin::date FROM e', "SELECT '[[1, 2], [3]]', 0xFF, 1e5, 1.5e-3 FROM [جدول]", 'SELECT اسم FROM t', 'SHOW TABLES', 'SELECT commit FROM t WHERE set IS NULL ORDER BY backup DESC', 'SELECT CONVERT(a, CHAR CHARACTER SET utf8mb4) FROM t', 'SHOW CREATE TABLE `a`.`t`', 'SHOW CREATE TABLE a.t', 'EXPLAIN SELECT * FROM t', 'DESCRIBE t', 'SELECT `drop`, `a--b` FROM `p.d.t`', "SELECT 'drop table t', t.set, a AS use FROM t USE INDEX (i)",
      'WITH a AS (SELECT 1) SELECT CASE WHEN x = 1 THEN 2 END FROM a; SELECT 2;', "SELECT * FROM t WHERE a LIKE '%\\_%' -- it's"]) {
      expect([sql, metabaseSqlIsReadOnly(sql)]).toEqual([sql, true]);
    }
  });

  it('keeps a plain EXPLAIN a read, whatever it explains, and judges an EXPLAIN ANALYZE by what it runs', () => {
    expect(scriptAction('EXPLAIN SELECT pg_sleep(1)')).toBe('select');
    expect(scriptAction("EXPLAIN SELECT nextval('s')")).toBe('select');
    expect(scriptAction('EXPLAIN SELECT * FROM t FOR UPDATE')).toBe('select');
    expect(scriptAction('EXPLAIN ANALYZE SELECT pg_sleep(1)')).toBe('other');
    expect(scriptAction("EXPLAIN (ANALYZE) SELECT nextval('s')")).toBe('other');
    expect(scriptAction('SELECT pg_sleep(1)')).toBe('other');
  });

  it('knows the further writing functions', () => {
    for (const name of [
      'pg_advisory_lock_shared', 'pg_advisory_xact_lock_shared', 'pg_try_advisory_lock_shared', 'pg_try_advisory_xact_lock', 'pg_try_advisory_xact_lock_shared', 'pg_advisory_unlock_shared',
      'pg_start_backup', 'pg_stop_backup', 'lo_truncate64', 'pg_ls_logicalmapdir', 'pg_ls_logicalsnapdir', 'pg_ls_replslotdir',
      'pg_replication_origin_session_setup', 'pg_replication_origin_session_reset', 'pg_replication_origin_advance', 'pg_replication_origin_xact_setup', 'pg_replication_origin_xact_reset',
      'pg_log_backend_memory_contexts', 'wait_until_sql_thread_after_gtids', 'service_get_write_locks', 'service_get_read_locks', 'service_release_locks',
    ]) {
      expect([name, scriptAction(`SELECT ${name}(1)`), tableFilterIsRead(`${name}(1) IS NOT NULL`)]).toEqual([name, 'other', false]);
    }
  });

  it('refuses a composed statement that is more than one', () => {
    expect(() => assertOneStatement('sqlite', 'SELECT * FROM t WHERE (1); DELETE FROM t')).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    // One statement by MySQL's default reading; the other reading (NO_BACKSLASH_ESCAPES) is what an agent's filter
    // is also held to, and the driver runs a single statement whatever the server reads.
    expect(() => assertOneStatement('mysql', "SELECT * FROM t WHERE (a = '\\'; DELETE FROM t; -- ')")).not.toThrow();
    expect(tableFilterIsRead("a = '\\'; DELETE FROM t; -- '", 'mysql')).toBe(false);
    expect(() => assertOneStatement('postgres', "SELECT * FROM t WHERE (a = ';') LIMIT 1")).not.toThrow();
  });
});

describe('SQLite statements that reach other files', () => {
  it('finds ATTACH and VACUUM INTO, also among other statements and under EXPLAIN', () => {
    expect(sqliteFileStatement("ATTACH DATABASE '/outside.db' AS x")).toBe('attach');
    expect(sqliteFileStatement("attach '/outside.db' as x")).toBe('attach');
    expect(sqliteFileStatement("SELECT 1; ATTACH 'x.db' AS y")).toBe('attach');
    expect(sqliteFileStatement("EXPLAIN QUERY PLAN ATTACH 'x.db' AS y")).toBe('attach');
    expect(sqliteFileStatement("/* c */ VACUUM INTO '/tmp/copy.db'")).toBe('vacuum-into');
    expect(sqliteFileStatement("VACUUM main INTO 'copy.db'")).toBe('vacuum-into');
    // A comment one engine reads and SQLite does not cannot hide one.
    expect(sqliteFileStatement("SELECT 1 # x\n; ATTACH 'x.db' AS y")).toBe('attach');
  });

  it('finds PRAGMA temp_store_directory, which points SQLite at any folder', () => {
    expect(sqliteFileStatement("PRAGMA temp_store_directory = '/tmp/elsewhere'")).toBe('temp-store-directory');
    expect(sqliteFileStatement("SELECT 1; pragma main.TEMP_STORE_DIRECTORY('/x')")).toBe('temp-store-directory');
    expect(sqliteFileStatement(`PRAGMA "temp_store_directory" = '/x'`)).toBe('temp-store-directory');
    expect(sqliteFileStatement("PRAGMA data_store_directory = '/x'")).toBe('temp-store-directory');
    expect(sqliteFileStatement('PRAGMA temp_store = 2')).toBeNull();
  });

  it('leaves everything else alone', () => {
    for (const sql of ['VACUUM', 'SELECT attach FROM t', "SELECT 'ATTACH DATABASE x AS y'", '-- ATTACH x\nSELECT 1', 'DETACH DATABASE x', 'SELECT * FROM t WHERE into_x = 1']) {
      expect([sql, sqliteFileStatement(sql)]).toEqual([sql, null]);
    }
  });
});

describe('readings a third review found', () => {
  it('reads a MySQL executable comment both ways, so code hidden behind one is seen', () => {
    for (const sql of ["SELECT 1--1 /*M! ' */ INTO OUTFILE '/tmp/pwn' -- '", "SELECT 1--1 /*!99999 ' */ INTO OUTFILE '/tmp/pwn' -- '", "SELECT 1--1 /*M! ' */ , SLEEP(5) -- '"]) {
      expect(scriptAction(sql)).not.toBe('select');
    }
  });

  it('takes DESCRIBE and DESC with ANALYZE for the statement they run, and EXPLAIN INTO for a write', () => {
    expect(scriptAction('DESCRIBE ANALYZE UPDATE t1 JOIN t2 ON t1.id = t2.id SET t1.a = 1')).toBe('update');
    expect(scriptAction('DESC ANALYZE DELETE t1 FROM t1 JOIN t2 ON t1.id = t2.id')).toBe('delete');
    expect(scriptAction('EXPLAIN FORMAT=JSON INTO @plan SELECT 1')).toBe('other');
    expect(scriptAction('DESCRIBE users')).toBe('select');
    expect(scriptAction('EXPLAIN SELECT 1')).toBe('select');
  });

  it('knows the pragmas that write without a value, and a pragma named by a string', () => {
    for (const sql of ['PRAGMA optimize', 'PRAGMA wal_checkpoint', 'PRAGMA main.incremental_vacuum', "PRAGMA 'optimize'"]) expect(scriptAction(sql)).toBe('other');
    expect(scriptAction('PRAGMA table_info')).toBe('select');
    for (const sql of ["PRAGMA 'temp_store_directory' = '/x'", "PRAGMA 'temp_store_directory'('/x')", "PRAGMA 'data_store_directory' = '/x'"]) expect(sqliteFileStatement(sql)).toBe('temp-store-directory');
    expect(sqliteFileStatement("PRAGMA table_info('users')")).toBeNull();
  });

  it('refuses the further waiting and replication functions in a read', () => {
    for (const call of ["MASTER_GTID_WAIT('0-1-9', 60)", 'pg_wal_replay_pause()', "gin_clean_pending_list('idx')", "brin_summarize_new_values('idx')"]) expect(scriptAction(`SELECT ${call}`)).toBe('other');
  });

  it('counts the statements of a composed filter by the server default reading', () => {
    expect(() => assertOneStatement('postgres', `SELECT * FROM "t" WHERE (path = 'C:\\dir\\' AND note = 'a;b') LIMIT 1`)).not.toThrow();
    expect(() => assertOneStatement('mysql', "SELECT * FROM `t` WHERE (name = 'it\\'s' AND note = 'a;b') LIMIT 1")).not.toThrow();
    expect(() => assertOneStatement('postgres', 'SELECT 1; SELECT 2')).toThrow();
  });
});
