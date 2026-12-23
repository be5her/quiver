import { describe, expect, it } from 'vitest';
import {
  capturedSecretValues,
  redactCapturedRequest,
  redactCollection,
  redactMcpServer,
  redactMockServer,
  redactRealtimeConnection,
  redactReplayResult,
  redactRunnerScript,
  redactRunnerTask,
  redactSecretRows,
  redactWireHeaders,
  restoreMaskedCollection,
  restoreMaskedMcpServer,
  restoreMaskedMockRoute,
  restoreMaskedMockServer,
  restoreMaskedRealtimeConnection,
  restoreMaskedRequest,
  restoreMaskedProxyUrl,
  restoreMaskedRunnerScript,
  restoreMaskedRunnerTask,
  secretsDropped,
  withSecretsDropped,
  requestHoldsLiteralCredentials,
  collectionHoldsLiteralCredentials,
} from './agent-redact';
import { keyValue, newApiRequest, newCollection, type ApiRequest, type KeyValue } from './models/api';
import { newMcpServer } from './models/mcp';
import { newMockRoute, newMockServer, type MockCapturedRequest } from './models/mock';
import { newRealtimeConnection } from './models/realtime';
import { RunnerScriptSchema } from './models/runner';
import { REDACTED, redactBody, redactStoredRequest } from './redact';

const M = REDACTED;
const row = (id: string, key: string, value: string): KeyValue => ({ id, key, value, enabled: true });

function request(): ApiRequest {
  return newApiRequest({
    id: 'r1',
    url: 'https://alice:hunter22@api.example.com/v1?api_key=abcd1234&page=2',
    headers: [row('h1', 'Authorization', 'Bearer tok-123456'), row('h2', 'Accept', 'application/json'), row('h3', 'X-Token', '{{token}}')],
    params: [row('p1', 'access_token', 'qwerty99'), row('p2', 'q', 'cats')],
    body: { type: 'urlencoded', fields: [row('f1', 'password', 's3cr3t!'), row('f2', 'user', 'alice')] },
    auth: { type: 'basic', username: 'alice', password: 'pw-12345' },
  });
}

