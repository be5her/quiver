import type { DbKind, SqlKind } from './models/db';
import {
  ENGINE_LEXINGS,
  LEXINGS,
  SQL_SERVER_LEXING,
  parseRedisCommands,
  readStatements,
  redisScriptIsReadOnly,
  scriptAction,
  sqliteFileStatement,
  switchesDatabase,
  tableFilterClause,
  tableFilterIsRead,
  type SqlToken,
} from './sql';
import { REORDERING } from './deep-link';
import { toErrorPayload } from './errors';
import { redactUrl } from './redact';
import { findVariableSpans } from './variables';

const WRITES = 'can change data, and a link may only read';
// They would be filled in from this machine's environments, secrets included, into a text someone else wrote.
const VARIABLES = 'holds {{variables}}, which a link cannot carry: write the values out';

/**
 * Functions that write, reach another server or open files, of engines and extensions the rules for agents do not know:
 * SQL Server, DuckDB, ClickHouse, Trino and BigQuery (through Metabase), pg_cron, pg_net, http and aws_s3 of PostgreSQL.
 */
const REACHING_FUNCTIONS = new Set([
  'OPENROWSET', 'OPENDATASOURCE', 'OPENQUERY', 'EXTERNAL_QUERY', 'QUERY',
  'READ_TEXT', 'READ_BLOB', 'READ_CSV', 'READ_CSV_AUTO', 'READ_JSON', 'READ_JSON_AUTO', 'READ_NDJSON', 'READ_NDJSON_AUTO', 'READ_PARQUET', 'PARQUET_SCAN',
  'SQLITE_SCAN', 'SQLITE_QUERY', 'POSTGRES_SCAN', 'POSTGRES_QUERY', 'POSTGRES_EXECUTE', 'MYSQL_SCAN', 'MYSQL_QUERY', 'MYSQL_EXECUTE',
  'URL', 'FILE', 'S3', 'HDFS', 'REMOTE', 'REMOTESECURE', 'EXECUTABLE', 'JDBC', 'ODBC',
  'SCHEDULE', 'SCHEDULE_IN_DATABASE', 'UNSCHEDULE', 'ALTER_JOB', 'QUERY_EXPORT_TO_S3', 'TABLE_IMPORT_FROM_S3', 'INVOKE',
  'HTTP', 'HTTP_GET', 'HTTP_POST', 'HTTP_PUT', 'HTTP_PATCH', 'HTTP_DELETE', 'HTTP_HEAD',
]);

/** Words that start a statement on SQL Server, which needs no `;` before one: `SELECT 1 DROP TABLE t` is two. */
const STATEMENT_WORDS = new Set([
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'DENY', 'EXEC', 'EXECUTE', 'USE', 'SET', 'DECLARE', 'BACKUP', 'RESTORE',
  'KILL', 'SHUTDOWN', 'DBCC', 'RECONFIGURE', 'WAITFOR', 'WHILE', 'CHECKPOINT', 'REVERT', 'SETUSER', 'WRITETEXT', 'UPDATETEXT',
]);

const isCall = (tokens: SqlToken[], at: number) => tokens[at].kind !== 'string' && tokens[at].kind !== 'punct' && tokens[at + 1]?.kind === 'punct' && tokens[at + 1].text === '(';

/** The second statement SQL Server would read where other engines read one, by its first word; null when there is none. */
function hiddenStatement(text: string): string | null {
  const statements = readStatements(text, [SQL_SERVER_LEXING]);
  // Names in backticks are MySQL's or BigQuery's: SQL Server refuses the whole text.
  if (statements.some((tokens) => tokens.some((t) => t.kind === 'punct' && t.text === '`'))) return null;
  return statements.map(secondStatement).find(Boolean) ?? null;
}

function secondStatement(tokens: SqlToken[]): string | null {
  const first = tokens.findIndex((t) => t.kind === 'word');
  const found = tokens.find((t, i) => {
    if (i <= first || t.kind !== 'word' || !STATEMENT_WORDS.has(t.text)) return false;
    const before = tokens[i - 1]?.text;
    const next = tokens[i + 1]?.text;
    // A column (`t.set`), SHOW CREATE TABLE, CHARACTER SET, MySQL's TRUNCATE(x, 2) and USE INDEX (…).
    return !(before === '.' || (t.text === 'CREATE' && before === 'SHOW') || (t.text === 'SET' && before === 'CHARACTER') || (t.text === 'TRUNCATE' && next === '(') || (t.text === 'USE' && (next === 'INDEX' || next === 'KEY')));
  });
  return found?.text ?? null;
}

