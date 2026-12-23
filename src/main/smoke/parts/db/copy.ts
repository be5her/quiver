import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ConnectionCopyResult, DbConnectionSummary } from '@quiver/core';
import { copyChecks, copyDialogChecks, dialogText, openRowMenu, outcomeIn, pickTarget, quiverFiles, type CopySubject } from '../../copy-connection';
import type { startFakePostgres } from '../../fake-postgres';
import { scratchProject, until, type SmokeContext, type UiContext } from '../../part';

const PASSWORD = 'pg-secret';

/**
 * Copying a database connection into another workspace: what every module shares (`copyChecks`), then what reads
 * differently in the other project: {{variables}}, a password whose address changed, a tunnel command also with a
 * password behind it, SQLite files.
 */
export async function dbCopyChecks(t: SmokeContext, fakePg: Awaited<ReturnType<typeof startFakePostgres>>): Promise<{ ui: (u: UiContext) => Promise<void> }> {
  const { check, run, ws } = t;
  const { fakeTsh, fakeRedis } = t.fixtures;
  const draft = { kind: 'postgres', name: 'copy me', host: '127.0.0.1', port: fakePg.port, user: 'dev', database: 'app' };
  const make = () => run<DbConnectionSummary>('db.connection.save', { connection: draft, password: PASSWORD }, ws.id);
  const subjectOf = (saved: DbConnectionSummary): CopySubject => ({
    label: 'db',
    command: 'db.connection.copy',
    collection: 'db-connections',
    id: saved.id,
    name: saved.name,
    secret: PASSWORD,
    address: `PostgreSQL at 127.0.0.1:${fakePg.port}`,
    use: (id, workspaceId) => outcomeIn(t, workspaceId, 'db.connection.test', { id }),
  });
  {
    const saved = await make();
    await copyChecks(t, subjectOf(saved));
    await run('db.connection.delete', { id: saved.id }, ws.id);
  }

  const from = await scratchProject(t, 'copy-db-from');
  const to = await scratchProject(t, 'copy-db-to');
  const outside = await fs.mkdtemp(path.join(t.hooksFolder, 'copy-sqlite-'));
  try {
    await fs.writeFile(path.join(from.folder, '.env'), `PG_HOST=127.0.0.1\nREDIS_PORT=${fakeRedis.port}\n`);
    let here = await from.reopen();
    let there = await to.reopen();
    const save = (connection: object, password?: string) => run<DbConnectionSummary>('db.connection.save', { connection, password }, here.id);
    const copy = (id: string, input: Record<string, unknown> = {}) => run<ConnectionCopyResult>('db.connection.copy', { id, workspaceId: there.id, ...input }, here.id);
    /** As the dialog does it: a preview, then the copy of exactly that with the password. */
    const copyWithPassword = async (id: string) => copy(id, { copySecret: true, fingerprint: (await copy(id, { preview: true })).fingerprint });
    const test = (id: string) => outcomeIn(t, there.id, 'db.connection.test', { id });
    const inTarget = async () => (await run<DbConnectionSummary[]>('db.connection.list', {}, there.id)).length;

    // {{variables}} and the password: not set there, then set to another address.
    const templated = await save({ ...draft, name: 'templated', host: '{{PG_HOST}}' }, PASSWORD);
    const unset = await copyWithPassword(templated.id);
    const early = await copy(templated.id, { preview: true });
    const unsetFlag = (await run<DbConnectionSummary>('db.connection.get', { id: unset.id }, there.id)).hasPassword;
    await fs.writeFile(path.join(to.folder, '.env'), `PG_HOST=localhost\nREDIS_PORT=${fakeRedis.port}\n`);
    const moved = await copy(templated.id, { preview: true });
    const countBefore = await inTarget();
    const stale = await outcomeIn(t, here.id, 'db.connection.copy', { id: templated.id, workspaceId: there.id, copySecret: true, fingerprint: early.fingerprint });
    const countAfter = await inTarget();
    const bound = await copy(templated.id, { copySecret: true, fingerprint: moved.fingerprint });
    const file = (await quiverFiles(to.folder))[`db-connections/${bound.id}.json`] ?? '';
    const boundUse = await test(bound.id!);
    // The binding is the address there: a .env that points elsewhere later does not take the password along.
    await fs.writeFile(path.join(to.folder, '.env'), `PG_HOST=127.0.0.2\nREDIS_PORT=${fakeRedis.port}\n`);
    // The session opened above would answer; only a new one looks at the address.
    await run('db.connection.disconnect', { id: bound.id }, there.id);
    const repointed = await outcomeIn(t, there.id, 'db.schema.tables', { connectionId: bound.id });
    check(
      'db copy: {{variables}} stay as written and are named; without a value there the password is not copied, and with another one the preview says both addresses, a copy previewed before that is refused (CONFLICT) and the password is bound to the address it resolves to there',
      unset.copied && unset.secret.state === 'unavailable' && /\{\{PG_HOST\}\} has no value/.test(unset.secret.reason ?? '') && unset.notes.some((n) => n.includes('{{PG_HOST}}: not set')) && !unsetFlag &&
        moved.secret.address === `PostgreSQL at localhost:${fakePg.port}` && moved.secret.addressHere === `PostgreSQL at 127.0.0.1:${fakePg.port}` && moved.notes.length === 1 &&
        stale.code === 'CONFLICT' && countAfter === countBefore &&
        bound.secret.state === 'copied' && file.includes('{{PG_HOST}}') && !file.includes('localhost') && boundUse.ok && repointed.reason === 'secret-unbound',
      { unset, unsetFlag, moved, stale, bound, boundUse: boundUse.ok ? 'ok' : boundUse, repointed },
    );

    // A password that no longer belongs to where the connection points is not copied.
    await from.plant('db-connections', { ...JSON.parse((await quiverFiles(from.folder))[`db-connections/${templated.id}.json`]!), host: 'localhost', updatedAt: new Date(Date.now() + 1000).toISOString() });
    await until(async () => (await run<DbConnectionSummary>('db.connection.get', { id: templated.id }, here.id)).host === 'localhost', 5000);
    const unboundCopy = await copyWithPassword(templated.id);
    const unboundFlag = (await run<DbConnectionSummary>('db.connection.get', { id: unboundCopy.id }, there.id)).hasPassword;
    check(
      'db copy: a stored password that is not bound to where the connection points now is not copied, and the answer says so',
      unboundCopy.copied && unboundCopy.secret.state === 'unavailable' && /not saved for the address/.test(unboundCopy.secret.reason ?? '') && !unboundFlag,
      { unboundCopy, unboundFlag },
    );

    // Tunnel commands: approved here and the same there carries over; anything else is confirmed there first.
    const tunnel = { kind: 'redis', name: 'tunnelled', access: { type: 'command', command: `${fakeTsh.command} __forward {port} {{REDIS_PORT}}` } };
    const approved = await save(tunnel);
    const planted = { ...tunnel, id: 'planted-copy', name: 'planted', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
    await from.plant('db-connections', planted);
    here = await from.reopen();
    const carried = await copy(approved.id);
    const carriedUse = await test(carried.id!);
    const laundered = await copy(planted.id);
    const launderedUse = await test(laundered.id!);
    // The same with a password behind the tunnel: it only goes where the command is the one the user approved.
    const guarded = await save({ ...draft, name: 'guarded', access: tunnel.access }, PASSWORD);
    const sameTunnel = await copy(guarded.id, { preview: true });
    await fs.writeFile(path.join(to.folder, '.env'), 'REDIS_PORT=1\n');
    there = await to.reopen();
    const differs = await copy(approved.id);
    const differsUse = await test(differs.id!);
    check(
      'db copy: a tunnel command the user approved here runs from the copy when it resolves to the same there; one that came with the project unapproved, or that resolves differently, is not approved by a copy and the note says to confirm it',
      carriedUse.ok && launderedUse.reason === 'tunnel-not-approved' && differsUse.reason === 'tunnel-not-approved' && !carried.notes.some((n) => n.includes('confirmed')) && [laundered, differs].every((r) => r.notes.some((n) => n.includes('tunnel command has to be confirmed'))),
      { carried, carriedUse: carriedUse.ok ? 'ok' : carriedUse, laundered, launderedUse, differsUse },
    );
    const otherTunnel = await copy(guarded.id, { preview: true });
    const guardedBefore = await inTarget();
    const staleTunnel = await outcomeIn(t, here.id, 'db.connection.copy', { id: guarded.id, workspaceId: there.id, copySecret: true, fingerprint: sameTunnel.fingerprint });
    const guardedAfter = await inTarget();
    const guardedCopy = await copyWithPassword(guarded.id);
    const guardedFlag = (await run<DbConnectionSummary>('db.connection.get', { id: guardedCopy.id }, there.id)).hasPassword;
    check(
      'db copy: a password goes through a tunnel command only when the user approved that very command; when it resolves differently there the password stays behind with the reason, and a copy previewed before is refused (CONFLICT)',
      sameTunnel.secret.state === 'available' && sameTunnel.secret.address === `127.0.0.1:${fakePg.port} through the tunnel command` && sameTunnel.secret.differs.length === 0 &&
        otherTunnel.secret.state === 'unavailable' && /tunnel command has not been confirmed/.test(otherTunnel.secret.reason ?? '') &&
        staleTunnel.code === 'CONFLICT' && staleTunnel.reason === 'target-changed' && guardedAfter === guardedBefore &&
        guardedCopy.copied && guardedCopy.secret.state === 'unavailable' && !guardedFlag,
      { sameTunnel, otherTunnel, staleTunnel, guardedCopy, guardedFlag },
    );

    // SQLite: a relative file is the other project's own, one outside opens only when the user opened it here.
    const relative = await copy((await save({ kind: 'sqlite', name: 'relative', file: 'data/copy.db' })).id);
    const relativeUse = await test(relative.id!);
    const ownFile = await fs.stat(path.join(to.folder, 'data', 'copy.db')).then(() => true, () => false);
    const absolute = await copy((await save({ kind: 'sqlite', name: 'absolute', file: path.join(outside, 'mine.db') })).id);
    // Read, not tested: the user testing a connection is itself the approval of its file.
    const read = (id: string) => outcomeIn(t, there.id, 'db.schema.tables', { connectionId: id });
    const absoluteUse = await read(absolute.id!);
    await from.plant('db-connections', { id: 'planted-sqlite-copy', name: 'planted sqlite', kind: 'sqlite', file: path.join(outside, 'theirs.db'), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
    here = await from.reopen();
    const foreign = await copy('planted-sqlite-copy');
    const foreignUse = await read(foreign.id!);
    check(
      "db copy: a relative SQLite file opens the other project's own and the note says so, one outside that the user opened here opens there too, and one the project named without the user's approval stays refused",
      relative.secret.state === 'none' && relative.notes.some((n) => n.includes('data/copy.db is relative')) && relativeUse.ok && ownFile && absolute.notes.length === 0 && absoluteUse.ok && foreign.notes.some((n) => n.includes('has to be confirmed')) && foreignUse.reason === 'sqlite-path-not-approved',
      { relative, relativeUse, ownFile, absolute, absoluteUse, foreign, foreignUse },
    );

    // Saving records a file of the project too, though nobody had to agree to it; and a relative path that leads out of the other project is that project's doing.
    const own = await copy((await save({ kind: 'sqlite', name: 'own', file: path.join(here.path, 'data', 'copy.db') })).id);
    const ownUse = await read(own.id!);
    for (const project of [from, to]) await fs.symlink(outside, path.join(project.folder, 'linked'), 'junction');
    const linked = await copy((await save({ kind: 'sqlite', name: 'linked', file: 'linked/mine.db' })).id);
    const linkedUse = await read(linked.id!);
    check(
      "db copy: a SQLite file inside this project, and a relative path that a link leads out of the other one, are not opened there without the user's approval, and the notes say so",
      [own, linked].every((r) => r.notes.some((n) => n.includes('has to be confirmed'))) && linked.notes.some((n) => n.includes('does not lead to a file of that project')) &&
        ownUse.reason === 'sqlite-path-not-approved' && linkedUse.reason === 'sqlite-path-not-approved',
      { own, ownUse, linked, linkedUse },
    );
  } finally {
    await from.dispose();
    await to.dispose();
    await fs.rm(outside, { recursive: true, force: true }).catch(() => {});
  }

  return {
    ui: async (u) => {
      const { js, wait, shot } = u;
      // Made here: the checks before these count on the connections they set up themselves.
      const saved = await make();
      const rowOf = (name: string) => `[...document.querySelectorAll('[data-testid=db-connection-row]')].find((r) => r.offsetParent !== null && r.getAttribute('title') === ${JSON.stringify(name)})`;
      await js(`document.querySelector('[data-testid=activity-item][data-drag-id=db]')?.click()`);
      await until(async () => (await js(`Boolean(${rowOf(saved.name)})`)) === true, 5000);
      await copyDialogChecks(t, u, { ...subjectOf(saved), row: rowOf(saved.name), shot: '08m-db-copy-connection' });

      // The notes, a taken name and another address in the dialog; then the other workspace's own sidebar, which shows a copy as it lands.
      const target = await scratchProject(t, 'copy-db-notes');
      const templated = await run<DbConnectionSummary>('db.connection.save', { connection: { ...draft, name: 'orders', host: '{{PG_COPY_HOST}}' } }, ws.id);
      try {
        const there = await target.reopen();
        await run('db.connection.save', { connection: { kind: 'sqlite', name: 'orders', file: 'orders.db' } }, there.id);
        await until(async () => (await js(`Boolean(${rowOf('orders')})`)) === true, 5000);
        await openRowMenu(u, rowOf('orders'));
        await js(`document.querySelector('[data-testid=copy-connection-menu]')?.click()`);
        await pickTarget(u, there);
        const notes = await dialogText(u, 'copy-connection-notes');
        const renamed = await dialogText(u, 'copy-connection-name');
        const box = await js(`Boolean(document.querySelector('[data-testid=copy-connection-secret]'))`);
        // Another workspace opening and closing behind the dialog: the one picked stays picked, and its preview stays.
        const options = () => js(`document.querySelectorAll('[data-testid=copy-connection-target] option').length`) as Promise<number>;
        const picked = () => js(`document.querySelector('[data-testid=copy-connection-target]')?.value ?? null`);
        const offered = await options();
        const extra = await scratchProject(t, 'copy-db-extra');
        const kept: unknown[] = [];
        try {
          await extra.reopen();
          kept.push(await until(async () => (await options()) === offered + 1, 5000), await picked());
        } finally {
          await extra.dispose();
        }
        kept.push(await until(async () => (await options()) === offered, 5000), await picked());
        const notesAfter = await dialogText(u, 'copy-connection-notes');
        check(
          'ui: db: the workspace picked in the dialog stays picked while another one opens and closes',
          JSON.stringify(kept) === JSON.stringify([true, there.id, true, there.id]) && notesAfter === notes,
          { kept, there: there.id, notesAfter },
        );
        await js(`document.documentElement.classList.remove('dark')`);
        await wait(200);
        await shot('08n-db-copy-connection-notes-light');
        await js(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
        const escaped = await until(async () => (await js(`!document.querySelector('[data-testid=copy-connection-dialog]')`)) === true, 2000);
        const untouched = (await run<DbConnectionSummary[]>('db.connection.list', {}, there.id)).length === 1;
        check(
          'ui: db: the dialog names the variables to check and the name the copy gets, has no password box when none is stored, and Escape closes it without copying',
          Boolean(notes?.includes('{{PG_COPY_HOST}}') && notes.includes('not set in')) && Boolean(renamed?.includes('orders (2)')) && box === false && escaped && untouched,
          { notes, renamed, box, escaped, untouched },
        );

        const tab = (id: string) => `document.querySelector('[data-testid=workspace-tab][data-drag-id="${id}"]')`;
        const activate = (id: string) => js(`${tab(id)}?.click()`);
        await activate(there.id);
        await wait(600);
        await js(`document.querySelector('[data-testid=activity-item][data-drag-id=db]')?.click()`);
        const listed = await until(async () => (await js(`Boolean(${rowOf('orders')}) && !${rowOf(saved.name)}`)) === true, 5000);
        await run('db.connection.copy', { id: saved.id, workspaceId: there.id }, ws.id);
        const appeared = await until(async () => (await js(`Boolean(${rowOf(saved.name)})`)) === true, 5000);
        check('ui: db: the other workspace shows a copy as soon as it lands, without reopening the view', listed && appeared, { listed, appeared });
        await activate(ws.id);
        await until(async () => (await js(`Boolean(${rowOf(saved.name)}) && Boolean(${rowOf('smoke sqlite')})`)) === true, 5000);
      } finally {
        await run('db.connection.delete', { id: templated.id }, ws.id).catch(() => {});
        await run('db.connection.delete', { id: saved.id }, ws.id).catch(() => {});
        await target.dispose();
      }
    },
  };
}
