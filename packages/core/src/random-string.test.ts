import { describe, expect, it } from 'vitest';
import { DEFAULT_RANDOM_STRING, LOOK_ALIKES, RANDOM_STRING_SETS, drawRandomStrings, planRandomString, unbiasedPick, type RandomStringOptions } from './random-string';

const plan = (options: Partial<RandomStringOptions> = {}) => planRandomString({ ...DEFAULT_RANDOM_STRING, ...options });
const none = { lowercase: false, uppercase: false, digits: false, symbols: false };

describe('the characters', () => {
  it('are lowercase, uppercase and digits by default, 32 of them', () => {
    const p = plan();
    expect(p.alphabet.join('')).toBe('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
    expect([p.length, p.count]).toEqual([32, 1]);
  });

  it('follow the selected types, each character once', () => {
    expect(plan({ ...none, symbols: true }).alphabet.join('')).toBe(RANDOM_STRING_SETS.symbols);
    const all = plan({ symbols: true, extra: 'aa#é✓é😀' });
    expect(new Set(all.alphabet).size).toBe(all.alphabet.length);
    // `a` and `#` already belong to a type, so they are neither doubled nor asked for as extra characters.
    expect(all.types.find((t) => t.type === 'extra')?.characters).toEqual(['é', '✓', '😀']);
  });

  it('leave out quotes, backslash and backtick from the symbols', () => {
    expect(RANDOM_STRING_SETS.symbols).not.toMatch(/["'`\\]/);
    expect(new Set(RANDOM_STRING_SETS.symbols).size).toBe(28);
  });

  it('leave out look-alikes from every type, the extra ones included', () => {
    const p = plan({ symbols: true, extra: '0é', excludeLookAlikes: true });
    expect(p.alphabet.filter((c) => LOOK_ALIKES.includes(c))).toEqual([]);
    expect(p.alphabet.length).toBe(26 + 26 + 10 + 28 + 1 - LOOK_ALIKES.length);
  });
});

describe('refusals', () => {
  it('an empty character set', () => {
    expect(() => plan(none)).toThrow(/No characters to pick from: select at least one type/);
    expect(() => plan({ ...none, extra: '0O', excludeLookAlikes: true })).toThrow(/No characters are left to pick from once the look-alikes are excluded/);
  });

  it('a length too short for one of each type', () => {
    expect(() => plan({ length: 3, symbols: true, requireEach: true })).toThrow('A length of 3 cannot hold one of each of the 4 selected types (lowercase, uppercase, digits, symbols): use 4 or more');
    expect(plan({ length: 4, symbols: true, requireEach: true }).types).toHaveLength(4);
    expect(plan({ length: 3, symbols: true }).types).toHaveLength(4);
  });

  it('a length or count out of bounds', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, 1025]) expect(() => plan({ length: bad })).toThrow(/length must be a whole number from 1 to 1024/);
    for (const bad of [0, 101]) expect(() => plan({ count: bad })).toThrow(/count must be a whole number from 1 to 100/);
  });

  it('extra characters that would not stand on their own', () => {
    for (const bad of ['a\nb', '\t', '\u0000', 'e\u0301', '\u200d', '\ud83d', '\u2028']) expect(() => plan({ extra: bad })).toThrow(/extra characters must be visible/);
    expect(() => plan({ extra: Array.from({ length: 101 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('') })).toThrow(/At most 100/);
    expect(plan({ extra: ' ' }).alphabet).toContain(' ');
  });
});

describe('the strength', () => {
  it('is length × log2(characters), rounded down', () => {
    expect(plan().strengthBits).toBe(190.5); // 32 × log2(62) = 190.534
    expect(plan({ ...none, extra: 'ab', length: 8 }).strengthBits).toBe(8);
    expect(plan({ ...none, extra: 'a', length: 1024 }).strengthBits).toBe(0);
    expect(plan({ length: 1024 }).strengthBits).toBe(6097); // 6097.09
  });

  it('counts only the strings that qualify when each type is required', () => {
    // Length 2 of digits and x: 121 strings, of which 0x to 9x and x0 to x9 qualify.
    expect(plan({ ...none, digits: true, extra: 'x', length: 2, requireEach: true }).strengthBits).toBe(4.3); // log2(20) = 4.32
    // One of each of the four types in four places: 4! × 26 × 26 × 10 × 28.
    expect(plan({ symbols: true, length: 4, requireEach: true }).strengthBits).toBe(Math.floor(Math.log2(24 * 26 * 26 * 10 * 28) * 10) / 10);
    expect(plan({ requireEach: true }).strengthBits).toBeLessThanOrEqual(plan().strengthBits);
  });
});

describe('unbiased picks', () => {
  it('give every index the same share of the source, over all of its values', () => {
    // Every value a byte can take, once each: exhaustive, so nothing here is left to chance.
    for (const n of [1, 2, 3, 10, 26, 62, 90, 129, 255, 256]) {
      const counts = new Array<number>(n).fill(0);
      let value = 0;
      const pick = unbiasedPick(() => {
        if (value === 256) throw new Error('used up');
        return value++;
      }, 256);
      try {
        for (;;) counts[pick(n)]++;
      } catch (err) {
        expect((err as Error).message).toBe('used up');
      }
      expect(new Set(counts)).toEqual(new Set([Math.floor(256 / n)]));
    }
  });

  it('draw again at the edge of a 32-bit source instead of wrapping around', () => {
    const limit = 2 ** 32 - (2 ** 32 % 62);
    const values = [2 ** 32 - 1, limit, limit - 1];
    expect(unbiasedPick(() => values.shift()!)(62)).toBe(61);
    expect(values).toEqual([]);
  });

  it('refuse a range they cannot cover', () => {
    for (const n of [0, 1.5, 257]) expect(() => unbiasedPick(() => 0, 256)(n)).toThrow(RangeError);
  });
});

describe('drawing', () => {
  it('makes every string with one of each type equally likely, wherever they stand', () => {
    const p = plan({ ...none, digits: true, extra: 'x', length: 2, requireEach: true });
    const n = p.alphabet.length;
    const seen = new Map<string, number>();
    let refused = 0;
    // Every pair of picks there is, once each. A pair that is thrown away asks for more, which ends the draw here.
    for (let pair = 0; pair < n * n; pair++) {
      const picks = [Math.floor(pair / n), pair % n];
      try {
        const [text] = drawRandomStrings(p, () => {
          const next = picks.shift();
          if (next === undefined) throw new Error('drawn again');
          return next;
        });
        seen.set(text, (seen.get(text) ?? 0) + 1);
      } catch {
        refused++;
      }
    }
    expect(seen.size).toBe(20);
    expect(new Set(seen.values())).toEqual(new Set([1]));
    expect(refused).toBe(n * n - 20);
    expect([...seen.keys()].filter((s) => s.startsWith('x'))).toHaveLength(10);
  });

  it('gives count strings of length characters, counting an emoji as one', () => {
    const texts = drawRandomStrings(plan({ ...none, extra: '😀', length: 3, count: 2 }), () => 0);
    expect(texts).toEqual(['😀😀😀', '😀😀😀']);
  });
});
