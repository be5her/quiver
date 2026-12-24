import { promises as fs } from 'node:fs';
import path from 'node:path';
import { scriptRef, type PendingApproval, type RunnerOutputChunk, type RunnerProcInfo, type RunnerScript, type RunnerScriptRow, type RunnerScriptUnconfirmed, type RunnerWaitResult } from '@quiver/core';
import { askedOutcome, outcomeOf, processAlive, pullChange, until, type SmokeSection } from '../../part';

const exists = (file: string) => fs.stat(file).then(() => true, () => false);

/** Arguments that a shell would split, expand, redirect or run. */
const NASTY = ['two words', '& echo pwned', '"quoted"', '%PATH%', '$HOME', '`id`', '; exit 9', '| more', 'back\\slash\\', '', "it's", '^caret', '*'];

// Reports what reached it, then keeps running with a process of its own.
const REPORTING = `import { spawn } from 'node:child_process';
import pkg from 'rs-pkg';
const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
console.log('token ' + process.env.RS_TOKEN);
console.log('<<' + JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), pkg, kid: kid.pid }) + '>>');
`;

// Leaves a file behind when it runs, and holds a credential an agent must not read.
const PULLED = `const db = 'postgres://u:pg-pulled-1@db/app';\nrequire('fs').writeFileSync('pulled-ran.txt', db);\n`;