/** What a statement reaches or advances although it reads: a function of `REACHING_FUNCTIONS`, Oracle's packages, a sequence. */
function reaches(tokens: SqlToken[]): string | null {
  const at = tokens.findIndex((t, i) => {
    if (t.kind === 'word' && t.text === 'NEXT' && tokens[i + 1]?.text === 'VALUE' && tokens[i + 2]?.text === 'FOR') return true;
    if (t.kind === 'word' && t.text === 'NEXTVAL' && tokens[i - 1]?.text === '.') return true;
    if ((t.kind === 'word' || t.kind === 'ident') && /^(DBMS|UTL)_/.test(t.text) && tokens[i + 1]?.text === '.') return true;
    return isCall(tokens, i) && REACHING_FUNCTIONS.has(t.text);
  });
  return at < 0 ? null : tokens[at].text;
}

/**
 * What a `quiver://` link may bring to a database: SQL, Redis commands and table filters that only read, by the rules
 * agents get and a few more. The user still has to load or run it; these keep a link from putting a write one click
 * away. A function the database defines itself can do anything, and a query may call one: the user sees it and runs it.
 *
 * Each answers with what is wrong, as the end of a sentence that starts with "it", or null. `any` is for a server whose
 * engine is not known (Metabase's): it has to be a read to every one.
 */
export function linkQueryProblem(kind: DbKind | 'any', text: string): string | null {
  if (!text.trim()) return 'holds no query';
  if (findVariableSpans(text).length) return VARIABLES;
  if (kind === 'redis') {
    if (!redisScriptIsReadOnly(text)) return WRITES;
    // Every tab of the connection shares it: they would all read and write there, or as someone else.
    const session = parseRedisCommands(text).find(([command]) => /^(SELECT|HELLO)$/i.test(command));
    return session ? `changes the connection for every tab (${session[0].toUpperCase()}), and a link may only read` : null;
  }
  const lexings = kind === 'any' ? [...LEXINGS, SQL_SERVER_LEXING] : LEXINGS;
  if (scriptAction(text, lexings) !== 'select') return WRITES;
  if ((kind === 'sqlite' || kind === 'any') && sqliteFileStatement(text)) return WRITES;
  if (switchesDatabase(text, lexings)) return 'changes the database of the connection for every tab (USE), and a link may only read';
  const statements = readStatements(text, lexings);
  const hidden = kind === 'any' ? hiddenStatement(text) : null;
  if (hidden) return `has the word ${hidden}, which starts a statement of its own on some databases. Quote it if it is a name`;
  const reached = statements.map(reaches).find(Boolean);
  return reached ? `uses ${reached}, which does more than read` : null;
}

/** Words that come before a parenthesis without being called. */
const NOT_CALLED = new Set([
  'AND', 'OR', 'NOT', 'XOR', 'IN', 'IS', 'LIKE', 'ILIKE', 'RLIKE', 'REGEXP', 'GLOB', 'SIMILAR', 'TO', 'BETWEEN', 'ESCAPE', 'DIV', 'MOD', 'ANY', 'ALL', 'SOME', 'EXISTS', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'SELECT', 'DISTINCT', 'FROM', 'JOIN', 'ON', 'USING', 'WHERE', 'HAVING', 'BY', 'LIMIT', 'OFFSET', 'UNION', 'INTERSECT', 'EXCEPT', 'AS', 'OVER', 'FILTER', 'GROUP',
  'VALUES', 'ROW', 'ARRAY', 'LATERAL', 'COLLATE', 'MATCH', 'AGAINST', 'MEMBER', 'OF', 'INTERVAL', 'BINARY', 'NULL', 'TRUE', 'FALSE', 'AT', 'ZONE',
]);

/** The usual functions of MySQL, PostgreSQL and SQLite that only work something out, and the types that take a size. */
const KNOWN_FUNCTIONS = new Set(
  `abs acos age array_agg array_length array_position array_remove array_to_string ascii asin atan atan2 avg bin bit bit_and bit_count bit_length bit_or bool_and bool_or btrim cardinality
  cast ceil ceiling char char_length character character_length charindex chr coalesce concat concat_ws conv convert convert_tz cos cot count crc32 curdate current_date current_time
  current_timestamp curtime date date_add date_bin date_format date_part date_sub date_trunc datediff datetime day dayname dayofmonth dayofweek dayofyear decimal decode degrees double elt
  encode every exp extract field find_in_set float floor format from_base64 from_days from_unixtime generate_series glob greatest group_concat hex hour if ifnull iif inet_aton inet_ntoa inet6_aton
  inet6_ntoa initcap instr isfinite isnull json json_array json_array_elements json_array_elements_text json_array_length json_build_object json_contains json_contains_path json_depth json_each
  json_extract json_extract_path json_extract_path_text json_keys json_length json_object json_overlaps json_quote json_search json_tree json_type json_typeof json_unquote json_valid json_value
  jsonb jsonb_array_elements jsonb_array_elements_text jsonb_array_length jsonb_build_object jsonb_each jsonb_each_text jsonb_exists jsonb_extract_path jsonb_extract_path_text jsonb_object_keys
  jsonb_path_exists jsonb_path_match jsonb_path_query jsonb_typeof julianday last_day lcase least left length like ln locate log log10 log2 lower lpad ltrim make_date make_interval make_time
  make_timestamp makedate maketime max md5 microsecond mid min minute mod month monthname now nullif num_nonnulls num_nulls numeric nvarchar oct octet_length ord overlay period_add period_diff pi
  position pow power quarter quote quote_ident quote_literal radians random regexp_count regexp_instr regexp_like regexp_match regexp_matches regexp_replace regexp_split_to_array regexp_substr
  repeat replace reverse right round rpad rtrim sec_to_time second sha1 sha2 sha256 sign similarity sin soundex space split_part sqrt starts_with stddev str_to_date strcmp strftime string_agg
  string_to_array strpos substr substring substring_index subtime sum sysdate tan time time_format time_to_sec timediff timestamp timestampadd timestampdiff timestamptz to_base64 to_char to_date
  to_days to_hex to_json to_jsonb to_number to_seconds to_timestamp to_tsquery to_tsvector plainto_tsquery phraseto_tsquery websearch_to_tsquery total translate trim trunc truncate typeof ucase
  unhex unicode unixepoch unnest upper utc_date utc_time utc_timestamp uuid_to_bin bin_to_uuid varbinary varchar variance week weekday weekofyear word_similarity year yearweek`
    .split(/\s+/)
    .map((name) => name.toUpperCase()),
);

