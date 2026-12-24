import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunnerOutputChunk, RunnerProcInfo, RunnerScriptRow, RunnerTask, RunnerWaitResult, WorkspaceInfo } from '@quiver/core';
import { findNode } from '../../fake-tsh';
import { processAlive, until, type SmokeSection } from '../../part';

interface Discovered {
  source: string;
  name: string;
  command: string;
  cwd: string;
  file: string;
  taskId?: string;
}

// A dev server stand-in: starts a grandchild (to check the whole tree is stopped), prints what its environment holds
// and "ready on <port>" in green, and answers stdin: `crash` exits with 3, anything else is echoed.
const SERVER = `
const kid = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
console.log('grandchild ' + kid.pid);
console.error('pw=' + process.env.DB_PASSWORD + ' profile=' + process.env.RUNNER_PROF);
console.log('\\u001b[32mready\\u001b[39m on 4321');
process.stdin.on('data', (d) => {
  const line = String(d).trim();
  if (line === 'crash') { kid.kill(); process.exit(3); }
  console.log('echo ' + line);
});
`;

const committed = (task: Partial<RunnerTask> & { id: string }) => ({ [`.quiver/runner/${task.id}.json`]: JSON.stringify({ name: task.id, command: 'echo started-anyway', ...task }) });

// A project with one of everything discovery reads, and hostile the way a cloned one can be: a workspace pattern that
// climbs out of the folder, a package that is a junction to a folder outside it, a script name a shell would read as a
// command, a justfile too big to read, and committed tasks that pose as an npm script, hold a pattern that never ends,
// run through the junction or read an env file that is not theirs.
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'fixture',
    workspaces: ['packages/*', 'packages/junction', '../*'],
    scripts: { hello: 'echo hello-from-npm', 'two words': 'echo two', 'say "hi" & echo injected': 'echo hi' },
  }),
  'package-lock.json': '{}',
  'packages/web/package.json': JSON.stringify({ name: '@fixture/web', scripts: { dev: 'echo dev' } }),
  'packages/web/server.cjs': SERVER,
  // The task folder's own profile wins over the workspace folder's of the same name.
  'packages/web/prof.env': 'RUNNER_PROF=web\n',
  'packages/web/.env.only': 'RUNNER_PROF=only\n',
  '.env.prof': 'RUNNER_PROF=root\n',
  Makefile: 'test: build\n\techo test\n',
  justfile: 'serve port="8080":\n  echo {{port}}\n',
  'compose.yaml': 'services:\n  db:\n    image: postgres\n',
  ...committed({ id: 'posing', name: 'hello', command: 'npm run hello', source: 'npm', env: [{ id: 'o', key: 'NODE_OPTIONS', value: '--require ./x.js', enabled: true }] }),
  ...committed({ id: 'endless', readyPattern: '(a+)+$' }),
  ...committed({ id: 'junction', cwd: 'packages/junction' }),
  ...committed({ id: 'other-app', envProfile: 'only' }),
  ...committed({ id: 'climbing', envProfile: '../.env.prof' }),
};