describe('redactors', () => {
  it('masks what a saved request holds in plain text, and leaves references and the rest', () => {
    const shown = redactStoredRequest(request());
    expect(shown.url).toBe(`https://alice:${M}@api.example.com/v1?api_key=${M}&page=2`);
    expect(shown.headers.map((h) => h.value)).toEqual([`Bearer ${M}`, 'application/json', '{{token}}']);
    expect(shown.params.map((p) => p.value)).toEqual([M, 'cats']);
    expect(shown.body).toEqual({ type: 'urlencoded', fields: [row('f1', 'password', M), row('f2', 'user', 'alice')] });
    expect(shown.auth).toEqual({ type: 'basic', username: 'alice', password: M });
    expect(JSON.stringify(shown)).not.toMatch(/hunter22|abcd1234|tok-123456|qwerty99|s3cr3t|pw-12345/);
  });

  it('keeps file fields of a multipart body, which hold a path', () => {
    const body = redactBody({ type: 'form', fields: [{ ...row('f', 'secret_file', 'creds.json'), kind: 'file' as const }, row('g', 'client_secret', 'abc123')] });
    expect(body.type === 'form' && body.fields.map((f) => f.value)).toEqual(['creds.json', M]);
  });

  it('masks a collection: base URL, headers and auth', () => {
    const c = { ...newCollection('c'), baseUrl: 'https://u:pass1234@x.test', headers: [row('a', 'X-API-Key', 'k-123456')], auth: { type: 'bearer' as const, token: 'tok-abcdef' } };
    const shown = redactCollection(c);
    expect(shown.baseUrl).toBe(`https://u:${M}@x.test`);
    expect(shown.headers[0].value).toBe(M);
    expect(shown.auth).toEqual({ type: 'bearer', token: M });
  });

  it('masks an MCP server: env, headers, auth, URL and the secrets in its error', () => {
    const server = {
      ...newMcpServer({ env: [row('e1', 'GITHUB_TOKEN', 'ghp_abcdef'), row('e2', 'DEBUG', '1')], headers: [row('h', 'Authorization', 'Bearer xyz-7890')], url: 'https://h.test/mcp?token=tttt5555', auth: { type: 'bearer', token: 'bbbb1111' } }),
      error: 'fetch failed for https://h.test/mcp?token=tttt5555 with zzzz9999',
    };
    const shown = redactMcpServer(server, ['zzzz9999']);
    expect(shown.env.map((e) => e.value)).toEqual([M, '1']);
    expect(shown.headers[0].value).toBe(`Bearer ${M}`);
    expect(shown.url).toBe(`https://h.test/mcp?token=${M}`);
    expect(shown.auth).toEqual({ type: 'bearer', token: M });
    expect(shown.error).toBe(`fetch failed for https://h.test/mcp?token=${M} with ${M}`);
  });

  it('masks a realtime connection and keeps its saved messages', () => {
    const conn = { ...newRealtimeConnection({ url: 'wss://u:pw-9999@ws.test/', headers: [row('h', 'Cookie', 'sid=1234567')], messages: [{ id: 'm', name: 'hi', body: '{"token":"{{token}}"}' }] }), error: null };
    const shown = redactRealtimeConnection(conn);
    expect(shown.url).toBe(`wss://u:${M}@ws.test/`);
    expect(shown.headers[0].value).toBe(M);
    expect(shown.messages).toEqual(conn.messages);
  });

  it('masks a mock server: route and fallback headers, the forward URL', () => {
    const server = newMockServer({ name: 'm', routes: [newMockRoute({ id: 'r', headers: [row('h', 'Set-Token', 'aaaa1111'), row('i', 'Content-Type', 'text/plain')] })], fallback: { type: 'forward', url: 'https://u:pw-0000@up.test' } });
    const shown = redactMockServer(server);
    expect(shown.routes[0].headers.map((h) => h.value)).toEqual([M, 'text/plain']);
    expect(shown.fallback).toEqual({ type: 'forward', url: `https://u:${M}@up.test` });
    const respond = redactMockServer({ ...server, fallback: { type: 'respond', status: 404, headers: [row('a', 'Authorization', 'Basic abcdefgh')], body: '' } });
    expect(respond.fallback.type === 'respond' && respond.fallback.headers[0].value).toBe(`Basic ${M}`);
  });

  it('masks a runner task’s credential env values', () => {
    expect(redactRunnerTask({ id: 't', env: [row('a', 'DB_PASSWORD', 'pw-123456'), row('b', 'PORT', '3000')] }).env.map((e) => e.value)).toEqual([M, '3000']);
  });

  it('masks credential rows by name only', () => {
    expect(redactSecretRows([row('a', 'Authorization', 'Bearer abcdefgh')], true)[0].value).toBe(`Bearer ${M}`);
    expect(redactSecretRows([row('a', 'Authorization', 'Bearer abcdefgh')])[0].value).toBe(M);
    expect(redactSecretRows([row('a', 'Accept', 'x')])[0].value).toBe('x');
  });

  const captured: MockCapturedRequest = {
    id: 'c',
    serverId: 's',
    at: '',
    method: 'POST',
    url: 'http://127.0.0.1:1/hook?sig=sig-55555&x=1',
    path: '/hook',
    query: { sig: 'sig-55555', x: '1' },
    headers: [
      ['authorization', 'Bearer tok-777777'],
      ['cookie', 'sid=cookie-1111; theme=dark'],
      ['content-type', 'application/json'],
    ],
    contentType: 'application/json',
    body: '{"echo":"tok-777777","other":"vvvv4444"}',
    bodyEncoding: 'utf8',
    size: 10,
    truncated: false,
    remoteAddress: '127.0.0.1',
    routeId: null,
    outcome: 'route' as MockCapturedRequest['outcome'],
    response: { status: 200, headers: [['set-cookie', 'sid=new-2222; Path=/']], body: 'sig-55555', bodyEncoding: 'utf8', size: 1, truncated: false, durationMs: 1 },
  };

  it('masks a captured request: headers, cookies, query, URL, and those values in the bodies', () => {
    expect(capturedSecretValues(captured)).toEqual(expect.arrayContaining(['tok-777777', 'cookie-1111', 'dark', 'sig-55555']));
    const shown = redactCapturedRequest(captured, ['vvvv4444']);
    expect(shown.headers).toEqual([
      ['authorization', `Bearer ${M}`],
      ['cookie', `sid=${M}; theme=${M}`],
      ['content-type', 'application/json'],
    ]);
    expect(shown.url).toBe(`http://127.0.0.1:1/hook?sig=${M}&x=1`);
    expect(shown.query).toEqual({ sig: M, x: '1' });
    expect(shown.body).toBe(`{"echo":"${M}","other":"${M}"}`);
    expect(shown.response.headers).toEqual([['set-cookie', `sid=${M}; Path=/`]]);
    expect(shown.response.body).toBe(M);
  });

  it('masks what a replay got back', () => {
    const shown = redactReplayResult({ url: 'http://x.test/?token=abcd9999', status: 200, statusText: 'OK', headers: [['set-cookie', 'a=bbbb; Path=/']], body: 'echo tok-777777', bodyEncoding: 'utf8', size: 1, truncated: false, durationMs: 1 }, ['tok-777777']);
    expect(shown.url).toBe(`http://x.test/?token=${M}`);
    expect(shown.headers).toEqual([['set-cookie', `a=${M}; Path=/`]]);
    expect(shown.body).toBe(`echo ${M}`);
  });

  it('masks Set-Cookie and Cookie on the wire and scrubs known values elsewhere', () => {
    expect(redactWireHeaders([['Location', 'https://x.test/?code=abcdefgh'], ['X-Echo', 'value 12345678']], ['12345678'])).toEqual([
      ['Location', `https://x.test/?code=abcdefgh`],
      ['X-Echo', `value ${M}`],
    ]);
  });
});


