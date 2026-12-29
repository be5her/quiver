import { LINK_METHODS, type ApiRequest } from '@quiver/core';
import type { LinkView } from '@quiver/ui';

const SEND_NOTHING = 'a link only carries a GET or HEAD request, which reads';

/**
 * The link of a request that is saved nowhere: its method and address, with the parameters in it. What a link has no
 * place for makes it no link at all, rather than one that opens something else.
 */
export function unsavedRequestLink(request: ApiRequest): LinkView {
  const url = request.url.trim();
  if (!url) return { cannot: 'the request has no address yet' };
  if (!LINK_METHODS.some((method) => method === request.method)) return { cannot: `${SEND_NOTHING}. Save this ${request.method} request to link to it` };
  const lost = [
    request.headers.some((h) => h.enabled && h.key.trim()) ? 'headers' : '',
    request.body.type !== 'none' ? 'body' : '',
    request.auth.type !== 'none' && !(request.auth.type === 'inherit' && !request.collectionId) ? 'authentication' : '',
  ].filter(Boolean);
  if (lost.length) return { cannot: `the ${lost.join(' and ')} would be lost. Save the request to link to it` };
  const query = request.params.filter((p) => p.enabled && p.key.trim()).map((p) => `${encodeURIComponent(p.key.trim())}=${encodeURIComponent(p.value)}`);
  const [address, ...hash] = url.split('#');
  const joint = !query.length || /[?&]$/.test(address) ? '' : address.includes('?') ? '&' : '?';
  return { url: [address + joint + query.join('&'), ...hash].join('#'), method: request.method === 'GET' ? undefined : request.method };
}
