import { describe, expect, it } from 'vitest';
import { newApiRequest, type ApiRequest } from './models/api';
import { connectionCarriesSecrets, hopCarriesKnownSecret, originFromSecretOriginId, requestAttachesFile, requestSecretMaterial, secretOriginId, textUsesSecret } from './secret-origins';
import { resolveDeep } from './variables';

const kv = (key: string, value: string, enabled = true) => ({ id: key, key, value, enabled });
const secrets = new Set(['token', 'clientSecret']);
const vars = { token: 's3cret', plain: 'hello', clientSecret: 'cs', baseUrl: 'https://api.example.com', h: 'X-Leak', authName: 'X-Api-Key' };
const material = (request: ApiRequest) => requestSecretMaterial(request, resolveDeep(request, vars), secrets);

describe('secretOriginId', () => {
  it('holds no colon and reads back as the origin', () => {
    for (const origin of ['https://api.example.com', 'http://127.0.0.1:8080', 'http://[::1]:3000']) {
      const id = secretOriginId(origin);
      expect(id).not.toMatch(/[:=+/]/);
      expect(originFromSecretOriginId(id)).toBe(origin);
    }
  });

  it('reads back nothing that is not an origin', () => {
    expect(originFromSecretOriginId(secretOriginId('https://api.example.com/path'))).toBeNull();
    expect(originFromSecretOriginId('not base64 !')).toBeNull();
    expect(originFromSecretOriginId('')).toBeNull();
  });
});

describe('requestSecretMaterial', () => {
  it('carries nothing for a plain request, whatever plain variables it uses', () => {
    const m = material(newApiRequest({ url: '{{baseUrl}}/docs?q={{plain}}', headers: [kv('Accept', 'application/json'), kv('X-Note', '{{plain}}')] }));
    expect(m).toEqual({ any: false, credentials: false, body: false, headers: new Set() });
  });

  it('carries a secret variable referenced in the URL, a header or the body, and says where', () => {
    expect(material(newApiRequest({ url: 'https://x.test/?k={{token}}' }))).toMatchObject({ any: true, body: false });
    const header = material(newApiRequest({ url: 'https://x.test', headers: [kv('X-Custom', 'v {{token}}'), kv('X-Other', '{{plain}}')] }));
    expect(header.any).toBe(true);
    expect([...header.headers]).toEqual(['x-custom']);
    const body = material(newApiRequest({ method: 'POST', url: 'https://x.test', body: { type: 'json', content: '{"t":"{{token}}"}' } }));
    expect(body).toMatchObject({ any: true, body: true });
    const form = material(newApiRequest({ method: 'POST', url: 'https://x.test', body: { type: 'urlencoded', fields: [kv('a', '{{token}}')] } }));
    expect(form.body).toBe(true);
  });

  it('leaves out disabled rows', () => {
    const m = material(newApiRequest({ url: 'https://x.test', headers: [kv('X-Custom', '{{token}}', false)], body: { type: 'urlencoded', fields: [kv('a', '{{token}}', false)] } }));
    expect(m.any).toBe(false);
  });

  it('carries stored auth and literal credentials, with the header the auth adds', () => {
    const bearer = material(newApiRequest({ url: 'https://x.test', auth: { type: 'bearer', token: 'literal' } }));
    expect(bearer.any).toBe(true);
    expect([...bearer.headers]).toEqual(['authorization']);
    const apiKey = material(newApiRequest({ url: 'https://x.test', auth: { type: 'apikey', key: 'X-Api-Key', value: 'v', in: 'header' } }));
    expect([...apiKey.headers]).toEqual(['x-api-key']);
    expect(material(newApiRequest({ url: 'https://x.test', headers: [kv('Authorization', 'Basic abc')] })).headers.has('authorization')).toBe(true);
    expect(material(newApiRequest({ url: 'https://x.test?api_key=abc' })).any).toBe(true);
  });

  it('carries OAuth 2.0 (a cached token goes along), whatever it references', () => {
    const request = newApiRequest({ url: 'https://x.test', auth: { type: 'oauth2', grant: 'client_credentials', tokenUrl: 'https://auth.test/token', clientId: 'c', clientSecret: '', scopes: '', clientAuth: 'basic', pkce: true } });
    expect(material(request)).toMatchObject({ any: true, headers: new Set(['authorization']) });
  });

  it('carries a file, which alone is no credential to trust an origin with', () => {
    expect(material(newApiRequest({ method: 'POST', url: 'https://x.test', body: { type: 'binary', path: 'a.bin' } }))).toMatchObject({ any: true, credentials: false, body: true });
    const form = newApiRequest({ method: 'POST', url: 'https://x.test', body: { type: 'form', fields: [{ ...kv('f', 'a.txt'), kind: 'file' }] } });
    expect(material(form)).toMatchObject({ any: true, credentials: false, body: true });
  });

  it('names the secret headers as they go out, after resolution', () => {
    const m = material(newApiRequest({ url: 'https://x.test', headers: [kv('{{h}}', '{{token}}')] }));
    expect(m).toMatchObject({ any: true, credentials: true });
    expect([...m.headers]).toEqual(['x-leak']);
    // A name that resolves to a credential header, with a literal value.
    expect([...material(newApiRequest({ url: 'https://x.test', headers: [kv('{{authName}}', 'literal')] })).headers]).toEqual(['x-api-key']);
    const apiKey = material(newApiRequest({ url: 'https://x.test', auth: { type: 'apikey', key: '{{h}}', value: 'v', in: 'header' } }));
    expect([...apiKey.headers]).toEqual(['x-leak']);
  });

  it('counts only what is sent: no disabled credential rows, no body a GET or HEAD leaves behind', () => {
    expect(material(newApiRequest({ url: 'https://x.test', headers: [kv('Authorization', 'Bearer abc', false)], params: [kv('api_key', 'abc', false)] })).any).toBe(false);
    expect(material(newApiRequest({ method: 'GET', url: 'https://x.test', body: { type: 'json', content: '{"t":"{{token}}"}' } })).any).toBe(false);
    expect(material(newApiRequest({ method: 'HEAD', url: 'https://x.test', body: { type: 'binary', path: 'a.bin' } })).any).toBe(false);
    // A GraphQL query goes in the URL of a GET.
    expect(material(newApiRequest({ method: 'GET', url: 'https://x.test', body: { type: 'graphql', query: '{ a(t: "{{token}}") }', variables: '' } })).any).toBe(true);
  });

  it('carries a password in the URL', () => {
    expect(material(newApiRequest({ url: 'https://user:pw@x.test/' }))).toMatchObject({ any: true, credentials: true });
    expect(material(newApiRequest({ url: 'https://user@x.test/' })).any).toBe(false);
  });
});

