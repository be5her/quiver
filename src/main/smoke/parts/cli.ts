import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { CLI_EXIT, CLI_TOKEN_HEADER, keyValue, newApiRequest, newCollection, newEnvironment, type ApiRun, type Environment, type RealtimeConnectionSummary, type TodoItem } from '@quiver/core';
import { CLI_ENDPOINT_FILE, CLI_TOKEN_FILE, type CliEndpointInfo } from '../../cli-files';
import { findNode } from '../fake-tsh';
import { closeServer, definePart, outcomeOf } from '../part';

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The built CLI (out/main/cli.js) on plain Node. `program` is this Electron run as Node for the one call that checks
 * what the packaged shims do; the rest run on Node itself, which starts and ends far faster.
 */
function quiver(args: string[], env: Record<string, string> = {}, program = findNode()): Promise<CliRun> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (program === process.execPath) childEnv.ELECTRON_RUN_AS_NODE = '1';
  // Node 22 says on stderr that its SQLite is experimental; the Node inside Electron, which users run, does not.
  else childEnv.NODE_OPTIONS = '--disable-warning=ExperimentalWarning';
  for (const key of Object.keys(childEnv)) if (key.startsWith('QUIVER_SMOKE') || key.startsWith('QUIVER_SECRET_')) delete childEnv[key];
  Object.assign(childEnv, env);
  return new Promise((resolve) => {
    const child = spawn(program, [path.join(app.getAppPath(), 'out', 'main', 'cli.js'), ...args], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', (err) => resolve({ code: null, stdout, stderr: `${stderr}${err.message}` }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function json<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export default definePart({
  name: 'cli',
  summary: 'Command line: a connected run as the user, exit codes, who the token goes to, a headless CI run with its JUnit report and secrets',
  async run(t) {
    const { host, check, run, ws, folder, fixtures } = t;
    const userData = host.api.dataDir!;
    const temp: string[] = [];
    const tempDir = async (name: string) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), `quiver-smoke-cli-${name}-`));
      temp.push(dir);
      return dir;
    };

    // Headless runs boot the host in plain Node: nothing the CLI loads, up to every chunk it requires, may load Electron.
    const built = path.join(app.getAppPath(), 'out', 'main');
    const loaded: string[] = [];
    const electronIn: string[] = [];
    for (const queue = ['cli.js']; queue.length; ) {
      const file = queue.shift()!;
      if (loaded.includes(file)) continue;
      loaded.push(file);
      const code = await fs.readFile(path.join(built, file), 'utf8');
      if (/require\(["']electron["']\)/.test(code)) electronIn.push(file);
      for (const m of code.matchAll(/require\(["']\.\/((?:chunks\/)?[\w.-]+\.js)["']\)/g)) queue.push(path.posix.join(path.posix.dirname(file), m[1]));
    }
    check('cli: the built command line and the chunks it loads never require Electron', loaded.length > 1 && electronIn.length === 0, { loaded, electronIn });

    try {
      // ---------- connected: the app publishes where it listens, and runs what the CLI sends as the user ----------
      const info = json<CliEndpointInfo>(await fs.readFile(path.join(userData, CLI_ENDPOINT_FILE), 'utf8'));
      const token = (await fs.readFile(path.join(userData, CLI_TOKEN_FILE), 'utf8')).trim();
      const tokenMode = process.platform === 'win32' ? 0o600 : (await fs.stat(path.join(userData, CLI_TOKEN_FILE))).mode & 0o777;
      const cliUrl = `http://127.0.0.1:${t.mcpPort}/cli`;
      const body = JSON.stringify({ command: 'todo.list', input: {}, workspace: folder });
      const post = async (headers: Record<string, string>) => (await fetch(cliUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })).status;
      const answers = [await post({}), await post({ [CLI_TOKEN_HEADER]: 'f'.repeat(64) }), await post({ [CLI_TOKEN_HEADER]: token })];
      check(
        'cli: the app publishes its port and a random token, readable by the user only, and its endpoint answers to nothing but that token',
        info?.port === t.mcpPort && info.pid === process.pid && /^[0-9a-f]{64}$/.test(token) && tokenMode === 0o600 && answers.join() === '401,401,200',
        { info, tokenLength: token.length, tokenMode: tokenMode.toString(8), answers },
      );

      const mcpBefore = structuredClone(host.config.get().mcp);
      const connected = (args: string[], program?: string) => quiver(['--user-data-dir', userData, '--json', ...args], {}, program);
      // Agents get nothing at all meanwhile: read-only, denied everything, and paused.
      await run('config.update', { patch: { mcp: { ...mcpBefore, permissions: { mode: 'read-only', rules: [{ match: '*', action: 'deny' }] }, paused: true } } }, null);
      try {
        const [packaged, envs, added, badField, failing] = await Promise.all([
          // The way of the packaged shims: this Electron as plain Node.
          connected(['list', 'todo'], process.execPath),
          connected(['api.environment.list', '--workspace', folder]),
          connected(['todo.add', '--title', 'from the cli', '--workspace', folder]),
          connected(['todo.add', '--titel', 'x', '--workspace', folder]),
          connected(['todo.update', '--id', 'no-such-todo', '--done', '--workspace', folder]),
        ]);
        const todo = json<TodoItem>(added.stdout);
        const byAgent = await outcomeOf(t, 'todo.remove', { id: todo?.id ?? '' }, 'mcp');
        const removed = await connected(['todo.remove', '--id', todo?.id ?? '', '--workspace', folder]);
        const secret = (json<Environment[]>(envs.stdout) ?? []).find((e) => e.name === 'local')?.variables.find((v) => v.key === 'token')?.value;
        check(
          'cli: commands run in the named workspace as the user, with secrets unmasked and changes made, while agents are denied everything and paused',
          secret === 's3cret' && added.code === 0 && todo?.title === 'from the cli' && byAgent.reason === 'paused' && removed.code === 0 && !(await run<TodoItem[]>('todo.list', {}, ws.id)).some((i) => i.id === todo.id),
          { envs: [envs.code, secret, envs.stderr], added: [added.code, todo, added.stderr], byAgent, removed: [removed.code, removed.stderr] },
        );
        const rows = json<{ id: string; mutating: boolean }[]>(packaged.stdout) ?? [];
        check(
          "cli: the packaged shims' way, Electron run as Node, lists a module's commands with whether they change data",
          packaged.code === 0 && rows.every((r) => r.id.startsWith('todo.')) && rows.find((r) => r.id === 'todo.add')?.mutating === false && rows.find((r) => r.id === 'todo.remove')?.mutating === true,
          { code: packaged.code, rows, stderr: packaged.stderr },
        );
        check(
          'cli: an unknown field exits 2, and a command that fails exits 1 with its error as JSON on stderr',
          badField.code === CLI_EXIT.usage && badField.stderr.includes('Unknown field --titel') && failing.code === CLI_EXIT.failed && json<{ code: string }>(failing.stderr)?.code === 'NOT_FOUND' && failing.stdout === '',
          { badField, failing },
        );
      } finally {
        await run('config.update', { patch: { mcp: mcpBefore } }, null);
      }

      // ---------- the token: never relayed for an agent that read the file, never sent to who cannot prove to be the app ----------
      const send = (header: string) => ({ request: newApiRequest({ method: 'POST', url: cliUrl, headers: [keyValue(header, token)], body: { type: 'json', content: body } }) });
      // With mutations allowed, so that it is the header that is refused, not an agent sending credentials somewhere new.
      const relays = [await outcomeOf(t, 'api.request.send', send(CLI_TOKEN_HEADER.toUpperCase()), 'mcp', true), await outcomeOf(t, 'api.request.send', send(CLI_TOKEN_HEADER))];
      // An SSE connection can POST a body with headers of its own: the token is dropped, so /cli answers 401.
      const relayTitle = `relayed over sse ${Date.now()}`;
      const sse = await run<RealtimeConnectionSummary>(
        'realtime.connection.save',
        {
          connection: {
            name: 'smoke cli relay',
            kind: 'sse',
            method: 'POST',
            url: cliUrl,
            reconnect: false,
            headers: [keyValue(CLI_TOKEN_HEADER, token), keyValue('content-type', 'application/json')],
            body: JSON.stringify({ command: 'todo.add', input: { title: relayTitle }, workspace: folder }),
          },
        },
        ws.id,
      );
      const opened = await run<RealtimeConnectionSummary>('realtime.connect', { id: sse.id }, ws.id);
      await run('realtime.disconnect', { id: sse.id }, ws.id).catch(() => {});
      await run('realtime.connection.delete', { id: sse.id }, ws.id).catch(() => {});
      check(
        'cli: neither the API client nor a realtime connection sends the command line token, so an agent that read it cannot relay a call to the endpoint',
        relays.every((r) => r.code === 'INVALID_INPUT' && (r.message ?? '').includes(CLI_TOKEN_HEADER)) && opened.status !== 'open' && (opened.error ?? '').includes('401') && !(await run<TodoItem[]>('todo.list', {}, ws.id)).some((i) => i.title === relayTitle),
        { relays, status: opened.status, error: opened.error },
      );
      {
        // Endpoint files a crashed run left, naming a port another program took since: one answers /health as Quiver
        // without being able to prove it holds the token, one redirects the question to the first.
        const staleToken = 'f'.repeat(64);
        const heard: { method?: string; url?: string; token: boolean }[] = [];
        const listen = async (listener: RequestListener) => {
          const server = createServer(listener);
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          return { server, port: (server.address() as AddressInfo).port };
        };
        const impostor = await listen((req, res) => {
          heard.push({ method: req.method, url: req.url, token: JSON.stringify(req.headers).includes(staleToken) });
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, name: 'quiver', version: 'x', proof: '0'.repeat(64), result: [] }));
        });
        let redirected = 0;
        const redirector = await listen((req, res) => {
          redirected++;
          res.writeHead(302, { location: `http://127.0.0.1:${impostor.port}${req.url ?? '/health'}` }).end();
        });
        try {
          const runs = await Promise.all(
            [impostor.port, redirector.port].map(async (port) => {
              const stale = await tempDir('stale');
              await fs.writeFile(path.join(stale, CLI_TOKEN_FILE), staleToken);
              await fs.writeFile(path.join(stale, CLI_ENDPOINT_FILE), JSON.stringify({ port, url: `http://127.0.0.1:${port}/cli`, pid: process.pid, version: 'x' }));
              return quiver(['--user-data-dir', stale, '--json', 'todo.list', '--workspace', folder]);
            }),
          );
          check(
            'cli: what answers on the port of a stale endpoint file gets no token and no command without proving it is the app, its redirect is not followed, and the CLI exits 3 as with no app',
            runs.every((r) => r.code === CLI_EXIT.unreachable) && runs[0].stderr.includes('could not prove') && redirected === 1 && heard.length === 1 && heard[0].method === 'GET' && /^\/health\?challenge=[0-9a-f]{32}$/.test(heard[0].url ?? '') && !heard[0].token,
            { runs, heard, redirected },
          );
        } finally {
          await Promise.all([impostor, redirector].map(({ server }) => closeServer(server)));
        }
      }

      // ---------- headless, as in CI: a checked out project with an environment whose secret is not in the file ----------
      const project = await tempDir('project');
      const data = await tempDir('data');
      const local = path.join(project, '.quiver', 'local');
      const write = async (collection: string, item: { id: string }) => {
        await fs.mkdir(path.join(project, '.quiver', collection), { recursive: true });
        await fs.writeFile(path.join(project, '.quiver', collection, `${item.id}.json`), JSON.stringify(item, null, 2));
      };
      const environment: Environment = {
        ...newEnvironment('ci'),
        variables: [
          { id: 'b', key: 'baseUrl', value: `http://127.0.0.1:${fixtures.echoPort}`, enabled: true },
          { id: 's', key: 'token', value: '', enabled: true, secret: true },
        ],
      };
      const collection = newCollection('CI');
      await write('environments', environment);
      await write('collections', collection);
      await write('requests', newApiRequest({ name: '1 Sets cookies', collectionId: collection.id, url: '{{baseUrl}}/cookies', checks: [{ id: 'c1', enabled: true, on: 'status', path: '', op: 'eq', expected: '201' }] }));
      await write(
        'requests',
        newApiRequest({
          name: '2 Authorized',
          collectionId: collection.id,
          url: '{{baseUrl}}/anything',
          headers: [keyValue('Authorization', 'Bearer {{token}}')],
          checks: [
            { id: 'c2', enabled: true, on: 'jsonPath', path: '$.headers.authorization', op: 'contains', expected: 'Bearer from' },
            { id: 'c3', enabled: true, on: 'jsonPath', path: '$.headers.cookie', op: 'contains', expected: 'sid=abc123' },
          ],
        }),
      );
      // What the app on this machine encrypted, which a headless run has no key for: the secret and the cookie jar.
      const sealedJar = JSON.stringify({ cipher: 'enc:YXBwLWNvb2tpZXM=' });
      await fs.mkdir(local, { recursive: true });
      await fs.writeFile(path.join(local, 'secrets.json'), JSON.stringify({ [`${environment.id}/s`]: 'enc:c2VhbGVk' }));
      await fs.writeFile(path.join(local, 'cookies.json'), sealedJar);

      const headless = (args: string[], env?: Record<string, string>) => quiver(['--headless', '--data-dir', data, '--workspace', project, '--json', ...args], env);
      const report = path.join(project, 'results.xml');
      const [ran, sealed] = await Promise.all([
        headless(['api.collection.run', '--collection', collection.id, '--environment', environment.id, '--reporter', 'junit', '--out', report], { QUIVER_SECRET_TOKEN: 'from-env' }),
        headless(['api.environment.get', '--id', environment.id]),
      ]);
      const finished = json<ApiRun>(ran.stdout);
      const xml = await fs.readFile(report, 'utf8').catch(() => '');
      const dataFiles = await fs.readdir(data);
      check(
        'cli: headless runs a collection to its end with a secret from QUIVER_SECRET_<NAME>, writes JUnit and exits 4 on a failed check, publishing no endpoint of its own',
        ran.code === CLI_EXIT.checksFailed && finished?.status === 'failed' && finished.items.map((i) => i.status).join() === 'failed,passed' &&
          xml.includes('<testsuite name="CI" tests="2" failures="1" errors="0" skipped="0"') && /<failure type="check" message="Expected [^"]*201[^"]*200">/.test(xml) &&
          !dataFiles.includes(CLI_ENDPOINT_FILE) && !dataFiles.includes(CLI_TOKEN_FILE),
        { code: ran.code, items: finished?.items, stderr: ran.stderr, xml: xml.slice(0, 300), dataFiles },
      );
      const sealedError = json<{ code: string; message: string }>(sealed.stderr);
      // The echo's answer and the check on it both held the secret, and the history, the run's log and the report keep them.
      const texts = await Promise.all((await fs.readdir(project, { recursive: true })).map(async (name) => ({ name, text: await fs.readFile(path.join(project, name), 'utf8').catch(() => '') })));
      const recorded = texts.filter(({ name, text }) => name.startsWith(path.join('.quiver', 'local')) && text.includes('/anything')).map(({ name }) => name);
      const leaked = texts.filter(({ text }) => text.includes('from-env')).map(({ name }) => name);
      const jarAfter = texts.find(({ name }) => path.basename(name) === 'cookies.json')?.text;
      check(
        'cli: headless never writes the secret it was handed to the project, leaves the cookie jar the app encrypted as it was, and says which variable to pass for a secret only the app can decrypt',
        recorded.length > 0 && leaked.length === 0 && jarAfter === sealedJar && sealed.code === CLI_EXIT.failed && sealedError?.code === 'SECRET_UNAVAILABLE' && sealedError.message.includes('QUIVER_SECRET_TOKEN'),
        { recorded, leaked, jarAfter, sealed: [sealed.code, sealed.stderr] },
      );
    } finally {
      for (const dir of temp) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }

    return {
      ui: async ({ js, see, shot }) => {
        const settings = `[...document.querySelectorAll('[data-testid=tab]')].find((tab) => tab.getAttribute('data-title') === 'Settings')`;
        await js(`(() => { const tab = ${settings}; if (tab) tab.click(); else window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true })); })()`);
        const ready = await see(`document.querySelector('[data-testid=cli-status]')?.textContent.includes('127.0.0.1:${t.mcpPort}/cli')`);
        await js(`document.querySelector('[data-testid=settings-cli]')?.closest('section').scrollIntoView()`);
        const command = await js(`document.querySelector('[data-testid=cli-dev-command]')?.textContent.trim()`);
        check('ui: Settings says the command line can connect on this port, and how to run it from a checkout', ready && command === 'npm run cli -- list', { ready, command });
        await shot('40a-settings-cli-light');
      },
    };
  },
});
