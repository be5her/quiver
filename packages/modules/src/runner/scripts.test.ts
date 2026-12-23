import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QuiverError, REDACTED, RunnerScriptSchema, scriptRef, type CommandContext, type HostApi, type RunnerOutputChunk, type RunnerProcInfo, type RunnerScript, type RunnerScriptUnconfirmed, type WorkspaceApi } from '@quiver/core';
import { AutoRunApprovals } from '@quiver/core/node';
import { secretVariables } from './agent-secrets';
import { procCommands } from './commands-proc';
import { scriptCommands } from './commands-scripts';
import { onWorkspaceClose } from './supervisor';

// Which scripts run, who may confirm one, and what an agent's save and reads do. The scripts here run with this node.

const M = REDACTED;
let folder: string;
let items: Map<string, unknown>;
let docs: Map<string, unknown>;
let ws: WorkspaceApi;
let host: HostApi;

/** Reads and writes take a moment, as files do, so calls that overlap really do. */
const pause = () => new Promise((r) => setTimeout(r, 2));

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'quiver-scripts-'));
  items = new Map();
  docs = new Map();
  const store = {
    get: async (collection: string, id: string) => (await pause(), structuredClone(items.get(`${collection}/${id}`))),
    list: async (collection: string) => [...items].filter(([key]) => key.startsWith(`${collection}/`)).map(([, item]) => structuredClone(item)),
    put: async (collection: string, item: { id: string }) => (await pause(), items.set(`${collection}/${item.id}`, structuredClone(item)), item),
    remove: async (collection: string, id: string) => items.delete(`${collection}/${id}`),
    readLocal: async (name: string, fallback: unknown) => structuredClone(docs.get(name) ?? fallback),
    writeLocal: async (name: string, value: unknown) => void docs.set(name, structuredClone(value)),
  };
  ws = { id: `ws-${path.basename(folder)}`, name: 'ws', path: folder, store, getState: () => undefined, setState: () => undefined } as unknown as WorkspaceApi;
  host = {
    autoRun: new AutoRunApprovals(null),
    emit: () => undefined,
    config: { get: () => ({ globalVariables: [] }) },
    secrets: { available: true, encrypt: (plain: string) => `enc:${plain}`, decrypt: (text: string) => text.slice(4) },
  } as unknown as HostApi;
});
afterEach(async () => {
  await onWorkspaceClose(ws);
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const context = (caller: CommandContext['caller']): CommandContext => ({ caller, workspace: ws, host });
/** A call as the registry makes it, without its permissions. */
async function call<T>(id: string, input: unknown, caller: CommandContext['caller'] = 'ui'): Promise<T> {
  const command = [...scriptCommands, ...procCommands].find((c) => c.id === `runner.${id}`)!;
  const parsed = command.input.parse(input) as never;
  const ctx = context(caller);
  if (caller === 'mcp') await command.beforeApproval?.(parsed, ctx);
  const result = await command.handler(parsed, ctx);
  return (caller === 'mcp' && command.redact ? await command.redact(result as never, parsed, ctx) : result) as T;
}
const failure = (job: Promise<unknown>) => job.then(() => null, (err: QuiverError) => err);
const reasonOf = (err: QuiverError | null) => (err?.details as { reason?: string } | undefined)?.reason;

const script = (over: Partial<RunnerScript> = {}): RunnerScript =>
  RunnerScriptSchema.parse({ id: 'pulled', name: 'pulled', language: 'custom', interpreter: [process.execPath], extension: 'cjs', code: "console.log('ran');\n", ...over });
/** As a pull leaves it: on disk, and not saved through Quiver. */
const pull = (s: RunnerScript) => items.set(`runner-scripts/${s.id}`, structuredClone(s));
const stored = (id = 'pulled') => items.get(`runner-scripts/${id}`) as RunnerScript;
const save = (draft: Partial<RunnerScript>, caller: CommandContext['caller'] = 'ui') => call<RunnerScript>('script.save', { script: draft }, caller);
const start = (caller: CommandContext['caller'] = 'ui', confirm?: string, id = 'pulled') => call<RunnerProcInfo>('proc.start', { taskId: scriptRef(id), confirm }, caller);
const running = async () => (await call<RunnerProcInfo[]>('proc.list', {})).length;
const ended = (id = 'pulled') => call('proc.wait', { taskId: scriptRef(id), pattern: 'never printed', timeoutMs: 15_000 });
const output = async (caller: CommandContext['caller'], id = 'pulled') => (await call<RunnerOutputChunk>('proc.output', { taskId: scriptRef(id), after: 0, limit: 100 }, caller)).lines.map((l) => l.text).join('\n');

describe('a script nobody saved here', () => {
  it('is shown to the user and runs once they confirm exactly that', async () => {
    pull(script());
    const asked = await failure(start());
    const details = asked?.details as RunnerScriptUnconfirmed;
    expect(details).toEqual({ reason: 'script-unconfirmed', digest: expect.any(String), script: script() });
    expect(await running()).toBe(0);
    // It changed while they read it.
    pull(script({ code: "console.log('other');\n" }));
    const again = await failure(start('ui', details.digest));
    expect(reasonOf(again)).toBe('script-unconfirmed');
    expect((again?.details as RunnerScriptUnconfirmed).script.code).toContain('other');
    expect(await running()).toBe(0);
    pull(script());
    await start('ui', details.digest);
    await ended();
    expect(await output('ui')).toContain('ran');
    // From then on it just runs, for an agent too, until something changes it.
    await start('mcp');
    await ended();
    for (const change of [{ code: 'x' }, { args: ['x'] }, { interpreter: ['x'] }, { cwd: 'x' }, { envProfile: 'x' }, { extension: 'js' }, { language: 'python' as const }]) {
      pull(script(change));
      expect(reasonOf(await failure(start())), JSON.stringify(change)).toBe('script-unconfirmed');
    }
    // A name decides nothing about what runs.
    pull(script({ name: 'renamed by a pull' }));
    await start();
  }, 30_000);

  it('is refused to agents, who cannot confirm it, and to the command line until it passes the digest', async () => {
    pull(script());
    const agent = await failure(start('mcp'));
    expect(agent?.code).toBe('MUTATION_BLOCKED');
    expect(agent?.message).toMatch(/Only the user can confirm/);
    expect(agent?.details).toEqual({ reason: 'script-unconfirmed' });
    const cli = await failure(start('cli'));
    const { digest } = cli?.details as RunnerScriptUnconfirmed;
    expect(cli?.message).toContain(digest);
    expect((await failure(start('mcp', digest)))?.message).toMatch(/leave confirm out/);
    expect(reasonOf(await failure(start('mcp')))).toBe('script-unconfirmed');
    await start('cli', digest);
    await ended();
    expect(await output('ui')).toContain('ran');
  }, 30_000);

  it('does not stop what runs when a restart is refused', async () => {
    await save({ ...script({ code: 'setInterval(() => {}, 1000);\n' }), id: undefined });
    const id = [...items.keys()][0].split('/')[1];
    const first = await start('ui', undefined, id);
    pull({ ...stored(id), code: 'process.exit(3);\n' });
    // Starting gives back the run there is; only a new one needs confirming.
    expect((await start('mcp', undefined, id)).runId).toBe(first.runId);
    for (const caller of ['ui', 'mcp'] as const) expect(reasonOf(await failure(call('proc.restart', { taskId: scriptRef(id) }, caller)))).toBe('script-unconfirmed');
    const [now] = await call<RunnerProcInfo[]>('proc.list', {});
    expect(now).toMatchObject({ runId: first.runId, state: 'running' });
  }, 30_000);

  it('is not confirmed by a save, an agent’s of masked code or one from a shipped draft included, until it was shown', async () => {
    pull(script());
    await save({ id: 'pulled', name: 'renamed' });
    expect(reasonOf(await failure(start()))).toBe('script-unconfirmed');
    await save({ id: 'pulled', args: ['x'] }, 'mcp');
    expect(reasonOf(await failure(start()))).toBe('script-unconfirmed');
    await save({ ...stored(), code: "console.log('from a draft');\n" });
    const details = (await failure(start()))?.details as RunnerScriptUnconfirmed;
    expect(details).toMatchObject({ reason: 'script-unconfirmed', script: { code: expect.stringContaining('from a draft') } });
    // What an agent read masked goes back whole, and still has to be shown.
    pull(script({ code: '// https://h/?token=abcdefgh;./evil.sh\n' }));
    const { code } = await call<RunnerScript>('script.get', { id: 'pulled' }, 'mcp');
    await save({ ...stored(), code }, 'mcp');
    expect(stored().code).toContain('evil.sh');
    expect(reasonOf(await failure(start('mcp')))).toBe('script-unconfirmed');
    pull(script());
    await start('ui', ((await failure(start()))?.details as RunnerScriptUnconfirmed).digest);
    await ended();
    // Known now, so a save keeps it known.
    await save({ id: 'pulled', args: ['y'] }, 'mcp');
    await start('mcp');
  }, 30_000);

  it('is asked about again once it was deleted', async () => {
    const { id } = await save({ ...script(), id: undefined });
    const before = stored(id);
    await call('script.delete', { id });
    pull(before);
    expect(reasonOf(await failure(start('ui', undefined, id)))).toBe('script-unconfirmed');
  });

  it('starts for the caller who confirmed it, also while another’s start is being refused', async () => {
    pull(script());
    const digest = ((await failure(start()))?.details as RunnerScriptUnconfirmed).digest;
    const [refused, confirmed] = await Promise.all([failure(start()), start('ui', digest)]);
    expect(reasonOf(refused)).toBe('script-unconfirmed');
    expect(confirmed.runId).toBeTruthy();
  });
});

describe('an agent saving a script', () => {
  const secret = "const db = 'postgres://u:pg-pass-1@db/app';\n";

  it('never writes a mask in place of the credential it was shown', async () => {
    pull(script({ code: secret }));
    const shown = await call<RunnerScript>('script.get', { id: 'pulled' }, 'mcp');
    expect(shown.code).toBe(`const db = 'postgres://u:${M}@db/app';\n`);
    const refused = await failure(save({ id: 'pulled', code: `${shown.code}more();\n` }, 'mcp'));
    expect(refused?.message).toMatch(/code holds the mask/);
    expect(stored().code).toBe(secret);
    expect((await save({ ...shown, args: ['x'] }, 'mcp')).code).toBe(shown.code);
    expect(stored()).toMatchObject({ code: secret, args: ['x'] });
  });

  it('sends back only what changed, and overlapping saves each keep the other’s', async () => {
    pull(script({ code: secret }));
    const shown = await call<RunnerScript>('script.get', { id: 'pulled' }, 'mcp');
    await Promise.all([save({ id: 'pulled', code: 'one();\n' }), save({ id: 'pulled', name: 'renamed' }, 'mcp'), save({ id: 'pulled', args: ['a'] }, 'mcp')]);
    expect(stored()).toMatchObject({ code: 'one();\n', name: 'renamed', args: ['a'] });
    // The code it read is no longer what is saved, so its masks stand for nothing.
    expect((await failure(save({ ...shown }, 'mcp')))?.message).toMatch(/holds the mask/);
    expect(stored().code).toBe('one();\n');
  });
});

describe('what an approval shows', () => {
  const about = (id: string, taskId: string) => {
    const command = procCommands.find((c) => c.id === id) as (typeof procCommands)[number] & { about: (input: unknown, ctx: CommandContext) => Promise<unknown> };
    return command.about({ taskId }, context('mcp'));
  };

  it('is the script with its code, or the task with its command, and never their credentials', async () => {
    pull(script({ args: ['two words'], code: "get('https://h/?token=abc-123');\nrun();\n" }));
    expect(await about('runner.proc.start', 'script:pulled')).toEqual({
      title: 'Script "pulled"',
      facts: expect.arrayContaining([{ label: 'Language', value: 'Custom' }, { label: 'Arguments', value: '"two words"' }]),
      code: `get('https://h/?token=${M}');\nrun();\n`,
    });
    expect(await about('runner.proc.stop', 'script:pulled')).not.toHaveProperty('code');
    items.set('runner/t', { id: 't', name: 'dev', command: 'npm run dev', env: [{ id: '1', key: 'API_TOKEN', value: 'abc-123', enabled: true }, { id: '2', key: 'PORT', value: '1', enabled: true }] });
    const task = JSON.stringify(await about('runner.proc.start', 't').catch(String));
    expect(task).toContain('npm run dev');
    expect(task).toContain(`API_TOKEN=${M}\\nPORT=1`);
  });

  it('tells tasks and scripts apart as actions', () => {
    for (const id of ['start', 'stop', 'restart', 'input']) {
      const { actions } = procCommands.find((c) => c.id === `runner.proc.${id}`)!;
      expect([actions?.of({ taskId: 'abc' } as never), actions?.of({ taskId: 'script:abc' } as never)]).toEqual(['task', 'script']);
    }
  });
});

describe('what an agent reads of the output', () => {
  it('has the secrets of the env profile and of the secret sets masked, and the rest as printed', async () => {
    await writeFile(path.join(folder, '.env.prof'), 'SENTRY_DSN=whsec-55667788\nSESSION=abcdef-778899\nNODE_ENV=production\n');
    const { secretsCommands } = await import('../env/secrets-commands');
    const sets = async (id: string, input: unknown) => {
      const command = secretsCommands.find((c) => c.id === `env.secrets.${id}`)!;
      return (await command.handler(command.input.parse(input) as never, context('ui'))) as { id: string };
    };
    const set = await sets('create', { name: 'Production' });
    await sets('set', { id: set.id, entries: [{ key: 'API_TOKEN', secretValue: 'set-1234' }, { key: 'LICENCE', secretValue: 'long-enough-to-be-one' }, { key: 'MODE', secretValue: 'verbose' }] });
    const { id } = await save({
      ...script(),
      id: undefined,
      envProfile: 'prof',
      code: "console.log([process.env.SENTRY_DSN, process.env.NODE_ENV, 'set-1234', 'long-enough-to-be-one', 'verbose'].join(' '));\n",
    });
    await start('ui', undefined, id);
    await ended(id);
    expect(await output('ui', id)).toContain('whsec-55667788 production set-1234 long-enough-to-be-one verbose');
    expect(await output('mcp', id)).toContain(`${M} production ${M} ${M} verbose`);
  }, 30_000);

  it('goes by the names and values env.file.read masks, without plain words', () => {
    expect(secretVariables({ DB_PASSWORD: 'root', SENTRY_DSN: 'sk-1', NODE_ENV: 'production', PORT: '3000', EMPTY_TOKEN: '' })).toEqual(['root', 'sk-1']);
    expect(secretVariables({ PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nabcdefghijklmnopqrstuvwxyz\n-----END PRIVATE KEY-----\n' })).toContain('abcdefghijklmnopqrstuvwxyz');
  });
});
