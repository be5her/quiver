import { describe, expect, it } from 'vitest';
import { autoRunKey, canonicalJson, mockAutoRunSpec, parseAutoRunFile, runnerScriptSpec, withStableDynamics } from './auto-run';
import { MockServerSchema } from './models/mock';
import { RunnerScriptSchema } from './models/runner';
import { resolveDeep } from './variables';

describe('canonicalJson', () => {
  it('sorts keys at every level and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'x' } })).toBe('{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });

  it('keeps an own __proto__ key, so specs that differ only there differ', () => {
    const withProto = JSON.parse('{"env":{"__proto__":"x","A":"1"}}') as unknown;
    expect(canonicalJson(withProto)).toBe('{"env":{"A":"1","__proto__":"x"}}');
    expect(canonicalJson(withProto)).not.toBe(canonicalJson({ env: { A: '1' } }));
  });

  it('leaves undefined members out', () => {
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
    expect(canonicalJson(undefined)).toBe('null');
  });
});

describe('withStableDynamics', () => {
  it('keeps dynamic variables as placeholders, so a spec is the same on every resolution', () => {
    const vars = withStableDynamics({ host: 'db.local' });
    const one = resolveDeep({ url: 'ws://{{host}}/?id={{$uuid}}&t={{$timestamp}}' }, vars);
    const two = resolveDeep({ url: 'ws://{{host}}/?id={{$uuid}}&t={{$timestamp}}' }, vars);
    expect(one.url).toBe('ws://db.local/?id={{$uuid}}&t={{$timestamp}}');
    expect(canonicalJson(one)).toBe(canonicalJson(two));
  });

  it('leaves the given variables as they are', () => {
    expect(withStableDynamics({ a: '1' }).a).toBe('1');
  });
});

describe('mockAutoRunSpec', () => {
  const server = MockServerSchema.parse({
    id: 's1',
    name: 'hooks',
    port: 4010,
    autoStart: true,
    routes: [{ id: 'r1', path: '/users/:id', body: '{"id":"{{params.id}}"}', description: 'one user' }],
    createdAt: 'x',
    updatedAt: 'x',
  });

  it('changes with what the server listens on and answers', () => {
    const base = canonicalJson(mockAutoRunSpec(server));
    expect(canonicalJson(mockAutoRunSpec({ ...server, host: '0.0.0.0' }))).not.toBe(base);
    expect(canonicalJson(mockAutoRunSpec({ ...server, fallback: { type: 'forward', url: 'http://upstream.example' } }))).not.toBe(base);
    expect(canonicalJson(mockAutoRunSpec({ ...server, routes: [{ ...server.routes[0], body: 'other' }] }))).not.toBe(base);
  });

  it('ignores the name, the log size and route descriptions', () => {
    const base = canonicalJson(mockAutoRunSpec(server));
    expect(canonicalJson(mockAutoRunSpec({ ...server, name: 'renamed', logLimit: 50, routes: [{ ...server.routes[0], description: 'changed' }] }))).toBe(base);
  });
});

describe('the approvals file', () => {
  it('keys an item by workspace, kind and id', () => {
    expect(autoRunKey('abc123', 'mcp-server', 'x:y')).toBe('abc123:mcp-server:x:y');
  });

  it('keeps only well-formed hashes and reads anything else as empty', () => {
    const hash = 'a'.repeat(64);
    const key = autoRunKey('ws1', 'mcp-server', 's1');
    expect(parseAutoRunFile({ approved: { [key]: hash, [autoRunKey('ws1', 'mock-server', 'm1')]: 'node server.js', [autoRunKey('ws1', 'db-tunnel', 'c1')]: 1 } })).toEqual({ version: 1, approved: { [key]: hash } });
    expect(parseAutoRunFile(null)).toEqual({ version: 1, approved: {} });
  });

  it('never trusts a key autoRunKey could not have made, such as __proto__', () => {
    const hash = 'a'.repeat(64);
    const parsed = parseAutoRunFile(JSON.parse(`{"approved":{"__proto__":"${hash}","constructor":"${hash}","k":"${hash}","ws1:other:x":"${hash}","ws1:mcp-server:":"${hash}"}}`));
    expect(Object.keys(parsed.approved)).toEqual([]);
    expect(Object.getPrototypeOf(parsed.approved)).toBeNull();
    expect(parsed.approved['constructor']).toBeUndefined();
    expect(parsed.approved[autoRunKey('ws1', 'mcp-server', '__proto__')]).toBeUndefined();
    const item = autoRunKey('ws1', 'mcp-server', '__proto__');
    const kept = parseAutoRunFile(JSON.parse(JSON.stringify({ approved: { [item]: hash } })));
    expect(kept.approved[item]).toBe(hash);
    expect(JSON.parse(JSON.stringify(kept))).toEqual({ version: 1, approved: { [item]: hash } });
    expect(parseAutoRunFile('nope')).toEqual({ version: 1, approved: {} });
  });
});

describe('runnerScriptSpec', () => {
  const script = RunnerScriptSchema.parse({ id: 's', name: 'a', language: 'custom', interpreter: ['bash'], code: 'echo 1' });

  it('is the same for another name or id, and another for anything that changes what runs', () => {
    const spec = canonicalJson(runnerScriptSpec(script));
    expect(canonicalJson(runnerScriptSpec({ ...script, id: 't', name: 'b' }))).toBe(spec);
    for (const change of [{ language: 'python' as const }, { code: 'echo 2' }, { interpreter: ['sh'] }, { args: ['x'] }, { cwd: 'a' }, { envProfile: 'prod' }, { extension: 'sh' }]) {
      expect(canonicalJson(runnerScriptSpec({ ...script, ...change }))).not.toBe(spec);
    }
  });
});