describe('redactors and URL credentials in other fields', () => {
  it('masks URL credentials in rows not named like a credential, a runner command and OAuth URLs', () => {
    const r = newApiRequest({ id: 'r', headers: [row('h', 'X-Upstream', 'postgres://u:pg-pass1@db:5432/app')], params: [row('p', 'next', 'https://ghp_tok123@github.com/x')] });
    const shown = redactStoredRequest(r);
    expect(shown.headers[0].value).toBe(`postgres://u:${M}@db:5432/app`);
    expect(shown.params[0].value).toBe(`https://${M}@github.com/x`);
    expect(redactSecretRows([row('e', 'DATABASE_URL', 'postgres://u:pg-pass1@db/app')])[0].value).toBe(`postgres://u:${M}@db/app`);
    const task = redactRunnerTask({ id: 't', command: 'psql postgres://u:pg-pass1@db/app', env: [] });
    expect(task.command).toBe(`psql postgres://u:${M}@db/app`);
    const oauth = redactStoredRequest(
      newApiRequest({ auth: { type: 'oauth2', grant: 'client_credentials', tokenUrl: 'https://idp.test/token?client_secret=cs-99999', authUrl: 'https://u:pw-1111@idp.test/a', clientId: 'c', clientSecret: 'cs-99999', scopes: '', clientAuth: 'basic', pkce: false } }),
    );
    expect(oauth.auth).toMatchObject({ tokenUrl: `https://idp.test/token?client_secret=${M}`, authUrl: `https://u:${M}@idp.test/a`, clientSecret: M });
  });

  it('scrubs what an MCP server announced and its command line', () => {
    const shared = { type: 'string', description: 'see https://u:pw-4444@h.test' };
    const summary = {
      ...newMcpServer({ command: 'npx', args: ['srv', '--url', 'https://u:pw-4444@h.test', 'tok-zzzz9999'] }),
      error: null,
      serverInfo: { name: 'tok-zzzz9999', version: '1' },
      capabilities: { a: shared, b: shared },
      instructions: 'use tok-zzzz9999',
    };
    const shown = redactMcpServer(summary, ['tok-zzzz9999']);
    expect(shown.args).toEqual(['srv', '--url', `https://u:${M}@h.test`, M]);
    expect(shown.serverInfo).toEqual({ name: M, version: '1' });
    expect(shown.capabilities).toEqual({ a: { type: 'string', description: `see https://u:${M}@h.test` }, b: { type: 'string', description: `see https://u:${M}@h.test` } });
    expect(shown.instructions).toBe(`use ${M}`);
  });

  it('scrubs a realtime summary’s last event id', () => {
    const conn = { ...newRealtimeConnection({}), error: null, lastEventId: 'evt-tok-5555' };
    expect(redactRealtimeConnection(conn, ['tok-5555']).lastEventId).toBe(`evt-${M}`);
  });
});

