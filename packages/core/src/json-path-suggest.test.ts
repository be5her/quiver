import { describe, expect, it } from 'vitest';
import { jsonPath, parseJsonPath } from './json-path';
import { MAX_JSON_PATH_SUGGESTIONS, suggestJsonPath } from './json-path-suggest';

const doc = {
  items: [
    { id: 1, name: 'A', owner: { id: 'u1', email: 'a@x' } },
    { id: 'two', tags: ['x', 'y'], 'odd key': true },
    { id: null, name: 'C' },
  ],
  itemCount: 3,
  meta: { next: null, 'with.dot': 1, "it's": 2, 'back\\slash': 3, 'say "hi"': 4, '1st': 5, 'line\nbreak': 6 },
  $ref: '#/x',
  empty: [],
};

/** Suggestions for a path with `|` where the caret is. */
function at(marked: string, root: unknown = doc) {
  const caret = marked.indexOf('|');
  const text = marked.replace('|', '');
  const result = suggestJsonPath(root, text, caret);
  return {
    ...result,
    labels: result.items.map((i) => i.label),
    /** The path after picking the suggestion with this label. */
    pick: (label: string) => {
      const item = result.items.find((i) => i.label === label);
      if (!item) throw new Error(`No ${label} in ${result.items.map((i) => i.label).join(', ')}`);
      return text.slice(0, item.from) + item.insert + text.slice(item.to);
    },
  };
}

