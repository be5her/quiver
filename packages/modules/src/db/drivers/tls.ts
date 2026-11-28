import { connect as netConnect, isIP, type Socket } from 'node:net';
import { checkServerIdentity, getCACertificates, rootCertificates, type PeerCertificate } from 'node:tls';
import { QuiverError, type DbConnection } from '@quiver/core';

/**
 * A connection as a driver dials it. When a command tunnel (`ssh -L`, `kubectl port-forward`) has the driver dial
 * 127.0.0.1, `tlsHost` keeps the host as saved: the server's certificate names that one, not the loopback address.
 * `tlsCa` is the content of the connection's CA file (`sslCa`, read by the host before dialling), trusted on top of
 * the default list.
 */
export type DialConnection = DbConnection & { tlsHost?: string; tlsCa?: string };

/** A host without the brackets of an IPv6 literal (`[::1]` is `::1`), as sockets and the identity check take it. */
function bare(host: string): string {
  return host.trim().replace(/^\[|\]$/g, '');
}

/** The host the certificate must name: the saved one when a tunnel rewrote the dialled host, else the dialled host. */
export function tlsIdentityHost(c: Pick<DialConnection, 'host' | 'tlsHost'>): string {
  return bare(c.tlsHost?.trim() || c.host);
}

/** A name the certificate of a remote server will not hold: the loopback address, or none. */
function loopbackName(host: string): boolean {
  return !host || /^(127\.|::1$|0:0:0:0:0:0:0:1$|localhost$)/i.test(host);
}

/** A tunnel stands between the driver and the server: the dialled host is not the one the certificate names. */
function tunnelled(c: Pick<DialConnection, 'host' | 'tlsHost'>): boolean {
  return c.tlsHost !== undefined && c.tlsHost.trim() !== '' && tlsIdentityHost(c) !== bare(c.host);
}

let trusted: string[] | undefined | null = null;

/**
 * The certificate authorities a verified connection trusts: Node's bundled ones and the operating system's store
 * (a company CA installed on the machine), read once. Undefined (Node's defaults) when the store cannot be read.
 */
export function trustedCas(): string[] | undefined {
  if (trusted !== null) return trusted;
  try {
    trusted = [...new Set([...getCACertificates('default'), ...getCACertificates('system')])];
  } catch {
    trusted = undefined;
  }
  return trusted;
}

/** The CAs to trust: the default list, plus the connection's own CA file when it has one (in addition, never instead). */
function withOwnCa(ca: string[] | undefined, c: Pick<DialConnection, 'tlsCa'>): string[] | undefined {
  if (!c.tlsCa) return ca;
  return [...(ca ?? rootCertificates), c.tlsCa];
}

/** The TLS options pg and ioredis pass to `tls.connect`: verify the chain and the host name, through a tunnel against the saved host. */
interface VerifiedTls {
  rejectUnauthorized: true;
  ca?: string[];
  servername?: string;
  checkServerIdentity?: (host: string, cert: PeerCertificate) => Error | undefined;
}

