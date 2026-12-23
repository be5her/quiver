import type { SqlKind } from './models/db';

/**
 * One line that says where a table's row lives: `Prod DB/shop/public/orders/id=42`. The connection goes by its display
 * name, never by its address, and a level the engine does not have is left out.
 */
export interface DbPathTable {
  /** The connection's display name. */
  connection: string;
  /** The MySQL database, the PostgreSQL database connected to, or an attached SQLite database. */
  database?: string | null;
  /** PostgreSQL only. */
  schema?: string | null;
  table: string;
}

/**
 * What a key column's values can be when that makes two different keys read the same as plain text:
 * - `json`: a parsed JSON value (PostgreSQL `json`, `jsonb`), where 42 and "42" are two values;
 * - `any`: numbers and text side by side (a SQLite column that converts neither), where 42 and '42' are two values.
 */
export type DbPathKeyHolds = 'json' | 'any';

export interface DbPathKey {
  column: string;
  value: unknown;
  /** See `dbPathKeyHolds`; left out for a column whose values are all of one type, or of a type that is not known. */
  holds?: DbPathKeyHolds;
}

/** `DbPathKey.holds` of a result column, by its type as the driver gives it (null: a SQLite column declared without one). */
export function dbPathKeyHolds(kind: SqlKind, type: string | null): DbPathKeyHolds | undefined {
  const name = (type ?? '').trim().toLowerCase();
  if (kind === 'postgres') return name === 'json' || name === 'jsonb' ? 'json' : undefined;
  // SQLite's own rule: no type, or one with BLOB in it (and no INT, CHAR, CLOB or TEXT), keeps what it is given; so does ANY in a STRICT table.
  if (kind === 'sqlite') return !name || name === 'any' || (name.includes('blob') && !/int|char|clob|text/.test(name)) ? 'any' : undefined;
  return undefined;
}

/**
 * The database a table is meant in: a SQLite table given without one is the main file's. Unqualified, SQLite would take
 * a temporary table of that name first, and an attached database's when main has none.
 */
export function tableDatabase(kind: SqlKind, database: string | null | undefined): string | null {
  return database || (kind === 'sqlite' ? 'main' : null);
}

/** What would be read as something else unquoted: separators, the quote itself, control characters and line breaks, characters that change the reading direction, spaces at either end, nothing at all. */
// eslint-disable-next-line no-control-regex
const AMBIGUOUS = /[/,="\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]|^\s|\s$|^$/;
/** Text that reads like a key value of another type: SQL NULL, or a binary value's hex. */
const LOOKS_TYPED = /^(NULL|0x[0-9a-f]*)$/i;

/**
 * Control characters, line breaks and the characters that change the reading direction as `\uXXXX`, so text from a
 * project or a database is on one line and in the order it reads. Everything else stays.
 */
export function escapeUnseen(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * The one quoting rule: a quoted part is a JSON string (double quotes; `\"`, `\\`, `\n`, `\uXXXX` inside), so
 * `JSON.parse` gives it back. A backslash outside quotes is an ordinary character. What JSON leaves alone but does not
 * show as it is (`escapeUnseen`) is escaped too, so the path always is one line.
 */
function quote(text: string): string {
  return escapeUnseen(JSON.stringify(text));
}

function part(text: string): string {
  return AMBIGUOUS.test(text) ? quote(text) : text;
}

/** A binary value as the drivers hand it to the grid: its length and the hex of (the start of) it, exactly. Anything else with a `$bytes` in it is a JSON value. */
function asBinary(value: object): { $bytes: number; hex: string } | null {
  const { $bytes, hex } = value as { $bytes?: unknown; hex?: unknown };
  if (Array.isArray(value) || Object.keys(value).length !== 2) return null;
  return typeof $bytes === 'number' && Number.isInteger($bytes) && $bytes >= 0 && typeof hex === 'string' && /^[0-9a-f]*$/i.test(hex) ? { $bytes, hex } : null;
}

const isWhole = (binary: { $bytes: number; hex: string }) => binary.hex.length === binary.$bytes * 2;

/** Whether binary somewhere inside (an array of it) is cut short. */
function holdsCutBinary(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const binary = asBinary(value);
  return binary ? !isWhole(binary) : Object.values(value).some(holdsCutBinary);
}

/** A key value, or null when it names no row (NULL, not there, no valid date) or is not the whole value (binary beyond what the grid receives). */
function keyValue({ value, holds }: DbPathKey): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  // As its JSON text, so a string in it keeps its quotes: 42 and "42".
  if (holds === 'json') return part(JSON.stringify(value));
  if (typeof value === 'string') {
    // Where a number may stand too, text that is written like one is quoted.
    const likeNumber = holds === 'any' && String(Number(value)) === value;
    return likeNumber || LOOKS_TYPED.test(value) ? quote(value) : part(value);
  }
  if (typeof value === 'object') {
    const binary = asBinary(value);
    if (binary) return isWhole(binary) ? `0x${binary.hex}` : null;
    return holdsCutBinary(value) ? null : part(JSON.stringify(value));
  }
  return String(value);
}

/** The path to a table: `connection/database/schema/table`. */
export function dbTablePath({ connection, database, schema, table }: DbPathTable): string {
  return [connection, ...[database, schema].filter((level): level is string => Boolean(level)), table].map(part).join('/');
}

/**
 * The path to a row: the table's, then its primary key in key order (`order_id=7,line=2`). Null when the key does not
 * pin the row down: there is none, or one of its values is NULL or cut short.
 */
export function dbRowPath(table: DbPathTable, key: readonly DbPathKey[]): string | null {
  if (!key.length) return null;
  const parts: string[] = [];
  for (const item of key) {
    const text = keyValue(item);
    if (text === null) return null;
    parts.push(`${part(item.column)}=${text}`);
  }
  return `${dbTablePath(table)}/${parts.join(',')}`;
}
