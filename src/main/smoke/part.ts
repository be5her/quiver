import { promises as fs } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import type { AutoRunKind, Environment, PendingApproval, WorkspaceInfo } from '@quiver/core';
import type { Host } from '../host';
import type { Fixtures } from './fixtures';

/** What an MCP call answers, as far as the checks read it. */
export interface RpcResult {
  result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean };
  error?: unknown;
}

/** Everything a part gets for its host checks: the host, the shared workspace and the local fakes. */
export interface SmokeContext {
  host: Host;
  /** Record a check; `detail` is printed with it. */
  check: (name: string, ok: boolean, detail?: unknown) => void;
  /** Invoke a command as the UI; throws when it fails. */
  run: <T>(id: string, input: unknown, workspaceId: string | null) => Promise<T>;
  /** The workspace every part works in, a fresh temporary folder. */
  ws: WorkspaceInfo;
  folder: string;
  /** A second temporary folder for parts that need one outside the workspace. */
  hooksFolder: string;
  /** The active environment "local": baseUrl points at the echo server, token is the secret "s3cret". */
  env: Environment;
  /** The port of Quiver's own MCP server for this run. */
  mcpPort: number;
  /** One stateless MCP request to Quiver's own server for the workspace. */
  rpc: (method: string, params: unknown) => Promise<RpcResult>;
  /** A request with headers of its own, as one particular agent; gives back the session id the server handed out, if any. */
  agentRpc: (headers: Record<string, string>, method: string, params: unknown) => Promise<string | null>;
  /** The tool names Quiver's MCP server lists. */
  toolNames: string[];
  fixtures: Fixtures;
}

/** What a part gets for its UI checks, which only run with QUIVER_SMOKE_SHOTS. */
export interface UiContext {
  win: BrowserWindow;
  /** Run code in the renderer and get its result. */
  js: (code: string) => Promise<unknown>;
  wait: (ms: number) => Promise<void>;
  /** Capture the window into `<QUIVER_SMOKE_SHOTS>/<name>.png`. */
  shot: (name: string) => Promise<void>;
}

/** What a part hands back after its host checks; each hook runs in its own phase, in part order. */
export interface PartHooks {
  /** Once the renderer has loaded, with or without screenshots. */
  renderer?: (win: BrowserWindow) => Promise<void>;
  /** With QUIVER_SMOKE_SHOTS: drive the UI and capture screenshots. */
  ui?: (u: UiContext) => Promise<void>;
  /** After every part's UI checks, for checks that must wait until the UI is done with the state. */
  after?: () => Promise<void>;
}

export interface SmokePart {
  /** The name used to pick it: `npm run smoke -- <name>`. Same as the file name. */
  name: string;
  /** One line for `npm run smoke -- --list`. */
  summary: string;
  /** The host checks; runs first. */
  run: (t: SmokeContext) => Promise<PartHooks | void>;
}

export function definePart(part: SmokePart): SmokePart {
  return part;
}

/** One file of a part split across files, so parallel work on a module touches different files. */
export type SmokeSection = (t: SmokeContext) => Promise<PartHooks | void>;

/** Run a part's sections in order and chain their hooks, each phase in the same order. */
export async function runSections(t: SmokeContext, sections: SmokeSection[]): Promise<PartHooks> {
  const all: PartHooks[] = [];
  for (const section of sections) {
    const hooks = await section(t);
    if (hooks) all.push(hooks);
  }
  const chain = <K extends keyof PartHooks>(key: K): PartHooks[K] | undefined => {
    const fns = all.map((h) => h[key]).filter((f): f is NonNullable<PartHooks[K]> => Boolean(f));
    if (!fns.length) return undefined;
    return (async (arg: never) => {
      for (const fn of fns) await (fn as (a: never) => Promise<void>)(arg);
    }) as PartHooks[K];
  };
  return { renderer: chain('renderer'), ui: chain('ui'), after: chain('after') };
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createTcpServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export function processAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Poll until the predicate holds or the time is up; resolves to whether it held. */
export async function until(predicate: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await predicate()) return true;
  return Boolean(await predicate());
}

/**
 * A project of its own in a fresh temporary folder, for what happens when a workspace opens: `plant` writes an item
 * straight into `.quiver/<collection>/` as a cloned repository would ship it, `reopen` closes and opens the folder as
 * the user does, and `asAgent` runs a command as an agent with mutations allowed. `dispose` closes and removes it.
 */