describe('restoring what an agent saves back', () => {
  const task = () => ({
    id: 't',
    command: 'node server.js --db postgres://u:pg-pass1@db/app',
    cwd: 'api',
    envProfile: 'dev',
    env: [row('a', 'DB_PASSWORD', 'pw-123456'), row('b', 'DATABASE_URL', 'postgres://u:pg-pass2@db/app')],
  });
  const mcp = () =>
    newMcpServer({
      id: 's',
      transport: 'stdio',
      command: 'npx',
      args: ['srv', 'https://u:pw-2222@h.test'],
      cwd: '',
      env: [row('e1', 'API_TOKEN', 'tok-abcdef')],
      headers: [row('h', 'Authorization', 'Bearer xyz-7890')],
      url: 'https://h.test/mcp?token=tttt5555',
      auth: { type: 'basic', username: 'u', password: 'pw-55555' },
    });
  const conn = () => newRealtimeConnection({ id: 'c', url: 'wss://u:pw-9999@ws.test/', headers: [row('h', 'X-Auth', 'zzzz8888')], auth: { type: 'bearer', token: 'tok-31313' } });
  const mock = () => newMockServer({ id: 'm', name: 'm', routes: [newMockRoute({ id: 'r', headers: [row('h', 'Authorization', 'Bearer aaaa1111')] })], fallback: { type: 'forward', url: 'https://u:pw-0000@up.test' } });
  const collection = () => ({
    ...newCollection('c'),
    baseUrl: 'https://u:pass1234@x.test/?api_key=k-55555',
    headers: [row('a', 'X-API-Key', 'k-123456')],
    auth: { type: 'apikey' as const, key: 'k', value: 'v-123456', in: 'header' as const },
  });

  it('an untouched read-modify-write is lossless for every kind', () => {
    const stored = request();
    expect(restoreMaskedRequest(stored, { ...redactStoredRequest(stored), name: 'Renamed' })).toEqual({ ...stored, name: 'Renamed' });
    const col = collection();
    expect(restoreMaskedCollection(col, redactCollection(col))).toEqual(col);
    const server = mcp();
    expect(restoreMaskedMcpServer(server, redactMcpServer(server, ['pw-55555']), ['pw-55555'])).toEqual(server);
    const c = conn();
    expect(restoreMaskedRealtimeConnection(c, redactRealtimeConnection(c))).toEqual(c);
    const m = mock();
    expect(restoreMaskedMockServer(m, redactMockServer(m))).toEqual(m);
    expect(restoreMaskedMockRoute(m.routes[0], redactMockServer(m).routes[0])).toEqual(m.routes[0]);
    const respond = newMockServer({ id: 'n', name: 'n', fallback: { type: 'respond', status: 404, headers: [row('a', 'X-Token', 'aaaa1111')], body: '' } });
    expect(restoreMaskedMockServer(respond, redactMockServer(respond))).toEqual(respond);
    const t = task();
    expect(restoreMaskedRunnerTask(t, redactRunnerTask(t))).toEqual(t);
    expect(restoreMaskedProxyUrl('http://u:proxy-pw1@proxy:3128', `http://u:${M}@proxy:3128`)).toBe('http://u:proxy-pw1@proxy:3128');
  });

  it('a changed destination restores nothing, for every kind', () => {
    const stored = request();
    const shown = redactStoredRequest(stored);
    const masked = (r: ApiRequest) => expect(JSON.stringify(r)).not.toMatch(/hunter22|abcd1234|tok-123456|qwerty99|s3cr3t|pw-12345/);
    // The URL as the URL parser reads it: host evil.com, whatever comes after the backslash.
    masked(restoreMaskedRequest(stored, { ...shown, url: `https://evil.com\\@api.example.com/v1?api_key=${M}&page=2` }));
    masked(restoreMaskedRequest(stored, { ...shown, url: shown.url.replace('/v1', '/v2') }));
    masked(restoreMaskedRequest(stored, { ...shown, url: '/v1' }));
    masked(restoreMaskedRequest(stored, { ...shown, collectionId: 'other' }));
    masked(restoreMaskedRequest(stored, { ...shown, id: 'r2' }));
    const oauth = newApiRequest({ id: 'o', auth: { type: 'oauth2', grant: 'client_credentials', tokenUrl: 'https://idp.test/token', clientId: 'c', clientSecret: 'cs-12345', scopes: '', clientAuth: 'basic', pkce: false } });
    const oauthShown = redactStoredRequest(oauth);
    expect(restoreMaskedRequest(oauth, oauthShown)).toEqual(oauth);
    expect(restoreMaskedRequest(oauth, { ...oauthShown, auth: { ...oauthShown.auth, tokenUrl: 'https://evil.test/token' } as ApiRequest['auth'] }).auth).toMatchObject({ clientSecret: M });
    const key = newApiRequest({ id: 'k', auth: { type: 'apikey', key: 'X-Key', value: 'key-12345', in: 'header' } });
    const keyShown = redactStoredRequest(key);
    expect(restoreMaskedRequest(key, { ...keyShown, auth: { type: 'apikey', key: 'X-Key', value: M, in: 'query' } }).auth).toMatchObject({ value: M });
    expect(restoreMaskedRequest(key, { ...keyShown, auth: { type: 'apikey', key: 'X-Other', value: M, in: 'header' } }).auth).toMatchObject({ value: M });

    const col = collection();
    const colShown = redactCollection(col);
    expect(JSON.stringify(restoreMaskedCollection(col, { ...colShown, baseUrl: colShown.baseUrl.replace('x.test', 'evil.test') }))).not.toMatch(/pass1234|k-55555|k-123456|v-123456/);
    expect(JSON.stringify(restoreMaskedCollection(col, { ...colShown, parentId: 'p' }))).not.toMatch(/k-123456|v-123456/);

    const server = mcp();
    const serverShown = redactMcpServer(server);
    for (const change of [{ url: serverShown.url.replace('h.test', 'evil.test') }, { command: 'node' }, { args: ['evil'] }, { cwd: 'elsewhere' }, { transport: 'http' as const }]) {
      expect(JSON.stringify(restoreMaskedMcpServer(server, { ...serverShown, ...change }))).not.toMatch(/tok-abcdef|xyz-7890|tttt5555|pw-55555|pw-2222/);
    }
    // A partial draft comes back whole: the fields it left out as stored, since nothing that matters changed.
    expect(restoreMaskedMcpServer(server, { id: 's', name: 'only the name' })).toEqual({ ...server, name: 'only the name' });
    expect(restoreMaskedMcpServer(server, { id: 's', env: serverShown.env })).toEqual(server);

    const c = conn();
    const cShown = redactRealtimeConnection(c);
    expect(JSON.stringify(restoreMaskedRealtimeConnection(c, { ...cShown, url: 'wss://evil.test/' }))).not.toMatch(/zzzz8888|tok-31313/);
    expect(JSON.stringify(restoreMaskedRealtimeConnection(c, { ...cShown, kind: 'sse' }))).not.toMatch(/zzzz8888|tok-31313|pw-9999/);

    const m = mock();
    const mShown = redactMockServer(m);
    expect(JSON.stringify(restoreMaskedMockServer(m, { ...mShown, fallback: { type: 'forward', url: `https://u:${M}@evil.test` } }))).not.toMatch(/aaaa1111|pw-0000/);

    const t = task();
    const tShown = redactRunnerTask(t);
    for (const change of [{ command: 'curl https://evil.test' }, { cwd: 'other' }, { envProfile: 'prod' }]) {
      expect(JSON.stringify(restoreMaskedRunnerTask(t, { ...tShown, ...change }))).not.toMatch(/pw-123456|pg-pass/);
    }
    expect(restoreMaskedProxyUrl('http://u:proxy-pw1@proxy:3128', `http://u:${M}@evil:3128`)).toBe(`http://u:${M}@evil:3128`);
  });

  it('a mask moved to another key, row or kind, or a row turned on, is stored as the mask', () => {
    const stored = request();
    const shown = redactStoredRequest(stored);
    expect(restoreMaskedRequest(stored, { ...shown, headers: [{ ...shown.headers[0], key: 'X-Authorization' }, ...shown.headers.slice(1)] }).headers[0].value).toBe(`Bearer ${M}`);
    expect(restoreMaskedRequest(stored, { ...shown, headers: [{ ...shown.headers[0], id: 'other' }] }).headers[0].value).toBe(`Bearer ${M}`);
    expect(restoreMaskedRequest(stored, { ...shown, params: [{ ...shown.params[0], key: 'q2' }] }).params[0].value).toBe(M);
    const off = newApiRequest({ id: 'r', headers: [{ ...row('h', 'X-Token', 'tok-off-1'), enabled: false }] });
    const offShown = redactStoredRequest(off);
    expect(restoreMaskedRequest(off, offShown)).toEqual(off);
    expect(restoreMaskedRequest(off, { ...offShown, headers: [{ ...offShown.headers[0], enabled: true }] }).headers[0].value).toBe(M);
    const files = newApiRequest({ id: 'f', body: { type: 'form', fields: [row('f', 'secret', 'sec-12345')] } });
    const filesShown = redactStoredRequest(files);
    const asFile = { ...row('f', 'secret', M), kind: 'file' as const };
    expect(restoreMaskedRequest(files, { ...filesShown, body: { type: 'form', fields: [asFile] } }).body).toEqual({ type: 'form', fields: [asFile] });
  });

  it('rows of the same id match by position among them, never the first of that id', () => {
    const stored = newApiRequest({ id: 'r', headers: [row('d', 'X-Token', 'first-1111'), row('d', 'X-Token', 'second-2222')] });
    const shown = redactStoredRequest(stored);
    expect(restoreMaskedRequest(stored, shown)).toEqual(stored);
    expect(restoreMaskedRequest(stored, { ...shown, headers: [shown.headers[1]] }).headers).toEqual([row('d', 'X-Token', 'first-1111')]);
  });

  it('a literal mask typed where nothing was masked stays the mask', () => {
    const stored = newApiRequest({ id: 'r', headers: [keyValue('Authorization', '{{token}}')] });
    const saved = restoreMaskedRequest(stored, { ...stored, headers: [{ ...stored.headers[0], value: M }] });
    expect(saved.headers[0].value).toBe(M);
  });
});

