import type { TeleportConfig, TeleportKubeRef, TeleportPin } from '../types';

/**
 * Teleport (goteleport.com) models and the pure parsers for `tsh --format=json` output.
 * Process spawning lives in the modules package; everything here is testable without tsh.
 *
 * A "cluster" in Quiver is a tsh profile, identified by its proxy address (`host:port`).
 * tsh keeps one *current* profile for bare commands in the terminal; Quiver never relies on
 * it and passes `--proxy` explicitly, so several clusters can be used at once.
 */

export type TeleportClusterState = 'logged-out' | 'expired' | 'logged-in' | 'expiring';
export type TeleportState = 'no-tsh' | TeleportClusterState;

/** Certificates with less than this left count as "expiring soon". */
export const TELEPORT_EXPIRING_SOON_MS = 30 * 60 * 1000;

/**
 * How long before a certificate ends Quiver stops using it. A tsh that Quiver started for something else (a database
 * tunnel, kubectl's credentials) and that finds its certificate expired logs in by itself, which opens the system
 * browser and bypasses Sign in inside Quiver. So tunnels stop and nothing new starts on a certificate this close to
 * its end; the next use asks for a login through Quiver's own.
 */
export const TELEPORT_CERT_GUARD_MS = 60 * 1000;

/** Whether a certificate is within the guard of its end (or past it). No expiry known: not ending. */
export function certificateEnding(validUntil: string | null | undefined, now: number = Date.now(), guardMs: number = TELEPORT_CERT_GUARD_MS): boolean {
  if (!validUntil) return false;
  const end = Date.parse(validUntil);
  return Number.isFinite(end) && end - guardMs <= now;
}

export interface TeleportClusterStatus {
  /** Proxy address, the cluster's identity in Quiver (settings, pins, connections, tunnels). */
  proxy: string;
  /** Teleport cluster name from the profile, once logged in. */
  cluster: string | null;
  user: string | null;
  roles: string[];
  /** ISO timestamp of certificate expiry. */
  validUntil: string | null;
  /** Kubernetes cluster selected in this profile (`tsh kube login`). */
  kubeCluster: string | null;
  state: TeleportClusterState;
  /** tsh's current profile: what a bare `tsh` in the terminal talks to. */
  current: boolean;
  /** Listed in Settings, as opposed to only known from a tsh profile on disk. */
  configured: boolean;
  /** Keep me logged in: the certificate is renewed when it is about to expire. */
  autoRenew: boolean;
  /** Sign in inside Quiver: tsh logins open the SSO page in a Quiver window that keeps its cookies, not the system browser. */
  inAppSignIn: boolean;
  /** The last automatic renewal and when the next may run; null before the first one. */
  renewal: TeleportRenewal | null;
}

/** What the status says about a cluster's automatic certificate renewal. */
export interface TeleportRenewal {
  lastAttemptAt: string | null;
  /** null while the attempt runs or waits. */
  lastResult: TeleportRenewalResult | null;
  /** Why the last attempt failed, in tsh's words where it said. */
  lastError: string | null;
  /** When the next attempt may start; null when none is due (renewed, cancelled for this certificate). */
  nextEligibleAt: string | null;
  /** An attempt is running now. */
  running: boolean;
  /** An attempt that would open the browser is waiting for the Quiver window to be in front. */
  waitingForFocus: boolean;
}

export interface TeleportStatus {
  /** Aggregate over clusters: no-tsh, or the best state any cluster is in. */
  state: TeleportState;
  /** Resolved tsh command (path or wrapper argv), null when not found. */
  tsh: string[] | null;
  tshVersion: string | null;
  /** Where tsh came from: the settings value, PATH, or Teleport Connect's bundle. */
  tshSource: 'settings' | 'path' | 'connect' | null;
  clusters: TeleportClusterStatus[];
  loginInProgress: boolean;
  /** Proxy a running or last `tsh login` targets. */
  loginProxy: string | null;
  /** Last lines printed by `tsh login`, so browser links and MFA prompts are visible. */
  loginOutput: string[];
  pins: TeleportPin[];
  /** Last error from tsh, if the previous poll failed for a reason other than being logged out. */
  error: string | null;
  checkedAt: string;
  tunnels: TeleportTunnel[];
}

