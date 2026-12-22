export type QuiverErrorCode =
  | 'NO_WORKSPACE'
  | 'UNKNOWN_COMMAND'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'MUTATION_BLOCKED'
  | 'REQUEST_FAILED'
  /** An HTTP request was stopped with api.request.cancel. */
  | 'REQUEST_CANCELLED'
  | 'UNRESOLVED_VARIABLES'
  /** The Teleport certificate is missing or expired; the UI offers "Log in again". */
  | 'TELEPORT_LOGIN_REQUIRED'
  /** A service reached through a web sign-in (Grafana) has no live session on this machine; the UI offers "Sign in". */
  | 'SIGN_IN_REQUIRED'
  /** A service reached with a per-machine credential (a Metabase API key) has none stored here; the UI opens the connection. */
  | 'AUTH_REQUIRED'
  /** The service refused the stored credential. */
  | 'AUTH_FAILED'
  /** A database statement was stopped with db.query.cancel. */
  | 'QUERY_CANCELLED'
  /** A row edit matched a number of rows other than one; the transaction was rolled back. */
  | 'CONFLICT'
  /** The target cannot do this, e.g. a queue broker with no purge, or a driver not built yet. */
  | 'NOT_SUPPORTED'
  /** A stored secret is encrypted for the Quiver app on this machine, and this host cannot read it (the headless CLI). */
  | 'SECRET_UNAVAILABLE'
  /** A VictoriaLogs server queried directly refused the connection's credentials (401 or 403). */
  | 'LOGS_AUTH_FAILED'
  /** A VictoriaLogs server queried directly could not be reached. */
  | 'LOGS_UNREACHABLE'
  | 'INTERNAL';

export interface ErrorPayload {
  code: QuiverErrorCode;
  message: string;
  details?: unknown;
}

export class QuiverError extends Error {
  readonly code: QuiverErrorCode;
  readonly details?: unknown;

  constructor(code: QuiverErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'QuiverError';
    this.code = code;
    this.details = details;
  }

  toJSON(): ErrorPayload {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function toErrorPayload(err: unknown): ErrorPayload {
  if (err instanceof QuiverError) return err.toJSON();
  if (err instanceof Error) return { code: 'INTERNAL', message: err.message };
  return { code: 'INTERNAL', message: String(err) };
}

/**
 * Turning the TLS certificate check off is the user's call, made in Quiver: an agent's call is refused when it sets
 * `insecure` or names a saved item (a request, a collection, a connection, a server) that has it, even with mutations
 * allowed, since the saved file comes from whoever wrote the repository.
 */
export const INSECURE_REFUSAL =
  'Turning off the TLS certificate check (insecure) is for the user to do in Quiver: agents can neither set it nor use a saved request, collection, connection or server that has it set. Ask the user to do this from the Quiver window.';

/** Refuses an agent's (`caller` 'mcp') call that would accept invalid certificates; anyone else's goes on. */
export function refuseInsecureForAgent(caller: string, insecure: boolean | undefined): void {
  if (caller === 'mcp' && insecure) throw new QuiverError('INVALID_INPUT', INSECURE_REFUSAL);
}