export async function scratchProject(t: SmokeContext, name: string) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), `quiver-smoke-${name}-`));
  let open: WorkspaceInfo | null = null;
  const opened = new Set<string>([folder]);
  const close = async () => {
    if (open) await t.run('workspace.close', { id: open.id }, null);
    open = null;
  };
  return {
    folder,
    async plant<T extends { id: string }>(collection: string, item: T): Promise<void> {
      await fs.mkdir(path.join(folder, '.quiver', collection), { recursive: true });
      await fs.writeFile(path.join(folder, '.quiver', collection, `${item.id}.json`), JSON.stringify(item, null, 2));
    },
    async reopen(): Promise<WorkspaceInfo> {
      await close();
      open = await t.run<WorkspaceInfo>('workspace.open', { path: folder }, null);
      opened.add(open.path);
      return open;
    },
    async asAgent(id: string, input: unknown): Promise<{ ok: boolean; error?: string }> {
      const before = structuredClone(t.host.config.get().mcp);
      await t.run('config.update', { patch: { mcp: { ...before, permissions: { mode: 'allow', rules: [] } } } }, null);
      try {
        const out = await t.host.invoke(id, input, { caller: 'mcp', workspaceId: open?.id ?? null });
        return out.ok ? { ok: true } : { ok: false, error: out.error.message };
      } finally {
        await t.run('config.update', { patch: { mcp: before } }, null);
      }
    },
    /** The keys (and hashes) this machine's auto-run approvals hold for items of this project, and whether `text` appears in the file. */
    async approvals(text?: string): Promise<{ keys: string[]; entries: Record<string, string>; leaks: boolean }> {
      const raw = await fs.readFile(path.join(t.host.api.dataDir ?? '', 'auto-run-approvals.json'), 'utf8').catch(() => '{}');
      const approved = (JSON.parse(raw) as { approved?: Record<string, string> }).approved ?? {};
      if (!open) return { keys: [], entries: {}, leaks: false };
      const prefix = `${open.id}:`;
      const entries = Object.fromEntries(Object.entries(approved).filter(([k]) => k.startsWith(prefix)));
      return { keys: Object.keys(entries), entries, leaks: Boolean(text) && raw.includes(text!) };
    },
    async dispose(): Promise<void> {
      await close().catch(() => {});
      // Leave no temporary folder among the recent workspaces.
      for (const where of opened) await t.run('workspace.forgetRecent', { path: where }, null).catch(() => {});
      await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/** What a command answered, as the secret binding checks read it: ok, or the error's code, message and `details.reason`. */
export interface Outcome {
  ok: boolean;
  code?: string;
  message?: string;
  reason?: unknown;
  result?: unknown;
}

/** Invoke a command as `caller` without throwing; an `mcp` call with `allowMutations` runs with agent mutations allowed. */
export async function outcomeOf(t: SmokeContext, id: string, input: unknown, caller: 'ui' | 'mcp' = 'ui', allowMutations = false): Promise<Outcome> {
  const before = structuredClone(t.host.config.get().mcp);
  if (allowMutations) await t.run('config.update', { patch: { mcp: { ...before, permissions: { mode: 'allow', rules: [] } } } }, null);
  try {
    const out = await t.host.invoke(id, input, { caller, workspaceId: t.ws.id });
    return out.ok ? { ok: true, result: out.result } : { ok: false, code: out.error.code, message: out.error.message, reason: (out.error.details as { reason?: unknown } | undefined)?.reason };
  } finally {
    if (allowMutations) await t.run('config.update', { patch: { mcp: before } }, null);
  }
}

/**
 * An agent's call with the permissions set to ask about every change: what it answered, and whether the user was asked
 * at all (a prompt that shows up is denied, so the call ends). For a refusal that must come before the prompt.
 */
export async function askedOutcome(t: SmokeContext, id: string, input: unknown, workspaceId: string = t.ws.id): Promise<Outcome & { asked: boolean }> {
  const before = structuredClone(t.host.config.get().mcp);
  await t.run('config.update', { patch: { mcp: { ...before, permissions: { mode: 'ask', rules: [] } } } }, null);
  try {
    let asked = false;
    const call = t.host.invoke(id, input, { caller: 'mcp', workspaceId });
    let done = false;
    void call.finally(() => (done = true));
    await until(async () => {
      if (done) return true;
      const pending = (await t.run<PendingApproval[]>('mcp.approval.list', {}, null)).filter((p) => p.commandId === id);
      for (const p of pending) {
        asked = true;
        await t.run('mcp.approval.respond', { id: p.id, choice: 'deny' }, null).catch(() => {});
      }
      return pending.length > 0;
    }, 5000);
    const out = await call;
    return { asked, ...(out.ok ? { ok: true, result: out.result } : { ok: false, code: out.error.code, message: out.error.message, reason: (out.error.details as { reason?: unknown } | undefined)?.reason }) };
  } finally {
    await t.run('config.update', { patch: { mcp: before } }, null);
  }
}

/** The connection ids this machine has bound a stored secret of this kind to, in the shared workspace (see `bindSecret`). */
export async function secretBindings(t: SmokeContext, kind: Extract<AutoRunKind, 'db-secret' | 'logs-secret' | 'metabase-secret' | 'queue-secret'>): Promise<string[]> {
  return (await t.host.api.autoRun?.list(t.ws, kind)) ?? [];
}

/** Rewrite a committed item on disk as a pull would (with a new `updatedAt` when it has one), and wait until the store reads it back. */
export async function pullChange(t: SmokeContext, collection: string, id: string, change: Record<string, unknown>, read: () => Promise<boolean>): Promise<boolean> {
  const file = path.join(t.folder, '.quiver', collection, `${id}.json`);
  const item = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
  await fs.writeFile(file, JSON.stringify({ ...item, ...change, ...('updatedAt' in item ? { updatedAt: new Date(Date.now() + 1000).toISOString() } : {}) }, null, 2));
  return until(read, 5000);
}
