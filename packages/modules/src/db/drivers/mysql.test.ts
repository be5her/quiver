import { describe, expect, it } from 'vitest';
import { MySqlDriver } from './mysql';

/** A connection that only knows which database it is on, as the server does whatever Quiver thinks. */
function onServer(driver: MySqlDriver, database: string) {
  const ran: string[] = [];
  const query = async ({ sql }: { sql: string }) => {
    const use = /USE[\s/*]*`?(\w+)`?/i.exec(sql);
    if (use) database = use[1]!;
    else if (/^(UPDATE|SELECT 1)/.test(sql)) ran.push(`${database}: ${sql}`);
    return sql === 'SELECT DATABASE()' ? [[[database]], []] : [{ affectedRows: 0 }, undefined];
  };
  Object.assign(driver, { conn: { query } });
  return ran;
}

describe('MySqlDriver.run', () => {
  it('knows which database a USE left the connection on, however it is written, so a tab on another one goes back to its own', async () => {
    for (const use of ['USE staging', '/* orders */ USE staging', 'use/**/`staging`', '-- x\n  USE staging', 'SELECT 1; USE staging']) {
      const driver = new MySqlDriver({ host: '127.0.0.1', port: 1, user: 'u', database: 'prod' } as never, '');
      const ran = onServer(driver, 'prod');
      await driver.run(use, { maxRows: 10 } as never);
      await driver.run('UPDATE t SET a = 1', { maxRows: 10, database: 'prod' } as never);
      expect([use, ran.at(-1)]).toEqual([use, 'prod: UPDATE t SET a = 1']);
    }
  });
});