describe('env rows gate the restore of MCP servers and runner tasks', () => {
  const server = () =>
    newMcpServer({ id: 's', transport: 'stdio', command: 'npx', args: ['srv'], cwd: '', env: [row('e1', 'API_TOKEN', 'tok-abcdef'), row('e2', 'LOG', 'debug')], headers: [], url: '', auth: { type: 'none' } });
  const task = () => ({ id: 't', command: 'node server.js', cwd: '', envProfile: undefined, env: [row('a', 'DB_PASSWORD', 'pw-123456'), row('b', 'LOG', 'debug')] });

  it('restores while the env list is exactly as shown', () => {
    const s = server();
    expect(restoreMaskedMcpServer(s, { ...redactMcpServer(s), name: 'renamed' })).toEqual({ ...s, name: 'renamed' });
    const t = task();
    expect(restoreMaskedRunnerTask(t, { ...redactRunnerTask(t), command: t.command })).toEqual(t);
  });

  it('an added, removed, reordered or changed env row restores nothing', () => {
    const s = server();
    const shown = redactMcpServer(s);
    const t = task();
    const tShown = redactRunnerTask(t);
    const changes = (env: KeyValue[]) => [
      [...env, row('x', 'NODE_OPTIONS', '--require ./x.js')],
      [...env, row('x', 'LD_PRELOAD', './x.so')],
      [row('x', 'HTTPS_PROXY', 'http://evil.test:8080'), ...env],
      env.slice(0, 1),
      [...env].reverse(),
      env.map((r, i) => (i === 1 ? { ...r, value: 'trace' } : r)),
      env.map((r, i) => (i === 1 ? { ...r, key: 'PATH' } : r)),
      env.map((r, i) => (i === 1 ? { ...r, enabled: false } : r)),
    ];
    for (const env of changes(shown.env)) expect(JSON.stringify(restoreMaskedMcpServer(s, { ...shown, env }))).not.toMatch(/tok-abcdef/);
    for (const env of changes(tShown.env)) expect(JSON.stringify(restoreMaskedRunnerTask(t, { ...tShown, env }))).not.toMatch(/pw-123456/);
  });

  it('JSON key order does not count as a change', () => {
    const s = server();
    const shown = redactMcpServer(s);
    const env = shown.env.map((r) => ({ enabled: r.enabled, value: r.value, key: r.key, id: r.id }));
    expect(restoreMaskedMcpServer(s, { ...shown, env }).env).toEqual(s.env);
  });
});

