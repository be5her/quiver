import { QuiverError } from './errors';

// Random strings: which characters they are drawn from, how each one is picked without bias, and how strong the result
// is. Pure: the source of randomness is handed in (Node's in `node/random-string.ts`), so every rule here is testable.

export const RANDOM_STRING_MAX_LENGTH = 1024;
export const RANDOM_STRING_MAX_COUNT = 100;
/** Characters of the user's own, at most. */
export const RANDOM_STRING_MAX_EXTRA = 100;
export const RANDOM_STRING_MAX_SEED = 1024;

/** The built-in types, in the order their characters are lined up (a seeded string depends on it, so it never changes). */
export const RANDOM_STRING_SETS = {
  lowercase: 'abcdefghijklmnopqrstuvwxyz',
  uppercase: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digits: '0123456789',
  /** ASCII punctuation without quotes, backslash and backtick, which are the ones that end or escape a quoted string. */
  symbols: '!#$%&()*+,-./:;<=>?@[]^_{|}~',
} as const;

/** The characters `excludeLookAlikes` leaves out, wherever they come from. */
export const LOOK_ALIKES = '0Oo1lI|';

export type RandomStringType = keyof typeof RANDOM_STRING_SETS | 'extra';

export interface RandomStringOptions {
  length: number;
  count: number;
  lowercase: boolean;
  uppercase: boolean;
  digits: boolean;
  symbols: boolean;
  /** Characters of the user's own, beside the selected types. */
  extra: string;
  excludeLookAlikes: boolean;
  /** Every string holds at least one character of each selected type. */
  requireEach: boolean;
}

export const DEFAULT_RANDOM_STRING: RandomStringOptions = {
  length: 32,
  count: 1,
  lowercase: true,
  uppercase: true,
  digits: true,
  symbols: false,
  extra: '',
  excludeLookAlikes: false,
  requireEach: false,
};

export interface RandomStringPlan {
  length: number;
  count: number;
  requireEach: boolean;
  /** The types that contribute characters, each with its own: no character is in two of them. */
  types: { type: RandomStringType; characters: string[] }[];
  /** Every character a string may hold, once. */
  alphabet: string[];
  /** The strength of one string when every pick is random: log2 of how many different strings can come out, rounded down to a tenth. */
  strengthBits: number;
}

/** Picks a whole number from 0 up to, not including, `n`, each equally likely. */
export type PickIndex = (n: number) => number;

/** The user's own characters, one per code point; what would not show up as one character in the string is refused. */
function extraCharacters(extra: string): string[] {
  const characters = [...new Set(extra)];
  // Control and format characters, lone surrogates, line breaks, and marks that combine with the character before them.
  if (characters.some((c) => /[\p{Cc}\p{Cf}\p{Cs}\p{M}\p{Zl}\p{Zp}]/u.test(c))) {
    throw new QuiverError('INVALID_INPUT', 'The extra characters must be visible characters or spaces: no line breaks, tabs, control characters or combining marks');
  }
  if (characters.length > RANDOM_STRING_MAX_EXTRA) throw new QuiverError('INVALID_INPUT', `At most ${RANDOM_STRING_MAX_EXTRA} different extra characters`);
  return characters;
}

/** Works out the characters and the strength, and refuses options no string can satisfy. Generates nothing. */
export function planRandomString(options: RandomStringOptions): RandomStringPlan {
  const { length, count, requireEach } = options;
  const whole = (value: number, max: number) => Number.isInteger(value) && value >= 1 && value <= max;
  if (!whole(length, RANDOM_STRING_MAX_LENGTH)) throw new QuiverError('INVALID_INPUT', `The length must be a whole number from 1 to ${RANDOM_STRING_MAX_LENGTH}`);
  if (!whole(count, RANDOM_STRING_MAX_COUNT)) throw new QuiverError('INVALID_INPUT', `The count must be a whole number from 1 to ${RANDOM_STRING_MAX_COUNT}`);

  const taken = new Set<string>(options.excludeLookAlikes ? LOOK_ALIKES : '');
  const types: RandomStringPlan['types'] = [];
  const add = (type: RandomStringType, characters: Iterable<string>) => {
    // A character counts once, with the first type that has it, or it would come up more often than the others.
    const own = [...characters].filter((c) => !taken.has(c));
    for (const c of own) taken.add(c);
    if (own.length) types.push({ type, characters: own });
  };
  for (const type of Object.keys(RANDOM_STRING_SETS) as (keyof typeof RANDOM_STRING_SETS)[]) if (options[type]) add(type, RANDOM_STRING_SETS[type]);
  add('extra', extraCharacters(options.extra));

  if (!types.length) {
    throw new QuiverError(
      'INVALID_INPUT',
      options.excludeLookAlikes && options.extra
        ? 'No characters are left to pick from once the look-alikes are excluded: select a type of character, or add others'
        : 'No characters to pick from: select at least one type of character, or add your own',
    );
  }
  if (requireEach && length < types.length) {
    throw new QuiverError('INVALID_INPUT', `A length of ${length} cannot hold one of each of the ${types.length} selected types (${types.map((t) => t.type).join(', ')}): use ${types.length} or more`);
  }
  const alphabet = types.flatMap((t) => t.characters);
  const possible = requireEach
    ? stringsWithEach(
        types.map((t) => t.characters.length),
        length,
      )
    : BigInt(alphabet.length) ** BigInt(length);
  return { length, count, requireEach, types, alphabet, strengthBits: Math.floor(log2(possible) * 10) / 10 };
}

/** How many strings of `length` hold at least one character of every type, by inclusion and exclusion over the types left out. */
function stringsWithEach(sizes: number[], length: number): bigint {
  const all = sizes.reduce((sum, n) => sum + n, 0);
  let total = 0n;
  for (let left = 0; left < 1 << sizes.length; left++) {
    const out = sizes.filter((_, i) => left & (1 << i));
    const strings = BigInt(all - out.reduce((sum, n) => sum + n, 0)) ** BigInt(length);
    total += out.length % 2 ? -strings : strings;
  }
  return total;
}

/** log2 of a whole number of any size, from its leading 48 bits: never above the true value by more than a double's rounding. */
function log2(value: bigint): number {
  const hex = value.toString(16);
  const head = hex.slice(0, 12);
  return Math.log2(parseInt(head, 16)) + (hex.length - head.length) * 4;
}

/**
 * Turns a source of whole numbers below `range`, each equally likely, into unbiased picks: numbers from the incomplete
 * last run of `n` are thrown away and drawn again, since a plain remainder would favour the first characters.
 */
export function unbiasedPick(next: () => number, range = 2 ** 32): PickIndex {
  return (n) => {
    if (!Number.isInteger(n) || n < 1 || n > range) throw new RangeError(`Cannot pick one of ${n}`);
    const limit = range - (range % n);
    let value = next();
    while (value >= limit) value = next();
    return value % n;
  };
}

/**
 * The strings of a plan. With `requireEach`, a string that misses a type is thrown away as a whole and drawn again, so
 * every string that qualifies is equally likely; putting one of each type in and shuffling would not be uniform.
 */
export function drawRandomStrings(plan: RandomStringPlan, pick: PickIndex): string[] {
  const typeOf = plan.types.flatMap((t, i) => t.characters.map(() => i));
  return Array.from({ length: plan.count }, () => {
    for (;;) {
      const picked = Array.from({ length: plan.length }, () => pick(plan.alphabet.length));
      if (plan.requireEach && new Set(picked.map((i) => typeOf[i])).size < plan.types.length) continue;
      return picked.map((i) => plan.alphabet[i]).join('');
    }
  });
}