describe('requestAttachesFile', () => {
  it('is a binary body or an enabled file field', () => {
    expect(requestAttachesFile({ method: 'POST', body: { type: 'binary', path: 'a' } })).toBe(true);
    expect(requestAttachesFile({ method: 'PUT', body: { type: 'form', fields: [{ ...kv('f', 'a'), kind: 'file' }] } })).toBe(true);
    expect(requestAttachesFile({ method: 'POST', body: { type: 'form', fields: [{ ...kv('f', 'a', false), kind: 'file' }] } })).toBe(false);
    expect(requestAttachesFile({ method: 'POST', body: { type: 'form', fields: [{ ...kv('f', 'a'), kind: 'text' }] } })).toBe(false);
    expect(requestAttachesFile({ method: 'POST', body: { type: 'json', content: '{}' } })).toBe(false);
  });

  it('is never a file left in the body of a GET, HEAD or OPTIONS, which sends no body', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS'] as const) {
      expect(requestAttachesFile({ method, body: { type: 'binary', path: 'a' } })).toBe(false);
      expect(requestAttachesFile({ method, body: { type: 'form', fields: [{ ...kv('f', 'a'), kind: 'file' }] } })).toBe(false);
    }
  });
});

describe('connectionCarriesSecrets', () => {
  const conn = { url: 'wss://x.test/socket', headers: [] as ReturnType<typeof kv>[], auth: { type: 'none' as const }, body: '' };

  it('is a secret variable in the URL, a header, the auth or the body', () => {
    expect(connectionCarriesSecrets(conn, secrets)).toBe(false);
    expect(connectionCarriesSecrets({ ...conn, url: 'wss://x.test/?t={{token}}' }, secrets)).toBe(true);
    expect(connectionCarriesSecrets({ ...conn, headers: [kv('X-T', '{{token}}')] }, secrets)).toBe(true);
    expect(connectionCarriesSecrets({ ...conn, headers: [kv('X-T', '{{token}}', false)] }, secrets)).toBe(false);
    // The body goes only with an event stream opened by POST.
    expect(connectionCarriesSecrets({ ...conn, kind: 'sse', method: 'POST', body: '{"t":"{{token}}"}' }, secrets)).toBe(true);
    expect(connectionCarriesSecrets({ ...conn, kind: 'sse', method: 'GET', body: '{"t":"{{token}}"}' }, secrets)).toBe(false);
    expect(connectionCarriesSecrets({ ...conn, body: '{"t":"{{token}}"}' }, secrets)).toBe(false);
    expect(connectionCarriesSecrets({ ...conn, url: 'wss://x.test/?p={{plain}}' }, secrets)).toBe(false);
  });

  it('is stored auth or a credential header with a value', () => {
    expect(connectionCarriesSecrets({ ...conn, auth: { type: 'bearer', token: 'abc' } }, secrets)).toBe(true);
    expect(connectionCarriesSecrets({ ...conn, auth: { type: 'bearer', token: '' } }, secrets)).toBe(false);
    expect(connectionCarriesSecrets({ ...conn, headers: [kv('Authorization', 'Bearer abc')] }, secrets)).toBe(true);
  });

  it('is a password in the URL, a credential query parameter, or a header that resolves to a credential one', () => {
    expect(connectionCarriesSecrets({ ...conn, url: 'wss://u:pw@x.test/' }, secrets)).toBe(true);
    // Written without a scheme, and a user name that holds an @.
    expect(connectionCarriesSecrets({ ...conn, url: 'u:pw@x.test/ws' }, secrets)).toBe(true);
    expect(connectionCarriesSecrets({ ...conn, url: 'alice@corp.com:pw@x.test/ws' }, secrets)).toBe(true);
    expect(connectionCarriesSecrets({ ...conn, url: 'alice@x.test/ws' }, secrets)).toBe(false);
    expect(connectionCarriesSecrets({ ...conn, url: 'wss://x.test/?access_token=abc' }, secrets)).toBe(true);
    const named = { ...conn, headers: [kv('{{authName}}', 'literal')] };
    expect(connectionCarriesSecrets(named, secrets)).toBe(false);
    expect(connectionCarriesSecrets(named, secrets, resolveDeep(named, vars))).toBe(true);
  });
});

