import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { rootCertificates } from 'node:tls';
import { QuiverError, certificateFor, defaultNetworkConfig, proxyFor, type ClientCertificate, type HostApi, type NetworkConfig, type WorkspaceApi } from '@quiver/core';
import { Agent, ProxyAgent, type Dispatcher } from 'undici';

/** Client certificates of a workspace, per machine: the files are on this machine, not in the project. */
export const CERTIFICATES_DOC = 'certificates';

/** The TLS material of one certificate, read from its files, or why it could not be. */
interface LoadedCertificate {
  id: string;
  hostPattern: string;
  key: string;
  tls?: { cert?: Buffer; key?: Buffer; pfx?: Buffer; passphrase?: string; ca?: Buffer };
  /** Why it cannot be used, for the user: a file's full path and the system's error code (see `certificateReadMessage`). */
  error?: string;
}

/** The kinds of file a certificate entry names, as its messages call them. */
const CERTIFICATE_FILE_KINDS = ['certificate', 'key', 'PKCS#12', 'CA'] as const;

/**
 * The one text a certificate file that cannot be read is reported with, to the user: the full path (in quotes, which
 * a path never holds here) and the system's error code. Its fixed shape is what `certificateErrorsForAgent` rewrites,
 * wherever the text went since (a history entry, a run, a realtime message), even after a restart.
 */
export function certificateReadMessage(kind: (typeof CERTIFICATE_FILE_KINDS)[number], given: string, hostPattern: string, code: string): string {
  return `The ${kind} file "${given.trim().replace(/"/g, "'")}" of the client certificate for ${hostPattern.trim()} cannot be read (${code.replace(/[()]/g, '')})`;
}

const CERTIFICATE_READ_MESSAGE = new RegExp(`The (${CERTIFICATE_FILE_KINDS.join('|')}) file "([^"\\n]*)" of the client certificate for (\\S+) cannot be read \\([^()\\n]*\\)`, 'g');

/** A text an agent is about to read with each certificate read error in it told the agent's way: the file's base name, no folders and no error code. */
export function certificateErrorsForAgent(text: string): string;
export function certificateErrorsForAgent(text: string | null): string | null;
export function certificateErrorsForAgent(text: string | null): string | null {
  if (!text) return text;
  return text.replace(CERTIFICATE_READ_MESSAGE, (_m, kind: string, given: string, hostPattern: string) => `The ${kind} file (${given.split(/[\\/]/).pop()}) of the client certificate for ${hostPattern} cannot be read`);
}

/** An error, as an agent gets it, with certificate errors told the agent's way (see `certificateErrorsForAgent`). */
export function certificateErrorForAgent(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const message = certificateErrorsForAgent(err.message);
  if (message === err.message) return err;
  return err instanceof QuiverError ? new QuiverError(err.code, message, err.details) : new Error(message);
}

/** What a request through a manual proxy that needs a password gets when the stored one cannot be read here. */
export const PROXY_PASSWORD_UNREADABLE = 'The proxy password stored in settings cannot be read on this machine; enter it again in Settings, Network.';

/**
 * How the requests of one send reach the network: the proxy and the client certificate for each URL (redirects may
 * change host). A certificate entry is read only for a URL it matches, once `prepare(url)` has run for that URL.
 */
export interface NetworkContext {
  /** The proxy for `url`; `error` when it needs a password that cannot be read here. */
  proxy(url: string): { uri: string; token?: string; error?: string } | null;
  /** Loads the certificate entry that matches `url` (if any), so `certificate(url)` can give it. Never rejects: what fails is recorded as its `error`. */
  prepare(url: string): Promise<void>;
  certificate(url: string): LoadedCertificate | null;
}

/**
 * The stored proxy password: '' when none is stored; `unreadable` when one is stored but cannot be decrypted here
 * (a `plain:` value saved while the keychain was unavailable, or one from another machine).
 */
export function readProxyPassword(host: HostApi, config: NetworkConfig): { password: string; unreadable: boolean } {
  if (!config.passwordCipher) return { password: '', unreadable: false };
  try {
    return { password: host.secrets.decrypt(config.passwordCipher), unreadable: false };
  } catch {
    return { password: '', unreadable: true };
  }
}

export function networkConfig(host: HostApi): NetworkConfig {
  return { ...defaultNetworkConfig(), ...(host.config.get().network ?? {}) };
}

export async function readCertificates(ws: WorkspaceApi): Promise<ClientCertificate[]> {
  return ws.store.readLocal<ClientCertificate[]>(CERTIFICATES_DOC, []);
}

/** A path as typed: relative ones resolve against the project folder. */
function resolvePath(ws: WorkspaceApi | undefined, given: string): string {
  return path.isAbsolute(given) || !ws ? given : path.resolve(ws.path, given);
}

interface CertificateFiles {
  cert?: Buffer;
  key?: Buffer;
  pfx?: Buffer;
  ca?: Buffer;
}

