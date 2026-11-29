import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { checkServerIdentity, connect as tlsConnect, createServer as createTlsServer } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { newDbConnection, QuiverError } from '@quiver/core';
import { explainTlsFailure, mysqlDial, postgresSsl, redisTls, tlsFailureCode, type DialConnection } from './tls';

const ca = ['-----BEGIN CERTIFICATE-----test'];
const conn = (patch: Partial<DialConnection>): DialConnection => ({ ...newDbConnection('postgres', { host: 'db.example.com', ...patch }), ...(patch.tlsHost !== undefined ? { tlsHost: patch.tlsHost } : {}), ...(patch.tlsCa ? { tlsCa: patch.tlsCa } : {}) });
/** Through a command tunnel: the driver dials 127.0.0.1, the certificate names the saved host. */
const tunnel = (saved: string, patch: Partial<DialConnection> = {}) => conn({ ...patch, host: '127.0.0.1', tlsHost: saved });

describe('postgresSsl', () => {
  it('says false when TLS is off, so pg does not read PGSSLMODE', () => {
    expect(postgresSsl(conn({ ssl: false }), ca)).toBe(false);
    expect(postgresSsl(conn({ ssl: false, sslInsecure: true }), ca)).toBe(false);
  });
  it('verifies the certificate by default, and only skips it with sslInsecure', () => {
    expect(postgresSsl(conn({ ssl: true }), ca)).toEqual({ rejectUnauthorized: true, ca });
    expect(postgresSsl(conn({ ssl: true, sslInsecure: true }), ca)).toEqual({ rejectUnauthorized: false });
  });
  it('checks the saved host name through a tunnel, not 127.0.0.1', () => {
    const options = postgresSsl(tunnel('db.example.com', { ssl: true }), ca);
    expect(options).toMatchObject({ rejectUnauthorized: true, servername: 'db.example.com' });
    const check = (options as { checkServerIdentity: (host: string, cert: object) => Error | undefined }).checkServerIdentity;
    const cert = { subject: { CN: 'db.example.com' }, subjectaltname: 'DNS:db.example.com' };
    expect(check('127.0.0.1', cert)).toBeUndefined();
    expect(check('127.0.0.1', { subject: { CN: 'other' }, subjectaltname: 'DNS:other.example.com' })).toBeInstanceOf(Error);
  });
  it('checks a saved IP address through a tunnel, without sending it as SNI', () => {
    const options = postgresSsl(tunnel('10.0.0.5', { ssl: true }), ca) as { servername?: string; checkServerIdentity: (host: string, cert: object) => Error | undefined };
    expect(options.servername).toBeUndefined();
    expect(options.checkServerIdentity('127.0.0.1', { subject: {}, subjectaltname: 'IP Address:10.0.0.5' })).toBeUndefined();
    expect(options.checkServerIdentity('127.0.0.1', { subject: {}, subjectaltname: 'IP Address:127.0.0.1' })).toBeInstanceOf(Error);
  });
  it('does not relax anything for a loopback host dialled directly', () => {
    expect(postgresSsl(conn({ host: '127.0.0.1', ssl: true }), ca)).toEqual({ rejectUnauthorized: true, ca });
  });
});

describe('redisTls', () => {
  it('is undefined without TLS, verified with it, and sends the host name as SNI', () => {
    expect(redisTls(conn({ kind: 'redis', ssl: false }), ca)).toBeUndefined();
    expect(redisTls(conn({ kind: 'redis', ssl: true }), ca)).toEqual({ rejectUnauthorized: true, ca, servername: 'db.example.com' });
    expect(redisTls(conn({ kind: 'redis', host: '10.0.0.5', ssl: true }), ca)).toEqual({ rejectUnauthorized: true, ca });
    expect(redisTls(conn({ kind: 'redis', ssl: true, sslInsecure: true }), ca)).toEqual({ rejectUnauthorized: false });
  });
  it('checks the saved host through a tunnel', () => {
    expect(redisTls(tunnel('cache.example.com', { kind: 'redis', ssl: true }), ca)).toMatchObject({ rejectUnauthorized: true, servername: 'cache.example.com' });
  });
});

