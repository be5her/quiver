import { tokenizeShell } from './curl';
import { QuiverError } from './errors';
import type { DbTableEdit, SqlKind } from './models/db';

export interface StatementRange {
  /** The statement, trimmed, without its terminating semicolon. */
  text: string;
  /** Offset of the statement's first character in the script. */
  from: number;
  /** Offset just past its last character. */
  to: number;
}

/**
 * Split a script into individual statements with their positions. Understands single/double/backtick
 * quotes, `--`, `#` and block comments, and keeps `CREATE TRIGGER ... BEGIN ... END` bodies intact.
 * Statements come back trimmed, with comments preserved (drivers ignore them).
 */
export function splitStatementRanges(sql: string): StatementRange[] {
  const out: StatementRange[] = [];
  let current = '';
  let start = 0;
  let quote: string | null = null;
  let inTrigger = false;
  let lastWord = '';
  let word = '';

  const append = (text: string, at: number) => {
    if (!current) start = at;
    current += text;
  };
  const flushWord = () => {
    if (!word) return;
    const upper = word.toUpperCase();
    if (!inTrigger && upper === 'TRIGGER' && /\bCREATE\b/i.test(current)) inTrigger = true;
    lastWord = upper;
    word = '';
  };
  const push = () => {
    const text = current.trim();
    if (text && !/^[\s;]*$/.test(text) && !isOnlyComments(text)) {
      const from = start + (current.length - current.trimStart().length);
      out.push({ text, from, to: from + text.length });
    }
    current = '';
    inTrigger = false;
    lastWord = '';
  };

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (quote) {
      append(ch, i);
      if (ch === '\\' && quote !== '`' && next !== undefined) {
        current += next;
        i++;
      } else if (ch === quote) {
        if (next === quote) {
          current += next;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if ((ch === '-' && next === '-') || ch === '#') {
      flushWord();
      const end = sql.indexOf('\n', i);
      append(end < 0 ? sql.slice(i) : sql.slice(i, end), i);
      i = end < 0 ? sql.length : end - 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      flushWord();
      const end = sql.indexOf('*/', i + 2);
      append(end < 0 ? sql.slice(i) : sql.slice(i, end + 2), i);
      i = end < 0 ? sql.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      flushWord();
      quote = ch;
      append(ch, i);
      continue;
    }
    if (ch === ';') {
      flushWord();
      if (inTrigger && lastWord !== 'END') {
        append(ch, i);
        continue;
      }
      push();
      continue;
    }
    if (/[A-Za-z0-9_]/.test(ch)) {
      word += ch;
    } else {
      flushWord();
    }
    append(ch, i);
  }
  flushWord();
  push();
  return out;
}

/** The statements of a script, trimmed, in order. See `splitStatementRanges`. */
export function splitStatements(sql: string): string[] {
  return splitStatementRanges(sql).map((r) => r.text);
}

/**
 * The statement the cursor is in, for "run the statement under the cursor": the one spanning
 * `offset`, else the last one that starts before it (the cursor sits in the whitespace after it),
 * else the first. Null for a script without statements.
 */
export function statementAt(sql: string, offset: number): StatementRange | null {
  const ranges = splitStatementRanges(sql);
  if (!ranges.length) return null;
  const within = ranges.find((r) => offset >= r.from && offset <= r.to);
  if (within) return within;
  const before = [...ranges].reverse().find((r) => r.from <= offset);
  return before ?? ranges[0];
}

function isOnlyComments(text: string): boolean {
  return stripComments(text).trim() === '';
}

/** Remove comments, leaving strings untouched. */
export function stripComments(sql: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && quote !== '`' && next !== undefined) {
        out += next;
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if ((ch === '-' && next === '-') || ch === '#') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end - 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 1;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

const READ_VERBS = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'VALUES', 'TABLE', 'USE', 'HELP', 'CHECK']);
const MAIN_VERBS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'VALUES']);

export interface StatementInfo {
  /** Uppercase leading keyword, e.g. SELECT, INSERT, PRAGMA. Empty for blank input. */
  verb: string;
  /** True when the statement cannot change data or server state. Conservative: unknown verbs count as writes. */
  readOnly: boolean;
}

/**
 * Classify one SQL statement. Used to let agents run reads while writes stay gated. `readOnly` is exactly
 * `statementAction(statement) === 'select'`, so it is as strict as the actions are.
 */
export function classifyStatement(statement: string): StatementInfo {
  const words = topLevel(tokenizeSql(statement, LEXINGS[0])).map((t) => t.text);
  const first = words[0] ?? '';
  const verb = first === 'WITH' ? (words.slice(1).find((w) => MAIN_VERBS.has(w)) ?? 'WITH') : first;
  return { verb, readOnly: statementAction(statement) === 'select' };
}

/** True when every statement in the script is read-only. */
export function scriptIsReadOnly(sql: string): boolean {
  return scriptAction(sql) === 'select';
}

/**
 * The same for SQL that Metabase runs, on SQL Server too, which none of `LEXINGS` reads as it does: it needs no `;`
 * between statements, and it takes a word it does not know at the start (EXPLAIN, SHOW) for a procedure, fails on that
 * one and goes on with what follows.
 */
