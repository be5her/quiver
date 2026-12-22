import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClipboardApi } from '@quiver/core';
import { Host } from '../../../src/main/host';
import { buildMcpServer } from './index';

// tools.random.string as an agent calls it: with output clipboard the value reaches the user's clipboard and nothing else.

describe('tools_random_string', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quiver-random-'));
  const copied: string[] = [];
  const events: { event: string; payload: unknown }[] = [];
  let logged: unknown[] = [];
  let fail = false;
  const clipboard: ClipboardApi = {
    writeText: async (text) => {
      copied.push(text);
      if (fail) throw new Error(`cannot write ${text}`);
    },
  };
  const secrets = { available: false, encrypt: (s: string) => s, decrypt: (s: string) => s };
  const make = (withClipboard: boolean) =>
    new Host({ userDataDir: dir, version: 'test', secrets, broadcast: (m) => void events.push(m), serve: false, autoRun: false, ...(withClipboard ? { clipboard } : {}) });
  const host = make(true);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  beforeEach(() => {
    copied.length = events.length = 0;
    logged = [];
    fail = false;
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args));
  });
  afterEach(() => vi.restoreAllMocks());

  async function call(args: Record<string, unknown>, on = host): Promise<{ ok: boolean; raw: string; answer: Record<string, unknown> }> {
    const calls: unknown[] = [];
    const server = buildMcpServer(
      { registry: on.registry, host: on.api, port: 0, version: 'test', resolveWorkspace: async () => undefined, onCall: (entry) => void calls.push(entry) },
      undefined,
      { agent: { name: 'claude-code', version: '2.1.0', userAgent: null } },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientTransport);
    try {
      const result = await client.callTool({ name: 'tools_random_string', arguments: args });
      events.push({ event: 'activity', payload: calls });
      return { ok: !result.isError, raw: JSON.stringify(result), answer: JSON.parse((result.content as { text: string }[])[0].text) as Record<string, unknown> };
    } finally {
      await client.close();
      await server.close();
    }
  }

  it('returns the value by default', async () => {
    const { ok, answer } = await call({ length: 20, count: 2 });
    expect(ok).toBe(true);
    expect(answer.values).toHaveLength(2);
    expect(answer).toMatchObject({ text: (answer.values as string[]).join('\n'), length: 20, count: 2, characterTypes: ['lowercase', 'uppercase', 'digits'], alphabetSize: 62, strengthBits: 119 });
    expect(copied).toEqual([]);
  });

  it('with output clipboard gives back facts only: not the value, nor anything that depends on it', async () => {
    const first = await call({ output: 'clipboard', symbols: true });
    const second = await call({ output: 'clipboard', symbols: true });
    expect(copied).toHaveLength(2);
    expect(copied[0]).toMatch(/^[!-~]{32}$/);
    expect(copied[0]).not.toBe(copied[1]);
    // Two different values, one and the same answer to the letter: so it says nothing about either.
    expect(first.raw).toBe(second.raw);
    expect(first.answer).toEqual({ copied: true, length: 32, count: 1, characterTypes: ['lowercase', 'uppercase', 'digits', 'symbols'], alphabetSize: 90, seeded: false, strengthBits: 207.7 });
    // The events and the activity entry carry times, so they are searched rather than compared.
    for (const value of copied) for (const text of [JSON.stringify(events), JSON.stringify(logged)]) expect(text).not.toContain(JSON.stringify(value).slice(1, -1));
    expect(events.filter((e) => e.event === 'tools.random.copied').map((e) => e.payload)).toEqual([
      { agent: 'claude-code', count: 1 },
      { agent: 'claude-code', count: 1 },
    ]);
  });

  it('keeps the value out of the error when the clipboard cannot be written', async () => {
    fail = true;
    const { ok, raw } = await call({ output: 'clipboard' });
    expect(ok).toBe(false);
    expect(raw).toContain('could not be put in the clipboard');
    for (const text of [raw, JSON.stringify(events), JSON.stringify(logged)]) expect(text).not.toContain(copied[0]);
    expect(events.some((e) => e.event === 'tools.random.copied')).toBe(false);
  });

  it('refuses a seed, or options with one possible value, with output clipboard', async () => {
    const seeded = await call({ output: 'clipboard', seed: 'known' });
    expect([seeded.ok, seeded.answer.code]).toEqual([false, 'INVALID_INPUT']);
    expect(seeded.answer.message).toContain('A seed cannot be used with output clipboard');
    const fixed = await call({ output: 'clipboard', lowercase: false, uppercase: false, digits: false, extra: 'x' });
    expect([fixed.ok, fixed.answer.code]).toEqual([false, 'INVALID_INPUT']);
    expect(copied).toEqual([]);
  });

  it('refuses them before an ask rule would ask the user', async () => {
    const asked = vi.spyOn(host.approvals, 'request').mockResolvedValue({ approved: false, reason: 'denied' });
    vi.spyOn(host.config, 'get').mockReturnValue({ ...host.config.get(), mcp: { ...host.config.get().mcp, permissions: { mode: 'read-only', rules: [{ match: 'tools.random.string', action: 'ask' }] } } });
    expect((await call({ output: 'clipboard', seed: 'known' })).answer.code).toBe('INVALID_INPUT');
    expect(asked).not.toHaveBeenCalled();
    expect((await call({ output: 'clipboard' })).answer.code).toBe('MUTATION_BLOCKED');
    expect(asked).toHaveBeenCalledOnce();
    expect(copied).toEqual([]);
  });

  it('fails without a clipboard instead of returning the value', async () => {
    const { ok, answer } = await call({ output: 'clipboard' }, make(false));
    expect([ok, answer.code]).toEqual([false, 'NOT_SUPPORTED']);
    expect(Object.keys(answer).sort()).toEqual(['code', 'message']);
  });

  it('lets the user put a seeded value in the clipboard, with no notice about an agent', async () => {
    const out = await host.invoke('tools.random.string', { output: 'clipboard', seed: 'quiver' }, { caller: 'cli' });
    expect(out).toMatchObject({ ok: true, result: { copied: true, seeded: true, strengthBits: null } });
    expect(copied).toEqual(['BEhWTej0esraD1JOLCKwYJDDhN9lBKuT']);
    expect(events).toEqual([]);
  });
});
