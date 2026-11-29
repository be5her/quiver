import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * The `quiver` command line finds the app through an endpoint file (port, pid) and a token file. A file left behind by
 * a crash names a port another local process may have taken since, so before the CLI sends the token or any input it
 * asks `GET /health?challenge=<hex>` and the app answers with `proof`, an HMAC-SHA256 of the challenge keyed with the
 * CLI token: only a process that holds this run's token can answer it, and the token itself never crosses.
 */

const CHALLENGE = /^[0-9a-f]{32}$/;
const PROOF = /^[0-9a-f]{64}$/;

/** A fresh challenge: 16 random bytes as hex. */
export function newCliChallenge(): string {
  return randomBytes(16).toString('hex');
}

/** The proof for a challenge (hex), or null when there is no token or the challenge is not 16 bytes of hex. */
export function cliHealthProof(token: string, challenge: string | null | undefined): string | null {
  if (!token || typeof challenge !== 'string' || !CHALLENGE.test(challenge)) return null;
  return createHmac('sha256', token).update(challenge).digest('hex');
}

/** Whether a `/health` answer's `proof` is the one for this token and challenge, compared in constant time. */
export function cliHealthProven(proof: unknown, token: string, challenge: string): boolean {
  const expected = cliHealthProof(token, challenge);
  if (!expected || typeof proof !== 'string' || !PROOF.test(proof)) return false;
  return timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(expected, 'hex'));
}

/** Whether an endpoint file's port is one to connect to: an integer from 1 to 65535. */
export function validCliPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}
