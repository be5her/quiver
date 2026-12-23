import { describe, expect, it } from 'vitest';
import { keyValue, newApiRequest, type ApiRequest, type HistoryEntry } from './models/api';
import { REDACTED, isSecretName, redactHistoryEntry, redactLiteral, redactRequest, redactSent, redactUrl, requestSecretValues, scrubDeep, scrubCode, scrubResponse, scrubSecrets, scrubShown, scrubText, secretMatcher, urlSecretValues, urlScrubValues, textUrlScrubValues, basicAuthForms } from './redact';

const M = REDACTED;

describe('isSecretName', () => {
  it('knows credential headers and parameters', () => {
    for (const name of [
      'Authorization', 'proxy-authorization', ' Cookie ', 'X-API-Key', 'apikey', 'api_key', 'X-Auth-Token', 'access_token', 'client_secret', 'password', 'passwd', 'key', 'sig', 'X-Amz-Signature', 'X-Access-Key',
      'X-Auth', 'auth', 'sid', 'X-Session-Id', 'session', 'PHPSESSID', 'pass', 'pwd', 'passphrase', 'private_key', 'Ocp-Apim-Subscription-Key', 'client-key', 'app_key', 'license_key', 'jwt', 'otp', 'pin',
    ]) {
      expect(isSecretName(name), name).toBe(true);
    }
  });

  it('leaves ordinary names alone', () => {
    for (const name of ['Content-Type', 'Accept', 'X-Request-Id', 'page', 'keyword', 'author', 'monkey', 'q', 'pinned', 'passenger', 'keynote', 'authored', 'code']) expect(isSecretName(name), name).toBe(false);
  });
});

describe('redactLiteral', () => {
  it('masks literal text and keeps variable references', () => {
    expect(redactLiteral('eyJhbGciOi.payload.sig')).toBe(M);
    expect(redactLiteral('{{fina-token}}')).toBe('{{fina-token}}');
    expect(redactLiteral('{{ token }}')).toBe('{{ token }}');
    expect(redactLiteral('prefix-{{id}}-suffix')).toBe(`${M}{{id}}${M}`);
    expect(redactLiteral('{{a}} {{b}}')).toBe('{{a}} {{b}}');
  });

  it('leaves empty values empty and is stable when applied twice', () => {
    expect(redactLiteral('')).toBe('');
    expect(redactLiteral('  ')).toBe('  ');
    expect(redactLiteral(redactLiteral('secret'))).toBe(M);
  });
});

describe('scrubSecrets', () => {
  it('masks a secret as it is, URL-encoded and form-encoded', () => {
    expect(scrubSecrets('{"t":"p@ss word"}', ['p@ss word'])).toBe(`{"t":"${M}"}`);
    expect(scrubSecrets('a=p%40ss%20word&b=1', ['p@ss word'])).toBe(`a=${M}&b=1`);
    expect(scrubSecrets('a=p%40ss+word&b=1', ['p@ss word'])).toBe(`a=${M}&b=1`);
    expect(scrubSecrets('token token', ['token'])).toBe(`${M} ${M}`);
  });

  it('masks a secret as a JSON encoder writes it inside a string, with / escaped or not', () => {
    const secret = 'a"b\\c/d';
    expect(scrubSecrets('{"t":"a\\"b\\\\c/d","u":1}', [secret])).toBe(`{"t":"${M}","u":1}`);
    expect(scrubSecrets('{"t":"a\\"b\\\\c\\/d"}', [secret])).toBe(`{"t":"${M}"}`);
    expect(scrubSecrets('{"t":"line\\nbreak\\u0001"}', ['line\nbreak\u0001'])).toBe(`{"t":"${M}"}`);
    expect(scrubSecrets('plain a"b\\c/d too', [secret])).toBe(`plain ${M} too`);
    // A secret with nothing to escape has one JSON form, its own.
    expect(scrubSecrets('{"t":"s3cret"}', ['s3cret'])).toBe(`{"t":"${M}"}`);
  });

  it('takes the longest secret first, skips short ones and leaves the rest of the text', () => {
    expect(scrubSecrets('abcdef abcd', ['abcd', 'abcdef'])).toBe(`${M} ${M}`);
    expect(scrubSecrets('a1 b1 c1', ['1', 'a1', ''])).toBe('a1 b1 c1');
    expect(scrubSecrets('nothing here', ['s3cret'])).toBe('nothing here');
    expect(scrubSecrets('as is')).toBe('as is');
    expect(scrubSecrets(scrubSecrets('x s3cret', ['s3cret']), ['s3cret', M])).toBe(`x ${M}`);
  });
});

