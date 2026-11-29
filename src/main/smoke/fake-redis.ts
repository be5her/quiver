import { createServer, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';

type Value = { type: 'string'; value: string } | { type: 'hash'; value: Map<string, string> } | { type: 'list'; value: string[] } | { type: 'set'; value: Set<string> } | { type: 'zset'; value: Map<string, number> };

/**
 * A tiny in-process RESP server that speaks enough Redis for the smoke test:
 * connection handshake, INFO, SCAN/TYPE/TTL, strings, hashes, lists, sets, sorted sets, expiry, rename and DEL.
 * It exists so the Redis driver is exercised end to end without a Redis binary.
 */
/** A Redis glob (`*`, `?`, `[…]` with `^` and ranges, a backslash escaping the next character) as a regular expression. */
function globRegExp(pattern: string): RegExp {
  const lit = (ch: string) => ch.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) out += lit(pattern[++i]);
    else if (ch === '*') out += '[\\s\\S]*';
    else if (ch === '?') out += '[\\s\\S]';
    else if (ch === '[') {
      let j = i + 1;
      let set = '';
      if (pattern[j] === '^') {
        set += '^';
        j++;
      }
      for (; j < pattern.length && pattern[j] !== ']'; j++) {
        if (pattern[j] === '\\' && j + 1 < pattern.length) set += lit(pattern[++j]);
        else if (pattern[j + 1] === '-' && j + 2 < pattern.length && pattern[j + 2] !== ']') {
          set += `${lit(pattern[j])}-${lit(pattern[j + 2])}`;
          j += 2;
        } else set += lit(pattern[j]);
      }
      out += `[${set}]`;
      i = j;
    } else out += lit(ch);
  }
  return new RegExp(`^${out}$`);
}

