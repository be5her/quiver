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

export interface DbPathKey {
  column: string;
  value: unknown;
}

/** What would be read as something else unquoted: separators, the quote itself, control characters and line breaks, spaces at either end, nothing at all. */
// eslint-disable-next-line no-control-regex
const AMBIGUOUS = /[/,="\u0000-\u001f\u007f-\u009f\u2028\u2029]|^\s|\s$|^$/;
/** Text that reads like a key value of another type: SQL NULL, or a binary value's hex. */
const LOOKS_TYPED = /^(NULL|0x[0-9a-f]*)$/i;

/**
 * The one quoting rule: a quoted part is a JSON string (double quotes; `\"`, `\\`, `\n`, `\uXXXX` inside), so
 * `JSON.parse` gives it back. A backslash outside quotes is an ordinary character. The breaks JSON leaves alone are
 * escaped too, so the path always is one line.
 */
function quote(text: string): string {
  return JSON.stringify(text).replace(/[\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function part(text: string): string {
  return AMBIGUOUS.test(text) ? quote(text) : text;
}

/** A key value, or null when what is at hand is not the whole value (binary beyond what the grid receives). */
function keyValue(value: unknown): string | null {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'string') return LOOKS_TYPED.test(value) ? quote(value) : part(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'NULL' : value.toISOString();
  if (typeof value === 'object') {
    if ('$bytes' in value) {
      const bytes = value as { $bytes: number; hex: string };
      return bytes.hex.length === bytes.$bytes * 2 ? `0x${bytes.hex}` : null;
    }
    return part(JSON.stringify(value));
  }
  return String(value);
}

/** The path to a table: `connection/database/schema/table`. */
export function dbTablePath({ connection, database, schema, table }: DbPathTable): string {
  return [connection, ...[database, schema].filter((level): level is string => Boolean(level)), table].map(part).join('/');
}

/**
 * The path to a row: the table's, then its primary key in key order (`order_id=7,line=2`). Null when the key does not
 * pin the row down: there is none, or one of its values is cut short.
 */
export function dbRowPath(table: DbPathTable, key: readonly DbPathKey[]): string | null {
  if (!key.length) return null;
  const parts: string[] = [];
  for (const { column, value } of key) {
    const text = keyValue(value);
    if (text === null) return null;
    parts.push(`${part(column)}=${text}`);
  }
  return `${dbTablePath(table)}/${parts.join(',')}`;
}