describe('redactUrl', () => {
  it('masks credential query parameters and leaves the others', () => {
    expect(redactUrl('https://api.example.com/v1/items?page=2&api_key=abc123&q=a%20b')).toBe(`https://api.example.com/v1/items?page=2&api_key=${M}&q=a%20b`);
    expect(redactUrl('https://x.test/cb?access_token=tok&state=1#frag')).toBe(`https://x.test/cb?access_token=${M}&state=1#frag`);
    expect(redactUrl('https://x.test/a?flag&token=')).toBe('https://x.test/a?flag&token=');
  });

  it('masks a parameter named by the caller, whatever its case or encoding', () => {
    expect(redactUrl('https://x.test/a?X%2DCustom=abc&b=1', { names: ['x-custom'] })).toBe(`https://x.test/a?X%2DCustom=${M}&b=1`);
  });

  it('masks the password before @ and keeps the user', () => {
    expect(redactUrl('https://ada:hunter2@db.example.com:8443/x?y=1')).toBe(`https://ada:${M}@db.example.com:8443/x?y=1`);
    expect(redactUrl('https://{{user}}:{{pass}}@host/x')).toBe('https://{{user}}:{{pass}}@host/x');
    expect(redactUrl('https://host:8080/users/a@b.com?mail=a@b.com')).toBe('https://host:8080/users/a@b.com?mail=a@b.com');
  });

  it('keeps variable references in a URL that is not resolved yet', () => {
    expect(redactUrl('{{baseUrl}}/things?token={{token}}&key=literal')).toBe(`{{baseUrl}}/things?token={{token}}&key=${M}`);
  });

  it('scrubs known secret values anywhere, plain or URL-encoded, but not short ones', () => {
    expect(redactUrl('https://api.telegram.org/bot123:ABC/getMe', { values: ['123:ABC'] })).toBe(`https://api.telegram.org/bot${M}/getMe`);
    expect(redactUrl('https://x.test/a?next=p%40ss%2Fword&b=1', { values: ['p@ss/word'] })).toBe(`https://x.test/a?next=${M}&b=1`);
    expect(redactUrl('https://x.test/a1/b1?c=1', { values: ['1', 'a1'] })).toBe('https://x.test/a1/b1?c=1');
    expect(redactUrl('https://x.test/abcdef/abcd', { values: ['abcd', 'abcdef'] })).toBe(`https://x.test/${M}/${M}`);
  });

  it('changes nothing the second time', () => {
    const once = redactUrl('https://ada:pw@x.test/a?api_key=abc&sig=1', { values: ['abc'] });
    expect(redactUrl(once, { values: ['abc'] })).toBe(once);
    expect(redactUrl('')).toBe('');
  });
});

function request(partial: Partial<ApiRequest>): ApiRequest {
  return newApiRequest({ name: 'r', method: 'POST', url: 'https://merchant.example.com/auth/v1/login', ...partial });
}