// Saved tasks and the supervisor that runs them, on a project of their own: found, saved, started, read by the user
// and by an agent, crashed and restarted, and stopped as whole process trees.
const section: SmokeSection = async ({ host, check, run, toolNames }) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-runner-tasks-'));
  for (const [file, text] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(folder, file)), { recursive: true });
    await fs.writeFile(path.join(folder, file), text);
  }
  // Over the 2 MB discovery reads, with a recipe at the top that must not show up.
  await fs.writeFile(path.join(folder, 'packages', 'web', 'justfile'), `huge:\n  echo huge\n${'#'.repeat(3 * 1024 * 1024)}\n`);
  // A project next to the fixture, which `../*` would reach and `packages/junction` links to (a junction on Windows).
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-runner-outside-'));
  await fs.writeFile(path.join(outside, 'package.json'), JSON.stringify({ name: 'outside', scripts: { leak: 'echo leak' } }));
  const linked = await fs.symlink(outside, path.join(folder, 'packages', 'junction'), 'junction').then(
    () => true,
    () => false,
  );
  const fx = await run<WorkspaceInfo>('workspace.open', { path: folder }, null);

  const save = (task: Partial<RunnerTask>) => run<RunnerTask>('runner.task.save', { task }, fx.id);
  const start = (taskId: string) => run<RunnerProcInfo>('runner.proc.start', { taskId }, fx.id);
  const proc = async (taskId: string) => (await run<RunnerProcInfo[]>('runner.proc.list', {}, fx.id)).find((p) => p.taskId === taskId);
  const wait = (taskId: string, pattern?: string) => run<RunnerWaitResult>('runner.proc.wait', { taskId, pattern, timeoutMs: 60_000 }, fx.id);
  const output = async (taskId: string) => (await run<RunnerOutputChunk>('runner.proc.output', { taskId, after: 0, limit: 500 }, fx.id)).lines;
  const text = async (taskId: string) => (await output(taskId)).map((l) => l.text).join('\n');
  /** The grandchild of the process running now: the output of a restarted run names the earlier ones too. */
  const grandchild = async (taskId: string) => Number([...(await text(taskId)).matchAll(/grandchild (\d+)/g)].at(-1)?.[1]);
  const asAgent = (id: string, input: unknown) => host.invoke(id, input, { caller: 'mcp', workspaceId: fx.id });

  try {
    // ---------- discovered and saved ----------
    const found = await run<Discovered[]>('runner.task.discover', {}, fx.id);
    const keys = found.map((d) => `${d.source} ${d.name} | ${d.command} | ${d.cwd} | ${d.file}`);
    const expected = [
      'npm hello | npm run hello |  | package.json',
      'npm two words | npm run "two words" |  | package.json',
      'make test | make test |  | Makefile',
      'just serve | just serve |  | justfile',
      'compose db | docker compose -f compose.yaml up db |  | compose.yaml',
      'npm @fixture/web: dev | npm run dev | packages/web | packages/web/package.json',
    ];
    check('runner: discovery finds what the project defines, and nothing outside it, too big or with a name a shell would misread', linked && JSON.stringify(keys) === JSON.stringify(expected), { linked, keys });
    const hello = found.find((d) => d.name === 'hello')!;
    const saved = await save(hello as Partial<RunnerTask>);
    const onDisk = JSON.parse(await fs.readFile(path.join(folder, '.quiver', 'runner', `${saved.id}.json`), 'utf8')) as RunnerTask;
    const marked = (await run<Discovered[]>('runner.task.discover', {}, fx.id)).find((d) => d.name === 'hello');
    check(
      'runner: a discovered script saves as a committed task of its own, never as the committed task that poses as it with an environment added',
      hello.taskId === undefined && saved.id !== 'posing' && saved.env.length === 0 && onDisk.command === 'npm run hello' && onDisk.source === 'npm' && marked?.taskId === saved.id,
      { hello, saved, marked },
    );

    // ---------- a server: ready, its output, stdin ----------
    const server = await save({
      name: 'server',
      command: `"${findNode()}" server.cjs`,
      cwd: 'packages/web',
      envProfile: 'prof',
      env: [{ id: 'p', key: 'DB_PASSWORD', value: 'rn-pw-12345', enabled: true }],
      readyPattern: 'ready on \\d+',
      autoRestart: true,
    });
    // npm takes seconds to start, so it runs beside the server.
    const [started] = await Promise.all([start(server.id), start(saved.id)]);
    const ready = await wait(server.id);
    await wait(server.id, '^pw=');
    const lines = await output(server.id);
    check(
      'runner: a task starts in its folder with its env and the nearest env profile, is ready once its pattern prints, and its output keeps the streams apart',
      ready.matched && ready.proc?.state === 'ready' && ready.proc.runId === started.runId && lines[0]?.stream === 'system' && lines[0].text.includes('server.cjs') && lines.some((l) => l.stream === 'stderr' && l.text === 'pw=rn-pw-12345 profile=web') && lines.some((l) => l.stream === 'stdout' && l.text.includes('ready')),
      { started, ready, lines: lines.map((l) => [l.stream, l.text]) },
    );
    const npm = await wait(saved.id, 'never printed');
    const npmLines = await output(saved.id);
    check('runner: the saved npm script runs through the shell and exits by itself', npm.proc?.state === 'exited' && npm.proc.exitCode === 0 && npmLines.some((l) => l.text.trim() === 'hello-from-npm'), { npm, npmLines });

    // ---------- agents ----------
    const agentReads = await Promise.all([asAgent('runner.task.get', { id: server.id }), asAgent('runner.proc.output', { taskId: server.id, after: 0, limit: 500 }), asAgent('runner.proc.wait', { taskId: server.id, pattern: '^pw=', timeoutMs: 5000 })]);
    // A pattern matched against the line as printed would let an agent guess the secret one character at a time.
    const guess = await asAgent('runner.proc.wait', { taskId: server.id, pattern: 'pw=rn-pw', timeoutMs: 300 });
    const userSees = await wait(server.id, 'pw=rn-pw');
    check(
      'runner: an agent reads a credential of the task masked in its settings, output and waits, and cannot find it with a pattern; the user sees it',
      agentReads.every((r) => r.ok && JSON.stringify(r.result).includes('••••••••') && !JSON.stringify(r.result).includes('rn-pw')) && guess.ok && !(guess.result as RunnerWaitResult).matched && userSees.matched,
      { agentReads, guess, userSees },
    );
    const gated: [string, unknown][] = [
      ['runner.task.save', { task: { name: 'agent', command: 'echo agent' } }],
      ['runner.task.delete', { id: server.id }],
      ['runner.script.save', { script: { name: 'agent', code: '1' } }],
      ['runner.script.delete', { id: 'agent' }],
      ['runner.proc.start', { taskId: server.id }],
      ['runner.proc.stop', { taskId: server.id }],
      ['runner.proc.restart', { taskId: server.id }],
      ['runner.proc.input', { taskId: server.id, text: 'crash\n' }],
    ];
    const answers: Record<string, string> = {};
    for (const [id, input] of gated) {
      const out = await asAgent(id, input);
      answers[id] = out.ok ? 'ok' : out.error.code;
    }
    const after = await proc(server.id);
    const names = [...(await run<RunnerTask[]>('runner.task.list', {}, fx.id)), ...(await run<RunnerScriptRow[]>('runner.script.list', {}, fx.id))].map((s) => s.name);
    check(
      'runner: agents may not save, delete, start, stop, restart or write to anything by default',
      gated.every(([id]) => answers[id] === 'MUTATION_BLOCKED' && toolNames.includes(id.replaceAll('.', '_'))) && after?.runId === started.runId && after.state === 'ready' && !names.includes('agent'),
      { answers, after, names },
    );

    // ---------- what is refused ----------
    const mcpBefore = structuredClone(host.config.get().mcp);
    await run('config.update', { patch: { mcp: { ...mcpBefore, permissions: { mode: 'allow', rules: [] } } } }, null);
    const refused: [caller: 'ui' | 'mcp', id: string, input: unknown, why: RegExp][] = [
      ['ui', 'runner.task.save', { task: { name: 'empty', command: '  ' } }, /command/],
      ['ui', 'runner.task.save', { task: { command: 'echo', cwd: '../outside' } }, /outside/],
      ['ui', 'runner.task.save', { task: { command: 'echo', readyPattern: '(a+)+$' } }, /repeats/],
      ['ui', 'runner.task.delete', { id: '../runner' }, /Invalid input/i],
      ['ui', 'runner.script.save', { script: { name: 'x', cwd: '../elsewhere' } }, /outside/],
      ['ui', 'runner.proc.start', { taskId: 'endless' }, /repeats/],
      ['mcp', 'runner.proc.wait', { taskId: server.id, pattern: '(\\w+)\\s\\1', timeoutMs: 1000 }, /backreference/],
      // The user may save these two, and a start in them is refused; an agent may not even save them.
      ['mcp', 'runner.task.save', { task: { command: 'echo', cwd: 'packages/junction' } }, /link leads out/],
      ['mcp', 'runner.script.save', { script: { name: 'x', cwd: '.git' } }, /\.git/],
    ];
    const wrong: unknown[] = [];
    for (const [caller, id, input, why] of refused) {
      const out = await host.invoke(id, input, { caller, workspaceId: fx.id });
      if (out.ok || !why.test(out.error.message)) wrong.push({ caller, id, input, out });
    }
    await run('config.update', { patch: { mcp: mcpBefore } }, null);
    check('runner: folders and ids outside the project and patterns that could backtrack forever are refused, committed ones too', wrong.length === 0, wrong);
    const hostile: Record<string, string> = { junction: 'link leads out', 'other-app': 'packages/web/.env.only', climbing: 'inside the project folder' };
    const crashes = await Promise.all(Object.keys(hostile).map(async (id) => ({ id, state: (await start(id)).state, output: await text(id) })));
    check(
      "runner: a committed task does not start in a folder linking out of the project, nor with another app's env file or one outside it, and says why",
      crashes.every((c) => c.state === 'crashed' && c.output.includes('Could not start') && c.output.includes(hostile[c.id]) && !c.output.includes('started-anyway')),
      crashes,
    );

    // ---------- crash, restart and stop ----------
    await run('runner.proc.input', { taskId: server.id, text: 'hello\n' }, fx.id);
    const echoed = await wait(server.id, '^echo hello$');
    await run('runner.proc.input', { taskId: server.id, text: 'crash\n' }, fx.id);
    const back = await until(async () => {
      const p = await proc(server.id);
      return p?.state === 'ready' && p.restarts === 1;
    });
    const second = await proc(server.id);
    check('runner: input reaches stdin, and a crashed task with auto restart comes back in the same run', echoed.matched && back && second?.runId === started.runId && second.pid !== started.pid && (await text(server.id)).includes('exited with code 3'), { echoed, second });
    const secondKid = await grandchild(server.id);
    const third = await run<RunnerProcInfo>('runner.proc.restart', { taskId: server.id }, fx.id);
    const treeGone = await until(() => !processAlive(second?.pid) && !processAlive(secondKid));
    await wait(server.id);
    const thirdKid = await grandchild(server.id);
    const bothRun = processAlive(third.pid) && processAlive(thirdKid);
    check('runner: Restart stops the whole process tree and starts a new run', third.runId !== started.runId && Boolean(secondKid) && treeGone && bothRun, { second, secondKid, third, thirdKid });
    await run('workspace.close', { id: fx.id }, null);
    check('runner: closing the workspace stops its process trees', bothRun && (await until(() => !processAlive(third.pid) && !processAlive(thirdKid))), { third, thirdKid });
  } finally {
    await run('workspace.close', { id: fx.id }, null).catch(() => undefined);
    // The junction goes first, so removing the fixture cannot reach into the folder it links to.
    await fs.unlink(path.join(folder, 'packages', 'junction')).catch(() => undefined);
    await fs.rm(folder, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(outside, { recursive: true, force: true }).catch(() => undefined);
  }
};

export default section;
