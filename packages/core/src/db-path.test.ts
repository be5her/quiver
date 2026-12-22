import { describe, expect, it } from 'vitest';
import { dbRowPath, dbTablePath } from './db-path';

const at = (value: unknown) => dbRowPath({ connection: 'c', table: 't' }, [{ column: 'id', value }]);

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

  it('writes null, and text that only looks like it apart', () => {
    expect(at(null)).toBe('c/t/id=NULL');
    expect(at(undefined)).toBe('c/t/id=NULL');
    expect(at('NULL')).toBe('c/t/id="NULL"');
  });

  it('writes binary as hex, and refuses one that is cut short', () => {
    expect(at({ $bytes: 3, hex: '0a1bff' })).toBe('c/t/id=0x0a1bff');
    expect(at('0x0a1bff')).toBe('c/t/id="0x0a1bff"');
    expect(at({ $bytes: 65, hex: 'ab'.repeat(64) })).toBeNull();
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