describe('redactRequest', () => {
  it('masks a token typed straight into the auth tab', () => {
    const out = redactRequest(request({ auth: { type: 'bearer', token: 'eyJhbGciOi.payload.sig' } }));
    expect(out.auth).toEqual({ type: 'bearer', token: M });
  });

  it('masks the password of basic auth and the value of an API key, keeping user and key name', () => {
    expect(redactRequest(request({ auth: { type: 'basic', username: 'ada', password: 'hunter2' } })).auth).toEqual({ type: 'basic', username: 'ada', password: M });
    expect(redactRequest(request({ auth: { type: 'apikey', key: 'X-Api-Key', value: 'k-123', in: 'header' } })).auth).toEqual({ type: 'apikey', key: 'X-Api-Key', value: M, in: 'header' });
  });

  it('keeps auth that only references variables, so the request can be sent again from history', () => {
    const bearer = request({ auth: { type: 'bearer', token: '{{fina-token}}' } });
    expect(redactRequest(bearer)).toEqual(bearer);
    const none = request({});
    expect(redactRequest(none)).toEqual(none);
  });

  it('masks an Authorization header when the auth tab is not used, keeping the scheme', () => {
    const out = redactRequest(
      request({
        headers: [keyValue('Authorization', 'Bearer eyJhbGciOi'), keyValue('authorization', 'Basic YWRhOmh1bnRlcjI=', false), keyValue('Proxy-Authorization', 'rawtoken'), keyValue('Authorization', 'Bearer {{token}}'), keyValue('Accept', 'application/json')],
      }),
    );
    expect(out.headers.map((h) => h.value)).toEqual([`Bearer ${M}`, `Basic ${M}`, M, 'Bearer {{token}}', 'application/json']);
  });

  it('masks other credential headers, parameters and the URL', () => {
    const out = redactRequest(
      request({
        url: 'https://ada:pw@x.test/a?api_key=inline&page=1',
        headers: [keyValue('X-API-Key', 'k-123'), keyValue('Cookie', 'sid=abc; theme=dark'), keyValue('X-Trace', 'keep')],
        params: [keyValue('access_token', 'tok'), keyValue('page', '2'), keyValue('token', '{{t}}')],
      }),
    );
    expect(out.url).toBe(`https://ada:${M}@x.test/a?api_key=${M}&page=1`);
    expect(out.headers.map((h) => h.value)).toEqual([M, M, 'keep']);
    expect(out.params.map((p) => p.value)).toEqual([M, '2', '{{t}}']);
  });

  it('masks the parameter an API key in the query is sent as', () => {
    const out = redactRequest(request({ url: 'https://x.test/a?appid=inline', auth: { type: 'apikey', key: 'appid', value: 'k-123', in: 'query' }, params: [keyValue('appid', 'again')] }));
    expect(out.url).toBe(`https://x.test/a?appid=${M}`);
    expect(out.params[0].value).toBe(M);
  });

  it('leaves the body and the rest of the request alone, and does not change its argument', () => {
    const original = request({ body: { type: 'json', content: '{"password":"in the body"}' }, auth: { type: 'bearer', token: 'abc' }, description: 'token: see wiki' });
    const copy = structuredClone(original);
    const out = redactRequest(original);
    expect(original).toEqual(copy);
    expect(out).toEqual({ ...original, auth: { type: 'bearer', token: M } });
  });

  it('changes nothing the second time', () => {
    const once = redactRequest(request({ auth: { type: 'basic', username: 'ada', password: 'pw' }, headers: [keyValue('Authorization', 'Bearer abc')], url: 'https://x.test/a?key=1' }));
    expect(JSON.stringify(redactRequest(once))).toBe(JSON.stringify(once));
  });

  it('survives requests stored by an older version with fields missing', () => {
    const old = { id: 'x', name: 'old', method: 'GET', url: 'https://x.test/?token=abc' } as unknown as ApiRequest;
    expect(redactRequest(old).url).toBe(`https://x.test/?token=${M}`);
  });
});

describe('requestSecretValues', () => {
  it('collects what the resolved request sends as credentials', () => {
    const resolved = request({
      auth: { type: 'basic', username: 'ada', password: 'hunter2' },
      headers: [keyValue('Authorization', 'Bearer abc.def'), keyValue('X-Api-Key', ' k-123 '), keyValue('Accept', '*/*')],
      params: [keyValue('token', 'tok-9'), keyValue('page', '2'), keyValue('sig', '')],
    });
    // A Basic password in its base64 wire forms too (standard, URL-safe without padding).
    expect(requestSecretValues(resolved)).toEqual(['hunter2', 'YWRhOmh1bnRlcjI=', 'YWRhOmh1bnRlcjI', 'abc.def', 'k-123', 'tok-9']);
    expect(requestSecretValues(request({ auth: { type: 'bearer', token: 't0ken' } }))).toEqual(['t0ken']);
    expect(requestSecretValues(request({ auth: { type: 'apikey', key: 'k', value: 'v4lue', in: 'query' } }))).toEqual(['v4lue']);
  });

  it('includes credential parameters written into the URL itself', () => {
    expect(requestSecretValues(request({ url: 'https://x.test/a?page=2&api_key=in%20url&flag#token=no' }))).toEqual(['in url']);
  });

  it('includes a password in the URL, after a user name that holds an @', () => {
    expect(urlSecretValues('https://ada:pw1@x.test/a')).toEqual(['pw1']);
    expect(urlSecretValues('https://alice@corp.com:pa%40ss@x.test/a?b=c@d')).toEqual(['pa@ss']);
    expect(urlSecretValues('https://alice@x.test/a')).toEqual([]);
    expect(urlSecretValues('https://x.test/a@b:c')).toEqual([]);
  });
});

