import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ConnectionCopyResult } from '@quiver/core';
import { scratchProject, type Outcome, type SmokeContext, type UiContext } from './part';

/** One module's connection to copy, for the checks Databases, Metabase and Logs share. */
export interface CopySubject {
  /** How the checks start: `db`, `metabase`, `logs`. */
  label: string;
  /** `db.connection.copy`… */
  command: string;
  collection: string;
  /** A connection of the shared workspace with a stored secret. */
  id: string;
  name: string;
  /** The stored secret in plain text, which must never show up in a file or an answer. */
  secret: string;
  /** Where the preview must say the secret goes. */
  address: string;
  /** Whether the connection of that workspace works with its stored secret. */
  use: (id: string, workspaceId: string) => Promise<Outcome>;
}

/** Invoke a command in any workspace without throwing. */
export async function outcomeIn(t: SmokeContext, workspaceId: string, id: string, input: unknown, caller: 'ui' | 'mcp' = 'ui'): Promise<Outcome> {
  const out = await t.host.invoke(id, input, { caller, workspaceId });
  return out.ok ? { ok: true, result: out.result } : { ok: false, code: out.error.code, message: out.error.message, reason: (out.error.details as { reason?: unknown } | undefined)?.reason };
}

/** Run `work` with agents allowed every change, for what they are refused all the same; the permissions go back after. */
export async function withAgentsAllowed<T>(t: SmokeContext, work: () => Promise<T>): Promise<T> {
  const mcp = structuredClone(t.host.config.get().mcp);
  await t.run('config.update', { patch: { mcp: { ...mcp, permissions: { mode: 'allow', rules: [] } } } }, null);
  try {
    return await work();
  } finally {
    await t.run('config.update', { patch: { mcp } }, null);
  }
}

/** Every file under a project's `.quiver` folder, by its path in it, the per-machine ones under `local/` too. */
async function quiverFiles(folder: string): Promise<Record<string, string>> {
  const root = path.join(folder, '.quiver');
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(root, file).replace(/\\/g, '/')] = await fs.readFile(file, 'utf8').catch(() => '');
  }
  return out;
}

/**
 * What a copy does in every module: a preview writes nothing, a copy leaves the secret behind unless it is asked for
 * with the preview's fingerprint, then the secret works there and is in no file and no answer; agents are refused.
 * When a secret stays behind, and the CONFLICT of a stale preview, are unit-tested (`packages/modules/src/copy-connection.test.ts`).
 */
export async function copyChecks(t: SmokeContext, s: CopySubject): Promise<void> {
  const { check, run, ws } = t;
  const target = await scratchProject(t, `copy-${s.label}`);
  try {
    const there = await target.reopen();
    const copy = (input: Record<string, unknown>) => run<ConnectionCopyResult>(s.command, { id: s.id, workspaceId: there.id, ...input }, ws.id);
    const copies = async () => Object.keys(await quiverFiles(target.folder)).filter((name) => name.startsWith(`${s.collection}/`)).length;

    const preview = await copy({ preview: true, copySecret: true });
    const afterPreview = await copies();
    const plain = await copy({});
    const keptBack = !Object.entries(await quiverFiles(target.folder)).some(([name, text]) => name.startsWith('local/') && text.includes(plain.id!)) && (await target.approvals()).keys.length === 0;
    const full = await copy({ copySecret: true, fingerprint: preview.fingerprint });
    const use = await s.use(full.id!, there.id);
    const agentRead = await outcomeIn(t, there.id, s.command.replace(/copy$/, 'get'), { id: full.id }, 'mcp');
    const leaks = Object.entries(await quiverFiles(target.folder)).filter(([, text]) => text.includes(s.secret)).map(([name]) => name);
    const bound = (await target.approvals()).keys;
    check(
      `${s.label} copy: a preview names the address and writes nothing, a copy leaves the secret behind unless asked for it, and then it is encrypted, bound to its address and works there, in no file, answer or agent read`,
      !preview.copied && preview.secret.state === 'available' && preview.secret.address === s.address && afterPreview === 0 && plain.copied && plain.id !== s.id && keptBack &&
        full.secret.state === 'copied' && use.ok && agentRead.ok && leaks.length === 0 && ![preview, plain, full, agentRead].some((answer) => JSON.stringify(answer).includes(s.secret)) &&
        bound.length === 1 && bound[0]!.endsWith(`-secret:${full.id}`),
      { preview, afterPreview, plain, keptBack, full, use: use.ok ? 'ok' : use, agentRead: agentRead.ok ? 'ok' : agentRead, leaks, bound },
    );

    const before = await copies();
    const unseen = await outcomeIn(t, ws.id, s.command, { id: s.id, workspaceId: there.id, copySecret: true });
    // With every change allowed, from this workspace and as one bound to the other.
    const agents = await withAgentsAllowed(t, async () => [
      await outcomeIn(t, ws.id, s.command, { id: s.id, workspaceId: there.id, copySecret: true, fingerprint: preview.fingerprint }, 'mcp'),
      await outcomeIn(t, there.id, s.command, { id: full.id, workspaceId: ws.id }, 'mcp'),
    ]);
    const after = await copies();
    check(
      `${s.label} copy: agents have no such tool and are refused with every change allowed, the secret does not go without a preview, and nothing is written`,
      !t.toolNames.includes(s.command.replace(/\./g, '_')) && agents.every((o) => !o.ok && o.reason === 'hidden') && unseen.reason === 'fingerprint-required' && after === before,
      { agents, unseen, before, after },
    );
  } finally {
    await target.dispose();
  }
}

