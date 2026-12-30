import { promises as fs } from 'node:fs';
import path from 'node:path';
import { INSECURE_REFUSAL, parseConnectionUrl } from '@quiver/core';
import type { DbConnectionSummary, DbConnectionTest, DbExportResult, DbHistoryEntry, DbQueryResult, DbSchemaMatch, DbTable, DbTableApplyResult, DbTableDetail, DbTableRows, RedisInfo, RedisKeyDetail, RedisScanResult, SavedQuery } from '@quiver/core';
import { copyChecks, copyDialogChecks, outcomeIn, withAgentsAllowed, type CopySubject } from '../copy-connection';
import { SMOKE_CERTS } from '../fake-network';
import { startFakePostgres } from '../fake-postgres';
import { startFakeRedis } from '../fake-redis';
import { linkedPane, loadLinked, refusedLinks } from '../link-checks';
import { askedOutcome, definePart, outcomeOf, pullChange, scratchProject, secretBindings, type Outcome, type SmokeContext } from '../part';

const PG_PASSWORD = 'pg-secret';
/** A tunnel command holding a credential in a URL, as the user typed it. */
const TUNNEL = 'tunnel --via https://u:db-cmd-pw-1@bastion.test {port}';

const exists = (file: string) => fs.stat(file).then(() => true, () => false);

/** One flow over a real server, what the fakes cannot show: its catalog, its types and edits by a composite key. */
async function liveServer(t: SmokeContext, kind: 'mysql' | 'postgres', url: string): Promise<void> {
  const { check, run, ws } = t;
  const parsed = parseConnectionUrl(url)!;
  const { id: connectionId } = await run<DbConnectionSummary>('db.connection.save', { connection: { ...parsed.connection, name: `smoke ${kind}` }, password: parsed.password ?? undefined }, ws.id);
  const table = `quiver_smoke_${Date.now().toString(36)}`;
  const query = (text: string) => run<DbQueryResult[]>('db.query.run', { connectionId, query: text, record: false }, ws.id);
  try {
    await query(`CREATE TABLE ${table} (tenant int, id int, big bigint, note varchar(20), PRIMARY KEY (tenant, id)); CREATE TABLE ${table}_child (id int PRIMARY KEY, tenant int, parent int, FOREIGN KEY (tenant, parent) REFERENCES ${table} (tenant, id))`);
    const databases = await run<string[]>('db.schema.databases', { connectionId }, ws.id);
    const insert = (tenant: number, id: number, note: string) => ({ kind: 'insert', values: { tenant, id, big: '1234567890123456789', note } });
    await run('db.table.apply', { connectionId, table, edits: [insert(1, 1, 'a'), insert(1, 2, 'b'), insert(2, 1, 'c')] }, ws.id);
    const edited = await run<DbTableApplyResult>('db.table.apply', { connectionId, table, edits: [{ kind: 'update', key: { tenant: 1, id: 1 }, values: { note: 'edited' } }, { kind: 'delete', key: { tenant: 1, id: 2 } }] }, ws.id);
    const page = await run<DbTableRows>('db.table.rows', { connectionId, table, orderBy: 'tenant' }, ws.id);
    const detail = await run<DbTableDetail>('db.schema.table', { connectionId, table }, ws.id);
    const cancel = await run<{ supported: boolean }>('db.query.cancel', { connectionId }, ws.id);
    check(
      `db live: ${kind} describes a table with its composite key and what refers to it, edits and deletes rows by that key, keeps big integers whole and can cancel`,
      databases.length > 0 && detail.primaryKey.join() === 'tenant,id' && detail.referencedBy.some((k) => k.table === `${table}_child`) && Boolean(detail.ddl?.includes('PRIMARY KEY')) && edited.affectedRows === 2 &&
        JSON.stringify(page.rows) === JSON.stringify([[1, 1, '1234567890123456789', 'edited'], [2, 1, '1234567890123456789', 'c']]) && cancel.supported,
      { databases, detail, edited, rows: page.rows, cancel },
    );
  } finally {
    await query(`DROP TABLE ${table}_child; DROP TABLE ${table}`).catch(() => {});
    await run('db.connection.delete', { id: connectionId }, ws.id);
  }
}

/**
 * What a project may bring along, a tunnel command and a SQLite file outside it, in a project of its own: neither runs
 * nor opens until the user says so on this machine, and only as it resolved then.
 */
async function trustChecks(t: SmokeContext): Promise<void> {
  const { check, run, ws } = t;
  const { fakeTsh, fakeRedis } = t.fixtures;
  const project = await scratchProject(t, 'db-trust');
  const outside = await fs.mkdtemp(path.join(t.hooksFolder, 'db-outside-'));
  try {
    const stamp = { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
    const forward = (port: string) => ({ type: 'command', command: `${fakeTsh.command} __forward {port} ${port}` });
    const tunnel = { id: 'planted-tunnel', name: 'planted tunnel', kind: 'redis', access: forward('{{REDIS_PORT}}'), ...stamp };
    // The same without a variable, to copy to a workspace that has no such variable.
    const plainTunnel = { ...tunnel, id: 'planted-plain', name: 'planted plain', access: forward(String(fakeRedis.port)) };
    const file = { id: 'planted-file', name: 'planted file', kind: 'sqlite', file: path.join(outside, 'planted.db'), readOnly: false, ...stamp };
    for (const item of [tunnel, plainTunnel, file]) await project.plant('db-connections', item);
    const env = (port: number, sqlite: string) => fs.writeFile(path.join(project.folder, '.env'), `REDIS_PORT=${port}\nSQLITE_FILE=${sqlite}\n`);
    await env(fakeRedis.port, 'data/inside.db');
    const { id: here } = await project.reopen();
    const as = (caller: 'ui' | 'mcp', id: string, input: unknown) => outcomeIn(t, here, id, input, caller);
    const testTunnel = (caller: 'ui' | 'mcp') => as(caller, 'db.connection.test', { id: tunnel.id });
    // Read, not tested: the user testing a SQLite connection is itself the approval of its file.
    const readFile = (caller: 'ui' | 'mcp', connectionId = file.id) => as(caller, 'db.schema.tables', { connectionId });

    const tunnels = [await testTunnel('ui'), await testTunnel('mcp')];
    const files = [await readFile('ui'), await readFile('mcp')];
    const agentSaved = await withAgentsAllowed(t, async () => {
      const saved = await as('mcp', 'db.connection.save', { connection: tunnel });
      tunnels.push(await as('mcp', 'db.connection.test', { connection: { ...tunnel, id: undefined, name: 'agent draft' } }));
      return saved;
    });
    tunnels.push(await testTunnel('ui'));
    // Copied by the user, who was shown neither command nor file: that approves nothing in the other workspace.
    for (const [item, id, idField, into] of [[plainTunnel, 'db.connection.test', 'id', tunnels], [file, 'db.schema.tables', 'connectionId', files]] as const) {
      const copy = await run<{ id: string }>('db.connection.copy', { id: item.id, workspaceId: ws.id }, here);
      into.push(await outcomeOf(t, id, { [idField]: copy.id }));
      await run('db.connection.delete', { id: copy.id }, ws.id);
    }
    const none = (await project.approvals()).keys;
    check(
      'db trust: a tunnel command and a SQLite file outside the project that came with it are refused for the user and for agents until the user agrees; an agent saving or testing the command, or a copy into another workspace, agrees to nothing',
      agentSaved.ok && tunnels.length === 5 && tunnels.every((o) => o.reason === 'tunnel-not-approved') && files.length === 3 && files.every((o) => o.reason === 'sqlite-path-not-approved') && none.length === 0 && !(await exists(file.file)),
      { agentSaved, tunnels, files, none },
    );

    await run('db.connection.save', { connection: tunnel }, here);
    const tunnelRuns = await testTunnel('ui');
    await run('db.connection.test', { id: file.id }, here);
    const fileOpens = await readFile('mcp');
    const approved = await project.approvals('__forward');
    // A test of an edited command in the form runs it this once.
    const edited = await as('ui', 'db.connection.test', { connection: { ...tunnel, access: { type: 'command', command: `${tunnel.access.command} edited` } } });
    const afterEdited = await project.approvals();
    check(
      'db trust: once the user saves the tunnel command or tests the file they open, also for agents; what is kept is a hash, and testing an unsaved edit of the command does not approve the edit',
      tunnelRuns.ok && fileOpens.ok && approved.keys.length === 2 && !approved.leaks && edited.ok && JSON.stringify(afterEdited.entries) === JSON.stringify(approved.entries),
      { tunnelRuns, fileOpens, approved, edited, afterEdited },
    );

    // A pull that only edits .env changes what the variables resolve to.
    const variable = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'sqlite', name: 'by variable', file: '{{SQLITE_FILE}}' } }, here);
    const inside = await readFile('ui', variable.id);
    await env(1, path.join(outside, 'variable.db'));
    for (const id of [tunnel.id, variable.id]) await run('db.connection.disconnect', { id }, here);
    const moved = [await testTunnel('ui'), await readFile('ui', variable.id), await readFile('mcp', variable.id)];
    for (const id of [tunnel.id, file.id, variable.id]) await run('db.connection.delete', { id }, here);
    const left = (await project.approvals()).keys;
    check(
      'db trust: a .env change that makes an approved command or file resolve to another one is refused, and deleting the connections drops their approvals',
      inside.ok && moved.map((o) => o.reason).join() === 'tunnel-not-approved,sqlite-path-not-approved,sqlite-path-not-approved' && !(await exists(path.join(outside, 'variable.db'))) && left.length === 0,
      { inside, moved, left },
    );
  } finally {
    await project.dispose();
    await fs.rm(outside, { recursive: true, force: true }).catch(() => {});
  }
}

