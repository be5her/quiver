import { describe, expect, it } from 'vitest';
import { originOf } from './origin';

describe('originOf', () => {
  it('is the scheme, host and port, lower-cased, without path, query or credentials', () => {
    expect(originOf('HTTPS://API.Example.com:8443/v1/users?q=1#x')).toBe('https://api.example.com:8443');
    expect(originOf('http://user:pass@localhost:3000/')).toBe('http://localhost:3000');
    expect(originOf('  https://example.com  ')).toBe('https://example.com');
  });

  it('leaves default ports out, given or not', () => {
    expect(originOf('https://example.com:443/')).toBe('https://example.com');
    expect(originOf('http://example.com:80')).toBe('http://example.com');
    expect(originOf('https://example.com:80')).toBe('https://example.com:80');
  });

  it('puts WebSocket URLs under the HTTP origin of the same server', () => {
    expect(originOf('wss://example.com/socket')).toBe('https://example.com');
    expect(originOf('wss://example.com:443')).toBe('https://example.com');
    expect(originOf('ws://example.com:80')).toBe('http://example.com');
    expect(originOf('ws://example.com:443')).toBe('http://example.com:443');
    expect(originOf('ws://127.0.0.1:9000/x')).toBe(originOf('http://127.0.0.1:9000'));
  });

  it('keeps IPv6 hosts in brackets', () => {
    expect(originOf('http://[::1]:8080/')).toBe('http://[::1]:8080');
  });

  it('is null for anything that is not an http(s) or ws(s) URL', () => {
    expect(originOf('')).toBeNull();
    expect(originOf('not a url')).toBeNull();
    expect(originOf('/relative/path')).toBeNull();
    expect(originOf('file:///etc/passwd')).toBeNull();
    expect(originOf('mailto:a@b.c')).toBeNull();
    expect(originOf('ftp://example.com')).toBeNull();
    expect(originOf('{{baseUrl}}/users')).toBeNull();
  });
});
