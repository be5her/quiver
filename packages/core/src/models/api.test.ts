import { describe, expect, it } from 'vitest';
import { ApiRequestSchema, RequestOptionsSchema, effectiveSendOptions, newApiRequest, requestOptionOverrides, requestWireVariables } from './api';

describe('effectiveSendOptions', () => {
  it('starts from the defaults', () => {
    expect(effectiveSendOptions()).toEqual({ followRedirects: true, timeoutMs: 30_000, insecure: false, maxBodyBytes: 10 * 1024 * 1024, cookies: true, stream: false });
  });

  it('lets the request override the defaults and the call override the request', () => {
    const options = effectiveSendOptions({ timeoutMs: 120_000, insecure: true }, { timeoutMs: 5_000 });
    expect(options).toMatchObject({ timeoutMs: 5_000, insecure: true, followRedirects: true });
  });

  it('ignores options given as undefined', () => {
    expect(effectiveSendOptions({ timeoutMs: 2_000 }, { timeoutMs: undefined }).timeoutMs).toBe(2_000);
  });
});

describe('RequestOptionsSchema', () => {
  it('fills in no defaults, so a call that sets one option does not reset the others', () => {
    const call = RequestOptionsSchema.parse({ timeoutMs: 5_000 });
    expect(call).toEqual({ timeoutMs: 5_000 });
    expect(effectiveSendOptions({ insecure: true }, call)).toMatchObject({ insecure: true, timeoutMs: 5_000 });
  });
});

describe('requestOptionOverrides', () => {
  it('keeps only what differs from the defaults', () => {
    expect(requestOptionOverrides({ timeoutMs: 30_000, followRedirects: false, insecure: false })).toEqual({ followRedirects: false });
  });

  it('is undefined when nothing is overridden', () => {
    expect(requestOptionOverrides({ timeoutMs: 30_000 })).toBeUndefined();
    expect(requestOptionOverrides({})).toBeUndefined();
    expect(requestOptionOverrides(undefined)).toBeUndefined();
  });
});

describe('ApiRequestSchema', () => {
  it('reads a request saved before options existed', () => {
    const { options, ...older } = newApiRequest({ name: 'old' });
    expect(options).toBeUndefined();
    expect(ApiRequestSchema.parse(older).options).toBeUndefined();
  });

  it('keeps the options a request overrides', () => {
    expect(ApiRequestSchema.parse(newApiRequest({ options: { timeoutMs: 1_000 } })).options).toEqual({ timeoutMs: 1_000 });
  });
});

describe('requestWireVariables', () => {
  const kv = (key: string, value: string, enabled = true) => ({ id: key, key, value, enabled });

  it('names the variables of what goes on the wire', () => {
    const request = newApiRequest({
      name: '{{inName}}',
      description: '{{inDescription}}',
      url: '{{baseUrl}}/users/{{ id }}',
      params: [kv('q', '{{query}}'), kv('off', '{{disabledParam}}', false)],
      headers: [kv('X-Key', '{{apiKey}}'), kv('{{headerName}}', 'v'), kv('Old', '{{disabledHeader}}', false)],
      auth: { type: 'oauth2', grant: 'client_credentials', tokenUrl: '{{tokenUrl}}', clientId: 'c', clientSecret: '{{clientSecret}}', scopes: '', clientAuth: 'basic', pkce: true },
      body: { type: 'json', content: '{"token":"{{bodyToken}}"}' },
      capture: [{ id: 'c', enabled: true, variable: 'captured', from: 'body', path: '{{capturePath}}', secret: false }],
      checks: [{ id: 'k', enabled: true, on: 'body', path: '', op: 'contains', expected: '{{expected}}' }],
    });
    expect([...requestWireVariables(request)].sort()).toEqual(['apiKey', 'baseUrl', 'bodyToken', 'clientSecret', 'headerName', 'id', 'query', 'tokenUrl']);
  });

  it('reads only the enabled fields of a form body', () => {
    const body = { type: 'urlencoded' as const, fields: [kv('a', '{{on}}'), kv('b', '{{off}}', false)] };
    expect([...requestWireVariables(newApiRequest({ body }))]).toEqual(['on']);
    expect(requestWireVariables(newApiRequest({ url: 'https://example.com' })).size).toBe(0);
  });
});