/** The first function a filter calls that is not a usual one, or null. */
function unknownCall(tokens: SqlToken[]): string | null {
  const at = tokens.findIndex((t, i) => {
    if (!isCall(tokens, i) || (t.kind === 'word' && NOT_CALLED.has(t.text))) return false;
    const schema = tokens[i - 1]?.text === '.' ? tokens[i - 2]?.text : 'PG_CATALOG';
    // A quoted name keeps its case, so `"Lower"` is not the function everyone knows.
    return t.kind === 'ident' || schema !== 'PG_CATALOG' || !KNOWN_FUNCTIONS.has(t.text);
  });
  return at < 0 ? null : tokens[at].text.toLowerCase();
}

/** A table's filter runs as soon as the tab loads, so unlike a query it may only call functions known to just read. */
export function linkFilterProblem(kind: SqlKind, where: string): string | null {
  if (findVariableSpans(where).length) return VARIABLES;
  if (!tableFilterIsRead(where, kind)) return WRITES;
  try {
    tableFilterClause(kind, where, { strict: true });
  } catch (err) {
    return `is not one condition. ${toErrorPayload(err).message}`;
  }
  const statements = readStatements(where, ENGINE_LEXINGS[kind]);
  const called = statements.map(unknownCall).find(Boolean);
  if (called) return `calls ${called}(), and a link's filter may only call the usual functions that read`;
  const reached = statements.map(reaches).find(Boolean);
  return reached ? `uses ${reached}, which does more than read` : null;
}

/** The methods of the requests a link may fill in: those that only read. */
export const LINK_METHODS = ['GET', 'HEAD'] as const;

/** Whether a link may fill in the address of a request that is not saved anywhere. */
export function linkUrlProblem(text: string): string | null {
  if (findVariableSpans(text).length) return VARIABLES;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return 'is not a whole address, such as https://example.com/items';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'is not an http or https address';
  // Signing in with a provider puts the token behind the #.
  const fragment = `https://localhost/?${url.hash.slice(1).replace(/^[^?]*\?/, '')}`;
  if (redactUrl(text) !== text || redactUrl(fragment) !== fragment) return 'holds what looks like a password or a key, which does not belong in a link';
  // `https://github.com:@example.com` goes to example.com; an address can also hide or turn around part of itself.
  if (/^[^:]*:[\\/]*[^\\/?#]*@/.test(text)) return 'has an @ before its host, so it goes elsewhere than it seems to';
  return /\p{C}/u.test(text) ? 'holds characters that cannot be seen' : null;
}

/**
 * Names and values in one parameter of a link, for names a link cannot have as its own (`values=company_id%3D55`):
 * `name=value` joined by `&`, with only the characters that would read as part of that encoded.
 */
export function writeLinkValues(values: Record<string, string>): string | undefined {
  const encode = (text: string) => text.replace(/[%&=]/g, (c) => encodeURIComponent(c));
  const pairs = Object.entries(values).map(([name, value]) => `${encode(name)}=${encode(value)}`);
  return pairs.length ? pairs.sort().join('&') : undefined;
}

/** What `writeLinkValues` wrote; null when it is not that. */
export function readLinkValues(text: string): Record<string, string> | null {
  const values = new Map<string, string>();
  for (const pair of text.split('&')) {
    const at = pair.indexOf('=');
    if (at < 1) return null;
    try {
      const name = decodeURIComponent(pair.slice(0, at));
      const value = decodeURIComponent(pair.slice(at + 1));
      // Encoded twice, control characters get past the check of the link itself.
      if (values.has(name) || /[\u0000-\u001f\u007f]/.test(name + value) || REORDERING.test(name + value)) return null;
      values.set(name, value);
    } catch {
      return null;
    }
  }
  return Object.fromEntries(values);
}
