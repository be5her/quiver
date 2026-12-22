import { describe, expect, it } from 'vitest';
import { canonicalJson } from './auto-run';
import { QueueConnectionSchema, type QueueConnection } from './models/queues';
import { dbSecretTarget, logsSecretTarget, metabaseSecretTarget, queueSecretTarget, queueSecretsUsed } from './secret-binding';

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const queue = (c: Partial<QueueConnection>): QueueConnection => QueueConnectionSchema.parse({ id: 'q1', ...c });

describe('dbSecretTarget', () => {
  const direct = { type: 'direct' } as const;
  it('lower-cases the host and spells out the default port of the kind', () => {
    expect(same(dbSecretTarget({ kind: 'postgres', host: ' DB.Example.com ', port: 0, ssl: false, access: direct }), dbSecretTarget({ kind: 'postgres', host: 'db.example.com', port: 5432, ssl: false, access: direct }))).toBe(true);
    expect(dbSecretTarget({ kind: 'redis', host: 'h', port: 0, ssl: false, access: direct })).toMatchObject({ port: 6379 });
    expect(dbSecretTarget({ kind: 'mysql', host: 'h', port: 0, ssl: false, access: direct })).toMatchObject({ port: 3306 });
  });

  it('changes with the host, the port, TLS, the kind and the way in', () => {
    const base = { kind: 'postgres', host: 'db', port: 5432, ssl: false, access: direct } as const;
    const target = dbSecretTarget(base);
    expect(same(target, dbSecretTarget({ ...base, host: 'attacker' }))).toBe(false);
    expect(same(target, dbSecretTarget({ ...base, port: 5433 }))).toBe(false);
    expect(same(target, dbSecretTarget({ ...base, ssl: true }))).toBe(false);
    expect(same(target, dbSecretTarget({ ...base, kind: 'mysql', port: 5432 }))).toBe(false);
    expect(same(target, dbSecretTarget({ ...base, access: { type: 'command', command: 'ssh -L {port}:db:5432 bastion' } }))).toBe(false);
  });

  it('changes when TLS stops verifying the certificate, and matches the bindings made before the option existed', () => {
    const base = { kind: 'postgres', host: 'db', port: 5432, ssl: true, access: direct } as const;
    // A binding recorded by an older version: the spec without the field.
    const older = { kind: 'postgres', host: 'db', port: 5432, ssl: true, access: direct };
    expect(same(dbSecretTarget(base), older)).toBe(true);
    expect(same(dbSecretTarget({ ...base, sslInsecure: false }), older)).toBe(true);
    expect(same(dbSecretTarget({ ...base, sslInsecure: true }), older)).toBe(false);
    expect(dbSecretTarget({ ...base, sslInsecure: true })).toMatchObject({ sslInsecure: true });
  });

  it('changes with the CA file, by its path and its content, and leaves it out where it is not used', () => {
    const base = { kind: 'postgres', host: 'db', port: 5432, ssl: true, access: direct } as const;
    const older = { kind: 'postgres', host: 'db', port: 5432, ssl: true, access: direct };
    // No CA (an empty field): the binding recorded before the option existed still matches.
    expect(same(dbSecretTarget({ ...base, sslCa: '  ' }, 'abc'), older)).toBe(true);
    const withCa = dbSecretTarget({ ...base, sslCa: 'certs/ca.pem' }, 'abc');
    expect(withCa).toMatchObject({ sslCa: 'certs/ca.pem', sslCaSha256: 'abc' });
    expect(same(withCa, older)).toBe(false);
    expect(same(withCa, dbSecretTarget({ ...base, sslCa: 'certs/other.pem' }, 'abc'))).toBe(false);
    expect(same(withCa, dbSecretTarget({ ...base, sslCa: 'certs/ca.pem' }, 'def'))).toBe(false);
    // Not used without TLS, or while any certificate is accepted (that wins), so not part of the target then.
    expect(same(dbSecretTarget({ ...base, ssl: false, sslCa: 'certs/ca.pem' }, 'abc'), { ...older, ssl: false })).toBe(true);
    expect(dbSecretTarget({ ...base, sslInsecure: true, sslCa: 'certs/ca.pem' }, 'abc')).not.toHaveProperty('sslCa');
  });

  it('leaves out "accept any certificate" where TLS does not apply', () => {
    const teleport = { type: 'teleport', proxy: 'p', database: 'd', dbUser: 'u' } as const;
    expect(dbSecretTarget({ kind: 'postgres', host: '127.0.0.1', port: 0, ssl: true, sslInsecure: true, access: teleport })).not.toHaveProperty('sslInsecure');
    expect(dbSecretTarget({ kind: 'postgres', host: 'db', port: 0, ssl: false, sslInsecure: true, access: direct })).not.toHaveProperty('sslInsecure');
  });

  it('is null for SQLite, which has no password', () => {
    expect(dbSecretTarget({ kind: 'sqlite', host: '', port: 0, ssl: false, access: direct })).toBeNull();
  });
});