/**
 * What the user confirms by saving a certificate on this machine (`api-certificate`): the hosts it applies to and
 * each of its files by path and a hash of its content. `.quiver/local` sits in the project folder, where a repository
 * or an archive can ship a `certificates.json`, and an agent may write files there: an entry, or a file, that is not
 * as the user saved it here is not applied.
 */
function certificateApprovalSpec(ws: WorkspaceApi, c: ClientCertificate, files: CertificateFiles): unknown {
  const file = (given: string, content: Buffer | undefined) =>
    given.trim() ? { path: resolvePath(ws, given.trim()), sha256: content ? createHash('sha256').update(content).digest('hex') : null } : null;
  return { hostPattern: c.hostPattern.trim().toLowerCase(), cert: file(c.certPath, files.cert), key: file(c.keyPath, files.key), pfx: file(c.pfxPath, files.pfx), ca: file(c.caPath, files.ca) };
}

/** The certificate's files, read; a file that cannot be read throws (`certificateReadMessage`). */
async function readCertificateFiles(ws: WorkspaceApi | undefined, c: ClientCertificate): Promise<CertificateFiles> {
  const read = async (given: string, what: (typeof CERTIFICATE_FILE_KINDS)[number]) => {
    if (!given.trim()) return undefined;
    try {
      return await fs.readFile(resolvePath(ws, given.trim()));
    } catch (err) {
      throw new Error(certificateReadMessage(what, given, c.hostPattern, (err as NodeJS.ErrnoException).code ?? 'unreadable'));
    }
  };
  return { cert: await read(c.certPath, 'certificate'), key: await read(c.keyPath, 'key'), pfx: await read(c.pfxPath, 'PKCS#12'), ca: await read(c.caPath, 'CA') };
}

/** The approval spec of a certificate as its files are now, for the user's save to record. Throws when a file cannot be read, so nothing is recorded. */
export async function certificateApproval(ws: WorkspaceApi, c: ClientCertificate): Promise<unknown> {
  return certificateApprovalSpec(ws, c, await readCertificateFiles(ws, c));
}

/** A certificate's name in a message: its certificate or PKCS#12 file's base name, else its CA file's. */
function certificateName(c: ClientCertificate): string {
  // A hand-edited entry may lack a field: it is named by what it has.
  const file = [c.pfxPath, c.certPath, c.caPath].map((p) => (typeof p === 'string' ? p.trim() : '')).find(Boolean);
  return file ? ` (${path.basename(file)})` : '';
}

async function loadCertificate(ws: WorkspaceApi | undefined, host: HostApi, c: ClientCertificate): Promise<LoadedCertificate> {
  const notConfirmed = `The client certificate${certificateName(c)} for ${c.hostPattern} is not the one confirmed on this machine (it changed since it was saved here, or it came with the project or from an agent), so it was not used. Open it in Quiver (API, Certificates) and save it.`;
  try {
    // An entry the user never saved here (one shipped in `.quiver/local`, or an agent's) is not read at all: its paths
    // could name a network share (Windows would send the user's credentials to it) or any file on the machine.
    if (!(ws && host.autoRun && (await host.autoRun.has(ws, 'api-certificate', c.id)))) throw new Error(notConfirmed);
    const files = await readCertificateFiles(ws, c);
    // Applied only as the user saved it on this machine, files and all; other hosts are not affected either way.
    if (!(await host.autoRun.isApproved(ws, 'api-certificate', c.id, certificateApprovalSpec(ws, c, files)))) throw new Error(notConfirmed);
    const tls = { ...files, passphrase: c.passphraseCipher ? host.secrets.decrypt(c.passphraseCipher) : undefined };
    // The cache key: which files with what contents, without keeping a secret in it.
    const hash = createHash('sha256');
    for (const part of [tls.cert, tls.key, tls.pfx, tls.ca]) hash.update(part ?? '').update('\0');
    hash.update(c.passphraseCipher);
    const key = `${c.id}:${hash.digest('hex')}`;
    return { id: c.id, hostPattern: c.hostPattern, key, tls };
  } catch (err) {
    return { id: c.id, hostPattern: c.hostPattern, key: c.id, error: (err as Error).message };
  }
}

/**
 * The proxy (global config) and the workspace's client certificates for a send or a connection. The certificate list
 * is read once; an entry's files only when a URL it matches is prepared (see `NetworkContext`). With `forAgent`, a
 * certificate that cannot be used says so the agent's way (`certificateErrorsForAgent`).
 */
