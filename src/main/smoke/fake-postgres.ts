import { createServer, type Socket } from 'node:net';
import { TLSSocket } from 'node:tls';

/**
 * Just enough of PostgreSQL's wire protocol for the database picker, the schemas in the tree and a table's details: a
 * password check, then `SELECT version()`, the list from pg_database and the schemas from pg_namespace (`schemas`,
 * public alone by default) as plain queries, and the catalog queries behind db.schema.table as prepared ones, about one
 * table, whichever is asked for. `missing` databases answer 3D000 (does not exist), `denied` ones 42501. Columns carry
 * the type a real server gives them: `array_agg` of a `name` column is `name[]` unless cast, which pg leaves as the
 * text `{a,b}`. A table's rows (db.table.rows: `SELECT * FROM …`, its estimate and, with a filter, its COUNT) come back
 * only as prepared statements, the way a real server refuses more than one statement in one. `seen.queries` has every query with the
 * protocol it came by: `simple` (Query, any number of statements) or `extended` (Parse, exactly one). With `tls` (a key
 * and certificate) an SSLRequest is answered `S` and the rest runs over TLS; `seen.tls` counts those handshakes begun.
 * Without it the SSLRequest is answered `N`.
 */
export async function startFakePostgres(options: { password: string; databases: string[]; schemas?: string[]; missing?: string[]; denied?: string[]; tls?: { key: Buffer; cert: Buffer } }) {
  const seen: { connects: { database: string; user: string }[]; passwords: string[]; queries: { mode: 'simple' | 'extended'; sql: string }[]; tls: number } = { connects: [], passwords: [], queries: [], tls: 0 };
  const sockets = new Set<Socket>();

  const message = (type: string, body: Buffer) => {
    const head = Buffer.alloc(5);
    head.write(type, 0, 'latin1');
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const int32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n);
    return b;
  };
  const failure = (code: string, text: string) => message('E', Buffer.from(`SFATAL\0C${code}\0M${text}\0\0`, 'utf8'));
  const ready = message('Z', Buffer.from('I'));

  const int16 = (n: number) => {
    const b = Buffer.alloc(2);
    b.writeInt16BE(n);
    return b;
  };
  const TEXT = 25;
  const BOOL = 16;
  const NAME = 19;
  const CHAR = 18;
  const NAME_ARRAY = 1003;
  const TEXT_ARRAY = 1009;

  /** A result set without the ReadyForQuery, which a prepared statement only gets at its Sync. */
  const resultSet = (columns: [name: string, oid: number][], values: (string | null)[][]) => {
    const fields = columns.map(([name, oid]) => Buffer.concat([Buffer.from(`${name}\0`, 'utf8'), int32(0), int16(0), int32(oid), int16(-1), int32(-1), int16(0)]));
    const description = message('T', Buffer.concat([int16(columns.length), ...fields]));
    const data = values.map((row) => {
      const cells = row.map((v) => {
        if (v === null) return int32(-1);
        const bytes = Buffer.from(v, 'utf8');
        return Buffer.concat([int32(bytes.length), bytes]);
      });
      return message('D', Buffer.concat([int16(row.length), ...cells]));
    });
    return Buffer.concat([description, ...data, message('C', Buffer.from(`SELECT ${values.length}\0`, 'utf8'))]);
  };
  const rows = (column: string, values: string[]) =>
    Buffer.concat([
      resultSet(
        [[column, TEXT]],
        values.map((v) => [v]),
      ),
      ready,
    ]);

  /** The catalog's answers for a table with a composite key, an index, a foreign key and a table pointing at it. */
  const catalog = (sql: string) => {
    // Each aggregate has its own type, so casting only one of a query's two does not pass for casting both.
    const arrays = [...sql.matchAll(/array_agg\(a\.attname(::text)?/g)].map((m) => (m[1] ? TEXT_ARRAY : NAME_ARRAY));
    if (/FROM pg_attribute a LEFT JOIN pg_attrdef/.test(sql)) {
      const columns: [string, number][] = [['attname', NAME], ['format_type', TEXT], ['attnotnull', BOOL], ['pg_get_expr', TEXT], ['attidentity', CHAR], ['attgenerated', CHAR]];
      return resultSet(columns, [
        ['tenant_id', 'integer', 't', null, '', ''],
        ['id', 'integer', 't', null, '', ''],
        ['customer_id', 'integer', 'f', null, '', ''],
      ]);
    }
    if (/FROM pg_index ix/.test(sql)) {
      const columns: [string, number][] = [['relname', NAME], ['indisunique', BOOL], ['indisprimary', BOOL], ['array_agg', arrays[0]]];
      return resultSet(columns, [
        ['orders_pkey', 't', 't', '{tenant_id,id}'],
        ['orders_customer_idx', 'f', 'f', '{customer_id}'],
      ]);
    }
    if (/FROM pg_constraint con/.test(sql)) {
      const columns: [string, number][] = [['conname', NAME], ['nspname', NAME], ['relname', NAME], ['nspname', NAME], ['relname', NAME], ['array_agg', arrays[0]], ['array_agg', arrays[1]], ['?column?', BOOL]];
      return resultSet(columns, [
        ['orders_customer_fk', 'public', 'orders', 'public', 'customers', '{customer_id}', '{id}', 't'],
        ['items_order_fk', 'public', 'items', 'public', 'orders', '{tenant_id,order_id}', '{tenant_id,id}', 'f'],
      ]);
    }
    // The tables of any schema: that one.
    if (/^SELECT c\.relname, c\.relkind, c\.reltuples FROM pg_class/.test(sql)) return resultSet([['relname', NAME], ['relkind', CHAR], ['reltuples', TEXT]], [['orders', 'r', '2']]);
    // A table's rows: two of them, one matching any filter (the fake does not evaluate it).
    if (/^SELECT \* FROM /.test(sql)) return resultSet([['tenant_id', TEXT], ['id', TEXT], ['name', TEXT]], [['7', '1', 'Ada']]);
    if (/^SELECT COUNT\(\*\) FROM /.test(sql)) return resultSet([['count', TEXT]], [['1']]);
    if (/^SELECT reltuples FROM pg_class/.test(sql)) return resultSet([['reltuples', TEXT]], [['2']]);
    return null;
  };

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    let started = false;
    let database = '';
    let prepared = '';
    /** Where the protocol runs: the socket, or the TLS socket over it once the client asked for TLS. */
    let io: Socket = socket;

    const startup = (body: Buffer) => {
      const code = body.readInt32BE(0);
      // SSLRequest: TLS when the fake has a certificate, otherwise no and the client carries on in plain text or gives up.
      if (code === 80877103) {
        if (!options.tls) return void io.write('N');
        socket.removeListener('data', onData);
        socket.write('S');
        seen.tls++;
        const secure = new TLSSocket(socket, { isServer: true, key: options.tls.key, cert: options.tls.cert });
        secure.on('error', () => {});
        secure.on('data', onData);
        io = secure;
        return 'upgraded';
      }
      started = true;
      const parts = body.subarray(4).toString('utf8').split('\0');
      const params = new Map<string, string>();
      for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) params.set(parts[i], parts[i + 1]);
      database = params.get('database') ?? params.get('user') ?? '';
      seen.connects.push({ database, user: params.get('user') ?? '' });
      // AuthenticationCleartextPassword.
      io.write(message('R', int32(3)));
    };

    const authenticated = () => {
      if (options.missing?.includes(database)) return void io.end(failure('3D000', `database "${database}" does not exist`));
      if (options.denied?.includes(database)) return void io.end(failure('42501', `permission denied for database "${database}"`));
      io.write(Buffer.concat([message('R', int32(0)), ready]));
    };

    const handle = (type: string, body: Buffer) => {
      if (type === 'p') {
        const password = body.toString('utf8').replace(/\0$/, '');
        seen.passwords.push(password);
        if (password !== options.password) return void io.end(failure('28P01', 'password authentication failed'));
        return authenticated();
      }
      if (type === 'Q') {
        const sql = body.toString('utf8').replace(/\0$/, '');
        seen.queries.push({ mode: 'simple', sql });
        if (/FROM pg_type/.test(sql)) return void io.write(Buffer.concat([resultSet([['oid', TEXT], ['typname', TEXT]], [['25', 'text']]), ready]));
        if (/pg_database/.test(sql)) return void io.write(rows('datname', options.databases));
        if (/FROM pg_namespace/.test(sql)) return void io.write(rows('nspname', options.schemas ?? ['public']));
        // The count of a whole table holds no text of the user's, so it comes as a plain query.
        if (/^SELECT COUNT\(\*\) FROM "[^"]+"\."[^"]+"$/.test(sql)) return void io.write(Buffer.concat([catalog(sql)!, ready]));
        if (/version\(\)/.test(sql)) return void io.write(rows('version', ['PostgreSQL 16.0-fake']));
        return void io.write(Buffer.concat([failure('42601', `The fake does not know: ${sql}`), ready]));
      }
      // A prepared statement: Parse, Bind, Describe, Execute, Sync. The row description goes out with the rows.
      if (type === 'P') {
        const nameEnd = body.indexOf(0);
        prepared = body.subarray(nameEnd + 1, body.indexOf(0, nameEnd + 1)).toString('utf8');
        seen.queries.push({ mode: 'extended', sql: prepared });
        return void io.write(message('1', Buffer.alloc(0)));
      }
      if (type === 'B') return void io.write(message('2', Buffer.alloc(0)));
      if (type === 'E') return void io.write(catalog(prepared) ?? failure('42601', `The fake does not know: ${prepared}`));
      if (type === 'S') return void io.write(ready);
      if (type === 'X') io.end();
    };

    const onData = (chunk: Buffer | string) => {
      buffer = Buffer.concat([buffer, chunk as Buffer]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          const length = buffer.readInt32BE(0);
          if (buffer.length < length) return;
          const body = buffer.subarray(4, length);
          buffer = buffer.subarray(length);
          if (startup(body) === 'upgraded') return;
        } else {
          if (buffer.length < 5) return;
          const length = buffer.readInt32BE(1);
          if (buffer.length < length + 1) return;
          const type = buffer.toString('latin1', 0, 1);
          const body = buffer.subarray(5, length + 1);
          buffer = buffer.subarray(length + 1);
          handle(type, body);
        }
      }
    };
    socket.on('data', onData);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