describe('logsSecretTarget', () => {
  it('is the origin of the address and the auth kind', () => {
    expect(logsSecretTarget({ url: 'HTTP://Logs.Example.com:80/select/?x=1', auth: 'bearer' })).toEqual({ origin: 'http://logs.example.com', auth: 'bearer' });
    expect(same(logsSecretTarget({ url: 'localhost:9428', auth: 'basic' }), logsSecretTarget({ url: 'http://localhost:9428/', auth: 'basic' }))).toBe(true);
    expect(same(logsSecretTarget({ url: 'http://localhost:9428', auth: 'basic' }), logsSecretTarget({ url: 'http://localhost:9428', auth: 'bearer' }))).toBe(false);
    expect(same(logsSecretTarget({ url: 'http://localhost:9428', auth: 'basic' }), logsSecretTarget({ url: 'http://127.0.0.1:9428', auth: 'basic' }))).toBe(false);
  });

  it('is null without an http(s) address', () => {
    expect(logsSecretTarget({ url: '', auth: 'bearer' })).toBeNull();
  });
});

describe('metabaseSecretTarget', () => {
  it('is the origin, a sub-path and the case left out', () => {
    expect(metabaseSecretTarget({ url: 'Metabase.Example.com/sub/' })).toEqual({ origin: 'https://metabase.example.com' });
    expect(same(metabaseSecretTarget({ url: 'https://mb.example.com:443' }), metabaseSecretTarget({ url: 'https://mb.example.com' }))).toBe(true);
    expect(same(metabaseSecretTarget({ url: 'https://mb.example.com' }), metabaseSecretTarget({ url: 'https://mb.example.com:8443' }))).toBe(false);
    expect(metabaseSecretTarget({ url: '' })).toBeNull();
  });
});