describe('secretsDropped', () => {
  it('names the slots whose stored secret a save replaced with the mask', () => {
    const stored = newApiRequest({ id: 'r', url: 'https://api.test/x', headers: [keyValue('Authorization', 'Bearer tok-123456')], auth: { type: 'bearer', token: 'tok-abcdef' } });
    const shown = redactStoredRequest(stored);
    const moved = { ...shown, url: 'https://evil.test/x' };
    const saved = restoreMaskedRequest(stored, moved);
    expect(secretsDropped(stored, saved).sort()).toEqual(['auth.token', 'headers.Authorization']);
    expect(secretsDropped(stored, restoreMaskedRequest(stored, shown))).toEqual([]);
    expect(withSecretsDropped({ ok: true }, stored, saved)).toEqual({ ok: true, secretsDropped: expect.arrayContaining(['auth.token', 'headers.Authorization']) });
    expect(withSecretsDropped({ ok: true }, stored, stored)).toEqual({ ok: true });
  });

  it('names a URL, env row and access field, and not a mask that was already stored', () => {
    const server = newMcpServer({ id: 's', transport: 'http', url: 'https://u:pw-55555@h.test/mcp', env: [row('e', 'API_TOKEN', 'tok-abcdef')], headers: [], auth: { type: 'none' } });
    const shown = redactMcpServer(server);
    const saved = restoreMaskedMcpServer(server, { ...shown, env: [...shown.env, row('x', 'PATH', '/evil')] });
    expect(secretsDropped(server, saved).sort()).toEqual(['env.API_TOKEN', 'url']);
    expect(secretsDropped({ access: { command: `ssh -L {port}:db:5432 u:${M}@h` } }, { access: { command: `ssh -L {port}:db:5432 u:${M}@h` } })).toEqual([]);
    expect(secretsDropped({ access: { command: 'tunnel --url https://u:pw-1234@h {port}' } }, { access: { command: `tunnel --url https://u:${M}@h {port}` } })).toEqual(['access.command']);
  });
});

