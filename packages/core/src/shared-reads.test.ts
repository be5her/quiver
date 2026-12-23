import { describe, expect, it, vi } from 'vitest';
import { SharedReads } from './shared-reads';

describe('SharedReads', () => {
  it('runs once for questions asked together, and apart for another key', async () => {
    const reads = new SharedReads();
    const run = vi.fn(async () => ({ at: run.mock.calls.length }));
    const [a, b, other] = await Promise.all([reads.read('status', run), reads.read('status', run), reads.read('branches', run)]);
    expect(a).toBe(b);
    expect(other).not.toBe(a);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('gives whoever asks once it runs a read of their own, so no answer is older than its question', async () => {
    const reads = new SharedReads();
    let value = 'before';
    let finish: (() => void) | undefined;
    const first = reads.read('status', async () => {
      const seen = value;
      await new Promise<void>((resolve) => (finish = resolve));
      return seen;
    });
    await vi.waitFor(() => expect(finish).toBeDefined());
    value = 'after';
    const second = reads.read('status', async () => value);
    expect(await second).toBe('after');
    finish!();
    expect(await first).toBe('before');
  });

  it('passes a failure to everybody who asked, and starts afresh the next time', async () => {
    const reads = new SharedReads();
    const fail = async () => Promise.reject(new Error('no repository'));
    const both = await Promise.allSettled([reads.read('status', fail), reads.read('status', fail)]);
    expect(both.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(await reads.read('status', async () => 'ok')).toBe('ok');
  });
});
