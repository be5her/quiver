import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scriptRef, type RunnerOutputChunk, type RunnerProcInfo, type RunnerScript, type RunnerScriptRow, type RunnerWaitResult } from '@quiver/core';
import { whichProgram } from '@quiver/core/node';
import { outcomeOf, processAlive, until, type SmokeSection } from '../../part';

const exists = (file: string) => fs.stat(file).then(() => true, () => false);

/** Arguments that a shell would split, expand, redirect or run. */
const NASTY = ['two words', '& echo pwned', '"quoted"', '%PATH%', '$HOME', '`id`', '; exit 9', '| more', 'back\\slash\\', '', "it's", '^caret', '*'];

/** What a script prints between markers, as JSON. */
const REPORT = (value: string) => `console.log('<<' + JSON.stringify(${value}) + '>>');\n`;

// Scripts written in Quiver: saved as one committed file, run by their interpreter without a shell through the same
// supervisor as tasks. Node comes from PATH, where npm needs it to start the smoke; Python is stood in for by a copy
// of node named python, and the custom interpreter is node by its full path.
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
  await fs.writeFile(path.join(folder, '.env.rsprofile'), 'RS_TOKEN=rs-secret-12345\n');
  const node = whichProgram('node')!;
  const byPath = { language: 'custom' as const, interpreter: [node], extension: 'cjs', envProfile: 'rsprofile' };
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-smoke-scripts-'));
  const realPath = process.env.PATH;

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
console.log('kid ' + kid.pid + ' token ' + process.env.RS_TOKEN);
process.stdin.on('data', (d) => { const line = String(d).trim(); if (line === 'end') process.exit(4); console.log('echo ' + line); });
`,
    });
    const looping = await start(loop.id);
    await wait(loop.id, 'kid \\d+');
    const again = await start(loop.id);
    await run('runner.proc.input', { taskId: scriptRef(loop.id), text: 'hello script\n' }, ws.id);
    const echoed = await wait(loop.id, '^echo hello script$');
    check('scripts: a custom interpreter runs the script, starting it again leaves it alone, and stdin reaches it', again.runId === looping.runId && echoed.matched, echoed);
    const printed = await text(loop.id);
    const agentPrinted = await outcomeOf(t, 'runner.proc.output', { taskId: scriptRef(loop.id), after: 0, limit: 100 }, 'mcp');
    check("scripts: the env profile reaches it, and an agent reading the output gets the profile's secrets masked", printed.includes('token rs-secret-12345') && agentPrinted.ok && JSON.stringify(agentPrinted.result).includes('token ••••') && !JSON.stringify(agentPrinted.result).includes('rs-secret-12345'), agentPrinted);
    const kid = Number(/kid (\d+)/.exec(printed)?.[1]);
    const stopped = await run<RunnerProcInfo>('runner.proc.stop', { taskId: scriptRef(loop.id) }, ws.id);
    check('scripts: stop ends it with everything it started, as stopped and not as a crash', stopped.state === 'exited' && stopped.stopped === true && (await until(() => !processAlive(kid) && !processAlive(looping.pid), 5000)), { stopped, kid });
    await start(loop.id);
    await wait(loop.id, 'kid \\d+');
    await run('runner.proc.input', { taskId: scriptRef(loop.id), text: 'end\n' }, ws.id);
    const failed = await wait(loop.id, 'a line no script prints');
    check('scripts: a non-zero exit is a crash with its code', failed.proc?.state === 'crashed' && failed.proc.exitCode === 4 && !failed.proc.stopped, failed.proc);

    // ---------- interpreters that are missing, planted or stood in for ----------
    const missing = await add({ name: 'missing', language: 'custom', interpreter: ['quiver-no-such-lang', '-x'], code: 'x' });
    const missingRun = await toEnd(missing.id);
    check('scripts: a missing interpreter fails the start and says which', missingRun.proc?.state === 'crashed' && missingRun.proc.exitCode === null && missingRun.output.includes('The interpreter quiver-no-such-lang was not found on PATH'), missingRun);
    const exe = process.platform === 'win32' ? 'python.exe' : 'python3';
    const copyAs = (to: string) => (process.platform === 'win32' ? fs.link(node, to).catch(() => fs.copyFile(node, to)) : fs.symlink(node, to));
    const planted = path.join(folder, 'node_modules', '.bin');
    await fs.mkdir(planted, { recursive: true });
    await copyAs(path.join(temp, exe));
    await fs.writeFile(path.join(planted, exe), 'not a program', { mode: 0o755 });
    const python = await add({ name: 'python', language: 'python', code: REPORT('[process.execPath, process.env.PYTHONUNBUFFERED, process.env.PYTHONPATH, __filename]') });
    process.env.PATH = [planted, '.', temp].join(path.delimiter);
    const pythonRun = await toEnd(python.id);
    const [program, unbuffered, modules, ranFile] = (pythonRun.report ?? []) as string[];
    check(
      'scripts: Python runs with the one on PATH, not one planted in the project, unbuffered and with the folder on its module path',
      pythonRun.proc?.state === 'exited' && (process.platform !== 'win32' || path.basename(program) === exe) && unbuffered === '1' && modules?.split(path.delimiter)[0] === path.resolve(ws.path) && path.basename(ranFile) === 'script.py',
      pythonRun,
    );
    if (process.platform === 'win32') {
      // Elsewhere the usual install folders are searched whatever PATH says.
      process.env.PATH = planted;
      const [noPython, noNode] = [await toEnd(python.id), await toEnd(cjs.id)];
      check('scripts: without Python or Node the output says what to install', noPython.output.includes('python.org') && noPython.proc?.state === 'crashed' && noNode.output.includes('nodejs.org') && noNode.proc?.state === 'crashed', [noPython.output, noNode.output]);
    }
    process.env.PATH = realPath;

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
    const sameBack = await outcomeOf(t, 'runner.script.save', { script: { ...got, name: 'renamed by agent' } }, 'mcp', true);
    const kept = JSON.parse(await fs.readFile(saved(pulled.id), 'utf8')) as RunnerScript;
    const editedBack = await outcomeOf(t, 'runner.script.save', { script: { ...got, code: `${got.code}// more\n` } }, 'mcp', true);
    const masked = JSON.parse(await fs.readFile(saved(pulled.id), 'utf8')) as RunnerScript;
    check(
      'scripts: an agent allowed to save keeps the masked credential with a rename, and loses it (and is told) with other code',
      sameBack.ok && kept.name === 'renamed by agent' && kept.code === pulled.code && editedBack.ok && !masked.code.includes('pg-pulled-1') && JSON.stringify((editedBack.result as { secretsDropped?: string[] }).secretsDropped) === '["code"]',
      { sameBack, editedBack },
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
    for (const top of ['rs work', '.env.rsprofile', 'node_modules/rs-pkg', 'node_modules/.bin', 'pulled-ran.txt']) await fs.rm(path.join(folder, top), { recursive: true, force: true }).catch(() => undefined);
    await fs.rmdir(path.join(folder, 'node_modules')).catch(() => undefined);
    await fs.rm(temp, { recursive: true, force: true }).catch(() => undefined);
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
      const byPalette = await until(async () => (await proc(created.id))?.state === 'running' && (await state()) === 'running', 10_000);
      await run('runner.proc.stop', { taskId: scriptRef(created.id) }, ws.id);
      check('scripts ui: the palette has New script and Run script, which runs the one picked', newTitle === 'New script' && runTitle === 'Run script' && byPalette, { newTitle, runTitle, byPalette });
    },
    after: async () => {
      for (const s of await run<RunnerScriptRow[]>('runner.script.list', {}, ws.id).catch(() => [] as RunnerScriptRow[])) await run('runner.script.delete', { id: s.id }, ws.id).catch(() => undefined);
    },
  };
};

export default section;
