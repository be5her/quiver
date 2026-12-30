import type { DbKind, SqlKind } from './models/db';
import {
  ENGINE_LEXINGS,
  LEXINGS,
  parseRedisCommands,
  readStatements,
  redisScriptIsReadOnly,
  scriptAction,
  sqlServerStatementWord,
  sqliteFileStatement,
  switchesDatabase,
  tableFilterClause,
  tableFilterIsRead,
  tokenStatements,
  tokensAction,
  type SqlLexing,
  type SqlToken,
} from './sql';
import { REORDERING } from './deep-link';
import { toErrorPayload } from './errors';
import { readPlainSql } from './plain-sql';
import { redactUrl } from './redact';
import { findVariableSpans } from './variables';

const WRITES = 'can change data, and a link may only read';
// They would be filled in from this machine's environments, secrets included, into a text someone else wrote.
const VARIABLES = 'holds {{variables}}, which a link cannot carry: write the values out';

/**
 * Functions that write, reach another server or open files, of engines and extensions the rules for agents do not know:
 * SQL Server, DuckDB, ClickHouse, Snowflake, Spark, Trino, Oracle, BigQuery, H2 and Druid (through Metabase), pg_cron, pg_net, http
 * and aws_s3 of PostgreSQL, the keyring and group replication of MySQL.
 */
const REACHING_FUNCTIONS = new Set(
  `openrowset opendatasource openquery external_query query remote_query dm_os_file_exists dm_os_enumerate_filesystem fn_get_audit_file fn_trace_gettable fn_xe_file_target_read_file openxml
  read_text read_blob read_csv read_csv_auto read_json read_json_auto read_json_objects read_json_objects_auto read_ndjson read_ndjson_auto read_ndjson_objects read_parquet parquet_scan
  parquet_metadata parquet_schema sniff_csv iceberg_scan delta_scan getenv duckdb_secrets which_secret
  read_files cloud_files read_kafka read_kinesis read_pubsub read_pulsar read_statestore secret try_secret ai_query
  sqlite_scan sqlite_query postgres_scan postgres_query postgres_execute mysql_scan mysql_query mysql_execute
  url urlcluster file filecluster s3 s3cluster gcs azureblobstorage azureblobstoragecluster hdfs hdfscluster cosn oss ytsaurus arrowflight remote remotesecure cluster clusterallreplicas executable executablepool jdbc odbc mysql postgresql mongodb
  redis sqlite reflect try_reflect java_method httpuritype bfilename
  raw_query extern localfiles csvread csvwrite file_read file_write link_schema
  schedule schedule_in_database unschedule alter_job query_export_to_s3 table_import_from_s3 invoke
  http http_get http_post http_put http_patch http_delete http_head http_request group_replication_set_as_primary`
    .split(/\s+/)
    .map((name) => name.toUpperCase()),
);
const REACHING_NAMES = /^(SYSTEM\$|KEYRING_KEY_|GROUP_REPLICATION_|ICEBERG|DELTALAKE|HUDI|PAIMON)/;
/** Oracle's packages and types, whose functions are called with a dot: `HTTPURITYPE.CREATEURI(…)`. */
const REACHING_PACKAGES = /^(DBMS_.*|UTL_.*|APEX_WEB_SERVICE|APEX_EXEC|HTTPURITYPE|DBURITYPE|XDBURITYPE|URIFACTORY)$/;

const isPunct = (t: SqlToken | undefined, text: string) => t?.kind === 'punct' && t.text === text;
const isWord = (t: SqlToken | undefined, text: string) => t?.kind === 'word' && t.text === text;
const isCall = (tokens: SqlToken[], at: number) => tokens[at].kind !== 'string' && tokens[at].kind !== 'punct' && isPunct(tokens[at + 1], '(');

/** Code in a string: Hive and Spark run `TRANSFORM(a) USING 'script'`, Snowflake `WITH p AS PROCEDURE () … AS '…' CALL p()`. */
function runsCode(tokens: SqlToken[]): boolean {
  return tokens.some((t, i) => (isWord(t, 'USING') && tokens[i + 1]?.kind === 'string') || (isWord(t, 'AS') && isWord(tokens[i + 1], 'PROCEDURE') && isPunct(tokens[i + 2], '(')));
}