export function metabaseSqlIsReadOnly(sql: string): boolean {
  // Metabase leaves out a [[…]] whose {{value}} is missing, also where it starts in one string and ends in another.
  if (/\[\[[^]*\{\{/.test(sql)) return false;
  if (scriptAction(sql, [...LEXINGS, ...SQL_SERVER_LEXINGS]) !== 'select') return false;
  // Only the whole text, as the server gets it: a piece cut where another engine ends a name would read differently.
  return SQL_SERVER_LEXINGS.every((lex) => {
    const tokens = tokenizeSql(sql, lex);
    // A backtick that is in no string, name or comment to it makes SQL Server refuse the whole text.
    if (tokens.some((t) => t.kind === 'punct' && t.text === '`')) return true;
    return tokenStatements(tokens).every((statement) => {
      const words = statement.map((t) => (t.kind === 'word' ? t.text : ''));
      if (words[0] === 'SELECT' || words[0] === 'WITH') return !sqlServerStatementWord(statement);
      // SHOW CREATE TABLE t: with nothing after the name it creates nothing.
      if (words[0] === 'SHOW' && words[1] === 'CREATE' && (words[2] === 'TABLE' || words[2] === 'VIEW') && statement.slice(3).every((t, i) => (i % 2 ? t.text === '.' : t.kind === 'word' || t.kind === 'ident'))) return true;
      if (words.length === 3 && words.join(' ') === 'SHOW CHARACTER SET') return true;
      // What a read after that word would do counts too: EXPLAIN SELECT * INTO t2 FROM t.
      return !words.some((word) => NESTED_DML.has(word) || word === 'INTO') && !writesInRead(statement) && !sqlServerStatementWord(statement.slice(1));
    });
  });
}

// ---------- actions, for agent rules ----------

/** What a SQL statement does, as an agent rule names it (`db.query.run#ddl`). */
export type SqlAction = 'select' | 'insert' | 'update' | 'delete' | 'ddl' | 'other';

/** The actions of `db.query.run`. A script with several statements gets its most severe one (`scriptAction`). */
export const SQL_ACTIONS: readonly SqlAction[] = ['select', 'insert', 'update', 'delete', 'ddl', 'other'];

export const SQL_ACTION_DESCRIPTIONS: Record<SqlAction, string> = {
  select: 'Reads only: SELECT, SHOW, DESCRIBE, EXPLAIN, a WITH that selects, a reading PRAGMA',
  insert: 'INSERT or REPLACE rows (also through WITH)',
  update: 'UPDATE or MERGE rows, or an INSERT that updates on conflict (also through WITH)',
  delete: 'DELETE rows (also through WITH, or a MERGE that deletes)',
  ddl: 'Changes the schema or privileges: CREATE, ALTER, DROP, TRUNCATE, RENAME, COMMENT, GRANT, REVOKE, SELECT INTO a new table',
  other: 'Anything else that is not a read: SET, CALL, COPY, transactions, VACUUM, SELECT INTO OUTFILE, a writing PRAGMA or function, a row lock (FOR UPDATE)',
};

const DDL_VERBS = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT', 'GRANT', 'REVOKE']);
const DML_ACTIONS: Record<string, SqlAction> = { INSERT: 'insert', REPLACE: 'insert', UPDATE: 'update', MERGE: 'update', DELETE: 'delete' };
/** Data-changing keywords looked for anywhere in a statement (a CTE or MERGE branch). REPLACE is left out: it is also a string function. */
const NESTED_DML = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);
/** How severe each action is, when a script mixes them: `other` is ranked with `ddl` below it, as it may be anything. */
const SQL_SEVERITY: Record<SqlAction, number> = { select: 0, insert: 1, update: 2, delete: 3, other: 4, ddl: 5 };
/** The verbs that explain a statement: one verb to MySQL, which runs the statement with ANALYZE under any of them. */
const EXPLAIN_VERBS = new Set(['EXPLAIN', 'DESCRIBE', 'DESC']);
/** SQLite pragmas that write although they take no value. */
const WRITING_PRAGMAS = new Set(['OPTIMIZE', 'WAL_CHECKPOINT', 'INCREMENTAL_VACUUM', 'SHRINK_MEMORY']);
/** Where the statement an `EXPLAIN ANALYZE` runs starts. */
const EXPLAINED_STARTS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'VALUES', 'WITH', 'TABLE', 'CREATE', 'EXECUTE', 'DECLARE']);
/**
 * Built-in functions that change data or the server even inside a SELECT (PostgreSQL, MySQL). A function the database
 * defines itself can do anything; a SELECT calling one is still `select`, so a read-only database user is the only
 * real guarantee.
 */
export const WRITE_FUNCTIONS = new Set([
  'NEXTVAL', 'SETVAL', 'SET_CONFIG', 'PG_TERMINATE_BACKEND', 'PG_CANCEL_BACKEND', 'PG_RELOAD_CONF', 'PG_ROTATE_LOGFILE', 'PG_SWITCH_WAL',
  'PG_CREATE_RESTORE_POINT', 'PG_PROMOTE', 'PG_CREATE_PHYSICAL_REPLICATION_SLOT', 'PG_CREATE_LOGICAL_REPLICATION_SLOT', 'PG_DROP_REPLICATION_SLOT',
  'PG_REPLICATION_ORIGIN_CREATE', 'PG_REPLICATION_ORIGIN_DROP', 'PG_LOGICAL_EMIT_MESSAGE', 'PG_NOTIFY', 'PG_STAT_RESET', 'PG_STAT_RESET_SHARED',
  'PG_STAT_STATEMENTS_RESET', 'PG_FILE_WRITE', 'PG_FILE_UNLINK', 'PG_FILE_RENAME', 'PG_IMPORT_SYSTEM_COLLATIONS', 'LO_IMPORT', 'LO_EXPORT',
  'LO_UNLINK', 'LO_CREATE', 'LO_CREAT', 'LO_FROM_BYTEA', 'LO_PUT', 'LO_TRUNCATE', 'DBLINK', 'DBLINK_EXEC', 'DBLINK_CONNECT', 'DBLINK_SEND_QUERY',
  // SQL Server, through Metabase: what they are given runs on another server.
  'OPENQUERY', 'OPENROWSET', 'OPENDATASOURCE',
  'QUERY_TO_XML', 'QUERY_TO_XMLSCHEMA', 'QUERY_TO_XML_AND_XMLSCHEMA', 'LOAD_EXTENSION',
  // PostgreSQL: the server's files, large objects, dblink sessions, locks, sleeping, replication and backup state.
  'PG_READ_FILE', 'PG_READ_BINARY_FILE', 'PG_LS_DIR', 'PG_LS_LOGDIR', 'PG_LS_WALDIR', 'PG_LS_TMPDIR', 'PG_LS_ARCHIVE_STATUSDIR', 'PG_STAT_FILE',
  'LO_GET', 'LOREAD', 'LO_OPEN', 'LO_WRITE', 'LOWRITE', 'LO_CLOSE',
  'DBLINK_CONNECT_U', 'DBLINK_OPEN', 'DBLINK_FETCH', 'DBLINK_CLOSE', 'DBLINK_DISCONNECT', 'DBLINK_GET_RESULT', 'DBLINK_CANCEL_QUERY',
  'PG_ADVISORY_LOCK', 'PG_ADVISORY_XACT_LOCK', 'PG_TRY_ADVISORY_LOCK', 'PG_ADVISORY_UNLOCK', 'PG_ADVISORY_UNLOCK_ALL',
  'PG_SLEEP', 'PG_SLEEP_FOR', 'PG_SLEEP_UNTIL',
  'PG_LOGICAL_SLOT_GET_CHANGES', 'PG_LOGICAL_SLOT_GET_BINARY_CHANGES', 'PG_REPLICATION_SLOT_ADVANCE', 'PG_EXPORT_SNAPSHOT', 'PG_BACKUP_START', 'PG_BACKUP_STOP',
  'PG_STAT_RESET_SINGLE_TABLE_COUNTERS', 'PG_STAT_RESET_SINGLE_FUNCTION_COUNTERS', 'PG_STAT_RESET_SLRU', 'PG_STAT_RESET_REPLICATION_SLOT', 'PG_FILE_SYNC', 'SETSEED',
  'PG_ADVISORY_LOCK_SHARED', 'PG_ADVISORY_XACT_LOCK_SHARED', 'PG_TRY_ADVISORY_LOCK_SHARED', 'PG_TRY_ADVISORY_XACT_LOCK', 'PG_TRY_ADVISORY_XACT_LOCK_SHARED', 'PG_ADVISORY_UNLOCK_SHARED',
  'PG_START_BACKUP', 'PG_STOP_BACKUP', 'LO_TRUNCATE64', 'PG_LS_LOGICALMAPDIR', 'PG_LS_LOGICALSNAPDIR', 'PG_LS_REPLSLOTDIR',
  'PG_REPLICATION_ORIGIN_SESSION_SETUP', 'PG_REPLICATION_ORIGIN_SESSION_RESET', 'PG_REPLICATION_ORIGIN_ADVANCE', 'PG_REPLICATION_ORIGIN_XACT_SETUP', 'PG_REPLICATION_ORIGIN_XACT_RESET',
  'PG_LOG_BACKEND_MEMORY_CONTEXTS',
  // MySQL: the server's files, named locks, sleeping and busy loops, UDFs that run commands, waiting on replication.
  'LOAD_FILE', 'GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS', 'SLEEP', 'BENCHMARK', 'SYS_EXEC', 'SYS_EVAL', 'WAIT_FOR_EXECUTED_GTID_SET', 'MASTER_POS_WAIT', 'SOURCE_POS_WAIT',
  'ASYNCHRONOUS_CONNECTION_FAILOVER_ADD_SOURCE', 'ASYNCHRONOUS_CONNECTION_FAILOVER_DELETE_SOURCE', 'ASYNCHRONOUS_CONNECTION_FAILOVER_ADD_MANAGED', 'ASYNCHRONOUS_CONNECTION_FAILOVER_DELETE_MANAGED',
  'ASYNCHRONOUS_CONNECTION_FAILOVER_RESET', 'GROUP_REPLICATION_SET_AS_PRIMARY', 'GROUP_REPLICATION_SWITCH_TO_SINGLE_PRIMARY_MODE', 'GROUP_REPLICATION_SWITCH_TO_MULTI_PRIMARY_MODE',
  'GROUP_REPLICATION_SET_WRITE_CONCURRENCY', 'GROUP_REPLICATION_SET_COMMUNICATION_PROTOCOL', 'WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS', 'SERVICE_GET_WRITE_LOCKS', 'SERVICE_GET_READ_LOCKS', 'SERVICE_RELEASE_LOCKS', 'MASTER_GTID_WAIT',
  'PG_WAL_REPLAY_PAUSE', 'PG_WAL_REPLAY_RESUME', 'PG_COPY_PHYSICAL_REPLICATION_SLOT', 'PG_COPY_LOGICAL_REPLICATION_SLOT', 'PG_SYNC_REPLICATION_SLOTS',
  'PG_STAT_RESET_SUBSCRIPTION_STATS', 'PG_STAT_RESET_BACKEND_STATS', 'PG_LS_SUMMARIESDIR',
  'BRIN_SUMMARIZE_NEW_VALUES', 'BRIN_SUMMARIZE_RANGE', 'BRIN_DESUMMARIZE_RANGE', 'GIN_CLEAN_PENDING_LIST',
  // SQLite's fileio extension (the sqlite3 shell's): files on this machine.
  'WRITEFILE', 'READFILE',
]);

/**
 * How one engine reads SQL text. The drivers send what `splitStatements` cuts, and PostgreSQL runs every statement in
 * one such piece, so a script, and each piece of it, is classified as each engine (and server setting) would read it and the most severe reading counts: a `#`
 * that MySQL takes for a comment, a backslash before a quote, a `$$` string or a nested comment cannot hide a write
 * from the classification.
 */
export interface SqlLexing {
  /** `#` starts a comment to the end of the line. */
  hashComments: boolean;
  /** A backslash escapes the next character in '…' and "…". */
  backslashEscapes: boolean;
  /** Backticks quote an identifier. */
  backticks: boolean;
  /** Square brackets quote an identifier. */
  brackets: boolean;
  /** Dollar-quoted strings, nested block comments, `--` comments that a carriage return ends, and backslash escapes in E'…'. */
  postgres: boolean;
  /**
   * SQL Server: block comments nest, `]]` is a bracket inside a [name] and not its end, `1e` and `0x` are whole numbers
   * (`1eDROP` is 1 and DROP), and a sign beyond ASCII that is no letter ends a word.
   */
  sqlServer?: boolean;
  /** A carriage return ends a `--` comment, as a line feed does. */
  returnEndsComments?: boolean;
  /** MySQL: `--` starts a comment only before whitespace or the end. */
  mysql: boolean;
  /**
   * MySQL: an executable comment (`/*!` … `*` `/`) holds code. Whether it does depends on the server (its version
   * against the number in the comment, MySQL or MariaDB for `/*M!`), so both readings are tried.
   */
  executable?: boolean;
}

export const LEXINGS: readonly SqlLexing[] = [
  { hashComments: true, backslashEscapes: true, backticks: true, brackets: false, postgres: false, mysql: true, executable: true }, // MySQL
  { hashComments: true, backslashEscapes: false, backticks: true, brackets: false, postgres: false, mysql: true, executable: true }, // MySQL with NO_BACKSLASH_ESCAPES
  { hashComments: false, backslashEscapes: false, backticks: false, brackets: false, postgres: true, mysql: false }, // PostgreSQL
  { hashComments: false, backslashEscapes: true, backticks: false, brackets: false, postgres: true, mysql: false }, // PostgreSQL without standard_conforming_strings
  { hashComments: false, backslashEscapes: false, backticks: true, brackets: true, postgres: false, mysql: false }, // SQLite
  // MySQL where the server leaves an executable comment out (its version number too high for it, or MariaDB's on MySQL).
  { hashComments: true, backslashEscapes: true, backticks: true, brackets: false, postgres: false, mysql: true, executable: false },
  { hashComments: true, backslashEscapes: false, backticks: true, brackets: false, postgres: false, mysql: true, executable: false },
];

/** The lexings the server of each kind may read a statement with (its settings decide which). */
export const ENGINE_LEXINGS: Record<SqlKind, readonly SqlLexing[]> = { mysql: [LEXINGS[0], LEXINGS[1], LEXINGS[5], LEXINGS[6]], postgres: [LEXINGS[2], LEXINGS[3]], sqlite: [LEXINGS[4]] };

/** How SQL Server reads a text; whether a carriage return alone ends its comments is not documented, so both ways count. Quiver has no connections to one, but a Metabase may. */
const SQL_SERVER_LEXING: SqlLexing = { hashComments: false, backslashEscapes: false, backticks: false, brackets: true, postgres: false, sqlServer: true, mysql: false };
const SQL_SERVER_LEXINGS: readonly SqlLexing[] = [SQL_SERVER_LEXING, { ...SQL_SERVER_LEXING, returnEndsComments: true }];

/** How each server reads a statement out of the box: MySQL with backslash escapes, PostgreSQL with standard-conforming strings. */
export const DEFAULT_LEXING: Record<SqlKind, SqlLexing> = { mysql: LEXINGS[0], postgres: LEXINGS[2], sqlite: LEXINGS[4] };

export interface SqlToken {
  /** `ident` is a quoted identifier ("…", `…`, […]), which may name a function as well as a word does. */
  kind: 'word' | 'string' | 'ident' | 'punct';
  /** Uppercase for a word or a quoted identifier (its quotes taken off); the character for punctuation; empty for a string. */
  text: string;
  /** Parenthesis depth. */
  depth: number;
  /** A PostgreSQL U&"…" identifier, whose escapes can spell any name: never taken for a harmless one. */
  unicode?: boolean;
}

/** What `tokenizeSql` skipped over, for a check that the text is one well-formed piece (`tableFilterProblem`). */
export interface SqlTokenNotes {
  /** Comments of any kind. */
  comments: number;
  /** A string, quoted identifier or block comment that runs to the end of the text. */
  unterminated: boolean;
}

const WORD_START = /[A-Za-z_\u0080-￿]/;
const WORD_CHAR = /[A-Za-z0-9_$\u0080-￿]/;
/** A sign beyond ASCII that stands in no name, such as £ or an invisible space. Half of a letter written with two characters counts as one. */
const NO_LETTER = /[^\x00-\x7f\p{L}\p{M}\p{N}\p{Cs}]/u;
const TAG_START = /[A-Za-z_\u0080-￿]/;
const TAG_CHAR = /[A-Za-z0-9_\u0080-￿]/;

/** The dollar-quote tag that starts at `at` (`$$`, or `$tag$` of any length), or null. */
function dollarTagAt(sql: string, at: number): string | null {
  let j = at + 1;
  if (sql[j] !== '$') {
    if (!TAG_START.test(sql[j] ?? '')) return null;
    j++;
    while (j < sql.length && TAG_CHAR.test(sql[j])) j++;
    if (sql[j] !== '$') return null;
  }
  return sql.slice(at, j + 1);
}

/** The index just past the number at `at`: decimal (with fraction and exponent), 0x… hex or 0b… binary. A word right after it is a word. */
function numberEnd(sql: string, at: number): number {
  const run = (from: number, re: RegExp): number => {
    let j = from;
    while (j < sql.length && re.test(sql[j])) j++;
    return j;
  };
  if (sql[at] === '0' && /[xX]/.test(sql[at + 1] ?? '') && /[0-9A-Fa-f]/.test(sql[at + 2] ?? '')) return run(at + 2, /[0-9A-Fa-f]/);
  if (sql[at] === '0' && /[bB]/.test(sql[at + 1] ?? '') && /[01]/.test(sql[at + 2] ?? '')) return run(at + 2, /[01]/);
  let j = run(at, /[0-9]/);
  if (sql[j] === '.') j = run(j + 1, /[0-9]/);
  if (/[eE]/.test(sql[j] ?? '')) {
    const sign = /[+-]/.test(sql[j + 1] ?? '') ? 1 : 0;
    if (/[0-9]/.test(sql[j + 1 + sign] ?? '')) j = run(j + 1 + sign, /[0-9]/);
  }
  return j;
}

/** The tokens of a script as one engine reads it: words, strings, quoted identifiers and punctuation, without comments. */
export function tokenizeSql(sql: string, lex: SqlLexing, notes?: SqlTokenNotes): SqlToken[] {
  const out: SqlToken[] = [];
  const n = sql.length;
  let depth = 0;
  /** The index after a quoted run opened at `at`. Unterminated, it runs to the end (the engine refuses it). */
  const quoted = (at: number, close: string, backslash: boolean, doubled: boolean): number => {
    for (let j = at + 1; j < n; j++) {
      const ch = sql[j];
      if (backslash && ch === '\\') {
        j++;
        continue;
      }
      if (ch === close) {
        if (doubled && sql[j + 1] === close) {
          j++;
          continue;
        }
        return j + 1;
      }
    }
    if (notes) notes.unterminated = true;
    return n;
  };
  /** A quoted identifier from `at` to `end`, its quotes taken off and doubled ones (and escapes) undone, uppercase. */
  const ident = (at: number, end: number, close: string, backslash: boolean): SqlToken => {
    let text = '';
    const stop = sql[end - 1] === close && end - 1 > at ? end - 1 : end;
    for (let j = at + 1; j < stop; j++) {
      if (backslash && sql[j] === '\\' && j + 1 < stop) j++;
      else if (sql[j] === close && sql[j + 1] === close) j++;
      text += sql[j];
    }
    return { kind: 'ident', text: text.toUpperCase(), depth };
  };
  // Inside a MySQL executable comment, /*! … */, whose content is code: the */ closing it is skipped.
  let executable = false;
  let i = 0;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(ch)) {
      i++;
    } else if (executable && ch === '*' && next === '/') {
      executable = false;
      i += 2;
    } else if (lex.executable && ch === '/' && next === '*' && (sql[i + 2] === '!' || (/[mM]/.test(sql[i + 2] ?? '') && sql[i + 3] === '!'))) {
      // MySQL runs what an executable comment holds (MariaDB's /*M! … */ too), after an optional version number.
      if (notes) notes.comments++;
      i += sql[i + 2] === '!' ? 3 : 4;
      while (i < n && /[0-9]/.test(sql[i])) i++;
      executable = true;
    } else if ((ch === '-' && next === '-' && (!lex.mysql || i + 2 >= n || /[\x00-\x20]/.test(sql[i + 2]))) || (lex.hashComments && ch === '#')) {
      // MySQL takes `--` for a comment only before a space, a control character or the end: `1--1` is arithmetic, and
      // after a no-break space the rest of the line runs.
      if (notes) notes.comments++;
      const end = lex.postgres || lex.returnEndsComments ? sql.slice(i).search(/[\r\n]/) : sql.slice(i).indexOf('\n');
      i = end < 0 ? n : i + end + 1;
    } else if (ch === '/' && next === '*') {
      if (notes) notes.comments++;
      let nested = 1;
      let j = i + 2;
      while (j < n && nested > 0) {
        if (sql[j] === '*' && sql[j + 1] === '/') {
          nested--;
          j += 2;
        } else if ((lex.postgres || lex.sqlServer) && sql[j] === '/' && sql[j + 1] === '*') {
          nested++;
          j += 2;
        } else j++;
      }
      if (nested > 0 && notes) notes.unterminated = true;
      i = j;
    } else if (ch === "'") {
      // PostgreSQL's E'…' takes backslash escapes, its other strings do not.
      const eString = lex.postgres && /[eE]/.test(sql[i - 1] ?? '') && !WORD_CHAR.test(sql[i - 2] ?? '');
      i = quoted(i, "'", lex.backslashEscapes || eString, true);
      out.push({ kind: 'string', text: '', depth });
    } else if (ch === '"') {
      // A string to MySQL (without ANSI_QUOTES), a name elsewhere: kept as a name, so a function it calls is seen either way.
      const end = quoted(i, '"', lex.backslashEscapes, true);
      const token = ident(i, end, '"', lex.backslashEscapes);
      if (lex.postgres && sql[i - 1] === '&' && /[uU]/.test(sql[i - 2] ?? '') && !WORD_CHAR.test(sql[i - 3] ?? '')) token.unicode = true;
      out.push(token);
      i = end;
    } else if (ch === '`' && lex.backticks) {
      const end = quoted(i, '`', false, true);
      out.push(ident(i, end, '`', false));
      i = end;
    } else if (ch === '[' && lex.brackets) {
      const end = quoted(i, ']', false, Boolean(lex.sqlServer));
      out.push(ident(i, end, ']', false));
      i = end;
    } else if (lex.sqlServer && /[0-9]/.test(ch)) {
      // `1e` and `0x` are whole numbers there, also with nothing after them.
      const end = numberEnd(sql, i);
      i = end + ((sql.slice(i, end) === '0' ? /^(?:[xX]|[eE][+-]?)/ : /^[eE][+-]?/).exec(sql.slice(end, end + 2))?.[0].length ?? 0);
      out.push({ kind: 'punct', text: '0', depth });
    } else if (ch === '$' && lex.postgres && !WORD_CHAR.test(sql[i - 1] ?? '') && dollarTagAt(sql, i) !== null) {
      const tag = dollarTagAt(sql, i)!;
      const end = sql.indexOf(tag, i + tag.length);
      if (end < 0 && notes) notes.unterminated = true;
      i = end < 0 ? n : end + tag.length;
      out.push({ kind: 'string', text: '', depth });
    } else if (WORD_START.test(ch) && !(lex.sqlServer && NO_LETTER.test(ch))) {
      let j = i + 1;
      while (j < n && WORD_CHAR.test(sql[j]) && !(lex.sqlServer && NO_LETTER.test(sql[j]))) j++;
      out.push({ kind: 'word', text: sql.slice(i, j).toUpperCase(), depth });
      i = j;
    } else if (/[0-9]/.test(ch)) {
      // `1INTO` is the number 1 and the word INTO.
      const start = i;
      i = numberEnd(sql, i);
      // MySQL gives up on `1.e` or `1.e-` and goes on right after it, as if nothing had been there: the second `-` of
      // `1.e-- x` starts no comment, and `SLEEP 1.e(5)` calls SLEEP. Not `t.1e`, where 1e is a name.
      const fraction = sql.slice(start, i).includes('.') || (sql[start - 1] === '.' && !/[\w$\u0080-￿`"]/.test(sql[start - 2] ?? ''));
      if (lex.mysql && fraction && /[eE]/.test(sql[i] ?? '')) {
        i += /[+-]/.test(sql[i + 1] ?? '') ? 2 : 1;
        if (sql[start - 1] === '.') out.pop();
      } else out.push({ kind: 'punct', text: '0', depth });
    } else {
      if (ch === ')') depth = Math.max(0, depth - 1);
      out.push({ kind: 'punct', text: ch, depth });
      if (ch === '(') depth++;
      i++;
    }
  }
  if (executable && notes) notes.unterminated = true;
  return out;
}

/** The tokens of each statement, cut at the semicolons outside strings and comments. */
export function tokenStatements(tokens: SqlToken[]): SqlToken[][] {
  const out: SqlToken[][] = [[]];
  for (const t of tokens) {
    if (t.kind === 'punct' && t.text === ';') out.push([]);
    else out[out.length - 1].push(t);
  }
  return out.filter((s) => s.length > 0);
}

/** Every statement of a script as each of `lexings` reads it: of the whole text, and of each piece the drivers send. */
export function readStatements(sql: string, lexings: readonly SqlLexing[] = LEXINGS): SqlToken[][] {
  const texts = new Set([sql, ...splitStatements(sql)]);
  return lexings.flatMap((lex) => [...texts].flatMap((text) => tokenStatements(tokenizeSql(text, lex))));
}

/** Whether a script has a `USE`, however it is written: the connection, which every tab shares, is on another database after it. */
export function switchesDatabase(sql: string, lexings: readonly SqlLexing[] = LEXINGS): boolean {
  return readStatements(sql, lexings).some((statement) => topLevel(statement)[0]?.text === 'USE');
}

function topLevel(tokens: SqlToken[]): SqlToken[] {
  return tokens.filter((t) => t.kind === 'word' && t.depth === 0);
}

function worse(a: SqlAction, b: SqlAction): SqlAction {
  return SQL_SEVERITY[b] > SQL_SEVERITY[a] ? b : a;
}

/** The most severe data change named anywhere in a statement (a data-modifying CTE, a MERGE branch, an upsert), or undefined. */
function nestedDml(tokens: SqlToken[]): SqlAction | undefined {
  let found: SqlAction | undefined;
  tokens.forEach((t, i) => {
    if (t.kind !== 'word' || !NESTED_DML.has(t.text)) return;
    // SELECT … FOR UPDATE and FOR NO KEY UPDATE lock rows; they change none (ON DUPLICATE KEY UPDATE does).
    if (t.text === 'UPDATE' && (tokens[i - 1]?.text === 'FOR' || (tokens[i - 1]?.text === 'KEY' && tokens[i - 2]?.text === 'NO'))) return;
    found = found ? worse(found, DML_ACTIONS[t.text]) : DML_ACTIONS[t.text];
  });
  return found;
}

/** Whether the tokens from `at` are the words `words`, in order. */
function wordsAt(tokens: SqlToken[], at: number, words: string[]): boolean {
  return words.every((w, k) => tokens[at + k]?.kind === 'word' && tokens[at + k].text === w);
}

/** A row lock a read takes at `at`: FOR UPDATE, FOR NO KEY UPDATE, FOR SHARE, FOR KEY SHARE, MySQL's LOCK IN SHARE MODE. */
function locksRows(tokens: SqlToken[], at: number): boolean {
  if (wordsAt(tokens, at, ['LOCK', 'IN', 'SHARE', 'MODE'])) return true;
  if (!wordsAt(tokens, at, ['FOR'])) return false;
  return wordsAt(tokens, at + 1, ['UPDATE']) || wordsAt(tokens, at + 1, ['SHARE']) || wordsAt(tokens, at + 1, ['NO', 'KEY', 'UPDATE']) || wordsAt(tokens, at + 1, ['KEY', 'SHARE']);
}

/**
 * Whether a read does more than read: calls a function of `WRITE_FUNCTIONS`, by its name as a word or a quoted
 * identifier, schema-qualified or not, in any case; holds a U&"…" identifier anywhere (its escapes, and a UESCAPE after
 * it, can spell any name); assigns with `:=` (anything but a PostgreSQL named argument `f(name := …)`, so a MySQL user
 * variable however spelled, `@a.b` and `@`x`` included); or locks rows, anywhere (a subquery too).
 */
function writesInRead(tokens: SqlToken[]): boolean {
  return tokens.some((t, i) => {
    const next = tokens[i + 1];
    if (t.unicode) return true;
    if (t.kind === 'punct' && t.text === ':' && next?.kind === 'punct' && next.text === '=') {
      const name = tokens[i - 1];
      const before = tokens[i - 2];
      return !(name?.kind === 'word' && before?.kind === 'punct' && (before.text === '(' || before.text === ','));
    }
    if (locksRows(tokens, i)) return true;
    if ((t.kind !== 'word' && t.kind !== 'ident') || next?.kind !== 'punct' || next.text !== '(') return false;
    return WRITE_FUNCTIONS.has(t.text) || (t.kind === 'ident' && WRITE_FUNCTIONS.has(t.text.slice(t.text.lastIndexOf('.') + 1).trim()));
  });
}

/**
 * The action of one statement's tokens. A read (whatever its verb) that calls a writing function, assigns a variable or
 * locks rows is `other`, and so is a CTE's change that also does. A plain EXPLAIN runs nothing, so what it explains
 * does not count; an EXPLAIN ANALYZE is judged by the statement it runs (`verbAction`).
 */
export function tokensAction(tokens: SqlToken[]): SqlAction {
  const action = verbAction(tokens);
  const verb = topLevel(tokens)[0]?.text;
  if (action === 'ddl' || action === 'other' || !verb || DML_ACTIONS[verb] || EXPLAIN_VERBS.has(verb)) return action;
  return writesInRead(tokens) ? worse(action, 'other') : action;
}

/** The action of one statement's tokens by its verb and the changes it names. */
function verbAction(tokens: SqlToken[]): SqlAction {
  const top = topLevel(tokens);
  const verb = top[0]?.text;
  if (!verb) return 'other';
  if (DDL_VERBS.has(verb)) return 'ddl';
  const dml = DML_ACTIONS[verb];
  if (dml) return worse(dml, nestedDml(tokens) ?? dml);
  if (verb === 'PRAGMA') {
    // `PRAGMA x` reads, `PRAGMA x = y` and `PRAGMA x(y)` write, and so do a few that take nothing. A pragma named
    // by a string ('optimize') could be any of them.
    if (tokens.some((t) => t.kind === 'string' || (t.kind !== 'punct' && WRITING_PRAGMAS.has(t.text)))) return 'other';
    return tokens.some((t) => t.kind === 'punct' && (t.text === '=' || t.text === '(')) ? 'other' : 'select';
  }
  if (EXPLAIN_VERBS.has(verb)) {
    // EXPLAIN ANALYZE (also EXPLAIN (ANALYZE) and ANALYSE) runs the statement; a plain EXPLAIN does not. To MySQL
    // DESCRIBE and DESC are the same verb, and `EXPLAIN … INTO @v` sets a variable.
    if (!tokens.some((t) => t.kind === 'word' && (t.text === 'ANALYZE' || t.text === 'ANALYSE'))) {
      return tokens.some((t) => t.kind === 'word' && t.depth === 0 && t.text === 'INTO') ? 'other' : 'select';
    }
    const start = tokens.findIndex((t, i) => i > 0 && t.kind === 'word' && t.depth === 0 && EXPLAINED_STARTS.has(t.text));
    return start < 0 ? 'other' : tokensAction(tokens.slice(start));
  }
  if (verb === 'SELECT' || verb === 'WITH' || verb === 'VALUES' || verb === 'TABLE') {
    let action: SqlAction = 'select';
    const changed = nestedDml(tokens);
    if (changed) action = changed;
    else {
      // SELECT … INTO OUTFILE / DUMPFILE / @var writes a file or a variable; SELECT … INTO t creates a table.
      const into = tokens.findIndex((t) => t.kind === 'word' && t.text === 'INTO');
      if (into >= 0) {
        const target = tokens[into + 1];
        action = (target?.kind === 'word' && (target.text === 'OUTFILE' || target.text === 'DUMPFILE')) || (target?.kind === 'punct' && target.text === '@') ? 'other' : 'ddl';
      }
    }
    return action;
  }
  return READ_VERBS.has(verb) ? 'select' : 'other';
}

/**
 * The action of one statement. A read is `select`, whatever its verb; `WITH`, `MERGE` and `EXPLAIN ANALYZE` take the
 * most severe change they make. Read as each engine would read it (see `SqlLexing`); the most severe reading counts.
 */
export function statementAction(statement: string): SqlAction {
  return scriptAction(statement);
}

/**
 * The action of a script: its most severe statement's (`ddl` beats `other` beats `delete`, and so on); `select` when
 * empty. Read with each of `lexings` (every engine's unless given one engine's); the most severe reading counts.
 */
export function scriptAction(sql: string, lexings: readonly SqlLexing[] = LEXINGS): SqlAction {
  // The whole text, as a server given all of it reads it, and each piece the drivers send, as the server reads that.
  const pieces = splitStatements(sql);
  const texts = pieces.length === 1 && pieces[0] === sql.trim() ? pieces : [sql, ...pieces];
  let worst: SqlAction = 'select';
  for (const lex of lexings) {
    for (const text of texts) {
      for (const statement of tokenStatements(tokenizeSql(text, lex))) worst = worse(worst, tokensAction(statement));
    }
  }
  return worst;
}

// ---------- SQL Server, through Metabase ----------

/**
 * Words that start a statement on SQL Server, which needs no `;` before one: `SELECT 1 DROP TABLE t` is two. A word after
 * the second is one only when that follows it.
 */
const SQL_SERVER_STATEMENT_WORDS = new Map<string, readonly string[] | null>([
  ...['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'DENY', 'EXEC', 'EXECUTE', 'USE', 'SET', 'DECLARE', 'BACKUP', 'RESTORE', 'KILL', 'SHUTDOWN', 'DBCC', 'RECONFIGURE', 'WAITFOR'].map((w) => [w, null] as const),
  ...['WHILE', 'CHECKPOINT', 'REVERT', 'SETUSER', 'WRITETEXT', 'UPDATETEXT', 'BEGIN', 'COMMIT', 'ROLLBACK', 'RECEIVE', 'RAISERROR', 'THROW', 'GOTO', 'DEALLOCATE'].map((w) => [w, null] as const),
  ['DISABLE', ['TRIGGER']], ['ENABLE', ['TRIGGER']], ['SAVE', ['TRAN', 'TRANSACTION']], ['SEND', ['ON']], ['MOVE', ['CONVERSATION']], ['GET', ['CONVERSATION']], ['END', ['CONVERSATION']],
  ['ADD', ['SIGNATURE', 'COUNTER', 'SENSITIVITY']], ['OPEN', ['SYMMETRIC', 'MASTER']], ['CLOSE', ['SYMMETRIC', 'MASTER', 'ALL']], ['BULK', ['INSERT']],
]);

/** Words that go on with an expression, so the one before is a name: `where commit is null`. No statement starts with one or ends before one. */
const AFTER_NAME = new Set(['FROM', 'WHERE', 'IS', 'IN', 'AND', 'OR', 'ASC', 'DESC', 'LIKE', 'BETWEEN']);

/** The first word of a statement's tokens that starts another one on SQL Server, or null. No statement starts inside parentheses there. */
export function sqlServerStatementWord(tokens: SqlToken[]): string | null {
  const isPunct = (at: number, text: string) => tokens[at]?.kind === 'punct' && tokens[at].text === text;
  const found = tokens.find((t, i) => {
    const next = tokens[i + 1];
    const follows = t.kind === 'word' && t.depth === 0 ? SQL_SERVER_STATEMENT_WORDS.get(t.text) : undefined;
    if (follows === undefined || (follows && !follows.includes(next?.text))) return false;
    // A name: t.set, a AS set, set = 1, set, b, set IS NULL. And MySQL's TRUNCATE(x, 2).
    if (isPunct(i - 1, '.') || (tokens[i - 1]?.kind === 'word' && tokens[i - 1].text === 'AS')) return false;
    if (t.text === 'USE' && next?.kind === 'word' && ['INDEX', 'KEY'].includes(next.text)) return false; // MySQL's hint; SQL Server reserves both words.
    if (next?.kind === 'word' && AFTER_NAME.has(next.text)) return false;
    return !['=', '<', '>', '!', ',', ':', '+', '/', '%', '|'].some((c) => isPunct(i + 1, c)) && !(t.text === 'TRUNCATE' && isPunct(i + 1, '('));
  });
  return found?.text ?? null;
}

// ---------- the table browser's filter ----------

export interface TableFilterOptions {
  /**
   * Every lexing the server of the kind may read with must accept the filter (for an agent's), not only its default one
   * (`DEFAULT_LEXING`, for the user's, so a PostgreSQL `'a\'` or a MySQL `'it\'s'` works).
   */
  strict?: boolean;
}

/**
 * Why `where` is not one balanced expression as the server of `kind` reads it, or null when it is: a statement
 * separator, a comment (which could swallow the closing parenthesis, ORDER BY and LIMIT after it), an unclosed string,
 * quoted name or comment, a parenthesis closed that it did not open or one left open, or a NUL character. Read with the
 * server's default lexing, or with each of its lexings when `strict`. A stacked statement never runs either way: the
 * drivers send a table read as one statement.
 */
export function tableFilterProblem(kind: SqlKind, where: string, options: TableFilterOptions = {}): string | null {
  if (where.includes('\0')) return 'holds a NUL character';
  for (const lex of options.strict ? ENGINE_LEXINGS[kind] : [DEFAULT_LEXING[kind]]) {
    const notes: SqlTokenNotes = { comments: 0, unterminated: false };
    const tokens = tokenizeSql(where, lex, notes);
    if (notes.unterminated) return 'has a string, quoted name or comment that is not closed';
    if (notes.comments) return 'has a comment';
    let depth = 0;
    for (const t of tokens) {
      if (t.kind !== 'punct') continue;
      if (t.text === ';') return 'has a ; (a filter is one condition, not statements)';
      if (t.text === '(') depth++;
      if (t.text === ')' && --depth < 0) return 'closes a parenthesis it did not open';
    }
    if (depth !== 0) return 'leaves a parenthesis open';
  }
  return null;
}

/**
 * The WHERE clause of a table read: ` WHERE (<where>)`, or '' without a filter. A filter that is not one balanced
 * expression (`tableFilterProblem`) is INVALID_INPUT, for every caller, so nothing it holds can end the parenthesis,
 * comment out what follows or start another statement.
 */
export function tableFilterClause(kind: SqlKind, where: string | null | undefined, options: TableFilterOptions = {}): string {
  const text = where?.trim();
  if (!text) return '';
  const problem = tableFilterProblem(kind, text, options);
  if (problem) throw new QuiverError('INVALID_INPUT', `The filter ${problem}. Give one condition, as written after WHERE.`, { reason: 'filter-invalid' });
  return ` WHERE (${text})`;
}

/**
 * Whether a table filter only reads, as an agent may give one: `SELECT 1 FROM t WHERE (<where>)` is exactly one
 * statement in every lexing of the server of `kind` (of every engine, without one) and its action there is `select`
 * (no write, no writing function, no `@v :=`, no row lock).
 */
export function tableFilterIsRead(where: string, kind?: SqlKind): boolean {
  const lexings = kind ? ENGINE_LEXINGS[kind] : LEXINGS;
  const sql = `SELECT 1 FROM t WHERE (${where.trim()})`;
  // As a whole: the drivers send a table read as it is, never cut by `splitStatements`.
  return lexings.every((lex) => {
    const statements = tokenStatements(tokenizeSql(sql, lex));
    return statements.length === 1 && tokensAction(statements[0]) === 'select';
  });
}

/**
 * Throws INVALID_INPUT unless `sql` is exactly one statement as the server of `kind` reads it. For a statement Quiver
 * composes: SQLite's `prepare` would compile the first and drop the rest without a word.
 */
export function assertOneStatement(kind: SqlKind, sql: string): void {
  // By the server's default reading, like the filter's own check: a string the other reading ends early is not a
  // second statement (the drivers cannot run one anyway, and an agent's filter is read every way before this).
  if (tokenStatements(tokenizeSql(sql, DEFAULT_LEXING[kind])).length !== 1) {
    throw new QuiverError('INVALID_INPUT', 'This would run more than one statement; nothing was run', { reason: 'not-one-statement' });
  }
}

// ---------- SQLite statements that reach other files ----------

/** A SQLite statement that reaches files other than the connection's (`sqliteFileStatement`). */
export type SqliteFileStatement = 'attach' | 'vacuum-into' | 'temp-store-directory';

/**
 * The first kind of statement in a script that makes SQLite open another file or folder: `ATTACH` (also under EXPLAIN),
 * `VACUUM … INTO`, or `PRAGMA temp_store_directory` (or `data_store_directory`: a process-wide folder, at any path), as
 * any engine reads the script; null when there is none.
 */
export function sqliteFileStatement(sql: string): SqliteFileStatement | null {
  const texts = [sql, ...splitStatements(sql)];
  for (const lex of LEXINGS) {
    for (const text of texts) {
      for (const statement of tokenStatements(tokenizeSql(text, lex))) {
        const words = topLevel(statement).map((t) => t.text);
        let at = 0;
        while (words[at] === 'EXPLAIN' || words[at] === 'QUERY' || words[at] === 'PLAN') at++;
        if (words[at] === 'ATTACH') return 'attach';
        if (words[at] === 'VACUUM' && statement.some((t) => t.kind === 'word' && t.text === 'INTO')) return 'vacuum-into';
        // SQLite also takes the pragma's name as a string ('temp_store_directory'), whose text is not kept: any
        // pragma named so counts.
        const named = (t: SqlToken) => (t.kind === 'word' || t.kind === 'ident') && (t.text === 'TEMP_STORE_DIRECTORY' || t.text === 'DATA_STORE_DIRECTORY');
        const pragmaAt = statement.findIndex((t) => t.kind === 'word' && t.text === 'PRAGMA');
        if (words[at] === 'PRAGMA' && (statement.some(named) || statement.slice(pragmaAt + 1, pragmaAt + 4).some((t, i, rest) => t.kind === 'string' && rest.slice(0, i).every((b) => b.kind !== 'punct' || b.text === '.')))) return 'temp-store-directory';
      }
    }
  }
  return null;
}

/** What a batch of table edits does (`db.table.apply#delete`): the one kind they all have, or `mixed`. */
export type TableEditsAction = 'insert' | 'update' | 'delete' | 'mixed';

export const TABLE_EDITS_ACTIONS: readonly TableEditsAction[] = ['insert', 'update', 'delete', 'mixed'];

export function tableEditsAction(edits: readonly { kind: 'insert' | 'update' | 'delete' }[]): TableEditsAction {
  const kinds = new Set(edits.map((e) => e.kind));
  return kinds.size === 1 ? [...kinds][0] : 'mixed';
}

// ---------- Redis ----------

const REDIS_READ_COMMANDS = new Set([
  'GET', 'MGET', 'GETRANGE', 'STRLEN', 'GETBIT', 'BITCOUNT', 'BITPOS',
  'HGET', 'HMGET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HEXISTS', 'HSCAN', 'HSTRLEN', 'HRANDFIELD',
  'LLEN', 'LRANGE', 'LINDEX', 'LPOS',
  'SCARD', 'SMEMBERS', 'SISMEMBER', 'SMISMEMBER', 'SSCAN', 'SRANDMEMBER', 'SINTER', 'SUNION', 'SDIFF', 'SINTERCARD',
  'ZCARD', 'ZRANGE', 'ZREVRANGE', 'ZRANGEBYSCORE', 'ZREVRANGEBYSCORE', 'ZRANGEBYLEX', 'ZSCORE', 'ZMSCORE', 'ZRANK', 'ZREVRANK', 'ZSCAN', 'ZCOUNT', 'ZLEXCOUNT', 'ZRANDMEMBER',
  'XLEN', 'XRANGE', 'XREVRANGE', 'XINFO', 'XPENDING',
  'TYPE', 'TTL', 'PTTL', 'EXISTS', 'KEYS', 'SCAN', 'DBSIZE', 'RANDOMKEY', 'OBJECT', 'MEMORY', 'DUMP', 'TOUCH',
  'INFO', 'PING', 'ECHO', 'TIME', 'LASTSAVE', 'DEBUG', 'COMMAND', 'HELLO', 'SELECT', 'CLIENT', 'LOLWUT',
  'PFCOUNT', 'GEOPOS', 'GEODIST', 'GEOHASH', 'GEOSEARCH', 'GEORADIUS_RO', 'GEORADIUSBYMEMBER_RO',
  'JSON.GET', 'JSON.MGET', 'JSON.TYPE', 'JSON.STRLEN', 'JSON.ARRLEN', 'JSON.OBJKEYS', 'JSON.OBJLEN',
  'FT.SEARCH', 'FT.INFO', 'FT._LIST', 'TS.GET', 'TS.RANGE', 'TS.INFO',
]);

/** The commands `redisCommandIsReadOnly` lets through (some only with a subcommand of `REDIS_READ_SUBCOMMANDS`). */
export const REDIS_READ_COMMAND_NAMES: ReadonlySet<string> = REDIS_READ_COMMANDS;

/**
 * The subcommands that only read, for the read commands that also have subcommands acting on the server: any other
 * subcommand (CLIENT KILL or UNBLOCK, DEBUG RELOAD, LOADAOF or PANIC, MEMORY PURGE, one added in a later Redis) writes.
 */
const REDIS_READ_SUBCOMMANDS: Record<string, Set<string>> = {
  CLIENT: new Set(['LIST', 'INFO', 'GETNAME', 'ID', 'GETREDIR', 'TRACKINGINFO', 'HELP']),
  MEMORY: new Set(['USAGE', 'STATS', 'DOCTOR', 'MALLOC-STATS', 'HELP']),
  DEBUG: new Set(['OBJECT', 'DIGEST', 'DIGEST-VALUE', 'HTSTATS', 'HTSTATS-KEY', 'SDSLEN', 'LISTPACK', 'QUICKLIST', 'HELP']),
};

/** Parse a console-style command line (one command per line, shell quoting) into argv lists. */
export function parseRedisCommands(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => tokenizeShell(line))
    .filter((argv) => argv.length > 0);
}

export function redisCommandIsReadOnly(argv: string[]): boolean {
  const cmd = (argv[0] ?? '').toUpperCase();
  if (!REDIS_READ_COMMANDS.has(cmd)) return false;
  const reads = REDIS_READ_SUBCOMMANDS[cmd];
  return !reads || reads.has((argv[1] ?? '').toUpperCase());
}

export function redisScriptIsReadOnly(text: string): boolean {
  return parseRedisCommands(text).every(redisCommandIsReadOnly);
}

/** What a Redis command does, as an agent rule names it (`db.redis.command#admin`). */
export type RedisAction = 'read' | 'write' | 'admin';

export const REDIS_ACTIONS: readonly RedisAction[] = ['read', 'write', 'admin'];

export const REDIS_ACTION_DESCRIPTIONS: Record<RedisAction, string> = {
  read: 'Read-only commands: GET, HGETALL, SCAN, TTL, INFO…',
  write: 'Commands that change keys: SET, DEL, EXPIRE, HSET, LPUSH…',
  admin: 'Server-wide commands and scripts: FLUSHALL, FLUSHDB, CONFIG, SHUTDOWN, SAVE, ACL, SCRIPT, EVAL, FCALL, MODULE, REPLICAOF, CLIENT KILL…',
};

/** Commands that act on the whole server or every key, rather than on named keys. */
const REDIS_ADMIN_COMMANDS = new Set([
  'FLUSHALL', 'FLUSHDB', 'CONFIG', 'SHUTDOWN', 'SAVE', 'BGSAVE', 'BGREWRITEAOF', 'ACL', 'MODULE', 'SCRIPT', 'FUNCTION',
  'SLAVEOF', 'REPLICAOF', 'FAILOVER', 'CLUSTER', 'SWAPDB', 'MIGRATE', 'MONITOR', 'SYNC', 'PSYNC', 'SLOWLOG', 'LATENCY', 'RESET',
  // A script can call any command, FLUSHALL included.
  'EVAL', 'EVALSHA', 'EVAL_RO', 'EVALSHA_RO', 'FCALL', 'FCALL_RO',
]);

/** The action of one Redis command: `read` exactly when `redisCommandIsReadOnly`, else `admin` or `write`. */
export function redisCommandAction(argv: string[]): RedisAction {
  if (redisCommandIsReadOnly(argv)) return 'read';
  const cmd = (argv[0] ?? '').toUpperCase();
  // A read command made a write by its subcommand (CLIENT KILL, DEBUG RELOAD, MEMORY PURGE) acts on the server.
  if (REDIS_ADMIN_COMMANDS.has(cmd) || REDIS_READ_SUBCOMMANDS[cmd]) return 'admin';
  return 'write';
}

/** The action of several commands: `admin` beats `write` beats `read`. */
export function redisCommandsAction(commands: string[][]): RedisAction {
  const actions = new Set(commands.map(redisCommandAction));
  return actions.has('admin') ? 'admin' : actions.has('write') ? 'write' : 'read';
}

/** True for a statement that returns rows and can be wrapped as a subquery: SELECT, VALUES, or a CTE ending in one. */
export function isSelectLike(statement: string): boolean {
  const { verb, readOnly } = classifyStatement(statement);
  return readOnly && (verb === 'SELECT' || verb === 'VALUES');
}

/** `statement` as a page: wrapped as a subquery with LIMIT and OFFSET, for "load the next rows". */
export function wrapForPage(statement: string, limit: number, offset: number): string {
  const inner = stripComments(statement).trim().replace(/;+\s*$/, '');
  return `SELECT * FROM (${inner}) AS q LIMIT ${Math.max(1, Math.floor(limit))} OFFSET ${Math.max(0, Math.floor(offset))}`;
}

// ---------- identifiers and literals ----------

export function quoteIdentifier(kind: SqlKind, name: string): string {
  if (kind === 'mysql') return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

export function qualifiedName(kind: SqlKind, table: string, database?: string | null): string {
  const t = quoteIdentifier(kind, table);
  return database ? `${quoteIdentifier(kind, database)}.${t}` : t;
}

/** A value as a SQL literal of the dialect. Binary previews (`{ $bytes, hex }`) become `X'…'` when complete, else NULL. */
export function sqlLiteral(kind: SqlKind, value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return kind === 'sqlite' ? (value ? '1' : '0') : value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return quoteString(kind, value.toISOString());
  if (typeof value === 'string') return quoteString(kind, value);
  if (typeof value === 'object' && '$bytes' in value) {
    const bytes = value as { $bytes: number; hex: string };
    return bytes.hex.length === bytes.$bytes * 2 ? `X'${bytes.hex}'` : 'NULL';
  }
  return quoteString(kind, JSON.stringify(value));
}

function quoteString(kind: SqlKind, text: string): string {
  const doubled = text.replace(/'/g, "''");
  return `'${kind === 'mysql' ? doubled.replace(/\\/g, '\\\\') : doubled}'`;
}

/** `name = value`, or `name IS NULL`, for a WHERE clause. */
function keyCondition(kind: SqlKind, key: Record<string, unknown>): string {
  const names = Object.keys(key);
  if (!names.length) throw new QuiverError('INVALID_INPUT', 'A row edit needs a key: the table has no primary key');
  return names.map((name) => (key[name] === null || key[name] === undefined ? `${quoteIdentifier(kind, name)} IS NULL` : `${quoteIdentifier(kind, name)} = ${sqlLiteral(kind, key[name])}`)).join(' AND ');
}

/**
 * The statements that apply a set of row edits to a table, one per edit, in order. An update with
 * nothing changed produces no statement. The host runs them inside a transaction (`db.table.apply`).
 */
export function buildTableEdits(kind: SqlKind, table: string, database: string | null | undefined, edits: DbTableEdit[]): string[] {
  const target = qualifiedName(kind, table, database);
  const statements: string[] = [];
  for (const edit of edits) {
    switch (edit.kind) {
      case 'insert': {
        const names = Object.keys(edit.values);
        if (!names.length) {
          statements.push(kind === 'mysql' ? `INSERT INTO ${target} () VALUES ()` : `INSERT INTO ${target} DEFAULT VALUES`);
        } else {
          statements.push(`INSERT INTO ${target} (${names.map((n) => quoteIdentifier(kind, n)).join(', ')}) VALUES (${names.map((n) => sqlLiteral(kind, edit.values[n])).join(', ')})`);
        }
        break;
      }
      case 'update': {
        const names = Object.keys(edit.values);
        if (!names.length) break;
        statements.push(`UPDATE ${target} SET ${names.map((n) => `${quoteIdentifier(kind, n)} = ${sqlLiteral(kind, edit.values[n])}`).join(', ')} WHERE ${keyCondition(kind, edit.key)}`);
        break;
      }
      case 'delete':
        statements.push(`DELETE FROM ${target} WHERE ${keyCondition(kind, edit.key)}`);
        break;
    }
  }
  return statements;
}

/**
 * What a value typed into a grid cell means for the column: numbers for numeric columns when the
 * text is one, booleans for boolean columns, text otherwise. The grid sets NULL explicitly.
 */
export function coerceCellInput(text: string, columnType: string | null | undefined): unknown {
  const type = (columnType ?? '').toLowerCase();
  if (/\b(int|integer|smallint|bigint|tinyint|mediumint|serial|decimal|numeric|real|double|float|number|money)\b/.test(type) && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(text.trim())) {
    const n = Number(text.trim());
    // Keep digits beyond what a double holds as text: the literal is written as-is either way.
    return Number.isSafeInteger(n) || !/^-?\d+$/.test(text.trim()) ? n : text.trim();
  }
  if (/\b(bool|boolean)\b/.test(type)) {
    const t = text.trim().toLowerCase();
    if (t === 'true' || t === '1' || t === 't' || t === 'yes') return true;
    if (t === 'false' || t === '0' || t === 'f' || t === 'no') return false;
  }
  return text;
}
