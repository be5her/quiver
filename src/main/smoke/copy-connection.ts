import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ConnectionCopyResult, WorkspaceInfo } from '@quiver/core';
import { scratchProject, until, type Outcome, type SmokeContext, type UiContext } from './part';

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

export type ScratchProject = Awaited<ReturnType<typeof scratchProject>>;

/** Invoke a command in any workspace without throwing. */
export async function outcomeIn(t: SmokeContext, workspaceId: string, id: string, input: unknown, caller: 'ui' | 'mcp' = 'ui'): Promise<Outcome> {
  const out = await t.host.invoke(id, input, { caller, workspaceId });
  return out.ok ? { ok: true, result: out.result } : { ok: false, code: out.error.code, message: out.error.message, reason: (out.error.details as { reason?: unknown } | undefined)?.reason };
}

/** Every file under a project's `.quiver` folder, by its path in it, the per-machine ones under `local/` too. */
export async function quiverFiles(folder: string): Promise<Record<string, string>> {
  const root = path.join(folder, '.quiver');
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(root, file).replace(/\\/g, '/')] = await fs.readFile(file, 'utf8').catch(() => '');
  }
  return out;
}

const committed = (files: Record<string, string>, collection: string) => Object.entries(files).filter(([name]) => name.startsWith(`${collection}/`));

/**
 * What a copy does in every module: a preview writes nothing, the copy lands in the other workspace under a new id with
 * the source untouched, the secret goes along only when asked with the preview's fingerprint (then works there, is in no file and no answer), a taken
 * name gets a number, and agents are refused.
 */