/** Words that end the list of tables they stand after. */
const AFTER_TABLES = new Set(['WHERE', 'PREWHERE', 'GROUP', 'ORDER', 'HAVING', 'QUALIFY', 'WINDOW', 'LIMIT', 'OFFSET', 'FETCH', 'UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'SELECT', 'START', 'CONNECT']);
/** DuckDB's statements that take a table, or a file, without FROM. */
const TABLE_STATEMENTS = new Set(['PIVOT', 'PIVOT_WIDER', 'PIVOT_LONGER', 'UNPIVOT', 'SUMMARIZE', 'DESCRIBE', 'DESC', 'SHOW', 'TABLE']);
/** Functions with a FROM between their arguments, which names no table. */
const FROM_ARGUMENTS = new Set(['TRIM', 'EXTRACT', 'SUBSTRING', 'SUBSTR', 'OVERLAY', 'POSITION']);
const FILE_NAME = /[\\/]|\.(CSV|TSV|TXT|PARQUET|JSON|JSONL|NDJSON|ARROW|AVRO|ORC|DB|DUCKDB|SQLITE|XLSX)(\.\w+)?$/;

/**
 * Whether a query reads from a file or an address instead of a table, as DuckDB does with a string after FROM, Spark
 * with `text.\`/path\`` and Snowflake with `@stage`. In a list of tables a string has no other place than after AS or OF.
 */
function readsFile(tokens: SqlToken[]): boolean {
  interface Level { from: boolean; list: boolean; condition: boolean }
  const opensTable = (t: SqlToken | undefined) => isWord(t, 'FROM') || isWord(t, 'JOIN') || ['(', ',', ':'].some((c) => isPunct(t, c));
  const levels: Level[] = [{ from: true, list: false, condition: false }];
  return tokens.some((t, i) => {
    const here = levels[levels.length - 1];
    const before = tokens[i - 1];
    const inList = here.list && !here.condition;
    if (before?.kind === 'word' && TABLE_STATEMENTS.has(before.text) && (t.kind === 'string' || (t.kind === 'ident' && FILE_NAME.test(t.text)))) return true;
    if (isPunct(t, '(')) {
      const starts = ['SELECT', 'WITH', 'FROM', 'VALUES'].some((word) => isWord(tokens[i + 1], word));
      // `FROM (a JOIN b)`: tables too, unlike the arguments of `FROM f(a)`.
      const groups = inList && !starts && opensTable(before);
      levels.push({ from: !(before?.kind === 'word' && FROM_ARGUMENTS.has(before.text)), list: groups, condition: false });
    } else if (isPunct(t, ')')) {
      if (levels.length > 1) levels.pop();
    } else if (isWord(t, 'FROM')) {
      const distinct = isWord(before, 'DISTINCT') && (isWord(tokens[i - 2], 'IS') || (isWord(tokens[i - 2], 'NOT') && isWord(tokens[i - 3], 'IS')));
      if (here.from && !distinct) Object.assign(here, { list: true, condition: false });
    } else if (isWord(t, 'JOIN') || isPunct(t, ',')) here.condition = false;
    else if (isWord(t, 'ON')) here.condition = true;
    else if (t.kind === 'word' && AFTER_TABLES.has(t.text)) here.list = false;
    else if (inList) {
      if (t.kind === 'string') return !['AS', 'OF', 'TIMESTAMP'].some((word) => isWord(before, word));
      if (isPunct(t, '@') || isPunct(t, '[')) return opensTable(before);
      return (isWord(t, 'GLOB') && isPunct(tokens[i + 1], '(')) || (t.kind === 'ident' && !isWord(before, 'AS') && FILE_NAME.test(t.text));
    }
    return false;
  });
}

/** Whether the word before a parenthesis names a column list, `WITH query(id) AS (`, and no function. */
function isNamed(tokens: SqlToken[], at: number): boolean {
  if (!isWord(tokens[at - 1], 'WITH') && !isWord(tokens[at - 1], 'RECURSIVE') && !isPunct(tokens[at - 1], ',')) return false;
  let next = tokens.findIndex((t, i) => i > at && isPunct(t, ')')) + 1;
  if (!next || !isWord(tokens[next], 'AS')) return false;
  next++;
  if (isWord(tokens[next], 'NOT')) next++;
  if (isWord(tokens[next], 'MATERIALIZED')) next++;
  // `f(x) AS (a int)` is a call too, with the columns of its result.
  return isPunct(tokens[next], '(') && ['SELECT', 'WITH', 'VALUES'].some((word) => isWord(tokens[next + 1], word));
}

/** What a statement reaches or advances although it reads: a function of `REACHING_FUNCTIONS`, Oracle's packages, a sequence. */
function reaches(tokens: SqlToken[]): string | null {
  const at = tokens.findIndex((t, i) => {
    if (isWord(t, 'NEXT') && isWord(tokens[i + 1], 'VALUE') && isWord(tokens[i + 2], 'FOR')) return true;
    if (t.kind !== 'word' && t.kind !== 'ident') return false;
    if (t.text === 'NEXTVAL' && isPunct(tokens[i - 1], '.')) return true;
    if (REACHING_PACKAGES.test(t.text) && isPunct(tokens[i + 1], '.')) return true;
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
  if (kind === 'any') return plainQueryProblem(text);
  if (oddCharacter(text, LEXINGS)) return ODD;
  if (scriptAction(text) !== 'select') return WRITES;
  if (kind === 'sqlite' && sqliteFileStatement(text)) return WRITES;
  if (switchesDatabase(text)) return 'changes the database of the connection for every tab (USE), and a link may only read';
  const reached = readStatements(text).map(reaches).find(Boolean);
  return reached ? `uses ${reached}, which does more than read` : null;
}

/** The same for a query to an engine that is not known: written so that all read it the same (`readPlainSql`), and a read to each. */
function plainQueryProblem(text: string): string | null {
  const tokens = readPlainSql(text);
  if (typeof tokens === 'string') return tokens;
  const statements = tokenStatements(tokens);
  if (!statements.length) return 'holds no query';
  if (statements.some((tokens) => isPunct(tokens[0], '('))) return 'has to start with SELECT or WITH, not with a parenthesis';
  if (statements.some((tokens) => tokensAction(tokens) !== 'select')) return WRITES;
  // EXPLAIN, SHOW and the like: SQL Server takes them for the name of a procedure and goes on with what follows.
  if (statements.some((tokens) => !isWord(tokens[0], 'SELECT') && !isWord(tokens[0], 'WITH'))) return 'has to be a SELECT, the only read that every database Metabase connects to knows';
  const word = statements.map(sqlServerStatementWord).find(Boolean);
  if (word) return `has the word ${word}, which starts a statement of its own on some databases. Quote it if it is a name`;
  if (statements.some(runsCode)) return 'runs a script or a procedure it brings along, and a link may only read';
  if (statements.some(readsFile)) return 'reads from a file or an address instead of a table';
  const reached = statements.map(reaches).find(Boolean);
  return reached ? `uses ${reached}, which does more than read` : null;
}

const words = (text: string) => text.split(/\s+/).map((name) => name.toUpperCase());

/** The usual functions that only work something out, and the types that take a size: those of both servers, then of each engine. */
const SHARED_FUNCTIONS = words(
  `abs acos ascii asin atan atan2 avg bit bit_and bit_count bit_length bit_or cast ceil ceiling char char_length character character_length coalesce concat concat_ws convert cos cot count
  current_date current_time current_timestamp date decimal degrees dense_rank exp extract first_value float floor format greatest json json_object lag last_value lead least left length ln
  localtime localtimestamp log log10 lower lpad ltrim max md5 min mod now nullif numeric octet_length pi position pow power radians rank regexp_instr regexp_like regexp_replace regexp_substr repeat
  replace reverse right round row_number rpad rtrim sign sin sqrt stddev stddev_pop stddev_samp substr substring sum tan time timestamp trim upper var_pop var_samp varchar variance version nth_value ntile percent_rank cume_dist`,
);
const KNOWN_FUNCTIONS: Record<SqlKind, ReadonlySet<string>> = {
  mysql: new Set([
    ...SHARED_FUNCTIONS,
    ...words(`adddate addtime bin bin_to_uuid binary conv convert_tz crc32 curdate current_role current_user curtime database datediff date_add date_format date_sub datetime day dayname dayofmonth
    dayofweek dayofyear double elt field find_in_set from_base64 from_days from_unixtime group_concat hex hour if ifnull inet6_aton inet6_ntoa inet_aton inet_ntoa instr is_ipv4 is_ipv6 is_uuid isnull
    json_array json_array_append json_array_insert json_arrayagg json_contains json_contains_path json_depth json_extract json_insert json_keys json_length json_merge_patch json_merge_preserve
    json_objectagg json_overlaps json_pretty json_quote json_remove json_replace json_search json_set json_type json_unquote json_valid
    json_value last_day lcase locate log2 makedate maketime microsecond mid minute month monthname nchar oct ord period_add period_diff point quarter quote rand schema sec_to_time second sha sha1 sha2
    soundex space st_contains st_distance st_distance_sphere st_within st_x st_y str_to_date strcmp subdate substring_index subtime sysdate time_format time_to_sec timediff timestampadd
    timestampdiff to_base64 to_days to_seconds truncate ucase unhex unix_timestamp user utc_date utc_time utc_timestamp uuid uuid_to_bin varbinary week weekday weekofyear year yearweek`),
  ]),
  postgres: new Set([
    ...SHARED_FUNCTIONS,
    ...words(`age array_agg array_append array_cat array_length array_lower array_ndims array_position array_positions array_prepend array_remove array_replace array_to_json array_to_string array_upper bool_and bool_or
    bpchar btrim cardinality cbrt chr clock_timestamp date_add date_bin date_part date_subtract date_trunc daterange datemultirange decode encode every gen_random_uuid generate_series host initcap
    int4range int8range isempty isfinite json_agg json_array_elements json_array_elements_text json_array_length json_build_array json_build_object json_each json_each_text json_extract_path
    json_extract_path_text json_object_agg json_object_keys json_strip_nulls json_typeof jsonb jsonb_agg jsonb_array_elements jsonb_array_elements_text jsonb_array_length jsonb_build_array jsonb_build_object jsonb_each
    jsonb_each_text jsonb_exists jsonb_exists_all jsonb_exists_any jsonb_extract_path jsonb_extract_path_text jsonb_insert jsonb_object_agg jsonb_object_keys jsonb_path_exists jsonb_path_match jsonb_path_query
    jsonb_path_query_array jsonb_path_query_first jsonb_pretty jsonb_set jsonb_strip_nulls jsonb_typeof justify_days justify_hours justify_interval lower_inc lower_inf make_date make_interval make_time make_timestamp
    make_timestamptz masklen num_nonnulls num_nulls numrange overlay percentile_cont percentile_disc pg_size_pretty pg_typeof phraseto_tsquery plainto_tsquery quote_ident quote_literal quote_nullable random range_merge regexp_count regexp_match
    regexp_matches regexp_split_to_array row_to_json sha256 split_part starts_with statement_timestamp string_agg string_to_array strpos text timeofday timestamptz timetz timezone to_char to_date to_hex to_json
    to_jsonb to_number to_timestamp to_tsquery to_tsvector transaction_timestamp translate trim_array trunc ts_rank tsrange tstzrange unnest upper_inc upper_inf websearch_to_tsquery width_bucket`),
  ]),
  sqlite: new Set([
    ...SHARED_FUNCTIONS,
    ...words(`datetime glob group_concat hex ifnull iif instr json_array json_array_length json_each json_extract json_group_array json_group_object json_patch json_quote json_remove json_replace
    json_set json_insert json_tree json_type json_valid julianday like likelihood likely nvarchar printf quote random soundex strftime string_agg substring timediff total trunc typeof unhex unicode
    unixepoch unlikely`),
  ]),
};

/** Words before a parenthesis that no function can be named without quotes, on every engine and on each. */
const SHARED_RESERVED = ['AND', 'OR', 'NOT', 'IN', 'BETWEEN', 'ALL', 'EXISTS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'SELECT', 'DISTINCT', 'FROM', 'ON', 'USING', 'WHERE', 'HAVING', 'LIMIT', 'UNION', 'AS', 'GROUP', 'VALUES', 'COLLATE', 'INTERVAL', 'TO', 'FOR'];
const RESERVED: Record<SqlKind, ReadonlySet<string>> = {
  mysql: new Set([...SHARED_RESERVED, 'JOIN', 'LIKE', 'RLIKE', 'REGEXP', 'DIV', 'MOD', 'XOR', 'MATCH']),
  postgres: new Set([...SHARED_RESERVED, 'ANY', 'SOME', 'ARRAY', 'ROW', 'LATERAL', 'OFFSET', 'INTERSECT', 'EXCEPT', 'LEADING', 'TRAILING', 'BOTH', 'PLACING', 'VARIADIC', 'SYMMETRIC', 'ASYMMETRIC']),
  sqlite: new Set([...SHARED_RESERVED, 'JOIN', 'LIKE', 'GLOB', 'REGEXP', 'MATCH', 'ESCAPE', 'INTERSECT', 'EXCEPT', 'OFFSET']),
};

/**
 * Words that a function of somebody's can be named, in the one place each has in the language, where they are none: by
 * what is around them, never by the word alone. `filter(5)` calls a function, `count(*) filter (where a)` does not.
 */
const IN_PLACE: Record<string, (tokens: SqlToken[], at: number) => boolean> = {
  FILTER: (tokens, at) => isWord(tokens[at + 2], 'WHERE'),
  OVER: (tokens, at) => isPunct(tokens[at - 1], ')') && afterValue(tokens, at) && (isPunct(tokens[at + 2], ')') || ['PARTITION', 'ORDER', 'ROWS', 'RANGE', 'GROUPS'].some((word) => isWord(tokens[at + 2], word))),
  BY: (tokens, at) => ['GROUP', 'ORDER', 'PARTITION'].some((word) => isWord(tokens[at - 1], word)),
  ZONE: (tokens, at) => isWord(tokens[at - 1], 'TIME') && isWord(tokens[at - 2], 'AT'),
  ESCAPE: (tokens, at) => tokens[at - 1]?.kind === 'string' || (isPunct(tokens[at - 1], ')') && afterValue(tokens, at)),
  AGAINST: (tokens, at) => isPunct(tokens[at - 1], ')') && afterValue(tokens, at),
  OF: (tokens, at) => isWord(tokens[at - 1], 'MEMBER'),
  LIKE: (tokens, at) => afterValue(tokens, at),
  ILIKE: (tokens, at) => afterValue(tokens, at),
  JOIN: (tokens, at) => afterValue(tokens, at),
  ...Object.fromEntries(['ANY', 'SOME', 'LATERAL', 'INTERSECT', 'EXCEPT'].map((word) => [word, (tokens: SqlToken[], at: number) => isWord(tokens[at + 2], 'SELECT') || isWord(tokens[at + 2], 'WITH')])),
};

/** PostgreSQL's words that a value can come right after, so what follows one starts a value: every reserved one that is none itself, and those of its clauses. */
const BEFORE_VALUE = new Set([
  ...SHARED_RESERVED, ...RESERVED.postgres, ...Object.keys(IN_PLACE), 'IS', 'SIMILAR', 'ANALYSE', 'ANALYZE', 'ASC', 'CAST', 'CHECK', 'COLUMN', 'CONSTRAINT', 'CREATE', 'DEFAULT', 'DESC', 'DO', 'FETCH', 'FOREIGN',
  'GRANT', 'INITIALLY', 'INTO', 'ONLY', 'ORDER', 'PRIMARY', 'REFERENCES', 'RETURNING', 'TABLE', 'UNIQUE', 'WINDOW', 'WITH', 'SETOF', 'OVERLAPS', 'TABLESAMPLE', 'MATCH', 'FIRST', 'NEXT', 'ROWS', 'RANGE', 'GROUPS',
  'OPERATOR', 'KEY', 'VALUE',
]);

/** Whether the token before `at` ends a value, so what comes at `at` goes on with it and is no function: `a NOT LIKE (b)`. */
function afterValue(tokens: SqlToken[], at: number): boolean {
  const before = tokens[at - 1];
  if (!before) return false;
  if (isPunct(before, ')')) {
    // Not after `OPERATOR(pg_catalog.+)` or `DISTINCT ON (a)`: a value comes next.
    let open = at - 2;
    for (let depth = 1; open >= 0; open--) {
      if (isPunct(tokens[open], ')')) depth++;
      else if (isPunct(tokens[open], '(') && --depth === 0) break;
    }
    return !isWord(tokens[open - 1], 'OPERATOR') && !(isWord(tokens[open - 1], 'ON') && isWord(tokens[open - 2], 'DISTINCT'));
  }
  if (before.kind === 'punct') return before.text === ']' || before.text === '0';
  if (isWord(before, 'NOT')) return afterValue(tokens, at - 1);
  return before.kind !== 'word' || !BEFORE_VALUE.has(before.text);
}

/** The first function a filter calls that is not a usual one, or null. */
function unknownCall(kind: SqlKind, tokens: SqlToken[]): string | null {
  const at = tokens.findIndex((t, i) => {
    if (!isCall(tokens, i)) return false;
    // A quoted name keeps its case, so `"Lower"` is not the function everyone knows.
    if (t.kind === 'ident') return true;
    if (isPunct(tokens[i - 1], '.')) return !(kind === 'postgres' && isWord(tokens[i - 2], 'PG_CATALOG') && !isPunct(tokens[i - 3], '.') && KNOWN_FUNCTIONS[kind].has(t.text));
    if (RESERVED[kind].has(t.text) || KNOWN_FUNCTIONS[kind].has(t.text)) return false;
    if (Object.hasOwn(IN_PLACE, t.text) && IN_PLACE[t.text](tokens, i)) return false;
    return !(t.text === 'VARYING' && ['CHARACTER', 'CHAR', 'BIT'].includes(tokens[i - 1]?.text));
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
