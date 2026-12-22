import { describe, expect, it } from 'vitest';
import { buildVariableMap, findUnresolved, findVariableSpans, isDynamicVariable, resolveDeep, resolveTemplate, setVariableValue, defineVariableIn, variableSaveTouchesSecrets, DEFINABLE_VARIABLE_NAME, usesVariables, secretNamesIn } from './variables';

const vars = buildVariableMap([
  [
    { id: '1', key: 'host', value: 'global.example', enabled: true },
    { id: '2', key: 'token', value: 'global-token', enabled: true },
  ],
  [
    { id: '3', key: 'host', value: 'env.example', enabled: true },
    { id: '4', key: 'disabled', value: 'nope', enabled: false },
  ],
]);

describe('variables', () => {
  it('later layers override earlier ones and disabled entries are skipped', () => {
    expect(vars).toEqual({ host: 'env.example', token: 'global-token' });
  });

  it('resolves placeholders with optional whitespace', () => {
    expect(resolveTemplate('https://{{host}}/x?t={{ token }}', vars)).toBe('https://env.example/x?t=global-token');
  });

  it('leaves unknown placeholders intact and reports them', () => {
    expect(resolveTemplate('{{missing}}', vars)).toBe('{{missing}}');
    expect(findUnresolved('{{missing}} {{host}} {{$uuid}}', vars)).toEqual(['missing']);
  });

  it('supports dynamic values', () => {
    expect(resolveTemplate('{{$uuid}}', {})).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number(resolveTemplate('{{$timestamp}}', {}))).toBeGreaterThan(1_600_000_000);
  });

  it('resolves nested structures', () => {
    const out = resolveDeep({ a: '{{host}}', b: [{ c: '{{token}}' }], d: 3 }, vars);
    expect(out).toEqual({ a: 'env.example', b: [{ c: 'global-token' }], d: 3 });
  });
});

describe('findVariableSpans', () => {
  it('finds every placeholder with its offsets and trimmed name', () => {
    const text = 'https://{{host}}/v1/{{ id }}?t={{$uuid}}';
    const spans = findVariableSpans(text);
    expect(spans.map((s) => s.name)).toEqual(['host', 'id', '$uuid']);
    expect(spans.map((s) => text.slice(s.from, s.to))).toEqual(['{{host}}', '{{ id }}', '{{$uuid}}']);
  });

  it('ignores text that is not a placeholder', () => {
    expect(findVariableSpans('')).toEqual([]);
    expect(findVariableSpans('no vars')).toEqual([]);
    expect(findVariableSpans('{{}} {{1abc}} {{ spaced name }} {single}')).toEqual([]);
  });

  it('knows the built-in dynamic variables', () => {
    expect(isDynamicVariable('$uuid')).toBe(true);
    expect(isDynamicVariable('uuid')).toBe(false);
  });
});

describe('setVariableValue', () => {
  const row = (id: string, key: string, value: string, enabled = true) => ({ id, key, value, enabled });

  it('changes the row that resolution picks: the last enabled one with the key', () => {
    const layer = [row('a', 'host', 'one'), row('b', ' host ', 'two'), row('c', 'host', 'three', false), row('d', 'other', 'x')];
    const next = setVariableValue(layer, 'host', 'new');
    expect(next?.map((v) => v.value)).toEqual(['one', 'new', 'three', 'x']);
    expect(buildVariableMap([next!]).host).toBe('new');
    expect(layer[1].value).toBe('two');
  });

  it('returns null when no enabled row has the key', () => {
    expect(setVariableValue([row('a', 'host', 'one', false)], 'host', 'new')).toBeNull();
    expect(setVariableValue([], 'host', 'new')).toBeNull();
  });
});

describe('defineVariableIn', () => {
  const row = (id: string, key: string, value: string, enabled = true) => ({ id, key, value, enabled });

  it('appends an enabled row when the name is not defined, keeping disabled rows', () => {
    const layer = [row('a', 'host', 'one', false)];
    const next = defineVariableIn(layer, 'host', 'two', 'new-id', true);
    expect(next).toEqual([row('a', 'host', 'one', false), { id: 'new-id', key: 'host', value: 'two', enabled: true, secret: true }]);
    expect(buildVariableMap([next]).host).toBe('two');
  });

  it('updates the row resolution picks when the name is defined', () => {
    const next = defineVariableIn([row('a', 'host', 'one'), row('b', 'host', 'two')], 'host', 'new', 'unused');
    expect(next.map((v) => v.value)).toEqual(['one', 'new']);
    expect(next).toHaveLength(2);
    expect(defineVariableIn(next, 'host', 'x', 'unused', true)[1].secret).toBe(true);
  });

  it('never turns an existing secret into a plain value', () => {
    const layer = [{ ...row('a', 'token', ''), secret: true }];
    expect(defineVariableIn(layer, 'token', 'new', 'unused', false)[0]).toEqual({ id: 'a', key: 'token', value: 'new', enabled: true, secret: true });
    expect(defineVariableIn(layer, 'token', 'new', 'unused')[0].secret).toBe(true);
  });

  it('accepts ordinary names and refuses built-in and malformed ones', () => {
    expect(DEFINABLE_VARIABLE_NAME.test('partnerName')).toBe(true);
    expect(DEFINABLE_VARIABLE_NAME.test('api.v2-key')).toBe(true);
    expect(DEFINABLE_VARIABLE_NAME.test('$uuid')).toBe(false);
    expect(DEFINABLE_VARIABLE_NAME.test('9lives')).toBe(false);
  });
});