describe('textUsesSecret', () => {
  it('names a secret variable', () => {
    expect(textUsesSecret('{"auth":"{{token}}"}', secrets)).toBe(true);
    expect(textUsesSecret('{"q":"{{plain}}"}', secrets)).toBe(false);
  });
});

describe('hopCarriesKnownSecret', () => {
  const hop = (url: string, extra: { bodyResent?: boolean; headers?: [string, string][] } = {}) => ({ url, bodyResent: extra.bodyResent ?? false, headers: extra.headers ?? [] });
  const plain = { bodySecret: false, values: ['s3cret-value', 'tok/en+1'] };

  it('carries nothing for a redirect to a CDN or presigned URL with no secret of the send in it', () => {
    expect(hopCarriesKnownSecret(hop('https://cdn.test/file?X-Amz-Signature=abcdef&X-Amz-Expires=60', { headers: [['Accept', '*/*']] }), plain)).toBe(false);
  });

  it('carries the body sent again when it was secret material or a file', () => {
    expect(hopCarriesKnownSecret(hop('https://b.test/', { bodyResent: true }), { ...plain, bodySecret: true })).toBe(true);
    expect(hopCarriesKnownSecret(hop('https://b.test/', { bodyResent: true }), plain)).toBe(false);
    expect(hopCarriesKnownSecret(hop('https://b.test/', { bodyResent: false }), { ...plain, bodySecret: true })).toBe(false);
  });

  it('carries a known secret value in the URL, raw or decoded, or in a header that went along', () => {
    expect(hopCarriesKnownSecret(hop('https://b.test/?k=s3cret-value'), plain)).toBe(true);
    expect(hopCarriesKnownSecret(hop('https://b.test/?k=tok%2Fen%2B1'), plain)).toBe(true);
    expect(hopCarriesKnownSecret(hop('https://b.test/s3cret%2Dvalue'), plain)).toBe(true);
    expect(hopCarriesKnownSecret(hop('https://b.test/?bad=%E0%A4%A'), plain)).toBe(false);
    expect(hopCarriesKnownSecret(hop('https://b.test/', { headers: [['X-Note', 'v s3cret-value']] }), plain)).toBe(true);
  });

  it('does not look for values too short to scrub', () => {
    expect(hopCarriesKnownSecret(hop('https://b.test/abc'), { bodySecret: false, values: ['abc', ' '] })).toBe(false);
  });
});

describe('a secret in a redirect URL, however the server wrote it', () => {
  const hop = (url: string) => ({ url, bodyResent: false, headers: [] as [string, string][] });
  const request = { bodySecret: false, values: ['tok/en+1'] };

  it('is found encoded once, twice (a URL inside a next parameter) and beside a stray percent sign', async () => {
    const { hopCarriesKnownSecret } = await import('./secret-origins');
    expect(hopCarriesKnownSecret(hop('https://other.test/r?k=tok%2Fen%2B1'), request)).toBe(true);
    expect(hopCarriesKnownSecret(hop('https://login.other.test/?next=https%3A%2F%2Fapi.test%2Fme%3Fapi_key%3Dtok%252Fen%252B1'), request)).toBe(true);
    expect(hopCarriesKnownSecret(hop('https://other.test/r?note=100%&k=tok%2Fen%2B1'), request)).toBe(true);
    expect(hopCarriesKnownSecret(hop('https://other.test/r?k=something-else'), request)).toBe(false);
  });
});