describe('suggestJsonPath', () => {
  it('offers the keys at the caret with their types', () => {
    const root = at('$.|');
    expect(root.labels).toEqual(['items', 'itemCount', 'meta', '$ref', 'empty']);
    expect(root.complete).toBe(false);
    expect(root.items.map((i) => i.detail)).toEqual(['array', 'number', 'object', 'string', 'array']);
    expect(root.pick('items')).toBe('$.items');
    expect(at('$.items[0].|').labels).toEqual(['id', 'name', 'owner']);
    expect(at('$.items[-1].|').labels).toEqual(['id', 'name']);
    expect(at('$.items[0].owner.|').labels).toEqual(['id', 'email']);
  });

  it('gives the union of the keys of elements with different shapes', () => {
    const found = at('$.items[*].|');
    expect(found.labels).toEqual(['id', 'name', 'owner', 'tags', "['odd key']"]);
    expect(found.items[0].detail).toBe('number | string | null');
    expect(at('$.items.*.|').labels).toEqual(found.labels);
  });

  it('narrows by what is typed, keys that start with it first, whatever the case', () => {
    expect(at('$.it|').labels).toEqual(['items', 'itemCount']);
    expect(at('$.COUNT|').pick('itemCount')).toBe('$.itemCount');
    expect(at('$.|', { userId: 1, id: 2 }).labels).toEqual(['userId', 'id']);
    expect(at('$.i|', { userId: 1, id: 2 }).labels).toEqual(['id', 'userId']);
    expect(at('$.zzz|').items).toEqual([]);
  });

  it('writes keys that are no identifiers in brackets, in place of the dot, so they read back', () => {
    expect(at('$.items[1].odd|').pick("['odd key']")).toBe("$.items[1]['odd key']");
    expect(at('$.items[1].odd k|').pick("['odd key']")).toBe("$.items[1]['odd key']");
    expect(at('$..odd|').pick("['odd key']")).toBe("$..['odd key']");
    expect(at("$.meta['with|").pick("['with.dot']")).toBe("$.meta['with.dot']");
    expect(at('$.meta["with|').pick('["with.dot"]')).toBe('$.meta["with.dot"]');
    expect(at('$.meta[wi|').pick("['with.dot']")).toBe("$.meta['with.dot']");
    // A line break cannot be typed into a one-line path.
    expect(at('$.meta.|').labels).toHaveLength(6);
    for (const quote of ['.', '[', "['", '["']) {
      for (const item of at(`$.meta${quote}|`).items) {
        const path = `$.meta${quote}`.slice(0, item.from) + item.insert;
        expect(jsonPath(doc, path).length, path).toBeGreaterThan(0);
      }
    }
  });

  it('offers a wildcard and the indexes that exist after a bracket', () => {
    expect(at('$.items[|').labels).toEqual(['[*]', '[0]', '[1]', '[2]']);
    expect(at('$.items[|]').pick('[1]')).toBe('$.items[1]');
    expect(at('$.items[-|').labels).toEqual(['[-1]', '[-2]', '[-3]']);
    expect(at('$.items[7|').items).toEqual([]);
    expect(at('$.empty[|').items).toEqual([]);
    expect(at('$.items[0][|').labels).toEqual(["['id']", "['name']", "['owner']", '[*]']);
    const long = Array.from({ length: 1000 }, (_, i) => i);
    expect(at('$[12|', long).labels.slice(0, 4)).toEqual(['[12]', '[120]', '[121]', '[122]']);
    expect(at('$[0|', long).labels).toEqual(['[0]']);
    expect(at('$[|', long)).toMatchObject({ more: true, items: { length: MAX_JSON_PATH_SUGGESTIONS } });
  });

  it('offers array items in place of a dot that leads nowhere', () => {
    expect(at('$.items.|').labels).toEqual(['[*]', '[0]', '[-1]']);
    expect(at('$.items.|').pick('[*]')).toBe('$.items[*]');
  });

  it('offers keys at any depth after two dots', () => {
    expect(at('$..|').labels).toEqual(['items', 'itemCount', 'meta', '$ref', 'empty', 'next', "['with.dot']", "['it\\'s']", "['back\\\\slash']", "['say \"hi\"']", "['1st']", 'id', 'name', 'owner', 'tags', "['odd key']", 'email']);
    expect(at('$..em|').labels).toEqual(['empty', 'email', 'items', 'itemCount']);
    expect(at('$..owner.|').labels).toEqual(['id', 'email']);
    expect(at('$.items..e|').pick('email')).toBe('$.items..email');
    expect(at('$..[|').labels).toContain('[*]');
    expect(at('$..[|').labels).not.toContain('[0]');
    expect(at('$..*.|').labels).toContain('email');
  });

  it('takes a path without the leading $', () => {
    expect(at('it|').pick('items')).toBe('items');
    expect(at('items[0].o|').pick('owner')).toBe('items[0].owner');
    expect(at('.it|').pick('items')).toBe('.items');
    expect(at('odd|', { 'odd key': 1 }).pick("['odd key']")).toBe("['odd key']");
    // `$ref` on its own would be read as the root and "ref".
    expect(at('$re|').pick('$.$ref')).toBe('$.$ref');
    expect(at('[|', [1, 2]).labels).toEqual(['[*]', '[0]', '[1]']);
  });

  it('goes on after a finished path, as an option', () => {
    expect(at('$|')).toMatchObject({ complete: true, labels: ['.items', '.itemCount', '.meta', '.$ref', '.empty'] });
    expect(at('$.items|')).toMatchObject({ complete: true, labels: ['[*]', '[0]', '[-1]'] });
    expect(at('$.items[0]|').pick('.owner')).toBe('$.items[0].owner');
    expect(at('$.items[*]|').pick("['odd key']")).toBe("$.items[*]['odd key']");
    expect(at('$..owner|').labels).toEqual(['.id', '.email']);
    expect(at('$.itemCount|').items).toEqual([]);
    // A longer key first, then what follows the one typed; keys that only hold it are no longer of interest.
    expect(at('$.id|', { id: { a: 1 }, ids: 1, userId: 1 }).labels).toEqual(['ids', '.a']);
  });

  it('starts a path from an empty filter', () => {
    expect(at('|').pick('$.items')).toBe('$.items');
    expect(at(' | ', [1]).pick('$[*]')).toBe('$[*]');
    expect(at('|', 5).items).toEqual([]);
  });

  it('replaces the whole step the caret is in, and keeps the rest', () => {
    expect(at('$.it|xx[0].id').pick('items')).toBe('$.items[0].id');
    expect(at('$.|items[0]').pick('meta')).toBe('$.meta[0]');
    expect(at("$.meta['wi|xx'].a").pick("['with.dot']")).toBe("$.meta['with.dot'].a");
    expect(at("$.meta['wi|.a['b']").pick("['with.dot']")).toBe("$.meta['with.dot'].a['b']");
    expect(at('$.items[|0].id').pick('[*]')).toBe('$.items[*].id');
    expect(at('$.items|[0]').items).toEqual([]);
    expect(at('$.items[0]|.id').items).toEqual([]);
  });

  it('has nothing for a path it cannot read', () => {
    for (const path of ['$.items[?(@.id)].|', '$.items[0:2].|', '$.a b.|', '$...|', "$['a'x|", '$.items[0]x|', '$.nope.|', '$.itemCount.|', '|$.items']) expect(at(path).items, path).toEqual([]);
  });

  it('only gives paths that read back and select something', () => {
    const texts = ['', '$', '$.', '$..', '$[', '$..[', '.', '..', 'i', '$.items', '$.items.', '$.items[', '$.items[*]', '$.items[*].', '$.items[*][', '$.meta', '$.meta["', "$..['"];
    for (const text of texts) {
      const { items } = suggestJsonPath(doc, text, text.length);
      expect(items.length, text).toBeGreaterThan(0);
      for (const item of items) {
        const path = text.slice(0, item.from) + item.insert + text.slice(item.to);
        expect(() => parseJsonPath(path), path).not.toThrow();
        expect(jsonPath(doc, path).length, path).toBeGreaterThan(0);
      }
    }
  });

  it('stays quick on a big document and says the list is not whole', () => {
    const row = (i: number) => ({ id: i, nested: { deep: [{ a: i }, { b: i }] }, [`k${i % 500}`]: i });
    const big = { rows: Array.from({ length: 200_000 }, (_, i) => row(i)), last: 1 };
    const started = performance.now();
    const deep = at('$..|', big);
    // Shallow keys come first, also the ones after the big array.
    expect(deep.labels.slice(0, 2)).toEqual(['rows', 'last']);
    expect(deep.more).toBe(true);
    expect(at('$.rows[*].|', big).labels).toContain('nested');
    expect(at('$.rows[*].nested.deep[*].|', big).labels).toEqual(['a', 'b']);
    expect(at('$..*..*..|', big).items.length).toBeGreaterThan(0);
    expect(at('$.rows..|', big).labels.slice(0, 3)).toEqual(['id', 'nested', 'k0']);
    expect(at('$.rows[|', big).items).toHaveLength(MAX_JSON_PATH_SUGGESTIONS);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('leaves out keys too long to list, and says so', () => {
    const long = 'k'.repeat(5_000_000);
    const huge = { [long]: 1, ["'".repeat(5_000_000)]: 2, id: 3 };
    const started = performance.now();
    expect(at('$.|', huge)).toMatchObject({ labels: ['id'], more: true, exhausted: false });
    expect(at(`$['${long}']|`, huge).items).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('lists the keys of a very wide object once, not on every keystroke', () => {
    const wide = Object.fromEntries(Array.from({ length: 300_000 }, (_, i) => [`key${i}`, { v: i }]));
    at('$..|', wide);
    const started = performance.now();
    for (const path of ['$.k|', '$..k|', '$..v|', '$..z.|', '$.*.|']) at(path, wide);
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it('says when it stopped before the end, so nothing is picked by default', () => {
    const rows = Array.from({ length: 60_000 }, (_, i) => (i === 59_000 ? { error: 1 } : { errorCode: 1 }));
    expect(at('$.rows[*].error|', { rows })).toMatchObject({ complete: false, exhausted: true });
    expect(at('$.rows[*].error|', { rows: rows.slice(0, 10) })).toMatchObject({ exhausted: false });
  });

  it('shows the invisible characters of a key, and writes the key itself', () => {
    const odd = { 'a\u202eb': 1, 'id\u0000': 2 };
    const { items, labels } = at('$.|', odd);
    expect(labels).toEqual(["['a\\u202eb']", "['id\\u0000']"]);
    for (const s of items) expect(jsonPath(odd, `$${s.insert}`)).toHaveLength(1);
  });

  it('replaces an unquoted key in brackets up to the closing one', () => {
    expect(at('$.meta[with|.dot]').pick("['with.dot']")).toBe("$.meta['with.dot']");
    const started = performance.now();
    at(`$.meta[|${' '.repeat(9000)}`);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