describe('variableSaveTouchesSecrets', () => {
  const M = '••••••••';
  const stored = [
    { id: 's', key: 'token', value: '', enabled: true, secret: true },
    { id: 'p', key: 'host', value: 'a.example', enabled: true },
  ];
  const ciphers = new Set(['s']);
  const kept = { id: 's', key: 'token', value: M, enabled: true, secret: true };
  const host = { id: 'p', key: 'host', value: 'b.example', enabled: true };

  it('is false when the environment has no stored secret', () => {
    expect(variableSaveTouchesSecrets(stored, new Set(), [host], M)).toBe(false);
  });

  it('is false when every stored secret is carried through untouched', () => {
    expect(variableSaveTouchesSecrets(stored, ciphers, [kept, host, { id: 'n', key: 'new', value: 'x', enabled: true, secret: true }], M)).toBe(false);
    expect(variableSaveTouchesSecrets(stored, ciphers, [{ ...kept, enabled: false }, host], M)).toBe(false);
  });

  it('is true when a stored secret is dropped', () => {
    expect(variableSaveTouchesSecrets(stored, ciphers, [host], M)).toBe(true);
  });

  it('is true when a stored secret is overwritten', () => {
    expect(variableSaveTouchesSecrets(stored, ciphers, [{ ...kept, value: 'new-token' }], M)).toBe(true);
  });

  it('is true when a stored secret is made plain', () => {
    expect(variableSaveTouchesSecrets(stored, ciphers, [{ ...kept, secret: false }], M)).toBe(true);
  });

  it('is true when its id is given another key', () => {
    expect(variableSaveTouchesSecrets(stored, ciphers, [{ ...kept, key: 'other' }], M)).toBe(true);
  });

  it('is true when a disabled stored secret is enabled', () => {
    expect(variableSaveTouchesSecrets([{ ...stored[0], enabled: false }], ciphers, [kept], M)).toBe(true);
  });

  it('is true when its id is used twice', () => {
    expect(variableSaveTouchesSecrets(stored, ciphers, [kept, { ...kept, key: 'token' }], M)).toBe(true);
  });

  it('is true when a cipher has no stored row to compare with', () => {
    expect(variableSaveTouchesSecrets([], ciphers, [kept], M)).toBe(true);
  });
});

describe('usesVariables', () => {
  it('collects the names referenced in every string of a value, not in its keys', () => {
    expect([...usesVariables({ host: '{{host}}', list: ['{{ a }}', 3, null, { deep: 'x {{b}} {{a}}' }], '{{key}}': 'plain' })].sort()).toEqual(['a', 'b', 'host']);
    expect(usesVariables('no vars').size).toBe(0);
    expect([...usesVariables('{{$uuid}}')]).toEqual(['$uuid']);
  });
});

describe('secretNamesIn', () => {
  const row = (id: string, key: string, value: string, extra: { enabled?: boolean; secret?: boolean } = {}) => ({ id, key, value, enabled: extra.enabled ?? true, ...(extra.secret ? { secret: true } : {}) });

  it('names the variables whose winning row is a secret with a value', () => {
    const globals = [row('g1', 'token', 'g', { secret: true }), row('g2', 'shadowed', 's', { secret: true }), row('g3', 'plainGlobal', 'p')];
    const env = [
      row('e1', 'shadowed', 'now plain'),
      row('e2', 'apiKey', 'k', { secret: true }),
      row('e3', 'empty', '', { secret: true }),
      row('e4', 'off', 'x', { secret: true, enabled: false }),
      row('e5', ' padded ', 'v', { secret: true }),
      row('e6', 'twice', 'v', { secret: true }),
      row('e7', 'twice', 'plain later'),
      row('e8', 'plainGlobal', 'hidden', { secret: true }),
    ];
    expect([...secretNamesIn([globals, env])].sort()).toEqual(['apiKey', 'padded', 'plainGlobal', 'token']);
    expect(secretNamesIn([]).size).toBe(0);
  });
});
