import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentActivityEntry, AgentPermissionRule, GlobalConfig, LogsConnectionSummary, PendingApproval, TodoItem } from '@quiver/core';
import { until, type SmokeContext, type SmokeSection } from '../../part';

export interface CallResult {
  isError: boolean;
  value: unknown;
  /** The error's code, when the call failed with one. */
  code?: string;
  /** The refusal's details, when the call was refused. */
  details?: { reason?: string; action?: string; rule?: AgentPermissionRule; level?: string };
}

/** Agents calling Quiver's own MCP server over HTTP by name, and the user's side: the permissions and the approvals waiting. */
export function agentClients(t: SmokeContext) {
  const { host, run, folder, mcpPort, agentRpc } = t;
  const post = async (headers: Record<string, string>, method: string, params: unknown, workspace = folder) => {
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp?workspace=${encodeURIComponent(workspace)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: { content?: { text: string }[]; isError?: boolean; tools?: { name: string }[] }; error?: { data?: { code?: string } } };
    return { status: res.status, ...body };
  };
  const pending = () => run<PendingApproval[]>('mcp.approval.list', {}, null);
  return {
    post,
    pending,
    /** A session id for an agent of this name, from the MCP handshake. */
    session: async (name: string) => ({ 'mcp-session-id': (await agentRpc({}, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1.0' } })) ?? '' }),
    async call(headers: Record<string, string>, name: string, args: unknown): Promise<CallResult> {
      const { result } = await post(headers, 'tools/call', { name, arguments: args });
      let value: unknown = result?.content?.[0]?.text ?? 'null';
      try {
        value = JSON.parse(value as string);
      } catch {
        // Plain text.
      }
      const error = value as { code?: string; details?: CallResult['details'] } | null;
      return { isError: result?.isError === true, value, code: error?.code, details: error?.details };
    },
    toolNames: async (headers: Record<string, string> = {}) => ((await post(headers, 'tools/list', {})).result?.tools ?? []).map((x) => x.name),
    setMcp: (patch: Partial<GlobalConfig['mcp']>) => run('config.update', { patch: { mcp: { ...host.config.get().mcp, ...patch } } }, null),
    /** The approval this command waits for, once it does. */
    async nextPending(commandId: string): Promise<PendingApproval> {
      let found: PendingApproval | undefined;
      await until(async () => Boolean((found = (await pending()).find((p) => p.commandId === commandId))));
      if (!found) throw new Error(`${commandId} never waited for an approval`);
      return found;
    },
    answer: (approval: PendingApproval, choice: 'once' | 'session' | 'always' | 'deny') => run<{ level?: string }>('mcp.approval.respond', { id: approval.id, choice }, null),
    /** Back to the permissions as they were, with nothing left waiting. */
    async restore(initial: GlobalConfig['mcp']): Promise<void> {
      await run('config.update', { patch: { mcp: { ...host.config.get().mcp, permissions: initial.permissions, paused: false, allowMutating: initial.allowMutating } } }, null);
      for (const p of await pending()) await run('mcp.approval.respond', { id: p.id, choice: 'deny' }, null).catch(() => {});
    },
  };
}

/** The user's controls over agents, none of which is theirs to use. */
const CONTROLS: [id: string, input: unknown][] = [
  ['mcp.approval.respond', { choice: 'once' }],
  ['mcp.approval.clearGrants', {}],
  ['mcp.pause', { paused: true }],
  ['mcp.permissions.setMode', { mode: 'allow' }],
  ['mcp.permissions.setRule', { level: 'global', match: '*', action: 'allow' }],
  ['mcp.permissions.setWorkspace', { rules: [{ match: '*', action: 'allow' }] }],
  ['mcp.activity.list', {}],
  ['mcp.recording.start', {}],
  ['mcp.recording.save', { path: path.join(os.tmpdir(), 'quiver-smoke-agent-recording.json') }],
  ['config.update', { patch: { mcp: { permissions: { mode: 'allow', rules: [] } } } }],
];

/**
 * Agent permissions on Quiver's own MCP server: the default mode, approvals with each answer, the controls agents cannot
 * reach, pause, workspace rules, folders agents cannot open, and the activity feed; with --shots the approval dialog,
 * the Agent activity tab and pausing from the status bar.
 */
const agents: SmokeSection = async (t) => {
  const { host, check, run, ws, folder } = t;
  const { post, session, call, toolNames, setMcp, pending, nextPending, answer, restore } = agentClients(t);
  const initial = structuredClone(host.config.get().mcp);
  /** Todos this section adds to the shared smoke workspace, removed again at the end so the todo part finds only its own. */
  const added: string[] = [];
  const addTodo = async () => {
    const { id } = await run<TodoItem>('todo.add', { title: 'for an agent to remove' }, ws.id);
    added.push(id);
    return id;
  };
  const todoExists = async (id: string) => (await run<TodoItem[]>('todo.list', {}, ws.id)).some((i) => i.id === id);
  const removeAdded = async () => {
    for (const id of added.splice(0)) if (await todoExists(id)) await run('todo.remove', { id }, ws.id).catch(() => {});
  };

  try {
    const agent = await session('smoke-agent');
    const other = await session('smoke-other');

    // A rules file in the project, as a repository could ship one, is not read: only rules made on this machine count.
    const kept = await addTodo();
    const planted = path.join(folder, '.quiver', 'local', 'agent-permissions.json');
    await fs.mkdir(path.dirname(planted), { recursive: true });
    await fs.writeFile(planted, JSON.stringify({ rules: [{ match: '*', action: 'allow' }] }), 'utf8');
    const byDefault = await call(agent, 'todo_remove', { id: kept });
    await fs.rm(planted, { force: true });
    check(
      'agents: read-only is the default, and refuses a change even with a rules file planted in the project',
      initial.permissions.mode === 'read-only' && initial.permissions.rules.length === 0 && !initial.paused && byDefault.details?.reason === 'read-only' && (await todoExists(kept)),
      { initial, byDefault },
    );

    // ---------- asking: denied, once, until restart, always ----------
    await setMcp({ permissions: { mode: 'ask', rules: [{ match: 'logs.connection.save', action: 'ask' }] } });
    const secret = 'smoke-agent-logs-token';
    const deniedCall = call(agent, 'logs_connection_save', { connection: { kind: 'victorialogs', name: 'smoke agent logs', url: 'http://127.0.0.1:9', auth: 'bearer' }, secret });
    const asked = await nextPending('logs.connection.save');
    await answer(asked, 'deny');
    const denied = await deniedCall;
    check(
      'agents: an asked call waits, naming the agent, the workspace and its arguments with the secret masked, and once denied changes nothing',
      asked.agent.name === 'smoke-agent' && asked.workspace?.id === ws.id && (asked.input as { connection?: { name?: string } }).connection?.name === 'smoke agent logs' && Boolean((asked.input as { secret?: unknown }).secret) && !JSON.stringify(asked).includes(secret) &&
        denied.details?.reason === 'denied' && !(await run<LogsConnectionSummary[]>('logs.connection.list', {}, ws.id)).some((c) => c.name === 'smoke agent logs'),
      { asked, denied },
    );

    const ids = [await addTodo(), await addTodo(), await addTodo(), await addTodo(), await addTodo()];
    const removed = async (id: string, result: CallResult) => !result.isError && !(await todoExists(id));
    const onceCall = call(agent, 'todo_remove', { id: ids[0] });
    const once = await nextPending('todo.remove');
    const reached: string[] = [];
    for (const [id, input] of CONTROLS) if ((await host.invoke(id, { id: once.id, ...(input as object) }, { caller: 'mcp', workspaceId: ws.id })).ok) reached.push(id);
    const listed = (await toolNames()).filter((n) => /^(mcp_(approval|activity|pause|permissions|recording)|config_)/.test(n));
    check(
      'agents: approvals, pause, permissions, activity, the call recorder and the settings are neither tools nor commands for agents',
      reached.length === 0 && listed.length === 0 && (await pending()).length === 1 && !host.config.get().mcp.paused && host.config.get().mcp.permissions.mode === 'ask',
      { reached, listed },
    );
    await answer(once, 'once');
    const onceDone = await removed(ids[0], await onceCall);
    const sessionCall = call(agent, 'todo_remove', { id: ids[1] });
    await answer(await nextPending('todo.remove'), 'session');
    const sessionDone = await removed(ids[1], await sessionCall);
    const grantedDone = await removed(ids[2], await call(agent, 'todo_remove', { id: ids[2] }));
    check('agents: allow once is for one call, the next asks again; allowed until restart lets that agent through without asking', onceDone && sessionDone && grantedDone, { onceDone, sessionDone, grantedDone });

    // A workspace rule asks here, so Always allow writes its rule there, where it beats that one, and nowhere else.
    await run('mcp.permissions.setWorkspace', { rules: [{ match: 'todo.*', action: 'ask' }] }, ws.id);
    await setMcp({ permissions: { mode: 'allow', rules: [] } });
    const alwaysCall = call(other, 'todo_remove', { id: ids[3] });
    const alwaysPending = await nextPending('todo.remove');
    const always = await answer(alwaysPending, 'always');
    const alwaysDone = await removed(ids[3], await alwaysCall);
    const laterDone = await removed(ids[4], await call(other, 'todo_remove', { id: ids[4] }));
    const { workspaceRules, permissions } = host.config.get().mcp;
    check(
      'agents: another agent is still asked, and always allow writes a rule into the workspace whose rule asked, not for every workspace',
      alwaysPending.agent.name === 'smoke-other' && always.level === 'workspace' && alwaysDone && laterDone && (workspaceRules[ws.id] ?? []).some((r) => r.match === 'todo.remove' && r.action === 'allow') && permissions.rules.length === 0,
      { always, alwaysDone, laterDone, workspaceRules: workspaceRules[ws.id], permissions },
    );

    // ---------- pause, and workspace rules over global ones ----------
    host.approvals.clearGrants();
    await run('mcp.permissions.setWorkspace', { rules: [] }, ws.id);
    await setMcp({ permissions: { mode: 'ask', rules: [] } });
    const waitingCall = call(agent, 'todo_remove', { id: kept });
    await nextPending('todo.remove');
    await run('mcp.pause', { paused: true }, null);
    const waiting = await waitingCall;
    const read = await call(agent, 'tools_base64_encode', { text: 'hi' });
    await run('mcp.pause', { paused: false }, null);
    const resumed = await call(agent, 'tools_base64_encode', { text: 'hi' });
    check('agents: pause refuses every call, reads and those already waiting included, until resumed', waiting.details?.reason === 'paused' && read.details?.reason === 'paused' && (await todoExists(kept)) && !resumed.isError, { waiting, read, resumed });

    await setMcp({ permissions: { mode: 'read-only', rules: [{ match: 'todo.*', action: 'deny' }, { match: 'tools.base64.encode', action: 'allow' }] } });
    await run('mcp.permissions.setWorkspace', { rules: [{ match: 'tools.*', action: 'deny' }] }, ws.id);
    const ruled = await toolNames(agent);
    const byWorkspace = await host.invoke('tools.base64.encode', { text: 'hi' }, { caller: 'mcp', workspaceId: ws.id });
    check(
      'agents: a denied tool is not listed, and a workspace deny beats a global allow',
      ruled.includes('db_query_run') && !ruled.some((n) => n.startsWith('todo_') || n.startsWith('tools_')) && !byWorkspace.ok && (byWorkspace.error.details as { level?: string }).level === 'workspace',
      { ruled: ruled.length, byWorkspace },
    );
    await run('mcp.permissions.setWorkspace', { rules: [] }, ws.id);

    // ---------- agents cannot open folders ----------
    // Opening a folder would move every "inside the project" check onto it, so neither the URL nor a tool can do it.
    const stranger = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-smoke-stranger-'));
    try {
      const current = { name: 'workspace_current', arguments: {} };
      const byUrl = [await post({}, 'tools/call', current, stranger), await post({}, 'tools/call', current, '')];
      const gated: Record<string, string | undefined> = {};
      await setMcp({ permissions: { mode: 'read-only', rules: [] } });
      gated.open = (await call(agent, 'workspace_open', { path: folder })).code;
      gated.close = (await call(agent, 'workspace_close', { id: ws.id })).code;
      await setMcp({ permissions: { mode: 'allow', rules: [] } });
      gated.openStranger = (await call(agent, 'workspace_open', { path: stranger })).code;
      const known = await call(agent, 'workspace_open', { path: folder });
      check(
        'agents: neither ?workspace= nor workspace_open, mutations allowed or not, opens a folder the user has not; a read-only agent cannot open or close one at all',
        byUrl.every((r) => r.status === 404 && r.error?.data?.code === 'NOT_FOUND') && JSON.stringify(gated) === JSON.stringify({ open: 'MUTATION_BLOCKED', close: 'MUTATION_BLOCKED', openStranger: 'INVALID_INPUT' }) &&
          (known.value as { id?: string }).id === ws.id && !host.workspaces.list().some((w) => w.path === stranger) && (await fs.readdir(stranger)).length === 0,
        { byUrl, gated, known },
      );
    } finally {
      await fs.rm(stranger, { recursive: true, force: true }).catch(() => {});
    }

    const { calls } = await run<{ calls: AgentActivityEntry[] }>('mcp.activity.list', {}, null);
    const mine = calls.filter((c) => c.agent.name.startsWith('smoke-'));
    check(
      'agents: the activity feed has each call with its agent, tool, workspace and decision, and never its arguments',
      ['approved', 'denied', 'paused', 'refused', 'allowed'].every((d) => mine.some((c) => c.decision === d)) && mine.some((c) => c.tool === 'todo.remove' && c.workspace?.name === ws.name && c.ok) && mine.some((c) => c.tool === 'logs.connection.save') && !JSON.stringify(calls).includes(secret) && !mine.some((c) => 'arguments' in c || 'result' in c),
      mine.map((c) => `${c.agent.name}:${c.tool}:${c.decision}`),
    );
  } finally {
    host.approvals.clearGrants();
    await run('mcp.permissions.setWorkspace', { rules: [] }, ws.id).catch(() => {});
    await restore(initial);
    await removeAdded();
  }

  return {
    ui: async (u) => {
      const { js, see, shot } = u;
      const dialog = '[data-testid=agent-approval]';
      const clickOn = (testId: string) => js(`document.querySelector('[data-testid=${testId}]')?.click()`);
      await setMcp({ permissions: { mode: 'ask', rules: [] } });
      try {
        const claude = await session('claude-code');
        const [first, second] = [await addTodo(), await addTodo()];
        const firstCall = call(claude, 'todo_remove', { id: first });
        await nextPending('todo.remove');
        const secondCall = call(claude, 'todo_remove', { id: second });
        await see(`!!document.querySelector('[data-testid=agent-approval-queue]') && document.querySelector('[data-testid=agent-approval-once]')?.disabled === false`);
        const shown = (await js(`(() => { const d = document.querySelector('${dialog}'); return { text: d?.textContent ?? '', focused: document.activeElement === d }; })()`)) as { text: string; focused: boolean };
        check(
          'ui: the approval dialog shows the agent, the tool, the workspace and the arguments, and holds the focus itself, so a key typed for the page underneath answers nothing',
          ['claude-code', 'todo.remove', ws.name, first].every((s) => shown.text.includes(s)) && shown.focused,
          shown,
        );
        // The config change above makes the theme follow the system again; the shot wants light.
        await js(`document.documentElement.classList.remove('dark')`);
        await shot('21e-mcp-agent-approval-light');
        // A newly shown approval ignores clicks for a moment, so a double click meant for the last one answers nothing:
        // the page clicks Deny itself as soon as the next one is drawn, however busy the machine is.
        await js(`(() => { const next = new MutationObserver(() => { const d = document.querySelector('${dialog}'); if (!d?.querySelector('[data-testid=agent-approval-input]')?.textContent.includes(${JSON.stringify(second)})) return; next.disconnect(); d.querySelector('[data-testid=agent-approval-deny]')?.click(); window.__clickedEarly = true; }); next.observe(document, { subtree: true, childList: true, characterData: true }); })()`);
        await clickOn('agent-approval-once');
        const allowed = await firstCall;
        const clickedEarly = await see('window.__clickedEarly === true');
        // Its buttons work again after that moment, and the approval is still there to answer.
        const armed = await see(`document.querySelector('[data-testid=agent-approval-deny]')?.disabled === false`);
        const stillWaiting = (await pending()).length === 1;
        await clickOn('agent-approval-deny');
        const denied = await secondCall;
        const closed = await see(`!document.querySelector('${dialog}')`);
        check(
          'ui: Allow once runs the call and brings up the next one, where a click right after it appears answers nothing; Deny refuses that one and closes the dialog',
          !allowed.isError && !(await todoExists(first)) && clickedEarly && armed && stillWaiting && denied.details?.reason === 'denied' && (await todoExists(second)) && closed,
          { allowed, clickedEarly, armed, stillWaiting, denied, closed },
        );

        await clickOn('agent-activity-status');
        const rows = await see(`[...document.querySelectorAll('[data-testid=agent-activity-row]')].slice(0, 2).map((r) => [r.getAttribute('data-agent'), r.getAttribute('data-tool'), r.getAttribute('data-decision')].join(':')).join() === 'claude-code:todo.remove:denied,claude-code:todo.remove:approved'`);
        await shot('21g-mcp-agent-activity-light');
        await clickOn('agent-pause-toggle');
        const saysPaused = await see(`document.querySelector('[data-testid=agent-activity-status]')?.textContent.includes('Agents paused') && document.querySelector('[data-testid=agent-activity-pause]')?.checked`);
        const refused = await call(claude, 'tools_base64_encode', { text: 'paused' });
        await clickOn('agent-pause-toggle');
        const resumed = await until(() => !host.config.get().mcp.paused);
        check('ui: the status bar opens the Agent activity tab with each decision, and pauses and resumes agents', rows && saysPaused && refused.details?.reason === 'paused' && resumed, { rows, saysPaused, refused, resumed });
      } finally {
        await restore(initial);
        await removeAdded();
      }
    },
  };
};

export default agents;