describe('redactSent', () => {
  const sent = {
    method: 'POST' as const,
    url: 'https://x.test/pay?ref=s3cr3t-ref&appid=k-123&page=1',
    headers: [
      ['Authorization', 'Bearer s3cr3t-tok'],
      ['X-Api-Key', 'k-123'],
      ['X-Note', 'for s3cr3t-ref'],
      ['Content-Type', 'application/json'],
    ] as [string, string][],
    bodyPreview: '{"token":"s3cr3t-tok","n":1}',
  };

  it('masks credential headers by name and the known secrets everywhere else', () => {
    expect(redactSent(sent, { names: ['appid'], values: ['s3cr3t-ref', 's3cr3t-tok'] })).toEqual({
      method: 'POST',
      url: `https://x.test/pay?ref=${M}&appid=${M}&page=1`,
      headers: [
        ['Authorization', `Bearer ${M}`],
        ['X-Api-Key', M],
        ['X-Note', `for ${M}`],
        ['Content-Type', 'application/json'],
      ],
      bodyPreview: `{"token":"${M}","n":1}`,
    });
  });

  it('still masks credential headers when nothing else is known, and copes with no body', () => {
    const out = redactSent({ ...sent, bodyPreview: null });
    expect(out.headers.slice(0, 3)).toEqual([
      ['Authorization', `Bearer ${M}`],
      ['X-Api-Key', M],
      ['X-Note', 'for s3cr3t-ref'],
    ]);
    expect(out.bodyPreview).toBeNull();
    expect(sent.headers[0][1]).toBe('Bearer s3cr3t-tok');
  });
});

describe('redactHistoryEntry', () => {
  const entry = (req: ApiRequest, url: string): HistoryEntry => ({ id: 'h1', at: '2026-09-30T10:00:00.000Z', requestId: null, method: req.method, url, status: 200, durationMs: 12, error: null, request: req });

  it('masks the stored request and the URL that went on the wire', () => {
    const req = request({ url: '{{baseUrl}}/pay', auth: { type: 'apikey', key: 'appid', value: '{{appKey}}', in: 'query' }, params: [keyValue('ref', '{{secretRef}}')] });
    const out = redactHistoryEntry(entry(req, 'https://pay.test/pay?ref=s3cr3t-ref&appid=k-123'), { values: ['s3cr3t-ref'] });
    expect(out.url).toBe(`https://pay.test/pay?ref=${M}&appid=${M}`);
    expect(out.request).toEqual(req);
    expect(out).toMatchObject({ id: 'h1', status: 200, durationMs: 12 });
  });

  it('masks the credential fields of a urlencoded or multipart body', () => {
    const req = request({ body: { type: 'urlencoded', fields: [keyValue('password', 'pw-777777'), keyValue('user', 'ada')] } });
    const out = redactHistoryEntry(entry(req, 'https://x.test/login'));
    expect(out.request.body).toEqual({ type: 'urlencoded', fields: [{ ...req.body.type === 'urlencoded' ? req.body.fields[0] : {}, value: M }, req.body.type === 'urlencoded' ? req.body.fields[1] : null] });
  });

  it('masks a secret an error message quotes', () => {
    const failed = { ...entry(request({ url: '{{baseUrl}}/x?ref={{secretRef}}' }), 'htp:/bad/x?ref=s3cr3t-ref'), status: null, error: 'Failed to parse URL from htp:/bad/x?ref=s3cr3t-ref' };
    const out = redactHistoryEntry(failed, { values: ['s3cr3t-ref'] });
    expect(out.error).toBe(`Failed to parse URL from htp:/bad/x?ref=${M}`);
    expect(out.url).toBe(`htp:/bad/x?ref=${M}`);
    expect(Object.keys(out)).toEqual(Object.keys(failed));
  });

  it('cleans an entry written before masking existed, once', () => {
    const old = entry(request({ auth: { type: 'bearer', token: 'eyJhbGciOi' }, headers: [keyValue('Authorization', 'Bearer eyJhbGciOi')] }), 'https://merchant.example.com/auth/v1/login?api_key=abc');
    const clean = redactHistoryEntry(old);
    expect(JSON.stringify(clean)).not.toContain('eyJhbGciOi');
    expect(clean.url).toBe(`https://merchant.example.com/auth/v1/login?api_key=${M}`);
    expect(JSON.stringify(redactHistoryEntry(clean))).toBe(JSON.stringify(clean));
  });
});