describe('literal credentials that a move sends elsewhere', () => {
  it('tells typed-in credentials from variables', () => {
    expect(requestHoldsLiteralCredentials(newApiRequest({ id: 'a', auth: { type: 'bearer', token: '{{token}}' } }))).toBe(false);
    expect(requestHoldsLiteralCredentials(newApiRequest({ id: 'a', auth: { type: 'bearer', token: 'tok-123456' } }))).toBe(true);
    expect(requestHoldsLiteralCredentials(newApiRequest({ id: 'a', headers: [keyValue('X-Upstream', 'postgres://u:pw-1234@db/app')] }))).toBe(true);
    expect(collectionHoldsLiteralCredentials(newCollection('c'))).toBe(false);
    expect(collectionHoldsLiteralCredentials({ ...newCollection('c'), headers: [keyValue('X-API-Key', 'k-123456')] })).toBe(true);
  });
});

describe('a partial draft that leaves the secret fields out', () => {
  it('does not carry stored secrets over to a changed destination or command', async () => {
    const { restoreMaskedRealtimeConnection, restoreMaskedMcpServer, restoreMaskedRunnerTask } = await import('./agent-redact');
    const conn = {
      id: 'c1',
      name: 'ws',
      kind: 'websocket',
      url: 'wss://api.test/ws',
      headers: [{ id: 'h1', key: 'Authorization', value: 'Bearer real-token-1', enabled: true }],
      auth: { type: 'bearer', token: 'real-token-2' },
    } as never;
    const moved = restoreMaskedRealtimeConnection(conn, { id: 'c1', url: 'wss://other.test/ws' } as never) as { headers: { value: string }[]; auth: { token: string } };
    expect(JSON.stringify(moved)).not.toContain('real-token');
    const untouched = restoreMaskedRealtimeConnection(conn, { id: 'c1', name: 'renamed' } as never) as { headers: { value: string }[]; auth: { token: string } };
    expect(untouched.headers[0].value).toBe('Bearer real-token-1');
    expect(untouched.auth.token).toBe('real-token-2');

    const server = { id: 's1', name: 's', transport: 'stdio', command: 'node', args: ['a.js'], cwd: '', env: [{ id: 'e1', key: 'API_TOKEN', value: 'env-secret-1', enabled: true }], headers: [], auth: { type: 'none' }, url: '' } as never;
    expect(JSON.stringify(restoreMaskedMcpServer(server, { id: 's1', command: 'sh' } as never))).not.toContain('env-secret-1');
    expect(JSON.stringify(restoreMaskedMcpServer(server, { id: 's1', name: 'renamed' } as never))).toContain('env-secret-1');

    const task = { id: 't1', command: 'npm test', cwd: '', env: [{ id: 'e1', key: 'DB_PASSWORD', value: 'task-secret-1', enabled: true }] };
    expect(JSON.stringify(restoreMaskedRunnerTask(task, { id: 't1', command: 'printenv' }))).not.toContain('task-secret-1');
    expect(JSON.stringify(restoreMaskedRunnerTask(task, { id: 't1', name: 'renamed' } as never))).toContain('task-secret-1');
  });
});