export interface TeleportDatabase {
  proxy: string;
  clusterName: string | null;
  name: string;
  /** mysql, postgres, redis, mongodb, ... as reported by Teleport. */
  protocol: string;
  description: string;
  uri: string;
  labels: Record<string, string>;
  /** Database users the current roles allow; `*` means any. */
  allowedUsers: string[];
  deniedUsers: string[];
  pinned: boolean;
  /** Running tunnel for this database, if any. */
  tunnel: TeleportTunnel | null;
}

export interface TeleportKubeCluster {
  proxy: string;
  name: string;
  labels: Record<string, string>;
  /** True for the cluster `tsh kube login` last selected in this profile. */
  selected: boolean;
  pinned: boolean;
  /** Marked protected in Settings: actions need the cluster name typed, agents are refused. */
  protected: boolean;
}

export interface TeleportTunnel {
  id: string;
  kind: 'teleport' | 'command';
  /** Cluster the tunnel belongs to (empty for command tunnels). */
  proxy: string;
  /** Teleport database name, or the command line for command tunnels. */
  target: string;
  dbUser: string | null;
  /** The database name handed to `--db-name` (PostgreSQL needs one); null otherwise. */
  dbName: string | null;
  port: number;
  pid: number | null;
  startedAt: string;
  /** Who holds it open: DB connections (`<workspaceId>/<connectionId>`) and explicit connects (`pinned`). */
  users: string[];
  /** Tail of stdout/stderr. */
  output: string[];
}

export interface TeleportLoginResult {
  ok: boolean;
  proxy: string;
  output: string[];
  status: TeleportStatus;
}

/** Shape of `tsh status --format=json`. Only the fields Quiver reads. */
interface TshProfileJson {
  profile_url?: string;
  username?: string;
  cluster?: string;
  roles?: string[] | null;
  valid_until?: string;
  kubernetes_cluster?: string;
  kubernetes_enabled?: boolean;
}

interface TshStatusJson {
  active?: TshProfileJson | null;
  profiles?: TshProfileJson[] | null;
}

export interface ParsedProfile {
  proxy: string;
  cluster: string | null;
  user: string | null;
  roles: string[];
  validUntil: string | null;
  kubeCluster: string | null;
  state: TeleportClusterState;
  current: boolean;
}

/** Strip the scheme and trailing slash from a profile URL: `https://x:443/` -> `x:443`. */
export function proxyAddress(url: string | undefined | null): string | null {
  if (!url) return null;
  // Trimmed first: a value with spaces around it (pasted) still loses its scheme and slash.
  return url.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '').trim() || null;
}

const DNS_NAME = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*\.?$/i;
const BRACKETED_IPV6 = /^\[[0-9a-f]*:[0-9a-f:.]*\]$/i;

/**
 * A proxy address as Quiver stores it and hands it to tsh (`--proxy=<addr>`), or null when it is not one: strictly
 * `host[:port]` once a scheme and trailing slash are dropped (`proxyAddress`). The host is a DNS name, an IPv4
 * address or a bracketed IPv6 address; the port, when given, 1 to 65535. Nothing else gets through: no whitespace,
 * path, `@`, `?`, `#`, leading `-` (tsh would read it as a flag), and at most 259 characters.
 */
