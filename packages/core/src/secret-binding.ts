import { dbAcceptsAnyCertificate, dbExtraCaPath, defaultPort, type DbConnection } from './models/db';
import { normalizeVictoriaLogsUrl, type LogsConnection } from './models/logs';
import { normalizeMetabaseUrl, type MetabaseConnection } from './models/metabase';
import type { QueueConnection } from './models/queues';
import { originOf } from './origin';
import { rabbitManagementUrl } from './queues-rabbit';
import { sqsSecretBinding } from './queues-sqs';

/**
 * Where a stored secret goes: a connection's definition is committed, so a pulled change (or an agent's edit) can
 * point it at another server. A secret the user stores is bound on this machine to the target it was saved for (an
 * auto-run approval of kind `db-secret`, `logs-secret`, `metabase-secret` or `queue-secret` holding the hash of one of
 * these specs), and is only sent while the connection still points there. Each spec is what decides where the secret
 * lands, normalised so that writing the same address differently (case, a default port, broker order) is the same
 * target. Null when the connection has no target a secret could go to.
 */

/**
 * A database connection's address, its `{{variables}}` resolved: kind, host, port (the kind's default when unset), TLS,
 * whether TLS skips the certificate check, the extra CA file it trusts (its path as saved and `caSha256`, the SHA-256 of
 * its content, so a swapped file counts as another target), and the way in. `sslInsecure` and the CA are only in the
 * spec while they take effect (`dbAcceptsAnyCertificate`, `dbExtraCaPath`), so the bindings recorded before the options
 * existed (hashed without them) still match a connection that verifies against the default CAs. SQLite has no password: null.
 */
export function dbSecretTarget(c: Pick<DbConnection, 'kind' | 'host' | 'port' | 'ssl' | 'access'> & Partial<Pick<DbConnection, 'sslInsecure' | 'sslCa'>>, caSha256?: string | null): unknown {
  if (c.kind === 'sqlite') return null;
  const ca = dbExtraCaPath(c);
  return {
    kind: c.kind,
    host: c.host.trim().toLowerCase(),
    port: c.port || defaultPort(c.kind),
    ssl: c.ssl,
    ...(dbAcceptsAnyCertificate(c) ? { sslInsecure: true } : {}),
    ...(ca ? { sslCa: ca, sslCaSha256: caSha256 ?? null } : {}),
    access: c.access,
  };
}

/** A direct VictoriaLogs connection's origin and the way it authenticates. Null without an http(s) address. */
export function logsSecretTarget(c: Pick<LogsConnection, 'url' | 'auth'>): unknown {
  const origin = originOf(normalizeVictoriaLogsUrl(c.url));
  return origin ? { origin, auth: c.auth } : null;
}

/** A Metabase API key connection's origin. Null without an http(s) address. */
export function metabaseSecretTarget(c: Pick<MetabaseConnection, 'url'>): unknown {
  const origin = originOf(normalizeMetabaseUrl(c.url));
  return origin ? { origin } : null;
}

/**
 * A queue connection's broker: SQS the endpoint's origin (or AWS) and the region; Kafka the brokers (lower-cased,
 * sorted), TLS and the SASL mechanism and user; RabbitMQ the AMQP host (an IPv6 one without brackets) and port (5672,
 * or 5671 with TLS), TLS, the virtual host (`/` when empty) and the management API's origin, which gets the same
 * password. An SQS endpoint that is no http(s) URL and the in-memory broker: null.
 */
export function queueSecretTarget(c: QueueConnection): unknown {
  switch (c.kind) {
    case 'sqs': {
      const at = sqsSecretBinding(c);
      return at ? { kind: 'sqs', at } : null;
    }
    case 'kafka':
      return {
        kind: 'kafka',
        brokers: [...new Set(c.brokers.map((b) => b.trim().toLowerCase()).filter(Boolean))].sort(),
        ssl: c.ssl,
        sasl: c.sasl,
        username: c.sasl === 'none' ? '' : c.username,
      };
    case 'rabbit': {
      let management: string | null;
      try {
        management = originOf(rabbitManagementUrl(c));
      } catch {
        management = null;
      }
      // As the driver dials: an IPv6 host without its brackets, and no vhost the default `/`.
      const host = c.host.trim().replace(/^\[|\]$/g, '').toLowerCase();
      return { kind: 'rabbit', host, port: c.port ?? (c.ssl ? 5671 : 5672), ssl: c.ssl, vhost: c.vhost || '/', management };
    }
    default:
      return null;
  }
}

/**
 * The stored secrets a queue connection's driver uses with these settings, by name: Kafka the `password` only with
 * SASL; SQS `secretAccessKey` and `sessionToken` only with an access key (a profile or the default chain takes none);
 * RabbitMQ the `password` always (the driver sends a stored one with an empty user name too); the in-memory broker none. Others stored
 * for the connection are leftovers of other settings, neither sent nor checked against the binding.
 */
export function queueSecretsUsed(c: QueueConnection): string[] {
  switch (c.kind) {
    case 'kafka':
      return c.sasl === 'none' ? [] : ['password'];
    case 'sqs':
      return c.accessKeyId.trim() ? ['secretAccessKey', 'sessionToken'] : [];
    case 'rabbit':
      return ['password'];
    default:
      return [];
  }
}
