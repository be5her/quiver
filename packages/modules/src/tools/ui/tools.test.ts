import { describe, expect, it } from 'vitest';
import { TOOLS, changedOptions, readToolLink } from './tools';

const tool = (id: string) => TOOLS.find((t) => t.id === id)!;

describe('readToolLink', () => {
  it('reads options as the controls hold them, and back', () => {
    const read = readToolLink(tool('json-format'), { input: '{}', options: { indent: '4', sortKeys: 'true' } });
    expect(read).toEqual({ values: { indent: '4', sortKeys: true } });
    expect(changedOptions(tool('json-format'), { indent: '4', sortKeys: false })).toEqual({ indent: '4' });
    expect(readToolLink(tool('uuid'), { options: { count: '3' } })).toEqual({ values: { count: 3 } });
    expect(readToolLink(tool('dns'), { input: 'example.com', options: { server: '1.1.1.1' } })).toEqual({ values: { server: '1.1.1.1' } });
  });

  it.each([
    ['jwt', { input: 'eyJ' }, 'token'],
    ['uuid', { input: 'x' }, 'takes no input'],
    ['random', { options: { seed: 'x' } }, 'no option seed'],
    ['json-format', { options: { indent: '3' } }, 'cannot be 3'],
    ['uuid', { options: { count: '-1' } }, 'cannot be -1'],
    ['dns', { options: { ports: '1' } }, 'no option ports'],
  ])('refuses %s with %j', (id, link, why) => {
    expect((readToolLink(tool(id), link) as { problem?: string }).problem).toContain(why);
  });
});