describe('queueSecretTarget', () => {
  it('takes Kafka brokers in any order and case, with TLS and the SASL user', () => {
    const a = queue({ kind: 'kafka', brokers: ['B.example.com:9092', 'a.example.com:9092'], sasl: 'plain', username: 'app' });
    const b = queue({ kind: 'kafka', brokers: [' a.example.com:9092', 'b.example.com:9092'], sasl: 'plain', username: 'app' });
    expect(same(queueSecretTarget(a), queueSecretTarget(b))).toBe(true);
    expect(same(queueSecretTarget(a), queueSecretTarget({ ...a, brokers: ['attacker:9092'] }))).toBe(false);
    expect(same(queueSecretTarget(a), queueSecretTarget({ ...a, ssl: true }))).toBe(false);
    expect(same(queueSecretTarget(a), queueSecretTarget({ ...a, sasl: 'scram-sha-256' }))).toBe(false);
    expect(same(queueSecretTarget(a), queueSecretTarget({ ...a, username: 'other' }))).toBe(false);
    // The client id is no address.
    expect(same(queueSecretTarget(a), queueSecretTarget({ ...a, clientId: 'renamed' }))).toBe(true);
  });

  it('spells out the RabbitMQ port and includes the management origin', () => {
    const plain = queue({ kind: 'rabbit', host: 'Rabbit.Example.com' });
    expect(queueSecretTarget(plain)).toEqual({ kind: 'rabbit', host: 'rabbit.example.com', port: 5672, ssl: false, vhost: '/', management: 'http://rabbit.example.com:15672' });
    expect(same(queueSecretTarget(plain), queueSecretTarget({ ...plain, port: 5672 }))).toBe(true);
    expect(queueSecretTarget(queue({ kind: 'rabbit', host: 'r', ssl: true }))).toMatchObject({ port: 5671, management: 'https://r:15671' });
    expect(same(queueSecretTarget(plain), queueSecretTarget({ ...plain, managementUrl: 'http://attacker:15672' }))).toBe(false);
    expect(same(queueSecretTarget(plain), queueSecretTarget({ ...plain, vhost: '/other' }))).toBe(false);
  });

  it('reads the RabbitMQ vhost and an IPv6 host as the driver dials them', () => {
    const plain = queue({ kind: 'rabbit', host: 'r' });
    expect(same(queueSecretTarget({ ...plain, vhost: '' }), queueSecretTarget({ ...plain, vhost: '/' }))).toBe(true);
    const v6 = queue({ kind: 'rabbit', host: '[::1]' });
    expect(same(queueSecretTarget(v6), queueSecretTarget({ ...v6, host: '::1' }))).toBe(true);
    expect(queueSecretTarget({ ...v6, host: '::1' })).toMatchObject({ host: '::1', management: 'http://[::1]:15672' });
    expect(same(queueSecretTarget(v6), queueSecretTarget({ ...v6, host: '::2' }))).toBe(false);
  });

  it('is the SQS endpoint origin and region, and null for the in-memory broker', () => {
    const sqs = queue({ kind: 'sqs', endpoint: 'http://localhost:4566/', region: '' });
    expect(queueSecretTarget(sqs)).toEqual({ kind: 'sqs', at: 'http://localhost:4566 (us-east-1)' });
    expect(same(queueSecretTarget(sqs), queueSecretTarget({ ...sqs, endpoint: 'http://attacker:4566' }))).toBe(false);
    expect(same(queueSecretTarget(sqs), queueSecretTarget({ ...sqs, region: 'eu-west-1' }))).toBe(false);
    expect(queueSecretTarget(queue({ kind: 'memory' }))).toBeNull();
    // An endpoint that is no http(s) URL has no target, rather than the origin "null" two such endpoints would share.
    expect(queueSecretTarget({ ...sqs, endpoint: 'localhost:4566' })).toBeNull();
    expect(queueSecretTarget({ ...sqs, endpoint: 'ftp://localhost:4566' })).toBeNull();
  });
});

describe('queueSecretsUsed', () => {
  it('names only the secrets the settings send', () => {
    expect(queueSecretsUsed(queue({ kind: 'kafka', sasl: 'none' }))).toEqual([]);
    expect(queueSecretsUsed(queue({ kind: 'kafka', sasl: 'plain', username: 'app' }))).toEqual(['password']);
    expect(queueSecretsUsed(queue({ kind: 'sqs', profile: 'dev' }))).toEqual([]);
    expect(queueSecretsUsed(queue({ kind: 'sqs', accessKeyId: ' AKIA1 ' }))).toEqual(['secretAccessKey', 'sessionToken']);
    expect(queueSecretsUsed(queue({ kind: 'rabbit', host: 'r' }))).toEqual(['password']);
    expect(queueSecretsUsed(queue({ kind: 'rabbit', host: 'r', username: 'app' }))).toEqual(['password']);
    expect(queueSecretsUsed(queue({ kind: 'memory' }))).toEqual([]);
  });
});