function verifiedTls(c: DialConnection, base: string[] | undefined): VerifiedTls {
  const ca = withOwnCa(base, c);
  const options: VerifiedTls = { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
  if (!tunnelled(c)) return options;
  const name = tlsIdentityHost(c);
  // SNI carries a host name, never an IP address (RFC 6066); the identity check takes either.
  if (!isIP(name)) options.servername = name;
  options.checkServerIdentity = (_dialled, cert) => checkServerIdentity(name, cert);
  return options;
}

/**
 * pg's `ssl`: false when TLS is off (said explicitly: left undefined, pg reads `PGSSLMODE` from the environment),
 * the unverified opt-out, or a verified connection. pg sets `servername` from a host that is not an IP itself.
 */
export function postgresSsl(c: DialConnection, ca = trustedCas()): false | { rejectUnauthorized: false } | VerifiedTls {
  if (!c.ssl) return false;
  if (c.sslInsecure) return { rejectUnauthorized: false };
  return verifiedTls(c, ca);
}

/** ioredis's `tls`: undefined when TLS is off. ioredis passes it to `tls.connect` with host and port, so SNI is set here. */
export function redisTls(c: DialConnection, ca = trustedCas()): undefined | { rejectUnauthorized: false } | VerifiedTls {
  if (!c.ssl) return undefined;
  if (c.sslInsecure) return { rejectUnauthorized: false };
  const options = verifiedTls(c, ca);
  const name = tlsIdentityHost(c);
  if (!options.servername && !isIP(name)) options.servername = name;
  return options;
}

export interface MySqlDial {
  /** What mysql2 is given as host: it names the server for SNI and the identity check. */
  host: string;
  ssl: undefined | { rejectUnauthorized: boolean; verifyIdentity?: boolean; ca?: string[] };
  /** Through a tunnel: the socket to 127.0.0.1 and the tunnel's port, since `host` is the saved server then. */
  stream?: () => Socket;
}

/**
 * mysql2's host, `ssl` and stream. mysql2 (3.x, `lib/base/connection.js` `startTLS`) only checks the host name with
 * `verifyIdentity`, and then with Node's `checkServerIdentity` against `servername`, which it sets from its `host`
 * option unless that is an IP address. It takes no `servername` or `checkServerIdentity` of ours. So:
 * - a named server, direct: its host, as mysql2 does it;
 * - a named server through a tunnel: the saved host as mysql2's host (it names the server) and a stream that dials the tunnel;
 * - a server saved as an IP address, direct or through a tunnel: with no servername Node checks the certificate
 *   against the socket's `_host`, which a socket opened on an already resolved address leaves unset, so Node would
 *   check "localhost". Our stream opens the socket and sets `_host` to the saved address, so that address is checked.
 *   `tls.test.ts` runs a real handshake to hold Node to this.
 * mysql2 is always given the host without IPv6 brackets: it would take `[::1]` for a host name and send it as SNI.
 */
export function mysqlDial(c: DialConnection, port: number, ca = trustedCas()): MySqlDial {
  const dialled = bare(c.host);
  if (!c.ssl) return { host: dialled, ssl: undefined };
  if (c.sslInsecure) return { host: dialled, ssl: { rejectUnauthorized: false } };
  const trusted = withOwnCa(ca, c);
  const ssl = { rejectUnauthorized: true, verifyIdentity: true, ...(trusted ? { ca: trusted } : {}) };
  const name = tlsIdentityHost(c);
  const ip = isIP(name) !== 0;
  if (!tunnelled(c) && !ip) return { host: dialled, ssl };
  return {
    host: tunnelled(c) && !ip ? name : dialled,
    ssl,
    stream: () => {
      const socket = netConnect(port, dialled);
      socket.setNoDelay(true);
      // Read by Node's TLS client as the name to check when there is no servername (see above).
      if (ip) (socket as Socket & { _host: string | null })._host = name;
      return socket;
    },
  };
}

const TLS_REASONS: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: 'it is self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'it is signed by a self-signed certificate authority this machine does not trust',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'it is not signed by a certificate authority this machine trusts',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'it is not signed by a certificate authority this machine trusts',
  UNABLE_TO_GET_ISSUER_CERT: 'it is not signed by a certificate authority this machine trusts',
  CERT_HAS_EXPIRED: 'it has expired',
  CERT_NOT_YET_VALID: 'it is not valid yet',
  ERR_TLS_CERT_ALTNAME_INVALID: 'it is not issued for this host name',
  HOSTNAME_MISMATCH: 'it is not issued for this host name',
};

const TLS_MESSAGES: [RegExp, string][] = [
  [/self[- ]signed certificate in certificate chain/i, 'SELF_SIGNED_CERT_IN_CHAIN'],
  [/self[- ]signed certificate/i, 'DEPTH_ZERO_SELF_SIGNED_CERT'],
  [/unable to verify the first certificate/i, 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
  [/unable to get (local )?issuer certificate/i, 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'],
  [/certificate has expired/i, 'CERT_HAS_EXPIRED'],
  [/certificate is not yet valid/i, 'CERT_NOT_YET_VALID'],
  [/Hostname\/IP does not match certificate|does not match certificate's altnames/i, 'ERR_TLS_CERT_ALTNAME_INVALID'],
];

/** The TLS verification failure behind a driver's error (Node's own, or a driver's wrapper of it), by code. Null for any other error. */
export function tlsFailureCode(err: unknown): string | null {
  for (let e: unknown = err, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && code in TLS_REASONS) return code;
    const message = (e as { message?: unknown }).message;
    if (typeof message === 'string') for (const [pattern, known] of TLS_MESSAGES) if (pattern.test(message)) return known;
  }
  return null;
}

/**
 * One message for a server certificate that failed verification, whatever the driver: why, that nothing was sent
 * (the handshake stops before the password), the CA file for a private or a provider's CA, and the option that turns
 * the check off for this connection. Through a command tunnel with no server name (the host still 127.0.0.1, as the
 * form saved it before the field existed) it says to fill that in. Null when `err` is no such failure.
 */
export function explainTlsFailure(err: unknown, c: Pick<DialConnection, 'host' | 'tlsHost' | 'tlsCa'>): QuiverError | null {
  const code = tlsFailureCode(err);
  if (!code) return null;
  const host = tlsIdentityHost(c);
  const why = code === 'ERR_TLS_CERT_ALTNAME_INVALID' || code === 'HOSTNAME_MISMATCH' ? `it is not issued for ${host}` : TLS_REASONS[code];
  const serverName =
    c.tlsHost !== undefined && loopbackName(host)
      ? ` Through the command tunnel the certificate is checked against "Server name (for the certificate)", which is ${host || 'empty'} now: fill in the name of the server the tunnel leads to.`
      : '';
  const ca = c.tlsCa ? ' It was checked against the CA file of the connection too.' : " If the server uses a private or a provider's certificate authority, choose its CA file under Use TLS.";
  return new QuiverError(
    'REQUEST_FAILED',
    `The server's TLS certificate could not be verified: ${why}. Nothing was sent to the server, the password included.${serverName}${ca} If you trust this server, tick "Accept any certificate (not verified)" under Use TLS in the connection: it turns the check off for this connection only.`,
    { reason: 'tls-unverified', code, cause: err instanceof Error ? err.message : String(err) },
  );
}
