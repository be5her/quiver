import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { takeSmokeLock } from './smoke-lock.mjs';

let count = 0;
const freshAddress = () => {
  const name = `quiver-smoke-lock-test-${process.pid}-${count++}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
};

it('lets one run in at a time and tells the others who holds the lock', async () => {
  const address = freshAddress();
  let inside = 0;
  let most = 0;
  const holders = [];
  const run = async (name) => {
    const lock = await takeSmokeLock({ address, info: name, onWait: (holder) => holders.push(holder) });
    most = Math.max(most, ++inside);
    await new Promise((r) => setTimeout(r, 60));
    inside--;
    await lock.release();
  };
  await Promise.all(['a', 'b', 'c', 'd'].map(run));
  expect(most).toBe(1);
  expect(holders.length).toBeGreaterThanOrEqual(3);
  expect(holders.every((h) => ['a', 'b', 'c', 'd'].includes(h))).toBe(true);
});

it('is free again when the process holding it is killed', async () => {
  const address = freshAddress();
  const module = pathToFileURL(path.resolve('scripts/smoke-lock.mjs')).href;
  const code = `const { takeSmokeLock } = await import(${JSON.stringify(module)}); await takeSmokeLock({ address: ${JSON.stringify(address)}, info: 'child' }); console.log('held'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  let holder = null;
  const waiting = takeSmokeLock({ address, onWait: (h) => ((holder = h), child.kill('SIGKILL')) });
  const lock = await waiting;
  expect(holder).toBe('child');
  await lock.release();
});

it('shows what a holder says as one short printable line', async () => {
  const address = freshAddress();
  const lock = await takeSmokeLock({ address, info: `first\u001b]0;title\u0007\nsecond ${'x'.repeat(5000)}` });
  let holder = null;
  const waiting = takeSmokeLock({ address, onWait: (h) => ((holder = h), void lock.release()) });
  const next = await waiting;
  // eslint-disable-next-line no-control-regex
  expect(holder).toMatch(/^first [^\u0000-\u001f]*$/);
  expect(holder.length).toBeLessThanOrEqual(1024);
  await next.release();
});

it('gives up waiting after the longest wait', async () => {
  const address = freshAddress();
  const lock = await takeSmokeLock({ address, info: 'long' });
  await expect(takeSmokeLock({ address, maxWaitMs: 200 })).rejects.toThrow(/gave up/);
  await lock.release();
});

it('lets the process that holds it end by itself while another waits', async () => {
  const address = freshAddress();
  const module = pathToFileURL(path.resolve('scripts/smoke-lock.mjs')).href;
  const code = `const { takeSmokeLock } = await import(${JSON.stringify(module)}); await takeSmokeLock({ address: ${JSON.stringify(address)}, info: 'child' }); console.log('held'); setTimeout(() => {}, 300);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  const lock = await takeSmokeLock({ address, maxWaitMs: 10_000 });
  await lock.release();
});

it.skipIf(process.platform === 'win32')('clears the socket file of a killed run once, however many wait', async () => {
  const address = freshAddress();
  const module = pathToFileURL(path.resolve('scripts/smoke-lock.mjs')).href;
  const code = `const { takeSmokeLock } = await import(${JSON.stringify(module)}); await takeSmokeLock({ address: ${JSON.stringify(address)}, info: 'child' }); console.log('held'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  let inside = 0;
  let most = 0;
  const run = async () => {
    const lock = await takeSmokeLock({ address, info: 'next', maxWaitMs: 20_000 });
    most = Math.max(most, ++inside);
    await new Promise((r) => setTimeout(r, 60));
    inside--;
    await lock.release();
  };
  const runs = Promise.all(Array.from({ length: 6 }, run));
  child.kill('SIGKILL');
  await runs;
  expect(most).toBe(1);
}, 25_000);
