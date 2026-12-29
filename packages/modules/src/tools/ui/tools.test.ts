import { describe, expect, it } from 'vitest';
import { DEFAULT_DNS_TYPES, readLinkValues, writeLinkValues } from '@quiver/core';
import { SCAN_PORTS_TEXT, TOOLS, changedForm, changedOptions, readToolLink } from './tools';

const tool = (id: string) => TOOLS.find((t) => t.id === id)!;

describe('readToolLink', () => {
  it('reads options as the controls hold them, and back', () => {
    const read = readToolLink(tool('json-format'), { input: '{}', options: { indent: '4', sortKeys: 'true' } });
    expect(read).toEqual({ values: { indent: '4', sortKeys: true } });
    expect(changedOptions(tool('json-format'), { indent: '4', sortKeys: false })).toEqual({ indent: '4' });
    expect(readToolLink(tool('uuid'), { options: { count: '3' } })).toEqual({ values: { count: 3 } });
    expect(readToolLink(tool('dns'), { input: 'example.com', options: { server: '1.1.1.1' } })).toEqual({ values: { server: '1.1.1.1' } });
  });

  it('keeps a form that was left empty, which is not how it opens', () => {
    const ports = readLinkValues(writeLinkValues(changedForm({ ports: ' ' })) ?? '')!;
    expect(readToolLink(tool('netscan'), { input: '192.168.1.0/24', options: ports })).toEqual({ values: { ports: '' } });
    expect(readToolLink(tool('dns'), { options: { types: '' } })).toEqual({ values: { types: '' } });
    expect(changedForm({ server: '', types: DEFAULT_DNS_TYPES.join(','), ports: SCAN_PORTS_TEXT })).toEqual({});
    // Written otherwise, it is still what the tool starts with, or the same choice.
    expect(changedForm({ types: [...DEFAULT_DNS_TYPES].reverse().join(','), ports: SCAN_PORTS_TEXT.replaceAll(' ', '') })).toEqual({});
    expect(changedForm({ types: 'AAAA,A' })).toEqual({ types: 'A,AAAA' });
  });

  it.each([
    ['jwt', { input: 'eyJ' }, 'token'],
    ['uuid', { input: 'x' }, 'takes no input'],
    ['random', { options: { seed: 'x' } }, 'no option seed'],
    ['json-format', { options: { indent: '3' } }, 'cannot be 3'],
    ['uuid', { options: { count: '-1' } }, 'cannot be -1'],
    ['dns', { options: { ports: '1' } }, 'no option ports'],
    ['dns', { options: { types: 'MX,BOGUS' } }, 'type BOGUS'],
    ['dns', { options: { server: 'dns.example.com' } }, 'must be an IP address'],
    ['netscan', { options: { ports: '22, x' } }, 'not a TCP port'],
    ['netscan', { input: '8.8.8.8/30' }, 'private'],
    ['uuid', { options: { count: '101' } }, 'cannot be 101'],
    ['qr', { input: 'x', options: { margin: '999999' } }, 'cannot be 999999'],
  ])('refuses %s with %j', (id, link, why) => {
    expect((readToolLink(tool(id), link) as { problem?: string }).problem).toContain(why);
  });
});