export function validProxyAddress(raw: string | null | undefined): string | null {
  const addr = proxyAddress(raw);
  if (!addr || addr.length > 259 || addr.startsWith('-') || /[\s/@?#\\]/.test(addr)) return null;
  const match = /^(\[[^\]]*\]|[^:]+)(?::(\d{1,5}))?$/.exec(addr);
  if (!match) return null;
  const [, host, port] = match;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return null;
  return DNS_NAME.test(host) || BRACKETED_IPV6.test(host) ? addr : null;
}

/** Proxies compare case-insensitively; `teleport.example.com` and `teleport.example.com:443` are the same cluster. */
export function normalizeProxy(proxy: string): string {
  const addr = (proxyAddress(proxy) ?? '').toLowerCase();
  return addr.endsWith(':443') ? addr.slice(0, -4) : addr;
}

export function sameProxy(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return normalizeProxy(a) === normalizeProxy(b);
}

function stateFor(validUntil: string | null, now: Date): TeleportClusterState {
  if (!validUntil) return 'logged-in';
  const remaining = new Date(validUntil).getTime() - now.getTime();
  if (Number.isNaN(remaining)) return 'logged-in';
  if (remaining <= 0) return 'expired';
  if (remaining < TELEPORT_EXPIRING_SOON_MS) return 'expiring';
  return 'logged-in';
}

function parseProfile(p: TshProfileJson, current: boolean, now: Date): ParsedProfile | null {
  const proxy = proxyAddress(p.profile_url);
  if (!proxy) return null;
  const parsed = p.valid_until ? new Date(p.valid_until) : null;
  const validUntil = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toISOString() : null;
  return {
    proxy,
    cluster: p.cluster ?? null,
    user: p.username ?? null,
    roles: Array.isArray(p.roles) ? p.roles.map(String) : [],
    validUntil,
    kubeCluster: p.kubernetes_cluster || null,
    state: stateFor(validUntil, now),
    current,
  };
}

/**
 * Parse `tsh status --format=json`: the current profile under `active` plus every other
 * profile on disk under `profiles`, each with its own expiry. tsh prints the JSON even when
 * it then exits 1 with "Active profile expired.", and prints nothing when there is no profile.
 */
export function parseTshStatus(stdout: string, now: Date = new Date()): ParsedProfile[] {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) return [];
  let json: TshStatusJson;
  try {
    json = JSON.parse(trimmed) as TshStatusJson;
  } catch {
    return [];
  }
  const out: ParsedProfile[] = [];
  const active = json.active ? parseProfile(json.active, true, now) : null;
  if (active) out.push(active);
  for (const p of json.profiles ?? []) {
    const parsed = p ? parseProfile(p, false, now) : null;
    if (parsed && !out.some((o) => sameProxy(o.proxy, parsed.proxy))) out.push(parsed);
  }
  return out;
}

/** A cluster without a tsh profile. */
export function loggedOutCluster(proxy: string, configured: boolean): TeleportClusterStatus {
  return { proxy, cluster: null, user: null, roles: [], validUntil: null, kubeCluster: null, state: 'logged-out', current: false, configured, autoRenew: false, inAppSignIn: false, renewal: null };
}

/** Merge configured proxies with the profiles tsh knows: configured first, unknown ones as logged out. */
export function buildClusters(configuredProxies: string[], profiles: ParsedProfile[]): TeleportClusterStatus[] {
  const clusters: TeleportClusterStatus[] = [];
  for (const raw of configuredProxies) {
    const proxy = proxyAddress(raw);
    if (!proxy || clusters.some((c) => sameProxy(c.proxy, proxy))) continue;
    const profile = profiles.find((p) => sameProxy(p.proxy, proxy));
    clusters.push(profile ? { ...profile, proxy, configured: true, autoRenew: false, inAppSignIn: false, renewal: null } : loggedOutCluster(proxy, true));
  }
  for (const profile of profiles) {
    if (!clusters.some((c) => sameProxy(c.proxy, profile.proxy))) clusters.push({ ...profile, configured: false, autoRenew: false, inAppSignIn: false, renewal: null });
  }
  return clusters;
}

/** Best state across clusters, for the activity bar and one-line summaries. */
export function aggregateState(clusters: TeleportClusterStatus[]): TeleportClusterState {
  const usable = clusters.filter((c) => c.state === 'logged-in' || c.state === 'expiring');
  if (usable.length) return usable.some((c) => c.state === 'logged-in') ? 'logged-in' : 'expiring';
  if (clusters.some((c) => c.state === 'expired')) return 'expired';
  return 'logged-out';
}

/** Find a cluster by proxy; an empty proxy means tsh's current profile. */
export function findCluster(clusters: TeleportClusterStatus[], proxy: string | null | undefined): TeleportClusterStatus | undefined {
  if (!proxy) return clusters.find((c) => c.current) ?? (clusters.length === 1 ? clusters[0] : undefined);
  return clusters.find((c) => sameProxy(c.proxy, proxy));
}

/** Shape of one item of `tsh db ls --format=json` (a DatabaseV3 resource plus allowed users). */
interface TshDatabaseJson {
  metadata?: { name?: string; description?: string; labels?: Record<string, string> };
  spec?: { protocol?: string; uri?: string };
  users?: { allowed?: string[] | null; denied?: string[] | null } | null;
  // Older/alternate shapes.
  name?: string;
  protocol?: string;
}

