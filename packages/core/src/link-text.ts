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
  type SqlLexing,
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
 * SQL Server, DuckDB, ClickHouse, Snowflake, Spark, Trino, Oracle and BigQuery (through Metabase), pg_cron, pg_net, http
 * and aws_s3 of PostgreSQL, the keyring and group replication of MySQL.
 */
const REACHING_FUNCTIONS = new Set(
  `openrowset opendatasource openquery external_query query remote_query dm_os_file_exists dm_os_enumerate_filesystem fn_get_audit_file fn_trace_gettable fn_xe_file_target_read_file
  read_text read_blob read_csv read_csv_auto read_json read_json_auto read_json_objects read_json_objects_auto read_ndjson read_ndjson_auto read_ndjson_objects read_parquet parquet_scan
  parquet_metadata parquet_schema sniff_csv iceberg_scan delta_scan getenv duckdb_secrets which_secret read_files
  sqlite_scan sqlite_query postgres_scan postgres_query postgres_execute mysql_scan mysql_query mysql_execute
  url urlcluster file filecluster s3 s3cluster gcs azureblobstorage azureblobstoragecluster hdfs hdfscluster remote remotesecure cluster clusterallreplicas executable jdbc odbc mysql postgresql mongodb
  redis sqlite iceberg deltalake hudi reflect try_reflect java_method httpuritype
  schedule schedule_in_database unschedule alter_job query_export_to_s3 table_import_from_s3 invoke
  http http_get http_post http_put http_patch http_delete http_head http_request group_replication_set_as_primary`
    .split(/\s+/)
    .map((name) => name.toUpperCase()),
);
const REACHING_NAMES = /^(SYSTEM\$|KEYRING_KEY_|GROUP_REPLICATION_)/;

/**
 * Words that start a statement on SQL Server, which needs no `;` before one: `SELECT 1 DROP TABLE t` is two. A word after
 * the second is one only when that follows it.
 */