describe('scrubResponse', () => {
  const response = {
    headers: [
      ['X-Auth-Token', 'tok-secret-1'],
      ['Location', 'https://api.test/next?access_token=other-2&page=1'],
      ['Set-Cookie', 'sid=tok-secret-1; Path=/'],
      ['X-Note', 'plain'],
    ] as [string, string][],
    body: '{"token":"tok-secret-1","other":"other-2"}',
    bodyEncoding: 'utf8' as const,
  };

  it('scrubs the known secrets from headers and body and masks a Location as a URL', () => {
    const out = scrubResponse(response, { values: ['tok-secret-1'] });
    expect(out.headers).toEqual([
      ['X-Auth-Token', M],
      ['Location', `https://api.test/next?access_token=${M}&page=1`],
      ['Set-Cookie', `sid=${M}; Path=/`],
      ['X-Note', 'plain'],
    ]);
    expect(out.body).toBe(`{"token":"${M}","other":"other-2"}`);
  });

  it('leaves a binary body alone, and the response as it is when nothing is known', () => {
    expect(scrubResponse({ ...response, bodyEncoding: 'base64' as const }, { values: ['tok-secret-1'] }).body).toBe(response.body);
    expect(scrubResponse(response)).toBe(response);
  });
});

describe('scrubText and scrubDeep', () => {
  it('masks the credentials of every URL in a text and the given values', () => {
    expect(scrubText('GET https://u:pw-1234@h.test/a?token=tttt9999&x=1 failed: sekret-99', ['sekret-99'])).toBe(`GET https://u:${M}@h.test/a?token=${M}&x=1 failed: ${M}`);
    expect(scrubText('no url here')).toBe('no url here');
    expect(scrubText('redis://:pass-777@cache:6379 refused')).toBe(`redis://:${M}@cache:6379 refused`);
  });

  it('walks arrays and plain objects, and leaves the value given as it is', () => {
    const details = { url: 'https://h.test/?api_key=kkkk1111', output: ['line with vvvv2222'], nested: { status: 401, body: '"vvvv2222"' } };
    const copy = structuredClone(details);
    expect(scrubDeep(details, ['vvvv2222'])).toEqual({ url: `https://h.test/?api_key=${M}`, output: [`line with ${M}`], nested: { status: 401, body: `"${M}"` } });
    expect(details).toEqual(copy);
    const cyclic: Record<string, unknown> = { a: 'x' };
    cyclic.self = cyclic;
    expect(scrubDeep(cyclic)).toEqual({ a: 'x', self: M });
  });

  it('scrubs an object referenced twice in both places, and objects with toJSON as their JSON form', () => {
    const shared = { type: 'string', description: 'has vvvv2222' };
    expect(scrubDeep({ properties: { a: shared, b: shared }, list: [shared, shared] }, ['vvvv2222'])).toEqual({
      properties: { a: { type: 'string', description: `has ${M}` }, b: { type: 'string', description: `has ${M}` } },
      list: [
        { type: 'string', description: `has ${M}` },
        { type: 'string', description: `has ${M}` },
      ],
    });
    const at = new Date('2026-01-02T03:04:05.000Z');
    expect(scrubDeep({ url: new URL('https://u:pw-12345@h.test/'), at })).toEqual({ url: `https://u:${M}@h.test/`, at: '2026-01-02T03:04:05.000Z' });
  });

  it('takes the secret values prepared once', () => {
    const matcher = secretMatcher(['vvvv2222', 'tok-abcdef', 'ab']);
    expect(scrubSecrets('vvvv2222 tok-abcdef ab', matcher)).toBe(`${M} ${M} ab`);
    expect(scrubText('https://h.test/?q=tok-abcdef', matcher)).toBe(`https://h.test/?q=${M}`);
    expect(scrubDeep(['vvvv2222'], matcher)).toEqual([M]);
    expect(secretMatcher([]).pattern).toBeNull();
  });
});