/** TLS against fakes with the smoke's server certificate (certs/), signed by a CA this machine does not trust. */
async function tlsChecks(t: SmokeContext): Promise<void> {
  const { check, run, ws } = t;
  const tls = { key: await fs.readFile(path.join(SMOKE_CERTS, 'server.key')), cert: await fs.readFile(path.join(SMOKE_CERTS, 'server.crt')) };
  const pg = await startFakePostgres({ password: PG_PASSWORD, databases: ['app'], tls });
  const redis = await startFakeRedis({ tls });
  const certs = path.join(t.folder, 'tls-certs');
  const made: string[] = [];
  try {
    const save = async (connection: object) => {
      const saved = await run<DbConnectionSummary>('db.connection.save', { connection, password: PG_PASSWORD }, ws.id);
      if (!made.includes(saved.id)) made.push(saved.id);
      return saved;
    };
    const draft = { kind: 'postgres', name: 'tls postgres', host: '127.0.0.1', port: pg.port, user: 'dev', database: 'app', ssl: true };
    const redisDraft = { kind: 'redis', name: 'tls redis', host: '127.0.0.1', port: redis.port, ssl: true };
    const { id } = await save(draft);
    const untrusted = [await outcomeOf(t, 'db.connection.test', { id }), await outcomeOf(t, 'db.connection.test', { connection: redisDraft, password: 'hunter2' })];
    const sentUntrusted = pg.seen.passwords.length;
    await save({ ...draft, id, sslInsecure: true });
    const accepted = [await outcomeOf(t, 'db.schema.databases', { connectionId: id }), await outcomeOf(t, 'db.connection.test', { connection: { ...redisDraft, sslInsecure: true }, password: 'hunter2' })];
    check(
      'db tls: PostgreSQL and Redis over TLS refuse a certificate this machine does not trust before any password is sent, and connect once the user accepts any certificate',
      untrusted.every((o) => !o.ok && o.reason === 'tls-unverified') && pg.seen.tls >= 2 && sentUntrusted === 0 && accepted.every((o) => o.ok) && pg.seen.passwords.at(-1) === PG_PASSWORD,
      { untrusted, sentUntrusted, accepted },
    );

    await fs.mkdir(certs, { recursive: true });
    for (const name of ['ca.pem', 'copy.pem']) await fs.copyFile(path.join(SMOKE_CERTS, 'ca.crt'), path.join(certs, name));
    const caDraft = { ...draft, name: 'tls postgres ca', sslCa: 'tls-certs/ca.pem' };
    const { id: caId } = await save(caDraft);

    // What TLS trusts is the user's to decide. The UI has the first connection open, so its pooled driver must not be handed over either.
    const passwords = pg.seen.passwords.length;
    const refusals: { call: string; expected: 'insecure' | 'trust'; out: Outcome }[] = [];
    const calls: ['insecure' | 'trust', string, object][] = [
      ['insecure', 'db.connection.save', { connection: { ...draft, name: 'agent made', sslInsecure: true } }],
      ['insecure', 'db.connection.test', { connection: { ...draft, sslInsecure: true }, password: PG_PASSWORD }],
      ['insecure', 'db.connection.databases', { connection: { ...draft, sslInsecure: true }, password: PG_PASSWORD }],
      ['insecure', 'db.schema.databases', { connectionId: id }],
      ['insecure', 'db.query.run', { connectionId: id, query: 'SELECT version()' }],
      ['insecure', 'db.query.cancel', { connectionId: id }],
      ['insecure', 'db.connection.test', { id }],
      ['insecure', 'db.connection.databases', { id }],
      // The option left out keeps the stored one, so this is still a save over a connection that accepts any certificate.
      ['insecure', 'db.connection.save', { connection: { ...draft, id, name: 'agent made' } }],
      ['trust', 'db.connection.save', { connection: { ...draft, id, sslInsecure: false } }],
      ['trust', 'db.connection.save', { connection: { ...caDraft, name: 'agent made' } }],
      ['trust', 'db.connection.test', { connection: caDraft, password: PG_PASSWORD }],
      ['trust', 'db.connection.save', { connection: { ...caDraft, id: caId, sslCa: 'tls-certs/copy.pem' } }],
      ['trust', 'db.connection.save', { connection: { ...caDraft, id: caId, sslCa: '' } }],
    ];
    await withAgentsAllowed(t, async () => {
      for (const [expected, call, input] of calls) refusals.push({ call, expected, out: await outcomeIn(t, ws.id, call, input, 'mcp') });
    });
    const asked = await askedOutcome(t, 'db.connection.save', { connection: { ...draft, name: 'agent made', sslInsecure: true } });
    const agentDialled = pg.seen.passwords.length - passwords;
    const stored = await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id);
    const caForAgent = await outcomeOf(t, 'db.schema.databases', { connectionId: caId }, 'mcp');
    check(
      'db tls: an agent cannot accept any certificate, set, change or drop a CA file, or use a connection that accepts any certificate, also with every change allowed and before the user is asked; one with a CA file it can use',
      refusals.every(({ expected, out }) => !out.ok && out.code === 'INVALID_INPUT' && (expected === 'insecure' ? out.message === INSECURE_REFUSAL : out.reason === 'tls-trust')) &&
        asked.message === INSECURE_REFUSAL && !asked.asked && agentDialled === 0 && !stored.some((c) => c.name === 'agent made') &&
        stored.find((c) => c.id === id)?.sslInsecure === true && stored.find((c) => c.id === caId)?.sslCa === caDraft.sslCa && caForAgent.ok,
      { refusals, asked, agentDialled, caForAgent },
    );

    // Listing the databases opens a connection of its own each time, so the file is read again.
    const list = () => outcomeOf(t, 'db.connection.databases', { id: caId });
    const verified = await list();
    const handshakes = pg.seen.tls;
    const unreadable: Outcome[] = [];
    for (const sslCa of ['tls-certs/missing.pem', '../outside-ca.pem', 'data/smoke.db']) unreadable.push(await outcomeOf(t, 'db.connection.test', { connection: { ...caDraft, sslCa }, password: PG_PASSWORD }));
    await fs.copyFile(path.join(SMOKE_CERTS, 'client.crt'), path.join(certs, 'ca.pem'));
    const swapped = await list();
    await fs.copyFile(path.join(SMOKE_CERTS, 'ca.crt'), path.join(certs, 'ca.pem'));
    const pulled = await pullChange(t, 'db-connections', caId, { sslCa: 'tls-certs/copy.pem' }, async () => (await run<DbConnectionSummary>('db.connection.get', { id: caId }, ws.id)).sslCa === 'tls-certs/copy.pem');
    const repointed = await list();
    check(
      'db tls: a CA file verifies the server it signed; one that is missing, outside the project or no certificate, one whose content was swapped and one a pull put in its place are refused before anything is dialled',
      verified.ok && unreadable.every((o) => o.reason === 'ssl-ca-unreadable') && pulled && [swapped, repointed].every((o) => o.reason === 'ssl-ca-not-approved') && pg.seen.tls === handshakes,
      { verified, unreadable, swapped, pulled, repointed, dialled: pg.seen.tls - handshakes },
    );
  } finally {
    for (const id of made) await run('db.connection.delete', { id }, ws.id).catch(() => {});
    await pg.close();
    await redis.close();
    await fs.rm(certs, { recursive: true, force: true });
  }
}

