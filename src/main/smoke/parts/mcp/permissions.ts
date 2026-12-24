import type { AgentActivityEntry, AgentPermissionRule, DbConnectionSummary } from '@quiver/core';
import { until, type SmokeSection } from '../../part';
import { agentClients } from './agents';

/**
 * Agent rules per action and per agent: `db.query.run#ddl` refusing a CREATE TABLE while a SELECT and an INSERT go
 * through, a rule for one agent by its name, and matches the save commands refuse; with --shots, Always allow for one
 * action from the approval dialog, and the permissions in Settings (the mode, global and workspace rules). The kube
 * action and git push rules are checked in the teleport part and the git part, where their fixtures are.
 */
const permissions: SmokeSection = async (t) => {
  const { host, check, run, ws } = t;
  const { session, call, toolNames, setMcp, nextPending, answer, restore } = agentClients(t);
  const initial = structuredClone(host.config.get().mcp);

  // A SQLite database of this section's own, in the shared workspace.
  const db = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'sqlite', name: 'smoke agent rules', file: 'data/smoke-agent-rules.db' } }, ws.id);
  const sql = (query: string) => ({ connectionId: db.id, query, record: false });
  await run('db.query.run', sql('DROP TABLE IF EXISTS agent_rules_made; CREATE TABLE IF NOT EXISTS agent_rules (id INTEGER)'), ws.id);
  const cleanup = async () => {
    await run('db.query.run', sql('DROP TABLE IF EXISTS agent_rules; DROP TABLE IF EXISTS agent_rules_made'), ws.id).catch(() => {});
    await run('db.connection.delete', { id: db.id }, ws.id).catch(() => {});
  };

  try {
    await setMcp({ permissions: { mode: 'allow', rules: [{ match: 'db.query.run#ddl', action: 'deny' }, { match: 'tools.*', action: 'deny', agent: 'smoke-ruled' }] } });
    const ruled = await session('smoke-ruled');
    const other = await session('smoke-other');
    const create = await call(ruled, 'db_query_run', sql('CREATE TABLE agent_rules_made (id INTEGER)'));
    const select = await call(ruled, 'db_query_run', sql('SELECT * FROM agent_rules'));
    const insert = await call(ruled, 'db_query_run', sql('INSERT INTO agent_rules VALUES (1)'));
    const [tables] = await run<{ rows?: unknown[][] }[]>('db.query.run', sql("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name LIKE 'agent_rules%'"), ws.id);
    const feed = (await run<{ calls: AgentActivityEntry[] }>('mcp.activity.list', {}, null)).calls.filter((c) => c.agent.name === 'smoke-ruled').map((c) => `${c.action}:${c.decision}`);
    check(
      'agent rules: a deny on db.query.run#ddl with mode allow refuses a CREATE TABLE, naming the action and the rule, lets a SELECT and an INSERT through, and the activity feed names each action',
      create.details?.reason === 'rule' && create.details.action === 'ddl' && create.details.rule?.match === 'db.query.run#ddl' && Number(tables?.rows?.[0]?.[0]) === 1 && !select.isError && !insert.isError && feed.join() === 'insert:allowed,select:allowed,ddl:refused',
      { create, select: select.isError, insert: insert.isError, tables, feed },
    );
    const ruledTools = await toolNames(ruled);
    const otherTools = await toolNames(other);
    const ruledCall = await call(ruled, 'tools_base64_encode', { text: 'hi' });
    const otherCall = await call(other, 'tools_base64_encode', { text: 'hi' });
    check(
      'agent rules: a rule for one agent hides and refuses the tools for the client of that name only, and a deny on one action leaves its tool listed',
      ruledTools.includes('db_query_run') && !ruledTools.some((n) => n.startsWith('tools_')) && otherTools.includes('tools_base64_encode') && ruledCall.isError && !otherCall.isError,
      { ruled: ruledTools.length, other: otherTools.length, ruledCall, otherCall: otherCall.isError },
    );

    // A rule that could never match would look like protection and be none.
    const saved: string[] = [];
    for (const match of ['git.*#force', '#x', 'a#', 'db.query.run#drop', 'todo.add#x']) {
      const rule: AgentPermissionRule = { match, action: 'deny' };
      if ((await host.invoke('mcp.permissions.setRule', { level: 'global', ...rule }, { caller: 'ui', workspaceId: null })).ok) saved.push(`global ${match}`);
      if ((await host.invoke('mcp.permissions.setWorkspace', { rules: [rule] }, { caller: 'ui', workspaceId: ws.id })).ok) saved.push(`workspace ${match}`);
    }
    const valid = await run<{ rules: AgentPermissionRule[] }>('mcp.permissions.setRule', { level: 'global', match: 'git.push#force', action: 'deny', agent: 'smoke' }, null);
    check(
      'agent rules: saving a rule refuses an action after a glob, an empty side of # and an action the command does not declare, globally and for a workspace, and keeps a valid one with its agent',
      saved.length === 0 && valid.rules.some((r) => r.match === 'git.push#force' && r.agent === 'smoke'),
      { saved, valid },
    );
  } finally {
    await restore(initial);
  }

  return {
    ui: async (u) => {
      const { js, wait, see, shot } = u;
      try {
        await setMcp({ permissions: { mode: 'ask', rules: [] } });
        const claude = await session('claude-code');
        const insertCall = call(claude, 'db_query_run', sql('INSERT INTO agent_rules VALUES (2)'));
        await nextPending('db.query.run');
        await see(`document.querySelector('[data-testid=agent-approval-always-action]')?.disabled === false`);
        const offered = await js(`document.querySelector('[data-testid=agent-approval-always-action]')?.textContent.trim()`);
        await js(`document.querySelector('[data-testid=agent-approval-always-action]')?.click()`);
        const inserted = await insertCall;
        await until(() => host.config.get().mcp.permissions.rules.length > 0);
        const rules = JSON.stringify(host.config.get().mcp.permissions.rules);
        const again = await call(claude, 'db_query_run', sql('INSERT INTO agent_rules VALUES (3)'));
        const deleteCall = call(claude, 'db_query_run', sql('DELETE FROM agent_rules'));
        const deleteAsked = await nextPending('db.query.run');
        await answer(deleteAsked, 'deny');
        await deleteCall;
        check(
          'ui: Always allow for the action in the approval dialog writes a db.query.run#insert rule: the next INSERT goes through without asking, a DELETE still asks',
          offered === 'Always allow insert' && !inserted.isError && rules === JSON.stringify([{ match: 'db.query.run#insert', action: 'allow' }]) && !again.isError && deleteAsked.action === 'delete',
          { offered, inserted, rules, again, asked: deleteAsked.action },
        );

        // Settings: the mode, a rule for one action and one agent in the global table, one in the workspace's, and removing one.
        await setMcp({ permissions: { mode: 'read-only', rules: [] } });
        await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true, bubbles: true }))`);
        await see(`document.querySelector('[data-testid=mcp-mode]')?.value === 'read-only'`);
        const setField = (selector: string, value: string) =>
          js(`(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
            for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
          })()`);
        const addRule = async (table: string, fields: Record<string, string>) => {
          for (const [field, value] of Object.entries(fields)) {
            await setField(`[data-testid=${table}] [data-testid=agent-rule-${field}]`, value);
            await wait(150);
          }
          await js(`document.querySelector('[data-testid=${table}] [data-testid=agent-rule-add]').click()`);
          return see(`!!document.querySelector('[data-testid=${table}] [data-testid=agent-rule]')`);
        };
        await setField('[data-testid=mcp-mode]', 'ask');
        await until(() => host.config.get().mcp.permissions.mode === 'ask');
        const globalShown = await addRule('mcp-rules-global', { match: 'db.query.run', 'tool-action': 'ddl', agent: 'claude-code', action: 'deny' });
        const workspaceShown = await addRule('mcp-rules-workspace', { match: 'todo.remove', action: 'allow' });
        const { permissions: stored, workspaceRules } = structuredClone(host.config.get().mcp);
        await js(`document.querySelector('[data-testid=settings-mcp]')?.scrollIntoView()`);
        // Saving the config re-applies the theme setting, which follows the system: the shot wants light.
        await js(`document.documentElement.classList.remove('dark')`);
        await wait(200);
        await shot('27b-settings-agent-permissions-light');
        await js(`document.querySelector('[data-testid=mcp-rules-global] [data-testid=agent-rule] button').click()`);
        const removed = await until(() => host.config.get().mcp.permissions.rules.length === 0);
        check(
          'ui: Settings saves the permission mode, a global rule for one action and one agent, and a workspace rule for that workspace only, and removes a rule',
          globalShown && workspaceShown && stored.mode === 'ask' && JSON.stringify(stored.rules) === JSON.stringify([{ match: 'db.query.run#ddl', action: 'deny', agent: 'claude-code' }]) &&
            JSON.stringify(workspaceRules[ws.id]) === JSON.stringify([{ match: 'todo.remove', action: 'allow' }]) && removed,
          { globalShown, workspaceShown, stored, workspaceRules, removed },
        );
      } finally {
        await run('mcp.permissions.setWorkspace', { rules: [] }, ws.id).catch(() => {});
        await restore(initial);
      }
    },
    after: cleanup,
  };
};

export default permissions;