describe('mysqlDial', () => {
  it('turns the host name check on: mysql2 skips it without verifyIdentity', () => {
    expect(mysqlDial(conn({ kind: 'mysql', ssl: false }), 3306, ca)).toEqual({ host: 'db.example.com', ssl: undefined });
    expect(mysqlDial(conn({ kind: 'mysql', ssl: true }), 3306, ca)).toEqual({ host: 'db.example.com', ssl: { rejectUnauthorized: true, verifyIdentity: true, ca } });
    expect(mysqlDial(conn({ kind: 'mysql', ssl: true, sslInsecure: true }), 3306, ca)).toEqual({ host: 'db.example.com', ssl: { rejectUnauthorized: false } });
  });
  it('through a tunnel to a named server, names the saved host and dials the tunnel with its own stream', () => {
    const dial = mysqlDial(tunnel('db.example.com', { kind: 'mysql', ssl: true }), 40123, ca);
    expect(dial).toMatchObject({ host: 'db.example.com', ssl: { rejectUnauthorized: true, verifyIdentity: true } });
    expect(typeof dial.stream).toBe('function');
  });
  it('for a server saved as an IP address, direct or through a tunnel, dials with its own stream so that address is checked', () => {
    const direct = mysqlDial(conn({ kind: 'mysql', host: '10.0.0.5', ssl: true }), 3306, ca);
    expect(direct).toMatchObject({ host: '10.0.0.5', ssl: { rejectUnauthorized: true, verifyIdentity: true } });
    expect(typeof direct.stream).toBe('function');
    expect(mysqlDial(tunnel('10.0.0.5', { kind: 'mysql', ssl: true }), 40123, ca)).toMatchObject({ host: '127.0.0.1', ssl: { verifyIdentity: true } });
  });
  it('holds Node to the address it checks, in a real handshake as mysql2 makes it (a socket of ours, no servername)', async () => {
    const certs = path.join(process.cwd(), 'src', 'main', 'smoke', 'certs');
    const [key, cert, smokeCa] = await Promise.all(['server.key', 'server.crt', 'ca.crt'].map((f) => fs.readFile(path.join(certs, f))));
    const server = createTlsServer({ key, cert }, (s) => s.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    // The certificate names 127.0.0.1 and localhost.
    const handshake = (c: DialConnection) =>
      new Promise<string>((resolve) => {
        const dial = mysqlDial(c, port, [smokeCa.toString()]);
        const socket = tlsConnect({ socket: dial.stream!(), ca: dial.ssl!.ca, rejectUnauthorized: true, checkServerIdentity }, () => {
          socket.destroy();
          resolve('ok');
        });
        socket.on('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? err.message));
      });
    try {
      expect(await handshake(conn({ kind: 'mysql', host: '127.0.0.1', ssl: true }))).toBe('ok');
      // Through a tunnel to a server saved as another address: that address must be in the certificate, and is not.
      expect(await handshake(tunnel('10.9.9.9', { kind: 'mysql', ssl: true }))).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  it('hands mysql2 an IPv6 address without its brackets, so it is never sent as a server name', () => {
    for (const ssl of [false, true]) {
      expect(mysqlDial(conn({ kind: 'mysql', host: '[::1]', ssl }), 3306, ca).host).toBe('::1');
    }
    expect(mysqlDial(conn({ kind: 'mysql', host: '[::1]', ssl: true, sslInsecure: true }), 3306, ca).host).toBe('::1');
    expect(mysqlDial(conn({ kind: 'mysql', host: '[fd00::5]', ssl: true }), 3306, ca)).toMatchObject({ host: 'fd00::5', ssl: { verifyIdentity: true } });
  });
  it('trusts the connection CA file on top of the default list, never instead, and not when any certificate is accepted', () => {
    const own = '-----BEGIN CERTIFICATE-----own';
    expect(mysqlDial(conn({ kind: 'mysql', ssl: true, tlsCa: own }), 3306, ca).ssl).toEqual({ rejectUnauthorized: true, verifyIdentity: true, ca: [...ca, own] });
    expect(postgresSsl(conn({ ssl: true, tlsCa: own }), ca)).toEqual({ rejectUnauthorized: true, ca: [...ca, own] });
    expect(redisTls(conn({ kind: 'redis', ssl: true, tlsCa: own }), ca)).toMatchObject({ ca: [...ca, own] });
    // Node's defaults could not be read: its bundled list stands in for them, so the own CA does not replace them.
    const fallback = postgresSsl(conn({ ssl: true, tlsCa: own }), undefined) as { ca: string[] };
    expect(fallback.ca.length).toBeGreaterThan(10);
    expect(fallback.ca.at(-1)).toBe(own);
    expect(postgresSsl(conn({ ssl: true, sslInsecure: true, tlsCa: own }), ca)).toEqual({ rejectUnauthorized: false });
  });
  it('verifies a server signed by a private CA once its CA file is given, in a real handshake', async () => {
    const certs = path.join(process.cwd(), 'src', 'main', 'smoke', 'certs');
    const [key, cert, smokeCa] = await Promise.all(['server.key', 'server.crt', 'ca.crt'].map((f) => fs.readFile(path.join(certs, f))));
    const server = createTlsServer({ key, cert }, (s) => s.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const handshake = (c: DialConnection) =>
      new Promise<string>((resolve) => {
        const options = postgresSsl(c) as { ca?: string[] };
        const socket = tlsConnect({ host: '127.0.0.1', port, ...options }, () => {
          socket.destroy();
          resolve('ok');
        });
        socket.on('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? err.message));
      });
    try {
      expect(await handshake(conn({ host: '127.0.0.1', ssl: true }))).not.toBe('ok');
      expect(await handshake(conn({ host: '127.0.0.1', ssl: true, tlsCa: smokeCa.toString() }))).toBe('ok');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  it('dials as before without TLS through a tunnel', () => {
    expect(mysqlDial(tunnel('db.example.com', { kind: 'mysql', ssl: false }), 40123, ca)).toEqual({ host: '127.0.0.1', ssl: undefined });
  });
});

describe('explainTlsFailure', () => {
  const nodeError = (code: string, message: string) => Object.assign(new Error(message), { code });
  it('turns the verification failures into one message that names the option', () => {
    for (const [code, why] of [
      ['DEPTH_ZERO_SELF_SIGNED_CERT', /self-signed/],
      ['SELF_SIGNED_CERT_IN_CHAIN', /self-signed certificate authority/],
      ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', /not signed by a certificate authority this machine trusts/],
      ['CERT_HAS_EXPIRED', /expired/],
      ['ERR_TLS_CERT_ALTNAME_INVALID', /not issued for db\.example\.com/],
    ] as const) {
      const out = explainTlsFailure(nodeError(code, 'x'), { host: 'db.example.com' });
      expect(out).toBeInstanceOf(QuiverError);
      expect(out?.message).toMatch(/could not be verified/);
      expect(out?.message).toMatch(why);
      expect(out?.message).toMatch(/Accept any certificate \(not verified\)/);
      expect(out?.details).toMatchObject({ reason: 'tls-unverified', code });
    }
  });
  it('through a command tunnel saved with no server name (127.0.0.1), says to fill in the server name', () => {
    for (const tlsHost of ['127.0.0.1', '', 'localhost']) {
      const out = explainTlsFailure(nodeError('ERR_TLS_CERT_ALTNAME_INVALID', 'x'), { host: '127.0.0.1', tlsHost });
      expect(out?.message).toMatch(/Server name \(for the certificate\)/);
      expect(out?.message).toMatch(/fill in the name of the server/);
    }
    // Dialled directly, 127.0.0.1 is the server itself: no tunnel to name.
    expect(explainTlsFailure(nodeError('DEPTH_ZERO_SELF_SIGNED_CERT', 'x'), { host: '127.0.0.1' })?.message).not.toMatch(/Server name/);
  });
  it('points to the CA file, or says it was used', () => {
    expect(explainTlsFailure(nodeError('SELF_SIGNED_CERT_IN_CHAIN', 'x'), { host: 'db' })?.message).toMatch(/choose its CA file under Use TLS/);
    expect(explainTlsFailure(nodeError('SELF_SIGNED_CERT_IN_CHAIN', 'x'), { host: 'db', tlsCa: 'pem' })?.message).toMatch(/checked against the CA file of the connection too/);
  });
  it('finds the failure in a driver wrapper, by its cause or its message', () => {
    expect(tlsFailureCode(Object.assign(new Error('Connection failed'), { cause: nodeError('CERT_HAS_EXPIRED', 'certificate has expired') }))).toBe('CERT_HAS_EXPIRED');
    expect(tlsFailureCode(new Error('self-signed certificate in certificate chain'))).toBe('SELF_SIGNED_CERT_IN_CHAIN');
    expect(tlsFailureCode(new Error("Hostname/IP does not match certificate's altnames: Host: x. is not in the cert's altnames"))).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
  });
  it('names the saved host through a tunnel, and leaves other errors alone', () => {
    expect(explainTlsFailure(nodeError('ERR_TLS_CERT_ALTNAME_INVALID', 'x'), { host: '127.0.0.1', tlsHost: 'db.internal' })?.message).toMatch(/not issued for db\.internal/);
    expect(explainTlsFailure(nodeError('ERR_TLS_CERT_ALTNAME_INVALID', 'x'), { host: '127.0.0.1', tlsHost: 'db.internal' })?.message).not.toMatch(/Server name/);
    expect(explainTlsFailure(nodeError('ECONNREFUSED', 'connect ECONNREFUSED'), { host: 'db' })).toBeNull();
    expect(explainTlsFailure(new Error('password authentication failed'), { host: 'db' })).toBeNull();
  });
});
