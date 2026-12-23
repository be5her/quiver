import { describe, expect, it } from 'vitest';
import { dbPathKeyHolds, dbRowPath, dbTablePath, tableDatabase, type DbPathKeyHolds } from './db-path';

const at = (value: unknown, holds?: DbPathKeyHolds) => dbRowPath({ connection: 'c', table: 't' }, [{ column: 'id', value, holds }]);

describe('row paths', () => {
  it('has the levels each engine has', () => {
    const id = [{ column: 'id', value: 42 }];
    expect(dbRowPath({ connection: 'Prod DB', database: 'shop', schema: 'public', table: 'orders' }, id)).toBe('Prod DB/shop/public/orders/id=42');
    expect(dbRowPath({ connection: 'Prod DB', database: 'shop', schema: null, table: 'orders' }, id)).toBe('Prod DB/shop/orders/id=42');
    expect(dbRowPath({ connection: 'Local', database: null, schema: null, table: 'orders' }, id)).toBe('Local/orders/id=42');
    expect(dbRowPath({ connection: 'Local', database: 'archive', table: 'orders' }, id)).toBe('Local/archive/orders/id=42');
  });

  it('writes a composite key in key order', () => {
    const table = { connection: 'Prod DB', database: 'shop', schema: 'public', table: 'order_lines' };
    expect(dbRowPath(table, [{ column: 'order_id', value: 7 }, { column: 'line', value: 2 }])).toBe('Prod DB/shop/public/order_lines/order_id=7,line=2');
  });

  it('stops at the table without a key', () => {
    const table = { connection: 'Prod DB', database: 'shop', schema: 'public', table: 'order_totals' };
    expect(dbTablePath(table)).toBe('Prod DB/shop/public/order_totals');
    expect(dbRowPath(table, [])).toBeNull();
  });

  it('quotes only the parts that would be ambiguous', () => {
    expect(dbTablePath({ connection: 'Prod / EU', database: 'my shop', table: "o'brien\\x" })).toBe(`"Prod / EU"/my shop/o'brien\\x`);
    expect(dbTablePath({ connection: '', table: ' padded' })).toBe('""/" padded"');
    expect(dbRowPath({ connection: 'c', table: 't' }, [{ column: 'a=b', value: 'x,y' }, { column: 'plain name', value: 'two words' }])).toBe('c/t/"a=b"="x,y",plain name=two words');
    expect(at('say "hi"')).toBe('c/t/id="say \\"hi\\""');
    expect(at('')).toBe('c/t/id=""');
    expect(at('a\\b/c')).toBe('c/t/id="a\\\\b/c"');
  });

  it('stays on one line, and a quoted part reads back as JSON', () => {
    for (const text of ['a\nb', 'a\r\nb', 'a\u2028b', 'a\u2029b', 'a\u0085b', 'tab\there', 'end ']) {
      const quoted = at(text)!.slice('c/t/id='.length);
      expect(quoted).not.toMatch(/[\r\n\u0085\u2028\u2029]/);
      expect(JSON.parse(quoted)).toBe(text);
    }
    expect(at('a\nb')).toBe('c/t/id="a\\nb"');
  });

  it('has no path for a key that names no one row: NULL, a value that is not there, no valid date', () => {
    for (const value of [null, undefined, new Date(Number.NaN)]) {
      expect(at(value)).toBeNull();
      expect(at(value, 'json')).toBeNull();
      expect(dbRowPath({ connection: 'c', table: 't' }, [{ column: 'a', value: 1 }, { column: 'b', value }])).toBeNull();
    }
    expect(at('NULL')).toBe('c/t/id="NULL"');
  });

  it('escapes the characters that change the reading direction, in names too', () => {
    for (const c of ['\u061c', '\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069']) {
      const path = at(`gpj.${c}exe`)!;
      expect(path).toBe(`c/t/id="gpj.\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}exe"`);
      expect(JSON.parse(path.slice('c/t/id='.length))).toBe(`gpj.${c}exe`);
      expect(dbTablePath({ connection: `prod${c}`, table: 't' })).not.toContain(c);
    }
  });

  it('writes binary as hex, and refuses one that is cut short', () => {
    expect(at({ $bytes: 3, hex: '0a1bff' })).toBe('c/t/id=0x0a1bff');
    expect(at('0x0a1bff')).toBe('c/t/id="0x0a1bff"');
    expect(at({ $bytes: 65, hex: 'ab'.repeat(64) })).toBeNull();
    expect(at({ $bytes: 0, hex: '' })).toBe('c/t/id=0x');
  });

  it('refuses binary cut short inside an array', () => {
    expect(at([{ $bytes: 2, hex: 'abcd' }])).toBe('c/t/id="[{\\"$bytes\\":2,\\"hex\\":\\"abcd\\"}]"');
    expect(at([{ $bytes: 2, hex: 'abcd' }, { $bytes: 100, hex: 'ab'.repeat(64) }])).toBeNull();
    expect(at([[{ $bytes: 100, hex: 'ab'.repeat(64) }]])).toBeNull();
  });

  it('takes only exactly what the drivers send for binary; any other object with $bytes is JSON', () => {
    const json: unknown[] = [
      { $bytes: 1 },
      { $bytes: 1, hex: null },
      { $bytes: '1', hex: 'ab' },
      { $bytes: -1, hex: '' },
      { $bytes: 0.5, hex: 'a' },
      { $bytes: 2, hex: 'a\nb/' },
      { $bytes: 2, hex: 'abcd', id: 1 },
      { $bytes: 2, hex: 'abcd', id: 2 },
    ];
    const paths = json.map((value) => at(value)!);
    paths.forEach((path, i) => {
      expect(path).not.toMatch(/[\r\n]/);
      expect(JSON.parse(JSON.parse(path.slice('c/t/id='.length)))).toEqual(json[i]);
    });
    expect(new Set(paths).size).toBe(json.length);
  });

  it('keeps the values of a JSON key apart: a text from the number, boolean or object it reads like', () => {
    const values = [42, '42', true, 'true', [1, 2], '[1,2]', { a: 1 }, '{"a":1}', { $bytes: 2, hex: 'abcd' }, '0xabcd', 'plain', '', 'NULL'];
    const paths = values.map((value) => at(value, 'json')!);
    expect(new Set(paths).size).toBe(values.length);
    expect(paths.slice(0, 4)).toEqual(['c/t/id=42', 'c/t/id="\\"42\\""', 'c/t/id=true', 'c/t/id="\\"true\\""']);
    // Unquoted, what is left is the JSON text.
    for (const [i, value] of values.entries()) {
      const text = paths[i].slice('c/t/id='.length);
      expect(JSON.parse(text.startsWith('"') ? JSON.parse(text) : text)).toEqual(value);
    }
  });

  it('quotes text written like a number only where a number may stand too', () => {
    for (const text of ['42', '-1.5', '1e+21', 'Infinity']) {
      expect(at(text, 'any')).toBe(`c/t/id="${text}"`);
      expect(at(Number(text), 'any')).toBe(`c/t/id=${text}`);
      // A column of one type: big integers, decimals and dates come as text and stay as they are.
      expect(at(text)).toBe(`c/t/id=${text}`);
    }
    expect(at('007', 'any')).toBe('c/t/id=007');
    expect(at('2026-01-02', 'any')).toBe('c/t/id=2026-01-02');
  });

  it('knows the columns whose values need telling apart by their type', () => {
    expect(['json', 'jsonb', 'int8', 'numeric', 'text', 'uuid', null].map((type) => dbPathKeyHolds('postgres', type))).toEqual(['json', 'json', undefined, undefined, undefined, undefined, undefined]);
    expect([null, '', 'blob', 'any', 'integer', 'text', 'varchar(20)', 'decimal(10,2)', 'json'].map((type) => dbPathKeyHolds('sqlite', type))).toEqual(['any', 'any', 'any', 'any', undefined, undefined, undefined, undefined, undefined]);
    expect(dbPathKeyHolds('mysql', 'blob')).toBeUndefined();
  });

  it('writes dates, big integers, booleans and structured values without losing digits', () => {
    expect(at(new Date('2026-01-02T03:04:05.678Z'))).toBe('c/t/id=2026-01-02T03:04:05.678Z');
    expect(at('2026-01-02 03:04:05.123456+00')).toBe('c/t/id=2026-01-02 03:04:05.123456+00');
    expect(at(9007199254740993n)).toBe('c/t/id=9007199254740993');
    expect(at('9007199254740993')).toBe('c/t/id=9007199254740993');
    expect(at(true)).toBe('c/t/id=true');
    expect(at([1, 2])).toBe('c/t/id="[1,2]"');
  });
});

describe('tableDatabase', () => {
  it('means the main file for a SQLite table given without a database', () => {
    expect(tableDatabase('sqlite', null)).toBe('main');
    expect(tableDatabase('sqlite', 'archive')).toBe('archive');
    expect(tableDatabase('postgres', undefined)).toBeNull();
    expect(tableDatabase('mysql', 'shop')).toBe('shop');
  });
});