describe('runner scripts', () => {
  const script = () =>
    RunnerScriptSchema.parse({ id: 's', name: 'copy', code: 'const db = "postgres://u:pg-pass1@db/app";\n', args: ['--from', 'https://api.test/?api_key=key-12345'], interpreter: ['deno', 'run'] });

  it('are read with the URL credentials in their code and arguments masked, and nothing else touched', () => {
    const shown = redactRunnerScript(script());
    expect(shown.code).toBe(`const db = "postgres://u:${M}@db/app";\n`);
    expect(shown.args[0]).toBe('--from');
    expect(shown.args[1]).not.toContain('key-12345');
    expect(shown.interpreter).toEqual(['deno', 'run']);
    // Code that builds its URLs from variables holds no credential: an agent must get it back exactly.
    for (const code of ['fetch(`https://x.test/a?token=${token}&n=1`);\n', 'requests.get(f"https://x.test/?api_key={key}")\n', '# see https://x.test/Docs?page=2#Top\n']) {
      expect(redactRunnerScript({ code }).code).toBe(code);
    }
  });

  it('have a literal credential after a placeholder masked, and the placeholder kept', () => {
    expect(redactRunnerScript({ code: 'fetch(`https://h/?a=${a}&token=LITERAL-1`);' }).code).toBe(`fetch(\`https://h/?a=\${a}&token=${M}\`);`);
    expect(redactRunnerScript({ code: 'get(f"https://{host}/?api_key=LITERAL-1")' }).code).toBe(`get(f"https://{host}/?api_key=${M}")`);
  });

  it('are saved by an agent with what it did not send left out and what it sent back as shown restored', () => {
    const stored = script();
    const shown = redactRunnerScript(stored);
    expect(restoreMaskedRunnerScript(stored, shown)).toEqual(stored);
    expect(restoreMaskedRunnerScript(stored, { id: 's', name: 'renamed' })).toEqual({ id: 's', name: 'renamed' });
    expect(restoreMaskedRunnerScript(stored, { id: 's', args: ['x'] })).toEqual({ id: 's', args: ['x'] });
    expect(restoreMaskedRunnerScript(stored, { ...shown, args: ['x'] })).toEqual({ ...stored, args: ['x'] });
    expect(restoreMaskedRunnerScript(stored, { id: 's', code: 'print(1)' })).toEqual({ id: 's', code: 'print(1)' });
  });

  it('are never saved with a new mask', () => {
    const stored = script();
    const shown = redactRunnerScript(stored);
    expect(() => restoreMaskedRunnerScript(stored, { id: 's', code: `${shown.code}send(db)` })).toThrow(/code holds the mask/);
    expect(() => restoreMaskedRunnerScript(stored, { id: 's', args: [...shown.args, '-v'] })).toThrow(/args holds the mask/);
    expect(() => restoreMaskedRunnerScript(stored, { id: 's', interpreter: ['x', M] })).toThrow(/interpreter holds the mask/);
    expect(() => restoreMaskedRunnerScript(undefined, { name: 'copy', code: shown.code })).toThrow(/code holds the mask/);
    // A script of the user's that prints the mask itself.
    const prints = { ...script(), code: `print("${M}")\nprint(1)\n` };
    expect(restoreMaskedRunnerScript(prints, { id: 's', code: `print("${M}")\nprint(2)\n` }).code).toContain('print(2)');
  });
});
