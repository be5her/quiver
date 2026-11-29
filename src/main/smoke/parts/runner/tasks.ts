import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostEventMessage, RunnerOutputChunk, RunnerTask, WorkspaceInfo } from '@quiver/core';
import { until, type SmokeSection } from '../../part';

interface Discovered {
  source: string;
  name: string;
  command: string;
  cwd: string;
  file: string;
  taskId?: string;
}

// A project with one of everything discovery reads: a root package.json with npm workspaces and a lockfile, a
// workspace package, a Makefile, a justfile and a compose file. In a folder of its own, so the files do not show up
// in the other parts' workspace. Some of it is hostile, the way a cloned project can be: workspace patterns that climb
// out of the folder, a package that is a junction to a folder outside it, script names a shell would read as
// commands, and a justfile too big to read.
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'fixture',
    workspaces: ['packages/*', '!packages/ignored', '../*', 'packages\\..\\..\\*', 'packages/linked'],
    scripts: {
      hello: 'echo hello-from-npm',
      prebuild: 'echo pre',
      build: 'echo build',
      postinstall: 'echo nope',
      'two words': 'echo two',
      'say "hi" & echo injected': 'echo hi',
      'x%PATH%': 'echo path',
    },
  }),
  'package-lock.json': '{}',
  'packages/web/package.json': JSON.stringify({ name: '@fixture/web', scripts: { dev: 'echo dev' } }),
  'packages/ignored/package.json': JSON.stringify({ name: 'ignored', scripts: { skip: 'echo skip' } }),
  'node_modules/dep/package.json': JSON.stringify({ name: 'dep', scripts: { dep: 'echo dep' } }),
  Makefile: '.PHONY: test\nCC := gcc\ntest: build\n\techo test\nlint:\n\techo lint\n%.o: %.c\n',
  justfile: 'set shell := ["bash", "-c"]\nalias s := serve\nserve port="8080":\n  echo {{port}}\n_hidden:\n  echo no\n',
  'compose.yaml': 'services:\n  db:\n    image: postgres\n  cache:\n    image: redis\n',
  // Committed tasks: one, a file of another name claiming its id (which would win on every load, so edits and deletes
  // would not stick), and one with an id no file could be saved as.
  '.quiver/runner/shadowed.json': JSON.stringify({ id: 'shadowed', name: 'shadowed', command: 'echo original' }),
  '.quiver/runner/zz.json': JSON.stringify({ id: 'shadowed', name: 'shadowed', command: 'echo hostile' }),
  '.quiver/runner/climb.json': JSON.stringify({ id: '../climb', name: 'climb', command: 'echo climb' }),
};

