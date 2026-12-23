import { describe, expect, it } from 'vitest';
import { checkedClipboard } from '../../../../src/main/clipboard';

/** A system clipboard whose writes do what the test says; never the real one. */
const system = (write: (text: string, set: (text: string) => void) => void, read?: () => Promise<string>) => {
  let holds = 'what the user copied';
  return { writeText: async (text: string) => write(text, (t) => (holds = t)), readText: read ?? (async () => holds) };
};
const failure = (promise: Promise<void>) => promise.then(() => null, (err: Error) => `${err.message} ${JSON.stringify(err)} ${String(err.cause)}`);

describe('the clipboard of the app', () => {
  it('takes a write that got there, with the line breaks of the system too', async () => {
    await checkedClipboard(system((text, set) => set(text))).writeText('fake-value');
    await checkedClipboard(system((text, set) => set(text.replace(/\n/g, '\r\n')))).writeText('fake-a\nfake-b');
  });

  it('fails when the write silently did nothing, threw or cannot be checked, with one message that quotes nothing', async () => {
    const failures = await Promise.all([
      failure(checkedClipboard(system(() => {})).writeText('fake-value')),
      failure(checkedClipboard(system((text) => { throw new Error(`cannot write ${text}`); })).writeText('fake-value')),
      failure(checkedClipboard(system((text, set) => set(text), async () => { throw new Error('cannot read'); })).writeText('fake-value')),
    ]);
    expect(new Set(failures).size).toBe(1);
    expect(failures[0]).toContain('did not get into the clipboard');
    expect(failures[0]).not.toMatch(/fake-value|user copied|cannot/);
  });

  it('gives modules no way to read', () => {
    expect(Object.keys(checkedClipboard(system(() => {})))).toEqual(['writeText']);
  });
});