export async function copyChecks(t: SmokeContext, s: CopySubject): Promise<void> {
  const { check, run, ws, folder } = t;
  const target = await scratchProject(t, `copy-${s.label}`);
  try {
    const there = await target.reopen();
    const sourceFile = path.join(folder, '.quiver', s.collection, `${s.id}.json`);
    const before = await fs.readFile(sourceFile, 'utf8');
    const sourceIds = async () => committed(await quiverFiles(folder), s.collection).map(([name]) => name).sort();
    const idsBefore = await sourceIds();
    const copy = (input: Record<string, unknown>) => run<ConnectionCopyResult>(s.command, { id: s.id, workspaceId: there.id, ...input }, ws.id);

    const preview = await copy({ preview: true, copySecret: true });
    const afterPreview = committed(await quiverFiles(target.folder), s.collection).length;
    check(
      `${s.label} copy: a preview says where the stored secret would go and writes nothing`,
      !preview.copied && preview.id === null && preview.name === s.name && preview.secret.state === 'available' && preview.secret.address === s.address && preview.secret.addressHere === null && preview.secret.differs.length === 0 && Boolean(preview.fingerprint) && afterPreview === 0 && !JSON.stringify(preview).includes(s.secret),
      { preview, afterPreview },
    );

    const plain = await copy({});
    const files = await quiverFiles(target.folder);
    const stored = JSON.parse(files[`${s.collection}/${plain.id}.json`] ?? '{}') as Record<string, unknown>;
    const source = JSON.parse(before) as Record<string, unknown>;
    const sameValues = Object.keys(source).every((k) => ['id', 'createdAt', 'updatedAt'].includes(k) || JSON.stringify(source[k]) === JSON.stringify(stored[k]));
    const plainUse = await s.use(plain.id!, there.id);
    check(
      `${s.label} copy: the connection lands in the other workspace under a new id with the same values and without the secret, and the source is untouched`,
      plain.copied && Boolean(plain.id) && plain.id !== s.id && stored['id'] === plain.id && sameValues && plain.secret.state === 'available' && !plainUse.ok &&
        !Object.keys(files).some((name) => name.startsWith('local/') && files[name]!.includes(plain.id!)) &&
        (await target.approvals()).keys.length === 0 &&
        (await fs.readFile(sourceFile, 'utf8')) === before && (await sourceIds()).join() === idsBefore.join(),
      { plain, stored, plainUse },
    );

    const full = await copy({ copySecret: true, fingerprint: preview.fingerprint });
    const fullUse = await s.use(full.id!, there.id);
    const agentUse = await outcomeIn(t, there.id, s.command.replace(/copy$/, 'get'), { id: full.id }, 'mcp');
    const leaks = Object.entries(await quiverFiles(target.folder)).filter(([, text]) => text.includes(s.secret)).map(([name]) => name);
    check(
      `${s.label} copy: with the box ticked the secret goes along encrypted and bound to its address and works there; it is in no file of the project, no answer and nothing an agent reads`,
      full.copied && full.secret.state === 'copied' && fullUse.ok && leaks.length === 0 && !JSON.stringify(full).includes(s.secret) && agentUse.ok && !JSON.stringify(agentUse).includes(s.secret) &&
        (await target.approvals()).keys.length === 1 && (await target.approvals()).keys[0]!.endsWith(`-secret:${full.id}`),
      { full, fullUse: fullUse.ok ? 'ok' : fullUse, leaks, agentUse: agentUse.ok ? 'ok' : agentUse, approvals: (await target.approvals()).keys },
    );
    check(`${s.label} copy: a name taken there gets a number, and the connection that had it stays as it was`, full.name === `${s.name} (2)` && (await quiverFiles(target.folder))[`${s.collection}/${plain.id}.json`] === files[`${s.collection}/${plain.id}.json`], { name: full.name });

    const count = committed(await quiverFiles(target.folder), s.collection).length;
    const moved = await outcomeIn(t, ws.id, s.command, { id: s.id, workspaceId: there.id, copySecret: true, fingerprint: 'of something else' });
    const unseen = await outcomeIn(t, ws.id, s.command, { id: s.id, workspaceId: there.id, copySecret: true });
    const self = await outcomeIn(t, ws.id, s.command, { id: s.id, workspaceId: ws.id });
    const closed = await outcomeIn(t, ws.id, s.command, { id: s.id, workspaceId: 'nope' });
    const gone = await outcomeIn(t, ws.id, s.command, { id: 'nope', workspaceId: there.id });
    // An agent, also one allowed every change, and one bound to the other workspace: never a tool, never run.
    const tool = s.command.replace(/\./g, '_');
    const called = await t.rpc('tools/call', { name: tool, arguments: { id: s.id, workspaceId: there.id, copySecret: true } });
    const mcp = structuredClone(t.host.config.get().mcp);
    await run('config.update', { patch: { mcp: { ...mcp, permissions: { mode: 'allow', rules: [{ match: s.command, action: 'allow' }] } } } }, null);
    let agents: Outcome[];
    try {
      agents = [await outcomeIn(t, ws.id, s.command, { id: s.id, workspaceId: there.id, copySecret: true }, 'mcp'), await outcomeIn(t, ws.id, s.command, { id: s.id, workspaceId: there.id, preview: true }, 'mcp'), await outcomeIn(t, there.id, s.command, { id: full.id, workspaceId: ws.id }, 'mcp')];
    } finally {
      await run('config.update', { patch: { mcp } }, null);
    }
    const countAfter = committed(await quiverFiles(target.folder), s.collection).length;
    check(
      `${s.label} copy: agents have no such tool and are refused whatever the permissions; a copy other than the one previewed, the secret without a preview, the same workspace, a closed one and a missing connection are refused too, and nothing is written`,
      !t.toolNames.includes(tool) && (Boolean(called.error) || called.result?.isError === true) && agents.every((o) => !o.ok && o.code === 'INVALID_INPUT' && /not to agents/.test(o.message ?? '')) &&
        moved.code === 'CONFLICT' && moved.reason === 'target-changed' && unseen.code === 'INVALID_INPUT' && unseen.reason === 'fingerprint-required' && self.code === 'INVALID_INPUT' && closed.code === 'NOT_FOUND' && gone.code === 'NOT_FOUND' && countAfter === count && (await sourceIds()).join() === idsBefore.join(),
      { called: called.error ?? called.result?.content?.[0]?.text, agents, moved, unseen, self, closed, gone, count, countAfter },
    );
  } finally {
    await target.dispose();
  }
}

/** Open a connection's right-click menu and wait for it. `row` is an expression for its sidebar row. */
export async function openRowMenu(u: UiContext, row: string): Promise<void> {
  await u.js(`${row}?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 220 }))`);
  await until(async () => (await u.js(`Boolean(document.querySelector('[data-testid=context-menu]'))`)) === true, 3000);
}

const DIALOG = '[data-testid=copy-connection-dialog]';

/** The text of an element of the copy dialog, or null. */
export const dialogText = (u: UiContext, testId: string) => u.js(`document.querySelector('${DIALOG} [data-testid=${testId}]')?.textContent.trim().replace(/\\s+/g, ' ') ?? null`) as Promise<string | null>;

/** The dialog's preview has loaded: Copy can be pressed. */
export const dialogReady = (u: UiContext) => until(async () => (await u.js(`document.querySelector('${DIALOG} [data-testid=copy-connection-submit]')?.disabled === false`)) === true, 6000);

