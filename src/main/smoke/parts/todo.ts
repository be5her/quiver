import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { TodoItem } from '@quiver/core';
import { definePart } from '../part';

export default definePart({
  name: 'todo',
  summary: 'Todo list: add, tick, annotate and clear by command and in the panel, agent gating',
  async run(t) {
    const { host, check, run, ws, folder } = t;
    const list = () => run<TodoItem[]>('todo.list', {}, ws.id);

    // A per-machine list under .quiver/local; deleting is gated for agents, adding and ticking are not.
    const first = await run<TodoItem>('todo.add', { title: '  write the release notes ' }, ws.id);
    const second = await run<TodoItem>('todo.add', { title: 'review PR 42' }, ws.id);
    await run('todo.update', { id: second.id, notes: 'ask about the migration' }, ws.id);
    const agent = { caller: 'mcp', workspaceId: ws.id } as const;
    const ticked = await host.invoke('todo.update', { id: first.id, done: true }, agent);
    const refused = [await host.invoke('todo.remove', { id: second.id }, agent), await host.invoke('todo.clear', {}, agent)];
    const onDisk = JSON.parse(await fs.readFile(path.join(folder, '.quiver', 'local', 'todos.json'), 'utf8')) as TodoItem[];
    await run('todo.clear', {}, ws.id);
    const left = await list();
    const line = (i: TodoItem) => `${i.title}|${i.notes}|${i.done}`;
    check(
      'todo: items are added, annotated and ticked in a file under .quiver/local, an agent may tick but not remove or clear, and clear drops only the done one',
      onDisk.map(line).sort().join() === 'review PR 42|ask about the migration|false,write the release notes||true' && ticked.ok && refused.every((r) => !r.ok && r.error.code === 'MUTATION_BLOCKED') && left.map((i) => i.id).join() === second.id,
      { onDisk: onDisk.map(line), ticked: ticked.ok, refused: refused.map((r) => r.ok || r.error.code), left: left.map(line) },
    );
    await run('todo.remove', { id: second.id }, ws.id);

    return {
      ui: async ({ js, see, pause, shot }) => {
        const titles = (expected: string[]) =>
          see(`JSON.stringify([...document.querySelectorAll('[data-testid=todo-item]')].map((r) => r.dataset.title + (r.hasAttribute('data-done') ? ':done' : ''))) === ${JSON.stringify(JSON.stringify(expected))}`);
        await js(`document.querySelector('[data-testid=activity-item][data-drag-id=todo]').click()`);
        await see(`!!document.querySelector('[data-testid=todo-input]')`);
        const add = (title: string) =>
          js(
            `(() => { const i = document.querySelector('[data-testid=todo-input]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(title)}); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`,
          );
        await add('Fix the flaky login test');
        await titles(['Fix the flaky login test']);
        await add('Reply to the design review');
        const added = await titles(['Fix the flaky login test', 'Reply to the design review']);
        await js(`document.querySelector('[data-testid=todo-toggle]')?.click()`);
        const ticked = await titles(['Reply to the design review', 'Fix the flaky login test:done']);
        await js(`document.querySelector('[data-testid=todo-title]')?.click()`);
        await see(`!!document.querySelector('[data-testid=todo-notes]')`);
        await js(
          `(() => { const n = document.querySelector('[data-testid=todo-notes]'); if (!n) return; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(n, 'Waiting on Sam'); n.dispatchEvent(new Event('input', { bubbles: true })); n.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); })()`,
        );
        await shot('26a-todo-light');
        await js(`document.querySelector('[data-testid=todo-clear]')?.click()`);
        const cleared = await titles(['Reply to the design review']);
        const kept = await list();
        check('ui: todo: Enter adds a line, ticking moves it below the open ones, notes are saved, and Clear completed leaves the open line', added && ticked && cleared && kept.length === 1 && kept[0].notes === 'Waiting on Sam', { added, ticked, cleared, kept });

        // A change that comes while a view still waits for the list from the change before it is not lost (every view reloads this way).
        const invoke = host.invoke;
        host.invoke = async (...args) => {
          const answer = await invoke.apply(host, args);
          if (args[0] === 'todo.list') await pause(500);
          return answer;
        };
        await run('todo.add', { title: 'first' }, ws.id);
        await pause(200);
        await run('todo.add', { title: 'second' }, ws.id);
        const both = await titles(['Reply to the design review', 'first', 'second']);
        host.invoke = invoke;
        check('ui: a change made while a view is still loading the change before it shows by itself', both, await js(`[...document.querySelectorAll('[data-testid=todo-item]')].map((r) => r.dataset.title)`));
        for (const item of await list()) await run('todo.remove', { id: item.id }, ws.id);
        await js(`document.querySelector('[data-testid=activity-item][data-drag-id=api]').click()`);
      },
    };
  },
});
