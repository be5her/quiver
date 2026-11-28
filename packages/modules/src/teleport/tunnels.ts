import { spawn, type ChildProcess } from 'node:child_process';
import { connect, createServer } from 'node:net';
import { QuiverError, isBrowserLoginLine, isLoginRequiredMessage, newId, normalizeProxy, nowIso, sameProxy, scrubText, secretMatcher, tokenizeShell, type SecretMatcher, type TeleportTunnel } from '@quiver/core';
import { lineSplitter, type TshCommand } from './tsh';

/** `dbName` is the database inside the server, which tsh needs (`--db-name`) for PostgreSQL. */
export type TunnelSpec = { kind: 'teleport'; proxy: string; database: string; dbUser: string; dbName?: string | null } | {
      kind: 'command';
      command: string;
      /** The command as saved, `{{variables}}` unresolved: what the tunnel shows and its errors name, since the resolved one can hold secrets. */
      display?: string;
      /**
       * What the command's `{{variables}}` resolved to (the caller resolves them), and other secrets to keep out of its
       * errors and of what agents read of it. Not part of the tunnel's identity.
       */
      secrets?: string[];
    };

interface LiveTunnel {
  key: string;
  spec: TunnelSpec;
  info: Omit<TeleportTunnel, 'users' | 'output'>;
  users: Set<string>;
  output: string[];
  child: ChildProcess;
  exited: boolean;
  /** Resolves once the port accepts TCP, rejects when the process dies first. */
  ready: Promise<void>;
  graceTimer: ReturnType<typeof setTimeout> | null;
  /** tsh started a login of its own (its certificate ended under it) and was stopped for it. */
  loginPrompted: boolean;
  /** The values `{{variables}}` resolved to in a command tunnel's command: scrubbed from its errors and from what agents read of it. */
  secrets: SecretMatcher;
}

/**
 * What a command tunnel's `{{variables}}` resolved to, as the caller passed them (`--token={{tok}}` gives the token,
 * not the whole word `--token=secret`), and the words of the resolved command its saved form does not have.
 */
function resolvedValues(spec: TunnelSpec): string[] {
  if (spec.kind !== 'command') return [];
  const out = [...(spec.secrets ?? [])];
  if (spec.display === undefined || spec.display === spec.command) return out;
  const saved = new Set(tokenizeShell(spec.display));
  return [...out, ...tokenizeShell(spec.command).filter((word) => !saved.has(word))];
}

export interface TunnelManagerOptions {
  /** Resolved tsh, or throws NOT_FOUND. */
  tsh(): Promise<TshCommand>;
  /** Throws TELEPORT_LOGIN_REQUIRED when the cluster cannot back a tunnel; returns the canonical proxy. */
  requireSession(proxy: string): Promise<string>;
  onChange(): void;
  /**
   * A Teleport tunnel's tsh started a login of its own: its certificate ended while it ran, which the certificate guard
   * is there to prevent. The tunnel is stopped; this lets the session read the status again.
   */
  onLoginPrompt?(proxy: string): void;
  /** How long a tunnel outlives its last user before it is stopped. */
  graceMs?: number;
  readyTimeoutMs?: number;
}

const OUTPUT_TAIL = 60;

export function tunnelKey(spec: TunnelSpec): string {
  return spec.kind === 'teleport' ? `teleport:${normalizeProxy(spec.proxy)}:${spec.database}:${spec.dbUser}:${spec.dbName ?? ''}` : `command:${spec.command.trim()}`;
}

/**
 * App-wide local tunnels: `tsh proxy db --tunnel` per cluster, database and database user,
 * or any command with a `{port}` placeholder. Shared by every workspace; a tunnel stays up
 * while something uses it and for a short grace period after, so reconnects are cheap.
 */
export class TunnelManager {
  private readonly tunnels = new Map<string, LiveTunnel>();
  private readonly starting = new Map<string, Promise<LiveTunnel>>();

  constructor(private readonly opts: TunnelManagerOptions) {}

  list(): TeleportTunnel[] {
    return [...this.tunnels.values()].map(toInfo);
  }

  /** A tunnel as an agent reads it: the credentials of the URLs in its target and output, and the values its command's variables resolved to, masked. */
  forAgent(tunnel: TeleportTunnel): TeleportTunnel {
    const secrets = [...this.tunnels.values()].find((l) => l.info.id === tunnel.id)?.secrets ?? secretMatcher([]);
    return { ...tunnel, target: scrubText(tunnel.target, secrets), output: tunnel.output.map((line) => scrubText(line, secrets)) };
  }

  find(spec: TunnelSpec): TeleportTunnel | null {
    const live = this.tunnels.get(tunnelKey(spec));
    return live && !live.exited ? toInfo(live) : null;
  }

