import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cliHealthProof, cliHealthProven, newCliChallenge, validCliPort } from './cli-proof';

describe('CLI health proof', () => {
  it('is the HMAC-SHA256 of the challenge keyed with the token, and checks out only for that token and challenge', () => {
    const challenge = newCliChallenge();
    expect(challenge).toMatch(/^[0-9a-f]{32}$/);
    const proof = cliHealthProof('tok', challenge);
    expect(proof).toBe(createHmac('sha256', 'tok').update(challenge).digest('hex'));
    expect(cliHealthProven(proof, 'tok', challenge)).toBe(true);
    expect(cliHealthProven(proof, 'other', challenge)).toBe(false);
    expect(cliHealthProven(proof, 'tok', newCliChallenge())).toBe(false);
  });

  it('gives no proof without a token or for a challenge that is not 16 bytes of hex, and refuses a missing or malformed proof', () => {
    expect(cliHealthProof('', newCliChallenge())).toBeNull();
    for (const bad of [null, undefined, '', 'abc', 'g'.repeat(32), 'a'.repeat(33), 'A'.repeat(32)]) expect(cliHealthProof('tok', bad)).toBeNull();
    const challenge = newCliChallenge();
    for (const proof of [undefined, null, 42, '', 'zz', cliHealthProof('tok', challenge)!.toUpperCase(), `${cliHealthProof('tok', challenge)}00`]) {
      expect(cliHealthProven(proof, 'tok', challenge)).toBe(false);
    }
  });

  it('takes only an integer port from 1 to 65535', () => {
    for (const port of [1, 7411, 65535]) expect(validCliPort(port)).toBe(true);
    for (const port of [0, -1, 65536, 1.5, '7411', NaN, null, undefined]) expect(validCliPort(port)).toBe(false);
  });
});