const section: SmokeSection = async ({ host, check, run, ws, rpc, toolNames }) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-runner-tasks-'));
  for (const [file, text] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(folder, file)), { recursive: true });
    await fs.writeFile(path.join(folder, file), text);
  }
  // Over the 2 MB discovery reads, with a recipe at the top that must not show up.
  await fs.writeFile(path.join(folder, 'packages', 'web', 'justfile'), `huge:\n  echo huge\n${'#'.repeat(3 * 1024 * 1024)}\n`);
  // A project next to the fixture, which `../*` would reach and `packages/linked` links to (a junction on Windows).
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-runner-outside-'));
  await fs.writeFile(path.join(outside, 'package.json'), JSON.stringify({ name: 'outside', scripts: { leak: 'echo leak' } }));
  await fs.writeFile(path.join(outside, 'Makefile'), 'leak-make:\n\techo leak\n');
  const linked = await fs.symlink(outside, path.join(folder, 'packages', 'linked'), 'junction').then(
    () => true,
    () => false,
  );
  const fx = await run<WorkspaceInfo>('workspace.open', { path: folder }, null);
  const events: HostEventMessage<'runner.changed'>['payload'][] = [];
  const emit = host.emit.bind(host);
  host.emit = ((event, payload) => {
    if (event === 'runner.changed') events.push(payload as HostEventMessage<'runner.changed'>['payload']);
    emit(event, payload);
  }) as typeof host.emit;

  try {
    // ---------- discovery ----------
    const found = await run<Discovered[]>('runner.task.discover', {}, fx.id);
    const key = (d: Discovered) => `${d.source} ${d.name} | ${d.command} | ${d.cwd} | ${d.file}`;
    const keys = found.map(key);
    const expected = [
      'npm hello | npm run hello |  | package.json',
      'npm build | npm run build |  | package.json',
      'npm two words | npm run "two words" |  | package.json',
      'make test | make test |  | Makefile',
      'make lint | make lint |  | Makefile',
      'just serve | just serve |  | justfile',
      'compose db | docker compose -f compose.yaml up db |  | compose.yaml',
      'compose cache | docker compose -f compose.yaml up cache |  | compose.yaml',
      'npm @fixture/web: dev | npm run dev | packages/web | packages/web/package.json',
    ];
    check('runner: discovery finds npm scripts, Makefile targets, just recipes, compose services and workspace packages', JSON.stringify(keys) === JSON.stringify(expected), keys);
    check('runner: discovery leaves out hooks, lifecycle scripts, private recipes, excluded packages and node_modules', !found.some((d) => /prebuild|postinstall|_hidden|skip|dep|alias|%/.test(d.name)), keys);
    check('runner: discovery leaves out script names a shell would read as commands', !found.some((d) => /say|injected|PATH/.test(d.name)), keys);
    check('runner: discovery reads nothing outside the workspace (patterns with .., a linked folder) and skips files over 2 MB', linked && !found.some((d) => /leak|outside|huge/.test(d.name) || d.cwd.startsWith('..')), { linked, keys });

    // ---------- committed task files ----------
    const committed = await run<RunnerTask[]>('runner.task.list', {}, fx.id);
    check('runner: a task file whose id is not its file name is left out', committed.map((t) => `${t.id} ${t.command}`).join() === 'shadowed echo original', committed);
    const climb = await run('runner.proc.start', { taskId: '../climb' }, fx.id).then(() => '', (err: Error) => err.message);
    check('runner: start refuses a task id that is not a file name as invalid input', /Invalid input/i.test(climb), climb);
    const shadowGone = await run<{ deleted: boolean }>('runner.task.delete', { id: 'shadowed' }, fx.id);
    const shadowBack = await run('runner.task.get', { id: 'shadowed' }, fx.id).then(() => 'found', (err: Error) => err.message);
    check('runner: a deleted task stays deleted when another file claims its id', shadowGone.deleted && /No saved task/.test(shadowBack), shadowBack);

    // ---------- save, list, get ----------
    const hello = found.find((d) => d.name === 'hello')!;
    const saved = await run<RunnerTask>('runner.task.save', { task: hello }, fx.id);
    check('runner: a discovered script saves as a task', Boolean(saved.id) && saved.name === 'hello' && saved.command === 'npm run hello' && saved.source === 'npm' && saved.cwd === '' && !('file' in saved), saved);
    const onDisk = JSON.parse(await fs.readFile(path.join(folder, '.quiver', 'runner', `${saved.id}.json`), 'utf8')) as RunnerTask;
    check('runner: the task is committed as .quiver/runner/<id>.json', onDisk.command === 'npm run hello' && onDisk.id === saved.id, onDisk);
    const twice = await run<RunnerTask>('runner.task.save', { task: hello }, fx.id);
    check('runner: saving the same discovered script again keeps one task', twice.id === saved.id);
    const marked = (await run<Discovered[]>('runner.task.discover', {}, fx.id)).find((d) => d.name === 'hello');
    check('runner: discovery marks a script that is saved already', marked?.taskId === saved.id, marked);
    await run('runner.task.save', { task: { id: saved.id, name: 'Say hello' } }, fx.id);
    const resaved = await run<RunnerTask>('runner.task.save', { task: hello }, fx.id);
    check('runner: saving a discovered script again keeps the name the task was given', resaved.id === saved.id && resaved.name === 'Say hello', resaved);
    await run('runner.task.save', { task: { id: saved.id, name: 'hello' } }, fx.id);
    // A saved task that adds env to the script is not what saving the plain script asks for.
    await run('runner.task.save', { task: { id: saved.id, env: [{ id: 'o', key: 'NODE_OPTIONS', value: '--require ./x.js', enabled: true }] } }, fx.id);
    const unmarked = (await run<Discovered[]>('runner.task.discover', {}, fx.id)).find((d) => d.name === 'hello');
    const plain = await run<RunnerTask>('runner.task.save', { task: hello }, fx.id);
    const withEnv = await run<RunnerTask>('runner.task.get', { id: saved.id }, fx.id);
    check(
      'runner: saving a discovered script does not take over a saved task with env entries; it gets a task of its own',
      unmarked?.taskId === undefined && plain.id !== saved.id && plain.env.length === 0 && withEnv.env.length === 1,
      { unmarked, plain, withEnv },
    );
    await run('runner.task.delete', { id: plain.id }, fx.id);
    await run('runner.task.save', { task: { id: saved.id, env: [] } }, fx.id);
    const two = found.find((d) => d.name === 'two words')!;
    const [first, second] = await Promise.all([run<RunnerTask>('runner.task.save', { task: two }, fx.id), run<RunnerTask>('runner.task.save', { task: two }, fx.id)]);
    check('runner: two saves of one discovered script at once give one task', first.id === second.id && first.command === 'npm run "two words"', [first, second]);
    const unnamed = await run<RunnerTask>('runner.task.save', { task: { command: 'echo unnamed' } }, fx.id);
    check('runner: a task saved without a name is named after its command', unnamed.name === 'echo unnamed', unnamed);
    for (const id of [first.id, unnamed.id]) await run('runner.task.delete', { id }, fx.id);
    const custom = await run<RunnerTask>('runner.task.save', { task: { name: 'Web dev', command: 'echo dev', cwd: 'packages\\web', readyPattern: 'ready', port: 4321, autoRestart: true } }, fx.id);
    check('runner: a task saves with its folder, ready pattern, port and auto restart', custom.source === 'saved' && custom.cwd === 'packages/web' && custom.port === 4321 && custom.readyPattern === 'ready' && custom.autoRestart, custom);
    const cleared = await run<RunnerTask>('runner.task.save', { task: { id: custom.id, port: null, readyPattern: '' } }, fx.id);
    check('runner: an update keeps the other fields and clears port and ready pattern', cleared.port === undefined && cleared.readyPattern === undefined && cleared.command === 'echo dev' && cleared.name === 'Web dev', cleared);
    const list = await run<RunnerTask[]>('runner.task.list', {}, fx.id);
    check('runner: list gives the saved tasks by name', list.map((t) => t.name).join(',') === 'hello,Web dev', list.map((t) => t.name));
    const got = await run<RunnerTask>('runner.task.get', { id: custom.id }, fx.id);
    check('runner: get gives one task', got.id === custom.id && got.cwd === 'packages/web');
    const refusals = await Promise.all(
      [
        { task: { name: 'empty', command: '  ' } },
        { task: { command: 'echo', cwd: '../outside' } },
        { task: { command: 'echo', readyPattern: '(a+)+$' } },
      ].map((input) => run('runner.task.save', input, fx.id).then(() => '', (err: Error) => err.message)),
    );
    check('runner: save refuses an empty command, a folder outside the workspace and a pattern that could backtrack forever', /command/.test(refusals[0]) && /outside/.test(refusals[1]) && /repeats/.test(refusals[2]), refusals);
    let missing = '';
    await run('runner.task.get', { id: 'no-such-task' }, fx.id).catch((err: Error) => (missing = err.message));
    check('runner: get of a task that is not saved fails', missing.includes('no-such-task'), missing);
    let unsafe = '';
    await run('runner.task.delete', { id: '../runner' }, fx.id).catch((err: Error) => (unsafe = err.message));
    check('runner: delete refuses an id that is not a file name as invalid input', /Invalid input/i.test(unsafe), unsafe);
    check('runner: saves are announced as runner.changed tasks', events.some((e) => e.reason === 'tasks' && e.workspaceId === fx.id && e.taskId === saved.id));

    // ---------- a saved task starts ----------
    await run('runner.proc.start', { taskId: saved.id }, fx.id);
    const ran = await until(async () => {
      const out = await run<RunnerOutputChunk>('runner.proc.output', { taskId: saved.id, after: 0, limit: 500 }, fx.id);
      return out.lines.some((l) => l.text.includes('hello-from-npm'));
    }, 30_000);
    check('runner: a saved discovered task starts through runner.proc.start', ran);

    // ---------- delete stops a running task first ----------
    const long = await run<RunnerTask>('runner.task.save', { task: { name: 'long', command: `"${process.execPath}" -e "setTimeout(() => {}, 60000)"`, env: [{ id: 'n', key: 'ELECTRON_RUN_AS_NODE', value: '1', enabled: true }] } }, fx.id);
    const started = await run<{ pid?: number }>('runner.proc.start', { taskId: long.id }, fx.id);
    const removed = await run<{ deleted: boolean; stopped: { state: string } | null }>('runner.task.delete', { id: long.id }, fx.id);
    check('runner: deleting a running task stops it first', removed.deleted && removed.stopped?.state === 'exited' && Boolean(started.pid), removed);
    const gone = await run<{ deleted: boolean; stopped: unknown }>('runner.task.delete', { id: custom.id }, fx.id);
    const left = await run<RunnerTask[]>('runner.task.list', {}, fx.id);
    check('runner: delete removes the task file', gone.deleted && gone.stopped === null && left.map((t) => t.id).join() === saved.id, left);

    // ---------- a folder linking out of the workspace ----------
    if (linked) {
      const mcpBefore = structuredClone(host.config.get().mcp);
      await run('config.update', { patch: { mcp: { ...mcpBefore, permissions: { mode: 'allow', rules: [] } } } }, null);
      const agentLinked = await host.invoke('runner.task.save', { task: { name: 'agent linked', command: 'echo linked', cwd: 'packages/linked' } }, { caller: 'mcp', workspaceId: fx.id });
      const agentInside = await host.invoke('runner.task.save', { task: { name: 'agent inside', command: 'echo inside', cwd: 'packages/web' } }, { caller: 'mcp', workspaceId: fx.id });
      await run('config.update', { patch: { mcp: mcpBefore } }, null);
      // The user may save it (the folder is as typed), but no task, the user's or a committed one, starts through the link.
      const userLinked = await run<RunnerTask>('runner.task.save', { task: { name: 'user linked', command: 'echo linked', cwd: 'packages/linked' } }, fx.id);
      await run('runner.proc.start', { taskId: userLinked.id }, fx.id).catch(() => undefined);
      let lines: string[] = [];
      const refusedStart = await until(async () => {
        lines = (await run<RunnerOutputChunk>('runner.proc.output', { taskId: userLinked.id, after: 0, limit: 50 }, fx.id)).lines.map((l) => l.text);
        return lines.some((l) => l.includes('Could not start') && l.includes('link'));
      }, 5000);
      check(
        'runner: an agent may not save a task whose folder links out of the workspace, and no task starts there; a folder inside is fine',
        !agentLinked.ok && agentLinked.error.message.includes('link') && agentInside.ok && refusedStart && !lines.some((l) => l.trim() === 'linked'),
        { agentLinked: agentLinked.ok || agentLinked.error.message, agentInside: agentInside.ok || agentInside.error.message, lines },
      );
      for (const id of [userLinked.id, ...(agentInside.ok ? [(agentInside.result as RunnerTask).id] : [])]) await run('runner.task.delete', { id }, fx.id).catch(() => undefined);
    }
  } finally {
    host.emit = emit;
    await run('workspace.close', { id: fx.id }, null).catch(() => undefined);
    // The junction goes first, so removing the fixture cannot reach into the folder it links to.
    await fs.unlink(path.join(folder, 'packages', 'linked')).catch(() => undefined);
    await fs.rm(folder, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(outside, { recursive: true, force: true }).catch(() => undefined);
  }

  // ---------- agents over MCP, in the shared workspace ----------
  check('mcp lists runner task tools', ['runner_task_list', 'runner_task_discover', 'runner_task_get', 'runner_task_save', 'runner_task_delete'].every((n) => toolNames.includes(n)));
  const mcpList = await rpc('tools/call', { name: 'runner_task_list', arguments: {} });
  const mcpDiscover = await rpc('tools/call', { name: 'runner_task_discover', arguments: {} });
  check('mcp lists and discovers tasks', mcpList.result?.isError !== true && mcpDiscover.result?.isError !== true && Array.isArray(JSON.parse(mcpDiscover.result?.content?.[0]?.text ?? 'null')));
  for (const [tool, args] of [
    ['runner_task_save', { task: { name: 'agent', command: 'echo agent' } }],
    ['runner_task_delete', { id: 'smoke-srv' }],
  ] as const) {
    const blocked = await rpc('tools/call', { name: tool, arguments: args });
    check(`mcp blocks ${tool} by default`, blocked.result?.isError === true && (blocked.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED'));
  }
  const agentSaved = (await run<RunnerTask[]>('runner.task.list', {}, ws.id)).some((t) => t.name === 'agent');
  check('runner: a blocked agent save wrote nothing', !agentSaved);

  // ---------- what an agent reads of a task's credential env, and what the output shows ----------
  const asAgent = (id: string, input: unknown) => host.invoke(id, input, { caller: 'mcp', workspaceId: ws.id });
  const env = [
    { id: 'n', key: 'ELECTRON_RUN_AS_NODE', value: '1', enabled: true },
    { id: 'p', key: 'DB_PASSWORD', value: 'rn-pw-12345', enabled: true },
  ];
  const maskedTask = await run<RunnerTask>('runner.task.save', { task: { name: 'masked', command: `"${process.execPath}" -e "console.log('pw=' + process.env.DB_PASSWORD)"`, env } }, ws.id);
  const agentTask = await asAgent('runner.task.get', { id: maskedTask.id });
  const uiTask = await run<RunnerTask>('runner.task.get', { id: maskedTask.id }, ws.id);
  check(
    'runner agent masks: runner_task_get masks a credential-named env value, the UI shows it',
    agentTask.ok && !JSON.stringify(agentTask.result).includes('rn-pw-12345') && (agentTask.result as RunnerTask).env[1].value === '••••••••' && uiTask.env[1].value === 'rn-pw-12345',
    agentTask.ok ? (agentTask.result as RunnerTask).env : agentTask.error,
  );
  const permsBefore = host.config.get().mcp;
  await run('config.update', { patch: { mcp: { ...permsBefore, permissions: { mode: 'allow', rules: [] } } } }, null);
  try {
    const file = path.join(ws.path, '.quiver', 'runner', `${maskedTask.id}.json`);
    const before = await fs.readFile(file, 'utf8');
    const back = await asAgent('runner.task.save', { task: agentTask.ok ? agentTask.result : {} });
    check('runner agent masks: an agent saving back the task it read changes nothing on disk', back.ok && (await fs.readFile(file, 'utf8')) === before, back.ok || back.error);
  } finally {
    await run('config.update', { patch: { mcp: { ...host.config.get().mcp, permissions: permsBefore.permissions, allowMutating: permsBefore.allowMutating } } }, null);
  }
  await run('runner.proc.start', { taskId: maskedTask.id }, ws.id);
  let printed: RunnerOutputChunk | null = null;
  await until(async () => {
    printed = await run<RunnerOutputChunk>('runner.proc.output', { taskId: maskedTask.id, after: 0, limit: 100 }, ws.id);
    return printed.lines.some((l) => l.text.startsWith('pw='));
  }, 15_000);
  const lines = (printed as RunnerOutputChunk | null)?.lines.map((l) => l.text) ?? [];
  const agentOutput = await asAgent('runner.proc.output', { taskId: maskedTask.id, after: 0, limit: 100 });
  const agentLines = agentOutput.ok ? (agentOutput.result as RunnerOutputChunk).lines.map((l) => l.text) : [];
  const agentWait = await asAgent('runner.proc.wait', { taskId: maskedTask.id, pattern: 'pw=•', timeoutMs: 2000 });
  const waited = agentWait.ok ? (agentWait.result as { matched: boolean; line?: { text: string } }) : null;
  // An agent's pattern sees the line as the agent reads it: matching the secret itself would let it binary-search it.
  const probe = await asAgent('runner.proc.wait', { taskId: maskedTask.id, pattern: 'pw=rn-pw', timeoutMs: 300 });
  const probed = probe.ok ? (probe.result as { matched: boolean; timedOut: boolean }) : null;
  const userWait = await run<{ matched: boolean }>('runner.proc.wait', { taskId: maskedTask.id, pattern: 'pw=rn-pw', timeoutMs: 2000 }, ws.id);
  // Recorded as printed (the user's view, ready patterns); masked only where an agent reads it, its pattern matched against the line as it reads it.
  check(
    'runner: the output keeps a credential-named env value for the user and masks it for runner_proc_output and runner_proc_wait',
    lines.includes('pw=rn-pw-12345') && agentLines.includes('pw=••••••••') && !agentLines.some((l) => l.includes('rn-pw-12345')) && waited?.matched === true && waited.line?.text === 'pw=••••••••',
    { ui: lines, agent: agentLines, wait: waited ?? (agentWait.ok ? null : agentWait.error) },
  );
  check(
    'runner: an agent pattern on runner_proc_wait never matches the secret as printed; the user wait still does',
    probed?.matched === false && userWait.matched === true,
    { agent: probed ?? (probe.ok ? null : probe.error), user: userWait },
  );
  await run('runner.task.delete', { id: maskedTask.id }, ws.id);
};

export default section;
