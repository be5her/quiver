import type { HostApi } from '@quiver/core';
import { GrafanaRedisDriver } from './grafana-redis';
import { SqliteDriver, type SqliteDriverOptions } from './sqlite';
import type { DialConnection } from './tls';
import type { Driver } from './types';

export type { Driver, RedisDriverApi, RunOptions, TableRowsOptions } from './types';
export { normalizeValue } from './types';
export { grafanaRedisDatasources } from './grafana-redis';
export { sqliteFilePath } from './sqlite';
export { type DialConnection } from './tls';

/**
 * One place to add a new database kind: implement `Driver`, add a case here, extend `DbKindSchema`. The client libraries
 * load with the first connection of their kind, so starting Quiver does not wait for them.
 */
export async function createDriver(connection: DialConnection, password: string, workspacePath: string, host: HostApi, sqlite: SqliteDriverOptions = {}): Promise<Driver> {
  switch (connection.kind) {
    case 'mysql':
      return new (await import('./mysql')).MySqlDriver(connection, password);
    case 'postgres':
      return new (await import('./postgres')).PostgresDriver(connection, password);
    case 'sqlite':
      return new SqliteDriver(connection, workspacePath, sqlite);
    case 'redis':
      return connection.access.type === 'grafana' ? new GrafanaRedisDriver(connection, host) : new (await import('./redis')).RedisDriver(connection, password);
    default: {
      const kind: never = connection.kind;
      throw new Error(`Unsupported database kind ${String(kind)}`);
    }
  }
}
