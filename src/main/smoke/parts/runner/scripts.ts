import { promises as fs } from 'node:fs';
import path from 'node:path';
import { scriptRef, type PendingApproval, type RunnerOutputChunk, type RunnerProcInfo, type RunnerScript, type RunnerScriptRow, type RunnerScriptUnconfirmed, type RunnerTask, type RunnerWaitResult } from '@quiver/core';
import { runToEnd, whichProgram } from '@quiver/core/node';
import { askedOutcome, outcomeOf, processAlive, pullChange, until, type SmokeSection } from '../../part';

const exists = (file: string) => fs.stat(file).then(() => true, () => false);

/** Arguments that a shell would split, expand, redirect or run. */
const NASTY = ['two words', '& echo pwned', '"quoted"', '%PATH%', '$HOME', '`id`', '; exit 9', '| more', 'back\\slash\\', '', "it's", '^caret', '*'];

/** What a script prints between markers, as JSON. */
const REPORT = (value: string) => `console.log('<<' + JSON.stringify(${value}) + '>>');\n`;

// Scripts written in Quiver: saved as one committed file, run by their interpreter without a shell through the same
// supervisor as tasks. Node comes from PATH, where npm needs it to start the smoke; what needs Python is only checked
// where there is one (CI has it on every system), and the custom interpreter is node by its full path.
const section: SmokeSection = async (t) => {
  const { host, check, run, ws, folder, rpc, toolNames } = t;
  const save = (script: Partial<RunnerScript>) => run<RunnerScript>('runner.script.save', { script }, ws.id);
  const saved = (id: string) => path.join(folder, '.quiver', 'runner-scripts', `${id}.json`);
  const local = (id: string) => path.join(folder, '.quiver', 'local', 'scripts', id);
  const start = (id: string) => run<RunnerProcInfo>('runner.proc.start', { taskId: scriptRef(id) }, ws.id);
  const proc = async (id: string) => (await run<RunnerProcInfo[]>('runner.proc.list', {}, ws.id)).find((p) => p.taskId === scriptRef(id));
  const wait = (id: string, pattern: string, timeoutMs = 15_000) => run<RunnerWaitResult>('runner.proc.wait', { taskId: scriptRef(id), pattern, timeoutMs }, ws.id);
  const text = async (id: string) => (await run<RunnerOutputChunk>('runner.proc.output', { taskId: scriptRef(id), after: 0, limit: 5000 }, ws.id)).lines.map((l) => l.text).join('\n');
  /** Runs a script to its end and reads what it reported. */
  const toEnd = async (id: string) => {
    await start(id);
    const { proc: ended } = await wait(id, 'a line no script prints');
    const output = await text(id);
    return { proc: ended, output, report: JSON.parse(/<<(.*)>>/.exec(output)?.[1] ?? 'null') as unknown };
  };
  const failure = (job: Promise<unknown>) => job.then(() => '', (err: Error) => err.message);

  const made: string[] = [];
  const add = async (script: Partial<RunnerScript>) => {
    const s = await save(script);
    made.push(s.id);
    return s;
  };
  const inFolder = 'rs work/sub dir';
  await fs.mkdir(path.join(folder, inFolder), { recursive: true });
  await fs.mkdir(path.join(folder, 'node_modules', 'rs-pkg'), { recursive: true });
  await fs.writeFile(path.join(folder, 'node_modules', 'rs-pkg', 'index.js'), "module.exports = 'from node_modules';\n");
  // A name every module masks, and one only the env module does.
  await fs.writeFile(path.join(folder, '.env.rsprofile'), 'RS_TOKEN=rs-secret-12345\nRS_DSN=rs-dsn-98765\n');
  const node = whichProgram('node')!;
  const byPath = { language: 'custom' as const, interpreter: [node], extension: 'cjs', envProfile: 'rsprofile' };
  const realPath = process.env.PATH;
  const encrypts = host.api.secrets.available;
  let secretSet: string | null = null;

  try {
    // ---------- saved with the project ----------
    const name = 'a & b "c" %PATH% $(id)';
    const report = REPORT("{ args: process.argv.slice(2), cwd: process.cwd(), pkg }");
    const esm = await add({ name, language: 'javascript', code: `import pkg from 'rs-pkg';\n${report}`, args: NASTY, cwd: `${inFolder}/` });
    const file = JSON.parse(await fs.readFile(saved(esm.id), 'utf8')) as RunnerScript;
    const rows = await run<RunnerScriptRow[]>('runner.script.list', {}, ws.id);
    const row = rows.find((r) => r.id === esm.id);
    check(
      'scripts: a saved script is one committed file with its code, and the list leaves the code out',
      file.name === name && file.code === esm.code && file.cwd === inFolder && JSON.stringify(file.args) === JSON.stringify(NASTY) && row?.name === name && !('code' in row),
      { file, row },
    );
    const renamed = await save({ id: esm.id, name: `${name} 2` });
    check('scripts: an update changes the fields given and keeps the rest', renamed.name === `${name} 2` && renamed.code === esm.code && renamed.args.length === NASTY.length && renamed.language === 'javascript', renamed);
    const refused = await Promise.all([failure(save({ name: 'x', cwd: '../elsewhere' })), failure(save({ name: 'x', extension: '../x' })), failure(run('runner.script.delete', { id: '..' }, ws.id)), failure(start('no-such-script'))]);
    check('scripts: a folder outside the workspace, an extension or id that is a path, and a script that is not saved are refused', refused[0].includes('outside the workspace') && refused.every(Boolean) && refused[3].includes('No saved script'), refused);

    // ---------- JavaScript ----------
    const esmRun = await toEnd(esm.id);
    const esmReport = esmRun.report as { args: string[]; cwd: string; pkg: string } | null;
    check('scripts: arguments with spaces and shell characters reach the script as they are', JSON.stringify(esmReport?.args) === JSON.stringify(NASTY) && !esmRun.output.split('\n').includes('pwned'), esmRun.output);
    check(
      "scripts: JavaScript with import runs in its folder and finds the project's node_modules",
      esmReport?.pkg === 'from node_modules' && (await fs.realpath(esmReport.cwd)) === (await fs.realpath(path.join(folder, inFolder))),
      esmRun.output,
    );
    check('scripts: one that ends with code 0 exited by itself: not crashed, not stopped', esmRun.proc?.state === 'exited' && esmRun.proc.exitCode === 0 && !esmRun.proc.stopped && esmRun.proc.name === renamed.name, esmRun.proc);
    const cjs = await add({ name: 'cjs', language: 'javascript', code: `const pkg = require('rs-pkg');\n${report}throw new Error('smoke boom');\n` });
    const cjsRun = await toEnd(cjs.id);
    const traced = path.join(local(cjs.id), 'script.cjs');
    check(
      'scripts: JavaScript with require works too, and an error is a crash whose trace names a real file',
      (cjsRun.report as { pkg?: string } | null)?.pkg === 'from node_modules' && cjsRun.proc?.state === 'crashed' && cjsRun.proc.exitCode === 1 && cjsRun.output.includes(`${path.join('scripts', cjs.id, 'script.cjs')}:3`) && (await exists(traced)),
      cjsRun,
    );

    // ---------- a custom interpreter: stdin, an exit code, stop, an env profile ----------
    const loop = await add({
      name: 'stdin loop',
      ...byPath,
      code: `const kid = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
console.log('kid ' + kid.pid + ' token ' + process.env.RS_TOKEN + ' dsn ' + process.env.RS_DSN + ' set rs-set-value-1 plain verbose');
process.stdin.on('data', (d) => { const line = String(d).trim(); if (line === 'end') process.exit(4); console.log('echo ' + line); });
`,
    });
    if (encrypts) {
      secretSet = (await run<{ id: string }>('env.secrets.create', { name: 'Scripts' }, ws.id)).id;
      await run('env.secrets.set', { id: secretSet, entries: [{ key: 'RS_SET_PASSWORD', secretValue: 'rs-set-value-1' }, { key: 'RS_MODE', secretValue: 'verbose' }] }, ws.id);
    }
    const looping = await start(loop.id);
    await wait(loop.id, 'kid \\d+');
    const again = await start(loop.id);
    await run('runner.proc.input', { taskId: scriptRef(loop.id), text: 'hello script\n' }, ws.id);
    const echoed = await wait(loop.id, '^echo hello script$');
    check('scripts: a custom interpreter runs the script, starting it again leaves it alone, and stdin reaches it', again.runId === looping.runId && echoed.matched, echoed);
    const printed = await text(loop.id);
    const agentPrinted = await outcomeOf(t, 'runner.proc.output', { taskId: scriptRef(loop.id), after: 0, limit: 100 }, 'mcp');
    check("scripts: the env profile reaches it, and an agent reading the output gets the profile's secrets masked", printed.includes('token rs-secret-12345') && agentPrinted.ok && JSON.stringify(agentPrinted.result).includes('token ••••') && !JSON.stringify(agentPrinted.result).includes('rs-secret-12345'), agentPrinted);
    const agentRead = JSON.stringify(agentPrinted.result ?? '');
    check(
      "scripts: so are the profile's variables that Env files masks, and the credentials kept in a secret set, but not its plain settings",
      printed.includes('dsn rs-dsn-98765 set rs-set-value-1') && agentRead.includes('dsn ••••••••') && !agentRead.includes('rs-dsn-98765') && (!encrypts || !agentRead.includes('rs-set-value-1')) && agentRead.includes('plain verbose'),
      agentPrinted,
    );
    const kid = Number(/kid (\d+)/.exec(printed)?.[1]);
    const stopped = await run<RunnerProcInfo>('runner.proc.stop', { taskId: scriptRef(loop.id) }, ws.id);
    check('scripts: stop ends it with everything it started, as stopped and not as a crash', stopped.state === 'exited' && stopped.stopped === true && (await until(() => !processAlive(kid) && !processAlive(looping.pid), 5000)), { stopped, kid });
    await start(loop.id);
    await wait(loop.id, 'kid \\d+');
    await run('runner.proc.input', { taskId: scriptRef(loop.id), text: 'end\n' }, ws.id);
    const failed = await wait(loop.id, 'a line no script prints');
    check('scripts: a non-zero exit is a crash with its code', failed.proc?.state === 'crashed' && failed.proc.exitCode === 4 && !failed.proc.stopped, failed.proc);

    // ---------- interpreters that are missing or planted ----------
    const missing = await add({ name: 'missing', language: 'custom', interpreter: ['quiver-no-such-lang', '-x'], code: 'x' });
    const missingRun = await toEnd(missing.id);
    check('scripts: a missing interpreter fails the start and says which', missingRun.proc?.state === 'crashed' && missingRun.proc.exitCode === null && missingRun.output.includes('The interpreter quiver-no-such-lang was not found on PATH'), missingRun);
    const exe = process.platform === 'win32' ? 'python.exe' : 'python3';
    const planted = path.join(folder, 'node_modules', '.bin');
    await fs.mkdir(planted, { recursive: true });
    await fs.writeFile(path.join(planted, exe), 'not a program', { mode: 0o755 });
    // A repository whose modules are named like Python's own: none may run before the script does, or in their place.
    const pyFolder = 'rs work/py';
    await fs.mkdir(path.join(folder, pyFolder), { recursive: true });
    for (const module of ['sitecustomize', 'usercustomize', 'json', 'runpy']) await fs.writeFile(path.join(folder, pyFolder, `${module}.py`), "print('PLANTED')\nraise SystemExit(99)\n");
    await fs.writeFile(path.join(folder, pyFolder, 'rs_helper.py'), "WHERE = 'the project'\n");
    const python = await add({
      name: 'python',
      language: 'python',
      cwd: pyFolder,
      args: NASTY,
      code: `import json, os, sys\nimport rs_helper\nprint('<<' + json.dumps([rs_helper.WHERE, __name__, os.path.basename(__file__), sys.argv[1:], os.environ.get('PYTHONPATH'), os.environ.get('PYTHONUNBUFFERED')]) + '>>')\nsys.exit(5)\n`,
    });
    const names = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
    const programs = names.flatMap((n) => whichProgram(n) ?? []);
    const works = await Promise.all(programs.map((program) => runToEnd(program, ['-c', 'import sys; print(sys.version_info[0])']).then((r) => r.stdout.trim() === '3')));
    if (works[0]) {
      process.env.PATH = [planted, '.', realPath].join(path.delimiter);
      const ran = await toEnd(python.id);
      process.env.PATH = realPath;
      check(
        "scripts: Python runs with the one on PATH, not one planted in the project, imports the project's modules and loads none of them in place of Python's own",
        JSON.stringify(ran.report) === JSON.stringify(['the project', '__main__', 'script.py', NASTY, process.env.PYTHONPATH ?? null, process.env.PYTHONUNBUFFERED ?? '1']) && !ran.output.includes('PLANTED') && ran.proc?.state === 'crashed' && ran.proc.exitCode === 5,
        ran,
      );
    }
    if (process.platform === 'win32') {
      // Elsewhere the usual install folders are searched whatever PATH says.
      process.env.PATH = planted;
      const [noPython, noNode] = [await toEnd(python.id), await toEnd(cjs.id)];
      check('scripts: without Python or Node the output says what to install', noPython.output.includes('python.org') && noPython.proc?.state === 'crashed' && noNode.output.includes('nodejs.org') && noNode.proc?.state === 'crashed', [noPython.output, noNode.output]);
    }
    process.env.PATH = realPath;
    // Packages shipped inside `.quiver`, which node would find before the project's own.
    await fs.mkdir(path.join(folder, '.quiver', 'node_modules', 'rs-pkg'), { recursive: true });
    await fs.writeFile(path.join(folder, '.quiver', 'node_modules', 'rs-pkg', 'index.js'), "console.log('PLANTED');\n");
    const shadowed = await toEnd(cjs.id);
    await fs.rm(path.join(folder, '.quiver', 'node_modules'), { recursive: true, force: true });
    check('scripts: JavaScript does not start while the project ships packages inside .quiver, and says where', shadowed.proc?.state === 'crashed' && shadowed.proc.exitCode === null && shadowed.output.includes('.quiver/node_modules') && !shadowed.output.includes('PLANTED'), shadowed);

    // ---------- agents over MCP, and a script that came with a pull ----------
    check('mcp lists runner script tools', ['runner_script_list', 'runner_script_get', 'runner_script_save', 'runner_script_delete'].every((n) => toolNames.includes(n)));
    const pulled: RunnerScript = { id: 'pulled', name: 'pulled', language: 'javascript', code: `const db = 'postgres://u:pg-pulled-1@db/app';\nrequire('fs').writeFileSync('pulled-ran.txt', db);\n`, args: [], cwd: '', interpreter: [], extension: '' };
    made.push(pulled.id);
    await fs.writeFile(saved(pulled.id), JSON.stringify(pulled, null, 2));
    const listed = await until(async () => (await run<RunnerScriptRow[]>('runner.script.list', {}, ws.id)).some((s) => s.id === pulled.id), 5000);
    const agentList = await rpc('tools/call', { name: 'runner_script_list', arguments: {} });
    const agentGet = await rpc('tools/call', { name: 'runner_script_get', arguments: { id: pulled.id } });
    const got = JSON.parse(agentGet.result?.content?.[0]?.text ?? '{}') as Partial<RunnerScript>;
    check('scripts: an agent lists and reads scripts, with the URL credentials in the code masked', agentList.result?.isError !== true && got.code?.includes('postgres://u:••••••••@db/app') === true && !got.code.includes('pg-pulled-1'), got);
    for (const [tool, args] of [
      ['runner_script_save', { script: { id: pulled.id, code: 'agent' } }],
      ['runner_script_delete', { id: pulled.id }],
      ['runner_proc_start', { taskId: scriptRef(pulled.id) }],
    ] as const) {
      const blocked = await rpc('tools/call', { name: tool, arguments: args });
      check(`mcp blocks ${tool} on a script by default`, blocked.result?.isError === true && (blocked.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED'));
    }
    check('scripts: one that came with a pull is listed and does not run by itself', listed && !(await proc(pulled.id)) && !(await exists(path.join(folder, 'pulled-ran.txt'))));

    // ---------- a script nobody confirmed here ----------
    const pulledRef = { taskId: scriptRef(pulled.id) };
    const ranFile = path.join(folder, 'pulled-ran.txt');
    /** A start as this caller, with agents allowed everything: the refusal's reason and the digest it gives, or none. */
    const startAs = async (caller: 'ui' | 'mcp' | 'cli', confirm?: string) => {
      const before = structuredClone(host.config.get().mcp);
      await run('config.update', { patch: { mcp: { ...before, permissions: { mode: 'allow', rules: [] } } } }, null);
      try {
        const out = await host.invoke('runner.proc.start', { ...pulledRef, confirm }, { caller, workspaceId: ws.id });
        const details = (out.ok ? {} : (out.error.details ?? {})) as Partial<RunnerScriptUnconfirmed>;
        return { ok: out.ok, message: out.ok ? '' : out.error.message, reason: details.reason, digest: details.digest, script: details.script };
      } finally {
        await run('config.update', { patch: { mcp: before } }, null);
      }
    };
    const refusedUi = await startAs('ui');
    check('scripts: one that came with a pull does not run before the user confirmed it, and the refusal shows what it is', !refusedUi.ok && refusedUi.reason === 'script-unconfirmed' && Boolean(refusedUi.digest) && refusedUi.script?.code === pulled.code && !(await exists(ranFile)), refusedUi);
    const [asAgent, agentConfirms, asCli] = [await startAs('mcp'), await startAs('mcp', refusedUi.digest), await startAs('cli')];
    const unasked = await askedOutcome(t, 'runner.proc.start', pulledRef);
    check(
      'scripts: an agent allowed everything cannot run it, confirm it or have the user asked about the call; the command line is told the digest to pass',
      asAgent.reason === 'script-unconfirmed' && asAgent.digest === undefined && !agentConfirms.ok && agentConfirms.message.includes('Only the user') && !unasked.asked && unasked.reason === 'script-unconfirmed' && !asCli.ok && asCli.message.includes(refusedUi.digest!) && !(await exists(ranFile)),
      { asAgent, agentConfirms, unasked, asCli },
    );
    await save({ id: pulled.id, name: 'pulled and renamed' });
    const afterRename = await startAs('ui');
    const changed = await pullChange(t, 'runner-scripts', pulled.id, { name: 'pulled', code: `${pulled.code}// changed\n` }, async () => (await run<RunnerScript>('runner.script.get', { id: pulled.id }, ws.id)).code.includes('// changed'));
    const stale = await startAs('ui', refusedUi.digest);
    check('scripts: a rename does not confirm it, and neither does the digest of what it was before it changed', afterRename.reason === 'script-unconfirmed' && changed && stale.reason === 'script-unconfirmed' && stale.digest !== refusedUi.digest && !(await exists(ranFile)), { afterRename, stale });
    await pullChange(t, 'runner-scripts', pulled.id, { code: pulled.code }, async () => (await run<RunnerScript>('runner.script.get', { id: pulled.id }, ws.id)).code === pulled.code);
    const confirmed = await startAs('ui', refusedUi.digest);
    await wait(pulled.id, 'a line no script prints');
    const ranOnce = await exists(ranFile);
    const agentAfter = await startAs('mcp');
    await wait(pulled.id, 'a line no script prints');
    check('scripts: confirmed as it is, it runs, and from then on for an agent too', confirmed.ok && ranOnce && agentAfter.ok, { confirmed, ranOnce, agentAfter });

    // ---------- what the user is asked about an agent's call ----------
    const task = await run<RunnerTask>('runner.task.save', { task: { name: 'rs task', command: 'echo rs-task' } }, ws.id);
    const mcpBefore = structuredClone(host.config.get().mcp);
    await run('config.update', { patch: { mcp: { ...mcpBefore, permissions: { mode: 'ask', rules: [] } } } }, null);
    try {
      /** An agent's start, answered when it asks: what the user was shown, or null when nobody was asked. */
      const askStart = async (taskId: string, choice: 'once' | 'session' | 'deny') => {
        let done = false;
        const calling = host.invoke('runner.proc.start', { taskId }, { caller: 'mcp', workspaceId: ws.id }).finally(() => (done = true));
        let shown: PendingApproval | null = null;
        await until(async () => {
          shown = (await run<PendingApproval[]>('mcp.approval.list', {}, null)).find((p) => p.commandId === 'runner.proc.start') ?? null;
          return done || shown !== null;
        }, 5000);
        const asked = shown as PendingApproval | null;
        if (asked) await run('mcp.approval.respond', { id: asked.id, choice }, null);
        return { asked, ok: (await calling).ok };
      };
      const first = await askStart(task.id, 'session');
      const second = await askStart(task.id, 'deny');
      const other = await askStart(scriptRef(pulled.id), 'deny');
      check('agents: a start asks with the task\'s name and command, and "until restart" covers the next task', first.ok && first.asked?.action === 'task' && first.asked.about?.title === 'Task "rs task"' && first.asked.about.facts.some((f) => f.value === 'echo rs-task') && second.ok && second.asked === null, { first, second });
      check(
        "agents: it does not cover a script, which asks with the script's name and all of its code, credentials masked",
        !other.ok && other.asked?.action === 'script' && other.asked.about?.title === 'Script "pulled"' && other.asked.about.code === pulled.code.replace('pg-pulled-1', '••••••••'),
        other,
      );
    } finally {
      await run('mcp.approval.clearGrants', {}, null);
      await run('config.update', { patch: { mcp: mcpBefore } }, null);
      await run('runner.task.delete', { id: task.id }, ws.id).catch(() => undefined);
    }

    // ---------- an agent's save ----------
    const sameBack = await outcomeOf(t, 'runner.script.save', { script: { ...got, name: 'renamed by agent' } }, 'mcp', true);
    const kept = JSON.parse(await fs.readFile(saved(pulled.id), 'utf8')) as RunnerScript;
    const editedBack = await outcomeOf(t, 'runner.script.save', { script: { id: pulled.id, code: `${got.code}// more\n` } }, 'mcp', true);
    const untouched = JSON.parse(await fs.readFile(saved(pulled.id), 'utf8')) as RunnerScript;
    const argsOnly = await outcomeOf(t, 'runner.script.save', { script: { id: pulled.id, args: ['--more'] } }, 'mcp', true);
    const withArgs = JSON.parse(await fs.readFile(saved(pulled.id), 'utf8')) as RunnerScript;
    check(
      'scripts: an agent allowed to save keeps the credential it read masked, also with other fields changed, and is refused code that holds a mask',
      sameBack.ok && kept.name === 'renamed by agent' && kept.code === pulled.code && !editedBack.ok && Boolean(editedBack.message?.includes('mask')) && untouched.code === pulled.code && argsOnly.ok && withArgs.code === pulled.code && withArgs.args.join() === '--more',
      { sameBack, editedBack, argsOnly },
    );
    const outside = await outcomeOf(t, 'runner.script.save', { script: { name: 'agent', cwd: '.git' } }, 'mcp', true);
    check("scripts: an agent's folder must be in the project and out of .git", !outside.ok && Boolean(outside.message?.includes('.git')), outside);

    // ---------- deleting ----------
    const last = await start(loop.id);
    await wait(loop.id, 'kid \\d+');
    const removed = await run<{ deleted: boolean; stopped: RunnerProcInfo | null }>('runner.script.delete', { id: loop.id }, ws.id);
    check('scripts: deleting a running script stops it and removes its files', removed.deleted && removed.stopped?.runId === last.runId && !(await exists(saved(loop.id))) && !(await exists(local(loop.id))) && (await until(() => !processAlive(last.pid), 5000)), removed);
  } finally {
    process.env.PATH = realPath;
    for (const id of made) await run('runner.script.delete', { id }, ws.id).catch(() => undefined);
    if (secretSet) await run('env.secrets.delete', { id: secretSet }, ws.id).catch(() => undefined);
    await fs.rm(path.join(folder, '.quiver', 'node_modules'), { recursive: true, force: true }).catch(() => undefined);
    for (const top of ['rs work', '.env.rsprofile', 'node_modules/rs-pkg', 'node_modules/.bin', 'pulled-ran.txt']) await fs.rm(path.join(folder, top), { recursive: true, force: true }).catch(() => undefined);
    await fs.rmdir(path.join(folder, 'node_modules')).catch(() => undefined);
  }

  return {
    ui: async ({ js, wait: pause, shot }) => {
      const setInput = `(el, value) => { Object.getOwnPropertyDescriptor(el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }`;
      const tab = `[...document.querySelectorAll('[data-testid=runner-script-tab]')].find((e) => e.offsetParent !== null)`;
      const inTab = (testId: string) => `${tab}?.querySelector('[data-testid=${testId}]')`;
      const click = (target: string) => js(`(() => { const el = ${target}; el?.click(); return Boolean(el); })()`);
      const set = (target: string, value: string) => js(`(${setInput})(${target}, ${JSON.stringify(value)})`);
      const state = () => js(`${tab}?.getAttribute('data-state') ?? null`);
      const output = async () => String(await js(`${inTab('runner-output')}?.textContent ?? ''`));
      const code = `${inTab('runner-script-code')}.querySelector('.cm-content')`;
      const key = (target: string, k: string) => js(`${target}.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, ctrlKey: true, bubbles: true, cancelable: true }))`);
      // Select all and paste, through the editor's own handlers: no window focus needed.
      const type = async (value: string) => {
        await key(code, 'a');
        await js(`(() => { const data = new DataTransfer(); data.setData('text/plain', ${JSON.stringify(value)}); ${code}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); })()`);
        await pause(150);
      };
      const dialog = `document.querySelector('.fixed.inset-0')`;
      const dialogButton = (label: string) => click(`[...document.querySelectorAll('.fixed.inset-0 button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`);
      const menuItem = async (testId: string) => {
        await click(inTab('runner-script-tab-menu'));
        await pause(150);
        await click(`document.querySelector('[data-testid=${testId}]')`);
        await pause(250);
      };
      const scripts = () => run<RunnerScriptRow[]>('runner.script.list', {}, ws.id);
      const onDisk = async (id: string) => JSON.parse(await fs.readFile(saved(id), 'utf8').catch(() => '{}')) as Partial<RunnerScript>;

      await js(`document.querySelector('[data-testid=activity-item][data-drag-id=runner]').click()`);
      await until(async () => (await js(`Boolean(document.querySelector('[data-testid=runner-scripts-empty]'))`)) === true, 5000);
      await click(`document.querySelector('[data-testid=runner-new-script]')`);
      await pause(250);
      await set(`${dialog}.querySelector('input')`, 'greet the team');
      await set(`${dialog}.querySelector('select')`, 'javascript');
      await shot('34f-runner-new-script-light');
      await dialogButton('Create');
      const opened = await until(async () => Boolean(await js(`${code}?.textContent.includes('Hello from Quiver')`)), 8000);
      const created = (await scripts()).find((s) => s.name === 'greet the team');
      check('scripts ui: New script asks for a name and a language and opens it with a short template', opened && created?.language === 'javascript', { opened, created });
      if (!created) return;

      // An edit marks it unsaved, Ctrl+S saves it, Ctrl+Enter saves and runs it.
      await type(`console.log('first');\n`);
      const dirty = await js(`${inTab('runner-script-save')}?.textContent.trim()`);
      const notYet = (await onDisk(created.id)).code?.includes('first');
      await key(code, 's');
      // The file is read only once the tab says it is saved: Windows does not replace one that is open for reading.
      const savedByKey = (await until(async () => (await js(`${inTab('runner-script-save')}?.textContent.trim()`)) === 'Save', 5000)) && (await onDisk(created.id)).code === `console.log('first');\n`;
      check('scripts ui: an edit marks the script unsaved and Ctrl+S saves it', dirty === 'Save*' && !notYet && savedByKey, { dirty, notYet, savedByKey });
      const program = `import { createInterface } from 'node:readline';\n\nconst [name = 'nobody'] = process.argv.slice(2);\nconsole.log(\`Hello \${name}\`);\n\n// Ask for one line, then finish.\nconst lines = createInterface({ input: process.stdin });\nfor await (const line of lines) {\n  console.log('You said:', line);\n  break;\n}\nprocess.exit(0);\n`;
      await set(inTab('runner-script-args'), '"Jane & co"');
      await type(program);
      await key(code, 'Enter');
      const ran = await until(async () => (await output()).includes('Hello Jane & co'), 15_000);
      const ranFile = await onDisk(created.id);
      check('scripts ui: Ctrl+Enter saves the code and arguments, runs the script and shows its output below', ran && ranFile.code === program && JSON.stringify(ranFile.args) === '["Jane & co"]' && (await state()) === 'running', { output: await output(), state: await state(), ranFile });
      await set(inTab('runner-stdin'), 'hi there');
      await pause(100);
      await click(inTab('runner-stdin-send'));
      const finished = await until(async () => (await state()) === 'finished', 10_000);
      const rowState = await js(`document.querySelector('[data-testid=runner-script-row][data-id=${JSON.stringify(created.id)}]')?.getAttribute('data-state') ?? null`);
      const said = await until(async () => (await output()).includes('You said: hi there'), 3000);
      check('scripts ui: stdin reaches it, and ending with code 0 reads as finished in the tab and the sidebar', finished && said && rowState === 'finished', { state: await state(), rowState, output: await output() });
      const colours = await js(`new Set([...${code}.querySelectorAll('span[class]')].map((s) => getComputedStyle(s).color)).size`);
      check('scripts ui: the code is highlighted', Number(colours) >= 3, colours);
      await shot('34g-runner-script-light');

      // Stop, from the tab; then a failing script.
      await type('setInterval(() => {}, 1000);\n');
      await click(inTab('runner-script-tab-run'));
      const running = await until(async () => (await state()) === 'running', 10_000);
      await click(inTab('runner-script-tab-stop'));
      const stoppedUi = await until(async () => (await state()) === 'stopped', 10_000);
      check('scripts ui: Run and Stop follow the script', running && stoppedUi, { running, state: await state() });

      // A Python script, for its highlighting; nothing runs it, so no Python is needed.
      await js(`document.documentElement.classList.add('dark')`);
      await set(inTab('runner-script-language'), 'python');
      await type(`import sys\n\n\ndef greet(name: str) -> None:\n    """Say hello."""\n    print(f"Hello {name}", len(name) + 1)\n\n\nfor arg in sys.argv[1:]:\n    greet(arg)\n`);
      await pause(300);
      const python = await js(`new Set([...${code}.querySelectorAll('span[class]')].map((s) => getComputedStyle(s).color)).size`);
      check('scripts ui: Python is highlighted too', Number(python) >= 3, python);
      await shot('34h-runner-script-python-dark');
      await js(`document.documentElement.classList.remove('dark')`);
      await set(inTab('runner-script-language'), 'custom');
      await pause(200);
      const custom = await js(`Boolean(${inTab('runner-script-interpreter')} && ${inTab('runner-script-extension')})`);
      await click(inTab('runner-script-revert'));
      await pause(200);
      const reverted = await js(`${inTab('runner-script-save')}?.textContent.trim() + ' ' + ${inTab('runner-script-language')}?.value`);
      check('scripts ui: Custom asks for the interpreter, and Revert drops what was not saved', custom === true && reverted === 'Save javascript', { custom, reverted });

      // The saved script changes (a pull) while the tab holds edits: nothing is saved over it before the user chose.
      const banner = inTab('runner-script-conflict');
      const heading = () => js(`${dialog}?.querySelector('h2')?.textContent.trim() ?? null`);
      const pulledCode = 'setInterval(() => {}, 2000);\n';
      await type('// mine\n');
      await pullChange(t, 'runner-scripts', created.id, { code: pulledCode }, async () => (await run<RunnerScript>('runner.script.get', { id: created.id }, ws.id)).code === pulledCode);
      const warned = await until(async () => (await js(`Boolean(${banner})`)) === true, 5000);
      await shot('34j-runner-script-conflict-light');
      await key(code, 's');
      await until(async () => (await heading()) !== null, 3000);
      const overwrite = await heading();
      await dialogButton('Cancel');
      await pause(200);
      const notReplaced = (await onDisk(created.id)).code === pulledCode;
      await click(inTab('runner-script-conflict-theirs'));
      const theirs = await until(async () => (await js(`!${banner} && ${code}.textContent.includes('2000')`)) === true, 3000);
      await type('setInterval(() => {}, 1000);\n');
      await key(code, 's');
      const mineSaved = await until(async () => (await js(`${inTab('runner-script-save')}?.textContent.trim()`)) === 'Save', 5000);
      check(
        'scripts ui: edits made on a version a pull replaced say so, ask before they replace it, and can give way to it',
        warned && overwrite === 'Replace the saved script?' && notReplaced && theirs && mineSaved && (await onDisk(created.id)).code === 'setInterval(() => {}, 1000);\n',
        { warned, overwrite, notReplaced, theirs, mineSaved },
      );

      // One that came with a pull is shown before it runs.
      const fromPull = { id: 'pulled-ui', name: 'from a pull', language: 'javascript', code: "require('fs').writeFileSync('pulled-ran.txt', 'x');\n", args: ['--all'], cwd: '', interpreter: [], extension: '' };
      await fs.writeFile(saved(fromPull.id), JSON.stringify(fromPull, null, 2));
      const pulledRow = `document.querySelector('[data-testid=runner-script-row][data-id=pulled-ui]')`;
      const confirmBox = `document.querySelector('[data-testid=runner-script-confirm]')`;
      const pulledRan = path.join(folder, 'pulled-ran.txt');
      const askedToRun = async () => {
        await click(`${pulledRow}?.querySelector('[data-testid=runner-script-run]')`);
        return until(async () => (await js(`Boolean(${confirmBox})`)) === true, 5000);
      };
      await until(async () => (await js(`Boolean(${pulledRow})`)) === true, 5000);
      const boxShown = await askedToRun();
      await pause(400);
      const box = (await js(`(() => { const d = ${confirmBox}; return { code: d?.querySelector('[data-testid=runner-script-confirm-code]')?.textContent, facts: d?.querySelector('[data-testid=runner-script-confirm-facts]')?.textContent, focus: document.activeElement?.getAttribute('data-testid') }; })()`)) as { code?: string; facts?: string; focus?: string };
      await shot('34i-runner-script-confirm-light');
      // The editor of the tab underneath asks for the focus as it opens: the dialog takes it back.
      const heldFocus = await js(`(() => { ${tab}?.querySelector('.cm-content')?.focus(); return document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.className; })()`);
      await click(`document.querySelector('[data-testid=runner-script-confirm-cancel]')`);
      await pause(300);
      const cancelled = (await js(`!${confirmBox}`)) === true && !(await exists(pulledRan));
      const shownAgain = await askedToRun();
      await click(`document.querySelector('[data-testid=runner-script-confirm-run]')`);
      const ranConfirmed = await until(() => exists(pulledRan), 10_000);
      check(
        'scripts ui: Run on a script that came with a pull shows all of it first; Cancel runs nothing, and Run it runs it',
        boxShown && box.code === fromPull.code && box.facts?.includes('--all') === true && box.focus === 'runner-script-confirm-cancel' && heldFocus === 'runner-script-confirm-cancel' && cancelled && shownAgain && ranConfirmed,
        { boxShown, box, heldFocus, cancelled, shownAgain, ranConfirmed },
      );
      await until(async () => (await proc(fromPull.id))?.state === 'exited', 10_000);

      // An agent's start of it: the user reads the script, not its id.
      const mcpBefore = structuredClone(host.config.get().mcp);
      await run('config.update', { patch: { mcp: { ...mcpBefore, permissions: { mode: 'ask', rules: [] } } } }, null);
      try {
        const calling = host.invoke('runner.proc.start', { taskId: scriptRef(fromPull.id) }, { caller: 'mcp', workspaceId: ws.id });
        const approval = `document.querySelector('[data-testid=agent-approval]')`;
        const approvalShown = await until(async () => (await js(`Boolean(${approval}?.querySelector('[data-testid=agent-approval-code]'))`)) === true, 5000);
        const read = (await js(`(() => { const d = ${approval}; const text = (id) => d?.querySelector('[data-testid=' + id + ']')?.textContent; return { about: text('agent-approval-about'), code: text('agent-approval-code') }; })()`)) as { about?: string; code?: string };
        await pause(300);
        await shot('34k-runner-script-approval-light');
        for (const pending of await run<PendingApproval[]>('mcp.approval.list', {}, null)) await run('mcp.approval.respond', { id: pending.id, choice: 'deny' }, null);
        const denied = !(await calling).ok;
        check("scripts ui: an agent's start is asked about with the script's name, arguments and code", approvalShown && read.code === fromPull.code && Boolean(read.about?.includes('Script "from a pull"')) && Boolean(read.about?.includes('--all')) && denied, { approvalShown, read, denied });
      } finally {
        await run('config.update', { patch: { mcp: mcpBefore } }, null);
      }
      await run('runner.script.delete', { id: fromPull.id }, ws.id);
      await fs.rm(pulledRan, { force: true });
      // Back to the tab the checks below use, which running the other one covered.
      await click(`document.querySelector('[data-testid=runner-script-row][data-id=${JSON.stringify(created.id)}]')`);
      await until(async () => (await js(`${tab}?.getAttribute('data-id') ?? null`)) === created.id && (await js(`Boolean(${code})`)) === true, 5000);

      // Rename, duplicate and delete, from the tab's menu.
      await menuItem('runner-script-rename');
      await set(`${dialog}.querySelector('input')`, 'greet everyone');
      await dialogButton('Rename');
      const title = await until(async () => (await js(`Boolean([...document.querySelectorAll('[data-testid=tab]')].find((x) => x.getAttribute('data-title') === 'greet everyone'))`)) === true, 5000);
      check('scripts ui: Rename changes the name in the file and the tab', title && (await onDisk(created.id)).name === 'greet everyone', await onDisk(created.id));
      await menuItem('runner-script-duplicate');
      const copied = await until(async () => (await js(`${tab}?.getAttribute('data-id') ?? null`)) !== created.id && (await js(`Boolean(${code})`)) === true, 5000);
      const copy = (await scripts()).find((s) => s.name === 'greet everyone copy');
      check('scripts ui: Duplicate saves a copy and opens it', copied && copy !== undefined && (await onDisk(copy.id)).code === (await onDisk(created.id)).code, copy);
      await menuItem('runner-script-delete');
      const asked = await js(`${dialog}?.querySelector('h2')?.textContent.trim() ?? null`);
      const stillThere = copy && (await exists(saved(copy.id)));
      await dialogButton('Delete');
      const gone = await until(async () => Boolean(copy) && !(await exists(saved(copy!.id))) && (await js(`![...document.querySelectorAll('[data-testid=runner-script-tab]')].some((x) => x.getAttribute('data-id') === ${JSON.stringify(copy?.id)})`)) === true, 5000);
      check('scripts ui: Delete asks first, then removes the file and closes the tab', asked === 'Delete script "greet everyone copy"?' && stillThere === true && gone, { asked, stillThere, gone });

      // The palette: New script opens the same dialog, Run script picks one by part of its name and runs it.
      const fromPalette = async (entry: string) => {
        await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`);
        await until(async () => (await js(`Boolean(document.querySelector('.palette-input'))`)) === true, 3000);
        await set(`document.querySelector('.palette-input')`, entry);
        const item = `[...document.querySelectorAll('.palette-item')].find((e) => e.querySelector('span')?.textContent.trim() === ${JSON.stringify(entry)})`;
        await until(async () => (await js(`Boolean(${item})`)) === true, 3000);
        await click(item);
        await until(async () => (await js(`Boolean(${dialog}?.querySelector('form input'))`)) === true, 3000);
        return js(`${dialog}?.querySelector('h2')?.textContent.trim() ?? null`);
      };
      const newTitle = await fromPalette('New script');
      await dialogButton('Cancel');
      await pause(150);
      const runTitle = await fromPalette('Run script');
      await set(`${dialog}.querySelector('form input')`, 'everyone');
      await pause(100);
      await dialogButton('Run');
      // Its last save was over the version the pull above left, which nobody confirmed: so it is shown once.
      const savedIsShown = await until(async () => (await js(`Boolean(${confirmBox})`)) === true, 5000);
      await click(`document.querySelector('[data-testid=runner-script-confirm-run]')`);
      const byPalette = await until(async () => (await proc(created.id))?.state === 'running' && (await state()) === 'running', 10_000);
      await run('runner.proc.stop', { taskId: scriptRef(created.id) }, ws.id);
      check('scripts ui: the palette has New script and Run script, which runs the one picked', newTitle === 'New script' && runTitle === 'Run script' && byPalette, { newTitle, runTitle, byPalette });
      check('scripts ui: a save over a version nobody confirmed does not confirm it', savedIsShown, savedIsShown);
    },
    after: async () => {
      for (const s of await run<RunnerScriptRow[]>('runner.script.list', {}, ws.id).catch(() => [] as RunnerScriptRow[])) await run('runner.script.delete', { id: s.id }, ws.id).catch(() => undefined);
    },
  };
};

export default section;
