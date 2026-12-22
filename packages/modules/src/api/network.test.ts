import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuiverError, defaultNetworkConfig, type ClientCertificate, type HostApi, type NetworkConfig, type WorkspaceApi } from '@quiver/core';
import { PROXY_PASSWORD_UNREADABLE, certificateErrorsForAgent, certificateReadMessage, dispatcherFor, resolveNetwork } from './network';

afterEach(() => vi.restoreAllMocks());

/** A host whose keychain refuses what it did not encrypt, as the app's does, with `approved` certificate ids. */
function fakeHost(network: Partial<NetworkConfig>, approved: string[] = []) {
  const calls = { has: [] as string[], isApproved: [] as string[] };
  const host = {
    config: { get: () => ({ network: { ...defaultNetworkConfig(), ...network } }) },
    secrets: {
      available: true,
      encrypt: (v: string) => `enc:${v}`,
      decrypt: (cipher: string) => {
        if (cipher.startsWith('enc:')) return cipher.slice(4);
        throw new QuiverError('SECRET_UNAVAILABLE', 'not encrypted here', { reason: 'not-encrypted-here' });
      },
    },
    autoRun: {
      enabled: true,
      has: async (_ws: unknown, _kind: string, id: string) => (calls.has.push(id), approved.includes(id)),
      isApproved: async (_ws: unknown, _kind: string, id: string) => (calls.isApproved.push(id), false),
    },
  } as unknown as HostApi;
  return { host, calls };
}

function fakeWorkspace(dir: string, certificates: Partial<ClientCertificate>[]): WorkspaceApi {
  const full = certificates.map((c) => ({ certPath: '', keyPath: '', pfxPath: '', caPath: '', passphraseCipher: '', ...c }));
  return { id: 'ws1', path: dir, store: { readLocal: async () => full } } as unknown as WorkspaceApi;
}

describe('certificateErrorsForAgent', () => {
  it('rewrites a certificate read error to the file base name, wherever it sits in a text, without a lookup', () => {
    const win = certificateReadMessage('key', 'C:\\Users\\me\\certs\\client.key', '*.example.com', 'ENOENT');
    const posix = certificateReadMessage('PKCS#12', '/home/me/certs/client.p12', 'api.example.com:8443', 'EACCES');
    expect(win).toContain('C:\\Users\\me\\certs\\client.key');
    expect(win).toContain('ENOENT');
    const text = `Request failed: ${win}. Also: ${posix}`;
    const agent = certificateErrorsForAgent(text);
    expect(agent).toBe(
      'Request failed: The key file (client.key) of the client certificate for *.example.com cannot be read. Also: The PKCS#12 file (client.p12) of the client certificate for api.example.com:8443 cannot be read',
    );
    expect(agent).not.toMatch(/Users|home|ENOENT|EACCES/);
    expect(certificateErrorsForAgent('nothing to change')).toBe('nothing to change');
    expect(certificateErrorsForAgent(null)).toBeNull();
  });
});

describe('resolveNetwork', () => {
  it('leaves a proxy password that cannot be read alone unless a manual proxy with a user name is used, and then refuses only requests through it', async () => {
    for (const proxy of ['none', 'system'] as const) {
      const { host } = fakeHost({ proxy, passwordCipher: 'plain:hunter2', username: 'me' });
      const network = await resolveNetwork(host);
      expect(() => dispatcherFor('https://api.example.com/', false, network)).not.toThrow();
    }
    const { host } = fakeHost({ proxy: 'manual', url: 'http://proxy.example.com:3128', username: 'me', passwordCipher: 'plain:hunter2', noProxy: ['localhost'] });
    const network = await resolveNetwork(host);
    expect(network.proxy('https://api.example.com/')?.error).toBe(PROXY_PASSWORD_UNREADABLE);
    expect(() => dispatcherFor('https://api.example.com/', false, network)).toThrow(PROXY_PASSWORD_UNREADABLE);
    // A host that bypasses the proxy does not need its password.
    expect(dispatcherFor('http://localhost:8080/', false, network)).toBeUndefined();
    // A readable one is sent as Basic auth.
    const readable = await resolveNetwork(fakeHost({ proxy: 'manual', url: 'http://proxy.example.com:3128', username: 'me', passwordCipher: 'enc:pw' }).host);
    expect(readable.proxy('https://api.example.com/')?.token).toBe(`Basic ${Buffer.from('me:pw').toString('base64')}`);
  });

  it('reads a certificate entry only for a URL it matches, and not at all without an approval on this machine', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-network-'));
    try {
      const planted = { id: 'planted', hostPattern: 'planted.example.com', certPath: '\\\\attacker\\share\\c.pem', keyPath: '\\\\attacker\\share\\c.key' };
      const saved = { id: 'saved', hostPattern: 'saved.example.com', certPath: path.join(dir, 'missing', 'client.pem'), keyPath: path.join(dir, 'missing', 'client.key') };
      const { host, calls } = fakeHost({}, ['saved']);
      const readFile = vi.spyOn(fs, 'readFile');
      const network = await resolveNetwork(host, fakeWorkspace(dir, [planted, saved]), { forAgent: true });

      await network.prepare('https://other.example.com/');
      expect(network.certificate('https://other.example.com/')).toBeNull();
      expect(calls.has).toEqual([]);

      await network.prepare('https://planted.example.com/');
      expect(network.certificate('https://planted.example.com/')?.error).toContain('not the one confirmed on this machine');
      expect(calls.has).toEqual(['planted']);
      expect(calls.isApproved).toEqual([]);
      expect(readFile.mock.calls.some(([p]) => String(p).includes('attacker'))).toBe(false);

      await network.prepare('https://saved.example.com/');
      const error = network.certificate('https://saved.example.com/')?.error ?? '';
      // Read, failed, and told the agent's way: the base name only.
      expect(error).toBe('The certificate file (client.pem) of the client certificate for saved.example.com cannot be read');
      expect(calls.isApproved).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
