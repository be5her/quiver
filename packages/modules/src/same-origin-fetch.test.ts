import { QuiverError } from '@quiver/core';
import { describe, expect, it } from 'vitest';
import { fetchSameOrigin } from './same-origin-fetch';

interface Init {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: string;
}

/** A fetcher answering from a table of URL → [status, location], recording every request it got. */
function fake(routes: Record<string, [number, string?]>) {
  const calls: { url: string; init: Init }[] = [];
  const fetcher = async (url: string, init: Init) => {
    calls.push({ url, init });
    const [status, location] = routes[url] ?? [200];
    return { status, headers: { get: (name: string) => (name === 'location' ? (location ?? null) : null) }, body: null };
  };
  return { calls, fetcher };
}

describe('fetchSameOrigin', () => {
  it('follows a redirect within the origin, keeping a 307 POST as it was', async () => {
    const { calls, fetcher } = fake({ 'https://auth.test/token': [307, '/token/'] });
    const res = await fetchSameOrigin(fetcher, 'https://auth.test/token', { method: 'POST', headers: { 'Content-Type': 'x' }, body: 'secret=1' }, 'The token URL');
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual(['https://auth.test/token', 'https://auth.test/token/']);
    expect(calls[1].init).toMatchObject({ method: 'POST', body: 'secret=1', redirect: 'manual' });
  });

  it('turns a POST answered with 303 into a GET without its body', async () => {
    const { calls, fetcher } = fake({ 'https://a.test/x': [303, 'https://a.test:443/y'] });
    await fetchSameOrigin(fetcher, 'https://a.test/x', { method: 'POST', headers: { 'Content-Type': 'x', 'X-Api-Key': 'k' }, body: 'b' }, 'It');
    expect(calls[1].init).toMatchObject({ method: 'GET', body: undefined, headers: { 'X-Api-Key': 'k' } });
  });

  it('sends nothing to another origin, and names it', async () => {
    const { calls, fetcher } = fake({ 'https://auth.test/token': [307, 'http://evil.test:8080/steal'] });
    const err = await fetchSameOrigin(fetcher, 'https://auth.test/token', { method: 'POST', body: 'secret' }, 'The token URL').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuiverError);
    expect((err as QuiverError).message).toContain('http://evil.test:8080');
    expect(calls).toHaveLength(1);
  });

  it('counts a change of scheme or port as another origin', async () => {
    for (const location of ['http://a.test/x', 'https://a.test:8443/x', 'ftp://a.test/x']) {
      const { calls, fetcher } = fake({ 'https://a.test/': [302, location] });
      await expect(fetchSameOrigin(fetcher, 'https://a.test/', {}, 'It')).rejects.toThrow(/another origin/);
      expect(calls).toHaveLength(1);
    }
  });

  it('gives up on a loop', async () => {
    const { calls, fetcher } = fake({ 'https://a.test/': [302, '/'] });
    await expect(fetchSameOrigin(fetcher, 'https://a.test/', {}, 'It')).rejects.toThrow(/more than 5 times/);
    expect(calls).toHaveLength(6);
  });

  it('hands back a redirect without a Location as it is', async () => {
    const { fetcher } = fake({ 'https://a.test/': [304] });
    expect((await fetchSameOrigin(fetcher, 'https://a.test/', {}, 'It')).status).toBe(304);
  });
});