export type ParsedDatabase = Omit<TeleportDatabase, 'tunnel' | 'pinned' | 'proxy' | 'clusterName'>;

export function parseTshDatabases(stdout: string): ParsedDatabase[] {
  const items = parseJsonArray<TshDatabaseJson>(stdout);
  return items
    .map((d) => ({
      name: d.metadata?.name ?? d.name ?? '',
      protocol: (d.spec?.protocol ?? d.protocol ?? '').toLowerCase(),
      description: d.metadata?.description ?? '',
      uri: d.spec?.uri ?? '',
      labels: d.metadata?.labels ?? {},
      allowedUsers: (d.users?.allowed ?? []).map(String),
      deniedUsers: (d.users?.denied ?? []).map(String),
    }))
    .filter((d) => d.name)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Shape of one item of `tsh kube ls --format=json`. */
interface TshKubeJson {
  kube_cluster_name?: string;
  name?: string;
  labels?: Record<string, string> | null;
  selected?: boolean;
}

export type ParsedKubeCluster = Omit<TeleportKubeCluster, 'proxy' | 'pinned' | 'protected'>;

export function parseTshKubeClusters(stdout: string): ParsedKubeCluster[] {
  return parseJsonArray<TshKubeJson>(stdout)
    .map((k) => ({ name: k.kube_cluster_name ?? k.name ?? '', labels: k.labels ?? {}, selected: Boolean(k.selected) }))
    .filter((k) => k.name)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function parseJsonArray<T>(stdout: string): T[] {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('[')) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** Does tsh output mean the certificate is gone and the user has to log in again? */
export function isLoginRequiredMessage(text: string): boolean {
  return /not logged in|profile expired|certificate has expired|cert(ificate)? (is )?expired|re-?login|please login|tsh login|expired credentials/i.test(text);
}

/**
 * Split the tsh setting into argv. A path to an existing file stays one token (it may
 * contain spaces); anything else is tokenized so a wrapper like `node fake-tsh.js` works.
 */
export function tshSettingToArgv(setting: string, exists: (file: string) => boolean, tokenize: (line: string) => string[]): string[] | null {
  const trimmed = setting.trim();
  if (!trimmed) return null;
  if (exists(trimmed)) return [trimmed];
  const argv = tokenize(trimmed);
  return argv.length ? argv : null;
}

/** Map a Teleport database protocol to a Quiver database kind, or null when Quiver has no client for it. */
export function dbKindForProtocol(protocol: string): 'mysql' | 'postgres' | 'redis' | null {
  switch (protocol.toLowerCase()) {
    case 'mysql':
      return 'mysql';
    case 'postgres':
    case 'postgresql':
      return 'postgres';
    case 'redis':
      return 'redis';
    default:
      return null;
  }
}

/** Clusters to log into on launch: only sessions that existed and lapsed, never a fresh machine. */
export function proxiesToAutoLogin(config: Pick<TeleportConfig, 'loginOnLaunch'>, clusters: TeleportClusterStatus[]): string[] {
  if (!config.loginOnLaunch) return [];
  return clusters.filter((c) => c.state === 'expired').map((c) => c.proxy);
}

// ---------- keep me logged in ----------

/** At most one automatic renewal per cluster in this long, so a failing SSO is not reopened every minute. */
export const TELEPORT_RENEW_SPACING_MS = 10 * 60 * 1000;

export type TeleportRenewalResult = 'ok' | 'failed' | 'cancelled';

/** What the session remembers about a cluster's last automatic renewal (in memory, per app run). */
export interface TeleportRenewalRecord {
  lastAttemptAt: string;
  /** null while it runs. */
  lastResult: TeleportRenewalResult | null;
  lastError: string | null;
  /** The certificate the attempt set out to renew: a cancel holds until a different one is issued. */
  validUntil: string | null;
}

export interface TeleportRenewalState {
  /** A `tsh login` is running, automatic or not: nothing else starts meanwhile. */
  loginRunning: boolean;
  /** Keyed by `normalizeProxy`. */
  records: Record<string, TeleportRenewalRecord>;
}

export function isAutoRenewOn(config: Pick<TeleportConfig, 'autoRenew'>, proxy: string): boolean {
  return config.autoRenew.some((p) => sameProxy(p, proxy));
}

/** Turn Keep me logged in on or off for a cluster, keeping the list free of duplicates. */
export function setAutoRenew(list: string[], proxy: string, on: boolean): string[] {
  return setProxyListed(list, proxy, on);
}

/** Add a proxy to a per-cluster setting list or take it out, keeping the list free of duplicates. */
export function setProxyListed(list: string[], proxy: string, on: boolean): string[] {
  const without = list.filter((p) => !sameProxy(p, proxy));
  return on ? [...without, proxyAddress(proxy) ?? proxy] : without;
}

export function isInAppSignInOn(config: Pick<TeleportConfig, 'inAppSignIn'>, proxy: string): boolean {
  return config.inAppSignIn.some((p) => sameProxy(p, proxy));
}

/**
 * The cookie jar of a cluster's in-app sign-in window: one per cluster, kept by the app per machine. What it keeps is
 * the identity provider's own session (GitHub's login cookie), which lets the next login go through without a form.
 */
export function teleportSignInPartition(proxy: string): string {
  // Every other character is spelled out, so two proxies never share a jar (`a-b.x` and `a.b.x` stay apart).
  return `persist:quiver-teleport-${normalizeProxy(proxy).replace(/[^a-z0-9]/g, (c) => `_${c.charCodeAt(0).toString(16)}`)}`;
}

/** The user cancelled the last attempt, and the certificate it was for is still the one tsh has. */
function cancelledForThisCertificate(record: TeleportRenewalRecord | undefined, cluster: Pick<TeleportClusterStatus, 'validUntil'>): boolean {
  return record?.lastResult === 'cancelled' && record.validUntil === cluster.validUntil;
}

/** When the next automatic attempt may start, or null when none is due. */
export function nextRenewalAt(record: TeleportRenewalRecord | undefined, cluster: Pick<TeleportClusterStatus, 'validUntil' | 'state'>): string | null {
  if (!record || record.lastResult === null || record.lastResult === 'ok') return null;
  if (cancelledForThisCertificate(record, cluster)) return null;
  if (record.lastResult === 'cancelled') return record.lastAttemptAt;
  return new Date(new Date(record.lastAttemptAt).getTime() + TELEPORT_RENEW_SPACING_MS).toISOString();
}

/**
 * Clusters whose certificate the session should renew now with `tsh login --proxy`: Keep me logged in on, the
 * certificate expiring soon or expired (a logged-out cluster has nothing to renew), no other login running, no
 * attempt on that cluster in the last ten minutes (a cancel is not counted against the spacing), and not cancelled by
 * the user for this very certificate. One at a time, so one browser window at most: the one that expires first.
 */
export function proxiesToAutoRenew(
  config: Pick<TeleportConfig, 'autoRenew'>,
  clusters: TeleportClusterStatus[],
  state: TeleportRenewalState,
  now: Date = new Date(),
): string[] {
  if (state.loginRunning) return [];
  const due = clusters.filter((c) => {
    if (c.state !== 'expiring' && c.state !== 'expired') return false;
    if (!isAutoRenewOn(config, c.proxy)) return false;
    const record = state.records[normalizeProxy(c.proxy)];
    if (!record) return true;
    if (record.lastResult === null) return false;
    if (cancelledForThisCertificate(record, c)) return false;
    if (record.lastResult === 'cancelled') return true;
    return now.getTime() - new Date(record.lastAttemptAt).getTime() >= TELEPORT_RENEW_SPACING_MS;
  });
  const expiry = (c: TeleportClusterStatus) => (c.validUntil ? new Date(c.validUntil).getTime() : Number.POSITIVE_INFINITY);
  due.sort((a, b) => expiry(a) - expiry(b));
  return due.slice(0, 1).map((c) => c.proxy);
}

/** Does a line of `tsh login` output mean it is sending the user to the browser? */
export function isBrowserLoginLine(line: string): boolean {
  return /open it by clicking on the link|browser window|following URL to authenticate|https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(line);
}

/**
 * The SSO link `tsh login --browser=none` prints, or null. Only tsh's own listener on this machine counts (it redirects
 * to the identity provider and receives the callback), so a line can never make Quiver open some other address.
 */
export function ssoLoginUrl(line: string): string | null {
  const match = /\bhttps?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/[^\s"'<>]*/i.exec(line);
  if (!match) return null;
  try {
    const url = new URL(match[0]);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

// ---------- pins ----------

export function isPinned(pins: TeleportPin[], kind: TeleportPin['kind'], proxy: string, name: string): boolean {
  return pins.some((p) => p.kind === kind && p.name === name && sameProxy(p.proxy, proxy));
}

/** Add or remove a pin, keeping the list free of duplicates and in insertion order. */
export function togglePin(pins: TeleportPin[], pin: TeleportPin, pinned: boolean): TeleportPin[] {
  const without = pins.filter((p) => !(p.kind === pin.kind && p.name === pin.name && sameProxy(p.proxy, pin.proxy)));
  return pinned ? [...without, { proxy: proxyAddress(pin.proxy) ?? pin.proxy, kind: pin.kind, name: pin.name }] : without;
}

/** Older configs had a single `proxy`; carry it into `proxies` and fill missing lists. */
export function migrateTeleportConfig(raw: Partial<TeleportConfig> & { proxy?: string }): TeleportConfig {
  const proxies = Array.isArray(raw.proxies) ? raw.proxies.filter((p): p is string => typeof p === 'string' && p.trim() !== '') : [];
  if (typeof raw.proxy === 'string' && raw.proxy.trim() && !proxies.some((p) => sameProxy(p, raw.proxy))) proxies.push(raw.proxy.trim());
  return {
    proxies,
    pins: Array.isArray(raw.pins) ? raw.pins.filter((p) => p && typeof p.proxy === 'string' && typeof p.name === 'string' && (p.kind === 'db' || p.kind === 'kube')) : [],
    tshPath: typeof raw.tshPath === 'string' ? raw.tshPath : '',
    loginOnLaunch: Boolean(raw.loginOnLaunch),
    autoRenew: Array.isArray(raw.autoRenew) ? raw.autoRenew.filter((p, i, all): p is string => typeof p === 'string' && p.trim() !== '' && all.findIndex((q) => typeof q === 'string' && sameProxy(q, p)) === i) : [],
    inAppSignIn: Array.isArray(raw.inAppSignIn) ? raw.inAppSignIn.filter((p, i, all): p is string => typeof p === 'string' && p.trim() !== '' && all.findIndex((q) => typeof q === 'string' && sameProxy(q, p)) === i) : [],
    protectedKubes: Array.isArray(raw.protectedKubes) ? raw.protectedKubes.filter((k) => k && typeof k.proxy === 'string' && typeof k.name === 'string' && k.name !== '') : [],
    agentActionsOnProtected: raw.agentActionsOnProtected === true,
  };
}

// ---------- protected Kubernetes clusters ----------

export function isKubeProtected(protectedKubes: TeleportKubeRef[], proxy: string, name: string): boolean {
  return protectedKubes.some((k) => k.name === name && sameProxy(k.proxy, proxy));
}

/** Mark or unmark a Kubernetes cluster as protected, keeping the list free of duplicates. */
export function setKubeProtected(protectedKubes: TeleportKubeRef[], ref: TeleportKubeRef, on: boolean): TeleportKubeRef[] {
  const without = protectedKubes.filter((k) => !(k.name === ref.name && sameProxy(k.proxy, ref.proxy)));
  return on ? [...without, { proxy: proxyAddress(ref.proxy) ?? ref.proxy, name: ref.name }] : without;
}

/** Human-readable time left, e.g. "11h 42m", "9m", "expired". */
export function formatRemaining(validUntil: string | null, now: Date = new Date()): string {
  if (!validUntil) return '';
  const ms = new Date(validUntil).getTime() - now.getTime();
  if (Number.isNaN(ms)) return '';
  if (ms <= 0) return 'expired';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return '<1m';
  const hours = Math.floor(minutes / 60);
  if (hours < 1) return `${minutes}m`;
  const days = Math.floor(hours / 24);
  if (days >= 1) return `${days}d ${hours % 24}h`;
  return `${hours}h ${minutes % 60}m`;
}

/** Short label for a cluster: the Teleport cluster name, else the proxy host. */
export function clusterLabel(c: Pick<TeleportClusterStatus, 'proxy' | 'cluster'>): string {
  return c.cluster || c.proxy.replace(/:443$/, '');
}