  /** Start the tunnel unless one is already running, and register `user` as holding it open. */
  async ensure(spec: TunnelSpec, user: string): Promise<TeleportTunnel> {
    const key = tunnelKey(spec);
    let live = this.tunnels.get(key);
    if (live?.exited) {
      this.tunnels.delete(key);
      live = undefined;
    }
    if (!live) {
      let pending = this.starting.get(key);
      if (!pending) {
        pending = this.start(spec, key).finally(() => this.starting.delete(key));
        this.starting.set(key, pending);
      }
      live = await pending;
    }
    await live.ready;
    live.users.add(user);
    if (live.graceTimer) {
      clearTimeout(live.graceTimer);
      live.graceTimer = null;
    }
    this.opts.onChange();
    return toInfo(live);
  }

  /** Drop a user from every tunnel; tunnels left without users stop after the grace period (or now). */
  async release(user: string, options: { immediate?: boolean } = {}): Promise<void> {
    for (const live of this.tunnels.values()) {
      if (!live.users.delete(user)) continue;
      if (live.users.size > 0) continue;
      if (options.immediate || !this.opts.graceMs) await this.kill(live);
      else this.scheduleGrace(live);
    }
    this.opts.onChange();
  }

  /** Stop a tunnel nobody uses once the grace period has passed, unless someone takes it up again. */
  private scheduleGrace(live: LiveTunnel): void {
    if (live.graceTimer) return;
    if (!this.opts.graceMs) {
      void this.kill(live);
      return;
    }
    live.graceTimer = setTimeout(() => {
      live.graceTimer = null;
      if (live.users.size === 0) void this.kill(live);
    }, this.opts.graceMs);
    live.graceTimer.unref?.();
  }

  async stop(id: string): Promise<boolean> {
    const live = [...this.tunnels.values()].find((t) => t.info.id === id);
    if (!live) return false;
    await this.kill(live);
    return true;
  }

  /** Stop Teleport tunnels for a database, optionally narrowed to one cluster and one db user. */
  async stopTeleport(database: string, options: { proxy?: string | null; dbUser?: string | null } = {}): Promise<number> {
    let n = 0;
    for (const live of [...this.tunnels.values()]) {
      if (live.info.kind !== 'teleport' || live.info.target !== database) continue;
      if (options.proxy && !sameProxy(live.info.proxy, options.proxy)) continue;
      if (options.dbUser && live.info.dbUser !== options.dbUser) continue;
      await this.kill(live);
      n++;
    }
    return n;
  }

  /** Stop every tunnel of one cluster, e.g. on logout. */
  async stopCluster(proxy: string): Promise<number> {
    let n = 0;
    for (const live of [...this.tunnels.values()]) {
      if (live.info.kind !== 'teleport' || !sameProxy(live.info.proxy, proxy)) continue;
      await this.kill(live);
      n++;
    }
    this.stopStarting((key) => key.startsWith(`teleport:${normalizeProxy(proxy)}:`));
    return n;
  }

  async stopAll(): Promise<void> {
    this.stopStarting(() => true);
    await Promise.all([...this.tunnels.values()].map((t) => this.kill(t)));
  }

  /** A tunnel still starting (e.g. restarted after a renewal) when its cluster or the app stops is stopped once it is up. */
  private stopStarting(match: (key: string) => boolean): void {
    for (const [key, pending] of this.starting) {
      if (match(key)) void pending.then((live) => this.kill(live), () => {});
    }
  }

  /**
   * Restart every tunnel of one cluster, e.g. after its certificate was renewed: `tsh proxy db` holds the
   * certificate it started with. Each comes back on the same port when it is still free, with the same users,
   * so connections reconnect through it on their next query. Returns how many came back.
   */
  async restartCluster(proxy: string): Promise<number> {
    let n = 0;
    for (const live of [...this.tunnels.values()]) {
      if (live.info.kind !== 'teleport' || !sameProxy(live.info.proxy, proxy) || live.exited) continue;
      const { key, spec } = live;
      const users = [...live.users];
      const port = live.info.port;
      if (this.starting.has(key)) continue;
      // Registered before the old process is gone, so a connection asking for this tunnel meanwhile waits for the
      // restarted one instead of starting a second tunnel on another port.
      const pending = this.kill(live)
        .then(() => this.start(spec, key, port))
        .finally(() => this.starting.delete(key));
      this.starting.set(key, pending);
      try {
        const fresh = await pending;
        for (const user of users) fresh.users.add(user);
        // One that was in its grace period gets a fresh one rather than living forever.
        if (!fresh.users.size) this.scheduleGrace(fresh);
        n++;
      } catch (err) {
        console.warn(`[quiver] teleport: restarting the tunnel for ${spec.kind === 'teleport' ? spec.database : 'a command'} failed: ${(err as Error).message}`);
      }
    }
    if (n) this.opts.onChange();
    return n;
  }

