import { createHmac, randomInt } from 'node:crypto';
import { drawRandomStrings, unbiasedPick, type PickIndex, type RandomStringPlan } from '../random-string';

/** Names the seeded generator, version included: another algorithm would need another label, so old seeds keep their strings. */
const SEEDED_LABEL = 'quiver.random.string.v1';

/**
 * Deterministic picks from a seed, the same on every platform: an HMAC-SHA-256 counter stream. Block i (0, 1, 2, …) is
 * HMAC-SHA-256(key: the seed as UTF-8, message: `quiver.random.string.v1:<i>` in ASCII, i in decimal); each block is read
 * as eight big-endian 32-bit numbers, and `unbiasedPick` turns those into picks. Anyone with the seed can repeat it.
 */
export function seededPick(seed: string): PickIndex {
  let block = Buffer.alloc(0);
  let at = 0;
  let index = 0;
  return unbiasedPick(() => {
    if (at === block.length) {
      block = createHmac('sha256', Buffer.from(seed, 'utf8')).update(`${SEEDED_LABEL}:${index++}`, 'ascii').digest();
      at = 0;
    }
    const value = block.readUInt32BE(at);
    at += 4;
    return value;
  });
}

/** The strings of a plan: from the system's cryptographic random source (`crypto.randomInt`, itself unbiased), or from a seed. */
export function generateRandomStrings(plan: RandomStringPlan, seed?: string): string[] {
  return drawRandomStrings(plan, seed === undefined ? (n) => randomInt(n) : seededPick(seed));
}
