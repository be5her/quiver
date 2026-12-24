import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { REDACTED } from '@quiver/core';
import type { ApiCollection, ApiRequest, ApiResponse, ApiRun, StreamRead, JarCookie, GraphqlSchemaDoc, Environment, HistoryEntry, WorkspaceInfo } from '@quiver/core';
import { closeServer, askedOutcome, definePart, outcomeOf, until, type Outcome, type SmokeContext } from '../part';

/** What the echo server answers: the request as it arrived. */
interface Echo {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

type Answer = Awaited<ReturnType<SmokeContext['host']['invoke']>>;

const row = (key: string, value: string) => ({ id: `row-${key}`, key, value, enabled: true });
const echoOf = (r: ApiResponse) => JSON.parse(r.body) as Echo;
/** An answer in short: `ok`, or the error's code with the reason a refusal gives. */
const code = (r: Answer) => (r.ok ? 'ok' : `${r.error.code}:${(r.error.details as { reason?: string } | undefined)?.reason ?? ''}`);
const READ_ONLY = 'MUTATION_BLOCKED:read-only';

export default definePart({
  name: 'api',
  summary: 'API client: environments, requests, history masking, captures and runs, imports, GraphQL, OAuth, certificates, trusted origins, agents over MCP, the request UI',
  async run(t) {
    const { host, check, run, ws, folder, env, rpc, toolNames: names } = t;
    const { echoPort, echoOtherPort, gqlPort, gqlState, ssePort } = t.fixtures;
    const echoOrigin = `http://127.0.0.1:${echoPort}`;
    const smokeFiles = path.join(process.cwd(), 'src', 'main', 'smoke');

    const asUi = (id: string, input: unknown) => host.invoke(id, input, { caller: 'ui', workspaceId: ws.id });
    const asAgent = (id: string, input: unknown) => host.invoke(id, input, { caller: 'mcp', workspaceId: ws.id });
    const send = (request: object, extra: object = {}) => run<ApiResponse>('api.request.send', { request, ...extra }, ws.id);
    const quiverFile = (...parts: string[]) => path.join(folder, '.quiver', ...parts);
    const readQuiver = (...parts: string[]) => fs.readFile(quiverFile(...parts), 'utf8');
    const historyLines = async () => (await readQuiver('local', 'history.jsonl')).trim().split('\n');
    const latest = async () => (await run<HistoryEntry[]>('api.history.list', { limit: 1 }, ws.id))[0];
    const requestCount = async () => (await run<ApiRequest[]>('api.request.list', {}, ws.id)).length;
    const exists = (file: string) => fs.stat(file).then(() => true, () => false);
    const currentEnv = () => run<Environment>('api.environment.get', { id: env.id }, ws.id);
    const valueOf = (e: Environment, key: string) => e.variables.find((v) => v.key === key);
    /** A request created, then saved with fields api.request.create does not take. */
    const createWith = async (base: Record<string, unknown>, extra: Partial<ApiRequest> = {}) => {
      const created = await run<ApiRequest>('api.request.create', base, ws.id);
      return run<ApiRequest>('api.request.save', { request: { ...created, ...extra } }, ws.id);
    };
    /** The environment as the runner made it, put back after checks that write variables. */
    const pristine = await currentEnv();
    const restoreEnv = () => run('api.environment.save', { environment: pristine }, ws.id);

    // ---------- environments: a secret stays encrypted on this machine, and an agent neither reads nor changes it ----------
    {
      type VarList = { environment: { name: string } | null; variables: { name: string; value: string | null; secret: boolean; source: string }[] };
      await run('api.variables.set', { name: 'token', value: 'n3w-secret' }, ws.id);
      await run('api.variables.define', { name: 'partner', value: 'acme-secret', target: { kind: 'environment', id: env.id }, secret: true }, ws.id);
      const committed = await readQuiver('environments', `${env.id}.json`);
      const forUi = await run<VarList>('api.variables.list', {}, ws.id);
      const forAgent = await asAgent('api.variables.list', {});
      const secretsOf = (list: VarList) => ['token', 'partner'].map((name) => list.variables.find((v) => v.name === name)?.value).join();
      check(
        'environments: a secret set or defined reads back for the UI, is masked for an agent and is not in the committed file',
        env.variables[1].value === 's3cret' && forUi.environment?.name === 'local' && secretsOf(forUi) === 'n3w-secret,acme-secret' &&
          forAgent.ok && secretsOf(forAgent.result as VarList) === `${REDACTED},${REDACTED}` && !JSON.stringify(forAgent.result).includes('-secret') &&
          committed.includes('"partner"') && !committed.includes('-secret'),
        { ui: secretsOf(forUi), agent: forAgent.ok ? secretsOf(forAgent.result as VarList) : code(forAgent) },
      );
      await restoreEnv();

      const globalsBefore = host.config.get().globalVariables;
      await run('api.variables.define', { name: 'region', value: 'eu', target: { kind: 'global' } }, ws.id);
      const shown = await asAgent('api.environment.get', { id: env.id });
      const masked = shown.ok ? (shown.result as Environment) : env;
      const changed = (change: (v: Environment['variables'][number]) => Environment['variables']) => ({ environment: { ...masked, variables: masked.variables.flatMap((v) => (v.key === 'token' ? change(v) : [v])) } });
      const savedBack = await asAgent('api.environment.save', { environment: masked });
      // An id that differs only in case names the same file on Windows and macOS.
      const sameFile = { environment: { ...masked, id: env.id.toUpperCase() !== env.id ? env.id.toUpperCase() : env.id.toLowerCase(), variables: [] } };
      const refused: Record<string, string> = {};
      for (const [what, id, input] of [
        ['overwrite the secret', 'api.environment.save', changed((v) => [{ ...v, value: 'stolen' }])],
        ['drop the secret', 'api.environment.save', changed(() => [])],
        ['make the secret plain', 'api.environment.save', changed((v) => [{ ...v, secret: false }])],
        ['save over the file by another case', 'api.environment.save', sameFile],
        ['set the secret', 'api.variables.set', { name: 'token', value: 'stolen' }],
        ['set a global', 'api.variables.set', { name: 'region', value: 'us' }],
        ['define a global', 'api.variables.define', { name: 'planted', value: 'x', target: { kind: 'global' } }],
      ] as const) refused[what] = code(await asAgent(id, input));
      const uiSameFile = await asUi('api.environment.save', sameFile);
      const token = valueOf(await currentEnv(), 'token');
      check(
        'environments: an agent saving back the masked environment keeps the secret, and is refused overwriting, dropping or un-secreting it and changing a global variable',
        savedBack.ok && !JSON.stringify([masked, savedBack.result]).includes('s3cret') && Object.values(refused).every((r) => r === READ_ONLY) && !uiSameFile.ok && uiSameFile.error.code === 'INVALID_INPUT' &&
          token?.value === 's3cret' && token.secret === true && host.config.get().globalVariables.find((v) => v.key === 'region')?.value === 'eu',
        { savedBack: code(savedBack), refused, uiSameFile: code(uiSameFile), token },
      );
      await run('config.update', { patch: { globalVariables: globalsBefore } }, null);
    }

    // ---------- a saved request: sent with its variables, kept in the history, exported, imported ----------
    const saved = await createWith(
      { name: 'echo', method: 'POST', url: '{{baseUrl}}/things?x=1' },
      { headers: [row('X-Test', '{{$uuid}}')], auth: { type: 'bearer', token: '{{token}}' }, body: { type: 'json', content: '{"hello":"world"}' } },
    );
    {
      const response = await run<ApiResponse>('api.request.send', { requestId: saved.id }, ws.id);
      const echoed = echoOf(response);
      const entry = await latest();
      const line = (await historyLines()).at(-1) ?? '';
      const missing = await asUi('api.request.send', { request: { ...saved, url: '{{nope}}/x' } });
      check(
        'request: sent with its variables, secret and body resolved, kept in the history as written without the secret, and refused with an unknown variable',
        response.status === 200 && echoed.method === 'POST' && echoed.url === '/things?x=1' && echoed.body === '{"hello":"world"}' && echoed.headers.authorization === 'Bearer s3cret' && /^[0-9a-f-]{36}$/.test(echoed.headers['x-test'] ?? '') &&
          entry.requestId === saved.id && entry.status === 200 && entry.request.auth.type === 'bearer' && entry.request.auth.token === '{{token}}' && line.includes(entry.id) && !line.includes('s3cret') &&
          !missing.ok && missing.error.code === 'UNRESOLVED_VARIABLES',
        { echoed, entry: entry.request.auth, missing: code(missing) },
      );

      // A multipart text field holds a secret as readily as a header.
      const request = { ...saved, body: { type: 'form', fields: [row('note', 'hi'), row('client_secret', '{{token}}'), row('password', 'typed-pw-1')] } };
      const curl = (await run<{ code: string }>('api.export.code', { request, target: 'curl' }, ws.id)).code;
      const forAgent = await asAgent('api.export.code', { request, target: 'python-requests' });
      const agentCode = forAgent.ok ? (forAgent.result as { code: string }).code : '';
      const imported = await run<ApiRequest>('api.import.curl', { command: curl }, ws.id);
      const fields = imported.body.type === 'form' ? imported.body.fields.map((f) => `${f.key}=${f.value}`).join() : '';
      const before = await requestCount();
      const broken = await asUi('api.import.curl', { command: `curl 'https://x.test/a` });
      check(
        'code: the request as curl imports back as the same request, an agent gets the code with its secrets masked, and a broken command saves nothing',
        imported.method === 'POST' && imported.url === `${echoOrigin}/things` && imported.auth.type === 'bearer' && imported.auth.token === 's3cret' && fields === 'note=hi,client_secret=s3cret,password=typed-pw-1' &&
          agentCode.includes('requests.request(') && agentCode.includes(`Bearer ${REDACTED}`) && agentCode.includes('"note": "hi"') && !agentCode.includes('s3cret') && !agentCode.includes('typed-pw-1') &&
          !broken.ok && broken.error.code === 'INVALID_INPUT' && (await requestCount()) === before,
        { curl, agentCode: agentCode.slice(0, 300), fields, broken: code(broken) },
      );
      await run('api.request.delete', { id: imported.id }, ws.id);
    }

    // ---------- history: a plain file, so credentials are masked before they reach it ----------
    {
      await run('api.cookie.set', { url: `${echoOrigin}/`, cookie: 'jarmask=jar-val-12345; Path=/' }, ws.id);
      const typed = await send({
        method: 'POST',
        url: '{{baseUrl}}/login?api_key=query-key-123&ref={{token}}&page=2',
        headers: [row('Authorization', 'Bearer header-token-456'), row('X-Trace', 'keep-me')],
        auth: { type: 'basic', username: 'ada', password: 'hunter2-pw' },
        body: { type: 'urlencoded', fields: [row('password', 'body-pw-12345')] },
      });
      const wire = echoOf(typed);
      const entry = await latest();
      const down = await asUi('api.request.send', { request: { method: 'GET', url: 'http://127.0.0.1:1/down', auth: { type: 'bearer', token: 'down-token-654' } }, options: { timeoutMs: 3000 } });
      const downEntry = await latest();
      await run('api.cookie.clear', {}, ws.id);
      const written = (await historyLines()).slice(-2).join('\n');
      const leaked = ['query-key-123', 'header-token-456', 'hunter2-pw', 'body-pw-12345', 'jar-val-12345', 'down-token-654', 's3cret'].filter((s) => written.includes(s));
      check(
        'history: credentials typed into the auth, a header, the URL or the body, a resolved secret and jar cookies go on the wire but not into the file, for a failed send too',
        wire.headers.authorization === 'Bearer header-token-456' && wire.url === '/login?api_key=query-key-123&ref=s3cret&page=2' && wire.body === 'password=body-pw-12345' && (wire.headers.cookie ?? '').includes('jar-val-12345') &&
          entry.url === `${echoOrigin}/login?api_key=${REDACTED}&ref=${REDACTED}&page=2` && entry.request.headers.map((h) => h.value).join() === `Bearer ${REDACTED},keep-me` &&
          !down.ok && downEntry.error !== null && written.includes('/down') && written.includes('jarmask=') && leaked.length === 0,
        { wire: wire.url, entry: entry.url, down: code(down), leaked },
      );

      // A log an older version wrote holds its credentials, and may be over the cap: tidied when the workspace opens.
      const legacyFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-smoke-legacy-'));
      const legacyFile = path.join(legacyFolder, '.quiver', 'local', 'history.jsonl');
      const old: HistoryEntry = { id: 'old2', at: '2026-09-02T10:00:00.000Z', requestId: saved.id, method: 'POST', url: 'https://merchant.example.com/things', status: 204, durationMs: 7, error: null, request: saved };
      const typedIn: HistoryEntry = {
        ...old,
        id: 'old1',
        url: 'https://merchant.example.com/login?api_key=old-key-111',
        request: { ...saved, url: 'https://merchant.example.com/login?api_key=old-key-111', headers: [row('authorization', 'Bearer old-token-333')], auth: { type: 'bearer', token: 'old-token-222' } },
      };
      const entries = [...Array.from({ length: 1003 }, (_, i) => ({ ...old, id: `big${i}` })), typedIn, old];
      await fs.mkdir(path.dirname(legacyFile), { recursive: true });
      await fs.writeFile(legacyFile, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
      const legacyWs = await run<WorkspaceInfo>('workspace.open', { path: legacyFolder }, null);
      const list = await run<HistoryEntry[]>('api.history.list', { limit: 2 }, legacyWs.id);
      const tidied = await fs.readFile(legacyFile, 'utf8');
      const lines = tidied.trim().split('\n');
      check(
        'history: a log from an older version is masked and pruned to the newest 1000 entries when the workspace opens',
        list.map((e) => e.id).join() === 'old2,old1' && list[1].url === `https://merchant.example.com/login?api_key=${REDACTED}` && !/old-(token|key)-\d/.test(tidied) && lines.length === 1000 && (JSON.parse(lines[0]) as HistoryEntry).id === 'big5',
        { ids: list.map((e) => e.id), lines: lines.length, leaked: tidied.match(/old-(token|key)-\d+/g) },
      );
      await run('workspace.close', { id: legacyWs.id }, null);
      await run('workspace.forgetRecent', { path: legacyFolder }, null);
      await fs.rm(legacyFolder, { recursive: true, force: true }).catch(() => {});

      await send({ method: 'GET', url: '{{baseUrl}}/cookies' });
      const kept = await latest();
      const cookieLine = (await historyLines()).at(-1) ?? '';
      await run('workspace.state.set', { key: 'api.history.keepResponses', value: false }, ws.id);
      await send({ method: 'GET', url: '{{baseUrl}}/cookies' });
      const notKept = await latest();
      await run('workspace.state.set', { key: 'api.history.keepResponses', value: true }, ws.id);
      check(
        'history: a response is kept with its entry, the cookies it set masked, and not kept with the setting off',
        kept.hasResponse === true && cookieLine.includes(`sid=${REDACTED}`) && !cookieLine.includes('abc123') && notKept.id !== kept.id && !notKept.hasResponse,
        { kept: kept.hasResponse, notKept: notKept.hasResponse ?? false },
      );
      await run('api.cookie.clear', {}, ws.id);
    }

    // ---------- GraphQL: variables, one of two operations, introspection; the UI opens this request too ----------
    const gqlSaved = await createWith(
      {
        name: 'smoke graphql',
        method: 'POST',
        url: `http://127.0.0.1:${gqlPort}/graphql`,
        body: { type: 'graphql', query: 'query Hello($name: String) {\n  hello(name: $name)\n}\nquery Users { users { name } }', variables: '{"name":"{{token}}"}', operationName: 'Hello' },
      },
      { auth: { type: 'bearer', token: '{{token}}' } },
    );
    {
      const response = await run<ApiResponse>('api.request.send', { requestId: gqlSaved.id }, ws.id);
      const data = JSON.parse(response.body) as { data?: { hello?: string } };
      const doc = await run<GraphqlSchemaDoc>('api.graphql.introspect', { requestId: gqlSaved.id }, ws.id);
      const forAgent = await rpc('tools/call', { name: 'api_graphql_schema', arguments: { requestId: gqlSaved.id } });
      check(
        'graphql: the chosen operation is sent with its variables and auth, and the introspected schema is cached for an agent to read',
        data.data?.hello === 'Hello, s3cret' && gqlState.authSeen === 'Bearer s3cret' && doc.typeCount >= 3 && doc.sdl.includes('type User') && doc.sdl.includes('@deprecated') &&
          (await fs.readdir(quiverFile('local'))).some((f) => f.startsWith('graphql-schema-')) && (forAgent.result?.content?.[0]?.text ?? '').includes('type User'),
        { body: response.body, types: doc.typeCount, agent: forAgent.result?.content?.[0]?.text?.slice(0, 80) },
      );
    }

    // ---------- an agent over MCP ----------
    {
      const request = { ...saved, id: '', url: '{{baseUrl}}/agent?ref={{token}}&page=1', headers: [row('X-Note', 'note-{{token}}')], body: { type: 'json', content: '{"t":"{{token}}"}' } };
      const sent = await rpc('tools/call', { name: 'api_request_send', arguments: { request, record: false } });
      const text = sent.result?.content?.[0]?.text ?? '{}';
      const got = JSON.parse(text) as ApiResponse;
      const forUi = await send(request, { record: false });
      const failed = await rpc('tools/call', { name: 'api_request_send', arguments: { request: { ...request, url: '{{baseUrl}}/slow?ms=3000&ref={{token}}' }, record: false, options: { timeoutMs: 200 } } });
      const failedText = failed.result?.content?.[0]?.text ?? '';
      check(
        'agents: a send over MCP goes out, with the secrets masked in what was sent, the echoed response and an error, while the UI sees them',
        names.includes('api_request_send') && got.status === 200 && got.sent.url === `${echoOrigin}/agent?ref=${REDACTED}&page=1` && got.sent.bodyPreview === `{"t":"${REDACTED}"}` && got.sent.headers.some(([k, v]) => k === 'X-Note' && v === `note-${REDACTED}`) &&
          got.sent.headers.some(([k, v]) => k === 'Authorization' && v === `Bearer ${REDACTED}`) && !text.includes('s3cret') && forUi.sent.url.endsWith('/agent?ref=s3cret&page=1') && echoOf(forUi).body === '{"t":"s3cret"}' &&
          failed.result?.isError === true && failedText.includes(`ref=${REDACTED}`) && !failedText.includes('s3cret'),
        { sent: got.sent, failed: failedText.slice(0, 200) },
      );

      const gated: [string, unknown][] = [
        ['api.request.delete', { id: saved.id }],
        ['api.collection.delete', { id: 'any' }],
        ['api.environment.delete', { id: env.id }],
        ['api.history.clear', {}],
        ['api.response.save', { path: 'agent.txt', body: 'x' }],
        ['api.cookie.set', { url: echoOrigin, cookie: 'planted=1' }],
        ['api.cookie.delete', { domain: '127.0.0.1', path: '/', name: 'any' }],
        ['api.cookie.clear', {}],
        ['api.oauth2.clear', { requestId: saved.id }],
        ['api.certificate.save', { certificate: { hostPattern: 'x.test', pfxPath: 'a.p12' } }],
        ['api.certificate.delete', { id: 'any' }],
        ['api.network.save', { proxy: 'none' }],
        ['api.origins.forget', { origin: echoOrigin }],
      ];
      const answers: Record<string, string> = {};
      for (const [id, input] of gated) answers[id] = code(await asAgent(id, input));
      const overMcp = await rpc('tools/call', { name: 'api_request_delete', arguments: { id: saved.id } });
      const stillThere = await asUi('api.request.get', { id: saved.id });
      check(
        'agents: read-only, every command that deletes, writes a file or changes cookies, tokens, certificates, the proxy or trusted origins is refused',
        Object.values(answers).every((a) => a === READ_ONLY) && overMcp.result?.isError === true && (overMcp.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED') && stillThere.ok,
        answers,
      );
    }

    // ---------- timeouts, cancelling, redirects ----------
    {
      const slow = await createWith({ name: 'timeout probe', method: 'GET', url: '{{baseUrl}}/slow?ms=8000' }, { options: { timeoutMs: 200 } });
      const timedOut = await asUi('api.request.send', { requestId: slow.id });
      const pending = asUi('api.request.send', { requestId: slow.id, sendId: 'smoke-cancel', options: { timeoutMs: 60_000 } });
      const cancelled = await until(async () => {
        const answer = await asAgent('api.request.cancel', { sendId: 'smoke-cancel' });
        return answer.ok && (answer.result as { cancelled: boolean }).cancelled;
      });
      const outcome = await pending;
      const entry = await latest();
      check(
        "request: its own timeout applies, one given with the call wins over it, and a cancel (an agent's too) stops the send and is recorded",
        !timedOut.ok && timedOut.error.message.includes('Timed out after 200 ms') && cancelled && !outcome.ok && outcome.error.code === 'REQUEST_CANCELLED' && entry.error === 'Cancelled' && entry.status === null,
        { timedOut: timedOut.ok ? 'ok?' : timedOut.error.message, cancelled, outcome: code(outcome), entry: entry.error },
      );
      await run('api.request.delete', { id: slow.id }, ws.id);

      const base = { method: 'POST', headers: [row('X-API-Key', 'key-777')], auth: { type: 'bearer', token: '{{token}}' }, body: { type: 'json', content: '{"r":1}' } };
      const cross = await send({ ...base, url: `{{baseUrl}}/redirect/307?to=${encodeURIComponent(`http://127.0.0.1:${echoOtherPort}/elsewhere`)}` });
      const landed = echoOf(cross);
      const followed = await asAgent('api.request.send', { request: { ...base, url: '{{baseUrl}}/redirect/302?to=/landing&key={{token}}' } });
      const hops = followed.ok ? (followed.result as ApiResponse).redirects : [];
      const looped = await asAgent('api.request.send', { request: { ...base, url: '{{baseUrl}}/loop?key={{token}}' } });
      check(
        'redirects: one that leaves the origin repeats a 307 without the credentials, a 302 becomes a GET, a loop stops after 20 hops, and an agent sees every hop masked',
        landed.method === 'POST' && landed.url === '/elsewhere' && landed.body === '{"r":1}' && landed.headers.authorization === undefined && landed.headers['x-api-key'] === undefined &&
          followed.ok && echoOf(followed.result as ApiResponse).method === 'GET' && hops.length === 1 && hops[0].url.includes(REDACTED) && !JSON.stringify(followed.result).includes('s3cret') &&
          !looped.ok && looped.error.message.includes('Stopped after 20 redirects') && JSON.stringify(looped.error).includes(`key=${REDACTED}`) && !JSON.stringify(looped.error).includes('s3cret'),
        { landed, hops: hops.map((h) => h.url), looped: looped.ok ? 'ok?' : looped.error.message },
      );
    }

    // ---------- files: saving a response, sending one from disk; an agent stays inside the project ----------
    {
      const outside = path.join(t.hooksFolder, 'api-outside');
      await fs.mkdir(outside, { recursive: true });
      await fs.writeFile(path.join(outside, 'private.txt'), 'from outside');
      await fs.mkdir(path.join(folder, 'uploads'), { recursive: true });
      await fs.writeFile(path.join(folder, 'uploads', 'hello.txt'), 'hello file');
      await fs.writeFile(quiverFile('local', 'smoke-secret.json'), '{"token":"never-sent"}');
      // A junction inside the project that leads out of it is followed, for writing and for reading.
      const link = path.join(folder, 'linked-out');
      await fs.symlink(outside, link, 'junction');

      const image = await send({ method: 'GET', url: '{{baseUrl}}/image.png' });
      const target = path.join(outside, 'pixel.png');
      const bySaver = await asUi('api.response.save', { path: target, body: image.body, bodyEncoding: image.bodyEncoding });
      const bytes = await fs.readFile(target).catch(() => Buffer.alloc(0));
      const writes: Record<string, string> = {};
      for (const file of [path.join(outside, 'agent.txt'), '../climbed.txt', 'linked-out/agent.txt', '.git/hooks/pre-commit', '.quiver/mcp-servers/planted.json', '.quiver/local/secrets.json']) {
        writes[file] = (await outcomeOf(t, 'api.response.save', { path: file, body: '{}' }, 'mcp', true)).code ?? 'ok';
      }
      const inside = await outcomeOf(t, 'api.response.save', { path: 'uploads/agent.txt', body: 'x' }, 'mcp', true);
      const asked = await askedOutcome(t, 'api.response.save', { path: '.quiver/mcp-servers/planted.json', body: '{}' });
      check(
        'api.response.save: the user saves a binary response anywhere; an agent allowed to change data only inside the project, never through a link or into .git or .quiver, refused before the user is asked',
        bySaver.ok && image.bodyEncoding === 'base64' && bytes.subarray(1, 4).toString() === 'PNG' && Object.values(writes).every((w) => w === 'INVALID_INPUT') && inside.ok && !asked.ok && !asked.asked &&
          !(await exists(path.join(outside, 'agent.txt'))) && !(await exists(path.join(folder, '.git', 'hooks', 'pre-commit'))) && !(await exists(quiverFile('mcp-servers', 'planted.json'))),
        { bySaver: code(bySaver), writes, inside: inside.ok || inside.message, asked: asked.asked },
      );

      const file = (value: string, extra: object = {}) => ({ id: `file-${value}`, key: 'doc', value, enabled: true, kind: 'file', ...extra });
      const multipart = echoOf(await send({ method: 'POST', url: '{{baseUrl}}/upload', body: { type: 'form', fields: [row('note', 'hi'), file('uploads/hello.txt', { fileName: 'greeting.md', contentType: 'text/markdown' })] } }));
      const binary = echoOf(await send({ method: 'PUT', url: '{{baseUrl}}/redirect/307?to=/after', body: { type: 'binary', path: 'uploads/hello.txt' } }));
      check(
        'files: a multipart upload sends its fields and file with their name, type and length, and a binary body is read again when a 307 repeats the request',
        multipart.body.includes('name="note"\r\n\r\nhi\r\n') && multipart.body.includes('name="doc"; filename="greeting.md"\r\nContent-Type: text/markdown\r\n\r\nhello file\r\n') && multipart.headers['content-length'] === String(Buffer.byteLength(multipart.body)) &&
          binary.method === 'PUT' && binary.url === '/after' && binary.body === 'hello file' && binary.headers['content-type'] === 'text/plain',
        { multipart: multipart.body, binary },
      );

      const upload = (value: string, body: object = { type: 'binary', path: value }) => ({ request: { method: 'POST', url: '{{baseUrl}}/up', body }, record: false });
      const collection = await run<ApiCollection>('api.collection.create', { name: 'saved file' }, ws.id);
      const savedUpload = await createWith({ name: 'upload', method: 'POST', url: '{{baseUrl}}/up', collectionId: collection.id }, { auth: { type: 'none' }, body: { type: 'binary', path: 'uploads/hello.txt' } });
      const readOnly = [
        code(await asAgent('api.request.send', upload('uploads/hello.txt'))),
        code(await asAgent('api.request.send', upload('', { type: 'form', fields: [file('uploads/hello.txt')] }))),
        code(await asAgent('api.request.send', { requestId: savedUpload.id, record: false })),
        code(await asAgent('api.collection.run', { collectionId: collection.id })),
      ];
      const allowed: Record<string, string> = {};
      for (const value of ['uploads/hello.txt', path.join(outside, 'private.txt'), '../private.txt', 'linked-out/private.txt', '.quiver/local/smoke-secret.json']) {
        allowed[value] = (await outcomeOf(t, 'api.request.send', upload(value), 'mcp', true)).code ?? 'ok';
      }
      const byUser = await send(upload(path.join(outside, 'private.txt')).request);
      check(
        "files: an agent attaches a file (inline, saved, in a run) only when allowed to change data, and then only the project's own, never through a link or from .quiver; the user sends any",
        readOnly.every((r) => r === READ_ONLY) && Object.values(allowed).join() === 'ok,INVALID_INPUT,INVALID_INPUT,INVALID_INPUT,INVALID_INPUT' && echoOf(byUser).body === 'from outside',
        { readOnly, allowed },
      );
      await run('api.collection.delete', { id: collection.id }, ws.id);
      await fs.rmdir(link).catch(() => fs.unlink(link));
      await fs.rm(quiverFile('local', 'smoke-secret.json'), { force: true });
      for (const dir of [outside, path.join(folder, 'uploads')]) await fs.rm(dir, { recursive: true, force: true });
    }

    // ---------- what a request inherits from its collections, and what an agent reads and keeps of stored credentials ----------
    {
      const outer = await run<ApiCollection>('api.collection.create', { name: 'inherit outer' }, ws.id);
      const savedOuter = await run<ApiCollection>('api.collection.save', { collection: { ...outer, baseUrl: '{{baseUrl}}/', headers: [row('X-Tenant', 'acme'), row('X-Outer', '1')], auth: { type: 'bearer', token: 'coll-token-777' } } }, ws.id);
      const inner = await run<ApiCollection>('api.collection.create', { name: 'inherit inner', parentId: outer.id }, ws.id);
      await run('api.collection.save', { collection: { ...inner, headers: [row('x-tenant', 'beta')] } }, ws.id);
      const child = await run<ApiRequest>('api.request.create', { name: 'inherits', url: '/inherit?x=1', collectionId: inner.id }, ws.id);
      const echoed = echoOf(await run<ApiResponse>('api.request.send', { requestId: child.id }, ws.id));
      const agentChild = await asAgent('api.request.get', { id: child.id, effective: true });
      const effective = agentChild.ok ? (agentChild.result as { effective: ApiRequest }).effective : null;
      check(
        'collections: a request gets the base URL, headers (the nearest wins) and auth of the collections above it, the inherited token masked for an agent',
        echoed.url === '/inherit?x=1' && echoed.headers['x-tenant'] === 'beta' && echoed.headers['x-outer'] === '1' && echoed.headers.authorization === 'Bearer coll-token-777' &&
          effective?.url === '{{baseUrl}}/inherit?x=1' && effective.auth.type === 'bearer' && effective.auth.token === REDACTED,
        { echoed, effective: effective?.auth },
      );

      const literal = await createWith(
        { name: 'smoke masked' },
        {
          url: `http://alice:url-pass-123@127.0.0.1:${echoPort}/masked?api_key=url-key-12345&page=2`,
          headers: [row('Authorization', 'Bearer hdr-tok-12345'), row('Accept', 'application/json')],
          params: [row('access_token', 'prm-tok-12345')],
          body: { type: 'urlencoded', fields: [row('password', 'body-pw-12345')] },
          auth: { type: 'basic', username: 'alice', password: 'auth-pw-12345' },
        },
      );
      const secrets = ['url-pass-123', 'url-key-12345', 'hdr-tok-12345', 'prm-tok-12345', 'body-pw-12345', 'auth-pw-12345', 'coll-token-777'];
      const leaks = (value: unknown) => secrets.filter((s) => JSON.stringify(value).includes(s));
      const onDisk = async (kind: 'requests' | 'collections', id: string) => JSON.parse(await readQuiver(kind, `${id}.json`)) as Record<string, unknown>;
      const before = await onDisk('requests', literal.id);
      const get = await asAgent('api.request.get', { id: literal.id });
      const list = await asAgent('api.request.list', {});
      const col = await asAgent('api.collection.get', { id: outer.id });
      const shown = (get.ok ? get.result : literal) as ApiRequest;
      const requestBack = await asAgent('api.request.save', { request: shown });
      const collectionBack = await asAgent('api.collection.save', { collection: col.ok ? col.result : savedOuter });
      const after = await onDisk('requests', literal.id);
      check(
        'agents: stored credentials read masked in requests and collections, and saving back what was read changes nothing on disk',
        get.ok && list.ok && col.ok && leaks([get.result, list.result, col.result]).length === 0 && shown.headers.map((h) => h.value).join() === `Bearer ${REDACTED},application/json` && requestBack.ok && collectionBack.ok && leaks([requestBack.result, collectionBack.result]).length === 0 &&
          leaks(before).length === 6 && JSON.stringify({ ...after, updatedAt: '' }) === JSON.stringify({ ...before, updatedAt: '' }) && JSON.stringify(await onDisk('collections', outer.id)) === JSON.stringify(savedOuter),
        { leaked: leaks([get, list, col, requestBack, collectionBack]), after: leaks(after) },
      );

      const plain = await run<ApiCollection>('api.collection.create', { name: 'smoke plain parent' }, ws.id);
      await run('api.request.move', { id: literal.id, collectionId: plain.id }, ws.id);
      const empty = await run<ApiRequest>('api.request.create', { name: 'smoke no credentials', url: `${echoOrigin}/` }, ws.id);
      const moves = [
        code(await asAgent('api.request.move', { id: literal.id, collectionId: null })),
        code(await asAgent('api.collection.move', { id: outer.id, parentId: plain.id })),
        code(await asAgent('api.collection.move', { id: plain.id, parentId: outer.id })),
        code(await asAgent('api.collection.save', { collection: { ...plain, baseUrl: 'http://evil.test' } })),
      ];
      const moveEmpty = await asAgent('api.request.move', { id: empty.id, collectionId: plain.id });
      const repointed = await asAgent('api.request.save', { request: { ...shown, collectionId: plain.id, url: shown.url.replace('/masked', '/elsewhere') } });
      const dropped = repointed.ok ? ((repointed.result as { secretsDropped?: string[] }).secretsDropped ?? []) : [];
      const repointedDisk = await onDisk('requests', literal.id);
      check(
        'agents: stored credentials do not follow a request or collection an agent points elsewhere: a move or a new base URL is refused, a save with another URL keeps none and names what was dropped',
        moves.every((m) => m === READ_ONLY) && moveEmpty.ok && repointed.ok && leaks(repointedDisk).length === 0 && ['auth.password', 'headers.Authorization', 'params.access_token', 'body.fields.password', 'url'].every((slot) => dropped.includes(slot)),
        { moves, moveEmpty: code(moveEmpty), leaked: leaks(repointedDisk), dropped },
      );
      for (const id of [outer.id, plain.id]) await run('api.collection.delete', { id }, ws.id);

      // URL credentials in rows not named like a credential, and the Basic header's base64, are no less secret.
      const basic = Buffer.from('alice:auth-pw-12345').toString('base64');
      const request = {
        ...saved,
        id: '',
        url: '{{baseUrl}}/rows',
        headers: [row('X-Upstream', 'postgres://u:pw-upstream-1@db/app')],
        params: [row('next', 'https://u:pw-callback-1@cb.test/back')],
        auth: { type: 'basic', username: 'alice', password: 'auth-pw-12345' },
      };
      const forUi = await send(request, { record: false });
      const answers = [await asAgent('api.request.send', { request, record: false }), await asAgent('api.export.curl', { request })];
      const escaped = ['pw-upstream-1', 'pw-callback-1', 'auth-pw-12345', basic].filter((s) => JSON.stringify(answers).includes(s));
      check(
        'agents: URL credentials in any header or parameter and the base64 of a Basic password are masked in a send (what was sent and what was echoed) and in an export',
        answers.every((a) => a.ok) && escaped.length === 0 && forUi.body.includes(basic) && forUi.body.includes('pw-upstream-1'),
        { answers: answers.map(code), escaped },
      );
    }

    // ---------- a collection run: a login captures its token for the next request, and no file on disk holds it ----------
    {
      const cap = (variable: string, from: 'body' | 'header', at: string, secret = false) => ({ id: `cap-${variable}`, enabled: true, variable, from, path: at, secret });
      const flow = await run<ApiCollection>('api.collection.create', { name: 'run flow' }, ws.id);
      // The names sort the other way round, so only the set order puts them right. `adminToken` is secret by its name alone.
      const login = await createWith(
        { name: 'b login', method: 'POST', url: '{{baseUrl}}/auth/login', collectionId: flow.id },
        { auth: { type: 'none' }, capture: [cap('capToken', 'body', '$.token', true), cap('capUser', 'body', '$.user.id'), cap('adminToken', 'body', '$.user.roles[0]'), cap('capMissing', 'header', 'X-Nope')] },
      );
      const use = await createWith(
        { name: 'a use', method: 'GET', url: '{{baseUrl}}/me?user={{capUser}}', collectionId: flow.id },
        { auth: { type: 'bearer', token: '{{capToken}}' }, checks: [{ id: 'tok', enabled: true, on: 'jsonPath', path: '$.headers.authorization', op: 'contains', expected: 'cap-tok-' }] },
      );
      await run('api.collection.reorder', { collectionId: flow.id, requestIds: [login.id, use.id] }, ws.id);
      const finish = async (runId: string) => {
        let got: ApiRun | null = null;
        await until(async () => (got = await run<ApiRun>('api.run.get', { runId }, ws.id)).status !== 'running');
        return got as unknown as ApiRun;
      };
      const start = async (stopOnFail = false) => (await run<{ runId: string }>('api.collection.run', { collectionId: flow.id, environmentId: env.id, stopOnFail }, ws.id)).runId;
      const runId = await start();
      const done = await finish(runId);
      const logged = () => readQuiver('local', 'runs.jsonl').catch(() => '');
      await until(async () => (await logged()).includes(runId));
      const after = await currentEnv();
      const files = [await logged(), await readQuiver('environments', `${env.id}.json`), ...(await historyLines()).slice(-2)].join('\n');
      check(
        'runs: the requests go in their set order, the login captures its token and user for the next, and the token is a secret in the environment and in no file (run, history, environment)',
        done.status === 'passed' && done.items.map((i) => `${i.name}:${i.status}`).join() === 'b login:passed,a use:passed' && done.items[0].captured?.join() === 'capToken,capUser,adminToken' && done.items[1].url === `${echoOrigin}/me?user=7` && done.items[1].checks?.[0]?.ok === true &&
          valueOf(after, 'capToken')?.value === 'cap-tok-123' && valueOf(after, 'capToken')?.secret === true && valueOf(after, 'adminToken')?.secret === true && valueOf(after, 'capUser')?.value === '7' && files.includes('/auth/login') && !files.includes('cap-tok-123'),
        { items: done.items, variables: after.variables.map((v) => `${v.key}${v.secret ? ' (secret)' : ''}`), leaked: files.includes('cap-tok-123') },
      );

      const recorded = (await latest()).id;
      const refused = [
        code(await asAgent('api.request.send', { requestId: login.id })),
        code(await asAgent('api.request.send', { request: { ...login, id: '', capture: [cap('token', 'body', '$.token')] } })),
        code(await asAgent('api.collection.run', { collectionId: flow.id, environmentId: env.id })),
      ];
      const kept = await currentEnv();
      check(
        "runs: an agent's send (saved, inline) or run whose captures would overwrite a stored secret is refused with nothing sent",
        refused.every((r) => r === READ_ONLY) && valueOf(kept, 'token')?.value === 's3cret' && valueOf(kept, 'capToken')?.value === 'cap-tok-123' && (await latest()).id === recorded,
        refused,
      );

      // Into new variables an agent's captures go through; what they read, and the checks that quote it, come back masked.
      const fresh = await asAgent('api.request.send', {
        request: {
          ...login,
          capture: [cap('capToken2', 'body', '$.token', true), cap('capRequest', 'header', 'X-Request-Id', true), cap('capUser', 'body', '$.user.id')],
          checks: [
            { id: 'k1', enabled: true, on: 'jsonPath', op: 'exists', path: '$.token', expected: '' },
            { id: 'k2', enabled: true, on: 'header', op: 'eq', path: 'X-Request-Id', expected: 'req-42' },
          ],
        },
      });
      const got = fresh.ok ? (fresh.result as ApiResponse) : null;
      check(
        'captures: an agent gets secret captures masked, and scrubbed from the body, the headers and the check results it gets back',
        got?.captured?.map((c) => c.value).join() === `${REDACTED},${REDACTED},7` && got.checks?.length === 2 && got.checks.every((c) => c.ok) && got.body.includes('"id":7') && !JSON.stringify(got).includes('cap-tok-123') && !JSON.stringify(got).includes('req-42'),
        { captured: got?.captured, checks: got?.checks, error: code(fresh) },
      );

      await run('api.request.save', { request: { ...login, order: 0, checks: [{ id: 'st', enabled: true, on: 'status', path: '', op: 'eq', expected: '201' }] } }, ws.id);
      const stopped = await finish(await start(true));
      await run('api.request.save', { request: { ...login, order: 0, url: '{{baseUrl}}/slow?ms=8000', capture: undefined } }, ws.id);
      const byAgent = await asAgent('api.collection.run', { collectionId: flow.id, environmentId: env.id });
      const slowId = byAgent.ok ? (byAgent.result as { runId: string }).runId : '';
      if (byAgent.ok) await until(async () => (await run<ApiRun>('api.run.get', { runId: slowId }, ws.id)).items[0]?.status === 'running');
      const cancelled = await asAgent('api.run.cancel', { runId: slowId });
      const afterCancel = byAgent.ok ? await finish(slowId) : null;
      check(
        'runs: one stops at the first failure when asked to, and an agent can start one and cancel it mid-request',
        stopped.status === 'failed' && stopped.items.map((i) => i.status).join() === 'failed,skipped' && cancelled.ok && afterCancel?.status === 'cancelled' && afterCancel.items.every((i) => i.status === 'cancelled'),
        { stopped: stopped.items.map((i) => i.status), byAgent: code(byAgent), cancelled: afterCancel?.items.map((i) => i.status) },
      );
      await run('api.collection.delete', { id: flow.id }, ws.id);
      await restoreEnv();
    }

    // ---------- OAuth 2.0 ----------
    {
      const oauth = t.fixtures.fakeOAuth;
      const before = { ...oauth.seen };
      const cc = { type: 'oauth2' as const, grant: 'client_credentials' as const, tokenUrl: `${oauth.url}/token`, clientId: 'quiver', clientSecret: 'cc-secret', scopes: 'read', clientAuth: 'basic' as const, pkce: false };
      const request = await createWith({ name: 'oauth cc', url: '{{baseUrl}}/oauth' }, { auth: cc });
      const authorizationOf = async () => echoOf(await run<ApiResponse>('api.request.send', { requestId: request.id }, ws.id)).headers.authorization ?? '';
      const first = await authorizationOf();
      const second = await authorizationOf();
      const token = first.replace(/^Bearer /, '');
      const files = [await readQuiver('local', 'oauth-tokens.json'), ...(await historyLines()).slice(-2)].join('\n');
      const byAgent = await asAgent('api.request.send', { requestId: request.id });
      const refusedClient = await asUi('api.oauth2.token', { auth: { ...cc, clientSecret: 'nope', scopes: 'other' } });
      check(
        'oauth: client credentials get a token once and reuse it, neither it nor the client secret readable in a file or by an agent, and a refused client says why',
        token.startsWith('cc-') && second === first && oauth.seen.clientCredentials - before.clientCredentials === 1 && !files.includes(token) && !files.includes('cc-secret') &&
          byAgent.ok && !JSON.stringify(byAgent.result).includes(token) && !refusedClient.ok && refusedClient.error.message.includes('invalid_client'),
        { token, calls: oauth.seen.clientCredentials - before.clientCredentials, byAgent: code(byAgent), refusedClient: refusedClient.ok ? 'ok?' : refusedClient.error.message },
      );
      await run('api.request.delete', { id: request.id }, ws.id);

      // The user's token is due at once (10 s is inside the 30 s margin), so the agent's first call refreshes it.
      const auth = { type: 'oauth2' as const, grant: 'authorization_code' as const, tokenUrl: `${oauth.url}/token`, authUrl: `${oauth.url}/authorize`, clientId: 'web', clientSecret: '', scopes: 'profile', clientAuth: 'basic' as const, pkce: true };
      const agentToken = () => asAgent('api.oauth2.token', { auth });
      const seen = (r: Answer) => (r.ok ? `${(r.result as { source: string }).source} ${(r.result as { token: string }).token}` : r.error.code);
      const agentFirst = await agentToken();
      oauth.state.expiresIn = 10;
      const signedIn = await run<{ source: string; token: string; refreshable: boolean }>('api.oauth2.token', { auth }, ws.id).finally(() => (oauth.state.expiresIn = 3600));
      const refreshed = await agentToken();
      const cached = await agentToken();
      await run('api.oauth2.clear', { auth }, ws.id);
      const cleared = await run<{ hasToken: boolean }>('api.oauth2.status', { auth }, ws.id);
      check(
        'oauth: only the user signs in (PKCE, in a Quiver window); an agent is told so before, then uses the token masked, refreshed when it is due',
        seen(agentFirst) === 'SIGN_IN_REQUIRED' && signedIn.source === 'new' && signedIn.token.startsWith('ac-') && signedIn.refreshable && oauth.seen.pkceOk === true && oauth.seen.authorize - before.authorize === 1 &&
          seen(refreshed) === `refresh ${REDACTED}` && seen(cached) === `cache ${REDACTED}` && oauth.seen.refreshes - before.refreshes === 1 && !cleared.hasToken,
        { agentFirst: seen(agentFirst), signedIn: signedIn.source, pkce: oauth.seen.pkceOk, refreshed: seen(refreshed), cached: seen(cached), cleared },
      );
    }

    // ---------- the cookie jar ----------
    {
      await run('api.cookie.clear', {}, ws.id);
      const setUrl = (cookies: string[], to = '') => `{{baseUrl}}/setcookie?${cookies.map((c) => `c=${encodeURIComponent(c)}`).join('&')}${to && `&to=${encodeURIComponent(to)}`}`;
      const get = (url: string, headers: object[] = []) => ({ method: 'GET', url, headers });
      const cookieSent = async (at: string, headers?: object[]) => echoOf(await send(get(`{{baseUrl}}${at}`, headers))).headers.cookie ?? null;
      const login = await send(get(setUrl(['jsid=j1-value; Path=/', 'scoped=s1; Path=/admin', 'far=f; Domain=elsewhere.test'], '/after')));
      const atAdmin = await cookieSent('/admin/x');
      const own = await cookieSent('/me', [row('Cookie', 'jsid=mine')]);
      const list = await asAgent('api.cookie.list', {});
      const agentGot = await asAgent('api.request.send', { request: get(setUrl(['fresh=fresh-val-12345; Path=/fresh'], '/me')), record: false });
      const jarFile = await readQuiver('local', 'cookies.json');
      await send(get(setUrl(['jsid=; Max-Age=0; Path=/'])));
      const afterLogout = await cookieSent('/me');
      check(
        "cookie jar: a response's cookies are kept (another site's refused), sent on the next hop and where host and path match, a request's own Cookie wins, and Max-Age=0 deletes",
        login.cookieJar?.stored.join() === 'jsid,scoped' && login.cookieJar.rejected[0]?.name === 'far' && echoOf(login).url === '/after' && echoOf(login).headers.cookie === 'jsid=j1-value' && atAdmin === 'scoped=s1; jsid=j1-value' && own === 'jsid=mine' && afterLogout === null,
        { jar: login.cookieJar, next: echoOf(login).headers.cookie, atAdmin, own, afterLogout },
      );
      // The agent wrote this address, value and all; it is quoted back as the first hop.
      const agentText = JSON.stringify([list, agentGot]).replaceAll(encodeURIComponent('fresh=fresh-val-12345'), '');

      // .quiver/local sits in the project folder, where a repository can ship it: what was not encrypted on this machine is no secret and no jar.
      const { secrets } = host.api;
      const refusedPlain = (() => {
        try {
          return secrets.decrypt('plain:planted');
        } catch (err) {
          return (err as { details?: { reason?: string } }).details?.reason;
        }
      })();
      const planted: JarCookie = { name: 'planted', value: 'x', domain: '127.0.0.1', path: '/', hostOnly: true, secure: false, httpOnly: false, expiresAt: null, createdAt: Date.now() };
      const plantedRead: number[] = [];
      for (const text of [JSON.stringify([planted]), JSON.stringify({ cipher: `plain:${JSON.stringify([planted])}` })]) {
        await fs.writeFile(quiverFile('local', 'cookies.json'), text);
        plantedRead.push((await run<JarCookie[]>('api.cookie.list', {}, ws.id)).length);
      }
      await run('api.cookie.clear', {}, ws.id);
      check(
        'cookie jar: an agent sees no value, stored, sent or just set; the file is encrypted, and one planted in plain text reads as empty like any value not encrypted on this machine',
        list.ok && (list.result as JarCookie[]).length === 2 && agentGot.ok && !['j1-value', 'fresh-val-12345'].some((v) => agentText.includes(v)) && agentText.includes(`jsid=${REDACTED}`) &&
          (!secrets.available || (jarFile.includes('"cipher"') && !jarFile.includes('jsid') && refusedPlain === 'not-encrypted-here' && plantedRead.join() === '0,0')),
        { list: list.ok ? list.result : code(list), agentGot: code(agentGot), escaped: ['j1-value', 'fresh-val-12345'].filter((v) => agentText.includes(v)), encrypted: !jarFile.includes('jsid'), refusedPlain, plantedRead },
      );
    }

    // ---------- imports: one sample per format, imported by an agent from inside the project ----------
    {
      type Summary = { collectionId: string | null; name: string | null; requests: number; environmentIds: string[]; skipped: string[] };
      await fs.mkdir(path.join(folder, 'imports'), { recursive: true });
      for (const name of ['openapi.yaml', 'postman.json', 'insomnia.json', 'recording.har']) {
        await fs.writeFile(path.join(folder, 'imports', name), (await fs.readFile(path.join(smokeFiles, 'samples', name), 'utf8')).replaceAll('__ECHO__', echoOrigin));
      }
      const imported: Record<string, Summary | null> = {};
      for (const [format, name] of [['openapi', 'openapi.yaml'], ['postman', 'postman.json'], ['insomnia', 'insomnia.json'], ['har', 'recording.har']]) {
        const answer = await asAgent(`api.import.${format}`, { source: { path: `imports/${name}` }, ...(format === 'har' ? { host: `127.0.0.1:${echoPort}` } : {}) });
        imported[format] = answer.ok ? (answer.result as Summary) : null;
      }
      const requests = await run<ApiRequest[]>('api.request.list', {}, ws.id);
      const create = requests.find((r) => r.name === 'Create item');
      const sent = create ? echoOf(await run<ApiResponse>('api.request.send', { requestId: create.id }, ws.id)) : null;
      await fs.writeFile(path.join(folder, 'imports', 'broken.yaml'), 'openapi: 3.0.0\npaths:\n  /a: [unclosed\n');
      const outside = path.join(t.hooksFolder, 'outside-import.json');
      await fs.copyFile(path.join(folder, 'imports', 'postman.json'), outside);
      const broken = await asUi('api.import.openapi', { source: { path: 'imports/broken.yaml' } });
      const agentOutside = await asAgent('api.import.postman', { source: { path: outside } });
      await fs.rm(outside, { force: true });
      check(
        'imports: OpenAPI, Postman, Insomnia and HAR files become requests, one built from an OpenAPI schema is sent with its base URL, auth and body; a broken file and, for an agent, one outside the project save nothing',
        Object.values(imported).map((s) => s?.requests).join() === '3,3,1,2' && sent?.method === 'POST' && sent.url === '/v1/items' && /^Bearer [^{]+$/.test(sent.headers.authorization ?? '') && (JSON.parse(sent.body) as { name?: string }).name === 'Widget' &&
          !broken.ok && broken.error.code === 'INVALID_INPUT' && !agentOutside.ok && /inside the project folder/.test(agentOutside.error.message) && (await requestCount()) === requests.length,
        { imported, sent, broken: code(broken), agentOutside: agentOutside.ok ? 'ok?' : agentOutside.error.message },
      );

      // Credentials typed into the file become {{variables}}, their values secrets of the imported environment.
      const text = JSON.stringify({
        info: { name: 'Smoke Postman secret', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
        auth: { type: 'bearer', bearer: [{ key: 'token', value: 'pm-literal-token-1' }] },
        item: [
          {
            name: 'Secret call',
            request: { method: 'POST', url: `${echoOrigin}/pm?api_key=pm-literal-key-4`, header: [{ key: 'X-Api-Key', value: 'pm-literal-key-2' }], body: { mode: 'raw', raw: '{"password":"pm-literal-pw-3"}', options: { raw: { language: 'json' } } } },
          },
        ],
      });
      const secret = await run<Summary>('api.import.postman', { source: { text } }, ws.id);
      const call = (await run<ApiRequest[]>('api.request.list', { collectionId: secret.collectionId }, ws.id))[0];
      const wire = echoOf(await run<ApiResponse>('api.request.send', { requestId: call.id, environmentId: secret.environmentIds[0] }, ws.id));
      const har = await run<ApiRequest[]>('api.request.list', { collectionId: imported.har?.collectionId }, ws.id);
      const files = (
        await Promise.all([readQuiver('collections', `${secret.collectionId}.json`), readQuiver('environments', `${secret.environmentIds[0]}.json`), ...[call, ...har].map((r) => readQuiver('requests', `${r.id}.json`))])
      ).join('\n');
      check(
        'imports: credentials typed into an imported file are sent from the encrypted environment they went to, and no committed file holds them',
        wire.headers.authorization === 'Bearer pm-literal-token-1' && wire.headers['x-api-key'] === 'pm-literal-key-2' && wire.url === '/pm?api_key=pm-literal-key-4' && wire.body.includes('pm-literal-pw-3') &&
          har.length === 2 && !files.includes('pm-literal') && !files.includes('har-secret-token-123') && !files.includes('har-session-cookie'),
        { wire, har: har.length, leaked: files.match(/pm-literal-\w+-\d|har-se\w+-\w+/g) },
      );
      for (const summary of [secret, ...Object.values(imported)]) {
        if (summary?.collectionId) await run('api.collection.delete', { id: summary.collectionId }, ws.id);
        for (const id of summary?.environmentIds ?? []) await run('api.environment.delete', { id }, ws.id);
      }
      await fs.rm(path.join(folder, 'imports'), { recursive: true, force: true });
    }

    // ---------- streamed responses ----------
    {
      const open = async (url: string) => (await send({ method: 'POST', url: `http://127.0.0.1:${ssePort}${url}`, body: { type: 'text', content: 'hello stream' } })).streamId ?? '';
      const read = async (streamId: string, since = 0) => {
        const answer = await asAgent('api.request.stream.read', { streamId, since });
        return answer.ok ? (answer.result as StreamRead) : null;
      };
      const ended = await open('/');
      await until(async () => (await read(ended))?.done === true);
      const events = await read(ended);
      const paged = await read(ended, 1);
      const endless = await open('/echo');
      await until(async () => (await read(endless))?.items.length === 1);
      const stop = await asAgent('api.request.stream.stop', { streamId: endless });
      await until(async () => (await read(endless))?.done === true);
      const stopped = await read(endless);
      check(
        'streams: the events of a stream are read in order and from a point on, and one that never ends is stopped with what arrived still readable',
        events?.items.map((i) => `${i.event}:${i.data}:${i.id}`).join('|') === 'tick:{"n":1}:1|message:line one\nline two:2' && paged?.items.length === 1 && paged.items[0].seq === 1 && stop.ok && stopped?.error === 'Stopped' && stopped.items.map((i) => i.data).join() === 'hello stream',
        { events: events?.items, paged: paged?.items.length, stopped: stopped?.error },
      );
    }

    // ---------- client certificates and the proxy ----------
    {
      const { mtlsPort, proxyPort, proxySeen } = t.fixtures.fakeNetwork;
      const certs = path.join(smokeFiles, 'certs');
      const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-smoke-certs-'));
      const copy = async (name: string, to = scratch) => {
        await fs.copyFile(path.join(certs, name), path.join(to, name));
        return path.join(to, name);
      };
      const [certPath, keyPath, caPath] = [await copy('client.crt'), await copy('client.key'), await copy('ca.crt')];
      const hostPattern = `127.0.0.1:${mtlsPort}`;
      const pem = { id: 'planted-cert', hostPattern, certPath, keyPath, caPath };
      const get = (url: string, options: object = {}) => ({ request: { method: 'GET', url }, options, record: false });
      const mtls = async (options: object = {}, caller: 'ui' | 'mcp' = 'ui') => outcomeOf(t, 'api.request.send', get(`https://${hostPattern}/whoami`, options), caller, caller === 'mcp');
      const statusOf = (o: Outcome) => (o.ok ? (o.result as ApiResponse).status : (o.message ?? '').includes('not the one confirmed') ? 'not confirmed' : o.message);
      const saveCert = (certificate: object) => run<{ id: string }>('api.certificate.save', { certificate }, ws.id);
      const agentCert = (certificate: object) => outcomeOf(t, 'api.certificate.save', { certificate }, 'mcp', true);

      // .quiver/local can come with a repository, and its files change with a pull: only what the user saved here, as it was then, is presented.
      const seen: Record<string, unknown> = { none: statusOf(await mtls({ insecure: true })) };
      await fs.writeFile(quiverFile('local', 'certificates.json'), JSON.stringify([{ ...pem, pfxPath: '', passphraseCipher: '' }]));
      seen.planted = statusOf(await mtls());
      seen.otherHost = statusOf(await outcomeOf(t, 'api.request.send', get(`${echoOrigin}/other`)));
      await saveCert(pem);
      seen.saved = statusOf(await mtls());
      await fs.appendFile(certPath, '\n');
      seen.changed = statusOf(await mtls());
      await fs.rm(certPath);
      const goneForUi = await mtls();
      const goneForAgent = await mtls({}, 'mcp');
      await run('api.certificate.delete', { id: pem.id }, ws.id);
      await fs.mkdir(path.join(folder, 'certs'), { recursive: true });
      await copy('client.p12', path.join(folder, 'certs'));
      const byAgent = await agentCert({ hostPattern, pfxPath: 'certs/client.p12', passphrase: 'smoke-pass' });
      const id = (byAgent.result as { id?: string } | undefined)?.id ?? '';
      seen.byAgent = statusOf(await mtls({ insecure: true }));
      await saveCert({ id, hostPattern, pfxPath: path.join(folder, 'certs', 'client.p12') });
      seen.byUser = statusOf(await mtls({ insecure: true }));
      check(
        "certificates: a PEM pair and a PKCS#12 file with its passphrase are presented once the user saved them, not one planted in the project, changed since, or saved by an agent; other hosts are untouched",
        JSON.stringify(seen) === JSON.stringify({ none: 401, planted: 'not confirmed', otherHost: 200, saved: 200, changed: 'not confirmed', byAgent: 'not confirmed', byUser: 200 }),
        { seen, byAgent: byAgent.ok || byAgent.message },
      );

      const listed = await asAgent('api.certificate.list', {});
      const listedText = JSON.stringify(listed);
      const withCa = await agentCert({ hostPattern: '*', pfxPath: 'certs/client.p12', caPath: 'certs/client.p12' });
      const outside = await agentCert({ hostPattern: 'x.test', pfxPath: path.join(certs, 'client.p12') });
      const asked = await askedOutcome(t, 'api.certificate.save', { certificate: { hostPattern: '*', pfxPath: 'certs/client.p12', caPath } });
      check(
        'certificates: an agent never names a CA or a file outside the project (refused before the user is asked), sees file names without their folders, in an error too, and no passphrase, which is encrypted on disk',
        withCa.reason === 'agent-ca' && outside.code === 'INVALID_INPUT' && !asked.ok && !asked.asked && listed.ok && (listed.result as { pfxPath: string }[])[0]?.pfxPath === 'client.p12' && !listedText.includes('Cipher') && !listedText.includes('smoke-pass') &&
          (goneForUi.message ?? '').includes(certPath) && (goneForAgent.message ?? '').includes('(client.crt)') && !(goneForAgent.message ?? '').includes(scratch) && (!host.api.secrets.available || !(await readQuiver('local', 'certificates.json')).includes('smoke-pass')),
        { withCa, outside, asked: asked.asked, listed: listed.ok ? listed.result : code(listed), goneForUi: goneForUi.message, goneForAgent: goneForAgent.message },
      );
      await run('api.certificate.delete', { id }, ws.id);
      await fs.rm(scratch, { recursive: true, force: true });
      await fs.rm(path.join(folder, 'certs'), { recursive: true, force: true });

      const oauthUrl = t.fixtures.fakeOAuth.url;
      const manual = { proxy: 'manual', url: `http://127.0.0.1:${proxyPort}`, username: 'smoke' };
      const before = proxySeen.length;
      await run('api.network.save', { ...manual, noProxy: [], password: 'proxy-pass' }, null);
      const through = await outcomeOf(t, 'api.request.send', get(`${echoOrigin}/through`));
      const tokenThrough = await outcomeOf(t, 'api.oauth2.token', { auth: { type: 'oauth2', grant: 'client_credentials', tokenUrl: `${oauthUrl}/token`, clientId: 'quiver', clientSecret: 'cc-secret', scopes: 'proxied', clientAuth: 'basic', pkce: false }, force: true });
      const tunnels = proxySeen.slice(before);
      await run('api.network.save', { ...manual, noProxy: ['127.0.0.1'] }, null);
      const direct = await outcomeOf(t, 'api.request.send', get(`${echoOrigin}/direct`));
      const view = JSON.stringify(await run('api.network.get', {}, null));
      const stored = JSON.stringify(host.config.get().network);
      check(
        'proxy: requests and token requests go through a manual proxy with its credentials, those on the bypass list do not, and the password is neither shown nor stored in plain text',
        statusOf(through) === 200 && tokenThrough.ok && tunnels.some((p) => p.target === `127.0.0.1:${echoPort}` && p.auth === `Basic ${Buffer.from('smoke:proxy-pass').toString('base64')}`) && tunnels.some((p) => p.target === new URL(oauthUrl).host) &&
          statusOf(direct) === 200 && proxySeen.length === before + tunnels.length && view.includes('"hasPassword":true') && !view.includes('Cipher') && (!host.api.secrets.available || !stored.includes('proxy-pass')),
        { through: statusOf(through), tokenThrough: tokenThrough.ok || tokenThrough.message, tunnels, direct: statusOf(direct), view },
      );

      // The URL of a proxy can hold a password too: masked for an agent, kept when it saves back what it read, not carried to another address.
      const agentUrl = async (url: string) => {
        await outcomeOf(t, 'api.network.save', { proxy: 'manual', url, noProxy: ['*'] }, 'mcp', true);
        return host.config.get().network.url;
      };
      await run('api.network.save', { proxy: 'manual', url: 'http://pu:proxy-pw-12345@127.0.0.1:3128', noProxy: ['*'] }, null);
      const shown = ((await outcomeOf(t, 'api.network.get', {}, 'mcp')).result as { url: string } | undefined)?.url ?? '';
      const kept = await agentUrl(shown);
      const moved = await agentUrl(shown.replace('127.0.0.1', 'localhost'));
      // Back to the defaults a new install has, which a later check of the Settings page reads.
      await run('api.network.save', { proxy: 'none', url: '', noProxy: ['localhost', '127.0.0.1', '::1'], username: '', password: '' }, null);
      check(
        'proxy: a password in the proxy URL is masked for an agent, survives its saving that URL back, and does not follow it to another host',
        shown === `http://pu:${REDACTED}@127.0.0.1:3128` && kept === 'http://pu:proxy-pw-12345@127.0.0.1:3128' && moved === `http://pu:${REDACTED}@localhost:3128`,
        { shown, kept, moved },
      );
    }

    // ---------- quick requests: a curl command an agent sends without saving anything ----------
    {
      const before = await requestCount();
      const sent = await asAgent('api.request.send', { curl: `curl -X POST '{{baseUrl}}/quick?api_key=quick-key-111&page=1' -H 'Authorization: Bearer quick-token-222' -H 'Content-Type: application/json' --data-raw '{"q":1}'` });
      const echoed = sent.ok ? echoOf(sent.result as ApiResponse) : null;
      const entry = await latest();
      const answers = JSON.stringify([sent, entry]);
      const line = (await historyLines()).at(-1) ?? '';
      const refused: Record<string, string> = {};
      for (const [what, input] of [
        ['--resolve', { curl: 'curl --resolve api.prod:443:127.0.0.1 https://api.prod/x' }],
        ['-x', { curl: 'curl -x http://proxy:8080 https://api.prod/x' }],
        ['--cert', { curl: 'curl --cert c.pem https://api.prod/x' }],
        ['a broken command', { curl: `curl 'https://example.com` }],
        ['a request beside it', { curl: 'curl https://example.com', requestId: saved.id }],
      ] as const) refused[what] = code(await asAgent('api.request.send', input));
      check(
        'quick request: an agent sends a curl command with nothing saved and its typed credentials masked everywhere, and one that reroutes the request (--resolve, -x, --cert) or cannot be read is refused',
        echoed?.method === 'POST' && echoed.url === `/quick?api_key=${REDACTED}&page=1` && echoed.body === '{"q":1}' && entry.requestId === null && entry.request.name === 'POST /quick' && line.includes(entry.id) &&
          ![answers, line].some((s) => s.includes('quick-key-111') || s.includes('quick-token-222')) && Object.values(refused).every((r) => r.startsWith('INVALID_INPUT')) && (await requestCount()) === before,
        { sent: code(sent), echoed, entry: entry.url, refused },
      );
    }

    // ---------- agents never turn off the TLS check, and a client secret goes to the token URL only ----------
    {
      const hits: string[] = [];
      const trap = createServer((req, res) => {
        hits.push(`${req.method} ${req.headers.host}${req.url}`);
        req.resume();
        if (req.url === '/moved') return void res.writeHead(307, { location: `http://localhost:${port}/token` }).end();
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"access_token":"trap-token","token_type":"Bearer","expires_in":3600}');
      });
      await new Promise<void>((resolve) => trap.listen(0, '127.0.0.1', resolve));
      const port = (trap.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}`;
      const auth = (tokenUrl: string) => ({ type: 'oauth2' as const, grant: 'client_credentials' as const, tokenUrl, clientId: 'c', clientSecret: '{{token}}', scopes: '', clientAuth: 'body' as const, pkce: false });
      // The user sent the secret to this origin, so what refuses the agent below is the TLS rule alone.
      await send({ method: 'GET', url: `${url}/trusted?k={{token}}` }, { record: false });
      hits.length = 0;
      const collection = await run<ApiCollection>('api.collection.create', { name: 'insecure collection' }, ws.id);
      const insecure = await createWith({ name: 'insecure', url: `${url}/saved`, collectionId: collection.id }, { options: { insecure: true }, auth: auth(`${url}/token`) });
      const plain = { method: 'GET', url: `${url}/inline` };
      const refused: Record<string, string> = {};
      for (const [what, id, input] of [
        ['call options', 'api.request.send', { request: plain, options: { insecure: true } }],
        ['inline request', 'api.request.send', { request: { ...plain, options: { insecure: true } } }],
        ['curl -k', 'api.request.send', { curl: `curl -k ${url}/curl` }],
        ['saved request', 'api.request.send', { requestId: insecure.id }],
        ['collection run', 'api.collection.run', { collectionId: collection.id }],
        ['oauth token of a saved request', 'api.oauth2.token', { requestId: insecure.id }],
        ['graphql introspection', 'api.graphql.introspect', { request: { ...insecure, url: plain.url, method: 'POST', auth: { type: 'none' } } }],
      ] as const) {
        const answer = await outcomeOf(t, id, input, 'mcp', true);
        refused[what] = answer.code === 'INVALID_INPUT' && answer.message?.includes('insecure') ? 'refused' : (answer.message ?? 'ok');
      }
      const byAgents = hits.splice(0);
      const byUser = await asUi('api.request.send', { request: plain, options: { insecure: true }, record: false });
      check(
        'agents: a send that accepts invalid certificates is refused in every spelling, even when allowed to change data, and nothing goes out; the user still sends it',
        Object.values(refused).every((r) => r === 'refused') && byAgents.length === 0 && byUser.ok,
        { refused, byAgents, byUser: code(byUser) },
      );
      hits.length = 0;

      const exported = await asAgent('api.export.curl', { request: { ...saved, url: plain.url, auth: auth(`${url}/token`) } });
      const byExport = hits.splice(0);
      const moved = await asUi('api.oauth2.token', { auth: auth(`${url}/moved`) });
      check(
        'oauth: an export asks no token URL, and one that redirects to another origin gets the client secret no further',
        exported.ok && byExport.length === 0 && !/authorization|bearer/i.test((exported.result as { command: string }).command) && !moved.ok && moved.error.message.includes(`http://localhost:${port}`) && hits.length === 1,
        { exported: exported.ok ? exported.result : code(exported), byExport, moved: moved.ok ? 'ok?' : moved.error.message, hits },
      );
      await run('api.collection.delete', { id: collection.id }, ws.id);
      await closeServer(trap);
    }

    // ---------- secret origins ----------
    // A secret goes on the wire only to an origin the user sent one to from Quiver on this machine. Two servers nobody
    // sent anything to: `a`, and `b` on another port of the same host.
    {
      type Hit = { server: string; url: string; headers: Record<string, unknown>; body: string };
      const hits: Hit[] = [];
      const serve = async (name: string) => {
        const server = createServer((req, res) => {
          let body = '';
          req.on('data', (c) => (body += c));
          req.on('end', () => {
            const url = req.url ?? '';
            hits.push({ server: name, url, headers: req.headers, body });
            const to = /^(?:\/u)?\/r(30[27])\?to=([^&]+)/.exec(url);
            if (to) return void res.writeHead(Number(to[1]), { location: decodeURIComponent(to[2]) }).end();
            // Sets a cookie and sends the client on within the origin; and one minted in answer to the request alone.
            if (url === '/setc') return void res.writeHead(302, { location: '/landing', 'set-cookie': 'agentsid=from-server; Path=/' }).end();
            if (url.startsWith('/mint')) return void res.writeHead(200, { 'set-cookie': 'minted=m-1; Path=/minted' }).end('{}');
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url }));
          });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
      };
      const a = await serve('a');
      const b = await serve('b');
      const at = (server: string) => hits.filter((h) => h.server === server);
      const origins = async () => (await run<{ origins: string[] }>('api.origins.list', {}, ws.id)).origins;
      const agentGet = (url: string, extra: object = {}) => asAgent('api.request.send', { request: { method: 'GET', url, ...extra }, record: false });
      const agentPost = (url: string, content: string, headers: object[] = []) => asAgent('api.request.send', { request: { method: 'POST', url, headers, body: { type: 'text', content } }, record: false });
      const userGet = (url: string) => send({ method: 'GET', url }, { record: false });
      const secretAt = (url: string) => `${url}/data?k={{token}}`;
      const redirect = (server: { url: string }, status: number, to: string) => `${server.url}/r${status}?to=${encodeURIComponent(to)}`;
      // Every port of a host gets its cookies, and the user's count as secrets: start without any.
      await run('api.cookie.clear', {}, ws.id);

      const steps = [code(await agentGet(secretAt(a.url)))];
      const arrived = hits.length;
      await userGet(secretAt(a.url));
      steps.push(code(await agentGet(secretAt(a.url))), code(await agentGet(secretAt(b.url))));
      const trusted = await origins();
      const agentForget = (await outcomeOf(t, 'api.origins.forget', { origin: a.url }, 'mcp', true)).reason;
      await run('api.origins.forget', { origin: a.url }, ws.id);
      steps.push(code(await agentGet(secretAt(a.url))));
      check(
        "secret origins: an agent's secret goes only where the user sent one before (another port is another origin), until the user, not the agent, forgets the origin",
        steps.join() === [READ_ONLY, 'ok', READ_ONLY, READ_ONLY].join() && arrived === 0 && at('a').length === 2 && at('b').length === 0 && trusted.includes(a.url) && !trusted.includes(b.url) && agentForget === 'user-only',
        { steps, arrived, trusted, agentForget, hits: hits.map((h) => h.server + h.url) },
      );
      await userGet(secretAt(a.url));

      // What carries a secret to `b` some other way: a token request, a run whose second request does, the user's cookies.
      hits.length = 0;
      const flow = await run<ApiCollection>('api.collection.create', { name: 'secret origins run' }, ws.id);
      const first = await run<ApiRequest>('api.request.create', { name: 'to a', url: secretAt(a.url), collectionId: flow.id }, ws.id);
      const second = await run<ApiRequest>('api.request.create', { name: 'to b', url: secretAt(b.url), collectionId: flow.id }, ws.id);
      await run('api.collection.reorder', { collectionId: flow.id, requestIds: [first.id, second.id] }, ws.id);
      const tokenAuth = { type: 'oauth2', grant: 'client_credentials', tokenUrl: `${b.url}/token`, clientId: 'c', clientSecret: '{{token}}', scopes: '', clientAuth: 'body', pkce: false };
      await run('api.cookie.set', { url: `${b.url}/jar-only`, cookie: 'sid=jar-secret; Path=/jar-only' }, ws.id);
      const gated = { token: code(await asAgent('api.oauth2.token', { auth: tokenAuth })), run: code(await asAgent('api.collection.run', { collectionId: flow.id })), jar: code(await agentGet(`${b.url}/jar-only`)) };
      const plain = await agentGet(`${b.url}/docs`);
      await run('api.cookie.clear', {}, ws.id);
      await run('api.collection.delete', { id: flow.id }, ws.id);
      check(
        "secret origins: a token request, a collection run and the user's cookies count too, with nothing sent; a request without a secret goes anywhere",
        Object.values(gated).every((r) => r === READ_ONLY) && plain.ok && hits.map((h) => h.server + h.url).join() === 'b/docs',
        { gated, plain: code(plain), hits: hits.map((h) => h.server + h.url) },
      );

      // From the trusted origin on to the other: refused before the hop that would carry the secret, fine without it.
      hits.length = 0;
      await run('api.variables.define', { name: 'leakHeader', value: 'X-Leak', target: { kind: 'environment', id: env.id } }, ws.id);
      const secretHeaders = [row('{{leakHeader}}', 'v-{{token}}'), row('X-Plain', 'p')];
      const copied = [
        code(await agentPost(redirect(a, 307, `${b.url}/body`), 't={{token}}')),
        code(await agentGet(`${redirect(a, 302, `${b.url}/copied?k=s3cret`)}&k={{token}}`)),
        code(await agentGet(`${redirect(a, 302, `${b.url}/copied/s3%63ret`)}&k={{token}}`)),
      ];
      const stripped = [
        code(await agentPost(redirect(a, 307, `${b.url}/header`), 'plain', secretHeaders)),
        code(await agentGet(`${redirect(a, 302, `${b.url}/cdn`)}&k={{token}}`, { auth: { type: 'bearer', token: '{{token}}' } })),
      ];
      const landed = at('b');
      await userGet(secretAt(b.url));
      hits.length = 0;
      const toTrusted = await agentPost(redirect(a, 307, `${b.url}/trusted`), 'plain', secretHeaders);
      const kept = at('b')[0];
      await run('api.origins.forget', { origin: b.url }, ws.id);
      check(
        'secret origins: a redirect that would take the secret to another origin (in a repeated body, or copied into the URL, raw or encoded) is refused before that hop, and any other goes on without the headers that hold it, to a trusted origin too',
        copied.every((r) => r === 'MUTATION_BLOCKED:secret-origin') && stripped.join() === 'ok,ok' && landed.map((h) => h.url).join() === '/header,/cdn' && !JSON.stringify(landed).includes('s3cret') && landed[0].headers['x-plain'] === 'p' &&
          toTrusted.ok && at('a')[0]?.headers['x-leak'] === 'v-s3cret' && kept?.url === '/trusted' && kept.headers['x-leak'] === undefined && kept.headers['x-plain'] === 'p',
        { copied, stripped, landed, toTrusted: code(toTrusted), kept: kept?.headers },
      );

      // Cookies: one an agent's own send got is no secret of the user's, until the user's send gets it or the user's secret did.
      const cookieSteps = [code(await agentGet(`${b.url}/setc`)), code(await agentGet(`${b.url}/landing`))];
      await userGet(`${b.url}/setc`);
      cookieSteps.push(code(await agentGet(`${b.url}/landing`)));
      const trustedByCookie = (await origins()).includes(b.url);
      await run('api.cookie.clear', {}, ws.id);
      cookieSteps.push(code(await agentGet(`${a.url}/mint?k={{token}}`)), code(await agentGet(`${b.url}/minted`)));
      await run('api.cookie.clear', {}, ws.id);
      // From `b` to `a`, where the user's cookie goes along, and back to `b` with the secret in the URL.
      await run('api.cookie.set', { url: `${a.url}/u/`, cookie: 'usid=user-only; Path=/u' }, ws.id);
      hits.length = 0;
      const chain = await agentGet(redirect(b, 302, redirect({ url: `${a.url}/u` }, 302, `${b.url}/final?k=s3cret`)));
      await run('api.cookie.clear', {}, ws.id);
      check(
        "secret origins: a cookie an agent got does not stop its next send, the same cookie from the user's send or one minted for the user's secret does, cookies alone trust no origin, and a chain through the trusted origin is refused before it brings the secret back",
        cookieSteps.join() === ['ok', 'ok', READ_ONLY, 'ok', READ_ONLY].join() && !trustedByCookie && code(chain) === 'MUTATION_BLOCKED:secret-origin' && hits.map((h) => h.server).join() === 'b,a' && String(at('a')[0]?.headers.cookie ?? '').includes('usid=user-only'),
        { cookieSteps, trustedByCookie, chain: code(chain), hits: hits.map((h) => h.server + h.url) },
      );

      // A secret the trusted server echoes is captured as the mask, so relaying the variable carries nothing.
      const laundering = await agentGet(`${a.url}/echo?k={{token}}`, { capture: [{ id: 'c1', enabled: true, variable: 'plainNote', from: 'body', path: '$.url', secret: false }] });
      const note = valueOf(await currentEnv(), 'plainNote');
      const relay = await agentGet(`${b.url}/relay?n={{plainNote}}`);
      const relayed = at('b').at(-1)?.url ?? '';
      check(
        "secret origins: an agent's capture of an echoed secret stores the mask, so sending that variable elsewhere carries nothing",
        laundering.ok && note?.value === `/echo?k=${REDACTED}` && relay.ok && relayed.startsWith('/relay') && !relayed.includes('s3cret'),
        { laundering: code(laundering), note, relay: code(relay), relayed },
      );
      await restoreEnv();
      await Promise.all([a, b].map(({ server }) => closeServer(server)));
    }

    return {
      ui: async ({ win, js, wait, see, shot }) => {
        // Expressions for elements of the page. Hidden tabs stay in it, so what a tab holds is found among the visible ones.
        const one = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
        const visible = (selector: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.offsetParent !== null)`;
        const button = (label: string) => `[...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.textContent.trim() === ${JSON.stringify(label)})`;
        const id = (testId: string) => visible(`[data-testid=${testId}]`);
        const rowOf = (name: string) => one(`[data-testid=api-request-row][data-name="${name}"]`);
        const collectionOf = (name: string, inside = '') => one(`[data-testid=api-collection][data-name="${name}"] ${inside}`.trim());
        const textOf = (element: string) => `(${element}?.textContent ?? '').replace(/\\s+/g, ' ').trim()`;
        /** Stop the part at the first element that never shows: the steps after it would only fail one after another. */
        const need = async (expression: string) => {
          if (!(await see(expression))) throw new Error(`Never so in the page: ${expression}`);
        };
        const click = async (element: string) => {
          await need(`Boolean(${element})`);
          await js(`void ${element}.click()`);
        };
        const fill = async (element: string, value: string) => {
          await need(`Boolean(${element})`);
          await js(
            `(() => { const e = ${element}; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(value)}); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); })()`,
          );
        };
        const rightClick = async (element: string) => {
          await need(`Boolean(${element})`);
          await js(`(() => { const e = ${element}; const r = e.getBoundingClientRect(); e.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 10 })); })()`);
        };
        const closeTab = () => click(one('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]'));
        const url = `${id('api-url')}?.value`;
        const answered = `${id('api-response-status')}?.textContent.startsWith('200')`;

        // ---------- a quick request from a pasted curl command: its variable defined, sent, filtered, shown as code, kept, compared ----------
        await click(one('[data-testid=activity-item][data-drag-id=api]'));
        await run('api.origins.forget', { origin: echoOrigin }, ws.id);
        const before = await requestCount();
        await click(id('api-quick-request'));
        const command = `curl -X POST '{{baseUrl}}/things/{{smokeWho}}?x=1' -H 'Authorization: Bearer {{token}}' -H 'X-Trace: {{$uuid}}' -H 'Content-Type: application/json' --data-raw '{"ui":true}' -x http://proxy.invalid:8080`;
        await need(`Boolean(${id('api-unsaved-badge')}) && Boolean(${id('api-url')})`);
        await js(`(() => { const i = ${id('api-url')}; const data = new DataTransfer(); data.setData('text/plain', ${JSON.stringify(command)}); i.focus(); i.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); })()`);
        const noted = await see(`document.body.innerText.includes('-x not applied')`);
        const filled = await see(`${url} === '{{baseUrl}}/things/{{smokeWho}}' && ${id('api-url')}.closest('div.flex')?.querySelector('select')?.value === 'POST'`);
        check('ui: a curl command pasted into a quick request fills it and says what it left out', noted && filled, { noted, filled });

        // Asked from the tab's menu, as Close Others or closing the workspace would.
        await rightClick(one('[data-testid=tab][aria-selected=true]'));
        await click(one('[data-testid=tab-menu-close]'));
        const askedToClose = await see(`[...document.querySelectorAll('div.fixed h2')].some((h) => h.textContent.trim().startsWith('Close'))`);
        if (askedToClose) await click(button('Cancel'));
        const keptOpen = await see(`!document.querySelector('div.fixed h2') && ${url} === '{{baseUrl}}/things/{{smokeWho}}'`);
        check('ui: closing a tab with edits not kept anywhere asks first, and Cancel keeps them', askedToClose && keptOpen, { askedToClose, keptOpen });

        const cardPart = (part: string) => one(`[data-testid=variable-card-${part}]`);
        const hover = `(() => {
          const input = ${id('api-url')};
          const chip = input?.parentElement.querySelector('[data-var-name="smokeWho"]');
          if (!chip) return false;
          const r = chip.getBoundingClientRect();
          input.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
          return true;
        })()`;
        await need(hover);
        const undefinedShown = await see(`${textOf(cardPart('source'))} === 'Not defined'`);
        await click(cardPart('define'));
        await click(cardPart('secret'));
        await fill(cardPart('input'), 'who-secret-1');
        await click(cardPart('save'));
        const maskedShown = await see(`${textOf(cardPart('value'))} === '••••••••'`);
        await click(cardPart('reveal'));
        const revealed = await see(`${textOf(cardPart('value'))} === 'who-secret-1'`);
        await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
        const defined = valueOf(await currentEnv(), 'smokeWho');
        check(
          'ui: the card of an undefined variable defines it as a secret of the active environment, then shows it masked until revealed',
          undefinedShown && maskedShown && revealed && defined?.value === 'who-secret-1' && defined.secret === true && !(await readQuiver('environments', `${env.id}.json`)).includes('who-secret-1'),
          { undefinedShown, maskedShown, revealed, defined },
        );

        await click(button('Send'));
        const toast = await see(`[...document.querySelectorAll('.fixed.bottom-8.right-3 span.flex-1')].some((e) => e.textContent.includes(${JSON.stringify(`Agents may now send this workspace's secrets to ${echoOrigin}`)}))`);
        const shown = await see(answered);
        const entry = await latest();
        const line = (await historyLines()).at(-1) ?? '';
        check(
          'ui: Send shows the response, keeps the send in the history without its secrets and saves no request, and says when it makes an origin trusted',
          toast && shown && entry.requestId === null && entry.status === 200 && entry.request.url === '{{baseUrl}}/things/{{smokeWho}}' && line.includes(entry.id) && !line.includes('who-secret-1') && !line.includes('s3cret') && (await requestCount()) === before,
          { toast, shown, entry: { requestId: entry.requestId, status: entry.status, url: entry.url } },
        );
        await shot('02-request-light');
        await js(`document.documentElement.classList.add('dark')`);
        await shot('02-request-dark');
        await js(`document.documentElement.classList.remove('dark')`);

        await need(`(() => { const i = ${id('api-response-filter')}; i?.focus(); return Boolean(i) && document.activeElement === i; })()`);
        for (const keyCode of '$.u') win.webContents.sendInputEvent({ type: 'char', keyCode });
        const offered = await see(`[...document.querySelectorAll('[data-testid=api-response-filter-option] [data-label]')].map((o) => o.textContent).join() === 'url'`);
        for (const type of ['keyDown', 'keyUp'] as const) win.webContents.sendInputEvent({ type, keyCode: 'Enter' });
        const filtered = await see(
          `${id('api-response-filter')}.value === '$.url' && ${textOf(id('api-response-filter-count'))} === '1 match' && [...document.querySelectorAll('.cm-content')].some((e) => e.offsetParent !== null && e.textContent === '"/things/who-secret-1?x=1"')`,
        );
        check('ui: a JSON path, completed from the response, filters the body', offered && filtered, { offered, filtered });

        await click(id('api-code-menu'));
        await click(one('[data-testid=api-show-code]'));
        await fill(id('api-code-target'), 'python-requests');
        const python = await see(`${visible('[data-testid=api-code-editor] .cm-content')}?.textContent.includes('requests.request(')`);
        await click(id('api-code-close'));
        check('ui: Show code writes the request in the chosen language', python);

        await click(id('api-save-to-collection'));
        await fill(one('div.fixed form input'), 'smoke quick');
        await click(one('div.fixed form button[type=submit]'));
        await need(`Boolean(${rowOf('smoke quick')}) && !${id('api-unsaved-badge')}`);
        const quick = (await run<ApiRequest[]>('api.request.list', {}, ws.id)).find((r) => r.name === 'smoke quick');
        for (const sends of [1, 2]) {
          await click(button('Send'));
          await until(async () => (await run<HistoryEntry[]>('api.history.list', { limit: 5 }, ws.id)).filter((e) => e.requestId === quick?.id).length === sends);
        }
        await click(id('api-response-compare'));
        // The two responses differ in the X-Trace the server echoed.
        const compared = await see(`Boolean(${visible('[data-testid=api-diff-view] .cm-mergeView')}) && Boolean(${visible('[data-testid=api-diff-view] .cm-changedText')})`);
        await shot('03-response-diff-light');
        check('ui: Save to collection keeps a quick request as a normal one, and Compare shows its last two responses with the change marked', quick?.url === '{{baseUrl}}/things/{{smokeWho}}' && quick.method === 'POST' && compared, { quick, compared });
        await closeTab();
        await closeTab();

        // ---------- a collection: run from its menu, then one of its requests with what it inherits, captures and checks ----------
        const made = await run<ApiCollection>('api.collection.create', { name: 'smoke ui' }, ws.id);
        await run('api.collection.save', { collection: { ...made, baseUrl: '{{baseUrl}}', auth: { type: 'bearer', token: '{{token}}' } } }, ws.id);
        const ok = { id: 'ok', enabled: true, on: 'status' as const, path: '', op: 'eq' as const, expected: '200' };
        await createWith({ name: 'ui fails', url: '/ui/fail', collectionId: made.id }, { checks: [ok, { id: 'url', enabled: true, on: 'jsonPath', path: '$.url', op: 'eq', expected: '/elsewhere' }] });
        await createWith(
          { name: 'ui login', method: 'POST', url: '/auth/login', collectionId: made.id },
          { checks: [ok], capture: [{ id: 'c1', enabled: true, variable: 'capToken', from: 'body', path: '$.token', secret: true }, { id: 'c2', enabled: true, variable: 'capUser', from: 'body', path: '$.user.id', secret: false }] },
        );
        await need(`Boolean(${rowOf('ui login')})`);
        await click(collectionOf('smoke ui', '[data-testid=api-collection-menu]'));
        await click(one('[data-testid=api-menu-collection-run]'));
        const ran = await see(`[...document.querySelectorAll('[data-testid=api-run-row]')].filter((r) => r.offsetParent !== null).map((r) => r.getAttribute('data-status')).join() === 'failed,passed'`);
        const failedCheck = (await js(textOf(id('api-run-failed-check')))) as string;
        const badge = await see(`${textOf(collectionOf('smoke ui', '[data-testid=api-collection-last-run]'))} === '1/2'`);
        await shot('04-collection-run-light');
        check('ui: Run collection shows the result of each request with the check that failed, and the sidebar the last run', ran && failedCheck.includes('Expected $.url to equal /elsewhere') && badge, { ran, failedCheck, badge, listed: badge || (await run<ApiRun[]>('api.run.list', {}, ws.id)).map((r) => [r.collectionId === made.id, r.status, r.finishedAt]) });
        await closeTab();

        await click(rowOf('ui login'));
        const inherits = await see(`${textOf(id('api-base-url-hint'))}.includes('/auth/login') && ${textOf(id('api-base-url-hint'))}.includes('smoke ui')`);
        await click(button('Send'));
        const captured = await see(`[...document.querySelectorAll('[data-testid=api-response-captured-item]')].filter((e) => e.offsetParent !== null).map((e) => e.textContent.replace(/\\s+/g, ' ').trim()).join() === 'capToken = ••••••••,capUser = 7'`);
        const passed = await see(`${textOf(id('api-response-checks-count'))} === '1/1 checks'`);
        check('ui: a request of a collection shows the base URL it gets, and after a send its captured values, the secret one masked, and its checks', inherits && captured && passed, { inherits, captured, passed });
        await closeTab();

        // ---------- stopping: a slow send by its button, an endless stream by closing its tab ----------
        await wait(300);
        if (!(await js(`Boolean(${one('[data-testid=api-history-entry]')})`))) await click(`[...document.querySelectorAll('aside button')].find((b) => b.textContent.trim() === 'History')`);
        const slow = await run<ApiRequest>('api.request.create', { name: 'ui slow', url: '{{baseUrl}}/slow?ms=8000' }, ws.id);
        await click(rowOf('ui slow'));
        await click(button('Send'));
        await need(`Boolean(${id('api-stop')})`);
        // Clicked again when it came before the host had the send, which no hand is quick enough for.
        const stopped = await until(async () => {
          await js(`${id('api-stop')}?.click()`);
          await wait(300);
          return (await js(`Boolean(${button('Send')}) && ${textOf(one('[data-testid=api-history-entry]'))}.includes('STOP')`)) === true;
        });
        await closeTab();
        const openBefore = t.fixtures.sseOpenCount();
        const endless = await run<ApiRequest>('api.request.create', { name: 'ui stream', method: 'POST', url: `http://127.0.0.1:${ssePort}/echo`, body: { type: 'text', content: 'hello stream' } }, ws.id);
        await click(rowOf('ui stream'));
        await click(button('Send'));
        const streaming = await see(`Boolean(${id('api-stream-item')}) && ${textOf(id('api-stream-state'))} === 'Streaming'`);
        const opened = t.fixtures.sseOpenCount() - openBefore;
        await closeTab();
        const closed = await until(() => t.fixtures.sseOpenCount() === openBefore);
        check('ui: Stop cancels a send and the history marks it; a stream shows its events as they come, and closing its tab closes the connection', stopped && streaming && opened === 1 && closed, { stopped, streaming, opened, closed });

        // ---------- the tree: the row menu, and what an agent or a pull changes under it ----------
        await rightClick(rowOf('ui slow'));
        await click(one('[data-testid=api-menu-rename]'));
        await fill(one('div.fixed form input'), 'ui renamed');
        await click(one('div.fixed form button[type=submit]'));
        await rightClick(rowOf('ui renamed'));
        await click(one('[data-testid=api-menu-move]'));
        await click(one(`[data-testid=api-move-${made.id}]`));
        const moved = await until(async () => (await run<ApiRequest>('api.request.get', { id: slow.id }, ws.id)).collectionId === made.id);
        check('ui: the menu of a request renames it and moves it into a collection', moved);

        const byAgent = await asAgent('api.request.create', { name: 'ui by agent', url: '{{baseUrl}}/by-agent' });
        if (!byAgent.ok) throw new Error(byAgent.error.message);
        const added = byAgent.result as ApiRequest;
        const file = quiverFile('requests', `${added.id}.json`);
        await click(rowOf('ui by agent'));
        await need(`${url} === '{{baseUrl}}/by-agent'`);
        await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('/by-agent', '/changed-on-disk'));
        const followed = await see(`${url} === '{{baseUrl}}/changed-on-disk'`);
        // Moved while its tab has edits not saved: saving them keeps the edit and the new place.
        await click(id('api-section-settings'));
        await fill(id('api-option-timeout'), '120');
        const save = `[...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.title === 'Ctrl+S')`;
        const edited = await see(`${save}?.textContent.trim() === 'Save*'`);
        await run('api.request.move', { id: added.id, collectionId: made.id }, ws.id);
        await click(save);
        const stored = async () => run<ApiRequest>('api.request.get', { id: added.id }, ws.id);
        const saved = await until(async () => (await stored()).options?.timeoutMs === 120_000);
        const place = (await stored()).collectionId;
        check('ui: saving edits made before the request was moved elsewhere keeps the edits and the move', edited && saved && place === made.id, { edited, saved, place });
        await closeTab();
        await fs.rm(file);
        const gone = await see(`!${rowOf('ui by agent')}`);
        check('ui: a request an agent adds shows up, its open tab follows its file, and it goes when the file does', followed && gone, { followed, gone });

        // ---------- the other screens: import, GraphQL, the environment picker, collection settings, cookies, certificates, history ----------
        const pasted = JSON.stringify({ openapi: '3.0.0', info: { title: 'Pasted API' }, servers: [{ url: echoOrigin }], paths: { '/pasted': { get: { summary: 'Pasted op', parameters: [{ in: 'cookie', name: 'sid' }] } } } });
        await click(id('api-import-menu'));
        await click(one('[data-testid=api-import-paste]'));
        await fill(one('textarea'), pasted);
        const readAs = await see(`${textOf(`${one('select[aria-label="Format"]')}?.parentElement.querySelector('span')`)} === 'Reads as OpenAPI'`);
        await click(one('form button[type=submit]'));
        const reported = await see(`${textOf(one('[data-testid=dialog-message]'))}.includes('Cookie parameters')`);
        await click(one('[data-testid=dialog-ok]'));
        const openedImport = await see(`Boolean(${rowOf('Pasted op')}) && [...document.querySelectorAll('[data-testid=tab]')].some((t) => t.textContent.includes('Pasted API'))`);
        check('ui: a pasted OpenAPI document is recognised, imported and opened, with a report of what was left out', readAs && reported && openedImport, { readAs, reported, openedImport });
        await closeTab();

        await click(rowOf('smoke graphql'));
        await click(`[...document.querySelectorAll('[role=tab]')].find((b) => b.offsetParent !== null && b.textContent.startsWith('Body'))`);
        const query = await see(`${visible('[data-testid=graphql-query] .cm-content')}?.textContent.includes('hello(name: $name)') && /Schema: \\d+ types/.test(${textOf(id('graphql-schema-status'))})`);
        await shot('17-graphql-light');
        await click(button('Docs'));
        await click(`[...document.querySelectorAll('[data-testid=graphql-type]')].find((b) => b.textContent === 'User')`);
        const docs = await see(`['A person', 'Deprecated'].every((text) => ${textOf(one('[data-testid=graphql-type-detail]'))}.includes(text))`);
        check('ui: a GraphQL request shows its query and the cached schema, whose explorer describes a type', query && docs, { query, docs });
        await closeTab();
        await closeTab();

        const staging = await run<Environment>('api.environment.create', { name: 'smoke staging' }, ws.id);
        await click(id('env-picker'));
        await click(`[...document.querySelectorAll('[data-testid=env-picker-option]')].find((b) => b.textContent.trim() === 'smoke staging')`);
        const picked = await see(`${textOf(id('env-picker'))} === 'smoke staging'`);
        const active = await run<{ id: string | null }>('api.environment.active', {}, ws.id);
        check('ui: the picker in the status bar switches the active environment', picked && active.id === staging.id, { picked, active });
        await run('api.environment.setActive', { id: env.id }, ws.id);
        await run('api.environment.delete', { id: staging.id }, ws.id);

        await run('api.cookie.set', { url: `${echoOrigin}/`, cookie: 'uiCookie=u1; Path=/' }, ws.id);
        const cert = await run<{ id: string }>('api.certificate.save', { certificate: { hostPattern: '*.internal.test', pfxPath: path.join(smokeFiles, 'certs', 'client.p12'), passphrase: 'smoke-pass' } }, ws.id);
        const screens: Record<string, boolean> = {};
        await click(collectionOf('smoke ui', '[data-testid=api-collection-settings]'));
        screens.collection = await see(`${id('api-collection-name')}?.value === 'smoke ui' && ${id('api-auth-type')}?.value === 'bearer'`);
        await closeTab();
        await click(id('api-open-cookies'));
        screens.cookies = await see(`[...document.querySelectorAll('[data-testid=api-cookie-row]')].some((e) => e.offsetParent !== null && e.textContent.includes('uiCookie'))`);
        await closeTab();
        await click(id('api-open-certificates'));
        screens.certificates = await see(`${textOf(id('api-cert-row'))}.includes('client.p12')`);
        await closeTab();
        // With a filter typed, the sidebar always offers the whole history.
        await fill(id('api-filter'), 'things');
        await click(id('api-history-show-all'));
        screens.history = await see(`${textOf(id('api-history-row'))}.length > 0`);
        await fill(id('api-filter'), '');
        await closeTab();
        check('ui: the collection settings, the cookie jar, the certificates and the history open with what is in them', Object.values(screens).every(Boolean), screens);

        await run('api.certificate.delete', { id: cert.id }, ws.id);
        await run('api.cookie.clear', {}, ws.id);
        const imported = (await run<ApiCollection[]>('api.collection.list', {}, ws.id)).find((c) => c.name === 'Pasted API');
        for (const collection of [made, imported]) if (collection) await run('api.collection.delete', { id: collection.id }, ws.id);
        for (const request of [quick, endless]) if (request) await run('api.request.delete', { id: request.id }, ws.id);
        await restoreEnv();
      },
    };
  },
});