// Scripts written in Quiver: saved as one committed file, run by the Node on PATH without a shell, and not run at all
// while nobody here confirmed what a pull brought.
const section: SmokeSection = async (t) => {
  const { host, check, run, ws, folder } = t;
  const saved = (id: string) => path.join(folder, '.quiver', 'runner-scripts', `${id}.json`);
  const start = (id: string, confirm?: string) => run<RunnerProcInfo>('runner.proc.start', { taskId: scriptRef(id), confirm }, ws.id);
  const wait = (id: string, pattern: string) => run<RunnerWaitResult>('runner.proc.wait', { taskId: scriptRef(id), pattern, timeoutMs: 60_000 }, ws.id);
  const codeOf = async (id: string) => (await run<RunnerScript>('runner.script.get', { id }, ws.id)).code;
  const ranFile = path.join(folder, 'pulled-ran.txt');
  const planted = path.join(folder, 'node_modules', '.bin');
  const realPath = process.env.PATH;
  const inFolder = 'rs work/sub dir';

  await fs.mkdir(path.join(folder, inFolder), { recursive: true });
  await fs.mkdir(path.join(folder, 'node_modules', 'rs-pkg'), { recursive: true });
  await fs.mkdir(planted, { recursive: true });
  await fs.writeFile(path.join(folder, 'node_modules', 'rs-pkg', 'index.js'), "module.exports = 'from node_modules';\n");
  await fs.writeFile(path.join(planted, process.platform === 'win32' ? 'node.exe' : 'node'), 'not a program', { mode: 0o755 });
  await fs.writeFile(path.join(folder, '.env.rsprofile'), 'RS_TOKEN=rs-secret-12345\n');

  try {
    // ---------- saved, run and deleted ----------
    const name = 'a & b "c" %PATH% $(id)';
    const script = await run<RunnerScript>('runner.script.save', { script: { name, language: 'javascript', code: REPORTING, args: NASTY, cwd: `${inFolder}/`, envProfile: 'rsprofile' } }, ws.id);
    const file = JSON.parse(await fs.readFile(saved(script.id), 'utf8')) as RunnerScript;
    const row = (await run<RunnerScriptRow[]>('runner.script.list', {}, ws.id)).find((r) => r.id === script.id);
    check('scripts: a saved script is one committed file with its code, and the list leaves the code out', file.name === name && file.code === REPORTING && file.cwd === inFolder && JSON.stringify(file.args) === JSON.stringify(NASTY) && row?.name === name && !('code' in row), { file, row });

    process.env.PATH = [planted, '.', realPath].join(path.delimiter);
    const started = await start(script.id);
    process.env.PATH = realPath;
    await wait(script.id, '^<<.*>>$');
    const output = (await run<RunnerOutputChunk>('runner.proc.output', { taskId: scriptRef(script.id), after: 0, limit: 500 }, ws.id)).lines.map((l) => l.text);
    const report = JSON.parse(/<<(.*)>>/.exec(output.join('\n'))?.[1] ?? 'null') as { args: string[]; cwd: string; pkg: string; kid: number } | null;
    check('scripts: arguments with spaces and shell characters reach the script as they are', JSON.stringify(report?.args) === JSON.stringify(NASTY) && !output.includes('pwned'), output);
    check(
      "scripts: it runs in its folder with the project's packages, by the Node on PATH and not one the project ships in node_modules/.bin",
      report?.pkg === 'from node_modules' && (await fs.realpath(report.cwd)) === (await fs.realpath(path.join(folder, inFolder))),
      output,
    );
    const agentRead = await outcomeOf(t, 'runner.proc.output', { taskId: scriptRef(script.id), after: 0, limit: 500 }, 'mcp');
    check('scripts: a credential of the env profile reaches the script, and an agent reads it masked in the output', output.includes('token rs-secret-12345') && JSON.stringify(agentRead.result ?? '').includes('token ••••••••') && !JSON.stringify(agentRead).includes('rs-secret-12345'), { output, agentRead });
    const removed = await run<{ deleted: boolean; stopped: RunnerProcInfo | null }>('runner.script.delete', { id: script.id }, ws.id);
    const filesGone = !(await exists(saved(script.id))) && !(await exists(path.join(folder, '.quiver', 'local', 'scripts', script.id)));
    check('scripts: deleting a running script stops it with what it started and removes its files', removed.deleted && removed.stopped?.runId === started.runId && filesGone && Boolean(report?.kid) && (await until(() => !processAlive(started.pid) && !processAlive(report?.kid))), { removed, filesGone });

    // ---------- one that came with a pull ----------
    const pulled: RunnerScript = { id: 'pulled', name: 'pulled', language: 'javascript', code: PULLED, args: [], cwd: '', interpreter: [], extension: '' };
    await fs.mkdir(path.dirname(saved(pulled.id)), { recursive: true });
    await fs.writeFile(saved(pulled.id), JSON.stringify(pulled, null, 2));
    await until(async () => (await run<RunnerScriptRow[]>('runner.script.list', {}, ws.id)).some((s) => s.id === pulled.id));
    const ref = { taskId: scriptRef(pulled.id) };
    const refusal = async (confirm?: string) => {
      const out = await host.invoke('runner.proc.start', { ...ref, confirm }, { caller: 'ui', workspaceId: ws.id });
      return out.ok ? null : (out.error.details as Partial<RunnerScriptUnconfirmed> | undefined);
    };
    const shown = await refusal();
    const agents = [await outcomeOf(t, 'runner.proc.start', ref, 'mcp', true), await askedOutcome(t, 'runner.proc.start', ref)];
    const agentConfirms = await outcomeOf(t, 'runner.proc.start', { ...ref, confirm: shown?.digest }, 'mcp', true);
    const agentGets = await outcomeOf(t, 'runner.script.get', { id: pulled.id }, 'mcp');
    check(
      'scripts: one that came with a pull does not run: the user is shown its code to confirm, an agent allowed everything is refused, can not confirm it, nor have the user asked about the call',
      shown?.reason === 'script-unconfirmed' && shown.script?.code === PULLED && Boolean(shown.digest) && agents.every((a) => !a.ok && a.reason === 'script-unconfirmed') && !(agents[1] as { asked?: boolean }).asked && !agentConfirms.ok && Boolean(agentConfirms.message?.includes('Only the user')) && !(await exists(ranFile)),
      { shown, agents, agentConfirms },
    );
    check('scripts: an agent reads its code with the credentials in it masked', agentGets.ok && JSON.stringify(agentGets.result).includes('postgres://u:••••••••@db/app') && !JSON.stringify(agentGets.result).includes('pg-pulled-1'), agentGets);
    await start(pulled.id, shown?.digest);
    await wait(pulled.id, 'a line no script prints');
    const ran = await exists(ranFile);
    await fs.rm(ranFile, { force: true });
    const changed = await pullChange(t, 'runner-scripts', pulled.id, { code: `${PULLED}// changed\n` }, async () => (await codeOf(pulled.id)).includes('// changed'));
    const stale = await refusal(shown?.digest);
    check('scripts: confirmed as shown it runs, and once a pull changes it, it is refused again, also with the old confirmation', ran && changed && stale?.reason === 'script-unconfirmed' && stale.digest !== shown?.digest && !(await exists(ranFile)), { ran, changed, stale });
    await run('runner.script.delete', { id: pulled.id }, ws.id);
  } finally {
    process.env.PATH = realPath;
    for (const top of ['rs work', '.env.rsprofile', 'node_modules/rs-pkg', 'node_modules/.bin', 'pulled-ran.txt']) await fs.rm(path.join(folder, top), { recursive: true, force: true }).catch(() => undefined);
    await fs.rmdir(path.join(folder, 'node_modules')).catch(() => undefined);
  }

  return {
    ui: async ({ js, see, shot }) => {
      const tab = `[...document.querySelectorAll('[data-testid=runner-script-tab]')].find((e) => e.offsetParent !== null)`;
      const byId = (testId: string) => `document.querySelector('[data-testid=${testId}]')`;
      const inTab = (testId: string) => `${tab}?.querySelector('[data-testid=${testId}]')`;
      const click = (target: string) => js(`(() => { const el = ${target}; el?.click(); return Boolean(el); })()`);
      const set = (target: string, value: string) =>
        js(`(() => { const el = ${target}; Object.getOwnPropertyDescriptor(el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      const code = `${inTab('runner-script-code')}?.querySelector('.cm-content')`;
      const key = (k: string) => js(`${code}.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, ctrlKey: true, bubbles: true, cancelable: true }))`);
      // Select all and paste, through the editor's own handlers: no window focus needed.
      const type = async (value: string) => {
        await key('a');
        await js(`(() => { const data = new DataTransfer(); data.setData('text/plain', ${JSON.stringify(value)}); ${code}.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); })()`);
        await see(`${code}?.textContent.includes(${JSON.stringify(value.split('\n')[0])}) && ${inTab('runner-script-save')}?.textContent.trim() === 'Save*'`);
      };
      const outputHas = (text: string) => see(`${inTab('runner-output')}?.textContent.includes(${JSON.stringify(text)})`);
      const dialog = `document.querySelector('.fixed.inset-0')`;
      const dialogButton = (label: string) => click(`[...document.querySelectorAll('.fixed.inset-0 button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`);
      const onDisk = async (id: string) => JSON.parse(await fs.readFile(saved(id), 'utf8').catch(() => '{}')) as Partial<RunnerScript>;

      await click(`document.querySelector('[data-testid=activity-item][data-drag-id=runner]')`);
      await see(byId('runner-new-script'));
      await click(byId('runner-new-script'));
      await see(`${dialog}?.querySelector('select')`);
      await set(`${dialog}.querySelector('input')`, 'greet the team');
      await set(`${dialog}.querySelector('select')`, 'javascript');
      await dialogButton('Create');
      const opened = await see(`${code}?.textContent.includes('Hello from Quiver')`);
      const created = (await run<RunnerScriptRow[]>('runner.script.list', {}, ws.id)).find((s) => s.name === 'greet the team');
      check('scripts ui: New script asks for a name and a language and opens it with a short template', opened && created?.language === 'javascript', { opened, created });
      if (!created) return;

      const program = `import { createInterface } from 'node:readline';\n\nconst [name = 'nobody'] = process.argv.slice(2);\nconsole.log(\`Hello \${name}\`);\n\n// Ask for one line, then finish.\nconst lines = createInterface({ input: process.stdin });\nfor await (const line of lines) {\n  console.log('You said:', line);\n  break;\n}\nprocess.exit(0);\n`;
      await set(inTab('runner-script-args'), '"Jane & co"');
      await type(program);
      await key('Enter');
      const greeted = await outputHas('Hello Jane & co');
      const file = await onDisk(created.id);
      await set(inTab('runner-stdin'), 'hi there');
      await see(`${inTab('runner-stdin-send')}?.disabled === false`);
      await click(inTab('runner-stdin-send'));
      const finished = (await outputHas('You said: hi there')) && (await see(`${tab}?.getAttribute('data-state') === 'finished'`));
      check('scripts ui: Ctrl+Enter saves the code and arguments and runs the script, whose output shows below and which a line typed there reaches', greeted && file.code === program && JSON.stringify(file.args) === '["Jane & co"]' && finished, { greeted, finished, file });
      await shot('34g-runner-script-light');

      // The saved script changes (a pull) while the tab holds edits: nothing is saved over it before the user chose.
      const banner = inTab('runner-script-conflict');
      const pulledCode = `import { writeFileSync } from 'node:fs';\nwriteFileSync('pulled-ran.txt', 'postgres://u:pg-pulled-2@db/app');\n`;
      await type('// mine\n');
      await pullChange(t, 'runner-scripts', created.id, { code: pulledCode }, async () => (await codeOf(created.id)) === pulledCode);
      const warned = await see(`Boolean(${banner})`);
      await shot('34j-runner-script-conflict-light');
      await key('s');
      const asked = await see(`${dialog}?.querySelector('h2')?.textContent.trim() === 'Replace the saved script?'`);
      await dialogButton('Cancel');
      await see(`!${dialog}`);
      const notReplaced = (await onDisk(created.id)).code === pulledCode;
      await click(inTab('runner-script-conflict-theirs'));
      const theirs = await see(`!${banner} && ${code}?.textContent.includes('pulled-ran.txt')`);
      check('scripts ui: edits made on a version a pull replaced say so, ask before they replace it, and can give way to it', warned && asked && notReplaced && theirs, { warned, asked, notReplaced, theirs });

      // What the pull brought is shown before it runs.
      const confirmBox = byId('runner-script-confirm');
      const askToRun = async () => {
        await click(inTab('runner-script-tab-run'));
        // Cancel holds the focus, so an Enter meant for the editor runs nothing.
        return see(`${confirmBox} && document.activeElement?.getAttribute('data-testid') === 'runner-script-confirm-cancel'`);
      };
      const boxShown = await askToRun();
      const box = (await js(`({ code: ${byId('runner-script-confirm-code')}?.textContent, facts: ${byId('runner-script-confirm-facts')}?.textContent })`)) as { code?: string; facts?: string };
      await shot('34i-runner-script-confirm-light');
      await click(byId('runner-script-confirm-cancel'));
      await see(`!${confirmBox}`);
      const askedAgain = await askToRun();
      const cancelled = !(await exists(ranFile));
      await click(byId('runner-script-confirm-run'));
      const ranConfirmed = await until(() => exists(ranFile));
      check('scripts ui: Run on a script a pull changed shows all of it first; Cancel runs nothing, and Run it runs it', boxShown && box.code === pulledCode && Boolean(box.facts?.includes('Jane & co')) && askedAgain && cancelled && ranConfirmed, { boxShown, box, askedAgain, cancelled, ranConfirmed });
      await wait(created.id, 'a line no script prints');
      await fs.rm(ranFile, { force: true });

      // An agent's start of it: the user reads the script, not its id.
      const mcpBefore = structuredClone(host.config.get().mcp);
      await run('config.update', { patch: { mcp: { ...mcpBefore, permissions: { mode: 'ask', rules: [] } } } }, null);
      try {
        const calling = host.invoke('runner.proc.start', { taskId: scriptRef(created.id) }, { caller: 'mcp', workspaceId: ws.id });
        const approvalShown = await see(`${byId('agent-approval')}?.querySelector('[data-testid=agent-approval-code]')`);
        const read = (await js(`({ about: ${byId('agent-approval-about')}?.textContent, code: ${byId('agent-approval-code')}?.textContent })`)) as { about?: string; code?: string };
        await shot('34k-runner-script-approval-light');
        for (const pending of await run<PendingApproval[]>('mcp.approval.list', {}, null)) await run('mcp.approval.respond', { id: pending.id, choice: 'deny' }, null);
        const denied = !(await calling).ok && !(await exists(ranFile));
        check(
          "scripts ui: an agent's start asks with the script's name, arguments and code, credentials masked, and does not run once denied",
          approvalShown && read.code === pulledCode.replace('pg-pulled-2', '••••••••') && Boolean(read.about?.includes('Script "greet the team"')) && Boolean(read.about?.includes('Jane & co')) && denied,
          { approvalShown, read, denied },
        );
      } finally {
        await run('config.update', { patch: { mcp: mcpBefore } }, null);
      }
    },
    after: async () => {
      for (const s of await run<RunnerScriptRow[]>('runner.script.list', {}, ws.id).catch(() => [] as RunnerScriptRow[])) await run('runner.script.delete', { id: s.id }, ws.id).catch(() => undefined);
      await fs.rm(ranFile, { force: true });
    },
  };
};

export default section;
