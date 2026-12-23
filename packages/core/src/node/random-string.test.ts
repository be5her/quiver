import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RANDOM_STRING, planRandomString, type RandomStringOptions } from '../random-string';
import { generateRandomStrings } from './random-string';

afterEach(() => vi.restoreAllMocks());

const generate = (options: Partial<RandomStringOptions> = {}, seed?: string) => generateRandomStrings(planRandomString({ ...DEFAULT_RANDOM_STRING, ...options }), seed);
const all = { lowercase: true, uppercase: true, digits: true, symbols: true };
const digitsOnly = { lowercase: false, uppercase: false };

describe('seeded strings', () => {
  // Fixed vectors, computed with a separate implementation of the documented algorithm (Python's hmac). They may never
  // change: a seed has to give the same strings in every version and on every platform.
  it.each<[string, string, Partial<RandomStringOptions>, string[]]>([
    ['the default options', 'quiver', {}, ['BEhWTej0esraD1JOLCKwYJDDhN9lBKuT']],
    ['several strings, read on from one stream', 'quiver', { length: 12, count: 3 }, ['BEhWTej0esra', 'D1JOLCKwYJDD', 'hN9lBKuTaDfX']],
    ['a seed and extra characters outside ASCII', 'héllo ✓', { ...digitsOnly, length: 40, extra: 'é✓😀' }, ['5✓6748475✓4✓97270é05✓689561😀9383é55✓3583']],
    ['one of each type without look-alikes', '42', { ...all, length: 4, count: 4, excludeLookAlikes: true, requireEach: true }, [':fC9', 'Sw3^', '[cE3', 'Ui$6']],
    ['digits only', 'test', { ...digitsOnly, length: 6, count: 2 }, ['696934', '237033']],
  ])('%s', (_name, seed, options, expected) => {
    expect(generate(options, seed)).toEqual(expected);
    expect(generate(options, seed)).toEqual(expected);
  });

  it('differ for another seed, a seed with a trailing space included', () => {
    expect(new Set(['quiver', 'quiver ', 'Quiver', ''].map((seed) => generate({}, seed)[0])).size).toBe(4);
  });

  it('spread evenly over the characters (one fixed seed, so the same count every run)', () => {
    const text = generate({ ...digitsOnly, length: 1000, count: 100 }, 'spread').join('');
    const counts = [...'0123456789'].map((d) => text.split(d).length - 1);
    const chiSquare = counts.reduce((sum, c) => sum + (c - 10_000) ** 2 / 10_000, 0);
    expect(chiSquare).toBeLessThan(27.9); // 9 degrees of freedom, p = 0.001
  });
});

describe('strings without a seed', () => {
  it('come from the cryptographic source, never from Math.random', () => {
    const math = vi.spyOn(Math, 'random');
    const texts = generate({ count: 100 });
    expect(math).not.toHaveBeenCalled();
    expect(new Set(texts).size).toBe(100);
    expect(texts.every((t) => /^[A-Za-z0-9]{32}$/.test(t))).toBe(true);
  });

  it('hold one of each type when asked, at the shortest length that can', () => {
    for (const text of generate({ ...all, length: 4, count: 100, requireEach: true })) {
      expect([/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].every((type) => type.test(text))).toBe(true);
    }
  });
});