export default definePart({
  name: 'db',
  summary: 'Databases: SQLite, a fake PostgreSQL and Redis (directly, over TLS and through the fake Grafana), what agents and a pulled project may not do, live MySQL/PostgreSQL when configured, the grid, console, key browser and connection form',
  async run(t) {
    const { check, run, ws, folder, rpc, toolNames } = t;
    const { fakeRedis, fakeGrafana } = t.fixtures;
    const save = (connection: object, password?: string) => run<DbConnectionSummary>('db.connection.save', { connection, password }, ws.id);
    const remove = (id: string) => run('db.connection.delete', { id }, ws.id);
    const user = (id: string, input: unknown) => outcomeOf(t, id, input);
    const agent = (id: string, input: unknown) => outcomeOf(t, id, input, 'mcp');
    /** An agent with every change allowed. */
    const allowedAgent = (id: string, input: unknown) => outcomeOf(t, id, input, 'mcp', true);
    const connectionFile = (id: string) => path.join(folder, '.quiver', 'db-connections', `${id}.json`);
    const secretsFile = path.join(folder, '.quiver', 'local', 'db-secrets.json');

    // ---------- SQLite through node:sqlite ----------
    const sqlite = await save({ kind: 'sqlite', name: 'smoke sqlite', file: 'data/smoke.db' });
    const onSqlite = { connectionId: sqlite.id };
    const rowsOf = (table: string, more: object = {}) => run<DbTableRows>('db.table.rows', { ...onSqlite, table, orderBy: 'id', ...more }, ws.id);
    const script = await run<DbQueryResult[]>(
      'db.query.run',
      {
        ...onSqlite,
        query: `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE);
          INSERT INTO users (name, email) VALUES ('Ada', 'ada@example.com'), ('Linux', 'linus@example.com'), ('Temp', 'temp@example.com');
          CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), total REAL, state TEXT DEFAULT 'open');
          INSERT INTO orders (user_id, total) VALUES (1, 9.5), (2, 20);
          SELECT * FROM users ORDER BY id;`,
      },
      ws.id,
    );
    const tables = await run<DbTable[]>('db.schema.tables', onSqlite, ws.id);
    const users = await run<DbTableDetail>('db.schema.table', { ...onSqlite, table: 'users' }, ws.id);
    const orders = await run<DbTableDetail>('db.schema.table', { ...onSqlite, table: 'orders' }, ws.id);
    const found = await run<{ matches: DbSchemaMatch[] }>('db.schema.search', { query: 'mail' }, ws.id);
    check(
      'db: a SQLite script runs statement by statement, and the schema has its tables, keys, indexes and foreign keys both ways, also for the search',
      script.length === 5 && script[1].affectedRows === 3 && script[4].kind === 'rows' && script[4].columns.map((c) => c.name).join() === 'id,name,email' && script[4].rows[0][1] === 'Ada' &&
        tables.map((x) => x.name).sort().join() === 'orders,users' && users.primaryKey.join() === 'id' && users.indexes.some((i) => i.unique && i.columns.join() === 'email') &&
        orders.foreignKeys.length === 1 && orders.foreignKeys[0].columns.join() === 'user_id' && orders.foreignKeys[0].refTable === 'users' && users.referencedBy.some((k) => k.table === 'orders') &&
        found.matches.some((m) => m.table === 'users' && m.column === 'email' && m.connectionId === sqlite.id),
      { script, tables, users, orders, found },
    );

    const page = await rowsOf('users', { where: "name = 'Ada'" });
    const capped = await run<DbQueryResult[]>('db.query.run', { ...onSqlite, query: 'SELECT * FROM users', maxRows: 1 }, ws.id);
    const bad = await user('db.query.run', { ...onSqlite, query: 'SELECT * FROM nope' });
    const failed = await run<DbHistoryEntry[]>('db.history.list', { ok: false, search: 'nope' }, ws.id);
    const savedQuery = await run<SavedQuery>('db.query.save', { query: { name: 'all users', connectionId: sqlite.id, text: 'SELECT * FROM users' } }, ws.id);
    const queries = await run<SavedQuery[]>('db.query.list', {}, ws.id);
    check(
      'db: rows are filtered and counted, a result is cut at maxRows, an SQL error is reported and kept in the history, and a query can be saved',
      page.total === 1 && page.rows[0][1] === 'Ada' && capped[0].rowCount === 1 && capped[0].truncated && bad.code === 'REQUEST_FAILED' && /no such table/.test(bad.message ?? '') &&
        failed.length === 1 && failed[0].text === 'SELECT * FROM nope' && queries.some((q) => q.id === savedQuery.id),
      { page, capped, bad, failed, queries },
    );

    // Grid edits: a preview, a batch in one transaction, and one whose last edit matches two rows.
    const apply = (table: string, edits: object[], preview = false) => ({ ...onSqlite, table, edits, preview });
    const batch = [{ kind: 'insert', values: { name: 'Grace', email: 'grace@example.com' } }, { kind: 'update', key: { id: 2 }, values: { name: 'Linus' } }, { kind: 'delete', key: { id: 3 } }];
    const preview = await run<DbTableApplyResult>('db.table.apply', apply('users', batch, true), ws.id);
    const previewed = (await rowsOf('users')).rows.map((r) => r[1]).join();
    const applied = await run<DbTableApplyResult>('db.table.apply', apply('users', batch), ws.id);
    const edited = (await rowsOf('users')).rows.map((r) => r[1]).join();
    const conflict = await user('db.table.apply', apply('orders', [{ kind: 'insert', values: { user_id: 1, total: 1, state: 'new' } }, { kind: 'update', key: { state: 'open' }, values: { total: 0 } }]));
    const untouched = (await rowsOf('orders')).rows.map((r) => r[2]).join();
    check(
      'db: row edits are previewed without running, applied by key in one transaction, and rolled back whole when a key matches two rows',
      !preview.applied && preview.statements.length === 3 && previewed === 'Ada,Linux,Temp' && applied.affectedRows === 3 && edited === 'Ada,Linus,Grace' && conflict.code === 'CONFLICT' && untouched === '9.5,20',
      { preview, previewed, applied, edited, conflict, untouched },
    );

    const transaction = (action: string) => run<{ inTransaction: boolean }>('db.transaction', { ...onSqlite, action }, ws.id);
    const begun = await transaction('begin');
    await run('db.query.run', { ...onSqlite, query: 'DELETE FROM orders', record: false }, ws.id);
    const during = (await run<{ id: string; inTransaction: boolean }[]>('db.connection.list', {}, ws.id)).find((c) => c.id === sqlite.id);
    const rolledBack = await transaction('rollback');
    const kept = (await rowsOf('orders')).total;
    check('db: a transaction holds what runs on the connection until it is rolled back', begun.inTransaction && during?.inTransaction === true && !rolledBack.inTransaction && kept === 2, { begun, during, rolledBack, kept });

    // An agent's file is judged by its path before anything else: an unknown connection is not what fails.
    {
      const outside = path.join(t.hooksFolder, 'db-export');
      const users = { ...onSqlite, table: 'users', orderBy: 'id' };
      const refused = [
        await allowedAgent('db.export', { connectionId: 'no-such-connection', format: 'csv', query: 'SELECT 1', path: outside }),
        await allowedAgent('db.export', { ...users, format: 'json', path: '.quiver/db-queries/planted' }),
      ];
      const asked = await askedOutcome(t, 'db.export', { ...users, format: 'csv', path: outside });
      const inside = await allowedAgent('db.export', { ...users, format: 'csv', path: 'exports/agent' });
      const anywhere = await run<DbExportResult>('db.export', { ...users, format: 'json', path: outside }, ws.id);
      const csv = await fs.readFile(path.join(folder, 'exports', 'agent.csv'), 'utf8').catch(() => '');
      const json = JSON.parse(await fs.readFile(`${outside}.json`, 'utf8').catch(() => '[]')) as { name: string }[];
      check(
        'db: a table is exported to a file, by an agent only inside the project and not into .quiver, refused before a connection is opened or the user is asked',
        [...refused, asked].every((o) => !o.ok && o.reason === 'path-refused') && !asked.asked && !(await exists(`${outside}.csv`)) && !(await exists(path.join(folder, '.quiver', 'db-queries', 'planted.json'))) &&
          inside.ok && csv.startsWith('id,name,email') && csv.includes('Grace') && anywhere.rows === 3 && json.map((r) => r.name).join() === 'Ada,Linus,Grace',
        { refused, asked, inside, csv, anywhere, json },
      );
    }

    // ---------- Redis through the fake RESP server ----------
    const redisDraft = { kind: 'redis', name: 'new redis', host: '127.0.0.1', port: fakeRedis.port };
    const redis = await save(redisDraft, 'hunter2');
    const onRedis = { connectionId: redis.id };
    const redisOpens = await run<DbConnectionTest>('db.connection.test', { id: redis.id }, ws.id);
    const committed = await fs.readFile(connectionFile(redis.id), 'utf8');
    const cipher = (JSON.parse(await fs.readFile(secretsFile, 'utf8')) as Record<string, string>)[redis.id] ?? '';
    const agentList = await rpc('tools/call', { name: 'db_connection_list', arguments: {} });
    const agentListText = agentList.result?.content?.[0]?.text ?? '';
    check(
      'db: a password opens its connection, is stored encrypted on this machine only, and is not in the committed file nor in what an agent reads',
      redis.hasPassword && redisOpens.serverVersion === 'Redis 7.2.0-fake' && !committed.includes('hunter2') && /^(enc|plain):/.test(cipher) && agentListText.includes('new redis') && !agentListText.includes('hunter2'),
      { redis, redisOpens, committed, agentList: agentListText.slice(0, 300) },
    );
    const browse = async (on: { connectionId: string }) => {
      const key = (name: string) => run<RedisKeyDetail>('db.redis.key', { ...on, key: name }, ws.id);
      const scan = await run<RedisScanResult>('db.redis.keys', { ...on, pattern: 'user:*' }, ws.id);
      const [hash, text, scores] = [await key('user:1'), await key('session:abc'), await key('scores')];
      const info = await run<RedisInfo>('db.redis.info', on, ws.id);
      const right =
        scan.done && scan.keys.map((k) => `${k.key}:${k.type}:${k.ttl}`).join() === 'user:1:hash:-1,user:2:hash:-1' && (hash.value as Record<string, string>).name === 'Ada' && text.ttl > 0 && String(text.value).includes('"userId":1') &&
        JSON.stringify(scores.value) === '[["linus",7],["ada",10]]' && info.version === '7.2.0-fake' && info.hitRate === 0.9 && (info.keys ?? 0) >= 6;
      return { right, scan, hash, text, scores, info };
    };
    const direct = await browse(onRedis);
    const awkward = 'line one\nline "two" it\'s $HOME';
    const exact = await run<DbQueryResult[]>('db.redis.command', { ...onRedis, commands: [['SET', 'smoke:exact', awkward, 'EX', '120'], ['GET', 'smoke:exact'], ['TTL', 'smoke:exact'], ['DEL', 'smoke:exact']] }, ws.id);
    const consoleRuns = await run<DbQueryResult[]>('db.query.run', { ...onRedis, query: 'SET smoke:line "hello world"\nGET smoke:line\nLRANGE queue 0 -1\nDEL smoke:line' }, ws.id);
    check(
      'db: Redis keys are scanned with type and TTL and read by type, commands carry their arguments exactly, and the console splits its lines like a shell',
      direct.right && exact[1].value === awkward && Number(exact[2].value) > 100 && consoleRuns[1].value === 'hello world' && JSON.stringify(consoleRuns[2].value) === '["job-1","job-2","job-3"]',
      { direct, exact: exact.map((r) => r.value), console: consoleRuns.map((r) => r.value) },
    );

    // ---------- Redis through a Grafana data source (the fake Grafana in front of the fake Redis) ----------
    const viaGrafana = (name: string, datasourceUid: string, datasourceName: string) => ({ kind: 'redis', name, access: { type: 'grafana', grafanaUrl: `${fakeGrafana.url}/?orgId=1`, datasourceUid, datasourceName } });
    const grafana = await save(viaGrafana('grafana redis', 'redis-smoke', 'Redis-Smoke'));
    const onGrafana = { connectionId: grafana.id };
    const logins = fakeGrafana.seen.logins;
    const agentSignIn = await agent('db.grafana.signin', { grafanaUrl: fakeGrafana.url });
    const signedOut = await user('db.redis.keys', onGrafana);
    const loginsBefore = fakeGrafana.seen.logins;
    await run('db.grafana.signin', { grafanaUrl: fakeGrafana.url }, ws.id);
    const logs = await run<{ id: string }>('logs.connection.save', { connection: { name: 'shared session', grafanaUrl: fakeGrafana.url } }, ws.id);
    const logsSession = await run<{ state: string }>('logs.session', { id: logs.id }, ws.id);
    const sources = await agent('db.grafana.redis.datasources', { grafanaUrl: fakeGrafana.url });

    const through = await browse(onGrafana);
    const sent = fakeGrafana.seen.redis.length;
    const carried = await run<DbQueryResult[]>('db.redis.command', { ...onGrafana, commands: [['SET', 'smoke:grafana', awkward], ['GET', 'smoke:grafana'], ['DEL', 'smoke:grafana'], ['GET', 'smoke:grafana']] }, ws.id);
    check(
      'db: Redis through Grafana is browsed like a direct one and carries a value with quotes, a line break and a dollar there and back, one query per command',
      through.right && JSON.stringify(carried.map((r) => r.value)) === JSON.stringify(['OK', awkward, 1, null]) && fakeGrafana.seen.redis.length === sent + 4,
      { through, carried: carried.map((r) => r.value) },
    );
    const readOnly = await save(viaGrafana('grafana read-only', 'redis-ro', 'Redis-ReadOnly'));
    const movedSource = await save(viaGrafana('grafana moved', 'z2A9WFrDz', 'Redis-Smoke'));
    const select = await user('db.query.run', { ...onGrafana, query: 'SELECT 1' });
    const readOnlyScan = await run<RedisScanResult>('db.redis.keys', { connectionId: readOnly.id, pattern: 'user:*' }, ws.id);
    const readOnlyCommand = await user('db.redis.command', { connectionId: readOnly.id, commands: [['GET', 'user:1']] });
    const movedTest = await user('db.connection.test', { id: movedSource.id });
    check(
      "db: through Grafana SELECT is refused, a data source with its CLI off is read through the plugin's fixed commands only, and one whose uid changed is named with the new uid",
      select.code === 'INVALID_INPUT' && readOnlyScan.keys.map((k) => `${k.key}:${k.type}`).join() === 'user:1:hash,user:2:hash' && !readOnlyCommand.ok && /CLI is turned off/.test(readOnlyCommand.message ?? '') &&
        !fakeGrafana.seen.redis.includes('CLI sent to a data source with the CLI turned off') && movedTest.code === 'NOT_FOUND' && (movedTest.message ?? '').includes('uid redis-smoke'),
      { select, readOnlyScan, readOnlyCommand, movedTest },
    );
    for (const c of [readOnly, movedSource]) await remove(c.id);

    // ---------- the fake PostgreSQL ----------
    const schemas = ['public', 'analytics', 'audit', 'billing', 'crm', 'events', 'finance', 'hr', 'inventory', 'reporting', 'reporting_archive', 'sales', 'staging', 'tmp'];
    const secretDatabase = 'smoke-secret-database-4321';
    const fakePg = await startFakePostgres({ password: PG_PASSWORD, databases: ['analytics', 'app', 'postgres'], schemas, missing: ['nope', secretDatabase] });
    const pgDraft = (database = 'app', name = 'fake postgres') => ({ kind: 'postgres', name, host: '127.0.0.1', port: fakePg.port, user: 'dev', database });
    const pg = await save(pgDraft(), PG_PASSWORD);
    const onPg = { connectionId: pg.id };
    {
      const list = async (input: object) => {
        const from = fakePg.seen.connects.length;
        const out = await user('db.connection.databases', input);
        return { out, tried: fakePg.seen.connects.slice(from).map((c) => c.database).join() };
      };
      const blank = await list({ connection: pgDraft(''), password: PG_PASSWORD });
      const mistyped = await list({ connection: pgDraft('nope'), password: PG_PASSWORD });
      const wrong = await list({ connection: pgDraft(), password: 'wrong' });
      const saved = await list({ id: pg.id });
      check(
        "db: a server's databases are listed with the stored password, through postgres when none is named or the one named is missing, and a wrong password is tried once",
        JSON.stringify(blank.out.result) === JSON.stringify(['analytics', 'app', 'postgres']) && blank.tried === 'postgres' && mistyped.out.ok && mistyped.tried === 'nope,postgres' &&
          /password authentication failed/.test(wrong.out.message ?? '') && wrong.tried === 'app' && saved.out.ok && fakePg.seen.passwords.at(-1) === PG_PASSWORD,
        { blank, mistyped, wrong, saved },
      );
    }
    // The grid's editing needs this key: catalog names come as name[], which pg does not turn into arrays by itself.
    const pgOrders = await run<DbTableDetail>('db.schema.table', { ...onPg, table: 'orders' }, ws.id);
    check(
      'db: a PostgreSQL table comes back with its composite key, index and foreign key columns as lists',
      JSON.stringify([pgOrders.primaryKey, pgOrders.indexes.map((i) => i.columns), pgOrders.foreignKeys.map((k) => [k.columns, k.refColumns]), pgOrders.referencedBy.map((k) => [k.columns, k.refColumns])]) ===
        JSON.stringify([['tenant_id', 'id'], [['tenant_id', 'id'], ['customer_id']], [[['customer_id'], ['id']]], [[['tenant_id', 'order_id'], ['tenant_id', 'id']]]]),
      pgOrders,
    );

    // A stored password is bound on this machine to the address the user saved it for. Here a pull points the committed
    // connection at another server, which would take the password.
    {
      const other = await startFakePostgres({ password: PG_PASSWORD, databases: ['app'] });
      try {
        const bound = await save(pgDraft('app', 'bound postgres'), PG_PASSWORD);
        const before = await user('db.connection.test', { id: bound.id });
        const pulled = await pullChange(t, 'db-connections', bound.id, { port: other.port }, async () => (await run<DbConnectionSummary>('db.connection.get', { id: bound.id }, ws.id)).port === other.port);
        const elsewhere = { ...pgDraft('app', 'bound postgres'), id: bound.id, port: other.port };
        const connects = fakePg.seen.connects.length;
        const refused = [await user('db.schema.tables', { connectionId: bound.id }), await agent('db.connection.test', { id: bound.id }), await user('db.connection.databases', { connection: elsewhere })];
        // The user saves the new address without the password, then an agent saves one: neither binds it.
        await save(elsewhere);
        refused.push(await user('db.connection.test', { id: bound.id }));
        const agentSave = await allowedAgent('db.connection.save', { connection: elsewhere, password: PG_PASSWORD });
        refused.push(await user('db.connection.test', { id: bound.id }));
        // One written straight into the local file, as a version before the bindings stored it.
        const legacy = await save(pgDraft('app', 'legacy postgres'));
        const stored = JSON.parse(await fs.readFile(secretsFile, 'utf8')) as Record<string, string>;
        await fs.writeFile(secretsFile, JSON.stringify({ ...stored, [legacy.id]: stored[bound.id] }, null, 2));
        refused.push(await user('db.connection.test', { id: legacy.id }));
        const dialled = other.seen.connects.length + fakePg.seen.connects.length - connects;
        await save(elsewhere, PG_PASSWORD);
        const again = await user('db.connection.test', { id: bound.id });
        const bindings = await secretBindings(t, 'db-secret');
        for (const c of [bound, legacy]) await remove(c.id);
        const left = await secretBindings(t, 'db-secret');
        check(
          'db: a stored password goes only to the address the user typed it for: after a pull, a save without it, an agent saving one or one that was never bound, every use is refused (secret-unbound) and nothing is dialled; typing it again works, and deleting the connection drops the binding',
          before.ok && pulled && agentSave.ok && refused.length === 6 && refused.every((o) => o.code === 'AUTH_REQUIRED' && o.reason === 'secret-unbound') && dialled === 0 && again.ok && other.seen.passwords.at(-1) === PG_PASSWORD &&
            bindings.includes(bound.id) && !left.includes(bound.id),
          { before, pulled, agentSave, refused, dialled, again, left },
        );
      } finally {
        await other.close();
      }
    }

    await tlsChecks(t);

    // ---------- what an agent reads and saves back ----------
    {
      const made = await save({ kind: 'redis', name: 'smoke tunnel', access: { type: 'command', command: TUNNEL } });
      // As written by hand: another key order, defaults left out.
      await fs.writeFile(connectionFile(made.id), JSON.stringify({ updatedAt: made.updatedAt, createdAt: made.createdAt, access: { command: TUNNEL, type: 'command' }, kind: 'redis', name: 'smoke tunnel', id: made.id }, null, 2));
      const shown = await agent('db.connection.get', { id: made.id });
      const back = await agent('db.connection.save', { connection: { ...(shown.result as DbConnectionSummary), name: 'smoke tunnel renamed' } });
      const file = await fs.readFile(connectionFile(made.id), 'utf8');
      await remove(made.id);
      // A driver's error names the database, here a secret variable's value in an environment that is not the active one.
      const env = await run<{ id: string }>('api.environment.create', { name: 'smoke db inactive secrets' }, ws.id);
      await run('api.environment.save', { environment: { ...env, variables: [{ id: 'h', key: 'dbName', value: secretDatabase, enabled: true, secret: true }] } }, ws.id);
      const unreachable = await save(pgDraft(secretDatabase, 'smoke unreachable'), PG_PASSWORD);
      const search = { query: 'x', connectionId: unreachable.id };
      const errors = { user: await user('db.schema.search', search), agent: await agent('db.schema.search', search), agentThrown: await agent('db.schema.tables', { connectionId: unreachable.id }) };
      await remove(unreachable.id);
      await run('api.environment.delete', { id: env.id }, ws.id);
      check(
        'db agent masks: URL credentials in a tunnel command are masked for an agent and kept when it saves the connection back, and errors are scrubbed of the secret variables of every environment',
        shown.ok && !JSON.stringify([shown, back]).includes('db-cmd-pw-1') && JSON.stringify(shown).includes('tunnel --via https://u:') && back.ok && file.includes(TUNNEL) && file.includes('smoke tunnel renamed') &&
          JSON.stringify(errors.user).includes(secretDatabase) && (errors.agent.result as { errors: unknown[] }).errors.length === 1 && !errors.agentThrown.ok && !JSON.stringify([errors.agent, errors.agentThrown]).includes(secretDatabase),
        { shown, back, file, errors },
      );
    }

    // ---------- what agents may not do ----------
    // The filter goes into WHERE (…) as one balanced expression, for everyone, and an agent's must only read. The
    // readings themselves are unit-tested (sql.test.ts); the fake records every query and the protocol it came by.
    {
      const filter = (where: string) => ({ ...onPg, table: 'orders', where });
      const stacked = 'true; DELETE FROM users; --';
      const from = fakePg.seen.queries.length;
      const notRead = [await agent('db.table.rows', filter(stacked)), await allowedAgent('db.table.rows', filter(`"pg_sleep"(10) IS NULL`)), await allowedAgent('db.export', { ...filter(stacked), format: 'csv' })];
      const asked = await askedOutcome(t, 'db.export', { ...filter(stacked), format: 'csv' });
      const invalid = [await agent('db.table.rows', filter('1=1 --')), await user('db.table.rows', filter('a = 1) OR (1 = 1')), await user('db.table.rows', { ...onSqlite, table: 'users', where: '1 = 1; DELETE FROM users' })];
      const sentRefused = fakePg.seen.queries.length - from;
      const plain = await agent('db.table.rows', filter("name = 'Ada'"));
      const reads = fakePg.seen.queries.slice(from).filter((q) => /^SELECT (\*|COUNT\(\*\)) FROM "public"\."orders"/.test(q.sql));
      check(
        'db agent filter: a table filter that does more than read is refused for an agent, also with every change allowed and before the user is asked, one that is not a single expression is refused for everyone, and nothing is sent; a plain one goes as WHERE (…) in one prepared statement',
        [...notRead, asked].every((o) => o.code === 'MUTATION_BLOCKED' && o.reason === 'filter-not-read') && !asked.asked && invalid.every((o) => o.code === 'INVALID_INPUT') && sentRefused === 0 &&
          plain.ok && (plain.result as DbTableRows).rows.length === 1 && reads.length === 2 && reads.every((q) => q.mode === 'extended' && q.sql.includes("WHERE (name = 'Ada')")),
        { notRead, asked, invalid, sentRefused, plain, reads },
      );
    }

    {
      const outside = path.join(t.hooksFolder, 'agent-sqlite.db');
      const draft = (file: string) => ({ connection: { kind: 'sqlite', name: 'agent made', file, readOnly: true } });
      const paths = [
        await allowedAgent('db.connection.save', draft(outside)),
        await allowedAgent('db.connection.test', draft('data/../../outside.db')),
        await allowedAgent('db.connection.save', draft('.quiver/local/db-secrets.json')),
        await askedOutcome(t, 'db.connection.save', draft(outside)),
      ];
      const uri = await user('db.connection.test', draft(`file:${outside}?mode=ro`));
      const statements = [
        await allowedAgent('db.query.run', { ...onSqlite, query: `ATTACH DATABASE '${outside}' AS x` }),
        await allowedAgent('db.query.run', { ...onSqlite, query: `SELECT 1; VACUUM INTO '${outside}'` }),
        await allowedAgent('db.export', { ...onSqlite, format: 'csv', query: `ATTACH '${outside}' AS x` }),
      ];
      check(
        'db agent sqlite: an agent reaches no SQLite file outside the project or under .quiver, by a path or by ATTACH and VACUUM INTO, also with every change allowed and before the user is asked; a file: URI is refused for everyone',
        paths.every((o) => o.reason === 'path-refused' && !('asked' in o && o.asked)) && uri.code === 'INVALID_INPUT' && statements.every((o) => o.reason === 'sqlite-file-statement') && !(await exists(outside)),
        { paths, uri, statements },
      );
    }

    await trustChecks(t);

    // Everything that writes, starts a process, or sends a stored password or a variable's value somewhere new.
    {
      const stored = { ...redisDraft, id: redis.id };
      const tunnel = { kind: 'redis', name: 'agent made', access: { type: 'command', command: 'node -e "process.exit(0)" {port}' } };
      const withSecret = { ...redisDraft, name: 'agent made', database: '{{token}}' };
      const gated: [string, object][] = [
        ['db.query.run', { ...onSqlite, query: 'DELETE FROM users' }],
        ['db.query.run', { ...onRedis, query: 'FLUSHALL' }],
        ['db.redis.command', { ...onGrafana, commands: [['DEL', 'user:1']] }],
        ['db.table.apply', apply('users', [{ kind: 'delete', key: { id: 1 } }])],
        ['db.transaction', { ...onSqlite, action: 'commit' }],
        ['db.export', { ...onSqlite, format: 'csv', table: 'users', path: 'exports/gated' }],
        ['db.connection.delete', { id: sqlite.id }],
        ['db.query.delete', { id: savedQuery.id }],
        ['db.history.clear', {}],
        ['db.connection.save', { connection: { ...stored, host: '127.0.0.2' } }],
        ['db.connection.test', { connection: { ...stored, port: 9 } }],
        ['db.connection.databases', { connection: { ...pgDraft(), id: pg.id, host: 'attacker.example' } }],
        ['db.connection.save', { connection: { ...viaGrafana('grafana redis', 'redis-smoke', 'Redis-Smoke'), id: grafana.id, access: { ...grafana.access, grafanaUrl: 'https://grafana.example.invalid' } } }],
        ['db.connection.save', { connection: tunnel }],
        ['db.connection.test', { connection: tunnel }],
        ['db.connection.save', { connection: withSecret }],
        ['db.connection.test', { connection: withSecret }],
        ['db.connection.databases', { connection: { ...withSecret, kind: 'postgres' } }],
        ['db.connection.save', { connection: { kind: 'sqlite', name: 'agent made', file: 'data/agent.db', readOnly: false } }],
      ];
      const state = async () => JSON.stringify((await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id)).map((c) => [c.id, c.name, c.host, c.port, c.access]));
      const before = await state();
      const letThrough: unknown[] = [];
      for (const [id, input] of gated) {
        const out = await agent(id, input);
        if (out.code !== 'MUTATION_BLOCKED') letThrough.push({ id, input, out });
      }
      const overMcp = await rpc('tools/call', { name: 'db_query_run', arguments: { ...onSqlite, query: 'DELETE FROM users' } });
      const usersLeft = (await rowsOf('users')).total;
      const keyLeft = await run<RedisKeyDetail>('db.redis.key', { ...onRedis, key: 'user:1' }, ws.id);
      check(
        'db agents: a read-only agent is refused every write, export, delete, tunnel command, new or writable file, {{variable}} in a draft and move of a stored connection (MUTATION_BLOCKED), and nothing changed',
        letThrough.length === 0 && overMcp.result?.isError === true && (overMcp.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED') && usersLeft === 3 && keyLeft.type === 'hash' && (await state()) === before && !(await exists(path.join(folder, 'data', 'agent.db'))),
        { letThrough, overMcp, usersLeft, keyLeft },
      );

      const open: [string, object][] = [
        ['db.connection.save', { connection: { ...stored, name: 'smoke redis' } }],
        ['db.connection.test', { connection: { ...stored, name: 'smoke redis' } }],
        ['db.connection.test', { connection: { kind: 'sqlite', name: 'agent made', file: 'data/smoke.db', readOnly: true } }],
        ['db.connection.databases', { id: pg.id }],
        ['db.redis.command', { ...onGrafana, commands: [['GET', 'session:abc']] }],
        ['db.redis.suggest', { ...onRedis, prefix: 'user:' }],
        ['db.connection.reorder', { connectionIds: [pg.id, sqlite.id] }],
      ];
      const committedBefore = await fs.readFile(connectionFile(sqlite.id), 'utf8');
      const outs: Outcome[] = [];
      for (const [id, input] of open) outs.push(await agent(id, input));
      const suggested = (outs[5].result as { keys?: string[] } | undefined)?.keys?.join();
      const order = (await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id)).map((c) => c.id);
      const read = await rpc('tools/call', { name: 'db_query_run', arguments: { ...onSqlite, query: 'SELECT name FROM users ORDER BY id' } });
      const readRows = (JSON.parse(read.result?.content?.[0]?.text ?? '[]') as DbQueryResult[])[0]?.rows;
      check(
        'db agents: a read-only agent queries over MCP, reads Redis, tests connections as they are, renames one, and reorders them on this machine without touching the committed files',
        ['db_query_run', 'db_table_rows', 'db_redis_keys'].every((name) => toolNames.includes(name)) && JSON.stringify(readRows) === '[["Ada"],["Linus"],["Grace"]]' && outs.every((o) => o.ok) && suggested === 'user:1,user:2' &&
          order[0] === pg.id && order[1] === sqlite.id && (await fs.readFile(connectionFile(sqlite.id), 'utf8')) === committedBefore,
        { outs, order, read: read.result },
      );
    }

    // One sign-in per Grafana. It ends here, so the Logs part starts signed out, as when run alone.
    await run('logs.signout', { id: logs.id }, ws.id);
    const afterSignOut = await user('db.redis.keys', onGrafana);
    await run('logs.connection.delete', { id: logs.id }, ws.id);
    check(
      'db: Redis through Grafana signs in on the user’s word only, never an agent’s, shares that session with Logs, lists its Redis data sources for agents, and asks to sign in again once Logs signed out',
      agentSignIn.reason === 'hidden' && signedOut.code === 'SIGN_IN_REQUIRED' && loginsBefore === logins && fakeGrafana.seen.logins === logins + 1 && logsSession.state === 'signed-in' &&
        (sources.result as { uid: string; cliDisabled: boolean }[] | undefined)?.map((s) => `${s.uid}:${s.cliDisabled}`).join() === 'redis-ro:true,redis-smoke:false,redis-down:false' && afterSignOut.code === 'SIGN_IN_REQUIRED',
      { agentSignIn, signedOut, logins: fakeGrafana.seen.logins - logins, logsSession, sources, afterSignOut },
    );

    // ---------- copying a connection into another workspace ----------
    const copySubject = (saved: DbConnectionSummary): CopySubject => ({
      label: 'db',
      command: 'db.connection.copy',
      collection: 'db-connections',
      id: saved.id,
      name: saved.name,
      secret: PG_PASSWORD,
      address: `PostgreSQL at 127.0.0.1:${fakePg.port}`,
      use: (id, workspaceId) => outcomeIn(t, workspaceId, 'db.connection.test', { id }),
    });
    await copyChecks(t, copySubject(pg));

    // Optional: a live server, e.g. QUIVER_SMOKE_MYSQL=mysql://root:secret@127.0.0.1:3306/test
    for (const kind of ['mysql', 'postgres'] as const) {
      const variable = `QUIVER_SMOKE_${kind.toUpperCase()}`;
      const url = process.env[variable];
      if (url) await liveServer(t, kind, url);
      else console.log(`SKIP db: ${kind} (set ${variable}=${kind}://user:pass@host:port/db to run)`);
    }

    return {
      after: () => fakePg.close(),
      ui: async (u) => {
        const { win, js, wait, see, shot } = u;
        const visible = (selector: string) => `[...document.querySelectorAll('${selector}')].filter((e) => e.offsetParent !== null)`;
        const first = (selector: string) => `${visible(selector)}[0]`;
        const reading = (selector: string, text: string) => `${visible(selector)}.find((e) => e.textContent.trim() === ${JSON.stringify(text)})`;
        const cell = (text: string) => reading('[role=gridcell]', text);
        const row = (name: string) => `[...document.querySelectorAll('[data-testid=db-connection-row]')].find((r) => r.getAttribute('title') === ${JSON.stringify(name)})`;
        /** A row under a connection in the tree: a table, a schema, "Keys", "Console". */
        const under = (name: string, title: string) => `[...(${row(name)}?.closest('q-db-connection-node')?.querySelectorAll('[role=button]') ?? [])].find((r) => r !== ${row(name)} && r.getAttribute('title') === ${JSON.stringify(title)})`;
        /** Click what an expression finds, once it is there. */
        const click = async (element: string) => {
          const there = await see(`Boolean(${element})`);
          await js(`${element}?.click()`);
          return there;
        };
        const fill = (element: string, value: string) => js(`(() => { const el = ${element}; if (!el) return; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        const menu = (element: string) => js(`${element}?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 320, clientY: 260 }))`);
        const choose = (label: string) => click(reading('[data-testid=context-menu] button', label));
        const typeText = (text: string) => {
          for (const ch of text) win.webContents.sendInputEvent({ type: 'char', keyCode: ch });
        };
        const pressEnter = () => {
          for (const type of ['keyDown', 'keyUp'] as const) win.webContents.sendInputEvent({ type, keyCode: 'Enter' });
        };
        const offered = (label: string) => see(`[...document.querySelectorAll('.cm-tooltip-autocomplete li .cm-completionLabel')].some((l) => l.textContent === ${JSON.stringify(label)})`);
        const showModule = () => click(`document.querySelector('[data-testid=activity-item][data-drag-id=db]')`);
        const expand = async (name: string) => {
          await see(`Boolean(${row(name)})`);
          if ((await js(`${row(name)}?.getAttribute('aria-expanded')`)) !== 'true') await js(`${row(name)}?.click()`);
        };
        const editConnection = async (name: string) => {
          await showModule();
          await see(`Boolean(${row(name)})`);
          await menu(row(name));
          await choose('Edit connection');
        };
        const closeTab = async () => {
          await js(`document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]')?.click()`);
          await wait(200);
        };

        // The table browser: open a table from the tree, follow writes made elsewhere, filter, edit.
        await showModule();
        await expand('smoke sqlite');
        await click(under('smoke sqlite', 'users'));
        const gridShown = await see(`Boolean(${cell('Ada')})`);
        const names = await js(`${first('[data-testid=db-table-connection]')}?.textContent.trim() ?? null`);
        await shot('05-table-light');
        await run('db.query.run', { ...onSqlite, query: "CREATE TABLE smoke_live (id INTEGER PRIMARY KEY); UPDATE users SET name = 'Ada Lovelace' WHERE id = 1" }, ws.id);
        const followed = await see(`Boolean(${cell('Ada Lovelace')}) && !${cell('Ada')} && Boolean(${under('smoke sqlite', 'smoke_live')})`);
        check('ui: a table opened from the tree shows its rows under the name of its connection, and a write made elsewhere reloads the rows and the table list', gridShown && typeof names === 'string' && names.includes('smoke sqlite') && followed, { gridShown, names, followed });

        const where = first('[data-testid=db-table-where] .cm-content');
        await js(`${where}?.focus()`);
        typeText('ema');
        const column = await offered('email');
        await shot('05b-table-where-completion-light');
        // CodeMirror ignores Enter for a moment after the list opens (interactionDelay).
        await wait(200);
        pressEnter();
        const picked = await see(`${where}?.textContent === 'email'`);
        typeText(" = 'linus@example.com'");
        await wait(300);
        pressEnter();
        const filtered = await see(`Boolean(${cell('Linus')}) && !${cell('Ada Lovelace')}`);
        check('ui: the WHERE filter completes a column of the table and Enter applies it', column && picked && filtered, { column, picked, filtered });

        await js(`${cell('Linus')}?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
        const editor = first('[data-testid=db-cell-editor]');
        await see(`Boolean(${editor})`);
        await fill(editor, 'Linus T');
        await js(`${editor}?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
        const pending = await see(`${first('[data-testid=db-pending]')}?.textContent.trim() === '1 pending'`);
        const early = (await rowsOf('users', { where: "name = 'Linus T'" })).total;
        await shot('05c-table-pending-edit-light');
        await click(first('[data-testid=db-apply]'));
        const saved = await see(`Boolean(${cell('Linus T')}) && !${first('[data-testid=db-pending]')}`);
        const stored = (await rowsOf('users', { where: "name = 'Linus T'" })).total;
        check('ui: a cell edited in the grid stays pending until Apply writes it', pending && early === 0 && saved && stored === 1, { pending, early, saved, stored });

        // A query on the table, and the history that has it as the latest run.
        await click(reading('button', 'Query'));
        await click(reading('button', 'Run'));
        const ran = await see(`${visible('q-query-tab [role=gridcell]')}.some((c) => c.textContent.trim() === 'Linus T')`);
        await shot('06-query-light');
        await click(first('[data-testid=db-history-open]'));
        const listed = await see(`${first('[data-testid=db-history-entry]')}?.title === 'SELECT * FROM "users" LIMIT 100;'`);
        await shot('05f-history-tab-light');
        // The history, then the query beside it, so later parts don't meet a second "Query" tab.
        await closeTab();
        await closeTab();
        check('ui: Query opens a query on the table, Run shows its rows, and the history tab lists it first', ran && listed, { ran, listed });

        // The schema search over every connection; the ones it cannot read do not stop it.
        await click(first('button[aria-label="Search tables and columns"]'));
        await see(`Boolean(${first('[data-testid=db-search-input]')})`);
        await fill(first('[data-testid=db-search-input]'), 'user_id');
        await click(first('[data-testid=db-search-match]'));
        const hitOpens = await see(`Boolean(${cell('9.5')})`);
        check('ui: the schema search finds a column and opens its table', hitOpens, hitOpens);

        // The key browser and the console.
        await js(`document.documentElement.classList.add('dark')`);
        await expand('smoke redis');
        await click(under('smoke redis', 'Keys'));
        await click(`${visible('button')}.find((b) => (b.title ?? '').startsWith('user:1\\n'))`);
        const hashShown = await see(`Boolean(${cell('Ada')}) && Boolean(${first('[data-testid=db-redis-info]')}?.textContent.includes('7.2.0-fake'))`);
        await shot('08-redis-dark');
        await click(first('[data-testid=db-redis-new-key]'));
        await see(`Boolean(document.querySelector('form input'))`);
        await fill(`document.querySelector('form input')`, 'smoke:new');
        await click(reading('form button', 'Create'));
        const keyShown = await see(`${first('[data-testid=db-redis-key-name]')}?.textContent.trim() === 'smoke:new'`);
        const newKey = await run<RedisKeyDetail>('db.redis.key', { ...onRedis, key: 'smoke:new' }, ws.id);
        await run('db.redis.command', { ...onRedis, commands: [['DEL', 'smoke:new']] }, ws.id);
        check('ui: the key browser shows a hash and the server’s vitals, and creates a key from the dialog', hashShown && keyShown && newKey.type === 'string', { hashShown, keyShown, newKey });

        await click(under('smoke redis', 'Console'));
        const consoleText = first('q-query-tab .cm-content');
        await see(`Boolean(${consoleText})`);
        await js(`${consoleText}?.focus()`);
        typeText('GET se');
        const keyOffered = await offered('session:abc');
        await shot('08f-redis-console-keys-dark');
        await wait(200);
        pressEnter();
        const inserted = await see(`${consoleText}?.textContent === 'GET session:abc'`);
        await click(reading('button', 'Run'));
        const replied = await see(`${visible('q-query-tab pre')}.some((p) => p.textContent.includes('"userId":1'))`);
        await closeTab();
        check('ui: the Redis console completes a key after GET and shows the reply', keyOffered && inserted && replied, { keyOffered, inserted, replied });
        await js(`document.documentElement.classList.remove('dark')`);

        // The connection form: Grafana access, then the databases of a server and TLS on the PostgreSQL one.
        await run('db.grafana.signin', { grafanaUrl: fakeGrafana.url }, ws.id);
        await editConnection('grafana redis');
        const source = first('[data-testid=db-grafana-source]');
        const offers = await see(`${source}?.options.length === 3`);
        const access = await js(`({ session: ${first('[data-testid=db-grafana-session]')}?.textContent.trim(), source: ${source}?.value })`);
        await shot('08b-redis-grafana-access-light');
        await closeTab();
        check('ui: the form of a Redis connection through Grafana shows who is signed in and its data source among those of that Grafana', offers && JSON.stringify(access) === JSON.stringify({ session: 'Signed in as smoke@example.com', source: 'redis-smoke' }), { offers, access });

        await editConnection('fake postgres');
        const list = first('[data-testid=db-database-list]');
        await click(list);
        await see(`document.querySelectorAll('[data-testid=db-database-option]').length === 3`);
        await shot('08d-db-database-list');
        await click(reading('[data-testid=db-database-option]', 'analytics'));
        const filled = await see(`${list}?.parentElement.querySelector('input')?.value === 'analytics' && Boolean(${reading('button[title="Ctrl+S"]', 'Save*')})`);
        check('ui: List offers the databases on the server, and the one picked fills the field unsaved', filled, filled);
        await click(first('[data-testid=db-ssl]'));
        const byDefault = (await see(`Boolean(${first('[data-testid=db-ssl-insecure]')})`)) && (await js(`${first('[data-testid=db-ssl-insecure]')}.checked`));
        await click(first('[data-testid=db-ssl-insecure]'));
        const warned = await see(`Boolean(${first('[data-testid=db-ssl-insecure-warning]')}) && Boolean(${first('[data-testid=db-password-again]')}) && ${first('[data-testid=db-ssl-ca-path]')}?.disabled === true`);
        await shot('08g-db-tls-accept-any-certificate');
        await closeTab();
        check('ui: Use TLS verifies the certificate unless the user ticks Accept any certificate, which warns, turns the CA file off and asks for the stored password again', byDefault === false && warned, { byDefault, warned });

        // The schemas of a server: pick the ones the tree shows, then copy the path of a row in one of them.
        await showModule();
        await expand('fake postgres');
        const schemaRows = `${visible('[data-testid=db-schema-row]')}.map((r) => r.textContent.trim()).join()`;
        const allShown = await see(`${schemaRows} === ${JSON.stringify(schemas.join())}`);
        await menu(row('fake postgres'));
        await click(`document.querySelector('[data-testid=db-schema-filter-menu]')`);
        const count = (n: number) => see(`document.querySelector('[data-testid=db-schema-filter-count]')?.textContent.trim() === '${n} of ${schemas.length} shown'`);
        await count(schemas.length);
        await js(`document.querySelector('[data-testid=db-schema-filter-none]')?.click()`);
        await count(0);
        await js(`${reading('[data-testid=db-schema-filter-option]', 'public')}?.querySelector('input').click()`);
        await count(1);
        await shot('08g-db-schema-filter-dialog-light');
        await js(`document.querySelector('[data-testid=db-schema-filter-apply]')?.click()`);
        const narrowed = await see(`${schemaRows} === 'public' && Boolean(${row('fake postgres')}?.querySelector('[data-testid=db-schema-filter-badge]'))`);
        const forAgents = await agent('db.schema.databases', onPg);
        check('ui: Filter schemas narrows the tree to the ones ticked, and agents still get them all', allShown && narrowed && JSON.stringify(forAgents.result) === JSON.stringify(schemas), { allShown, narrowed, forAgents });

        await click(under('fake postgres', 'public'));
        await click(under('fake postgres', 'orders'));
        // The key comes with the table's details, after its rows; the page's own clipboard call is caught, so the user's clipboard is left alone.
        await see(`Boolean(${cell('Ada')}) && Boolean(${first('[data-testid=db-edit-bar]')})`);
        await js(`navigator.clipboard.writeText = async (text) => { window.__copied = text; }; undefined`);
        await menu(cell('Ada'));
        await choose('Copy path');
        const copied = await see(`window.__copied === 'fake postgres/app/public/orders/tenant_id=7,id=1'`);
        const copiedPath = await js(`window.__copied ?? null`);
        await js(`delete navigator.clipboard.writeText; delete window.__copied; undefined`);
        check('ui: Copy path gives a row by its connection, database, schema, table and composite key', copied, copiedPath);

        await copyDialogChecks(t, u, { ...copySubject(pg), row: row('fake postgres'), shot: '08m-db-copy-connection' });

        // A link to rows nobody saved: it waits, then asks for just those, and the filter is there to change.
        await run('db.query.run', { ...onSqlite, query: 'CREATE TABLE link_rows (n INTEGER PRIMARY KEY, word TEXT); INSERT INTO link_rows (word) VALUES (\'one\'), (\'two\'), (\'three\')' }, ws.id);
        const table = linkedPane('db.table');
        const cellsOf = `[...(${table}?.querySelectorAll('[role=gridcell]') ?? [])].map((c) => c.textContent.trim()).filter((c) => ['one', 'two', 'three'].includes(c)).join()`;
        const loadedLink = await loadLinked(t, u, 'db.table', sqlite.id, { table: 'link_rows', where: 'n > 1', sort: 'n', order: 'desc' }, async () => (await js(cellsOf)) === '');
        const narrowedRows = await see(`${cellsOf} === 'three,two'`);
        await shot('08n-db-table-from-link-light');
        const refused = await refusedLinks(t, u, [{ target: 'db.table', id: sqlite.id, params: { table: 'link_rows', where: '1=1; DELETE FROM link_rows' } }, { target: 'db.query', params: { connection: sqlite.id, sql: 'DELETE FROM link_rows' } }]);
        const kept = (await rowsOf('link_rows', { orderBy: 'n' })).rows.length;
        check('ui: a link to a table with a filter and an order waits for Load and then shows those rows, and one that would delete is refused', loadedLink && narrowedRows && refused.every((m) => m.includes('may only read') || m.includes('filter')) && kept === 3, { loadedLink, narrowedRows, cells: await js(cellsOf), refused, kept });
      },
    };
  },
});