export async function resolveNetwork(host: HostApi, ws?: WorkspaceApi, options: { forAgent?: boolean } = {}): Promise<NetworkContext> {
  const config = networkConfig(host);
  // Decrypted only when a manual proxy with a user name is in use: a value that cannot be read here counts as no
  // password, and only a request that goes through that proxy fails, saying so.
  let token: string | undefined;
  let proxyError: string | undefined;
  if (config.proxy === 'manual' && config.username) {
    const { password, unreadable } = readProxyPassword(host, config);
    if (unreadable) proxyError = PROXY_PASSWORD_UNREADABLE;
    else token = `Basic ${Buffer.from(`${config.username}:${password}`).toString('base64')}`;
  }
  // A hand-edited or shipped file may hold anything: only entries with a host pattern can match.
  const entries = ws ? (await readCertificates(ws)).filter((c) => c && typeof c === 'object' && typeof c.hostPattern === 'string' && typeof c.id === 'string') : [];
  const loaded = new Map<string, LoadedCertificate>();
  const shown = (c: LoadedCertificate) => (options.forAgent && c.error ? { ...c, error: certificateErrorsForAgent(c.error) } : c);
  return {
    proxy: (url) => {
      const uri = proxyFor(url, config, process.env);
      return uri ? { uri, ...(token ? { token } : {}), ...(proxyError ? { error: proxyError } : {}) } : null;
    },
    prepare: async (url) => {
      const entry = ws ? certificateFor(url, entries) : null;
      if (entry && !loaded.has(entry.id)) loaded.set(entry.id, await loadCertificate(ws, host, entry));
    },
    certificate: (url) => {
      const entry = certificateFor(url, entries);
      if (!entry) return null;
      // Not prepared (a caller that forgot to): not used, rather than sent without the certificate the user set.
      return shown(loaded.get(entry.id) ?? { id: entry.id, hostPattern: entry.hostPattern, key: entry.id, error: `The client certificate for ${entry.hostPattern} was not loaded for this request` });
    },
  };
}

/**
 * The workspace's say in how a connection to `url` is trusted: the client certificate (and its CA) that
 * `dispatcherFor` would apply, identified by its id, host pattern and a hash of the contents of its files.
 * Null when none matches. Throws when a matching certificate's files cannot be read, so nothing is taken over it.
 */
export async function certificateFingerprint(host: HostApi, ws: WorkspaceApi, url: string): Promise<{ id: string; hostPattern: string; key: string } | null> {
  // A target that is not a URL yet (a dynamic variable in its host or port) matches no host pattern here but may
  // match one when it connects: it has no fingerprint, so it is never approved.
  if (!URL.canParse(url)) throw new QuiverError('INVALID_INPUT', 'The target is not a URL until its variables are resolved', { url });
  const network = await resolveNetwork(host, ws);
  await network.prepare(url);
  const certificate = network.certificate(url);
  if (!certificate) return null;
  if (certificate.error) throw new QuiverError('REQUEST_FAILED', certificate.error, { url });
  return { id: certificate.id, hostPattern: certificate.hostPattern, key: certificate.key };
}

/**
 * Whether a connection to `url` presents a client certificate of the user's: one that matches it and has a certificate
 * (PEM or PKCS#12), not only a CA to trust. From the stored list, or from a send's `NetworkContext`.
 */
export function presentsCertificate(url: string, from: ClientCertificate[] | NetworkContext): boolean {
  if (Array.isArray(from)) {
    const c = certificateFor(url, from);
    return Boolean(c && (c.certPath?.trim() || c.pfxPath?.trim()));
  }
  const loaded = from.certificate(url);
  return Boolean(loaded && (loaded.error || loaded.tls?.cert || loaded.tls?.pfx));
}

const dispatchers = new Map<string, Dispatcher>();

/**
 * The undici dispatcher a request to `url` uses: through the proxy when one applies, presenting the
 * client certificate that matches, accepting invalid certificates when `insecure`. Undefined is
 * undici's own default. Dispatchers are kept and reused, keyed by what they were built with.
 */
export function dispatcherFor(url: string, insecure: boolean, network?: NetworkContext): Dispatcher | undefined {
  const proxy = network?.proxy(url) ?? null;
  const certificate = network?.certificate(url) ?? null;
  if (certificate?.error) throw new QuiverError('REQUEST_FAILED', certificate.error, { url });
  if (proxy?.error) throw new QuiverError('REQUEST_FAILED', proxy.error, { url, reason: 'proxy-password-unreadable' });
  if (!proxy && !certificate && !insecure) return undefined;
  const key = JSON.stringify([proxy?.uri ?? null, proxy?.token ?? null, certificate?.key ?? null, insecure]);
  let dispatcher = dispatchers.get(key);
  if (!dispatcher) {
    const own = certificate?.tls ?? {};
    // A private CA joins the system roots rather than replacing them (Node's `ca` alone would): a host under the pattern with a public certificate still verifies.
    const tls = { ...own, ...(own.ca ? { ca: [...rootCertificates, own.ca.toString('utf8')] } : {}), rejectUnauthorized: !insecure };
    dispatcher = proxy ? new ProxyAgent({ uri: proxy.uri, ...(proxy.token ? { token: proxy.token } : {}), requestTls: tls }) : new Agent({ connect: tls });
    // A long session with many proxies or certificates edited over and over: start again rather than grow.
    if (dispatchers.size > 50) {
      for (const old of dispatchers.values()) void old.close().catch(() => undefined);
      dispatchers.clear();
    }
    dispatchers.set(key, dispatcher);
  }
  return dispatcher;
}