  private async start(spec: TunnelSpec, key: string, preferredPort?: number): Promise<LiveTunnel> {
    const port = preferredPort && (await portIsFree(preferredPort)) ? preferredPort : await freePort();
    let argv: string[];
    let proxy = '';
    if (spec.kind === 'teleport') {
      proxy = await this.opts.requireSession(spec.proxy);
      const tsh = await this.opts.tsh();
      argv = [...tsh.argv, 'proxy', 'db', spec.database, '--tunnel', `--db-user=${spec.dbUser}`, ...(spec.dbName ? [`--db-name=${spec.dbName}`] : []), `--port=${port}`, `--proxy=${proxy}`];
    } else {
      argv = tokenizeShell(spec.command.replaceAll('{port}', String(port)));
      if (!argv.length) throw new QuiverError('INVALID_INPUT', 'Tunnel command is empty');
      if (!spec.command.includes('{port}')) throw new QuiverError('INVALID_INPUT', 'Tunnel command needs a {port} placeholder for the local port');
    }

    const secrets = secretMatcher(resolvedValues(spec));
    const scrub = (text: string) => scrubText(text, secrets);
    let child: ChildProcess;
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: process.env });
    } catch (err) {
      throw new QuiverError('REQUEST_FAILED', scrub(`Could not start tunnel: ${(err as Error).message}`));
    }

    const live: LiveTunnel = {
      key,
      spec,
      info: {
        id: newId(),
        kind: spec.kind,
        proxy,
        target: spec.kind === 'teleport' ? spec.database : (spec.display ?? spec.command),
        dbUser: spec.kind === 'teleport' ? spec.dbUser : null,
        dbName: spec.kind === 'teleport' ? (spec.dbName ?? null) : null,
        port,
        pid: child.pid ?? null,
        startedAt: nowIso(),
      },
      users: new Set(),
      output: [],
      child,
      exited: false,
      ready: Promise.resolve(),
      graceTimer: null,
      loginPrompted: false,
      secrets,
    };
    const push = (line: string) => {
      if (!line.trim()) return;
      live.output.push(line);
      if (live.output.length > OUTPUT_TAIL) live.output.splice(0, live.output.length - OUTPUT_TAIL);
      // tsh logging in by itself has already opened the system browser; stopping it keeps that from repeating on every
      // connection, and the next use goes through Quiver's login instead.
      if (spec.kind === 'teleport' && !live.loginPrompted && isBrowserLoginLine(line)) {
        live.loginPrompted = true;
        console.warn(`[quiver] teleport: the tunnel for ${live.info.target} started a login of its own; stopping it`);
        if (!live.exited) live.child.kill();
        this.opts.onLoginPrompt?.(proxy);
      }
    };
    child.stdout?.on('data', lineSplitter(push));
    child.stderr?.on('data', lineSplitter(push));

    let exitError: QuiverError | null = null;
    const exited = new Promise<never>((_, reject) => {
      child.on('error', (err) => {
        exitError = new QuiverError('REQUEST_FAILED', scrub(`Could not start ${argv[0]}: ${err.message}`));
        reject(exitError);
      });
      child.on('close', (code) => {
        const text = live.output.join('\n');
        const detail = live.output.findLast((l) => /error/i.test(l)) ?? live.output[live.output.length - 1] ?? `exited with code ${code ?? 'null'}`;
        const message = scrub(detail.replace(/^ERROR:\s*/i, ''));
        // What a variable resolved to (a password on the command line, echoed back) is never in the error.
        const output = live.output.map(scrub);
        exitError = live.loginPrompted || isLoginRequiredMessage(text)
          ? new QuiverError('TELEPORT_LOGIN_REQUIRED', `Teleport tunnel for ${live.info.target} could not start: ${message}`, { output, proxy })
          : new QuiverError('REQUEST_FAILED', `Tunnel for ${live.info.target} exited: ${message}`, { output, code, proxy });
        reject(exitError);
      });
    });
    exited.catch(() => {});

    live.ready = Promise.race([waitForPort(port, this.opts.readyTimeoutMs ?? 20_000), exited]).catch((err) => {
      throw exitError ?? err;
    });
    this.tunnels.set(key, live);
    this.opts.onChange();

    child.on('close', () => {
      live.exited = true;
      if (live.graceTimer) clearTimeout(live.graceTimer);
      if (this.tunnels.get(key) === live) this.tunnels.delete(key);
      this.opts.onChange();
    });

    try {
      await live.ready;
    } catch (err) {
      if (!live.exited) child.kill();
      throw err;
    }
    return live;
  }

  private kill(live: LiveTunnel): Promise<void> {
    if (live.graceTimer) clearTimeout(live.graceTimer);
    live.graceTimer = null;
    if (this.tunnels.get(live.key) === live) this.tunnels.delete(live.key);
    if (live.exited) {
      this.opts.onChange();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(force);
        resolve();
      };
      const force = setTimeout(() => {
        live.child.kill('SIGKILL');
        setTimeout(done, 200);
      }, 3000);
      live.child.once('close', done);
      live.child.kill();
    });
  }
}

function toInfo(live: LiveTunnel): TeleportTunnel {
  return { ...live.info, users: [...live.users], output: [...live.output] };
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** Whether 127.0.0.1:<port> can be listened on right now. */
function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

export function probePort(port: number, timeoutMs = 700): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    const finish = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probePort(port)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new QuiverError('REQUEST_FAILED', `Tunnel did not open port ${port} within ${Math.round(timeoutMs / 1000)}s`);
}
