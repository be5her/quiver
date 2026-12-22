import { describe, expect, it } from 'vitest';
import { isSafeExternalUrl, isSignInUrl, safeExternalUrl, urlScheme } from './external-url';

describe('isSafeExternalUrl', () => {
  it('allows web pages and mail', () => {
    for (const url of ['https://github.com/be5her/quiver/pull/1', 'http://localhost:3000/x?y=1', 'HTTPS://EXAMPLE.COM', 'mailto:someone@example.com']) {
      expect(isSafeExternalUrl(url)).toBe(true);
    }
  });

  it('refuses schemes that open local programs or files', () => {
    for (const url of [
      'file:///C:/Windows/System32/calc.exe',
      'ms-settings:privacy',
      'smb://host/share/run.exe',
      'vscode://file/c:/x',
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'search-ms:query=x',
    ]) {
      expect(isSafeExternalUrl(url)).toBe(false);
    }
  });

  it('refuses what is not an absolute URL', () => {
    for (const url of ['', 'github.com', '/relative/path', String.raw`C:\Windows\notepad.exe`, String.raw`\\host\share\run.exe`]) {
      expect(isSafeExternalUrl(url)).toBe(false);
    }
  });

  it('gives back the link as the parser read it, which is what the system gets', () => {
    // Spaces and control characters around the link and tabs or line breaks inside it pass the check; the system's
    // handler must not see the raw text.
    expect(safeExternalUrl(' \thttps://example.com/a b')).toBe('https://example.com/a%20b');
    expect(safeExternalUrl('ht\ntps://example.com')).toBe('https://example.com/');
    expect(safeExternalUrl('mailto:someone@example.com')).toBe('mailto:someone@example.com');
    expect(safeExternalUrl('fi\tle:///C:/x.exe')).toBeNull();
  });

  it('names the scheme of a refused link without the rest of it', () => {
    expect(urlScheme('VSCODE://file/x?token=secret')).toBe('vscode:');
    expect(urlScheme('  ms-settings:privacy')).toBe('ms-settings:');
    expect(urlScheme('/relative/path')).toBeNull();
  });
});

describe('isSignInUrl', () => {
  it('allows https anywhere and http only on this machine', () => {
    for (const url of ['https://accounts.google.com/o/oauth2', 'https://10.0.0.5:8443/login', 'http://127.0.0.1:3000/cb', 'http://localhost/', 'http://LOCALHOST:8080/', 'http://[::1]:9000/x']) {
      expect(isSignInUrl(url)).toBe(true);
    }
  });

  it('refuses http on the network, look-alike hosts and every other scheme', () => {
    for (const url of [
      'http://grafana.example.com/login',
      'http://10.0.0.5/',
      'http://127.0.0.1.evil.example/',
      'http://localhost.evil.example/',
      'http://127.0.0.2/',
      'about:blank',
      'file:///C:/Windows/win.ini',
      'data:text/html,<p>x',
      'javascript:alert(1)',
      'quiver://x',
      'not a url',
    ]) {
      expect(isSignInUrl(url)).toBe(false);
    }
  });
});
