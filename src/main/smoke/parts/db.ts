import { promises as fs } from 'node:fs';
import path from 'node:path';
import { INSECURE_REFUSAL, REDACTED, parseConnectionUrl, sqlLiteral } from '@quiver/core';
import type { DbConnectionSummary, DbExportResult, DbSchemaMatch, DbTableApplyResult, DbTableColumns, DbConnectionTest, DbHistoryEntry, DbQueryResult, DbTable, DbTableDetail, RedisInfo, DbTableRows, RedisKeyDetail, RedisScanResult, SavedQuery } from '@quiver/core';
import { SMOKE_CERTS } from '../fake-network';
import { startFakePostgres } from '../fake-postgres';
import { startFakeRedis } from '../fake-redis';
import { askedOutcome, definePart, outcomeOf, pullChange, scratchProject, secretBindings, until, type Outcome } from '../part';
import { dbCopyChecks } from './db/copy';

export default definePart({
  name: 'db',
  summary: 'Databases: SQLite, the fake Redis directly and through the fake Grafana, live MySQL/PostgreSQL when configured, agents over MCP, the grid and key browser',
  async run(t) {
    const { host, check, run, ws, folder, rpc, toolNames: names } = t;
    const { fakeRedis } = t.fixtures;

    // ---------- databases: SQLite through node:sqlite ----------
    const sqlite = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'sqlite', name: 'smoke sqlite', file: 'data/smoke.db' } }, ws.id);
    check('db: sqlite connection saved', sqlite.kind === 'sqlite' && sqlite.hasPassword === false && sqlite.file === 'data/smoke.db');
    const sqliteTest = await run<DbConnectionTest>('db.connection.test', { id: sqlite.id }, ws.id);
    check('db: sqlite connects', sqliteTest.ok && sqliteTest.serverVersion.startsWith('SQLite'), sqliteTest.serverVersion);

    // An agent reads a tunnel command with the credentials of a URL in it masked; saving it back keeps the stored one.
    {
      const tunnel = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name: 'smoke masked tunnel', access: { type: 'command', command: 'tunnel --via https://u:db-cmd-pw-1@bastion.test {port}' } } }, ws.id);
      const agentGet = await host.invoke('db.connection.get', { id: tunnel.id }, { caller: 'mcp', workspaceId: ws.id });
      const shownAccess = agentGet.ok ? (agentGet.result as DbConnectionSummary).access : null;
      const file = path.join(folder, '.quiver', 'db-connections', `${tunnel.id}.json`);
      const before = await fs.readFile(file, 'utf8').catch(() => '');
      const back = await host.invoke('db.connection.save', { connection: { ...(agentGet.ok ? (agentGet.result as DbConnectionSummary) : {}), name: 'smoke masked tunnel renamed' } }, { caller: 'mcp', workspaceId: ws.id });
      const after = await fs.readFile(file, 'utf8').catch(() => '');
      check(
        'db agent masks: db_connection_get masks URL credentials in a tunnel command, and an agent saving it back keeps the command',
        shownAccess?.type === 'command' && shownAccess.command === 'tunnel --via https://u:••••••••@bastion.test {port}' && back.ok && !JSON.stringify(back.result).includes('db-cmd-pw-1') && before.includes('db-cmd-pw-1') && after.includes('db-cmd-pw-1') && after.includes('renamed'),
        { shownAccess, back: back.ok || back.error, after: after.slice(0, 300) },
      );
      await run('db.connection.delete', { id: tunnel.id }, ws.id);
    }

    // A connection file written by hand (another key order, defaults left out): an agent's rename still keeps the
    // credentials in its access, and an agent's save that changes the access names what the masks replaced.
    {
      const made = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name: 'smoke hand-written', access: { type: 'command', command: 'tunnel --via https://u:db-hand-pw-1@bastion.test {port}' } } }, ws.id);
      const file = path.join(folder, '.quiver', 'db-connections', `${made.id}.json`);
      const written = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
      const handWritten = { updatedAt: written.updatedAt, createdAt: written.createdAt, access: { command: 'tunnel --via https://u:db-hand-pw-1@bastion.test {port}', type: 'command' }, kind: 'redis', name: 'smoke hand-written', id: made.id };
      await fs.writeFile(file, JSON.stringify(handWritten, null, 2));
      const asAgent = { caller: 'mcp' as const, workspaceId: ws.id };
      const shown = await host.invoke('db.connection.get', { id: made.id }, asAgent);
      const renamed = await host.invoke('db.connection.save', { connection: { ...(shown.ok ? (shown.result as DbConnectionSummary) : {}), name: 'smoke hand-written renamed' } }, asAgent);
      const afterRename = await fs.readFile(file, 'utf8');
      check(
        'db agent masks: an agent renaming a hand-written connection file (other key order, defaults left out) keeps the credentials in its access',
        shown.ok && renamed.ok && afterRename.includes('db-hand-pw-1') && afterRename.includes('renamed') && !(renamed.result as { secretsDropped?: string[] }).secretsDropped,
        { renamed: renamed.ok ? renamed.result : renamed.error, afterRename: afterRename.slice(0, 300) },
      );
      const permsBefore = host.config.get().mcp;
      await run('config.update', { patch: { mcp: { ...permsBefore, permissions: { mode: 'allow', rules: [] } } } }, null);
      try {
        const access = shown.ok ? (shown.result as DbConnectionSummary).access : null;
        const changed = access?.type === 'command' ? { ...access, command: access.command.replace('bastion.test', 'other.test') } : access;
        const repointed = await host.invoke('db.connection.save', { connection: { ...(shown.ok ? (shown.result as DbConnectionSummary) : {}), access: changed } }, asAgent);
        check(
          'db agent masks: an agent save that changes the access reports the credential the mask replaced (secretsDropped)',
          repointed.ok && JSON.stringify((repointed.result as { secretsDropped?: string[] }).secretsDropped) === JSON.stringify(['access.command']) && !(await fs.readFile(file, 'utf8')).includes('db-hand-pw-1'),
          repointed.ok ? repointed.result : repointed.error,
        );
      } finally {
        await run('config.update', { patch: { mcp: { ...host.config.get().mcp, permissions: permsBefore.permissions, allowMutating: permsBefore.allowMutating } } }, null);
      }
      await run('db.connection.delete', { id: made.id }, ws.id);
    }

    // db.schema.search reports unreachable connections in its result: their messages are scrubbed for agents with the
    // secrets of every environment (not only the active one).
    {
      const secretHost = 'smoke-db-secret-host-4321.invalid';
      const env = await run<{ id: string; name: string }>('api.environment.create', { name: 'smoke db inactive secrets' }, ws.id);
      await run('api.environment.save', { environment: { ...env, variables: [{ id: 'h', key: 'dbHost', value: secretHost, enabled: true, secret: true }] } }, ws.id);
      const unreachable = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'mysql', name: 'smoke unreachable', host: secretHost, port: 3306 } }, ws.id);
      const uiSearch = await run<{ errors: { message: string }[] }>('db.schema.search', { query: 'x', connectionId: unreachable.id }, ws.id);
      const agentSearch = await host.invoke('db.schema.search', { query: 'x', connectionId: unreachable.id }, { caller: 'mcp', workspaceId: ws.id });
      const agentErrors = agentSearch.ok ? (agentSearch.result as { errors: { message: string }[] }).errors : [];
      check(
        'db agent masks: db_schema_search scrubs the errors it reports with the secrets of every environment; the UI reads them as they are',
        uiSearch.errors.some((e) => e.message.includes(secretHost)) && agentErrors.length === uiSearch.errors.length && !JSON.stringify(agentErrors).includes(secretHost),
        { ui: uiSearch.errors, agent: agentSearch.ok ? agentErrors : agentSearch.error },
      );
      await run('db.connection.delete', { id: unreachable.id }, ws.id);
      await run('api.environment.delete', { id: env.id }, ws.id);
    }
    const seeded = await run<DbQueryResult[]>(
      'db.query.run',
      {
        connectionId: sqlite.id,
        query: `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE);
          INSERT INTO users (name, email) VALUES ('Ada', 'ada@example.com'), ('Linus', 'linus@example.com');
          SELECT * FROM users ORDER BY id;`,
      },
      ws.id,
    );
    check('db: multi-statement script', seeded.length === 3 && seeded[1].affectedRows === 2, seeded.map((r) => r.kind));
    check(
      'db: rows come back as arrays with columns',
      seeded[2].kind === 'rows' && seeded[2].columns.map((c) => c.name).join(',') === 'id,name,email' && seeded[2].rows[0][1] === 'Ada',
      seeded[2].rows,
    );
    const tables = await run<DbTable[]>('db.schema.tables', { connectionId: sqlite.id }, ws.id);
    check('db: schema.tables', tables.some((t) => t.name === 'users' && t.type === 'table'), tables);
    const detail = await run<DbTableDetail>('db.schema.table', { connectionId: sqlite.id, table: 'users' }, ws.id);
    check('db: schema.table columns and indexes', detail.columns.length === 3 && detail.columns[0].key === 'PRI' && detail.indexes.some((i) => i.unique && i.columns.includes('email')) && Boolean(detail.ddl));
    const page = await run<DbTableRows>('db.table.rows', { connectionId: sqlite.id, table: 'users', where: "name = 'Ada'", orderBy: 'id', direction: 'desc' }, ws.id);
    check('db: table.rows with filter', page.total === 1 && page.rows.length === 1 && page.rows[0][1] === 'Ada', page);
    const capped = await run<DbQueryResult[]>('db.query.run', { connectionId: sqlite.id, query: 'SELECT * FROM users', maxRows: 1 }, ws.id);
    check('db: maxRows truncates', capped[0].rowCount === 1 && capped[0].truncated === true);
    const bad = await host.invoke('db.query.run', { connectionId: sqlite.id, query: 'SELECT * FROM nope' }, { caller: 'ui', workspaceId: ws.id });
    check('db: sql errors are reported', !bad.ok && bad.error.code === 'REQUEST_FAILED' && /no such table/.test(bad.error.message), bad.ok ? 'ok?' : bad.error.message);
    const dbHistory = await run<DbHistoryEntry[]>('db.history.list', { limit: 10 }, ws.id);
    check('db: history recorded', dbHistory.length === 3 && dbHistory[0].ok === false && dbHistory[1].ok === true, dbHistory.length);
    const savedQuery = await run<SavedQuery>('db.query.save', { query: { name: 'all users', connectionId: sqlite.id, text: 'SELECT * FROM users' } }, ws.id);
    const savedQueries = await run<SavedQuery[]>('db.query.list', {}, ws.id);
    check('db: saved queries', savedQueries.some((q) => q.id === savedQuery.id && q.name === 'all users'));

    // Foreign keys in both directions, the columns overview and the schema search.
    await run(
      'db.query.run',
      { connectionId: sqlite.id, query: `CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), total REAL); INSERT INTO orders (user_id, total) VALUES (1, 9.5), (2, 20);`, record: false },
      ws.id,
    );
    const ordersDetail = await run<DbTableDetail>('db.schema.table', { connectionId: sqlite.id, table: 'orders' }, ws.id);
    const usersDetail = await run<DbTableDetail>('db.schema.table', { connectionId: sqlite.id, table: 'users' }, ws.id);
    check(
      'db: schema.table reports the primary key and foreign keys both ways',
      ordersDetail.primaryKey.join() === 'id' &&
        ordersDetail.foreignKeys.length === 1 &&
        ordersDetail.foreignKeys[0].columns.join() === 'user_id' &&
        ordersDetail.foreignKeys[0].refTable === 'users' &&
        ordersDetail.foreignKeys[0].refColumns.join() === 'id' &&
        usersDetail.referencedBy.some((k) => k.table === 'orders' && k.columns.join() === 'user_id'),
      { orders: ordersDetail.foreignKeys, users: usersDetail.referencedBy },
    );
    const overview = await run<DbTableColumns[]>('db.schema.columns', { connectionId: sqlite.id }, ws.id);
    check('db: schema.columns lists every table with its columns', overview.find((t) => t.name === 'users')?.columns.map((c) => c.name).join() === 'id,name,email' && overview.some((t) => t.name === 'orders'), overview);
    const found = await run<{ matches: DbSchemaMatch[]; errors: unknown[] }>('db.schema.search', { query: 'mail' }, ws.id);
    check('db: schema.search finds columns across connections', found.matches.some((m) => m.table === 'users' && m.column === 'email' && m.connectionId === sqlite.id) && found.errors.length === 0, found);

    // Row edits: a preview, then insert, update and delete in one transaction, and a rollback when a key matches two rows.
    const preview = await run<DbTableApplyResult>(
      'db.table.apply',
      { connectionId: sqlite.id, table: 'users', preview: true, edits: [{ kind: 'update', key: { id: 1 }, values: { name: 'Ada L.' } }] },
      ws.id,
    );
    check('db: table.apply preview returns the statements without running them', !preview.applied && preview.statements.join() === `UPDATE "main"."users" SET "name" = 'Ada L.' WHERE "id" = 1`, preview);
    const applied = await run<DbTableApplyResult>(
      'db.table.apply',
      {
        connectionId: sqlite.id,
        table: 'users',
        edits: [
          { kind: 'insert', values: { name: 'Grace', email: 'grace@example.com' } },
          { kind: 'update', key: { id: 2 }, values: { name: 'Linus T.' } },
          { kind: 'insert', values: { name: 'Temp', email: 'temp@example.com' } },
        ],
      },
      ws.id,
    );
    const afterApply = await run<DbTableRows>('db.table.rows', { connectionId: sqlite.id, table: 'users', orderBy: 'id' }, ws.id);
    const tempId = afterApply.rows.find((r) => r[1] === 'Temp')?.[0];
    const rowsRemoved = await run<DbTableApplyResult>('db.table.apply', { connectionId: sqlite.id, table: 'users', edits: [{ kind: 'delete', key: { id: tempId } }, { kind: 'update', key: { id: 2 }, values: { name: 'Linus' } }] }, ws.id);
    const afterRemove = await run<DbTableRows>('db.table.rows', { connectionId: sqlite.id, table: 'users', orderBy: 'id' }, ws.id);
    check(
      'db: table.apply inserts, updates and deletes by key',
      applied.applied && applied.affectedRows === 3 && afterApply.rows.length === 4 && afterApply.rows[1][1] === 'Linus T.' && rowsRemoved.affectedRows === 2 && afterRemove.rows.length === 3 && afterRemove.rows[1][1] === 'Linus' && afterRemove.rows[2][1] === 'Grace',
      { applied, afterApply: afterApply.rows, rowsRemoved, afterRemove: afterRemove.rows },
    );
    await run('db.query.run', { connectionId: sqlite.id, query: "INSERT INTO users (name, email) VALUES ('Dup', 'dup1@example.com'), ('Dup', 'dup2@example.com')", record: false }, ws.id);
    const conflict = await host.invoke('db.table.apply', { connectionId: sqlite.id, table: 'users', edits: [{ kind: 'update', key: { name: 'Dup' }, values: { name: 'Dup2' } }] }, { caller: 'ui', workspaceId: ws.id });
    const dupRows = await run<DbTableRows>('db.table.rows', { connectionId: sqlite.id, table: 'users', where: "name = 'Dup'" }, ws.id);
    check('db: table.apply rolls back when a key matches two rows', !conflict.ok && conflict.error.code === 'CONFLICT' && dupRows.rows.length === 2, conflict.ok ? 'ok?' : conflict.error.message);
    await run('db.query.run', { connectionId: sqlite.id, query: "DELETE FROM users WHERE name = 'Dup'", record: false }, ws.id);

    // Export: every format as text, and a file in the workspace.
    const csv = await run<DbExportResult>('db.export', { connectionId: sqlite.id, format: 'csv', table: 'users', orderBy: 'id' }, ws.id);
    const md = await run<DbExportResult>('db.export', { connectionId: sqlite.id, format: 'markdown', query: 'SELECT id, name FROM users ORDER BY id' }, ws.id);
    const inserts = await run<DbExportResult>('db.export', { connectionId: sqlite.id, format: 'sql', table: 'users', where: 'id = 1' }, ws.id);
    const jsonFile = await run<DbExportResult>('db.export', { connectionId: sqlite.id, format: 'json', table: 'users', orderBy: 'id', path: 'exports/users' }, ws.id);
    const exportedUsers = JSON.parse(await fs.readFile(path.join(folder, 'exports', 'users.json'), 'utf8')) as { name: string }[];
    check(
      'db: export renders csv, markdown and INSERTs, and writes a json file',
      csv.text?.split('\n')[0] === 'id,name,email' &&
        csv.rows === 3 &&
        md.text?.startsWith('| id | name |\n| --- | --- |\n| 1 | Ada |') === true &&
        inserts.text === `INSERT INTO "users" ("id", "name", "email") VALUES (1, 'Ada', 'ada@example.com');` &&
        jsonFile.path?.endsWith('users.json') === true &&
        jsonFile.text === null &&
        exportedUsers.map((r) => r.name).join() === 'Ada,Linus,Grace',
      { csv: csv.text, md: md.text, inserts: inserts.text, jsonFile, exportedUsers },
    );

    // An agent's export file: only inside the project and never under .quiver, checked with the extension added, before
    // the connection is even opened (an unknown connection is not what fails) and before the user is asked. The user
    // still exports anywhere.
    {
      const outsideBase = path.join(t.hooksFolder, `db-agent-export-${Date.now()}`);
      const agentOutside = await outcomeOf(t, 'db.export', { connectionId: sqlite.id, format: 'csv', table: 'users', path: outsideBase }, 'mcp', true);
      const agentNoConnection = await outcomeOf(t, 'db.export', { connectionId: 'no-such-connection', format: 'csv', query: 'SELECT 1', path: outsideBase }, 'mcp', true);
      const agentQuiver = await outcomeOf(t, 'db.export', { connectionId: sqlite.id, format: 'json', table: 'users', path: '.quiver/db-queries/planted' }, 'mcp', true);
      const askedOutside = await askedOutcome(t, 'db.export', { connectionId: sqlite.id, format: 'csv', table: 'users', path: outsideBase });
      const agentInside = await outcomeOf(t, 'db.export', { connectionId: sqlite.id, format: 'csv', table: 'users', path: 'exports/agent' }, 'mcp', true);
      const uiOutside = await outcomeOf(t, 'db.export', { connectionId: sqlite.id, format: 'csv', table: 'users', path: outsideBase });
      const written = (p: string) => fs.stat(p).then(() => true, () => false);
      check(
        'db: an agent export outside the project or into .quiver is refused before any connection or prompt; inside it works, and the user still exports anywhere',
        !agentOutside.ok && agentOutside.reason === 'path-refused' && !agentNoConnection.ok && agentNoConnection.reason === 'path-refused' && !agentQuiver.ok && agentQuiver.message?.includes('.quiver') === true &&
          !askedOutside.ok && !askedOutside.asked && agentInside.ok && (await written(path.join(folder, 'exports', 'agent.csv'))) && !(await written(path.join(folder, '.quiver', 'db-queries', 'planted.json'))) &&
          uiOutside.ok && (await written(`${outsideBase}.csv`)),
        { agentOutside, agentNoConnection, agentQuiver, askedOutside, agentInside: agentInside.ok || agentInside.message, uiOutside: uiOutside.ok || uiOutside.message },
      );
      await fs.rm(`${outsideBase}.csv`, { force: true });
      await fs.rm(path.join(folder, 'exports', 'agent.csv'), { force: true });
    }

    // History filters, a transaction that is rolled back, and cancel on an engine that cannot be interrupted.
    const historyHits = await run<DbHistoryEntry[]>('db.history.list', { search: 'grace', limit: 50 }, ws.id);
    const historyFailed = await run<DbHistoryEntry[]>('db.history.list', { ok: false, limit: 50 }, ws.id);
    check('db: history.list searches text and filters by outcome', historyHits.length > 0 && historyHits.every((e) => /grace/i.test(e.text)) && historyFailed.length > 0 && historyFailed.every((e) => !e.ok), { hits: historyHits.length, failed: historyFailed.length });
    const begun = await run<{ inTransaction: boolean }>('db.transaction', { connectionId: sqlite.id, action: 'begin' }, ws.id);
    await run('db.query.run', { connectionId: sqlite.id, query: "INSERT INTO users (name, email) VALUES ('Rolled', 'rolled@example.com')", record: false }, ws.id);
    const during = (await run<(DbConnectionSummary & { inTransaction: boolean })[]>('db.connection.list', {}, ws.id)).find((c) => c.id === sqlite.id);
    const rolledBack = await run<{ inTransaction: boolean }>('db.transaction', { connectionId: sqlite.id, action: 'rollback' }, ws.id);
    const afterRollback = await run<DbTableRows>('db.table.rows', { connectionId: sqlite.id, table: 'users', where: "name = 'Rolled'" }, ws.id);
    check('db: a transaction can be begun and rolled back', begun.inTransaction && during?.inTransaction === true && !rolledBack.inTransaction && afterRollback.rows.length === 0, { begun, during: during?.inTransaction, rolledBack, left: afterRollback.rows.length });
    const cancel = await run<{ supported: boolean; cancelled: boolean }>('db.query.cancel', { connectionId: sqlite.id }, ws.id);
    check('db: query.cancel says when the engine cannot be interrupted', cancel.supported === false && cancel.cancelled === false, cancel);
    await run('db.query.run', { connectionId: sqlite.id, query: "DELETE FROM users WHERE name = 'Grace'; DROP TABLE orders", record: false }, ws.id);

    // ---------- databases: Redis through the fake RESP server ----------
    const redis = await run<DbConnectionSummary>(
      'db.connection.save',
      { connection: { kind: 'redis', name: 'smoke redis', host: '127.0.0.1', port: fakeRedis.port }, password: 'hunter2' },
      ws.id,
    );
    check('db: redis connection stores password flag', redis.hasPassword === true);
    const redisOnDisk = await fs.readFile(path.join(folder, '.quiver', 'db-connections', `${redis.id}.json`), 'utf8');
    check('db: password not written to committed file', !redisOnDisk.includes('hunter2'));
    const dbSecrets = JSON.parse(await fs.readFile(path.join(folder, '.quiver', 'local', 'db-secrets.json'), 'utf8')) as Record<string, string>;
    check('db: password stored encrypted locally', typeof dbSecrets[redis.id] === 'string' && /^(enc|plain):/.test(dbSecrets[redis.id]));
    const redisTest = await run<DbConnectionTest>('db.connection.test', { id: redis.id }, ws.id);
    check('db: redis connects with stored password', redisTest.serverVersion === 'Redis 7.2.0-fake', redisTest.serverVersion);
    const wrongPassword = await host.invoke(
      'db.connection.test',
      { connection: { kind: 'redis', name: 'x', host: '127.0.0.1', port: fakeRedis.port }, password: 'nope' },
      { caller: 'ui', workspaceId: ws.id },
    );
    check('db: redis rejects wrong password', !wrongPassword.ok && /WRONGPASS/.test(wrongPassword.error.message), wrongPassword.ok ? 'ok?' : wrongPassword.error.message);
    const scan = await run<RedisScanResult>('db.redis.keys', { connectionId: redis.id, pattern: 'user:*' }, ws.id);
    check('db: redis scan', scan.done && scan.keys.length === 2 && scan.keys.every((k) => k.type === 'hash'), scan);
    const hash = await run<RedisKeyDetail>('db.redis.key', { connectionId: redis.id, key: 'user:1' }, ws.id);
    check('db: redis hash detail', hash.type === 'hash' && (hash.value as Record<string, string>).name === 'Ada' && hash.length === 2, hash);
    const session = await run<RedisKeyDetail>('db.redis.key', { connectionId: redis.id, key: 'session:abc' }, ws.id);
    check('db: redis string with ttl', session.type === 'string' && session.ttl > 0 && String(session.value).includes('userId'), session);
    const zset = await run<RedisKeyDetail>('db.redis.key', { connectionId: redis.id, key: 'scores' }, ws.id);
    check('db: redis zset pairs', zset.type === 'zset' && JSON.stringify(zset.value) === '[["linus",7],["ada",10]]', zset.value);
    const redisCmds = await run<DbQueryResult[]>('db.query.run', { connectionId: redis.id, query: 'SET smoke "hello world"\nGET smoke\nLRANGE queue 0 -1' }, ws.id);
    check('db: redis console commands', redisCmds.length === 3 && redisCmds[1].value === 'hello world' && Array.isArray(redisCmds[2].value) && redisCmds[2].value.length === 3, redisCmds.map((r) => r.value));
    const redisInfo = await run<RedisInfo>('db.redis.info', { connectionId: redis.id }, ws.id);
    check('db: redis.info boils INFO and DBSIZE down', redisInfo.version === '7.2.0-fake' && redisInfo.connectedClients === 3 && redisInfo.hitRate === 0.9 && (redisInfo.keys ?? 0) >= 6 && redisInfo.uptimeSeconds === 4242, redisInfo);
    const exact = await run<DbQueryResult[]>('db.redis.command', { connectionId: redis.id, commands: [['SET', 'smoke:multi', 'line one\nline "two"', 'EX', '120'], ['GET', 'smoke:multi'], ['TTL', 'smoke:multi']] }, ws.id);
    check('db: redis.command passes arguments exactly, line breaks and quotes included', exact[1].value === 'line one\nline "two"' && Number(exact[2].value) > 100, exact.map((r) => r.value));
    // Key completion: names by SCAN MATCH <escaped prefix>*, capped.
    {
      const many = Array.from({ length: 12 }, (_, i) => ['SET', `smoke:many:${String(i).padStart(2, '0')}`, 'x']);
      await run('db.redis.command', { connectionId: redis.id, commands: [['SET', 'smoke:glob*[1]?\\', 'x'], ['SET', 'smoke:globzz', 'x'], ...many] }, ws.id);
      type Suggest = { keys: string[]; complete: boolean };
      const users = await run<Suggest>('db.redis.suggest', { connectionId: redis.id, prefix: 'user:' }, ws.id);
      const glob = await run<Suggest>('db.redis.suggest', { connectionId: redis.id, prefix: 'smoke:glob*[' }, ws.id);
      const capped = await run<Suggest>('db.redis.suggest', { connectionId: redis.id, prefix: 'smoke:many:', limit: 5 }, ws.id);
      const none = await run<Suggest>('db.redis.suggest', { connectionId: redis.id, prefix: 'nothing:' }, ws.id);
      const agent = await host.invoke('db.redis.suggest', { connectionId: redis.id, prefix: 'user:' }, { caller: 'mcp', workspaceId: ws.id });
      check(
        'db: redis.suggest lists the keys starting with a prefix, escapes glob characters, stops at the limit and is open to agents',
        users.complete && users.keys.join() === 'user:1,user:2' &&
          glob.complete && glob.keys.join() === 'smoke:glob*[1]?\\' &&
          !capped.complete && capped.keys.join() === 'smoke:many:00,smoke:many:01,smoke:many:02,smoke:many:03,smoke:many:04' &&
          none.complete && none.keys.length === 0 &&
          agent.ok,
        { users, glob, capped, none, agent: agent.ok ? 'ok' : agent.error.message },
      );
      await run('db.redis.command', { connectionId: redis.id, commands: [['DEL', 'smoke:glob*[1]?\\', 'smoke:globzz', ...many.map((c) => c[1])]] }, ws.id);
    }
    await fs.writeFile(path.join(folder, '.env'), `REDIS_HOST=127.0.0.1\nPG_DATABASE=app\n`, 'utf8');
    const templated = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name: 'templated redis', host: '{{REDIS_HOST}}', port: fakeRedis.port }, password: 'hunter2' }, ws.id);
    const templatedTest = await run<DbConnectionTest>('db.connection.test', { id: templated.id }, ws.id);
    check('db: {{variables}} in a connection resolve from the workspace .env', templatedTest.ok && templated.host === '{{REDIS_HOST}}', { host: templated.host, version: templatedTest.serverVersion });
    await run('db.connection.delete', { id: templated.id }, ws.id);

    // ---------- databases: Redis through a Grafana Redis data source (the fake Grafana in front of the fake Redis) ----------
    const { fakeGrafana } = t.fixtures;
    const outcome = async (id: string, input: unknown, caller: 'ui' | 'mcp' = 'ui') => {
      const out = await host.invoke(id, input, { caller, workspaceId: ws.id });
      return out.ok ? { ok: true as const, value: out.result } : { ok: false as const, code: out.error.code, message: out.error.message, details: out.error.details as Record<string, unknown> | undefined };
    };
    const said = (o: Awaited<ReturnType<typeof outcome>>) => (o.ok ? 'ok' : `${o.code}: ${o.message}`);
    const grafanaAccess = (datasourceUid: string, datasourceName: string) => ({ type: 'grafana', grafanaUrl: `${fakeGrafana.url}/?orgId=1`, datasourceUid, datasourceName });
    const grafanaRedis = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name: 'grafana redis', access: grafanaAccess('redis-smoke', 'Redis-Smoke') } }, ws.id);
    const grafanaOnDisk = JSON.parse(await fs.readFile(path.join(folder, '.quiver', 'db-connections', `${grafanaRedis.id}.json`), 'utf8')) as DbConnectionSummary;
    check(
      'db: a Redis connection through a Grafana data source is committed with the address normalised and no secret',
      JSON.stringify(grafanaOnDisk.access) === JSON.stringify({ type: 'grafana', grafanaUrl: fakeGrafana.url, datasourceUid: 'redis-smoke', datasourceName: 'Redis-Smoke' }) && grafanaRedis.hasPassword === false,
      grafanaOnDisk.access,
    );
    // An agent pointing it at another Grafana would have the user's next sign-in open there: that needs mutations.
    {
      const agentMove = await outcome('db.connection.save', { connection: { id: grafanaRedis.id, kind: 'redis', name: 'grafana redis', access: { ...grafanaAccess('redis-smoke', 'Redis-Smoke'), grafanaUrl: 'https://grafana.example.invalid' } } }, 'mcp');
      const agentSame = await outcome('db.connection.save', { connection: { id: grafanaRedis.id, kind: 'redis', name: 'grafana redis', access: grafanaAccess('redis-smoke', 'Redis-Smoke') } }, 'mcp');
      check(
        'db: an agent moving a Redis-through-Grafana connection to another Grafana needs mutations (the same address does not)',
        !agentMove.ok && agentMove.code === 'MUTATION_BLOCKED' && agentSame.ok,
        { agentMove: said(agentMove), agentSame: said(agentSame) },
      );
    }
    const sqlViaGrafana = await outcome('db.connection.save', { connection: { kind: 'postgres', name: 'x', access: grafanaAccess('redis-smoke', 'Redis-Smoke') } });
    const indexViaGrafana = await outcome('db.connection.save', { connection: { kind: 'redis', name: 'x', dbIndex: 2, access: grafanaAccess('redis-smoke', 'Redis-Smoke') } });
    check(
      'db: Grafana access is refused for SQL kinds and with a database index',
      !sqlViaGrafana.ok && sqlViaGrafana.code === 'INVALID_INPUT' && sqlViaGrafana.message.includes('only reach Redis') && !indexViaGrafana.ok && indexViaGrafana.code === 'INVALID_INPUT',
      { sql: said(sqlViaGrafana), index: said(indexViaGrafana) },
    );

    const grafanaSignedOut = await outcome('db.redis.keys', { connectionId: grafanaRedis.id, pattern: '*' });
    check(
      'db: through Grafana without a session the call asks for a sign-in, with the address for the Sign in button',
      !grafanaSignedOut.ok && grafanaSignedOut.code === 'SIGN_IN_REQUIRED' && grafanaSignedOut.details?.['grafanaUrl'] === fakeGrafana.url,
      said(grafanaSignedOut),
    );
    const grafanaLogins0 = fakeGrafana.seen.logins;
    const grafanaSignIn = await run<{ state: string; user: { email: string } | null }>('db.grafana.signin', { grafanaUrl: fakeGrafana.url }, ws.id);
    const sharedLogs = await run<{ id: string }>('logs.connection.save', { connection: { name: 'shared session', grafanaUrl: fakeGrafana.url } }, ws.id);
    const logsSees = await run<{ state: string }>('logs.session', { id: sharedLogs.id }, ws.id);
    const signInHidden = host.registry.list().find((c) => c.id === 'db.grafana.signin')?.hidden === true;
    check(
      'db: signing in for Redis opens the Grafana login once, is the Logs session too, and is not offered to agents',
      grafanaSignIn.state === 'signed-in' && fakeGrafana.seen.logins === grafanaLogins0 + 1 && logsSees.state === 'signed-in' && signInHidden,
      { state: grafanaSignIn.state, logins: fakeGrafana.seen.logins - grafanaLogins0, logs: logsSees.state, signInHidden },
    );
    const agentSources = await outcome('db.grafana.redis.datasources', { grafanaUrl: fakeGrafana.url }, 'mcp');
    const sources = agentSources.ok ? (agentSources.value as { uid: string; name: string; cliDisabled: boolean }[]) : [];
    check(
      'db: agents list the Redis data sources of a Grafana, and only those',
      agentSources.ok && sources.map((s) => `${s.uid}:${s.cliDisabled}`).join() === 'redis-ro:true,redis-smoke:false,redis-down:false' && names.includes('db_grafana_redis_datasources'),
      agentSources.ok ? sources : said(agentSources),
    );

    // A password left stored from before the connection went through Grafana (unbound: written straight into the local
    // file) is not one the Grafana driver takes, so it neither locks the connection nor is checked against a binding.
    {
      const secretsFile = path.join(folder, '.quiver', 'local', 'db-secrets.json');
      const before = await fs.readFile(secretsFile, 'utf8').catch(() => '{}');
      await fs.writeFile(secretsFile, JSON.stringify({ ...(JSON.parse(before) as Record<string, string>), [grafanaRedis.id]: host.api.secrets.encrypt('leftover') }, null, 2));
      await run('db.connection.disconnect', { id: grafanaRedis.id }, ws.id);
      const leftover = await outcome('db.connection.test', { id: grafanaRedis.id });
      await fs.writeFile(secretsFile, before);
      check('db: a leftover stored password does not lock a Redis connection through Grafana, which takes none', leftover.ok, said(leftover));
    }
    const grafanaTest = await run<DbConnectionTest>('db.connection.test', { id: grafanaRedis.id }, ws.id);
    check('db: through Grafana the test runs PING and INFO through the data source', grafanaTest.serverVersion === 'Redis 7.2.0-fake via Grafana (Redis-Smoke)', grafanaTest.serverVersion);
    const awkward = 'line one\nline "two" it\'s $HOME';
    const sentBefore = fakeGrafana.seen.redis.length;
    const roundTrip = await run<DbQueryResult[]>(
      'db.redis.command',
      { connectionId: grafanaRedis.id, commands: [['SET', 'smoke:grafana', awkward], ['GET', 'smoke:grafana'], ['EXISTS', 'smoke:grafana'], ['DEL', 'smoke:grafana'], ['EXISTS', 'smoke:grafana'], ['GET', 'smoke:grafana']] },
      ws.id,
    );
    check(
      'db: through Grafana SET, GET, EXISTS and DEL round trip a value with quotes, a line break and a dollar, one CLI query each',
      JSON.stringify(roundTrip.map((r) => r.value)) === JSON.stringify(['OK', awkward, 1, 1, 0, null]) && fakeGrafana.seen.redis.length === sentBefore + 6 && fakeGrafana.seen.redis[sentBefore] === `SET smoke:grafana 'line one\nline "two" it'\\''s $HOME'`,
      { values: roundTrip.map((r) => r.value), sent: fakeGrafana.seen.redis.slice(sentBefore) },
    );
    const grafanaConsole = await run<DbQueryResult[]>('db.query.run', { connectionId: grafanaRedis.id, query: 'SET smoke:num 007\nGET smoke:num\nLRANGE queue 0 -1\nDEL smoke:num' }, ws.id);
    check(
      'db: the console through Grafana keeps numeric strings as strings and lists as arrays',
      grafanaConsole[1]?.value === '007' && JSON.stringify(grafanaConsole[2]?.value) === JSON.stringify(['job-1', 'job-2', 'job-3']) && grafanaConsole[2]?.rowCount === 3,
      grafanaConsole.map((r) => r.value),
    );
    const grafanaScan = await run<RedisScanResult>('db.redis.keys', { connectionId: grafanaRedis.id, pattern: 'user:*' }, ws.id);
    const grafanaHash = await run<RedisKeyDetail>('db.redis.key', { connectionId: grafanaRedis.id, key: 'user:1' }, ws.id);
    const grafanaString = await run<RedisKeyDetail>('db.redis.key', { connectionId: grafanaRedis.id, key: 'session:abc' }, ws.id);
    const grafanaZset = await run<RedisKeyDetail>('db.redis.key', { connectionId: grafanaRedis.id, key: 'scores' }, ws.id);
    const grafanaInfo = await run<RedisInfo>('db.redis.info', { connectionId: grafanaRedis.id }, ws.id);
    check(
      'db: through Grafana the key browser scans with type and TTL, shows a hash, a string with its TTL, a sorted set and the server info',
      grafanaScan.done &&
        grafanaScan.keys.map((k) => `${k.key}:${k.type}:${k.ttl}`).join() === 'user:1:hash:-1,user:2:hash:-1' &&
        (grafanaHash.value as Record<string, string>).name === 'Ada' &&
        grafanaHash.length === 2 &&
        grafanaString.type === 'string' &&
        grafanaString.ttl > 0 &&
        String(grafanaString.value).includes('"userId":1') &&
        JSON.stringify(grafanaZset.value) === '[["linus",7],["ada",10]]' &&
        grafanaInfo.version === '7.2.0-fake' &&
        grafanaInfo.hitRate === 0.9 &&
        (grafanaInfo.keys ?? 0) >= 6,
      { scan: grafanaScan.keys, hash: grafanaHash.value, string: grafanaString, zset: grafanaZset.value, info: grafanaInfo },
    );

    const pluginError = await outcome('db.query.run', { connectionId: grafanaRedis.id, query: 'BOGUS x' });
    const selectRefused = await outcome('db.query.run', { connectionId: grafanaRedis.id, query: 'SELECT 1' });
    const sentBeforeRefusal = fakeGrafana.seen.redis.length;
    const surrogate = await outcome('db.redis.command', { connectionId: grafanaRedis.id, commands: [['SET', 'smoke:ok', 'fine'], ['SET', 'smoke:bad', 'half \uD800 pair']] });
    check(
      "db: through Grafana the plugin's error comes back verbatim, SELECT is refused, and an argument Grafana cannot carry is refused before anything runs",
      !pluginError.ok &&
        pluginError.message === "ERR unknown command 'BOGUS'" &&
        !selectRefused.ok &&
        selectRefused.code === 'INVALID_INPUT' &&
        selectRefused.message.includes('SELECT cannot run through Grafana') &&
        !surrogate.ok &&
        surrogate.code === 'INVALID_INPUT' &&
        surrogate.message.includes('lone UTF-16 surrogate') &&
        fakeGrafana.seen.redis.length === sentBeforeRefusal,
      { pluginError: said(pluginError), select: said(selectRefused), surrogate: said(surrogate), sent: fakeGrafana.seen.redis.slice(sentBeforeRefusal) },
    );
    const agentWrite = await outcome('db.redis.command', { connectionId: grafanaRedis.id, commands: [['SET', 'smoke:agent', 'x']] }, 'mcp');
    const agentRead = await outcome('db.redis.command', { connectionId: grafanaRedis.id, commands: [['GET', 'user:1'], ['TYPE', 'user:1']] }, 'mcp');
    const agentConsoleWrite = await outcome('db.query.run', { connectionId: grafanaRedis.id, query: 'FLUSHALL' }, 'mcp');
    check(
      'db: through Grafana agents may read but a write is gated the same as on a direct connection',
      !agentWrite.ok && agentWrite.code === 'MUTATION_BLOCKED' && !agentConsoleWrite.ok && agentConsoleWrite.code === 'MUTATION_BLOCKED' && agentRead.ok,
      { write: said(agentWrite), console: said(agentConsoleWrite), read: said(agentRead) },
    );

    const unreachable = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name: 'grafana unreachable', access: grafanaAccess('redis-down', 'Redis-Unreachable') } }, ws.id);
    const unreachableTest = await outcome('db.connection.test', { id: unreachable.id });
    check(
      "db: Grafana's bare 500 Query data error says the data source cannot reach Redis",
      !unreachableTest.ok && unreachableTest.message === 'Grafana could not reach Redis through data source Redis-Unreachable; ask the Grafana admin to run Save & test on it.',
      said(unreachableTest),
    );
    const moved = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name: 'grafana moved', access: grafanaAccess('z2A9WFrDz', 'Redis-Smoke') } }, ws.id);
    const movedTest = await outcome('db.connection.test', { id: moved.id });
    const movedTo = movedTest.ok ? null : (movedTest.details?.['datasourceMoved'] as { uid: string; name: string } | undefined);
    check(
      'db: a data source whose uid changed is found by name, and the error offers the new uid',
      !movedTest.ok && movedTest.code === 'NOT_FOUND' && movedTest.message.includes('uid redis-smoke') && movedTo?.uid === 'redis-smoke' && movedTest.details?.['connectionId'] === moved.id,
      said(movedTest),
    );

    const readOnly = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name: 'grafana read-only', access: grafanaAccess('redis-ro', 'Redis-ReadOnly') } }, ws.id);
    const readOnlyTest = await run<DbConnectionTest>('db.connection.test', { id: readOnly.id }, ws.id);
    const readOnlyScan = await run<RedisScanResult>('db.redis.keys', { connectionId: readOnly.id, pattern: 'user:*' }, ws.id);
    const readOnlyHash = await run<RedisKeyDetail>('db.redis.key', { connectionId: readOnly.id, key: 'user:2' }, ws.id);
    const readOnlyInfo = await run<RedisInfo>('db.redis.info', { connectionId: readOnly.id }, ws.id);
    const readOnlyWrite = await outcome('db.redis.command', { connectionId: readOnly.id, commands: [['GET', 'user:1']] });
    {
      // Key completion through Grafana: SCAN in CLI mode, the plugin's TMSCAN with the CLI off.
      type Suggest = { keys: string[]; complete: boolean };
      await run('db.redis.command', { connectionId: grafanaRedis.id, commands: [['SET', 'smoke:g*lob', 'x'], ['SET', 'smoke:gxlob', 'x']] }, ws.id);
      const cli = await run<Suggest>('db.redis.suggest', { connectionId: grafanaRedis.id, prefix: 'user:' }, ws.id);
      const cliGlob = await run<Suggest>('db.redis.suggest', { connectionId: grafanaRedis.id, prefix: 'smoke:g*' }, ws.id);
      const fixed = await run<Suggest>('db.redis.suggest', { connectionId: readOnly.id, prefix: 'smoke:g*' }, ws.id);
      await run('db.redis.command', { connectionId: grafanaRedis.id, commands: [['DEL', 'smoke:g*lob', 'smoke:gxlob']] }, ws.id);
      check(
        'db: redis.suggest works through Grafana, with the CLI and with only the fixed commands, glob characters escaped',
        cli.complete && cli.keys.join() === 'user:1,user:2' && cliGlob.keys.join() === 'smoke:g*lob' && fixed.complete && fixed.keys.join() === 'smoke:g*lob',
        { cli, cliGlob, fixed },
      );
    }
    check(
      "db: with the data source's CLI turned off the key browser reads through the plugin's fixed commands and commands are refused",
      readOnlyTest.serverVersion === 'Redis 7.2.0-fake via Grafana (Redis-ReadOnly), read-only: CLI turned off' &&
        readOnlyScan.keys.map((k) => `${k.key}:${k.type}:${k.ttl}`).join() === 'user:1:hash:-1,user:2:hash:-1' &&
        (readOnlyHash.value as Record<string, string>).name === 'Linus' &&
        readOnlyInfo.version === '7.2.0-fake' &&
        !readOnlyWrite.ok &&
        readOnlyWrite.message.includes('CLI is turned off on Grafana data source Redis-ReadOnly') &&
        !fakeGrafana.seen.redis.includes('CLI sent to a data source with the CLI turned off'),
      { version: readOnlyTest.serverVersion, scan: readOnlyScan.keys, hash: readOnlyHash.value, info: readOnlyInfo.version, write: said(readOnlyWrite) },
    );
    for (const c of [unreachable, moved, readOnly]) await run('db.connection.delete', { id: c.id }, ws.id);

    // Signing out from Logs ends the session for Redis too; the Logs part then starts signed out, as when run alone.
    await run('logs.signout', { id: sharedLogs.id }, ws.id);
    const afterSignOut = await outcome('db.redis.keys', { connectionId: grafanaRedis.id, pattern: '*' });
    check('db: signing out of Grafana in Logs signs the Redis connection out too', !afterSignOut.ok && afterSignOut.code === 'SIGN_IN_REQUIRED', said(afterSignOut));
    await run('logs.connection.delete', { id: sharedLogs.id }, ws.id);

    // Optional: a live MySQL server, e.g. QUIVER_SMOKE_MYSQL=mysql://root:secret@127.0.0.1:3306/test
    if (process.env.QUIVER_SMOKE_MYSQL) {
      const url = new URL(process.env.QUIVER_SMOKE_MYSQL);
      const mysql = await run<DbConnectionSummary>(
        'db.connection.save',
        {
          connection: { kind: 'mysql', name: 'smoke mysql', host: url.hostname, port: Number(url.port) || 3306, user: decodeURIComponent(url.username), database: url.pathname.replace(/^\//, '') },
          password: decodeURIComponent(url.password),
        },
        ws.id,
      );
      const mysqlTest = await run<DbConnectionTest>('db.connection.test', { id: mysql.id }, ws.id);
      check('db: mysql connects', mysqlTest.ok, mysqlTest.serverVersion);
      const dbs = await run<string[]>('db.schema.databases', { connectionId: mysql.id }, ws.id);
      check('db: mysql databases', dbs.length > 0, dbs);
      const one = await run<DbQueryResult[]>('db.query.run', { connectionId: mysql.id, query: "SELECT 1 AS one, NOW() AS at; SHOW VARIABLES LIKE 'version'" }, ws.id);
      check('db: mysql query', one.length === 2 && one[0].rows[0][0] === 1 && one[1].kind === 'rows', one);
      if (mysql.database) {
        const mysqlTables = await run<DbTable[]>('db.schema.tables', { connectionId: mysql.id }, ws.id);
        check('db: mysql tables', Array.isArray(mysqlTables), mysqlTables.length);
      }
    } else {
      console.log('SKIP db: mysql (set QUIVER_SMOKE_MYSQL=mysql://user:pass@host:port/db to run)');
    }

    // Optional: a live PostgreSQL server, e.g. QUIVER_SMOKE_POSTGRES=postgres://postgres:secret@127.0.0.1:5432/postgres
    if (process.env.QUIVER_SMOKE_POSTGRES) {
      const parsed = parseConnectionUrl(process.env.QUIVER_SMOKE_POSTGRES);
      check('db: postgres url parses', parsed?.connection.kind === 'postgres', parsed);
      const pg = await run<DbConnectionSummary>('db.connection.save', { connection: { ...parsed!.connection, name: 'smoke postgres' }, password: parsed!.password ?? undefined }, ws.id);
      const pgTest = await run<DbConnectionTest>('db.connection.test', { id: pg.id }, ws.id);
      check('db: postgres connects', pgTest.ok && pgTest.serverVersion.startsWith('PostgreSQL'), pgTest.serverVersion);
      const schemas = await run<string[]>('db.schema.databases', { connectionId: pg.id }, ws.id);
      check('db: postgres schemas, public first', schemas[0] === 'public', schemas);
      const table = `quiver_smoke_${Date.now().toString(36)}`;
      await run('db.query.run', { connectionId: pg.id, query: `CREATE TABLE ${table} (id serial PRIMARY KEY, name text NOT NULL, big bigint, at timestamptz DEFAULT now()); CREATE TABLE ${table}_child (id serial PRIMARY KEY, parent_id int REFERENCES ${table}(id)); CREATE TABLE ${table}_pair (tenant int, id int, note text, PRIMARY KEY (tenant, id)); CREATE TABLE ${table}_include (id int, code jsonb, email text, PRIMARY KEY (id, code) INCLUDE (email));`, record: false }, ws.id);
      try {
        const applied = await run<DbTableApplyResult>('db.table.apply', { connectionId: pg.id, table, edits: [{ kind: 'insert', values: { name: 'Ada', big: '1234567890123456789' } }, { kind: 'insert', values: { name: 'Linus' } }] }, ws.id);
        const rows = await run<DbTableRows>('db.table.rows', { connectionId: pg.id, table, orderBy: 'id' }, ws.id);
        const pgDetail = await run<DbTableDetail>('db.schema.table', { connectionId: pg.id, table }, ws.id);
        const selected = await run<DbQueryResult[]>('db.query.run', { connectionId: pg.id, query: `SELECT id, name, big FROM ${table} ORDER BY id; UPDATE ${table} SET name = 'Ada L' WHERE id = 1` }, ws.id);
        check(
          'db: postgres rows, bigints as text, keys, foreign keys and affected counts',
          applied.affectedRows === 2 &&
            rows.rows.length === 2 &&
            rows.rows[0][2] === '1234567890123456789' &&
            pgDetail.primaryKey.join() === 'id' &&
            pgDetail.referencedBy.some((k) => k.table === `${table}_child`) &&
            Boolean(pgDetail.ddl?.includes('PRIMARY KEY')) &&
            selected[0].kind === 'rows' &&
            selected[1].kind === 'affected' &&
            selected[1].affectedRows === 1,
          { applied, rows: rows.rows, detail: pgDetail, selected },
        );
        // The grid's whole path on a composite key: the key from the catalog, then edits keyed by it.
        const pair = `${table}_pair`;
        const pairKey = (await run<DbTableDetail>('db.schema.table', { connectionId: pg.id, table: pair }, ws.id)).primaryKey;
        await run('db.table.apply', { connectionId: pg.id, table: pair, edits: [{ kind: 'insert', values: { tenant: 1, id: 1, note: 'a' } }, { kind: 'insert', values: { tenant: 1, id: 2, note: 'b' } }, { kind: 'insert', values: { tenant: 2, id: 1, note: 'c' } }] }, ws.id);
        const pairEdited = await run<DbTableApplyResult>('db.table.apply', { connectionId: pg.id, table: pair, edits: [{ kind: 'update', key: { tenant: 1, id: 1 }, values: { note: 'edited' } }, { kind: 'delete', key: { tenant: 1, id: 2 } }] }, ws.id);
        const pairRows = await run<DbQueryResult[]>('db.query.run', { connectionId: pg.id, query: `SELECT tenant, id, note FROM ${pair} ORDER BY tenant, id`, record: false }, ws.id);
        check(
          'db: postgres edits and deletes a row by its composite key',
          pairKey.join() === 'tenant,id' && pairEdited.affectedRows === 2 && JSON.stringify(pairRows[0].rows) === JSON.stringify([[1, 1, 'edited'], [2, 1, 'c']]),
          { pairKey, pairEdited, rows: pairRows[0].rows },
        );
        // Columns an index only carries along (INCLUDE, PostgreSQL 11 and later) are no part of the key.
        const included = await run<DbTableDetail>('db.schema.table', { connectionId: pg.id, table: `${table}_include` }, ws.id);
        check('db: a postgres primary key leaves out the columns its index only includes', included.primaryKey.join() === 'id,code' && included.indexes.map((i) => i.columns.join()).join(';') === 'id,code', { primaryKey: included.primaryKey, indexes: included.indexes });
        const pgColumns = await run<DbTableColumns[]>('db.schema.columns', { connectionId: pg.id }, ws.id);
        check('db: postgres columns overview', pgColumns.find((t) => t.name === table)?.columns.map((c) => c.name).join() === 'id,name,big,at', pgColumns.find((t) => t.name === table));
        const pgCancel = await run<{ supported: boolean; cancelled: boolean }>('db.query.cancel', { connectionId: pg.id }, ws.id);
        check('db: postgres cancel is supported', pgCancel.supported === true, pgCancel);
      } finally {
        await run('db.query.run', { connectionId: pg.id, query: `DROP TABLE ${table}_include; DROP TABLE ${table}_pair; DROP TABLE ${table}_child; DROP TABLE ${table}`, record: false }, ws.id);
        await run('db.connection.delete', { id: pg.id }, ws.id);
      }
    } else {
      console.log('SKIP db: postgres (set QUIVER_SMOKE_POSTGRES=postgres://user:pass@host:port/db to run)');
    }

    // ---------- the databases on a server, for the connection form: the fake PostgreSQL ----------
    const pgSchemas = ['public', 'analytics', 'audit', 'billing', 'crm', 'events', 'finance', 'hr', 'inventory', 'reporting', 'reporting_archive', 'sales', 'staging', 'tmp'];
    const fakePg = await startFakePostgres({ password: 'pg-secret', databases: ['analytics', 'app', 'postgres'], schemas: pgSchemas, missing: ['nope'], denied: ['locked'] });
    const pgDraft = (database: string) => ({ kind: 'postgres', name: '', host: '127.0.0.1', port: fakePg.port, user: 'dev', database });
    const listed = async (input: unknown) => {
      const before = fakePg.seen.connects.length;
      const out = await outcome('db.connection.databases', input);
      return { out, tried: fakePg.seen.connects.slice(before).map((c) => c.database) };
    };
    const blank = await listed({ connection: pgDraft(''), password: 'pg-secret' });
    check(
      'db: an empty Database lists the server through the postgres database, not one named after the user',
      blank.out.ok && JSON.stringify(blank.out.value) === JSON.stringify(['analytics', 'app', 'postgres']) && blank.tried.join() === 'postgres',
      blank,
    );
    const mistyped = await listed({ connection: pgDraft('nope'), password: 'pg-secret' });
    const locked = await listed({ connection: pgDraft('locked'), password: 'pg-secret' });
    check(
      'db: a database that does not exist or refuses the user falls back to postgres',
      mistyped.out.ok && mistyped.tried.join() === 'nope,postgres' && locked.out.ok && locked.tried.join() === 'locked,postgres',
      { mistyped, locked },
    );
    // Nothing could be reached: what is reported is the database asked for, not the last fallback tried.
    const pgRestricted = await startFakePostgres({ password: 'pg-secret', databases: [], missing: ['typo'], denied: ['postgres', 'template1'] });
    const restricted = await outcome('db.connection.databases', { connection: { ...pgDraft('typo'), port: pgRestricted.port }, password: 'pg-secret' });
    const restrictedTried = pgRestricted.seen.connects.map((c) => c.database).join();
    await pgRestricted.close();
    check('db: when every database refuses, the error names the one asked for', !restricted.ok && /"typo" does not exist/.test(said(restricted)) && restrictedTried === 'typo,postgres,template1', { said: said(restricted), restrictedTried });
    const pgWrongPassword = await listed({ connection: pgDraft('app'), password: 'wrong' });
    check('db: a wrong password is reported once, not retried on other databases', !pgWrongPassword.out.ok && /password authentication failed/.test(said(pgWrongPassword.out)) && pgWrongPassword.tried.join() === 'app', pgWrongPassword);
    const pgSaved = await run<DbConnectionSummary>('db.connection.save', { connection: { ...pgDraft('app'), name: 'fake postgres' }, password: 'pg-secret' }, ws.id);
    const passwordsBefore = fakePg.seen.passwords.length;
    const byId = await listed({ id: pgSaved.id });
    const draftOfSaved = await listed({ connection: { ...pgDraft('app'), id: pgSaved.id, name: 'fake postgres' } });
    check(
      'db: a saved connection lists with its stored password, by id and from the form',
      byId.out.ok && draftOfSaved.out.ok && fakePg.seen.passwords.slice(passwordsBefore).every((p) => p === 'pg-secret') && fakePg.seen.passwords.length === passwordsBefore + 2,
      { byId, draftOfSaved },
    );
    // A page of rows says where it came from, for "Copy path": the database connected to, not the template naming it.
    const pgTemplated = await run<DbConnectionSummary>('db.connection.save', { connection: { ...pgDraft('{{PG_DATABASE}}'), name: 'templated postgres' }, password: 'pg-secret' }, ws.id);
    const pgPage = await run<DbTableRows>('db.table.rows', { connectionId: pgTemplated.id, table: 'orders' }, ws.id);
    await run('db.connection.delete', { id: pgTemplated.id }, ws.id);
    const sqlitePage = await run<DbTableRows>('db.table.rows', { connectionId: sqlite.id, table: 'users' }, ws.id);
    check(
      'db: table rows say which database and schema they were read from, a {{variable}} filled in',
      JSON.stringify(pgPage.location) === JSON.stringify({ database: 'app', schema: 'public' }) && JSON.stringify(sqlitePage.location) === JSON.stringify({ database: null, schema: null }),
      { postgres: pgPage.location, sqlite: sqlitePage.location },
    );
    // An agent reads that database name too, but not when a secret names it: here a .env key called like one, with a value too short to be scrubbed.
    {
      const envFile = path.join(folder, '.env');
      const envBefore = await fs.readFile(envFile, 'utf8');
      await fs.writeFile(envFile, `${envBefore}\nSMOKE_DB_TOKEN=zq\n`, 'utf8');
      const secretNamed = await run<DbConnectionSummary>('db.connection.save', { connection: { ...pgDraft('{{SMOKE_DB_TOKEN}}'), name: 'secret database' }, password: 'pg-secret' }, ws.id);
      try {
        const databaseFor = async (connectionId: string, caller: 'ui' | 'mcp') => {
          const page = await outcome('db.table.rows', { connectionId, table: 'orders' }, caller);
          return page.ok ? (page.value as DbTableRows).location?.database : said(page);
        };
        const seen = { user: await databaseFor(secretNamed.id, 'ui'), agent: await databaseFor(secretNamed.id, 'mcp'), agentPlain: await databaseFor(pgSaved.id, 'mcp') };
        check('db agent masks: the database name of a page of rows is masked for an agent when a secret variable holds it, and shown when the connection says it', seen.user === 'zq' && seen.agent === REDACTED && seen.agentPlain === 'app', seen);
      } finally {
        await run('db.connection.delete', { id: secretNamed.id }, ws.id);
        await fs.writeFile(envFile, envBefore, 'utf8');
      }
    }
    // The grid's editing needs this key: catalog names come as name[], which pg does not turn into arrays by itself. The edit itself runs in the live checks above.
    const pgOrders = await outcome('db.schema.table', { connectionId: pgSaved.id, table: 'orders' });
    const pgOrdersDetail = pgOrders.ok ? (pgOrders.value as DbTableDetail) : null;
    check(
      'db: a postgres table comes back with its composite key, index and foreign key columns as lists',
      JSON.stringify(pgOrdersDetail?.primaryKey) === JSON.stringify(['tenant_id', 'id']) &&
        JSON.stringify(pgOrdersDetail?.indexes.map((i) => i.columns)) === JSON.stringify([['tenant_id', 'id'], ['customer_id']]) &&
        JSON.stringify(pgOrdersDetail?.foreignKeys.map((k) => [k.columns, k.refColumns])) === JSON.stringify([[['customer_id'], ['id']]]) &&
        JSON.stringify(pgOrdersDetail?.referencedBy.map((k) => [k.columns, k.refColumns])) === JSON.stringify([[['tenant_id', 'order_id'], ['tenant_id', 'id']]]) &&
        pgOrdersDetail?.columns.map((c) => c.key).join() === 'PRI,PRI,MUL' &&
        Boolean(pgOrdersDetail?.ddl?.includes('PRIMARY KEY ("tenant_id", "id")')),
      pgOrders.ok ? pgOrdersDetail : said(pgOrders),
    );
    // The tree's schema filter is a view preference in the workspace state: what the schema commands return is unchanged, and deleting a connection drops its entry.
    {
      const filters = async () => (await run<{ value: Record<string, string[]> | null }>('workspace.state.get', { key: 'db.schemaFilter' }, ws.id)).value ?? {};
      const throwaway = await run<DbConnectionSummary>('db.connection.save', { connection: { ...pgDraft('app'), name: 'throwaway postgres' }, password: 'pg-secret' }, ws.id);
      await run('workspace.state.set', { key: 'db.schemaFilter', value: { ...(await filters()), [pgSaved.id]: ['public'], [throwaway.id]: ['public', 'hr'] } }, ws.id);
      const forAgents = await outcome('db.schema.databases', { connectionId: pgSaved.id }, 'mcp');
      await run('db.connection.delete', { id: throwaway.id }, ws.id);
      const left = await filters();
      check(
        'db: a schema filter leaves db.schema.databases whole for agents, and deleting a connection drops its filter but no other',
        forAgents.ok && JSON.stringify(forAgents.value) === JSON.stringify(pgSchemas) && !(throwaway.id in left) && JSON.stringify(left[pgSaved.id]) === '["public"]',
        { forAgents: forAgents.ok ? forAgents.value : said(forAgents), left },
      );
      delete left[pgSaved.id];
      await run('workspace.state.set', { key: 'db.schemaFilter', value: left }, ws.id);
    }
    const notServer = await outcome('db.connection.databases', { id: sqlite.id });
    check('db: SQLite has no databases to pick from', !notServer.ok && /no databases to pick/.test(said(notServer)), said(notServer));
    const agentById = await outcome('db.connection.databases', { id: pgSaved.id }, 'mcp');
    const agentElsewhere = await outcome('db.connection.databases', { connection: { ...pgDraft('app'), id: pgSaved.id, name: 'fake postgres', host: 'attacker.example' } }, 'mcp');
    check(
      'db: agents may list a saved connection, but not send its stored password to another host',
      names.includes('db_connection_databases') && agentById.ok && !agentElsewhere.ok && agentElsewhere.code === 'MUTATION_BLOCKED',
      { agentById: said(agentById), agentElsewhere: said(agentElsewhere) },
    );

    // A stored password is bound on this machine to the address the user saved it for: a pull that points the committed
    // connection at another server (here another fake PostgreSQL) does not take it along, for anyone, until it is typed again.
    {
      const other = await startFakePostgres({ password: 'pg-secret', databases: ['app'] });
      try {
        const unbound = (o: Outcome, why: RegExp) => !o.ok && o.code === 'AUTH_REQUIRED' && o.reason === 'secret-unbound' && why.test(o.message ?? '');
        const bound = await run<DbConnectionSummary>('db.connection.save', { connection: { ...pgDraft('app'), name: 'bound postgres' }, password: 'pg-secret' }, ws.id);
        const boundOnSave = (await secretBindings(t, 'db-secret')).includes(bound.id);
        const before = await outcomeOf(t, 'db.connection.test', { id: bound.id });
        const pulled = await pullChange(t, 'db-connections', bound.id, { port: other.port }, async () => (await run<DbConnectionSummary>('db.connection.get', { id: bound.id }, ws.id)).port === other.port);
        const afterPull = await outcomeOf(t, 'db.schema.tables', { connectionId: bound.id });
        const agentAfterPull = await outcomeOf(t, 'db.connection.test', { id: bound.id }, 'mcp');
        const formAfterPull = await outcomeOf(t, 'db.connection.databases', { connection: { ...pgDraft('app'), port: other.port, id: bound.id, name: 'bound postgres' } });
        const dialledAfterPull = other.seen.connects.length;
        // The user saves the new address but leaves the password field as it is: the binding stays where it was.
        await run('db.connection.save', { connection: { ...pgDraft('app'), id: bound.id, name: 'bound postgres', port: other.port } }, ws.id);
        const keptStored = await outcomeOf(t, 'db.connection.test', { id: bound.id });
        // An agent with mutations allowed saves a password: it is stored, but it binds nothing.
        const agentSave = await outcomeOf(t, 'db.connection.save', { connection: { ...pgDraft('app'), id: bound.id, name: 'bound postgres', port: other.port }, password: 'pg-secret' }, 'mcp', true);
        const afterAgentSave = await outcomeOf(t, 'db.connection.test', { id: bound.id });
        const dialledBeforeReentry = other.seen.connects.length;
        await run('db.connection.save', { connection: { ...pgDraft('app'), id: bound.id, name: 'bound postgres', port: other.port }, password: 'pg-secret' }, ws.id);
        const reentered = await outcomeOf(t, 'db.connection.test', { id: bound.id });
        check(
          'db: a stored password goes only to the address it was saved for: after a pulled change of address the next use, by the UI or an agent, is refused (secret-unbound) and nothing is dialled; saving the new address without the password or an agent saving one does not bind it; typing it again does',
          boundOnSave && before.ok && pulled &&
            unbound(afterPull, /saved for a different address/) && unbound(agentAfterPull, /enter the password again/) && unbound(formAfterPull, /different address/) && dialledAfterPull === 0 &&
            unbound(keptStored, /different address/) && agentSave.ok && unbound(afterAgentSave, /different address/) && dialledBeforeReentry === 0 &&
            reentered.ok && other.seen.passwords.at(-1) === 'pg-secret',
          { boundOnSave, before, pulled, afterPull, agentAfterPull, formAfterPull, dialledAfterPull, keptStored, agentSave, afterAgentSave, dialledBeforeReentry, reentered },
        );
        // A password stored before Quiver bound them (written straight into the local file, as an older version did) is refused once, with a message saying so.
        const legacy = await run<DbConnectionSummary>('db.connection.save', { connection: { ...pgDraft('app'), name: 'legacy postgres' } }, ws.id);
        const secretsFile = path.join(folder, '.quiver', 'local', 'db-secrets.json');
        const doc = JSON.parse(await fs.readFile(secretsFile, 'utf8')) as Record<string, string>;
        await fs.writeFile(secretsFile, JSON.stringify({ ...doc, [legacy.id]: doc[bound.id] }, null, 2));
        const seenBefore = fakePg.seen.connects.length;
        const legacyUse = await outcomeOf(t, 'db.connection.test', { id: legacy.id });
        const legacyDialled = fakePg.seen.connects.length - seenBefore;
        await run('db.connection.delete', { id: bound.id }, ws.id);
        await run('db.connection.delete', { id: legacy.id }, ws.id);
        const left = await secretBindings(t, 'db-secret');
        check(
          'db: a password stored before bindings is refused with a message to enter it again, and deleting a connection drops its binding',
          unbound(legacyUse, /before Quiver recorded/) && legacyDialled === 0 && !left.includes(bound.id) && !left.includes(legacy.id),
          { legacyUse, legacyDialled, left },
        );
      } finally {
        await other.close();
      }
    }

    // TLS verifies the server's certificate (its chain and the host name) unless the user, in Quiver, accepts any
    // certificate for one connection; an agent can neither set that nor use a connection that has it. The fakes serve
    // the smoke's server certificate (certs/), signed by a CA this machine does not trust.
    let tlsConnectionId: string | null = null;
    let caConnectionId: string | null = null;
    {
      const tlsFiles = { key: await fs.readFile(path.join(SMOKE_CERTS, 'server.key')), cert: await fs.readFile(path.join(SMOKE_CERTS, 'server.crt')) };
      const tlsPg = await startFakePostgres({ password: 'pg-secret', databases: ['app'], tls: tlsFiles });
      const tlsRedis = await startFakeRedis({ tls: tlsFiles });
      try {
        const unverified = (o: Outcome) => !o.ok && o.reason === 'tls-unverified' && /certificate could not be verified/.test(o.message ?? '') && /Accept any certificate \(not verified\)/.test(o.message ?? '');
        const agentRefused = (o: Outcome) => !o.ok && o.code === 'INVALID_INPUT' && o.message === INSECURE_REFUSAL;
        const draft = { kind: 'postgres', name: 'tls postgres', host: '127.0.0.1', port: tlsPg.port, user: 'dev', database: 'app', ssl: true };
        const saved = await run<DbConnectionSummary>('db.connection.save', { connection: draft, password: 'pg-secret' }, ws.id);
        tlsConnectionId = saved.id;
        const byDefault = await outcomeOf(t, 'db.connection.test', { id: saved.id });
        const formDefault = await outcomeOf(t, 'db.connection.test', { connection: draft, password: 'pg-secret' });
        check(
          'db tls: a connection with TLS verifies the server certificate by default: one the machine does not trust is refused with a message naming "Accept any certificate", and no password is sent',
          unverified(byDefault) && unverified(formDefault) && tlsPg.seen.tls >= 2 && tlsPg.seen.passwords.length === 0 && saved.sslInsecure === false,
          { byDefault, formDefault, handshakes: tlsPg.seen.tls, passwords: tlsPg.seen.passwords },
        );

        // An agent never sets the option: on a new draft, over the stored connection, in a test or a database list; with mutations allowed, and before the user is asked.
        const agentSave = await outcomeOf(t, 'db.connection.save', { connection: { ...draft, id: saved.id, sslInsecure: true } }, 'mcp', true);
        const agentNew = await outcomeOf(t, 'db.connection.save', { connection: { ...draft, name: 'agent tls', sslInsecure: true } }, 'mcp', true);
        const agentTest = await outcomeOf(t, 'db.connection.test', { connection: { ...draft, sslInsecure: true }, password: 'pg-secret' }, 'mcp', true);
        const agentList = await outcomeOf(t, 'db.connection.databases', { connection: { ...draft, sslInsecure: true }, password: 'pg-secret' }, 'mcp', true);
        const askedSave = await askedOutcome(t, 'db.connection.save', { connection: { ...draft, name: 'agent tls asked', sslInsecure: true } });
        const stillVerified = (await run<DbConnectionSummary>('db.connection.get', { id: saved.id }, ws.id)).sslInsecure;
        const agentMade = (await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id)).filter((c) => c.name.startsWith('agent tls'));
        check(
          'db tls: an agent cannot turn the certificate check off: saving, testing or listing with sslInsecure is refused, also with mutations allowed and before the user is asked',
          agentRefused(agentSave) && agentRefused(agentNew) && agentRefused(agentTest) && agentRefused(agentList) && agentRefused(askedSave) && !askedSave.asked && stillVerified === false && agentMade.length === 0 && tlsPg.seen.passwords.length === 0,
          { agentSave, agentNew, agentTest, agentList, askedSave, stillVerified, agentMade: agentMade.length },
        );

        // The user ticks it in Quiver, typing the password again (the binding includes the option): it connects.
        await run('db.connection.save', { connection: { ...draft, id: saved.id, sslInsecure: true }, password: 'pg-secret' }, ws.id);
        const userTest = await outcomeOf(t, 'db.connection.test', { id: saved.id });
        const userOpen = await outcomeOf(t, 'db.schema.databases', { connectionId: saved.id });
        const openForUi = (await run<(DbConnectionSummary & { connected: boolean })[]>('db.connection.list', {}, ws.id)).find((c) => c.id === saved.id)?.connected;
        check(
          'db tls: with "Accept any certificate" set from Quiver the connection opens over TLS with its password',
          userTest.ok && userOpen.ok && openForUi === true && tlsPg.seen.passwords.at(-1) === 'pg-secret',
          { userTest, userOpen, openForUi },
        );

        // That connection is the user's: an agent cannot use it, though the UI has its driver open, nor save over it.
        const passwordsBefore = tlsPg.seen.passwords.length;
        const agentUse = await outcomeOf(t, 'db.schema.databases', { connectionId: saved.id }, 'mcp');
        const agentQuery = await outcomeOf(t, 'db.query.run', { connectionId: saved.id, query: 'SELECT version()' }, 'mcp');
        const agentById = await outcomeOf(t, 'db.connection.test', { id: saved.id }, 'mcp');
        const agentDatabases = await outcomeOf(t, 'db.connection.databases', { id: saved.id }, 'mcp');
        const agentCancel = await outcomeOf(t, 'db.query.cancel', { connectionId: saved.id }, 'mcp');
        // Saving back what it read, renamed: the stored connection accepts any certificate, so that is refused too.
        const agentRead = await outcomeOf(t, 'db.connection.get', { id: saved.id }, 'mcp');
        const agentRename = await outcomeOf(t, 'db.connection.save', { connection: { ...(agentRead.result as DbConnectionSummary), name: 'tls postgres (agent)' } }, 'mcp', true);
        const askedWrite = await askedOutcome(t, 'db.query.run', { connectionId: saved.id, query: 'DELETE FROM orders' });
        const uiStill = await outcomeOf(t, 'db.schema.databases', { connectionId: saved.id });
        check(
          'db tls: an agent cannot use a connection that accepts any certificate, also while the UI has it open (no pooled driver handed over), nor save over it; a write is refused before the user is asked',
          [agentUse, agentQuery, agentById, agentDatabases, agentCancel, agentRename, askedWrite].every(agentRefused) && !askedWrite.asked && uiStill.ok && tlsPg.seen.passwords.length === passwordsBefore,
          { agentUse, agentQuery, agentById, agentDatabases, agentCancel, agentRename, askedWrite, uiStill, passwords: tlsPg.seen.passwords.length - passwordsBefore },
        );

        // A pull that turns the check off on a connection whose password is stored does not take the password along.
        const pulledTo = await run<DbConnectionSummary>('db.connection.save', { connection: { ...draft, name: 'tls pulled' }, password: 'pg-secret' }, ws.id);
        const handshakes = tlsPg.seen.tls;
        const pulled = await pullChange(t, 'db-connections', pulledTo.id, { sslInsecure: true }, async () => (await run<DbConnectionSummary>('db.connection.get', { id: pulledTo.id }, ws.id)).sslInsecure === true);
        const afterPull = await outcomeOf(t, 'db.connection.test', { id: pulledTo.id });
        await run('db.connection.delete', { id: pulledTo.id }, ws.id);
        check(
          'db tls: a pulled change that sets "Accept any certificate" on a connection with a stored password is refused (secret-unbound) and nothing is dialled',
          pulled && !afterPull.ok && afterPull.code === 'AUTH_REQUIRED' && afterPull.reason === 'secret-unbound' && tlsPg.seen.tls === handshakes,
          { pulled, afterPull, handshakes: tlsPg.seen.tls - handshakes },
        );

        // Redis over TLS: the same check, the same option.
        const redisDraft = { kind: 'redis', name: 'tls redis', host: '127.0.0.1', port: tlsRedis.port, ssl: true };
        const redisDefault = await outcomeOf(t, 'db.connection.test', { connection: redisDraft, password: 'hunter2' });
        const redisInsecure = await outcomeOf(t, 'db.connection.test', { connection: { ...redisDraft, sslInsecure: true }, password: 'hunter2' });
        check('db tls: Redis over TLS refuses an untrusted certificate by default and connects with "Accept any certificate"', unverified(redisDefault) && redisInsecure.ok, { redisDefault, redisInsecure });

        // A draft that leaves the option out keeps the stored value (so an agent's partial save cannot turn it off by
        // omission), and an agent's save that turns it off is refused too: either way the user's setting stays.
        const { sslInsecure: _leftOut, ...readWithoutFlag } = agentRead.result as DbConnectionSummary;
        const agentPartial = await outcomeOf(t, 'db.connection.save', { connection: { ...readWithoutFlag, name: 'tls postgres partial' } }, 'mcp', true);
        const agentOff = await outcomeOf(t, 'db.connection.save', { connection: { ...readWithoutFlag, name: 'tls postgres off', sslInsecure: false } }, 'mcp', true);
        const keptFlag = await run<DbConnectionSummary>('db.connection.get', { id: saved.id }, ws.id);
        const trustRefused = (o: Outcome) => !o.ok && o.code === 'INVALID_INPUT' && o.reason === 'tls-trust';
        check(
          'db tls: an agent draft that leaves "Accept any certificate" out keeps it (and is refused, the connection accepting any certificate), one that turns it off is refused, and the stored option stays',
          agentRefused(agentPartial) && trustRefused(agentOff) && keptFlag.sslInsecure === true && keptFlag.name === 'tls postgres',
          { agentPartial, agentOff, keptFlag: { sslInsecure: keptFlag.sslInsecure, name: keptFlag.name } },
        );

        // The option where TLS does not apply (a SQLite connection) does nothing: an agent is not refused for it, and a save clears it.
        const sqliteFlagged = await pullChange(t, 'db-connections', sqlite.id, { ssl: true, sslInsecure: true, sslCa: 'x.pem' }, async () => (await run<DbConnectionSummary>('db.connection.get', { id: sqlite.id }, ws.id)).sslInsecure === true);
        const agentOnSqlite = await outcomeOf(t, 'db.query.run', { connectionId: sqlite.id, query: 'SELECT 1 AS one' }, 'mcp');
        const resaved = await run<DbConnectionSummary>('db.connection.save', { connection: await run<DbConnectionSummary>('db.connection.get', { id: sqlite.id }, ws.id) }, ws.id);
        const sqliteDraftAgent = await outcomeOf(t, 'db.connection.test', { connection: { kind: 'sqlite', name: 'agent sqlite tls', file: ':memory:', ssl: true, sslInsecure: true } }, 'mcp', true);
        check(
          'db tls: "Accept any certificate" left on a SQLite connection refuses no agent call, and a save clears it with TLS and the CA file',
          sqliteFlagged && agentOnSqlite.ok && sqliteDraftAgent.ok && resaved.ssl === false && resaved.sslInsecure === false && resaved.sslCa === '',
          { sqliteFlagged, agentOnSqlite, sqliteDraftAgent, resaved: { ssl: resaved.ssl, sslInsecure: resaved.sslInsecure, sslCa: resaved.sslCa } },
        );

        // A CA file of the connection's own (a private or a provider's CA) is trusted on top of the default list.
        const caDir = path.join(t.folder, 'tls-certs');
        await fs.mkdir(caDir, { recursive: true });
        const caFile = path.join(caDir, 'smoke-ca.pem');
        await fs.copyFile(path.join(SMOKE_CERTS, 'ca.crt'), caFile);
        await fs.copyFile(path.join(SMOKE_CERTS, 'ca.crt'), path.join(caDir, 'copy-ca.pem'));
        const caDraft = { ...draft, name: 'tls postgres ca', sslCa: 'tls-certs/smoke-ca.pem' };
        const caSaved = await run<DbConnectionSummary>('db.connection.save', { connection: caDraft, password: 'pg-secret' }, ws.id);
        caConnectionId = caSaved.id;
        const caTest = await outcomeOf(t, 'db.connection.test', { id: caSaved.id });
        const caAbsolute = await outcomeOf(t, 'db.connection.test', { connection: { ...caDraft, sslCa: caFile }, password: 'pg-secret' });
        const handshakesBefore = tlsPg.seen.tls;
        const caMissing = await outcomeOf(t, 'db.connection.test', { connection: { ...caDraft, sslCa: 'tls-certs/missing.pem' }, password: 'pg-secret' });
        const caOutside = await outcomeOf(t, 'db.connection.test', { connection: { ...caDraft, sslCa: '../outside-ca.pem' }, password: 'pg-secret' });
        const caNotPem = await outcomeOf(t, 'db.connection.test', { connection: { ...caDraft, sslCa: 'data/smoke.db' }, password: 'pg-secret' });
        const caNoHandshake = tlsPg.seen.tls === handshakesBefore;
        const insecureWins = await outcomeOf(t, 'db.connection.test', { connection: { ...caDraft, sslCa: 'tls-certs/missing.pem', sslInsecure: true }, password: 'pg-secret' });
        const caUnreadable = (o: Outcome, what: RegExp) => !o.ok && o.code === 'INVALID_INPUT' && o.reason === 'ssl-ca-unreadable' && what.test(o.message ?? '');
        check(
          'db tls: a connection with its CA file (relative to the project, or absolute) verifies a server that CA signed; a missing file, one outside the project or one with no certificate is a clear error before anything is dialled; "Accept any certificate" wins over the CA file',
          caTest.ok && caAbsolute.ok && caUnreadable(caMissing, /cannot be read/) && caUnreadable(caOutside, /not a file in the project/) && caUnreadable(caNotPem, /no PEM certificate/) && caNoHandshake && insecureWins.ok,
          { caTest, caAbsolute, caMissing, caOutside, caNotPem, caNoHandshake, insecureWins },
        );

        // An agent can use a connection with a CA file, but never sets, changes or drops one.
        const agentCaUse = await outcomeOf(t, 'db.schema.databases', { connectionId: caSaved.id }, 'mcp');
        const agentCaTest = await outcomeOf(t, 'db.connection.test', { id: caSaved.id }, 'mcp');
        const agentCaRead = (await outcomeOf(t, 'db.connection.get', { id: caSaved.id }, 'mcp')).result as DbConnectionSummary;
        const agentCaDraftTest = await outcomeOf(t, 'db.connection.test', { connection: { ...agentCaRead, sslCa: undefined } }, 'mcp', true);
        const agentCaRename = await outcomeOf(t, 'db.connection.save', { connection: { ...agentCaRead, name: 'tls postgres ca (agent)' } }, 'mcp', true);
        const agentCaChange = await outcomeOf(t, 'db.connection.save', { connection: { ...agentCaRead, sslCa: 'tls-certs/copy-ca.pem' } }, 'mcp', true);
        const agentCaDrop = await outcomeOf(t, 'db.connection.save', { connection: { ...agentCaRead, sslCa: '' } }, 'mcp', true);
        const agentCaNew = await outcomeOf(t, 'db.connection.save', { connection: { ...caDraft, name: 'agent ca' } }, 'mcp', true);
        const agentCaNewTest = await outcomeOf(t, 'db.connection.test', { connection: { ...caDraft, sslCa: caFile }, password: 'pg-secret' }, 'mcp', true);
        const askedCa = await askedOutcome(t, 'db.connection.save', { connection: { ...caDraft, name: 'agent ca asked' } });
        const caStored = await run<DbConnectionSummary>('db.connection.get', { id: caSaved.id }, ws.id);
        await run('db.connection.save', { connection: { ...caStored, name: 'tls postgres ca' } }, ws.id);
        const agentCaMade = (await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id)).filter((c) => c.name.startsWith('agent ca'));
        check(
          'db tls: an agent can use a connection with a CA file (and a draft of it that leaves the file out uses it), but cannot set, change or drop one, also with mutations allowed and before the user is asked',
          agentCaUse.ok && agentCaTest.ok && agentCaDraftTest.ok && agentCaRename.ok && [agentCaChange, agentCaDrop, agentCaNew, agentCaNewTest, askedCa].every(trustRefused) && !askedCa.asked && caStored.sslCa === 'tls-certs/smoke-ca.pem' && agentCaMade.length === 0,
          { agentCaUse, agentCaTest, agentCaDraftTest, agentCaRename, agentCaChange, agentCaDrop, agentCaNew, agentCaNewTest, askedCa, caStored: caStored.sslCa, agentCaMade: agentCaMade.length },
        );

        // The CA file's path and content are part of what the stored password is bound to: a swapped file or a pulled path asks for it again.
        const listCa = () => outcomeOf(t, 'db.connection.databases', { id: caSaved.id });
        const caListed = await listCa();
        const beforeSwap = tlsPg.seen.tls;
        await fs.copyFile(path.join(SMOKE_CERTS, 'client.crt'), caFile);
        const swapped = await listCa();
        const swapDialled = tlsPg.seen.tls !== beforeSwap;
        await fs.copyFile(path.join(SMOKE_CERTS, 'ca.crt'), caFile);
        const restored = await listCa();
        const pulledCa = await pullChange(t, 'db-connections', caSaved.id, { sslCa: 'tls-certs/copy-ca.pem' }, async () => (await run<DbConnectionSummary>('db.connection.get', { id: caSaved.id }, ws.id)).sslCa === 'tls-certs/copy-ca.pem');
        const afterCaPull = await listCa();
        await pullChange(t, 'db-connections', caSaved.id, { sslCa: 'tls-certs/smoke-ca.pem' }, async () => (await run<DbConnectionSummary>('db.connection.get', { id: caSaved.id }, ws.id)).sslCa === 'tls-certs/smoke-ca.pem');
        // The CA file is confirmed per machine on save, with or without a stored password: that refusal comes first.
        const unbound = (o: Outcome) => !o.ok && o.code === 'AUTH_REQUIRED' && o.reason === 'ssl-ca-not-approved';
        check(
          'db tls: a CA file is trusted only as the user saved it, by path and content: a swapped file or a pulled change of the path is refused (ssl-ca-not-approved) before anything is dialled',
          caListed.ok && unbound(swapped) && !swapDialled && restored.ok && pulledCa && unbound(afterCaPull),
          { caListed, swapped, swapDialled, restored, pulledCa, afterCaPull },
        );

        // Through a command tunnel the certificate is checked against the server name (the host field), not 127.0.0.1.
        const { fakeTsh } = t.fixtures;
        const viaTunnel = (host: string, extra: Record<string, unknown> = {}) =>
          outcomeOf(t, 'db.connection.test', { connection: { ...caDraft, name: 'tls tunnel', host, port: 0, access: { type: 'command', command: `${fakeTsh.command} __forward {port} ${tlsPg.port}` }, ...extra }, password: 'pg-secret' });
        const named = await viaTunnel('localhost');
        const wrongName = await viaTunnel('db.example.test');
        const legacy = await viaTunnel('127.0.0.1', { sslCa: '' });
        check(
          'db tls: through a command tunnel the certificate is checked against the server name; a wrong name is refused naming it, and one saved as 127.0.0.1 says to fill in the server name',
          named.ok && unverified(wrongName) && /not issued for db\.example\.test/.test(wrongName.message ?? '') && unverified(legacy) && /Server name \(for the certificate\)/.test(legacy.message ?? ''),
          { named, wrongName, legacy },
        );

        await run('db.connection.disconnect', { id: saved.id }, ws.id);
        await run('db.connection.disconnect', { id: caSaved.id }, ws.id);
      } finally {
        await tlsPg.close();
        await tlsRedis.close();
      }
    }

    check('mcp lists db tools', names.includes('db_query_run') && names.includes('db_redis_keys') && names.includes('db_table_rows'));
    const mcpRead = await rpc('tools/call', { name: 'db_query_run', arguments: { connectionId: sqlite.id, query: 'SELECT name FROM users ORDER BY id' } });
    const mcpRows = JSON.parse(mcpRead.result?.content?.[0]?.text ?? '[]') as DbQueryResult[];
    check('mcp runs read-only sql', mcpRead.result?.isError !== true && mcpRows[0]?.rows.length === 2, mcpRead.result?.content?.[0]?.text?.slice(0, 200));
    const mcpWrite = await rpc('tools/call', { name: 'db_query_run', arguments: { connectionId: sqlite.id, query: 'DELETE FROM users' } });
    check('mcp blocks write sql by default', mcpWrite.result?.isError === true && (mcpWrite.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED'));
    const stillThere = await run<DbQueryResult[]>('db.query.run', { connectionId: sqlite.id, query: 'SELECT COUNT(*) FROM users', record: false }, ws.id);
    check('mcp blocked write did not run', stillThere[0].rows[0][0] === 2);
    const mcpRedisWrite = await rpc('tools/call', { name: 'db_query_run', arguments: { connectionId: redis.id, query: 'FLUSHALL' } });
    check('mcp blocks redis writes by default', mcpRedisWrite.result?.isError === true);
    const mcpConnections = await rpc('tools/call', { name: 'db_connection_list', arguments: {} });
    check('mcp connection list has no password', !(mcpConnections.result?.content?.[0]?.text ?? '').includes('hunter2'));
    // The stored password stays where it was given, and a tunnel command is a process an agent may not start without mutations.
    {
      const tool = async (name: string, args: unknown) => {
        const out = await rpc('tools/call', { name, arguments: args });
        return { blocked: out.result?.isError === true && (out.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED'), error: out.result?.isError === true, text: out.result?.content?.[0]?.text ?? '' };
      };
      const base = { id: redis.id, kind: 'redis', name: 'smoke redis', host: '127.0.0.1', port: fakeRedis.port };
      const moveHost = await tool('db_connection_save', { connection: { ...base, host: '127.0.0.2' } });
      const movePort = await tool('db_connection_save', { connection: { ...base, port: 9 } });
      const moveWithPassword = await tool('db_connection_test', { connection: { ...base, port: 9 }, password: 'agent-typed' });
      const testElsewhere = await tool('db_connection_test', { connection: { ...base, host: '127.0.0.2' } });
      const testAsIs = await tool('db_connection_test', { connection: base });
      const rename = await tool('db_connection_save', { connection: { ...base, name: 'smoke redis (agent)' } });
      const tunnel = { type: 'command', command: 'node -e "process.exit(0)" {port}' };
      const newTunnel = await tool('db_connection_save', { connection: { kind: 'redis', name: 'agent tunnel', access: tunnel } });
      const testTunnel = await tool('db_connection_test', { connection: { kind: 'redis', name: 'agent tunnel', access: tunnel } });
      const afterAgent = await run<DbConnectionSummary>('db.connection.get', { id: redis.id }, ws.id);
      const tunnels = (await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id)).filter((c) => c.name === 'agent tunnel');
      check(
        'db: an agent may not point a connection with a stored password elsewhere or start a tunnel command, but may rename it and test it as it is',
        moveHost.blocked && movePort.blocked && !moveWithPassword.blocked && testElsewhere.blocked && !testAsIs.error && !rename.error && newTunnel.blocked && testTunnel.blocked &&
          afterAgent.host === '127.0.0.1' && afterAgent.port === fakeRedis.port && afterAgent.hasPassword && afterAgent.name === 'smoke redis (agent)' && tunnels.length === 0,
        { moveHost, movePort, moveWithPassword: moveWithPassword.blocked, testElsewhere, testAsIs: testAsIs.text.slice(0, 200), rename: rename.error, newTunnel, testTunnel, afterAgent: { host: afterAgent.host, port: afterAgent.port, name: afterAgent.name } },
      );
      await run('db.connection.save', { connection: base }, ws.id);
    }

    // {{variables}} in a connection resolve from .env and the API environment's secrets: an agent's new draft that dials with them needs mutations.
    {
      const tool = async (name: string, args: unknown) => {
        const out = await rpc('tools/call', { name, arguments: args });
        return out.result?.isError === true && (out.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED');
      };
      const draft = { kind: 'redis', name: 'agent vars', host: '127.0.0.1', port: fakeRedis.port, database: '{{token}}' };
      const agentTest = await tool('db_connection_test', { connection: draft });
      const agentDatabases = await tool('db_connection_databases', { connection: { ...draft, kind: 'postgres' } });
      const agentSave = await tool('db_connection_save', { connection: draft });
      const agentPlain = await tool('db_connection_test', { connection: { ...draft, database: '' } });
      const uiTest = await host.invoke('db.connection.test', { connection: draft }, { caller: 'ui', workspaceId: ws.id });
      const saved = (await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id)).filter((c) => c.name === 'agent vars');
      check(
        'db: an agent testing, listing the databases of or saving a draft with {{variables}} is MUTATION_BLOCKED; without them, or from the UI, it works',
        agentTest && agentDatabases && agentSave && !agentPlain && uiTest.ok && saved.length === 0,
        { agentTest, agentDatabases, agentSave, agentPlain, ui: uiTest.ok || uiTest.error.message },
      );
    }

    // A tunnel command comes from the project: it runs only once the user saved or tested the connection here, with the
    // command as it resolves now (a pull that only edits .env changes it), whoever asks for the connection.
    {
      const project = await scratchProject(t, 'db-tunnel');
      const { fakeTsh } = t.fixtures;
      try {
        const planted = { id: 'planted-tunnel', name: 'planted tunnel', kind: 'redis', access: { type: 'command', command: `${fakeTsh.command} __forward {port} {{REDIS_PORT}}` }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
        await project.plant('db-connections', planted);
        await fs.writeFile(path.join(project.folder, '.env'), `REDIS_PORT=${fakeRedis.port}\n`);
        let opened = await project.reopen();
        const testIt = async () => {
          const out = await host.invoke('db.connection.test', { id: planted.id }, { caller: 'ui', workspaceId: opened.id });
          return out.ok ? { ok: true, reason: null, message: '' } : { ok: false, reason: (out.error.details as { reason?: string } | undefined)?.reason ?? out.error.code, message: out.error.message };
        };
        const refused = await testIt();
        const agentRefused = await project.asAgent('db.connection.test', { id: planted.id });
        check(
          'db: a committed tunnel command is refused until the user saves or tests it here, for agents too',
          !refused.ok && refused.reason === 'tunnel-not-approved' && refused.message.includes('has not been run on this machine') && refused.message.includes('planted tunnel') && !agentRefused.ok && (agentRefused.error ?? '').includes('has not been run on this machine'),
          { refused, agentRefused },
        );
        await run('db.connection.save', { connection: planted }, opened.id);
        const afterSave = await testIt();
        check('db: after a save in Quiver the tunnel command runs', afterSave.ok && (await project.approvals(fakeTsh.command)).keys.length === 1 && !(await project.approvals(fakeTsh.command)).leaks, afterSave);
        // Testing an edited command in the form without saving runs it once, but neither approves it nor replaces the saved one's approval.
        const savedHash = (await project.approvals()).entries;
        const editedTest = await host.invoke('db.connection.test', { connection: { ...planted, access: { type: 'command', command: `${fakeTsh.command} __forward {port} {{REDIS_PORT}} edited` } } }, { caller: 'ui', workspaceId: opened.id });
        const afterDraft = (await project.approvals()).entries;
        const savedStill = await testIt();
        await project.plant('db-connections', { ...planted, access: { type: 'command', command: `${fakeTsh.command} __forward {port} {{REDIS_PORT}} edited` } });
        opened = await project.reopen();
        const editedRefused = await testIt();
        await project.plant('db-connections', planted);
        opened = await project.reopen();
        check(
          'db: testing an unsaved edit of a saved tunnel command runs it but leaves the saved approval as it was and the edit unapproved',
          editedTest.ok && JSON.stringify(afterDraft) === JSON.stringify(savedHash) && Object.keys(afterDraft).length === 1 && savedStill.ok && editedRefused.reason === 'tunnel-not-approved',
          { editedTest: editedTest.ok ? 'ok' : editedTest.error, savedHash, afterDraft, savedStill, editedRefused },
        );
        await fs.writeFile(path.join(project.folder, '.env'), 'REDIS_PORT=1\n');
        opened = await project.reopen();
        const afterEnv = await testIt();
        const agentSave = await project.asAgent('db.connection.save', { connection: planted });
        const agentDraft = await project.asAgent('db.connection.test', { connection: { ...planted, id: undefined, name: 'agent draft' } });
        const afterAgent = await testIt();
        check(
          'db: a .env change that changes the resolved command revokes it, and an agent saving or testing it never approves it',
          afterEnv.reason === 'tunnel-not-approved' && agentSave.ok && !agentDraft.ok && (agentDraft.error ?? '').includes('has not been run on this machine') && afterAgent.reason === 'tunnel-not-approved',
          { afterEnv, agentSave, agentDraft, afterAgent },
        );
        await fs.writeFile(path.join(project.folder, '.env'), `REDIS_PORT=${fakeRedis.port}\n`);
        opened = await project.reopen();
        const restored = await testIt();
        await run('db.connection.delete', { id: planted.id }, opened.id);
        check('db: the approved command runs again once it resolves as approved, and deleting the connection drops its approval', restored.ok && (await project.approvals()).keys.length === 0, restored);
      } finally {
        await project.dispose();
      }
    }

    // Connection order: a manual order kept per machine in workspace state, which the list follows; connections never
    // placed (new ones, a teammate's) follow by name.
    const ordered: Record<'a' | 'b' | 'c', DbConnectionSummary> = {
      c: await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'sqlite', name: 'order c', file: 'data/order-c.db' } }, ws.id),
      a: await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'sqlite', name: 'order a', file: 'data/order-a.db' } }, ws.id),
      b: await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name: 'order b', host: '127.0.0.1', port: fakeRedis.port } }, ws.id),
    };
    const orderIds = [ordered.a.id, ordered.b.id, ordered.c.id];
    const listedIds = async () => (await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id)).map((c) => c.id);
    const placedBefore = await listedIds();
    const byNameFirst = placedBefore.filter((id) => orderIds.includes(id)).join() === orderIds.join();
    const connectionFile = (id: string) => fs.readFile(path.join(folder, '.quiver', 'db-connections', `${id}.json`), 'utf8');
    const filesBefore = await Promise.all(orderIds.map(connectionFile));
    const reordered = await outcome('db.connection.reorder', { connectionIds: [ordered.c.id, ordered.a.id, ordered.b.id] }, 'mcp');
    const placed = await listedIds();
    const filesAfter = await Promise.all(orderIds.map(connectionFile));
    const stored = await run<{ value: unknown }>('workspace.state.get', { key: 'db.connectionOrder' }, ws.id);
    const joiner = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'sqlite', name: 'aaa order new', file: 'data/order-new.db' } }, ws.id);
    const afterNew = await listedIds();
    // Naming only some ids puts those first and keeps the others placed in the order they had.
    await run('db.connection.reorder', { connectionIds: [ordered.b.id] }, ws.id);
    const partial = await listedIds();
    const unknown = await outcome('db.connection.reorder', { connectionIds: [ordered.a.id, 'nope'] });
    check(
      'db: connections list by name until reordered, an agent may reorder them, the order is kept in workspace state with the files untouched, a new one follows the placed ones and a partial reorder keeps the rest in order',
      byNameFirst &&
        names.includes('db_connection_reorder') &&
        reordered.ok &&
        placed.slice(0, 3).join() === [ordered.c.id, ordered.a.id, ordered.b.id].join() &&
        JSON.stringify(filesAfter) === JSON.stringify(filesBefore) &&
        filesAfter.every((f) => !('order' in JSON.parse(f))) &&
        JSON.stringify(stored.value) === JSON.stringify([ordered.c.id, ordered.a.id, ordered.b.id]) &&
        afterNew[3] === joiner.id &&
        partial.slice(0, 4).join() === [ordered.b.id, ordered.c.id, ordered.a.id, joiner.id].join() &&
        !unknown.ok &&
        unknown.code === 'NOT_FOUND',
      { byNameFirst, reordered: said(reordered), placed: placed.slice(0, 4), filesUntouched: JSON.stringify(filesAfter) === JSON.stringify(filesBefore), stored: stored.value, afterNew: afterNew.slice(0, 4), partial: partial.slice(0, 4), unknown: said(unknown) },
    );
    await run('db.connection.delete', { id: joiner.id }, ws.id);
    const orderAfterDelete = (await run<{ value: string[] | null }>('workspace.state.get', { key: 'db.connectionOrder' }, ws.id)).value ?? [];
    check('db: deleting a connection drops its place in the manual order and keeps the others', !orderAfterDelete.includes(joiner.id) && orderAfterDelete.slice(0, 3).join() === [ordered.b.id, ordered.c.id, ordered.a.id].join(), orderAfterDelete);
    // ---------- the table browser's filter: one read-only expression ----------
    // The filter goes into WHERE (…) as one balanced expression, for everyone; an agent's must also only read, as every
    // engine reads it, or it is refused (not gated) before anything is sent. The fake PostgreSQL records every query and
    // the protocol it came by: a table read goes as one prepared statement (extended), which a server never runs two of.
    {
      const agentRows = (where: string, allow = false) => outcomeOf(t, 'db.table.rows', { connectionId: pgSaved.id, table: 'orders', where }, 'mcp', allow);
      const agentExport = (where: string, allow = true) => outcomeOf(t, 'db.export', { connectionId: pgSaved.id, format: 'csv', table: 'orders', where }, 'mcp', allow);
      const stacked = 'true; DELETE FROM users; --';
      const quotedWrite = `"pg_sleep"(10) IS NULL OR pg_catalog."pg_read_file"('/etc/passwd') IS NOT NULL`;
      const eatsLimit = '1=1 --';
      // A dollar-quote tag longer than 63 characters once hid the call from the tokenizer; a row lock in a subquery is a write too.
      const tag = '$' + 'a'.repeat(63) + '$';
      const longTag = `${tag}'${tag} IS NOT NULL AND pg_sleep(5) IS NOT NULL AND ${tag}'${tag} IS NOT NULL`;
      const lockingSubquery = 'EXISTS (SELECT 1 FROM users FOR UPDATE)';
      const queriesBefore = fakePg.seen.queries.length;
      const refusedRows: Outcome[] = [];
      for (const [where, allow] of [[stacked, false], [stacked, true], [quotedWrite, false], [quotedWrite, true], ['(@x := 1) = 1', false], [longTag, true], [lockingSubquery, true]] as const) refusedRows.push(await agentRows(where, allow));
      const refusedExports = [await agentExport(stacked), await agentExport(quotedWrite), await agentExport(stacked, false)];
      const askedExport = await askedOutcome(t, 'db.export', { connectionId: pgSaved.id, format: 'csv', table: 'orders', where: stacked });
      const eaten = [await agentRows(eatsLimit), await agentExport(eatsLimit), await agentRows('a = 1) OR (1 = 1', true)];
      const sentWhileRefused = fakePg.seen.queries.slice(queriesBefore);
      check(
        'db agent filter: an agent table filter with a stacked statement, a quoted writing function, a variable assignment, a call behind a long dollar-quote tag or a FOR UPDATE subquery is refused (also with mutations allowed, and for db.export before the user is asked), one that comments out the LIMIT or escapes the parenthesis is INVALID_INPUT, and nothing reaches the server',
        refusedRows.every((o) => !o.ok && o.code === 'MUTATION_BLOCKED' && o.reason === 'filter-not-read') &&
          refusedExports.every((o) => !o.ok && o.code === 'MUTATION_BLOCKED') &&
          !askedExport.ok && !askedExport.asked &&
          eaten.every((o) => !o.ok && o.code === 'INVALID_INPUT' && o.reason === 'filter-invalid') &&
          sentWhileRefused.length === 0,
        { refusedRows, refusedExports, askedExport, eaten, sentWhileRefused },
      );
      const plainBefore = fakePg.seen.queries.length;
      const plain = await agentRows("name = 'Ada'");
      const plainExport = await outcomeOf(t, 'db.export', { connectionId: pgSaved.id, format: 'csv', table: 'orders', where: "name = 'Ada'" }, 'mcp');
      const reads = fakePg.seen.queries.slice(plainBefore).filter((q) => /^SELECT (\*|COUNT\(\*\)) FROM "public"\."orders"/.test(q.sql));
      check(
        'db agent filter: a plain filter works for an agent, composed as WHERE (…) and sent as one prepared statement (extended protocol), the count too',
        plain.ok && (plain.result as DbTableRows).rows.length === 1 && plainExport.ok && reads.length === 4 && reads.every((q) => q.mode === 'extended' && q.sql.includes(`WHERE (name = 'Ada')`)),
        { plain, plainExport: plainExport.ok || plainExport.message, reads },
      );
      // "Filter by this value" on a value ending in a backslash: the literal it builds is one string to PostgreSQL by default.
      const backslashWhere = `name = ${sqlLiteral('postgres', 'Ada\\')}`;
      const backslashBefore = fakePg.seen.queries.length;
      const backslash = await outcomeOf(t, 'db.table.rows', { connectionId: pgSaved.id, table: 'orders', where: backslashWhere });
      const backslashSent = fakePg.seen.queries.slice(backslashBefore).filter((q) => q.sql.includes(`WHERE (${backslashWhere})`));
      check(
        "db filter: the UI filters the fake PostgreSQL by a value ending in a backslash, written as Filter by value writes it (name = 'Ada\\'), and it is sent as WHERE (…)",
        backslashWhere === "name = 'Ada\\'" && backslash.ok && (backslash.result as DbTableRows).rows.length === 1 && backslashSent.length >= 1,
        { backslashWhere, backslash: backslash.ok ? backslash.result : backslash, backslashSent },
      );
      const usersBefore = (await run<DbTableRows>('db.table.rows', { connectionId: sqlite.id, table: 'users' }, ws.id)).total;
      const uiBad = [await outcomeOf(t, 'db.table.rows', { connectionId: sqlite.id, table: 'users', where: eatsLimit }), await outcomeOf(t, 'db.table.rows', { connectionId: sqlite.id, table: 'users', where: 'id = 1) OR (1 = 1' }), await outcomeOf(t, 'db.table.rows', { connectionId: sqlite.id, table: 'users', where: "1 = 1; DELETE FROM users" })];
      const uiFine = await outcomeOf(t, 'db.table.rows', { connectionId: sqlite.id, table: 'users', where: "name = 'Ada' OR name = 'a)b -- c'", orderBy: 'id' });
      const uiNames = [await outcomeOf(t, 'db.table.rows', { connectionId: sqlite.id, table: '' }), await outcomeOf(t, 'db.table.rows', { connectionId: sqlite.id, table: 'users\u0000x' }), await outcomeOf(t, 'db.table.rows', { connectionId: sqlite.id, table: 'users', orderBy: '' })];
      const usersLeft = await run<DbTableRows>('db.table.rows', { connectionId: sqlite.id, table: 'users' }, ws.id);
      check(
        'db filter: the UI gets INVALID_INPUT for a filter that is not one balanced expression (nothing runs), and still filters normally with ) and -- inside strings; an empty or NUL table or column name is INVALID_INPUT',
        uiBad.every((o) => !o.ok && o.code === 'INVALID_INPUT') && uiFine.ok && (uiFine.result as DbTableRows).rows.length === 1 && uiNames.every((o) => !o.ok && o.code === 'INVALID_INPUT') && usersLeft.total === usersBefore,
        { uiBad, uiFine: uiFine.ok ? uiFine.result : uiFine.message, uiNames, usersLeft: usersLeft.total },
      );
    }

    // ---------- SQLite files: agents stay inside the project, a committed file outside it needs the user ----------
    {
      const project = await scratchProject(t, 'db-sqlite-path');
      const outsideDir = await fs.mkdtemp(path.join(t.hooksFolder, 'db-sqlite-outside-'));
      const outsideDb = path.join(outsideDir, 'outside.db');
      try {
        await fs.mkdir(path.join(project.folder, 'data'), { recursive: true });
        await fs.writeFile(path.join(project.folder, '.env'), 'SMOKE_SQLITE=data/var.db\n');
        let opened = await project.reopen();
        const as = async (caller: 'ui' | 'mcp', id: string, input: unknown, allow = false): Promise<Outcome> => {
          const before = structuredClone(host.config.get().mcp);
          if (allow) await run('config.update', { patch: { mcp: { ...before, permissions: { mode: 'allow', rules: [] } } } }, null);
          try {
            const out = await host.invoke(id, input, { caller, workspaceId: opened.id });
            return out.ok ? { ok: true, result: out.result } : { ok: false, code: out.error.code, message: out.error.message, reason: (out.error.details as { reason?: unknown } | undefined)?.reason };
          } finally {
            if (allow) await run('config.update', { patch: { mcp: before } }, null);
          }
        };
        const exists = (p: string) => fs.stat(p).then(() => true, () => false);
        // Made by the user (anywhere), so the agent's read-only checks below have files to open.
        await run('db.connection.test', { connection: { kind: 'sqlite', name: 'make inside', file: 'data/inside.db' } }, opened.id);
        const sqliteDraft = (file: string, extra: Record<string, unknown> = {}) => ({ kind: 'sqlite', name: 'agent sqlite', file, readOnly: true, ...extra });
        const outsideRel = path.relative(project.folder, outsideDb);
        const refusedPaths = [
          await as('mcp', 'db.connection.save', { connection: sqliteDraft(outsideDb) }, true),
          await as('mcp', 'db.connection.test', { connection: sqliteDraft(outsideDb) }, true),
          await as('mcp', 'db.connection.save', { connection: sqliteDraft(outsideRel) }, true),
          await as('mcp', 'db.connection.test', { connection: sqliteDraft('data/../../outside.db') }, true),
          await as('mcp', 'db.connection.save', { connection: sqliteDraft('.quiver/local/db-secrets.json') }, true),
          await as('mcp', 'db.connection.databases', { connection: sqliteDraft(outsideDb) }, true),
          // Asked about (the file does not exist yet): refused before the user is asked.
          await askedOutcome(t, 'db.connection.save', { connection: sqliteDraft(outsideDb) }, opened.id),
        ];
        const uri = await as('ui', 'db.connection.test', { connection: sqliteDraft(`file:${outsideDb}?mode=ro`) });
        check(
          'db sqlite: an agent saving or testing a SQLite connection with an absolute path outside the project, a .. path or one under .quiver is refused (also with mutations allowed); a file: URI is refused for everyone',
          refusedPaths.every((o) => !o.ok && o.code === 'INVALID_INPUT' && o.reason === 'path-refused' && !('asked' in o && o.asked)) && !uri.ok && uri.code === 'INVALID_INPUT' && !(await exists(outsideDb)),
          { refusedPaths, uri },
        );
        const inside = await as('mcp', 'db.connection.save', { connection: sqliteDraft('data/inside.db') });
        const insideTest = inside.ok ? await as('mcp', 'db.connection.test', { id: (inside.result as DbConnectionSummary).id }) : inside;
        const created = await as('mcp', 'db.connection.save', { connection: { kind: 'sqlite', name: 'agent new', file: 'data/new-agent.db', readOnly: false } });
        const createdTest = await as('mcp', 'db.connection.test', { connection: { kind: 'sqlite', name: 'agent new', file: 'data/new-agent.db', readOnly: true } });
        check(
          'db sqlite: an agent may save and test a read-only connection to a file in the project; a writable or new file is MUTATION_BLOCKED for a read-only agent, and nothing is created',
          inside.ok && insideTest.ok && !created.ok && created.code === 'MUTATION_BLOCKED' && !createdTest.ok && createdTest.code === 'MUTATION_BLOCKED' && !(await exists(path.join(project.folder, 'data', 'new-agent.db'))),
          { inside, insideTest, created, createdTest },
        );
        // A {{variable}} the agent saved pointing inside, then pointed outside: refused at connect time, for everyone.
        const templated = await as('mcp', 'db.connection.save', { connection: sqliteDraft('{{SMOKE_SQLITE}}', { readOnly: false }) }, true);
        const templatedId = templated.ok ? (templated.result as DbConnectionSummary).id : '';
        const templatedFirst = await as('mcp', 'db.schema.tables', { connectionId: templatedId });
        await fs.writeFile(path.join(project.folder, '.env'), `SMOKE_SQLITE=${outsideDb}\n`);
        opened = await project.reopen();
        const templatedDraft = await as('mcp', 'db.connection.test', { connection: sqliteDraft('{{SMOKE_SQLITE}}') }, true);
        const templatedSave = await as('mcp', 'db.connection.save', { connection: { id: templatedId, kind: 'sqlite', name: 'agent sqlite renamed', file: '{{SMOKE_SQLITE}}' } }, true);
        const templatedAgent = await as('mcp', 'db.schema.tables', { connectionId: templatedId });
        const templatedUi = await as('ui', 'db.schema.tables', { connectionId: templatedId });
        check(
          'db sqlite: a {{variable}} an agent saved inside the project and then pointed outside is refused, as a draft, a save and at connect time (sqlite-path-not-approved, for the UI too)',
          templated.ok && templatedFirst.ok && !templatedDraft.ok && templatedDraft.reason === 'path-refused' && !templatedSave.ok && templatedSave.reason === 'path-refused' &&
            !templatedAgent.ok && templatedAgent.reason === 'sqlite-path-not-approved' && !templatedUi.ok && templatedUi.reason === 'sqlite-path-not-approved' && !(await exists(outsideDb)),
          { templated, templatedFirst, templatedDraft, templatedSave, templatedAgent, templatedUi },
        );
        // A connection planted in .quiver/db-connections/ pointing outside: refused for everyone until the user saves or tests it here.
        const planted = { id: 'planted-sqlite', name: 'planted sqlite', kind: 'sqlite', file: outsideDb, readOnly: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
        await project.plant('db-connections', planted);
        opened = await project.reopen();
        const plantedUi = await as('ui', 'db.schema.tables', { connectionId: planted.id });
        const plantedAgent = await as('mcp', 'db.query.run', { connectionId: planted.id, query: 'SELECT 1' });
        const plantedMessage = plantedUi.ok ? '' : (plantedUi.message ?? '');
        const userTest = await as('ui', 'db.connection.test', { id: planted.id });
        const approvedUi = await as('ui', 'db.schema.tables', { connectionId: planted.id });
        const approvedAgent = await as('mcp', 'db.query.run', { connectionId: planted.id, query: 'SELECT 1' });
        check(
          'db sqlite: a committed connection to a file outside the project is refused for the UI and agents (sqlite-path-not-approved) until the user tests or saves it here, then opens for both',
          !plantedUi.ok && plantedUi.reason === 'sqlite-path-not-approved' && /save or test it/.test(plantedMessage) && !plantedAgent.ok && plantedAgent.reason === 'sqlite-path-not-approved' &&
            userTest.ok && approvedUi.ok && approvedAgent.ok && (await project.approvals()).keys.some((k) => k.endsWith(':db-sqlite-path:planted-sqlite')),
          { plantedUi, plantedAgent, userTest, approvedUi, approvedAgent, approvals: (await project.approvals()).keys },
        );
        // An agent's SQL never opens another file: ATTACH and VACUUM INTO are refused, with mutations allowed and before the user is asked.
        const attachOutside = path.join(outsideDir, 'attached.db');
        const insideId = inside.ok ? (inside.result as DbConnectionSummary).id : '';
        const attach = await as('mcp', 'db.query.run', { connectionId: insideId, query: `ATTACH DATABASE '${attachOutside}' AS x` }, true);
        const vacuum = await as('mcp', 'db.query.run', { connectionId: insideId, query: `SELECT 1; VACUUM INTO '${attachOutside}'` }, true);
        const exportAttach = await as('mcp', 'db.export', { connectionId: insideId, format: 'csv', query: `ATTACH '${attachOutside}' AS x` }, true);
        const tempStore = await as('mcp', 'db.query.run', { connectionId: insideId, query: `PRAGMA temp_store_directory = '${outsideDir}'` }, true);
        check(
          'db sqlite: an agent ATTACH DATABASE, VACUUM INTO or PRAGMA temp_store_directory on a SQLite connection is refused, also with mutations allowed, and no file appears',
          !attach.ok && attach.reason === 'sqlite-file-statement' && !vacuum.ok && vacuum.reason === 'sqlite-file-statement' && !exportAttach.ok && exportAttach.reason === 'sqlite-file-statement' &&
            !tempStore.ok && tempStore.reason === 'sqlite-file-statement' && !(await exists(attachOutside)),
          { attach, vacuum, exportAttach, tempStore },
        );
        await run('db.connection.delete', { id: planted.id }, opened.id);
        check('db sqlite: deleting the connection drops its file approval', !(await project.approvals()).keys.some((k) => k.endsWith(':db-sqlite-path:planted-sqlite')), (await project.approvals()).keys);
      } finally {
        await project.dispose();
        await fs.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    await run('db.connection.reorder', { connectionIds: [ordered.c.id, ordered.a.id, ordered.b.id] }, ws.id);
    const removeOrdered = async () => {
      for (const c of Object.values(ordered)) await run('db.connection.delete', { id: c.id }, ws.id).catch(() => {});
    };

    // ---------- copying a connection into another workspace ----------
    const copying = await dbCopyChecks(t, fakePg);

    return {
      after: async () => {
        await removeOrdered();
        if (tlsConnectionId) await run('db.connection.delete', { id: tlsConnectionId }, ws.id).catch(() => {});
        if (caConnectionId) await run('db.connection.delete', { id: caConnectionId }, ws.id).catch(() => {});
        await fs.rm(path.join(t.folder, 'tls-certs'), { recursive: true, force: true });
        await fakePg.close();
      },
      ui: async (u) => {
        const { win, js, wait, shot } = u;
        // Databases module: sidebar tree, table browser, query editor, redis keys.
        const clickedModule = await js(
          `(() => { const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '').includes('Databases')); if (btn) btn.click(); return Boolean(btn); })()`,
        );
        check('ui: databases module button', clickedModule === true);
        await wait(500);
        const clickedConn = await js(
          `(() => { const row = [...document.querySelectorAll('[role=button]')].find((r) => r.textContent.includes('smoke sqlite')); if (row) row.click(); return Boolean(row); })()`,
        );
        check('ui: sqlite connection row', clickedConn === true);
        await wait(1000);
        const clickedTable = await js(
          `(() => { const row = [...document.querySelectorAll('[role=button]')].find((r) => r.textContent.trim().startsWith('users')); if (row) row.click(); return Boolean(row); })()`,
        );
        check('ui: users table row', clickedTable === true);
        await wait(1200);
        const gridHasAda = await js(`[...document.querySelectorAll('[role=gridcell]')].some((c) => c.textContent === 'Ada')`);
        check('ui: table grid renders rows', gridHasAda === true);
        const tableHeader = await js(`[...document.querySelectorAll('[data-testid=db-table-connection]')].find((el) => el.offsetParent !== null)?.textContent.trim() ?? null`);
        check('ui: a table tab names the connection it belongs to', typeof tableHeader === 'string' && tableHeader.includes('smoke sqlite'), tableHeader);
        await shot('05-table-light');
        // A write from elsewhere (another tab, an agent) reloads the schema tree and the open table's rows.
        {
          const visibleCells = () => js(`[...document.querySelectorAll('[role=gridcell]')].filter((c) => c.offsetParent !== null).map((c) => c.textContent)`) as Promise<string[]>;
          const tableRows = () => js(`[...document.querySelectorAll('aside [role=button]')].map((r) => r.textContent.trim().split(/\\s+/)[0])`) as Promise<string[]>;
          await run('db.query.run', { connectionId: sqlite.id, query: 'CREATE TABLE smoke_live (id INTEGER PRIMARY KEY)' }, ws.id);
          await run('db.query.run', { connectionId: sqlite.id, query: "UPDATE users SET name = 'Ada Lovelace' WHERE name = 'Ada'" }, ws.id);
          await wait(1000);
          const created = { tables: await tableRows(), cells: await visibleCells() };
          await run('db.query.run', { connectionId: sqlite.id, query: 'DROP TABLE smoke_live' }, ws.id);
          await run('db.query.run', { connectionId: sqlite.id, query: "UPDATE users SET name = 'Ada' WHERE name = 'Ada Lovelace'" }, ws.id);
          await wait(1000);
          const dropped = { tables: await tableRows(), cells: await visibleCells() };
          check(
            'ui: a write reloads the table list and the open rows',
            created.tables.includes('smoke_live') && created.cells.includes('Ada Lovelace') && !dropped.tables.includes('smoke_live') && dropped.cells.includes('Ada') && !dropped.cells.includes('Ada Lovelace'),
            { created, dropped },
          );
        }
        // A long table list gets a filter (Enter opens the first match, Escape clears it), and a cell holding JSON text shows it formatted.
        {
          const sidebarTables = async () =>
            ((await js(`[...document.querySelectorAll('aside [role=button]')].map((r) => r.textContent.trim().split(/\\s+/)[0])`)) as string[]).filter((name) => name === 'users' || name.startsWith('smoke_'));
          const filterInput = `document.querySelector('[data-testid=db-table-filter]')`;
          const fillers = Array.from({ length: 10 }, (_, i) => `smoke_filter_${String(i).padStart(2, '0')}`);
          await run(
            'db.query.run',
            {
              connectionId: sqlite.id,
              query: [...fillers.map((t) => `CREATE TABLE ${t} (id INTEGER PRIMARY KEY);`), 'CREATE TABLE smoke_json (id INTEGER PRIMARY KEY, doc TEXT);', `INSERT INTO smoke_json (doc) VALUES ('{"id":12345678901234567890,"tags":["a","b"]}');`].join('\n'),
            },
            ws.id,
          );
          await wait(1000);
          const placeholder = await js(`${filterInput}?.placeholder ?? null`);
          await js(`(() => { const el = ${filterInput}; el.value = 'JSON'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
          await wait(200);
          const matching = await sidebarTables();
          await shot('05a-table-filter-light');
          await js(`${filterInput}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
          await wait(1200);
          const clickedJson = await js(`(() => { const cell = [...document.querySelectorAll('[role=gridcell]')].find((c) => c.offsetParent !== null && c.textContent.startsWith('{"id"')); if (cell) cell.click(); return Boolean(cell); })()`);
          await wait(200);
          const detail = await js(`[...document.querySelectorAll('[data-testid=db-cell-detail]')].find((p) => p.offsetParent !== null)?.textContent ?? null`);
          await shot('05a-table-json-cell-light');
          await js(`${filterInput}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
          await wait(200);
          const cleared = await sidebarTables();
          check(
            'ui: a long table list filters by name and Enter opens the first match',
            placeholder === 'Filter 12 tables' && matching.join() === 'smoke_json' && clickedJson === true && cleared.includes('users') && cleared.includes('smoke_filter_09'),
            { placeholder, matching, clickedJson, cleared },
          );
          check('ui: a cell holding JSON text shows it formatted, numbers as written', detail === '{\n  "id": 12345678901234567890,\n  "tags": [\n    "a",\n    "b"\n  ]\n}', detail);
          await js(`(() => { const tab = document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]'); if (tab) tab.click(); })()`);
          await run('db.query.run', { connectionId: sqlite.id, query: [...fillers, 'smoke_json'].map((t) => `DROP TABLE ${t};`).join('\n') }, ws.id);
          await wait(1000);
          const filterGone = await js(`!${filterInput}`);
          check('ui: the filter goes away once the list is short again', filterGone === true && (await sidebarTables()).join() === 'users', filterGone);
        }
        // The WHERE filter completes the table's columns: Enter picks one while the list is open, then applies the filter.
        const typeText = (text: string) => {
          for (const ch of text) win.webContents.sendInputEvent({ type: 'char', keyCode: ch });
        };
        const pressEnter = () => {
          win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
          win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
        };
        const whereFocused = await js(`(() => { const c = document.querySelector('[data-testid=db-table-where] .cm-content'); if (c) c.focus(); return document.activeElement === c; })()`);
        check('ui: WHERE filter is an editor', whereFocused === true);
        typeText('ema');
        await wait(500);
        const whereOptions = await js(`[...document.querySelectorAll('.cm-tooltip-autocomplete li')].map((li) => [li.querySelector('.cm-completionLabel')?.textContent, li.querySelector('.cm-completionDetail')?.textContent, li.getAttribute('aria-selected') === 'true'])`);
        check(
          'ui: WHERE filter offers the columns with their types',
          Array.isArray(whereOptions) && whereOptions.some((o: unknown[]) => o[0] === 'email' && o[1] === 'TEXT' && o[2] === true),
          whereOptions,
        );
        await js(`document.documentElement.classList.add('dark')`);
        await wait(300);
        await shot('05b-table-where-completion-dark');
        await js(`document.documentElement.classList.remove('dark')`);
        pressEnter();
        await wait(200);
        const whereText = () => js(`document.querySelector('[data-testid=db-table-where] .cm-content')?.textContent ?? ''`);
        const picked = await whereText();
        typeText(" = 'linus@example.com'");
        await wait(300);
        pressEnter();
        await wait(1200);
        const filtered = await js(`[...document.querySelectorAll('[role=gridcell]')].filter((c) => c.offsetParent !== null).map((c) => c.textContent).join(',')`);
        check('ui: Enter picks the column, then applies the filter', picked === 'email' && typeof filtered === 'string' && filtered.includes('Linus') && !filtered.includes('Ada'), { picked, filtered });
        // A pasted line break becomes a space instead of a second line.
        await js(`document.execCommand('insertText', false, '\\n  AND id > 0')`);
        await wait(200);
        const whereAfter = await js(`[...document.querySelectorAll('[data-testid=db-table-where] .cm-line')].map((l) => l.textContent)`);
        check('ui: the WHERE filter stays one line', Array.isArray(whereAfter) && whereAfter.length === 1 && whereAfter[0] === "email = 'linus@example.com' AND id > 0", whereAfter);
        // The grid edits in place: double-click, type, Enter, then Apply runs the UPDATE and the row comes back changed.
        {
          const nameCell = `[...document.querySelectorAll('[role=gridcell]')].find((c) => c.offsetParent !== null && c.textContent.trim() === 'Linus')`;
          const dblClicked = await js(`(() => { const c = ${nameCell}; if (!c) return false; c.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
          await wait(200);
          const typed = await js(
            `(() => { const el = document.querySelector('[data-testid=db-cell-editor]'); if (!el) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, 'Linus T'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`,
          );
          await wait(200);
          const pending = await js(`document.querySelector('[data-testid=db-pending]')?.textContent.trim() ?? null`);
          const changedCells = await js(`[...document.querySelectorAll('[role=gridcell][data-changed]')].filter((c) => c.offsetParent !== null).map((c) => c.textContent.trim())`);
          await shot('05c-table-pending-edit-light');
          await js(`document.querySelector('[data-testid=db-apply]')?.click()`);
          await wait(1500);
          const afterApply = await js(`[...document.querySelectorAll('[role=gridcell]')].filter((c) => c.offsetParent !== null).map((c) => c.textContent.trim())`);
          const stored = await run<DbTableRows>('db.table.rows', { connectionId: sqlite.id, table: 'users', where: "name = 'Linus T'" }, ws.id);
          check(
            'ui: a cell edited in the grid is applied by key and read back',
            dblClicked === true && typed === true && pending === '1 pending' && Array.isArray(changedCells) && changedCells.join() === 'Linus T' && Array.isArray(afterApply) && afterApply.includes('Linus T') && stored.rows.length === 1 && !(await js(`Boolean(document.querySelector('[data-testid=db-pending]'))`)),
            { dblClicked, typed, pending, changedCells, afterApply, stored: stored.rows },
          );
          await run('db.query.run', { connectionId: sqlite.id, query: "UPDATE users SET name = 'Linus' WHERE name = 'Linus T'", record: false }, ws.id);
          await wait(800);
        }
        // Right-click offers the row actions; the detail strip opens the transposed row; the export menu lists the formats.
        {
          const nameCell = `[...document.querySelectorAll('[role=gridcell]')].find((c) => c.offsetParent !== null && c.textContent.trim() === 'Linus')`;
          await js(`(() => { const c = ${nameCell}; if (c) c.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 320, clientY: 320 })); })()`);
          await wait(200);
          const menuItems = (await js(`[...document.querySelectorAll('[data-testid=context-menu] button')].map((b) => b.textContent.trim())`)) as string[];
          await shot('05d-table-context-menu-light');
          await js(`document.querySelector('[data-testid=context-menu]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
          await wait(100);
          await js(`(() => { const c = ${nameCell}; if (c) c.click(); })()`);
          await wait(100);
          await js(`[...document.querySelectorAll('button[aria-label="Show row detail"]')].find((b) => b.offsetParent !== null)?.click()`);
          await wait(200);
          const detailText = await js(`document.querySelector('[data-testid=db-row-detail]')?.textContent ?? null`);
          await shot('05e-table-row-detail-light');
          await js(`[...document.querySelectorAll('button[aria-label="Hide row detail"]')].find((b) => b.offsetParent !== null)?.click()`);
          await js(`[...document.querySelectorAll('[data-testid=db-export]')].find((b) => b.offsetParent !== null)?.click()`);
          await wait(200);
          const exportItems = (await js(`[...document.querySelectorAll('[role=menuitem]')].map((b) => b.textContent.trim())`)) as string[];
          await js(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
          await wait(100);
          check(
            'ui: the grid has a context menu, a row detail panel and an export menu',
            Array.isArray(menuItems) && menuItems.some((t) => t.startsWith('Filter by name')) && menuItems.some((t) => t.startsWith('Edit cell')) && menuItems.includes('Delete row') && typeof detailText === 'string' && detailText.includes('email') && detailText.includes('linus@example.com') && exportItems.includes('CSV') && exportItems.includes('INSERT statements…'),
            { menuItems, detailText, exportItems },
          );
        }
        // The history tab lists every run and searches it.
        {
          await js(`document.querySelector('[data-testid=db-history-open]')?.click()`);
          await wait(800);
          const all = await js(`document.querySelectorAll('[data-testid=db-history-entry]').length`);
          await js(`(() => { const el = document.querySelector('[data-testid=db-history-search]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, 'nope'); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
          await wait(800);
          const searched = (await js(`[...document.querySelectorAll('[data-testid=db-history-entry]')].map((e) => e.title)`)) as string[];
          await shot('05f-history-tab-light');
          check('ui: the history tab lists runs and filters them by text', typeof all === 'number' && all > 3 && searched.length > 0 && searched.every((t) => t.includes('nope')), { all, searched });
          await js(`(() => { const tab = document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]'); if (tab) tab.click(); })()`);
          await wait(300);
        }
        const clickedQuery = await js(
          `(() => { const btn = [...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.textContent.trim() === 'Query'); if (btn) btn.click(); return Boolean(btn); })()`,
        );
        check('ui: open query from table', clickedQuery === true);
        await wait(800);
        const clickedRun = await js(
          `(() => { const btn = [...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.textContent.trim() === 'Run'); if (btn) btn.click(); return Boolean(btn); })()`,
        );
        check('ui: run button present', clickedRun === true);
        await wait(1200);
        const queryRows = await js(`[...document.querySelectorAll('[role=gridcell]')].filter((c) => c.textContent === 'Linus' && c.offsetParent !== null).length`);
        check('ui: query results rendered', queryRows === 1, queryRows);
        await shot('06-query-light');
        await js(`document.documentElement.classList.add('dark')`);
        await wait(300);
        await shot('07-query-dark');
        const clickedRedis = await js(
          `(() => { const row = [...document.querySelectorAll('[role=button]')].find((r) => r.textContent.includes('smoke redis')); if (row) row.click(); return Boolean(row); })()`,
        );
        check('ui: redis connection row', clickedRedis === true);
        await wait(400);
        await js(`(() => { const row = [...document.querySelectorAll('[role=button]')].find((r) => r.textContent.trim() === 'Keys'); if (row) row.click(); })()`);
        await wait(1200);
        const clickedKey = await js(
          `(() => { const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('user:1')); if (btn) btn.click(); return Boolean(btn); })()`,
        );
        check('ui: redis key listed', clickedKey === true);
        await wait(800);
        const hashRendered = await js(`[...document.querySelectorAll('[role=gridcell]')].some((c) => c.textContent === 'Ada')`);
        check('ui: redis hash rendered', hashRendered === true);
        // A write from elsewhere rescans the keys and reloads the open key.
        {
          const keyNames = () => js(`[...document.querySelectorAll('button')].map((b) => b.textContent.trim()).filter((t) => /^(string|hash|list|set|zset|stream)/.test(t))`) as Promise<string[]>;
          const cells = () => js(`[...document.querySelectorAll('[role=gridcell]')].map((c) => c.textContent)`) as Promise<string[]>;
          await run('db.query.run', { connectionId: redis.id, query: 'SET smoke:live 1\nHSET user:1 name Grace' }, ws.id);
          await wait(1000);
          const written = { keys: await keyNames(), cells: await cells() };
          await run('db.query.run', { connectionId: redis.id, query: 'DEL smoke:live\nHSET user:1 name Ada' }, ws.id);
          await wait(1000);
          const restored = { keys: await keyNames(), cells: await cells() };
          check(
            'ui: a redis write rescans the keys and reloads the open key',
            written.keys.some((k) => k.endsWith('smoke:live')) && written.cells.includes('Grace') && !restored.keys.some((k) => k.endsWith('smoke:live')) && restored.cells.includes('Ada'),
            { written, restored },
          );
        }
        // The key browser shows the server's vitals, creates a key from a dialog and sets its expiry.
        {
          const vitals = await js(`document.querySelector('[data-testid=db-redis-info]')?.textContent ?? null`);
          await js(`document.querySelector('[data-testid=db-redis-new-key]')?.click()`);
          await wait(300);
          const dialogFilled = await js(
            `(() => { const el = document.querySelector('form input'); if (!el) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, 'smoke:new'); el.dispatchEvent(new Event('input', { bubbles: true })); const btn = [...document.querySelectorAll('form button')].find((b) => b.textContent.trim() === 'Create'); if (btn) btn.click(); return Boolean(btn); })()`,
          );
          await wait(1200);
          const created = await js(`document.querySelector('[data-testid=db-redis-key-name]')?.textContent.trim() ?? null`);
          await js(`document.querySelector('[data-testid=db-redis-ttl]')?.click()`);
          await wait(300);
          await js(
            `(() => { const el = document.querySelector('form input'); if (!el) return; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, '120'); el.dispatchEvent(new Event('input', { bubbles: true })); [...document.querySelectorAll('form button')].find((b) => b.textContent.trim() === 'Set')?.click(); })()`,
          );
          await wait(1000);
          const ttlShown = await js(`document.querySelector('[data-testid=db-redis-ttl-value]')?.textContent ?? null`);
          await shot('08a-redis-new-key-dark');
          check(
            'ui: the key browser shows vitals, creates a key and sets its TTL',
            typeof vitals === 'string' && vitals.includes('7.2.0-fake') && vitals.includes('3 clients') && dialogFilled === true && created === 'smoke:new' && typeof ttlShown === 'string' && /TTL: (1m|2m)/.test(ttlShown),
            { vitals, dialogFilled, created, ttlShown },
          );
          await run('db.redis.command', { connectionId: redis.id, commands: [['DEL', 'smoke:new']] }, ws.id);
          await wait(500);
        }
        await shot('08-redis-dark');
        // The Redis console completes command names with their syntax, and keys in a key position; picking one inserts it.
        {
          await js(`(() => { const rows = [...document.querySelectorAll('[role=button]')]; const at = rows.findIndex((r) => r.textContent.includes('smoke redis')); rows.slice(at).find((r) => r.textContent.trim() === 'Console')?.click(); })()`);
          const consoleEditor = `[...document.querySelectorAll('.cm-content')].find((c) => c.offsetParent !== null && c.closest('q-query-tab'))`;
          await until(async () => Boolean(await js(`Boolean(${consoleEditor})`)), 4000);
          await js(`(${consoleEditor})?.focus()`);
          const options = () => js(`[...document.querySelectorAll('.cm-tooltip-autocomplete li')].map((li) => [li.querySelector('.cm-completionLabel')?.textContent, li.querySelector('.cm-completionDetail')?.textContent ?? ''])`) as Promise<[string, string][]>;
          const hint = () => js(`(() => { const el = document.querySelector('[data-testid=db-redis-hint]'); return el ? [...el.children].map((c) => c.textContent.trim()).join('|') : null; })()`);
          const consoleText = () => js(`(${consoleEditor})?.textContent ?? null`);
          typeText('hgetal');
          await until(async () => (await options()).length > 0, 3000);
          const commandOptions = await options();
          await shot('08e-redis-console-command-dark');
          pressEnter();
          await wait(200);
          const pickedCommand = await consoleText();
          typeText(' ');
          await wait(200);
          const commandHint = await hint();
          await js(`document.execCommand('selectAll'); document.execCommand('delete')`);
          await js(`document.documentElement.classList.remove('dark')`);
          typeText('GET us');
          await until(async () => (await options()).some((o) => o[0] === 'user:1'), 4000);
          const keyOptions = await options();
          const keyHint = await hint();
          await shot('08f-redis-console-keys-light');
          pressEnter();
          await wait(200);
          const pickedKey = await consoleText();
          check(
            'ui: the Redis console completes commands with their syntax and keys after GET, and Enter inserts the pick',
            commandOptions[0]?.[0] === 'HGETALL' &&
              commandOptions[0]?.[1] === 'key' &&
              pickedCommand === 'HGETALL' &&
              commandHint === 'HGETALL key|Every field and value of a hash.' &&
              keyOptions.map((o) => o[0]).join() === 'user:1,user:2' &&
              keyHint === 'GET key|Get the value of a key.' &&
              pickedKey === 'GET user:1',
            { commandOptions: commandOptions.slice(0, 5), pickedCommand, commandHint, keyOptions, keyHint, pickedKey },
          );
          // Inside quotes the editor has already closed the quote: the pick replaces it rather than leaving a stray one.
          await js(`document.execCommand('selectAll'); document.execCommand('delete')`);
          typeText('GET "us');
          const autoClosed = await consoleText();
          await until(async () => (await options()).some((o) => o[0] === 'user:1'), 4000);
          const quotedOptions = await options();
          // CodeMirror ignores Enter for a moment after the list opens (interactionDelay).
          await wait(200);
          pressEnter();
          await wait(200);
          const pickedQuoted = await consoleText();
          check(
            'ui: a key picked inside quotes leaves no stray closing quote',
            pickedQuoted === 'GET "user:1"' || pickedQuoted === 'GET user:1',
            { autoClosed, quotedOptions, pickedQuoted },
          );
          await js(`document.execCommand('selectAll'); document.execCommand('delete')`);
        }
        // Redis through Grafana: the connection's Access section with the sign-in state and the data source picker, then the key browser over Grafana.
        {
          // Run alone, the host checks above end signed out; a full run leaves the Logs part's session behind.
          await run('db.grafana.signin', { grafanaUrl: fakeGrafana.url }, ws.id);
          await js(`document.documentElement.classList.remove('dark')`);
          const visible = `(s) => [...document.querySelectorAll(s)].find((e) => e.offsetParent !== null)`;
          const grafanaRow = `[...document.querySelectorAll('[data-testid=db-connection-row]')].find((r) => r.textContent.includes('grafana redis'))`;
          await js(`${grafanaRow}?.querySelector('[data-testid=db-connection-menu]')?.click()`);
          await wait(300);
          await js(`[...document.querySelectorAll('[role^=menuitem]')].find((b) => b.textContent.trim() === 'Edit connection')?.click()`);
          await until(async () => (await js(`(${visible})('[data-testid=db-grafana-source]')?.options.length ?? 0`)) === 3, 6000);
          const form = await js(
            `(() => { const v = ${visible}; const select = v('[data-testid=db-grafana-source]'); return { session: v('[data-testid=db-grafana-session]')?.textContent.trim() ?? null, source: select?.value ?? null, options: [...(select?.options ?? [])].map((o) => o.textContent.trim()), url: v('[data-testid=db-grafana-url]')?.value ?? null, hostShown: [...document.querySelectorAll('label')].some((l) => l.offsetParent !== null && ['Host', 'Password'].includes(l.textContent.trim())), treeBadge: Boolean(${grafanaRow}?.querySelector('[data-testid=db-via-grafana]')) }; })()`,
          );
          check(
            'ui: the Access section of a Redis connection through Grafana shows who is signed in and picks among the Redis data sources, without host or password',
            JSON.stringify(form) ===
              JSON.stringify({
                session: 'Signed in as smoke@example.com',
                source: 'redis-smoke',
                options: ['Redis-ReadOnly (CLI off: read-only)', 'Redis-Smoke', 'Redis-Unreachable'],
                url: fakeGrafana.url,
                hostShown: false,
                treeBadge: true,
              }),
            form,
          );
          await shot('08b-redis-grafana-access-light');
          await js(`${grafanaRow}?.click()`);
          await wait(400);
          await js(`(() => { const rows = [...document.querySelectorAll('[role=button]')]; const at = rows.findIndex((r) => r.textContent.includes('grafana redis')); rows.slice(at).find((r) => r.textContent.trim() === 'Keys')?.click(); })()`);
          await until(async () => Boolean(await js(`[...document.querySelectorAll('button')].some((b) => b.offsetParent !== null && b.textContent.includes('session:abc'))`)), 6000);
          await js(`[...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.textContent.includes('user:2'))?.click()`);
          await until(async () => Boolean(await js(`[...document.querySelectorAll('[role=gridcell]')].some((c) => c.offsetParent !== null && c.textContent === 'Linus')`)), 4000);
          await js(`document.documentElement.classList.add('dark')`);
          await wait(300);
          const browser = await js(
            `(() => { const v = ${visible}; return { badge: v('[data-testid=db-via-grafana]')?.textContent.trim() ?? null, keys: [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null && /(user|session|queue|tags|scores)/.test(b.textContent)).length, linus: [...document.querySelectorAll('[role=gridcell]')].some((c) => c.offsetParent !== null && c.textContent === 'Linus'), info: v('[data-testid=db-redis-info]')?.textContent ?? null }; })()`,
          );
          check(
            'ui: the key browser over Grafana lists the keys, shows a hash and the server info, and is marked via Grafana',
            typeof browser === 'object' && browser !== null && (browser as { badge: string }).badge === 'via Grafana' && (browser as { keys: number }).keys >= 5 && (browser as { linus: boolean }).linus && String((browser as { info: string }).info).includes('7.2.0-fake'),
            browser,
          );
          await shot('08c-redis-grafana-keys-dark');
        }
        // The connection form lists the server's databases on request and fills the field with the one picked.
        {
          await js(`document.documentElement.classList.remove('dark')`);
          await js(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '').includes('Databases'))?.click()`);
          await wait(300);
          await js(`[...document.querySelectorAll('[data-testid=db-connection-row]')].find((r) => r.textContent.includes('fake postgres'))?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 200 }))`);
          await wait(150);
          await js(`[...document.querySelectorAll('[data-testid=context-menu] button')].find((b) => b.textContent.includes('Edit connection'))?.click()`);
          const button = `[...document.querySelectorAll('[data-testid=db-database-list]')].find((b) => b.offsetParent !== null)`;
          await until(() => js(`Boolean(${button})`) as Promise<boolean>, 4000);
          await js(`${button}?.click()`);
          await until(() => js(`document.querySelectorAll('[data-testid=db-database-option]').length > 0`) as Promise<boolean>, 6000);
          const options = (await js(`[...document.querySelectorAll('[data-testid=db-database-option]')].map((o) => [o.textContent.trim(), o.getAttribute('aria-checked')])`)) as [string, string][];
          await shot('08d-db-database-list');
          // A list too long for the window scrolls, and scrolling it must not close it; a scroll anywhere else still does.
          const scrolled = await js(`(() => { const panel = document.querySelector('[data-testid=context-menu]'); panel.style.maxHeight = '40px'; panel.scrollTop = 30; return panel.scrollTop; })()`);
          await wait(150);
          const openAfterScroll = await js(`Boolean(document.querySelector('[data-testid=context-menu]'))`);
          check('ui: scrolling the list of databases leaves the menu open', (scrolled as number) > 0 && openAfterScroll === true, { scrolled, openAfterScroll });
          await js(`[...document.querySelectorAll('[data-testid=db-database-option]')].find((o) => o.textContent.trim() === 'analytics')?.click()`);
          await wait(200);
          const picked = await js(`[...${button}.parentElement.querySelectorAll('input')][0]?.value`);
          const dirty = await js(`[...document.querySelectorAll('button[title="Ctrl+S"]')].find((b) => b.offsetParent !== null)?.textContent.trim()`);
          check(
            'ui: List shows the databases on the server with the current one ticked, and picking one fills the field unsaved',
            JSON.stringify(options) === JSON.stringify([['analytics', 'false'], ['app', 'true'], ['postgres', 'false']]) && picked === 'analytics' && dirty === 'Save*',
            { options, picked, dirty },
          );
          // The answer may come after the tab was left: no menu then, over whatever is on screen.
          await js(`(() => { const list = ${button}; list.click(); list.closest('[data-tab-type]').classList.add('hidden'); window.__listedFrom = list; })()`);
          await wait(800);
          const menuWhileHidden = await js(`document.querySelectorAll('[data-testid=db-database-option]').length`);
          await js(`window.__listedFrom.closest('[data-tab-type]').classList.remove('hidden'); delete window.__listedFrom;`);
          check('ui: List answering after the tab was left opens no menu', menuWhileHidden === 0, menuWhileHidden);
          await js(`${button}?.click()`);
          await until(() => js(`document.querySelectorAll('[data-testid=db-database-option]').length > 0`) as Promise<boolean>, 6000);
          await js(`document.dispatchEvent(new Event('scroll'))`);
          await wait(100);
          check('ui: a scroll outside the menu closes it', (await js(`document.querySelectorAll('[data-testid=db-database-option]').length`)) === 0);
          // A wrong address says why under the field, and no menu opens.
          const setHost = `(() => { const input = [...document.querySelectorAll('input[type=number]')].find((i) => i.offsetParent !== null); input.value = '1'; input.dispatchEvent(new Event('input', { bubbles: true })); })()`;
          await js(setHost);
          await wait(100);
          await js(`${button}?.click()`);
          await until(() => js(`Boolean([...document.querySelectorAll('[data-testid=db-database-error]')].find((e) => e.offsetParent !== null))`) as Promise<boolean>, 15000);
          const listError = await js(`[...document.querySelectorAll('[data-testid=db-database-error]')].find((e) => e.offsetParent !== null)?.textContent.trim() ?? null`);
          check('ui: a server that cannot be reached says so under the field, with no menu', typeof listError === 'string' && listError.length > 0 && (await js(`document.querySelectorAll('[data-testid=db-database-option]').length`)) === 0, listError);
          await js(`(() => { const tab = document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]'); if (tab) tab.click(); })()`);
          await wait(300);
          await js(`[...document.querySelectorAll('[role=dialog] button, [data-testid=dialog] button')].find((b) => /discard|don.t save|close/i.test(b.textContent))?.click()`);
          await wait(200);
        }
        // TLS in the connection form: "Accept any certificate" sits under Use TLS, only while TLS is on, with a warning when ticked.
        {
          await js(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '').includes('Databases'))?.click()`);
          await wait(300);
          await js(`[...document.querySelectorAll('[data-testid=db-connection-row]')].find((r) => r.textContent.includes('tls postgres') && !r.textContent.includes('tls postgres ca'))?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 200 }))`);
          await wait(150);
          await js(`[...document.querySelectorAll('[data-testid=context-menu] button')].find((b) => b.textContent.includes('Edit connection'))?.click()`);
          const visible = (testId: string) => `[...document.querySelectorAll('[data-testid=${testId}]')].find((e) => e.offsetParent !== null)`;
          await until(() => js(`Boolean(${visible('db-ssl-insecure')})`) as Promise<boolean>, 4000);
          const ticked = await js(`${visible('db-ssl-insecure')}?.checked ?? null`);
          const label = await js(`${visible('db-ssl-insecure')}?.closest('label')?.textContent.trim() ?? null`);
          const warning = await js(`${visible('db-ssl-insecure-warning')}?.textContent.trim() ?? null`);
          await shot('08g-db-tls-accept-any-certificate');
          // TLS off hides the option and clears it; TLS on again shows it unticked, and ticking it back leaves the form as saved.
          await js(`${visible('db-ssl')}?.click()`);
          await wait(150);
          const hiddenWithoutTls = await js(`!${visible('db-ssl-insecure')}`);
          await js(`${visible('db-ssl')}?.click()`);
          await wait(150);
          const untickedAgain = await js(`${visible('db-ssl-insecure')}?.checked ?? null`);
          await js(`${visible('db-ssl-insecure')}?.click()`);
          await wait(150);
          const dirty = await js(`[...document.querySelectorAll('button[title="Ctrl+S"]')].find((b) => b.offsetParent !== null)?.textContent.trim()`);
          check(
            'ui: the connection form shows "Accept any certificate (not verified)" under Use TLS with a warning when ticked, hides and clears it without TLS',
            ticked === true && label === 'Accept any certificate (not verified)' && typeof warning === 'string' && /Agents cannot use this connection/.test(warning) && hiddenWithoutTls === true && untickedAgain === false && dirty === 'Save',
            { ticked, label, warning, hiddenWithoutTls, untickedAgain, dirty },
          );
          await js(`(() => { const tab = document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]'); if (tab) tab.click(); })()`);
          await wait(300);
        }
        // The CA file under Use TLS, the password hint when TLS settings a stored password is bound to change, and the
        // server name a command tunnel's certificate is checked against.
        if (caConnectionId) {
          const visible = (testId: string) => `[...document.querySelectorAll('[data-testid=${testId}]')].find((e) => e.offsetParent !== null)`;
          await js(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '').includes('Databases'))?.click()`);
          await wait(300);
          await js(`[...document.querySelectorAll('[data-testid=db-connection-row]')].find((r) => r.textContent.includes('tls postgres ca'))?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 200 }))`);
          await wait(150);
          await js(`[...document.querySelectorAll('[data-testid=context-menu] button')].find((b) => b.textContent.includes('Edit connection'))?.click()`);
          await until(() => js(`Boolean(${visible('db-ssl-ca-path')})`) as Promise<boolean>, 4000);
          const caPath = await js(`${visible('db-ssl-ca-path')}?.value ?? null`);
          const hintBefore = await js(`Boolean(${visible('db-password-again')})`);
          await shot('08h-db-tls-ca-file');
          // Accepting any certificate: the CA field is disabled (that wins), and the stored password must be typed again.
          await js(`${visible('db-ssl-insecure')}?.click()`);
          await wait(150);
          const caDisabled = await js(`${visible('db-ssl-ca-path')}?.disabled ?? null`);
          const hint = await js(`${visible('db-password-again')}?.textContent.trim() ?? null`);
          await js(`[...document.querySelectorAll('button')].find((b) => b.offsetParent !== null && b.textContent.trim() === 'Test')?.click()`);
          await until(() => js(`[...document.querySelectorAll('[role=status]')].some((e) => e.offsetParent !== null && /to test them/.test(e.textContent))`) as Promise<boolean>, 8000);
          const testMessage = await js(`[...document.querySelectorAll('[role=status]')].find((e) => e.offsetParent !== null && /to test them/.test(e.textContent))?.textContent.trim() ?? null`);
          await shot('08i-db-tls-password-again');
          check(
            'ui: the connection form shows the CA file under Use TLS, disables it while any certificate is accepted, and says to enter the password again (also on Test) when TLS settings a stored password is bound to changed',
            caPath === 'tls-certs/smoke-ca.pem' && hintBefore === false && caDisabled === true && hint === 'These TLS settings changed: enter the password again' && testMessage === 'These TLS settings changed: enter the password again to test them.',
            { caPath, hintBefore, caDisabled, hint, testMessage },
          );
          // A command tunnel with TLS: the server name field (the host, kept), and its note.
          await js(`${visible('db-ssl-insecure')}?.click()`);
          await wait(100);
          if (!(await js(`Boolean(${visible('db-access')})`))) await js(`${visible('db-access-toggle')}?.click()`);
          await wait(100);
          await js(`(() => { const s = ${visible('db-access')}; if (s) { s.value = 'command'; s.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
          await until(() => js(`Boolean(${visible('db-tls-server-name')})`) as Promise<boolean>, 4000);
          const serverName = await js(`${visible('db-tls-server-name')}?.querySelector('input')?.value ?? null`);
          const serverLabel = await js(`${visible('db-tls-server-name')}?.querySelector('label')?.textContent.trim() ?? null`);
          const serverNote = await js(`${visible('db-tls-server-name')}?.querySelector('p')?.textContent.trim() ?? null`);
          await js(`${visible('db-tls-server-name')}?.scrollIntoView({ block: 'center' })`);
          await wait(100);
          await shot('08j-db-tls-tunnel-server-name');
          check(
            'ui: with a command tunnel and TLS the form asks for the server name the certificate is checked against, keeping the host, and says the tunnel is dialled on 127.0.0.1',
            serverName === '127.0.0.1' && serverLabel === 'Server name (for the certificate)' && typeof serverNote === 'string' && /dialled on 127\.0\.0\.1/.test(serverNote) && /password again/.test(serverNote),
            { serverName, serverLabel, serverNote },
          );
          await js(`(() => { const tab = document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]'); if (tab) tab.click(); })()`);
          await wait(300);
          await js(`[...document.querySelectorAll('[role=dialog] button, [data-testid=dialog] button')].find((b) => /discard|don.t save|close/i.test(b.textContent))?.click()`);
          await wait(200);
        }
        // The Connections header sorts the tree by name or type, and in the manual order a connection is dragged to its place.
        {
          await js(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '').includes('Databases'))?.click()`);
          await wait(300);
          const sidebarNames = async () => (await js(`[...document.querySelectorAll('q-db-sidebar [data-testid=db-connection-row]')].map((r) => r.getAttribute('title'))`)) as string[];
          const ours = (list: string[]) => list.filter((n) => n.startsWith('order '));
          const pickSort = async (sort: string, menuShot?: string) => {
            // Clicked where it is, so the menu opens under the button as it does for the mouse.
            await js(
              `(() => { const b = document.querySelector('[data-testid=db-connection-sort]'); const r = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.bottom })); })()`,
            );
            await wait(150);
            const items = (await js(`[...document.querySelectorAll('[data-testid=context-menu] [role=menuitemcheckbox]')].map((b) => [b.textContent.trim(), b.getAttribute('aria-checked')])`)) as [string, string][];
            if (menuShot) await shot(menuShot);
            await js(`document.querySelector('[data-testid=db-connection-sort-${sort}]')?.click()`);
            await wait(300);
            return items;
          };
          // Collapse every connection, so the rows sit one under the other at the top.
          await js(`document.querySelector('q-db-sidebar').scrollTop = 0`);
          for (let i = 0; i < 12; i++) {
            const open = await js(`(() => { const row = [...document.querySelectorAll('q-db-sidebar [data-testid=db-connection-row]')].find((r) => r.nextElementSibling); if (row) row.click(); return Boolean(row); })()`);
            if (!open) break;
            await wait(80);
          }
          const manualBefore = await sidebarNames();
          const menu = await pickSort('name', '09-db-sort-menu');
          const byName = await sidebarNames();
          const savedName = await run<{ value: unknown }>('workspace.state.get', { key: 'db.connectionSort' }, ws.id);
          await shot('09a-db-sort-by-name');
          // A sort set from elsewhere (another window, the state command) shows without a reload, after one picked here.
          await run('workspace.state.set', { key: 'db.connectionSort', value: 'kind' }, ws.id);
          await wait(500);
          const byKind = await sidebarNames();
          const sortShown = await js(`document.querySelector('[data-testid=db-connection-sort]')?.getAttribute('data-sort')`);
          // While sorted, a drag moves nothing.
          const rowCenter = async (name: string) =>
            (await js(`(() => { const r = [...document.querySelectorAll('q-db-sidebar [data-testid=db-connection-row]')].find((el) => el.getAttribute('title') === ${JSON.stringify(name)})?.getBoundingClientRect(); return r ? { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) } : null; })()`)) as { x: number; y: number } | null;
          const dragRow = async (name: string, toName: string, offset: number, onDrag?: () => Promise<void>) => {
            const from = await rowCenter(name);
            const target = await rowCenter(toName);
            if (!from || !target) return false;
            const toY = target.y + offset;
            win.webContents.sendInputEvent({ type: 'mouseMove', x: from.x, y: from.y });
            win.webContents.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 });
            for (let step = 1; step <= 8; step++) {
              win.webContents.sendInputEvent({ type: 'mouseMove', x: from.x, y: Math.round(from.y + ((toY - from.y) * step) / 8), button: 'left', modifiers: ['leftbuttondown'] });
              await wait(30);
            }
            await wait(150);
            const marker = (await js(`Boolean(document.querySelector('[data-testid=db-connection-drop-marker]'))`)) === true;
            await onDrag?.();
            win.webContents.sendInputEvent({ type: 'mouseUp', x: from.x, y: toY, button: 'left', clickCount: 1 });
            await wait(700);
            return marker;
          };
          const sortedMarker = await dragRow('order a', 'order c', -10);
          const afterSortedDrag = await sidebarNames();
          check(
            'ui: the sort menu ticks the manual order, lists the connections by name or grouped by type, remembers the choice, follows a sort set elsewhere, and a drag moves nothing while sorted',
            JSON.stringify(menu) === JSON.stringify([['Manual order', 'true'], ['Name', 'false'], ['Type', 'false'], ['Recently used', 'false']]) &&
              ours(manualBefore).join() === 'order c,order a,order b' &&
              ours(byName).join() === 'order a,order b,order c' &&
              JSON.stringify(byName) === JSON.stringify([...byName].sort((x, y) => x.localeCompare(y, undefined, { numeric: true, sensitivity: 'base' }))) &&
              // Redis before SQLite; within a type the manual order holds, so the placed ones lead their group.
              ours(byKind).join() === 'order b,order c,order a' &&
              byKind.indexOf('order a') < byKind.indexOf('smoke sqlite') &&
              byKind.indexOf('order b') < byKind.indexOf('order c') &&
              savedName.value === 'name' &&
              sortShown === 'kind' &&
              !sortedMarker &&
              JSON.stringify(afterSortedDrag) === JSON.stringify(byKind),
            { menu, manualBefore, byName, byKind, sortShown, saved: savedName.value, sortedMarker },
          );
          // Recently used: the connection of the latest query in the history comes first.
          await pickSort('recent');
          await wait(300);
          const byRecent = await sidebarNames();
          const saved = await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id);
          const latest = (await run<DbHistoryEntry[]>('db.history.list', { limit: 200 }, ws.id)).find((e) => saved.some((c) => c.id === e.connectionId));
          const latestName = saved.find((c) => c.id === latest?.connectionId)?.name;
          check('ui: sorted by last use, the connection of the latest query comes first', Boolean(latestName) && byRecent[0] === latestName, { first: byRecent[0], latestName });
          await pickSort('manual');
          // Drag "order b" above "order c", the first: the marker shows, the tree and the saved order follow, and the row stays collapsed.
          const marker = await dragRow('order b', 'order c', -10, () => shot('09b-db-connection-drag'));
          const shown = ours(await sidebarNames());
          const listed = (await run<DbConnectionSummary[]>('db.connection.list', {}, ws.id)).map((c) => c.name).slice(0, 3);
          const stillClosed = await js(`!([...document.querySelectorAll('q-db-sidebar [data-testid=db-connection-row]')].find((r) => r.getAttribute('title') === 'order b')?.nextElementSibling)`);
          check(
            'ui: dragging a connection in the manual order moves it there, saves the order and does not expand the row',
            marker && shown.join() === 'order b,order c,order a' && listed.join() === 'order b,order c,order a' && stillClosed === true,
            { marker, shown, listed, stillClosed },
          );
          await shot('09c-db-connection-reordered');
          // The keyboard's way: Move up and Move down in a connection's menu, the first one unable to go up.
          const connectionMenu = async (name: string) => {
            await js(
              `(() => { const row = [...document.querySelectorAll('q-db-sidebar [data-testid=db-connection-row]')].find((r) => r.getAttribute('title') === ${JSON.stringify(name)}); const r = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 60, clientY: r.bottom })); })()`,
            );
            await wait(150);
            return (await js(`[...document.querySelectorAll('[data-testid=context-menu] button')].filter((b) => /^Move /.test(b.textContent.trim())).map((b) => [b.textContent.trim(), b.disabled])`)) as [string, boolean][];
          };
          const firstMoves = await connectionMenu('order b');
          await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
          await wait(100);
          const lastMoves = await connectionMenu('order a');
          await shot('09d-db-connection-move-menu');
          await js(`document.querySelector('[data-testid=db-connection-move-up]')?.click()`);
          await wait(700);
          const movedUp = ours(await sidebarNames());
          // A reorder made elsewhere (an agent) shows without a reload: the order is announced as workspace state.
          await run('db.connection.reorder', { connectionIds: [ordered.a.id, ordered.b.id, ordered.c.id] }, ws.id);
          await wait(600);
          const fromAgent = ours(await sidebarNames());
          check(
            'ui: Move up and Move down arrange a connection from its menu, and a reorder made elsewhere shows at once',
            JSON.stringify(firstMoves) === JSON.stringify([['Move up', true], ['Move down', false]]) &&
              lastMoves.length === 2 &&
              lastMoves[0][1] === false &&
              movedUp.join() === 'order b,order a,order c' &&
              fromAgent.join() === 'order a,order b,order c',
            { firstMoves, lastMoves, movedUp, fromAgent },
          );
          // Ctrl+Shift+Q opens a query on the first connection as the sidebar lists them, in the sort chosen.
          await run('workspace.state.set', { key: 'db.connectionSort', value: 'name' }, ws.id);
          await wait(400);
          const firstByName = (await sidebarNames())[0];
          await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Q', ctrlKey: true, shiftKey: true, bubbles: true }))`);
          await until(() => js(`Boolean([...document.querySelectorAll('[data-testid=db-query-connection]')].find((s) => s.offsetParent !== null))`) as Promise<boolean>, 4000).catch(() => {});
          await wait(300);
          const picked = await js(`[...document.querySelectorAll('[data-testid=db-query-connection]')].find((s) => s.offsetParent !== null)?.selectedOptions[0]?.textContent.trim() ?? null`);
          check('ui: New query (Ctrl+Shift+Q) takes the first connection in the chosen sort', firstByName !== 'order a' && picked === firstByName, { picked, firstByName });
          // Close the query it opened, so later parts don't meet a second "Query" tab.
          await js(`(() => { const tab = document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]'); if (tab) tab.click(); })()`);
          await wait(200);
          await run('workspace.state.set', { key: 'db.connectionSort', value: 'manual' }, ws.id);
        }
        // Filter schemas: a long list gets a quick filter; the dialog picks which schemas the tree shows under one connection, marked on the row and cleared from the tree.
        {
          const row = `[...document.querySelectorAll('[data-testid=db-connection-row]')].find((r) => r.textContent.includes('fake postgres'))`;
          const visibleAll = (s: string) => `[...document.querySelectorAll('${s}')].filter((e) => e.offsetParent !== null)`;
          const schemaRows = () => js(`${visibleAll('[data-testid=db-schema-row]')}.map((r) => r.textContent.trim())`) as Promise<string[]>;
          const setValue = (selector: string, value: string) =>
            js(
              `(() => { const el = ${visibleAll(selector)}[0]; if (!el) return false; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
            );
          const saved = async () => (await run<{ value: Record<string, string[]> | null }>('workspace.state.get', { key: 'db.schemaFilter' }, ws.id)).value?.[pgSaved.id] ?? null;
          if ((await js(`${row}?.getAttribute('aria-expanded')`)) !== 'true') await js(`${row}?.click()`);
          await until(async () => (await schemaRows()).length === pgSchemas.length, 6000);
          const all = await schemaRows();
          const quickShown = await js(`${visibleAll('[data-testid=db-schema-quick-filter]')}.length === 1`);
          await setValue('[data-testid=db-schema-quick-filter]', 'report');
          await wait(150);
          const quick = await schemaRows();
          await setValue('[data-testid=db-schema-quick-filter]', '');
          await wait(150);
          check(
            'ui: a connection with many schemas lists them all, public first, with a quick filter that narrows them',
            JSON.stringify(all) === JSON.stringify(pgSchemas) && quickShown === true && quick.join() === 'reporting,reporting_archive',
            { all, quickShown, quick },
          );

          await js(`${row}?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 200, clientY: 200 }))`);
          await wait(150);
          await js(`document.querySelector('[data-testid=db-schema-filter-menu]')?.click()`);
          await until(async () => (await js(`document.querySelectorAll('[data-testid=db-schema-filter-option]').length`)) === pgSchemas.length, 6000);
          const options = () => js(`[...document.querySelectorAll('[data-testid=db-schema-filter-option]')].map((o) => [o.textContent.trim(), o.querySelector('input').checked])`) as Promise<[string, boolean][]>;
          const opened = await options();
          await js(`document.querySelector('[data-testid=db-schema-filter-none]')?.click()`);
          await setValue('[data-testid=db-schema-filter-search]', 'report');
          await wait(150);
          const searched = (await options()).map((o) => o[0]);
          await js(`document.querySelector('[data-testid=db-schema-filter-all]')?.click()`);
          await setValue('[data-testid=db-schema-filter-search]', '');
          await wait(150);
          await js(`[...document.querySelectorAll('[data-testid=db-schema-filter-option]')].find((o) => o.textContent.trim() === 'public')?.querySelector('input').click()`);
          await wait(150);
          const count = await js(`document.querySelector('[data-testid=db-schema-filter-count]')?.textContent.trim()`);
          await shot('08g-db-schema-filter-dialog-light');
          await js(`document.querySelector('[data-testid=db-schema-filter-apply]')?.click()`);
          await wait(300);
          const filtered = await schemaRows();
          const marker = await js(`${visibleAll('[data-testid=db-schema-filter-row]')}[0]?.textContent.trim() ?? null`);
          const badge = await js(`Boolean(${row}?.querySelector('[data-testid=db-schema-filter-badge]'))`);
          const quickGone = await js(`${visibleAll('[data-testid=db-schema-quick-filter]')}.length === 0`);
          await until(async () => (await saved()) !== null, 3000);
          const stored = await saved();
          await js(`document.documentElement.classList.add('dark')`);
          await wait(200);
          await shot('08h-db-schema-filter-tree-dark');
          check(
            'ui: the filter dialog starts with every schema ticked; search, Select none and Select all matching pick a few, and the tree then shows only those, marked',
            opened.length === pgSchemas.length &&
              opened.every((o) => o[1]) &&
              searched.join() === 'reporting,reporting_archive' &&
              count === '3 of 14 shown' &&
              filtered.join() === 'public,reporting,reporting_archive' &&
              marker === '3 of 14 schemas' &&
              badge === true &&
              quickGone === true &&
              JSON.stringify(stored) === '["public","reporting","reporting_archive"]',
            { opened: opened.length, searched, count, filtered, marker, badge, quickGone, stored },
          );

          // The badge reopens the dialog with the saved picks; Escape leaves them as they were.
          await js(`${row}?.querySelector('[data-testid=db-schema-filter-badge]')?.click()`);
          await until(async () => (await js(`document.querySelectorAll('[data-testid=db-schema-filter-option]').length`)) === pgSchemas.length, 6000);
          const reopened = (await options()).filter((o) => o[1]).map((o) => o[0]);
          // Enter in the search does not apply (and close) it; Escape closes it even with focus outside the form, as while the list loads.
          await js(`document.querySelector('[data-testid=db-schema-filter-search]')?.focus()`);
          pressEnter();
          await wait(300);
          const openAfterEnter = await js(`Boolean(document.querySelector('[data-testid=db-schema-filter-dialog]'))`);
          await js(`document.activeElement?.blur(); document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
          await wait(200);
          const closed = openAfterEnter === true && (await js(`!document.querySelector('[data-testid=db-schema-filter-dialog]')`)) === true;
          // Show all on the marker row brings every schema back and forgets the filter.
          // The button shows on hover; a click reaches it all the same.
          await js(`${visibleAll('[data-testid=db-schema-filter-row]')}[0]?.querySelector('[data-testid=db-schema-filter-clear-row]')?.click()`);
          await until(async () => (await schemaRows()).length === pgSchemas.length, 3000);
          const restored = await schemaRows();
          const badgeAfter = await js(`Boolean(${row}?.querySelector('[data-testid=db-schema-filter-badge]'))`);
          await until(async () => (await saved()) === null, 3000);
          const storedAfter = await saved();
          check(
            'ui: the badge reopens the filter with the saved picks, Enter in its search does not apply it, Escape closes it from anywhere, and Show all in the tree removes it',
            reopened.join() === 'public,reporting,reporting_archive' && closed && restored.length === pgSchemas.length && badgeAfter === false && storedAfter === null,
            { reopened, openAfterEnter, closed, restored: restored.length, badgeAfter, storedAfter },
          );
          await js(`document.documentElement.classList.remove('dark')`);
          if ((await js(`${row}?.getAttribute('aria-expanded')`)) === 'true') await js(`${row}?.click()`);
          await wait(200);
        }

        await copying.ui(u);
        // Copy path: one line saying where the row lives, by its stored key.
        {
          const visible = (s: string) => `[...document.querySelectorAll('${s}')].filter((e) => e.offsetParent !== null)`;
          const connRow = (name: string) => `[...document.querySelectorAll('[data-testid=db-connection-row]')].find((r) => r.getAttribute('title') === ${JSON.stringify(name)})`;
          const expand = async (name: string) => {
            await until(() => js(`Boolean(${connRow(name)})`) as Promise<boolean>, 4000);
            if ((await js(`${connRow(name)}?.getAttribute('aria-expanded')`)) !== 'true') await js(`${connRow(name)}?.click()`);
          };
          const openTable = async (table: string) => {
            const row = `[...document.querySelectorAll('q-db-table-list [role=button]')].find((r) => r.getAttribute('title') === ${JSON.stringify(table)})`;
            await until(() => js(`Boolean(${row})`) as Promise<boolean>, 6000);
            await js(`${row}?.click()`);
            // The key comes with the table's details, after its rows.
            return until(() => js(`${visible('[role=gridcell]')}.length > 0 && ${visible('[data-testid=db-edit-bar]')}.length > 0`) as Promise<boolean>, 6000);
          };
          const closeTab = async () => {
            await js(`document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]')?.click()`);
            await wait(200);
          };
          /** Right-click a cell and read the copy items; choose the path one when it can be. */
          const copyPath = async (cell: string, menuShot?: string) => {
            await js(`window.__copied = null; ${cell}?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 420, clientY: 260 }))`);
            await wait(200);
            const items = (await js(`[...document.querySelectorAll('[data-testid=context-menu] button')].filter((b) => /^Copy/.test(b.textContent.trim())).map((b) => b.textContent.trim() + (b.disabled ? ' (off)' : ''))`)) as string[];
            if (menuShot) await shot(menuShot);
            await js(`[...document.querySelectorAll('[data-testid=context-menu] button')].find((b) => /^Copy (table )?path$/.test(b.textContent.trim()))?.click()`);
            await wait(150);
            const copied = (await js(`window.__copied`)) as string | null;
            await js(`document.querySelector('[data-testid=context-menu]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
            await wait(100);
            return { item: items[items.length - 1] ?? null, items, copied };
          };
          const cellOf = (text: string) => `${visible('[role=gridcell]')}.find((c) => c.textContent.trim() === ${JSON.stringify(text)})`;

          // The page's own clipboard call is caught, so the user's clipboard is left alone.
          await js(`navigator.clipboard.writeText = async (text) => { window.__copied = text; }; undefined`);
          await run('db.query.run', { connectionId: sqlite.id, query: "CREATE TABLE path_lines (line INTEGER, order_ref TEXT, note TEXT, PRIMARY KEY (order_ref, line)); INSERT INTO path_lines VALUES (2, 'A/7', 'stored'); CREATE TABLE path_log (note TEXT); INSERT INTO path_log VALUES ('keyless'); CREATE VIEW path_view AS SELECT note AS seen FROM path_lines", record: false }, ws.id);
          // The env part has its own .env in this folder by now: add the variable to whatever is there, and put it back after.
          const envFile = path.join(folder, '.env');
          const envBefore = await fs.readFile(envFile, 'utf8').catch(() => '');
          await fs.writeFile(envFile, `${envBefore}\nPG_DATABASE=app\n`, 'utf8');
          const demo = await run<DbConnectionSummary>('db.connection.save', { connection: { ...pgDraft('{{PG_DATABASE}}'), name: 'Shop / demo' }, password: 'pg-secret' }, ws.id);
          try {
            await expand('smoke sqlite');
            await openTable('path_lines');
            const stored = await copyPath(cellOf('stored'));
            // An unsaved change of a key column: the path still names the row as stored.
            await js(`${cellOf('2')}?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
            await wait(200);
            await js(`(() => { const el = document.querySelector('[data-testid=db-cell-editor]'); if (!el) return; const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, '9'); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
            await wait(200);
            const changed = await js(`${visible('[role=gridcell][data-changed]')}.map((c) => c.textContent.trim()).join()`);
            const edited = await copyPath(cellOf('stored'));
            await js(`${visible('[data-testid=db-add-row]')}[0]?.click()`);
            await wait(200);
            const added = await copyPath(`${visible('[data-inserted] [role=gridcell]')}[0]`, '05g-table-copy-path-new-row-light');
            await js(`${visible('button')}.find((b) => b.textContent.trim() === 'Discard')?.click()`);
            await wait(150);
            check(
              'ui: Copy path gives a SQLite row by its composite key in key order, as stored while an edit of the key is pending',
              stored.item === 'Copy path' && stored.copied === 'smoke sqlite/path_lines/order_ref="A/7",line=2' && changed === '9' && edited.copied === stored.copied,
              { stored, changed, edited },
            );
            check('ui: Copy path is off for a new row that is not saved', added.item === 'Copy path (off)' && added.copied === null, added);
            await closeTab();
            await openTable('path_log');
            const keyless = await copyPath(cellOf('keyless'));
            await closeTab();
            await openTable('path_view');
            const view = await copyPath(cellOf('stored'));
            await closeTab();
            check(
              'ui: a table without a key and a view offer Copy table path instead',
              keyless.item === 'Copy table path' && keyless.copied === 'smoke sqlite/path_log' && view.item === 'Copy table path' && view.copied === 'smoke sqlite/path_view',
              { keyless, view },
            );
            // Refresh reads the table's key again too: path_log gets one through another connection to the same file, which this view is not told of.
            const twin = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'sqlite', name: 'path twin', file: 'data/smoke.db' } }, ws.id);
            try {
              await openTable('path_log');
              await run('db.query.run', { connectionId: twin.id, query: "DROP TABLE path_log; CREATE TABLE path_log (code PRIMARY KEY, note TEXT); INSERT INTO path_log VALUES (42, 'as number'), ('42', 'as text'), (NULL, 'as null')", record: false }, ws.id);
              await js(`${visible('button[aria-label=Refresh]')}[0]?.click()`);
              await until(() => js(`Boolean(${cellOf('as null')}) && ${visible('[data-testid=db-add-row]')}.length > 0`) as Promise<boolean>, 6000);
              const asNumber = await copyPath(cellOf('as number'));
              const asText = await copyPath(cellOf('as text'));
              const asNull = await copyPath(cellOf('as null'));
              await closeTab();
              check(
                'ui: Refresh notices a key the table got meanwhile; Copy path then tells the text 42 from the number 42 and is off for a NULL key',
                asNumber.copied === 'smoke sqlite/path_log/code=42' && asText.copied === 'smoke sqlite/path_log/code="42"' && asNull.item === 'Copy path (off)' && asNull.copied === null,
                { asNumber, asText, asNull },
              );
            } finally {
              await run('db.connection.delete', { id: twin.id }, ws.id);
            }
            // A table of an attached database, opened from the schema search: that one, not main's of the same name.
            const archive = path.join(t.hooksFolder, 'path-archive.db');
            await run('db.query.run', { connectionId: sqlite.id, query: `ATTACH ${sqlLiteral('sqlite', archive)} AS path_archive; CREATE TABLE path_archive.path_lines (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO path_archive.path_lines VALUES (1, 'archived')`, record: false }, ws.id);
            try {
              await js(`${visible('button[aria-label="Search tables and columns"]')}[0]?.click()`);
              await until(() => js(`${visible('[data-testid=db-search-input]')}.length > 0`) as Promise<boolean>, 4000);
              await js(`(() => { const el = ${visible('[data-testid=db-search-input]')}[0]; if (!el) return; el.value = 'path_lines'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
              // A group's heading, "smoke sqlite · path_archive", then its matches.
              const match = `[...document.querySelectorAll('q-db-search-tab div')].find((d) => d.nextElementSibling?.matches('[data-testid=db-search-match]') && !d.matches('[data-testid=db-search-match]') && d.textContent.includes('path_archive'))?.nextElementSibling`;
              const listed = await until(() => js(`Boolean(${match})`) as Promise<boolean>, 6000);
              await js(`${match}?.click()`);
              await until(() => js(`Boolean(${cellOf('archived')}) && ${visible('[data-testid=db-edit-bar]')}.length > 0`) as Promise<boolean>, 6000);
              const attached = await copyPath(cellOf('archived'));
              await closeTab();
              await js(`[...document.querySelectorAll('[data-testid=tab]')].find((e) => e.textContent.includes('Schema search'))?.querySelector('[aria-label="Close tab"]')?.click()`);
              await wait(200);
              check(
                "ui: a table of an attached SQLite database opened from the schema search is that one, not main's of the same name, and its path names the database",
                listed && attached.item === 'Copy path' && attached.copied === 'smoke sqlite/path_archive/path_lines/id=1',
                { listed, attached },
              );
            } finally {
              await run('db.query.run', { connectionId: sqlite.id, query: 'DETACH path_archive', record: false }, ws.id);
              await fs.rm(archive, { force: true }).catch(() => {});
            }
            // PostgreSQL has a database and a schema; the database is the one connected to, here from a variable.
            await expand('Shop / demo');
            await until(() => js(`${visible('[data-testid=db-schema-row]')}.length > 0`) as Promise<boolean>, 6000);
            await js(`${visible('[data-testid=db-schema-row]')}.find((r) => r.textContent.trim() === 'public')?.click()`);
            await openTable('orders');
            const pgPath = await copyPath(cellOf('Ada'), '05h-table-copy-path-postgres-light');
            const toast = await js(`document.querySelector('q-toast-host')?.textContent.includes('Copied') ?? false`);
            await closeTab();
            check(
              'ui: Copy path on PostgreSQL names the connected database, from its {{variable}}, and the schema, quoting a connection name with a slash',
              demo.database === '{{PG_DATABASE}}' && pgPath.item === 'Copy path' && pgPath.copied === '"Shop / demo"/app/public/orders/tenant_id=7,id=1' && toast === true,
              { pgPath, toast },
            );
          } finally {
            await js(`delete navigator.clipboard.writeText; delete window.__copied; undefined`);
            await fs.writeFile(envFile, envBefore, 'utf8');
            await run('db.connection.delete', { id: demo.id }, ws.id);
            await run('db.query.run', { connectionId: sqlite.id, query: 'DROP VIEW path_view; DROP TABLE path_log; DROP TABLE path_lines', record: false }, ws.id);
            await wait(300);
          }
        }
      },
    };
  },
});
