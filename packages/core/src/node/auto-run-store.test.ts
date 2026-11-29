import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTO_RUN_KINDS } from '../auto-run';
import { AutoRunApprovals, autoRunHash } from './auto-run-store';

const dirs: string[] = [];
async function tempFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-auto-run-'));
  dirs.push(dir);
  return path.join(dir, 'auto-run-approvals.json');
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const ws = { id: 'ws1' };
const spec = { transport: 'stdio', command: 'node', args: ['server.js'], env: {}, cwd: '/project' };

describe('autoRunHash', () => {
  it('is the SHA-256 of the canonical JSON, whatever the key order', () => {
    expect(autoRunHash({ a: 1, b: 2 })).toMatch(/^[0-9a-f]{64}$/);
    expect(autoRunHash({ a: 1, b: 2 })).toBe(autoRunHash({ b: 2, a: 1 }));
    expect(autoRunHash({ a: 1 })).not.toBe(autoRunHash({ a: 2 }));
  });
});

describe('AutoRunApprovals', () => {
  it('approves an item for exactly its spec, and a changed spec is not approved', async () => {
    const store = new AutoRunApprovals(await tempFile());
    expect(await store.isApproved(ws, 'mcp-server', 's1', spec)).toBe(false);
    await store.approve(ws, 'mcp-server', 's1', spec);
    expect(await store.isApproved(ws, 'mcp-server', 's1', { ...spec })).toBe(true);
    expect(await store.isApproved(ws, 'mcp-server', 's1', { ...spec, command: 'other' })).toBe(false);
    expect(await store.isApproved({ id: 'ws2' }, 'mcp-server', 's1', spec)).toBe(false);
    expect(await store.isApproved(ws, 'mock-server', 's1', spec)).toBe(false);
    expect(await store.isApproved(ws, 'mcp-server', 's2', spec)).toBe(false);
  });

  it('tells whether an item has any approval here, whatever its spec, without the spec', async () => {
    const store = new AutoRunApprovals(await tempFile());
    expect(await store.has(ws, 'api-certificate', 'c1')).toBe(false);
    await store.approve(ws, 'api-certificate', 'c1', { hostPattern: 'a.example' });
    expect(await store.has(ws, 'api-certificate', 'c1')).toBe(true);
    expect(await store.has(ws, 'api-certificate', 'c2')).toBe(false);
    expect(await store.has({ id: 'ws2' }, 'api-certificate', 'c1')).toBe(false);
    expect(await store.has(ws, 'db-ssl-ca', 'c1')).toBe(false);
    await store.forget(ws, 'api-certificate', 'c1');
    expect(await store.has(ws, 'api-certificate', 'c1')).toBe(false);
  });

  it('lists the ids approved for one kind in one workspace', async () => {
    const store = new AutoRunApprovals(await tempFile());
    await store.approve(ws, 'secret-origin', 'b', { origin: 'https://b.example' });
    await store.approve(ws, 'secret-origin', 'a', { origin: 'https://a.example' });
    await store.approve(ws, 'mcp-server', 's1', spec);
    await store.approve({ id: 'ws2' }, 'secret-origin', 'c', { origin: 'https://c.example' });
    expect((await store.list(ws, 'secret-origin')).sort()).toEqual(['a', 'b']);
    expect(await store.list(ws, 'mock-server')).toEqual([]);
  });

  it('never approves a spec that could not be resolved', async () => {
    const store = new AutoRunApprovals(null);
    await store.approve(ws, 'db-tunnel', 'c1', null);
    expect(await store.isApproved(ws, 'db-tunnel', 'c1', null)).toBe(false);
  });

  it('keeps one entry per item, a hash and no plaintext, and forgets it', async () => {
    const file = await tempFile();
    const store = new AutoRunApprovals(file);
    await store.approve(ws, 'mcp-server', 's1', spec);
    await store.approve(ws, 'mcp-server', 's1', { ...spec, args: ['other.js'] });
    const written = await fs.readFile(file, 'utf8');
    expect(Object.keys(JSON.parse(written).approved)).toEqual(['ws1:mcp-server:s1']);
    expect(written).not.toContain('server.js');
    expect(written).not.toContain('node');
    expect(await store.isApproved(ws, 'mcp-server', 's1', spec)).toBe(false);
    await store.forget(ws, 'mcp-server', 's1');
    expect(JSON.parse(await fs.readFile(file, 'utf8')).approved).toEqual({});
  });

  it('keeps every entry of concurrent writes, also from another store on the same file', async () => {
    const file = await tempFile();
    const app = new AutoRunApprovals(file);
    const cli = new AutoRunApprovals(file);
    const many = Array.from({ length: 10 }, (_, i) => i);
    await Promise.all(many.map((i) => app.approve(ws, 'mock-server', `m${i}`, { port: i })));
    await cli.approve(ws, 'db-tunnel', 'c1', { command: 'ssh -N' });
    await app.approve(ws, 'realtime-connection', 'r1', { url: 'ws://x' });
    const approved = JSON.parse(await fs.readFile(file, 'utf8')).approved as Record<string, string>;
    expect(Object.keys(approved).sort()).toEqual([...many.map((i) => `ws1:mock-server:m${i}`), 'ws1:db-tunnel:c1', 'ws1:realtime-connection:r1'].sort());
    expect(await cli.isApproved(ws, 'mock-server', 'm3', { port: 3 })).toBe(true);
    expect((await fs.readdir(path.dirname(file))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('retries a read Windows refuses for a moment, and never overwrites approvals it cannot read', async () => {
    const file = await tempFile();
    const store = new AutoRunApprovals(file);
    await store.approve(ws, 'mcp-server', 's1', spec);
    const realRead = fs.readFile;
    let refusals = 2;
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    const spy = vi.spyOn(fs, 'readFile').mockImplementation(((...args: Parameters<typeof fs.readFile>) => {
      if (refusals-- > 0) return Promise.reject(busy);
      return realRead(...args);
    }) as typeof fs.readFile);
    try {
      // A short refusal: retried, and the earlier entry stays.
      await store.approve(ws, 'mock-server', 'm1', { port: 1 });
      expect(Object.keys(JSON.parse(await realRead(file, 'utf8')).approved).sort()).toEqual(['ws1:mcp-server:s1', 'ws1:mock-server:m1']);
      // A lasting one: the write rejects and leaves the file as it was, and nothing reads as approved.
      spy.mockImplementation((() => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))) as typeof fs.readFile);
      await expect(store.approve(ws, 'db-tunnel', 'c1', { command: 'ssh' })).rejects.toThrow('denied');
      await expect(store.forget(ws, 'mcp-server', 's1')).rejects.toThrow('denied');
      expect(await store.isApproved(ws, 'mcp-server', 's1', spec)).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(Object.keys(JSON.parse(await fs.readFile(file, 'utf8')).approved).sort()).toEqual(['ws1:mcp-server:s1', 'ws1:mock-server:m1']);
    expect(await store.isApproved(ws, 'mcp-server', 's1', spec)).toBe(true);
  });

  it('keeps a git-config approval through the file, read back by another store', async () => {
    const file = await tempFile();
    const trust = [{ submodule: '', key: 'filter.lfs.clean', value: 'git-lfs clean -- %f' }];
    await new AutoRunApprovals(file).approve(ws, 'git-config', 'repo', trust);
    const again = new AutoRunApprovals(file);
    expect(await again.isApproved(ws, 'git-config', 'repo', trust)).toBe(true);
    expect(await again.isApproved(ws, 'git-config', 'repo', [{ ...trust[0], value: 'evil' }])).toBe(false);
    expect(Object.keys((JSON.parse(await fs.readFile(file, 'utf8')) as { approved: object }).approved)).toEqual(['ws1:git-config:repo']);
  });

  it('keeps an approval of every kind through the file, read back by another store', async () => {
    const file = await tempFile();
    const store = new AutoRunApprovals(file);
    for (const kind of AUTO_RUN_KINDS) await store.approve(ws, kind, 'x', { kind });
    const again = new AutoRunApprovals(file);
    for (const kind of AUTO_RUN_KINDS) {
      expect(await again.isApproved(ws, kind, 'x', { kind })).toBe(true);
      expect(await again.isApproved(ws, kind, 'x', { kind: 'other' })).toBe(false);
    }
    expect(Object.keys((JSON.parse(await fs.readFile(file, 'utf8')) as { approved: object }).approved).sort()).toEqual(AUTO_RUN_KINDS.map((kind) => `ws1:${kind}:x`).sort());
  });

  it('reads a file that is not JSON as no approvals', async () => {
    const file = await tempFile();
    await fs.writeFile(file, '{ not json');
    const store = new AutoRunApprovals(file);
    expect(await store.isApproved(ws, 'mcp-server', 's1', spec)).toBe(false);
    await store.approve(ws, 'mcp-server', 's1', spec);
    expect(await store.isApproved(ws, 'mcp-server', 's1', spec)).toBe(true);
  });

  it('keeps approvals in memory without a file', async () => {
    const store = new AutoRunApprovals(null, false);
    expect(store.enabled).toBe(false);
    await store.approve(ws, 'mock-server', 'm1', { port: 1 });
    expect(await store.isApproved(ws, 'mock-server', 'm1', { port: 1 })).toBe(true);
    await store.forget(ws, 'mock-server', 'm1');
    expect(await store.isApproved(ws, 'mock-server', 'm1', { port: 1 })).toBe(false);
  });
});