const STATEMENT_WORDS = new Map<string, readonly string[] | null>([
  ...['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'DENY', 'EXEC', 'EXECUTE', 'USE', 'SET', 'DECLARE', 'BACKUP', 'RESTORE', 'KILL', 'SHUTDOWN', 'DBCC', 'RECONFIGURE', 'WAITFOR'].map((w) => [w, null] as const),
  ...['WHILE', 'CHECKPOINT', 'REVERT', 'SETUSER', 'WRITETEXT', 'UPDATETEXT', 'BEGIN', 'COMMIT', 'ROLLBACK', 'RECEIVE', 'RAISERROR'].map((w) => [w, null] as const),
  ['DISABLE', ['TRIGGER']], ['ENABLE', ['TRIGGER']], ['SAVE', ['TRAN', 'TRANSACTION']], ['SEND', ['ON']], ['MOVE', ['CONVERSATION']], ['GET', ['CONVERSATION']], ['END', ['CONVERSATION']],
  ['ADD', ['SIGNATURE', 'COUNTER']],
]);

const isPunct = (t: SqlToken | undefined, text: string) => t?.kind === 'punct' && t.text === text;
const isWord = (t: SqlToken | undefined, text: string) => t?.kind === 'word' && t.text === text;
const isCall = (tokens: SqlToken[], at: number) => tokens[at].kind !== 'string' && tokens[at].kind !== 'punct' && isPunct(tokens[at + 1], '(');

/**
 * What makes a text more than one thing to the engines Metabase connects to, or no plain read to each: they do not agree
 * on where a string or a comment ends, so whatever they could read differently is refused rather than worked out.
 */
function ambiguity(text: string, statements: SqlToken[][]): string | null {
  if (/'''|"""/.test(text)) return 'has three quotes in a row, which some databases take for the start of a longer string';
  if (/(?<![\w'"])n?q'/i.test(text)) return "has a string that starts with q', which only some databases know";
  if (statements.some((tokens) => tokens.some((t, i) => isPunct(t, '/') && isPunct(tokens[i + 1], '/')))) return 'has a //, which starts a comment on some databases';
  // EXPLAIN, SHOW and the like: SQL Server takes them for the name of a procedure and goes on with what follows.
  if (statements.some((tokens) => !isWord(tokens[0], 'SELECT') && !isWord(tokens[0], 'WITH'))) return 'has to be a SELECT, the only read that every database Metabase connects to knows';
  // Names in backticks are MySQL's or BigQuery's: SQL Server refuses the whole text.
  const server = readStatements(text, [SQL_SERVER_LEXING]);
  const word = server.some((tokens) => tokens.some((t) => isPunct(t, '`'))) ? null : server.map(statementWord).find(Boolean);
  return word ? `has the word ${word}, which starts a statement of its own on some databases. Quote it if it is a name` : null;
}

function statementWord(tokens: SqlToken[]): string | null {
  const found = tokens.find((t, i) => {
    const follows = t.kind === 'word' ? STATEMENT_WORDS.get(t.text) : undefined;
    if (follows === undefined || (follows && !follows.includes(tokens[i + 1]?.text))) return false;
    // A name: t.set, a AS set, set = 1, f(set), (set, b). And MySQL's TRUNCATE(x, 2).
    if (isPunct(tokens[i - 1], '.') || isWord(tokens[i - 1], 'AS')) return false;
    return !['=', '<', '>', '!', ',', ')'].some((c) => isPunct(tokens[i + 1], c)) && !(t.text === 'TRUNCATE' && isPunct(tokens[i + 1], '('));
  });
  return found?.text ?? null;
}

/** Whether a query reads from a file or an address instead of a table, as DuckDB does with a string after FROM. */
function readsFile(tokens: SqlToken[]): boolean {
  // Per open parenthesis: whether a FROM in it lists tables (not the one of TRIM(x FROM y)), and whether that list is on.
  const open = [{ tables: true, list: false }];
  return tokens.some((t, i) => {
    const here = open[open.length - 1];
    if (isPunct(t, '(')) open.push({ tables: isWord(tokens[i + 1], 'FROM') || isWord(tokens[i + 1], 'SELECT') || isWord(tokens[i + 1], 'WITH'), list: false });
    else if (isPunct(t, ')') && open.length > 1) open.pop();
    else if (t.kind === 'word' && (t.text === 'FROM' || t.text === 'JOIN')) here.list = here.tables;
    else if (t.kind === 'word' && ['WHERE', 'ON', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'SELECT', 'WINDOW'].includes(t.text)) here.list = false;
    else if (here.list && (isWord(tokens[i - 1], 'FROM') || isWord(tokens[i - 1], 'JOIN') || isPunct(tokens[i - 1], ',')))
      return t.kind === 'string' || (isWord(t, 'GLOB') && isPunct(tokens[i + 1], '(')) || (t.kind === 'ident' && /[\\/]|\.(CSV|TSV|PARQUET|JSON|JSONL|NDJSON|DB|DUCKDB|SQLITE|XLSX)(\.\w+)?$/.test(t.text));
    return false;
  });
}

/** Whether the word before a parenthesis names a column list, `WITH query(id) AS (`, or a hint, `url (nolock)`, and no function. */
function isNamed(tokens: SqlToken[], at: number): boolean {
  if (isWord(tokens[at + 2], 'NOLOCK') && isPunct(tokens[at + 3], ')')) return isWord(tokens[at - 1], 'FROM') || isWord(tokens[at - 1], 'JOIN');
  if (!isWord(tokens[at - 1], 'WITH') && !isWord(tokens[at - 1], 'RECURSIVE') && !isPunct(tokens[at - 1], ',')) return false;
  const close = tokens.findIndex((t, i) => i > at && isPunct(t, ')'));
  // `f(x) AS (a int)` is a call too, with the columns of its result.
  return close > 0 && isWord(tokens[close + 1], 'AS') && isPunct(tokens[close + 2], '(') && ['SELECT', 'WITH', 'VALUES'].some((word) => isWord(tokens[close + 3], word));
}

/** What a statement reaches or advances although it reads: a function of `REACHING_FUNCTIONS`, Oracle's packages, a sequence. */
function reaches(tokens: SqlToken[]): string | null {
  const at = tokens.findIndex((t, i) => {
    if (isWord(t, 'NEXT') && isWord(tokens[i + 1], 'VALUE') && isWord(tokens[i + 2], 'FOR')) return true;
    if (t.kind !== 'word' && t.kind !== 'ident') return false;
    if (t.text === 'NEXTVAL' && isPunct(tokens[i - 1], '.')) return true;
    if (/^(DBMS|UTL)_/.test(t.text) && isPunct(tokens[i + 1], '.')) return true;
    return isCall(tokens, i) && (REACHING_FUNCTIONS.has(t.text) || REACHING_NAMES.test(t.text)) && !isNamed(tokens, i);
  });
  return at < 0 ? null : tokens[at].text;
}

/**
 * A space that is not one to every engine, or a character that cannot be seen outside a string: with MySQL `--` before a
 * no-break space starts no comment, so what looks like one runs. ClickHouse takes curly quotes for quotes.
 */
function oddCharacter(text: string, lexings: readonly SqlLexing[]): boolean {
  return /[^\S \t\r\n]/.test(text) || readStatements(text, lexings).some((tokens) => tokens.some((t) => t.kind !== 'string' && /[\p{C}‘’“”]/u.test(t.text)));
}
const ODD = 'has a space or a character that not every database reads as it looks. Type it again';

/**
 * What a `quiver://` link may bring to a database: SQL, Redis commands and table filters that only read, by the rules
 * agents get and a few more. The user still has to load or run it; these keep a link from putting a write one click
 * away. A function the database defines itself can do anything, and a query may call one: the user sees it and runs it.
 * PostgreSQL also calls a function of one row written as a column, `orders.total`, which cannot be told from one.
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
  if (oddCharacter(text, lexings)) return ODD;
  if (scriptAction(text, lexings) !== 'select') return WRITES;
  if ((kind === 'sqlite' || kind === 'any') && sqliteFileStatement(text)) return WRITES;
  if (switchesDatabase(text, lexings)) return 'changes the database of the connection for every tab (USE), and a link may only read';
  const statements = readStatements(text, lexings);
  const unclear = kind === 'any' ? ambiguity(text, statements) : null;
  if (unclear) return unclear;
  if (kind === 'any' && readStatements(text, [LEXINGS[0]]).some(readsFile)) return 'reads from a file or an address instead of a table';
  const reached = statements.map(reaches).find(Boolean);
  return reached ? `uses ${reached}, which does more than read` : null;
}

/** Words that no engine lets a function be named without quotes. */
const RESERVED = new Set([
  'AND', 'OR', 'NOT', 'IN', 'BETWEEN', 'ANY', 'ALL', 'SOME', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'SELECT', 'DISTINCT', 'FROM', 'JOIN', 'ON', 'USING', 'WHERE', 'HAVING', 'LIMIT', 'OFFSET',
  'UNION', 'INTERSECT', 'EXCEPT', 'AS', 'GROUP', 'VALUES', 'ROW', 'ARRAY', 'LATERAL', 'COLLATE', 'INTERVAL', 'NULL', 'TRUE', 'FALSE', 'TO', 'FOR',
]);
/** Words that PostgreSQL lets a function be named, and that are an operator or a clause after a value: `a LIKE (b)`. */
const OPERATORS = new Set(['IS', 'LIKE', 'ILIKE', 'SIMILAR', 'ESCAPE', 'RLIKE', 'REGEXP', 'GLOB', 'DIV', 'MOD', 'XOR', 'BINARY', 'ZONE', 'OF', 'MATCH', 'AGAINST', 'OVER', 'FILTER', 'BY']);

const words = (text: string) => text.split(/\s+/).map((name) => name.toUpperCase());

/** The usual functions that only work something out, and the types that take a size: those of both servers, then of each engine. */
const SHARED_FUNCTIONS = words(
  `abs acos ascii asin atan atan2 avg bit bit_and bit_count bit_length bit_or cast ceil ceiling char char_length character character_length coalesce concat concat_ws convert cos cot count
  current_date current_time current_timestamp date decimal degrees dense_rank exp extract first_value float floor format greatest json json_object lag last_value lead least left length ln
  localtime localtimestamp log log10 lower lpad ltrim max md5 min mod now nullif numeric octet_length pi position pow power radians rank regexp_instr regexp_like regexp_replace regexp_substr repeat
  replace reverse right round row_number rpad rtrim sign sin sqrt stddev substr substring sum tan time timestamp trim upper varchar variance version`,
);
const KNOWN_FUNCTIONS: Record<SqlKind, ReadonlySet<string>> = {
  mysql: new Set([
    ...SHARED_FUNCTIONS,
    ...words(`adddate addtime bin bin_to_uuid binary conv convert_tz crc32 curdate current_role current_user curtime database datediff date_add date_format date_sub datetime day dayname dayofmonth
    dayofweek dayofyear double elt field find_in_set from_base64 from_days from_unixtime group_concat hex hour if ifnull inet6_aton inet6_ntoa inet_aton inet_ntoa instr is_ipv4 is_ipv6 is_uuid isnull
    json_array json_arrayagg json_contains json_contains_path json_depth json_extract json_keys json_length json_objectagg json_overlaps json_quote json_search json_type json_unquote json_valid
    json_value last_day lcase locate log2 makedate maketime microsecond mid minute month monthname nchar oct ord period_add period_diff point quarter quote rand schema sec_to_time second sha sha1 sha2
    soundex space st_contains st_distance st_distance_sphere st_within st_x st_y str_to_date strcmp subdate substring_index subtime sysdate time_format time_to_sec timediff timestampadd
    timestampdiff to_base64 to_days to_seconds truncate ucase unhex unix_timestamp user utc_date utc_time utc_timestamp uuid uuid_to_bin varbinary week weekday weekofyear year yearweek`),
  ]),
  postgres: new Set([
    ...SHARED_FUNCTIONS,
    ...words(`age array_agg array_append array_cat array_length array_lower array_ndims array_position array_positions array_prepend array_remove array_replace array_to_string array_upper bool_and bool_or
    bpchar btrim cardinality cbrt chr clock_timestamp date_add date_bin date_part date_subtract date_trunc daterange datemultirange decode encode every gen_random_uuid generate_series host initcap
    int4range int8range isempty isfinite json_array_elements json_array_elements_text json_array_length json_build_array json_build_object json_each json_each_text json_extract_path
    json_extract_path_text json_object_keys json_strip_nulls json_typeof jsonb jsonb_array_elements jsonb_array_elements_text jsonb_array_length jsonb_build_array jsonb_build_object jsonb_each
    jsonb_each_text jsonb_exists jsonb_exists_all jsonb_exists_any jsonb_extract_path jsonb_extract_path_text jsonb_object_keys jsonb_path_exists jsonb_path_match jsonb_path_query
    jsonb_path_query_array jsonb_path_query_first jsonb_strip_nulls jsonb_typeof justify_days justify_hours justify_interval lower_inc lower_inf make_date make_interval make_time make_timestamp
    make_timestamptz masklen num_nonnulls num_nulls numrange overlay pg_typeof phraseto_tsquery plainto_tsquery quote_ident quote_literal quote_nullable random range_merge regexp_count regexp_match
    regexp_matches regexp_split_to_array sha256 split_part starts_with statement_timestamp string_agg string_to_array strpos text timeofday timestamptz timetz timezone to_char to_date to_hex to_json
    to_jsonb to_number to_timestamp to_tsquery to_tsvector transaction_timestamp translate trim_array trunc ts_rank tsrange tstzrange unnest upper_inc upper_inf websearch_to_tsquery width_bucket`),
  ]),
  sqlite: new Set([
    ...SHARED_FUNCTIONS,
    ...words(`datetime glob group_concat hex ifnull iif instr json_array json_array_length json_each json_extract json_group_array json_group_object json_patch json_quote json_remove json_replace
    json_set json_insert json_tree json_type json_valid julianday like likelihood likely nvarchar printf quote random soundex strftime string_agg substring timediff total trunc typeof unhex unicode
    unixepoch unlikely`),
  ]),
};

/** Whether the token before `at` ends a value, so what comes at `at` goes on with it and is no function: `a NOT LIKE (b)`. */
function afterValue(tokens: SqlToken[], at: number): boolean {
  const before = tokens[at - 1];
  if (!before) return false;
  if (before.kind === 'punct') return [')', ']', '0'].includes(before.text);
  if (before.kind !== 'word') return true;
  if (before.text === 'NOT') return afterValue(tokens, at - 1);
  return ['END', 'NULL', 'TRUE', 'FALSE'].includes(before.text) || (!RESERVED.has(before.text) && !OPERATORS.has(before.text));
}

/** The first function a filter calls that is not a usual one, or null. */
function unknownCall(kind: SqlKind, tokens: SqlToken[]): string | null {
  const at = tokens.findIndex((t, i) => {
    if (!isCall(tokens, i)) return false;
    // A quoted name keeps its case, so `"Lower"` is not the function everyone knows.
    if (t.kind === 'ident') return true;
    if (isPunct(tokens[i - 1], '.')) return !(kind === 'postgres' && isWord(tokens[i - 2], 'PG_CATALOG') && !isPunct(tokens[i - 3], '.') && KNOWN_FUNCTIONS[kind].has(t.text));
    if (RESERVED.has(t.text)) return false;
    // Only PostgreSQL has functions of its users under these names without a schema.
    if (OPERATORS.has(t.text) && (kind !== 'postgres' || afterValue(tokens, i))) return false;
    if (t.text === 'VARYING' && ['CHARACTER', 'CHAR', 'BIT'].includes(tokens[i - 1]?.text)) return false;
    return !KNOWN_FUNCTIONS[kind].has(t.text);
  });
  return at < 0 ? null : tokens[at].text.toLowerCase();
}

/** A table's filter runs as soon as the tab loads, so unlike a query it may only call functions known to just read. */
export function linkFilterProblem(kind: SqlKind, where: string): string | null {
  if (findVariableSpans(where).length) return VARIABLES;
  if (oddCharacter(where, ENGINE_LEXINGS[kind])) return ODD;
  if (!tableFilterIsRead(where, kind)) return WRITES;
  try {
    tableFilterClause(kind, where, { strict: true });
  } catch (err) {
    return `is not one condition. ${toErrorPayload(err).message}`;
  }
  const statements = readStatements(where, ENGINE_LEXINGS[kind]);
  const called = statements.map((tokens) => unknownCall(kind, tokens)).find(Boolean);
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
  // Signing in with a provider puts the token behind the #, before or after a ? of its own.
  const fragment = `https://localhost/?${url.hash.slice(1).replace(/[?#]/g, '&')}`;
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