/** With `tls` (a key and certificate) it speaks RESP over TLS only, as `rediss://` does. */
export function startFakeRedis(options: { tls?: { key: Buffer; cert: Buffer } } = {}): Promise<{ port: number; close(): Promise<void> }> {
  const data = new Map<string, Value>();
  const expires = new Map<string, number>();

  const seed = () => {
    data.set('user:1', { type: 'hash', value: new Map([['name', 'Ada'], ['role', 'admin']]) });
    data.set('user:2', { type: 'hash', value: new Map([['name', 'Linus'], ['role', 'dev']]) });
    data.set('session:abc', { type: 'string', value: '{"userId":1,"ok":true}' });
    expires.set('session:abc', Date.now() + 3600_000);
    data.set('queue', { type: 'list', value: ['job-1', 'job-2', 'job-3'] });
    data.set('tags', { type: 'set', value: new Set(['a', 'b']) });
    data.set('scores', { type: 'zset', value: new Map([['ada', 10], ['linus', 7]]) });
  };
  seed();

  const enc = {
    simple: (s: string) => `+${s}\r\n`,
    error: (s: string) => `-ERR ${s}\r\n`,
    int: (n: number) => `:${n}\r\n`,
    bulk: (s: string | null) => (s === null ? '$-1\r\n' : `$${Buffer.byteLength(s)}\r\n${s}\r\n`),
    array: (items: string[]) => `*${items.length}\r\n${items.join('')}`,
  };

  const ttlOf = (key: string): number => {
    const at = expires.get(key);
    if (at === undefined) return data.has(key) ? -1 : -2;
    return Math.max(0, Math.round((at - Date.now()) / 1000));
  };

  const handle = (argv: string[]): string => {
    const cmd = argv[0].toUpperCase();
    const key = argv[1];
    const entry = key ? data.get(key) : undefined;
    switch (cmd) {
      case 'INFO':
        return enc.bulk(
          [
            '# Server',
            'redis_version:7.2.0-fake',
            'redis_mode:standalone',
            'uptime_in_seconds:4242',
            '# Clients',
            'connected_clients:3',
            '# Memory',
            'used_memory:1048576',
            'used_memory_human:1.00M',
            'maxmemory_human:0B',
            '# Stats',
            'instantaneous_ops_per_sec:12',
            'keyspace_hits:90',
            'keyspace_misses:10',
            '# Replication',
            'role:master',
            '',
          ].join('\r\n'),
        );
      case 'PING':
        return enc.simple('PONG');
      case 'SELECT':
      case 'CLIENT':
        return enc.simple('OK');
      case 'AUTH':
        return argv[argv.length - 1] === 'hunter2' ? enc.simple('OK') : enc.error('WRONGPASS invalid username-password pair');
      case 'DBSIZE':
        return enc.int(data.size);
      case 'SCAN': {
        // The cursor is an offset into the keys and COUNT how many it looks at, so a small COUNT pages as Redis does.
        const option = (name: string) => {
          const at = argv.findIndex((a, i) => i > 1 && a.toUpperCase() === name);
          return at > 0 ? argv[at + 1] : undefined;
        };
        const re = globRegExp(option('MATCH') ?? '*');
        const all = [...data.keys()];
        const start = Number(argv[1]) || 0;
        const count = option('COUNT');
        const end = count === undefined ? all.length : start + Math.max(1, Number(count));
        const keys = all.slice(start, end).filter((k) => re.test(k));
        return enc.array([enc.bulk(end >= all.length ? '0' : String(end)), enc.array(keys.map((k) => enc.bulk(k)))]);
      }
      case 'TYPE':
        return enc.simple(entry?.type ?? 'none');
      case 'TTL':
        return enc.int(ttlOf(key));
      case 'EXISTS':
        return enc.int(data.has(key) ? 1 : 0);
      case 'OBJECT':
        return enc.bulk(argv[1]?.toUpperCase() === 'ENCODING' && data.has(argv[2]) ? 'embstr' : null);
      case 'MEMORY':
        return data.has(argv[2]) ? enc.int(64) : enc.bulk(null);
      case 'GET':
        return entry?.type === 'string' ? enc.bulk(entry.value) : enc.bulk(null);
      case 'STRLEN':
        return enc.int(entry?.type === 'string' ? entry.value.length : 0);
      case 'SET': {
        const options = argv.slice(3).map((a) => a.toUpperCase());
        data.set(key, { type: 'string', value: argv[2] });
        const ex = options.indexOf('EX');
        if (ex >= 0) expires.set(key, Date.now() + Number(argv[4 + ex]) * 1000);
        else if (!options.includes('KEEPTTL')) expires.delete(key);
        return enc.simple('OK');
      }
      case 'EXPIRE':
        if (!data.has(key)) return enc.int(0);
        expires.set(key, Date.now() + Number(argv[2]) * 1000);
        return enc.int(1);
      case 'PERSIST':
        return enc.int(expires.delete(key) ? 1 : 0);
      case 'RENAME': {
        if (!entry) return enc.error('no such key');
        data.delete(key);
        data.set(argv[2], entry);
        const at = expires.get(key);
        expires.delete(key);
        if (at !== undefined) expires.set(argv[2], at);
        return enc.simple('OK');
      }
      case 'HGET':
        return enc.bulk(entry?.type === 'hash' ? (entry.value.get(argv[2]) ?? null) : null);
      case 'HDEL': {
        if (entry?.type !== 'hash') return enc.int(0);
        let n = 0;
        for (const f of argv.slice(2)) if (entry.value.delete(f)) n++;
        return enc.int(n);
      }
      case 'SADD': {
        const set = entry?.type === 'set' ? entry : { type: 'set' as const, value: new Set<string>() };
        let n = 0;
        for (const m of argv.slice(2)) {
          if (!set.value.has(m)) n++;
          set.value.add(m);
        }
        data.set(key, set);
        return enc.int(n);
      }
      case 'SREM': {
        if (entry?.type !== 'set') return enc.int(0);
        let n = 0;
        for (const m of argv.slice(2)) if (entry.value.delete(m)) n++;
        return enc.int(n);
      }
      case 'ZADD': {
        const zset = entry?.type === 'zset' ? entry : { type: 'zset' as const, value: new Map<string, number>() };
        let n = 0;
        for (let i = 2; i + 1 < argv.length; i += 2) {
          if (!zset.value.has(argv[i + 1])) n++;
          zset.value.set(argv[i + 1], Number(argv[i]));
        }
        data.set(key, zset);
        return enc.int(n);
      }
      case 'ZREM': {
        if (entry?.type !== 'zset') return enc.int(0);
        let n = 0;
        for (const m of argv.slice(2)) if (entry.value.delete(m)) n++;
        return enc.int(n);
      }
      case 'RPUSH':
      case 'LPUSH': {
        const list = entry?.type === 'list' ? entry : { type: 'list' as const, value: [] as string[] };
        if (cmd === 'RPUSH') list.value.push(...argv.slice(2));
        else list.value.unshift(...argv.slice(2).reverse());
        data.set(key, list);
        return enc.int(list.value.length);
      }
      case 'LSET': {
        if (entry?.type !== 'list') return enc.error('no such key');
        const index = Number(argv[2]);
        const at = index < 0 ? entry.value.length + index : index;
        if (at < 0 || at >= entry.value.length) return enc.error('index out of range');
        entry.value[at] = argv[3];
        return enc.simple('OK');
      }
      case 'LREM': {
        if (entry?.type !== 'list') return enc.int(0);
        const count = Number(argv[2]);
        let n = 0;
        const keep: string[] = [];
        for (const v of count < 0 ? [...entry.value].reverse() : entry.value) {
          if (v === argv[3] && (count === 0 || n < Math.abs(count))) n++;
          else keep.push(v);
        }
        entry.value = count < 0 ? keep.reverse() : keep;
        return enc.int(n);
      }
      case 'DEL': {
        let n = 0;
        for (const k of argv.slice(1)) if (data.delete(k)) n++;
        return enc.int(n);
      }
      case 'HLEN':
        return enc.int(entry?.type === 'hash' ? entry.value.size : 0);
      case 'HGETALL':
        return entry?.type === 'hash' ? enc.array([...entry.value.entries()].flatMap(([f, v]) => [enc.bulk(f), enc.bulk(v)])) : enc.array([]);
      case 'HSET': {
        const hash = entry?.type === 'hash' ? entry : { type: 'hash' as const, value: new Map<string, string>() };
        let added = 0;
        for (let i = 2; i + 1 < argv.length; i += 2) {
          if (!hash.value.has(argv[i])) added++;
          hash.value.set(argv[i], argv[i + 1]);
        }
        data.set(key, hash);
        return enc.int(added);
      }
      case 'LLEN':
        return enc.int(entry?.type === 'list' ? entry.value.length : 0);
      case 'LRANGE': {
        if (entry?.type !== 'list') return enc.array([]);
        const start = Number(argv[2]);
        const stop = Number(argv[3]);
        const end = stop < 0 ? entry.value.length + stop : stop;
        return enc.array(entry.value.slice(start, end + 1).map((v) => enc.bulk(v)));
      }
      case 'SCARD':
        return enc.int(entry?.type === 'set' ? entry.value.size : 0);
      case 'SMEMBERS':
        return entry?.type === 'set' ? enc.array([...entry.value].map((v) => enc.bulk(v))) : enc.array([]);
      case 'ZCARD':
        return enc.int(entry?.type === 'zset' ? entry.value.size : 0);
      case 'ZRANGE': {
        if (entry?.type !== 'zset') return enc.array([]);
        const sorted = [...entry.value.entries()].sort((a, b) => a[1] - b[1]);
        const withScores = argv.some((a) => a.toUpperCase() === 'WITHSCORES');
        return enc.array(sorted.flatMap(([m, s]) => (withScores ? [enc.bulk(m), enc.bulk(String(s))] : [enc.bulk(m)])));
      }
      case 'FLUSHALL':
        data.clear();
        expires.clear();
        return enc.simple('OK');
      default:
        return enc.error(`unknown command '${cmd}'`);
    }
  };

  const sockets = new Set<Socket>();
  const onSocket = (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      for (;;) {
        const parsed = parseCommand(buffer);
        if (!parsed) break;
        buffer = buffer.subarray(parsed.consumed);
        try {
          socket.write(handle(parsed.argv));
        } catch (err) {
          socket.write(enc.error((err as Error).message));
        }
      }
    });
    socket.on('error', () => {});
  };

  const server: Server = options.tls ? createTlsServer({ key: options.tls.key, cert: options.tls.cert }, onSocket) : createServer(onSocket);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        port,
        close: () =>
          new Promise<void>((r) => {
            // Drivers pooled by the host may still be attached; drop them so close() does not wait forever.
            for (const socket of sockets) socket.destroy();
            server.close(() => r());
          }),
      });
    });
  });
}

/** Parse one RESP array of bulk strings from the start of `buf`. */
function parseCommand(buf: Buffer): { argv: string[]; consumed: number } | null {
  if (buf.length === 0) return null;
  if (buf[0] !== 0x2a /* * */) {
    // Inline command (not used by ioredis, but cheap to support).
    const nl = buf.indexOf('\r\n');
    if (nl < 0) return null;
    return { argv: buf.subarray(0, nl).toString().split(/\s+/).filter(Boolean), consumed: nl + 2 };
  }
  let pos = 0;
  const readLine = (): string | null => {
    const nl = buf.indexOf('\r\n', pos);
    if (nl < 0) return null;
    const line = buf.subarray(pos, nl).toString();
    pos = nl + 2;
    return line;
  };
  const header = readLine();
  if (header === null) return null;
  const count = Number(header.slice(1));
  const argv: string[] = [];
  for (let i = 0; i < count; i++) {
    const lenLine = readLine();
    if (lenLine === null) return null;
    const len = Number(lenLine.slice(1));
    if (buf.length < pos + len + 2) return null;
    argv.push(buf.subarray(pos, pos + len).toString());
    pos += len + 2;
  }
  return { argv, consumed: pos };
}
