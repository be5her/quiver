import { newQuickRequest } from '@quiver/core';
import { describe, expect, it } from 'vitest';
import { unsavedRequestLink } from './request-link';

const row = (key: string, value: string, enabled = true) => ({ id: key, key, value, enabled });

describe('unsavedRequestLink', () => {
  it('writes the address with the parameters that are on, before its fragment', () => {
    expect(unsavedRequestLink(newQuickRequest({ url: ' https://example.com/a?x=1#top ', params: [row('q', 'a b&c'), row('off', '1', false)] }))).toEqual({ url: 'https://example.com/a?x=1&q=a%20b%26c#top', method: undefined });
    expect(unsavedRequestLink(newQuickRequest({ url: 'https://example.com', method: 'HEAD', params: [row('q', '1')], headers: [row('X-Off', '1', false)] }))).toEqual({ url: 'https://example.com?q=1', method: 'HEAD' });
  });

  it('says why there is no link for what would be lost or does not read', () => {
    const cannot = (partial: Parameters<typeof newQuickRequest>[0]) => (unsavedRequestLink(newQuickRequest({ url: 'https://example.com', ...partial })) as { cannot?: string }).cannot;
    expect(cannot({ url: '' })).toContain('no address');
    expect(cannot({ method: 'DELETE' })).toContain('Save this DELETE request');
    expect(cannot({ headers: [row('X-A', '1')], auth: { type: 'bearer', token: 't' } })).toContain('headers and authentication would be lost');
    expect(cannot({ body: { type: 'json', content: '{}' } as never })).toContain('body');
    expect(cannot({ options: { insecure: true }, checks: [{}] as never, capture: [{}] as never, description: 'why' })).toContain('settings and captures and checks and notes would be lost');
    expect(cannot({ options: { followRedirects: true }, checks: [], capture: [], description: ' ' })).toBeUndefined();
    expect(cannot({ params: [row('user', '{{user}}')] })).toContain('{{variables}}');
    expect(cannot({ params: [row('user', '{{user}}', false)] })).toBeUndefined();
  });
});
