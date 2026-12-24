import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { RunnerTask } from '@quiver/core';
import { findNode } from '../../fake-tsh';
import { freePort, until, type SmokeSection } from '../../part';

// A dev server stand-in for the panel: says "listening" in green once its port is open.
const FIXTURE = `
const port = Number(process.argv[2]);
require('net').createServer((s) => s.end()).listen(port, '127.0.0.1', () => console.log('\\u001b[32mlistening\\u001b[39m on ' + port));
`;

// The Runner panel: a task started in the sidebar and ready once its port opens (it has no ready pattern), the status
// bar's count, its coloured output and port link, Stop, the settings form, and a discovered Makefile target saved as a
// task and deleted again.
const section: SmokeSection = async ({ check, run, ws, folder }) => {
  const port = await freePort();
  await fs.writeFile(path.join(folder, 'runner-ui-fixture.cjs'), FIXTURE);
  await fs.writeFile(path.join(folder, 'Makefile'), 'ui-hello:\n\techo hello from make\n');
  const task = await run<RunnerTask>('runner.task.save', { task: { name: 'ui server', command: `"${findNode()}" runner-ui-fixture.cjs ${port}`, port } }, ws.id);
  const fileOf = (id: string) => path.join(folder, '.quiver', 'runner', `${id}.json`);
  const onDisk = async (id: string) => JSON.parse(await fs.readFile(fileOf(id), 'utf8').catch(() => 'null')) as RunnerTask | null;

  return {
    ui: async ({ js, see, shot }) => {
      const row = `document.querySelector('[data-testid=runner-task-row][data-id=${JSON.stringify(task.id)}]')`;
      const tab = `[...document.querySelectorAll('[data-testid=runner-task-tab]')].find((e) => e.offsetParent !== null)`;
      const inTab = (testId: string) => `${tab}?.querySelector('[data-testid=${testId}]')`;
      const click = (target: string) => js(`(() => { const el = ${target}; el?.click(); return Boolean(el); })()`);
      const set = (target: string, value: string) =>
        js(`(() => { const el = ${target}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      const statusItem = `document.querySelector('[data-testid=runner-status-item]')`;
      const dialog = `document.querySelector('.fixed.inset-0')`;
      const dialogButton = (label: string) => click(`[...document.querySelectorAll('.fixed.inset-0 button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`);

      await click(`document.querySelector('[data-testid=activity-item][data-drag-id=runner]')`);
      const idle = await see(`${row}?.getAttribute('data-state') === 'stopped' && !${statusItem}`);
      await click(`${row}?.querySelector('[data-testid=runner-task-start]')`);
      const ready = await see(`${row}?.getAttribute('data-state') === 'ready'`);
      const counted = await see(`${statusItem}?.getAttribute('data-count') === '1'`);
      const hint = String(await js(`${row}?.textContent.trim() ?? ''`));
      check('runner ui: Start in the sidebar runs the task, which is ready once its port opens; the row names the port and the status bar counts it', idle && ready && counted && hint.includes(`:${port}`), { idle, ready, counted, hint });

      await click(row);
      const printed = await see(`${inTab('runner-output')}?.textContent.includes('listening on ${port}')`);
      const shown = (await js(
        `(() => { const line = [...(${tab}?.querySelectorAll('[data-testid=runner-output-line]') ?? [])].find((l) => l.textContent.includes('listening on')); const link = ${inTab('runner-port-link')}; return { text: line?.textContent, colour: line?.querySelector('span')?.getAttribute('style'), link: link?.getAttribute('href'), target: link?.getAttribute('target') }; })()`,
      )) as { text?: string; colour?: string; link?: string; target?: string };
      check(
        'runner ui: the task tab draws the ANSI colours of the output and links the port, for the system browser',
        printed && shown.text === `listening on ${port}` && Boolean(shown.colour?.includes('var(--success)')) && shown.link === `http://localhost:${port}` && shown.target === '_blank',
        shown,
      );
      await shot('34a-runner-output-light');
      await click(inTab('runner-tab-stop'));
      const stopped = await see(`${tab}?.getAttribute('data-state') === 'stopped' && ${row}?.getAttribute('data-state') === 'stopped' && !${statusItem}`);
      check('runner ui: Stop in the tab stops the task, not as a crash, and the status bar item goes', stopped, stopped);

      await click(inTab('runner-view-settings'));
      await see(`${inTab('runner-editor')}?.offsetParent`);
      await set(inTab('runner-edit-name'), 'ui server edited');
      await set(inTab('runner-edit-port'), '4321');
      const unsaved = await see(`${inTab('runner-save')}?.textContent.trim() === 'Save*' && ${inTab('runner-editor')}?.offsetParent`);
      await shot('34d-runner-settings-light');
      await click(inTab('runner-save'));
      // The file is read only once the tab says it is saved: Windows does not replace one that is open for reading.
      const saved = await see(`${inTab('runner-save')}?.textContent.trim() === 'Save' && ${row}?.textContent.includes('ui server edited')`);
      const file = await onDisk(task.id);
      check("runner ui: the settings form saves to the task's file and keeps what it did not change", unsaved && saved && file?.name === 'ui server edited' && file.port === 4321 && file.command === task.command, { unsaved, saved, file });

      const discovered = `document.querySelector('[data-testid=runner-discovered-row][data-source=make][data-name=ui-hello]')`;
      const listed = await see(`${discovered}?.getAttribute('data-saved') === 'false'`);
      await click(`${discovered}?.querySelector('[data-testid=runner-discovered-save]')`);
      const marked = await see(`${discovered}?.getAttribute('data-saved') === 'true'`);
      const made = (await run<RunnerTask[]>('runner.task.list', {}, ws.id)).find((x) => x.command === 'make ui-hello');
      // Only on the saved target's own tab, so a wrong tab never deletes another task.
      const opened = Boolean(made) && (await see(`${tab}?.getAttribute('data-id') === ${JSON.stringify(made?.id)}`));
      check('runner ui: a discovered Makefile target is saved as a task from its row, marked saved and opened', listed && marked && made?.source === 'make' && opened, { listed, marked, made, opened });
      if (!made || !opened) return;

      const askDelete = async () => {
        await click(inTab('runner-delete'));
        return see(`${dialog}?.querySelector('h2')?.textContent.trim() === 'Delete task "ui-hello"?'`);
      };
      const asked = await askDelete();
      await dialogButton('Cancel');
      await see(`!${dialog}`);
      const askedAgain = await askDelete();
      const kept = Boolean(await onDisk(made.id));
      await dialogButton('Delete');
      const gone = await until(() => fs.stat(fileOf(made.id)).then(() => false, () => true));
      const closed = await see(`![...document.querySelectorAll('[data-testid=runner-task-tab]')].some((x) => x.getAttribute('data-id') === ${JSON.stringify(made.id)})`);
      check('runner ui: Delete task asks first; Cancel keeps the task, Delete removes its file and closes its tab', asked && askedAgain && kept && gone && closed, { asked, askedAgain, kept, gone, closed });
    },
    after: async () => {
      const left = (await run<RunnerTask[]>('runner.task.list', {}, ws.id).catch(() => [] as RunnerTask[])).filter((x) => x.id === task.id || x.command === 'make ui-hello');
      for (const x of left) await run('runner.task.delete', { id: x.id }, ws.id).catch(() => undefined);
      await fs.rm(path.join(folder, 'Makefile'), { force: true });
      await fs.rm(path.join(folder, 'runner-ui-fixture.cjs'), { force: true });
    },
  };
};

export default section;