describe('redactUrl and userinfo', () => {
  it('masks everything after the first colon up to the last @ before the path', () => {
    expect(redactUrl('https://alice@corp.com:hunter22@host.test/a')).toBe(`https://alice@corp.com:${M}@host.test/a`);
    expect(redactUrl('https://alice:p@ssword@host.test/a')).toBe(`https://alice:${M}@host.test/a`);
    expect(redactUrl('https://alice:p@ssword@host.test/a')).not.toContain('ssword');
  });

  it('masks a userinfo without a colon whole: a token', () => {
    expect(redactUrl('https://ghp_xxxx1234@github.com/o/r.git')).toBe(`https://${M}@github.com/o/r.git`);
    expect(redactUrl('https://{{token}}@github.com/o/r.git')).toBe('https://{{token}}@github.com/o/r.git');
  });

  it('leaves an @ after the path, or after a backslash, alone', () => {
    expect(redactUrl('https://x.test/a@b:c')).toBe('https://x.test/a@b:c');
    expect(redactUrl('https://evil.com\\@api.example.com/')).toBe('https://evil.com\\@api.example.com/');
  });
});

describe('what agents read is scrubbed of every form a credential takes', () => {
  it('urlScrubValues adds a token used as the whole userinfo, not a user name', () => {
    expect(urlScrubValues('https://ghp_abcdef123456@github.com/o/r.git')).toEqual(['ghp_abcdef123456']);
    expect(urlScrubValues('wss://tok-1234567@ws.test/')).toEqual(['tok-1234567']);
    expect(urlScrubValues('https://git@github.com/o/r')).toEqual([]);
    expect(urlScrubValues('https://{{token}}@github.com/')).toEqual([]);
    expect(urlSecretValues('https://ghp_abcdef123456@github.com/')).toEqual([]);
    expect(urlScrubValues('https://u:p%40ss-word@h.test/')).toEqual(expect.arrayContaining(['p@ss-word', 'p%40ss-word']));
    expect(textUrlScrubValues('upstream postgres://u:pw-12345@db/app and https://tok-abcdefgh@h.test')).toEqual(['pw-12345', 'tok-abcdefgh']);
  });

  it('basicAuthForms gives the base64 user:password, standard and URL-safe', () => {
    const forms = basicAuthForms('user', 'p>?~p>?~');
    expect(forms).toContain(btoa('user:p>?~p>?~'));
    expect(forms.some((f) => /[-_]/.test(f) && !/[+/]/.test(f))).toBe(true);
    expect(basicAuthForms('user', '')).toEqual([]);
  });

  it('requestSecretValues collects the URL passwords of any row and the Basic wire forms', () => {
    const request = newApiRequest({
      url: 'https://api.test/x',
      headers: [keyValue('X-Upstream', 'postgres://u:pw-upstream@db/app')],
      params: [keyValue('next', 'https://u:pw-callback@h.test/cb')],
      body: { type: 'urlencoded', fields: [keyValue('target', 'https://u:pw-field1@h.test')] },
      auth: { type: 'basic', username: 'user', password: 'pw-basic1' },
    } as Partial<ApiRequest>);
    const values = requestSecretValues(request);
    expect(values).toEqual(expect.arrayContaining(['pw-upstream', 'pw-callback', 'pw-field1', 'pw-basic1', btoa('user:pw-basic1')]));
    // Percent-encoded into the URL, the by-value scrub still finds it.
    expect(redactUrl(`https://api.test/x?next=${encodeURIComponent('https://u:pw-callback@h.test/cb')}`, { values })).not.toContain('pw-callback');
  });

  it('redactSent masks URL credentials in other headers and the body', () => {
    const sent = redactSent({ method: 'POST', url: 'https://api.test/', headers: [['X-Upstream', 'postgres://u:pw-upstream@db/app']], bodyPreview: 'go to https://u:pw-body12@h.test' });
    expect(JSON.stringify(sent)).not.toMatch(/pw-upstream|pw-body12/);
  });
});