/** Pick a workspace in the dialog, which starts on the first one open, and wait for what a copy into it would do. */
export async function pickTarget(u: UiContext, workspace: WorkspaceInfo): Promise<boolean> {
  await dialogReady(u);
  await u.js(`(() => { const s = document.querySelector('${DIALOG} [data-testid=copy-connection-target]'); if (!s) return; s.value = ${JSON.stringify(workspace.id)}; for (const e of ['input', 'change']) s.dispatchEvent(new Event(e, { bubbles: true })); })()`);
  const picked = await until(async () => (await u.js(`document.querySelector('${DIALOG}')?.textContent.includes(${JSON.stringify(workspace.path)}) ?? false`)) === true, 3000);
  return (await dialogReady(u)) && picked;
}

/**
 * "Copy to workspace…" in a module's sidebar: off with the reason while no other workspace is open, then the dialog
 * with the secret's box unticked, and a copy with it ticked that works in the other workspace.
 */
export async function copyDialogChecks(t: SmokeContext, u: UiContext, s: CopySubject & { row: string; shot: string }): Promise<void> {
  const { check, run, ws } = t;
  const { js, wait, shot } = u;
  const item = `document.querySelector('[data-testid=copy-connection-menu]')`;
  const tabs = async (count: number) => until(async () => (await js(`document.querySelectorAll('[data-testid=workspace-tab]').length`)) === count, 5000);
  // In a whole run other parts keep workspaces open: closed for the look at the menu, then opened again in their order.
  const others = (await run<WorkspaceInfo[]>('workspace.list', {}, null)).filter((w) => w.id !== ws.id);
  let alone: { disabled: boolean; text: string } | null = null;
  let single = false;
  try {
    for (const w of others) await run('workspace.close', { id: w.id }, null);
    single = await tabs(1);
    await openRowMenu(u, s.row);
    alone = (await js(`(() => { const i = ${item}; return i && { disabled: i.disabled, text: i.textContent.trim() }; })()`)) as { disabled: boolean; text: string } | null;
    await js(`document.querySelector('[data-testid=context-menu]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  } finally {
    for (const w of others) await run('workspace.open', { path: w.path }, null);
  }
  check(`ui: ${s.label}: with no other workspace open, Copy to workspace… is off and says why`, single && alone?.disabled === true && alone.text.includes('Copy to workspace…') && alone.text.includes('Open another workspace first'), { single, others: others.length, alone });

  const target = await scratchProject(t, `copy-${s.label}-ui`);
  try {
    const there = await target.reopen();
    await tabs(others.length + 2);
    await openRowMenu(u, s.row);
    await js(`${item}?.click()`);
    const ready = await pickTarget(u, there);
    const shown = (await js(
      `(() => { const d = document.querySelector('${DIALOG}'); return d && { options: [...d.querySelectorAll('[data-testid=copy-connection-target] option')].map((o) => o.value), ticked: d.querySelector('[data-testid=copy-connection-secret]')?.checked ?? null, text: d.textContent }; })()`,
    )) as { options: string[]; ticked: boolean | null; text: string } | null;
    await js(`document.querySelector('${DIALOG} [data-testid=copy-connection-secret]')?.click()`);
    await until(async () => ((await dialogText(u, 'copy-connection-address')) ?? '').includes(s.address), 2000);
    const address = await dialogText(u, 'copy-connection-address');
    // Opening the other workspace applied the system theme again; the light shot wants light.
    await js(`document.documentElement.classList.remove('dark')`);
    await wait(200);
    await shot(`${s.shot}-light`);
    await js(`document.documentElement.classList.add('dark')`);
    await wait(200);
    await shot(`${s.shot}-dark`);
    await js(`document.documentElement.classList.remove('dark')`);
    await js(`document.querySelector('${DIALOG} [data-testid=copy-connection-submit]')?.click()`);
    const closed = await until(async () => (await js(`!document.querySelector('${DIALOG}')`)) === true, 5000);
    const list = await run<{ id: string; name: string }[]>(s.command.replace(/copy$/, 'list'), {}, there.id);
    const use = list[0] ? await s.use(list[0].id, there.id) : null;
    check(
      `ui: ${s.label}: the dialog offers the other open workspaces, with the secret's box unticked until the user ticks it, names the address it is for, and Copy puts a working connection there`,
      ready && shown?.options.join() === [...others.map((w) => w.id), there.id].join() && shown.ticked === false && !shown.text.includes(s.secret) && Boolean(address?.includes(s.address)) && closed && list.length === 1 && list[0]!.name === s.name && use?.ok === true,
      { ready, shown, address, closed, list: list.map((c) => c.name), use: use?.ok ? 'ok' : use, workspace: ws.id },
    );
  } finally {
    await target.dispose();
    await tabs(others.length + 1);
  }
}