/**
 * "Copy to workspace…" in a connection's menu: the dialog with the secret's box unticked, and a copy with it ticked
 * that works in the other workspace. `row` is an expression for the connection's sidebar row.
 */
export async function copyDialogChecks(t: SmokeContext, u: UiContext, s: CopySubject & { row: string; shot: string }): Promise<void> {
  const { js, see, shot } = u;
  const dialog = `document.querySelector('[data-testid=copy-connection-dialog]')`;
  const part = (name: string) => `${dialog}?.querySelector('[data-testid=copy-connection-${name}]')`;
  const target = await scratchProject(t, `copy-${s.label}-ui`);
  const there = await target.reopen();
  const tab = `document.querySelector('[data-testid=workspace-tab][data-drag-id="${there.id}"]')`;
  try {
    await see(`Boolean(${tab})`);
    await js(`${s.row}?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 220 }))`);
    await see(`document.querySelector('[data-testid=copy-connection-menu]')?.disabled === false`);
    await js(`document.querySelector('[data-testid=copy-connection-menu]')?.click()`);
    // Copy is off while what it would do is being worked out. The dialog starts on the first workspace open, which may be another part's.
    const ready = `${part('submit')}?.disabled === false`;
    await see(ready);
    await js(`(() => { const select = ${part('target')}; if (!select) return; select.value = ${JSON.stringify(there.id)}; for (const e of ['input', 'change']) select.dispatchEvent(new Event(e, { bubbles: true })); })()`);
    const picked = await see(`${dialog}?.textContent.includes(${JSON.stringify(there.path)}) && ${ready}`);
    const ticked = await js(`${part('secret')}?.checked ?? null`);
    await js(`${part('secret')}?.click()`);
    const addressed = await see(`${part('address')}?.textContent.includes(${JSON.stringify(s.address)})`);
    await shot(s.shot);
    await js(`${part('submit')}?.click()`);
    const closed = await see(`!${dialog}`);
    const [made] = await t.run<{ id: string; name: string }[]>(s.command.replace(/copy$/, 'list'), {}, there.id);
    const use = made ? await s.use(made.id, there.id) : null;
    t.check(
      `ui: ${s.label}: Copy to workspace… leaves the secret's box unticked until the user ticks it, names the address it is for, and puts a working connection there`,
      picked && ticked === false && addressed && closed && made?.name === s.name && use?.ok === true,
      { picked, ticked, addressed, closed, made, use: use?.ok ? 'ok' : use },
    );
  } finally {
    await target.dispose();
    await see(`!${tab}`);
  }
}