describe('URLs in a text', () => {
  const M = REDACTED;

  it('are read in one pass, however long a run of letters is', () => {
    const started = performance.now();
    for (const text of ['a'.repeat(1_000_000), 'a://'.repeat(250_000), 'a://{'.repeat(200_000), `https://h/${'{'.repeat(1_000_000)}`, `https://h/?token=${'x'.repeat(1_000_000)}`, '\uE000'.repeat(1_000_000)]) {
      scrubText(text);
      scrubCode(text);
      scrubShown(text);
      textUrlScrubValues(text);
    }
    // Quadratic, one of these took minutes.
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(scrubText(`${'a'.repeat(1_000_000)}://u:secret-1@h`)).toContain(`://u:${M}@h`);
  }, 30_000);

  it('go on after a placeholder, which stays, with the literal credentials masked', () => {
    for (const [text, shown] of [
      ['`https://h/?a=${a}&token=LITERAL-1`', `\`https://h/?a=\${a}&token=${M}\``],
      ['`https://${host}/?api_key=LITERAL-1&n=2`', `\`https://\${host}/?api_key=${M}&n=2\``],
      ['`https://${user}:LITERAL-1@h/${x ? "a?b" : "c@d"}?sig=${sig}`', `\`https://\${user}:${M}@h/\${x ? "a?b" : "c@d"}?sig=\${sig}\``],
      ['f"https://{host}/v1?env={env}&token=LITERAL-1"', `f"https://{host}/v1?env={env}&token=${M}"`],
      ['"https://%(host)s/?token=LITERAL-1&a=%(token)s"', `"https://%(host)s/?token=${M}&a=%(token)s"`],
      ['curl https://h/$(date +%s)?token=LITERAL-1', `curl https://h/$(date +%s)?token=${M}`],
      ["`${base ?? 'https://u:LITERAL-1@h'}/x`", `\`\${base ?? 'https://u:${M}@h'}/x\``],
      ["`https://h/${base ?? 'https://u:LITERAL-1@h'}`", `\`https://h/\${base ?? 'https://u:${M}@h'}\``],
    ]) {
      expect(scrubCode(text)).toBe(shown);
      expect(scrubText(text)).toBe(shown);
      expect(textUrlScrubValues(text)).toEqual(text.includes('LITERAL-1') ? expect.arrayContaining(['LITERAL-1']) : []);
    }
    // The text's own character that stands for a placeholder meanwhile.
    expect(scrubCode('https://h/\uE000${a}\uE000?token=x-1234 \uE000')).toBe(`https://h/\uE000\${a}\uE000?token=${M} \uE000`);
  });

  it('keep $NAME, %NAME% and %s in code, but not a password that only looks a little like one', () => {
    for (const code of ['https://api.test/?token=$TOKEN', 'postgres://$USER:$PASS@db/app', 'postgres://u:%s@h', 'https://h/?api_key=%s&x=1', 'https://h/?token=%TOKEN%', 'https://$TOKEN@h', 'https://h/?token={}']) {
      expect(scrubCode(code), code).toBe(code);
    }
    expect(scrubCode('postgres://u:pa$word@h')).toBe(`postgres://u:${M}@h`);
    expect(scrubCode('postgres://u:x%sy@h')).toBe(`postgres://u:${M}@h`);
    // A message or a log line holds no code: there a value that begins with $ may be the password.
    expect(scrubText('postgres://u:$ecret1@h')).toBe(`postgres://u:${M}@h`);
  });

  it('collect only the long literal parts of a credential written around a placeholder', () => {
    expect(textUrlScrubValues('`https://h/?key=user-${id}`')).toEqual([]);
    expect(textUrlScrubValues('`https://h/?key=live-abcdef12${id}`')).toEqual(['live-abcdef12']);
  });
});
