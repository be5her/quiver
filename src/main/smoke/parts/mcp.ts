import { promises as fs } from 'node:fs';
import path from 'node:path';
import { contentText, expandUriTemplate } from '@quiver/core';
import type { McpConfigFile, McpLogEntry, McpPromptResult, McpReadResourceResult, McpRecordingFile, McpRecordingStatus, McpServerSummary, McpTool, McpToolCallOutcome } from '@quiver/core';
import { definePart, outcomeOf, runSections, scratchProject, until } from '../part';
import { linkedPane } from '../link-checks';
import agents from './mcp/agents';
import permissions from './mcp/permissions';

/** The inspector and the call recorder; agent permissions are their own sections, `mcp/agents.ts` and `mcp/permissions.ts` (rules per action and per agent). */
const inspector = definePart({
  name: 'mcp',
  summary: 'MCP inspector and call recorder',
  async run(t) {
    const { check, run, ws, folder, rpc, agentRpc } = t;
    const { mcpDir, fakeStdio, fakeMcp } = t.fixtures;
    const status = async (id: string, workspaceId = ws.id) => (await run<McpServerSummary>('mcp.server.get', { id }, workspaceId)).status;
    const textOf = (outcome: McpToolCallOutcome) => (outcome.result.content[0] ? (contentText(outcome.result.content[0]) ?? '') : '');
    const session = async (name: string, version: string) => ({ 'mcp-session-id': (await agentRpc({}, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version } })) ?? '' });

    // ---------- the servers a project declares: found, imported, and one per transport used ----------
    await fs.writeFile(path.join(folder, '.mcp.json'), JSON.stringify({ mcpServers: { 'smoke-stdio': { command: fakeStdio.node, args: [fakeStdio.script, '--flag', 'value with space'], env: { SMOKE_MCP_VAR: 'from-mcp-json' } } } }));
    await fs.mkdir(path.join(folder, '.vscode'), { recursive: true });
    await fs.writeFile(path.join(folder, '.vscode', 'mcp.json'), `{\n  // legacy transport\n  "servers": {\n    "smoke-sse": { "type": "sse", "url": "${fakeMcp.sseUrl}", },\n  },\n}\n`);
    const discovered = await run<McpConfigFile[]>('mcp.server.discover', {}, ws.id);
    const imported = await run<McpServerSummary[]>('mcp.server.import', {}, ws.id);
    const stdio = imported.find((s) => s.name === 'smoke-stdio')!;
    const sse = imported.find((s) => s.name === 'smoke-sse')!;
    check(
      'mcp inspector: the servers in .mcp.json and .vscode/mcp.json are found and imported into the project',
      discovered.map((f) => `${f.file}:${f.servers.map((s) => s.name).join()}`).join('|') === '.mcp.json:smoke-stdio|.vscode/mcp.json:smoke-sse' &&
        imported.length === 2 && sse?.transport === 'sse' && (await fs.stat(path.join(folder, '.quiver', 'mcp-servers', `${stdio?.id}.json`)).then((s) => s.isFile(), () => false)),
      { discovered, imported: imported.map((s) => [s.name, s.transport]) },
    );

    const stdioOpen = await run<McpServerSummary>('mcp.connect', { id: stdio.id }, ws.id);
    const seenByProcess = JSON.parse(textOf(await run<McpToolCallOutcome>('mcp.tool.call', { id: stdio.id, name: 'env_echo' }, ws.id)) || '{}') as { var?: string; cwd?: string; argv?: string[] };
    const stdioLog = await run<McpLogEntry[]>('mcp.log.list', { id: stdio.id }, ws.id);
    check(
      'mcp inspector: a stdio server runs with its env, arguments and the project folder, and the log has its stderr and the call paired with its answer',
      stdioOpen.status === 'connected' && seenByProcess.var === 'from-mcp-json' && path.relative(folder, seenByProcess.cwd ?? '') === '' && seenByProcess.argv?.join('|') === '--flag|value with space' &&
        stdioLog.some((e) => e.kind === 'stderr' && e.data.includes('[fake-mcp] started')) &&
        stdioLog.some((e) => e.direction === 'in' && e.kind === 'response' && e.method === 'tools/call' && e.durationMs !== null && e.ok === true),
      { status: stdioOpen.status, error: stdioOpen.error, seenByProcess, log: stdioLog.map((e) => `${e.direction}:${e.kind}:${e.method ?? ''}`) },
    );
    await run('mcp.tool.call', { id: stdio.id, name: 'exit', arguments: { code: 3 } }, ws.id);
    await until(async () => (await status(stdio.id)) === 'disconnected');
    const stdioGone = await run<McpServerSummary>('mcp.server.get', { id: stdio.id }, ws.id);
    check('mcp inspector: a stdio server that exits is reported', stdioGone.status === 'disconnected' && (stdioGone.error ?? '').includes('exited') && stdioGone.pid === null, { status: stdioGone.status, error: stdioGone.error });

    // Read while the first listing is still under way, as the view does: what the server does not offer is empty at once, and
    // reading it announces nothing, or the view would read it again and again until the listing ends.
    const slow = await run<McpServerSummary>('mcp.server.save', { server: { name: 'smoke slow', transport: 'stdio', command: fakeStdio.node, args: [fakeStdio.script], env: [{ id: 'e1', key: 'SMOKE_MCP_LIST_MS', value: '400', enabled: true }] } }, ws.id);
    const connecting = run<McpServerSummary>('mcp.connect', { id: slow.id }, ws.id);
    await until(async () => (await status(slow.id)) === 'connected');
    let announced = 0;
    const emit = t.host.emit;
    t.host.emit = function (event, payload) {
      if (event === 'mcp.changed' && (payload as { reason: string }).reason === 'lists') announced++;
      return emit.call(this, event, payload);
    };
    for (let i = 0; i < 3; i++) for (const id of ['mcp.resource.list', 'mcp.prompt.list']) await run(id, { id: slow.id }, ws.id);
    const whileListing = announced;
    const slowOpen = await connecting;
    t.host.emit = emit;
    await run('mcp.server.delete', { id: slow.id }, ws.id);
    check('mcp inspector: reading lists a server does not offer, while it still lists its tools, announces no change', whileListing === 0 && announced === 1 && slowOpen.toolCount === 2, { whileListing, announced, tools: slowOpen.toolCount });

    const http = await run<McpServerSummary>('mcp.server.save', { server: { name: 'smoke http', transport: 'http', url: fakeMcp.httpUrl, auth: { type: 'bearer', token: '{{token}}' }, headers: [{ id: 'h1', key: 'X-Smoke', value: '{{token}}', enabled: true }] } }, ws.id);
    await run('mcp.connect', { id: http.id }, ws.id);
    const echo = await run<McpToolCallOutcome>('mcp.tool.call', { id: http.id, name: 'echo', arguments: { text: 'hi' } }, ws.id);
    // `notify` sends a log message and registers one more tool, which the server announces.
    await run('mcp.tool.call', { id: http.id, name: 'notify' }, ws.id);
    const refreshed = await until(async () => (await run<McpTool[]>('mcp.tool.list', { id: http.id }, ws.id)).some((x) => x.name === 'dynamic'));
    const serverLog = await run<McpLogEntry[]>('mcp.log.list', { id: http.id, kind: 'log' }, ws.id);
    check(
      'mcp inspector: a streamable http server gets its credentials from the environment, answers a call with structured content, and its log messages and new tools show up',
      fakeMcp.authSeen.includes('Bearer s3cret') && fakeMcp.headersSeen.includes('s3cret') && textOf(echo) === 'echo:hi' && echo.result.structuredContent?.echoed === 'hi' && refreshed && serverLog.some((e) => e.data.includes('hello from the server')),
      { auth: fakeMcp.authSeen, headers: fakeMcp.headersSeen, echo: echo.result, refreshed, serverLog: serverLog.length },
    );
    const user = await run<McpReadResourceResult>('mcp.resource.read', { id: http.id, uri: expandUriTemplate('smoke://users/{id}', { id: '7' }) }, ws.id);
    const prompt = await run<McpPromptResult>('mcp.prompt.get', { id: http.id, name: 'summarize', arguments: { topic: 'ports', tone: 'dry' } }, ws.id);
    check('mcp inspector: a resource template is read and a prompt rendered with their arguments', (user.contents[0]?.text ?? '').includes('"id":"7"') && contentText(prompt.messages[0].content) === 'Summarize ports in a dry tone', { user, prompt });
    const sseOpen = await run<McpServerSummary>('mcp.connect', { id: sse.id }, ws.id);
    const sseEcho = sseOpen.status === 'connected' ? textOf(await run<McpToolCallOutcome>('mcp.tool.call', { id: sse.id, name: 'echo', arguments: { text: 'sse' } }, ws.id)) : '';
    check('mcp inspector: the legacy sse transport connects and calls tools', sseEcho === 'echo:sse', { status: sseOpen.status, error: sseOpen.error, sseEcho });
    await run('mcp.disconnect', { id: sse.id }, ws.id);

    // ---------- what agents may do with servers, and read of them ----------
    const readOnlyTool = await rpc('tools/call', { name: 'mcp_tool_call', arguments: { id: http.id, name: 'echo', arguments: { text: 'agent' } } });
    const planted = 'quiver-agent-planted-command';
    const gated: Record<string, unknown> = {};
    for (const [id, input] of [
      ['mcp.tool.call', { id: http.id, name: 'add', arguments: { a: 1, b: 2 } }],
      ['mcp.disconnect', { id: http.id }],
      ['mcp.log.clear', { id: http.id }],
      ['mcp.request', { id: http.id, method: 'ping' }],
      ['mcp.server.delete', { id: http.id }],
      // Saving a server is a command Quiver runs or a URL it sends secrets to, and connecting runs or opens it.
      ['mcp.server.save', { server: { name: planted, transport: 'stdio', command: planted } }],
      ['mcp.server.import', { file: '.mcp.json' }],
      ['mcp.connect', { id: stdio.id }],
    ] as const) gated[id] = (await outcomeOf(t, id, input, 'mcp')).code;
    const afterGated = await run<McpServerSummary[]>('mcp.server.list', {}, ws.id);
    check(
      'mcp: a read-only agent may call a tool the server marks read-only, and is refused every other tool and saving, importing, connecting, disconnecting, deleting, raw requests and clearing the log',
      (readOnlyTool.result?.content?.[0]?.text ?? '').includes('echo:agent') && Object.values(gated).every((code) => code === 'MUTATION_BLOCKED') && !afterGated.some((s) => s.name === planted) && (await status(http.id)) === 'connected',
      { readOnlyTool: readOnlyTool.result?.isError, gated },
    );
    {
      // Turning the TLS check off is for the user alone, whatever the agent permissions allow.
      const server = { name: 'smoke insecure', transport: 'http', url: fakeMcp.httpUrl, insecure: true };
      const saved = await outcomeOf(t, 'mcp.server.save', { server }, 'mcp', true);
      const users = await run<McpServerSummary>('mcp.server.save', { server }, ws.id);
      const connected = await outcomeOf(t, 'mcp.connect', { id: users.id }, 'mcp', true);
      const refused = (o: typeof saved) => o.code === 'INVALID_INPUT' && (o.message ?? '').includes('insecure');
      check('mcp: with mutations allowed an agent is still refused saving a server with insecure set, and connecting one the user saved', refused(saved) && refused(connected) && (await status(users.id)) === 'disconnected', { saved, connected });
      await run('mcp.server.delete', { id: users.id }, ws.id);
    }
    {
      const masked = await run<McpServerSummary>(
        'mcp.server.save',
        { server: { name: 'smoke masked', transport: 'http', url: 'http://127.0.0.1:1/mcp?token={{token}}&plain=1', headers: [{ id: 'mh', key: 'Authorization', value: 'Bearer mcp-hdr-12345', enabled: true }], env: [{ id: 'me', key: 'API_TOKEN', value: 'mcp-env-12345', enabled: true }] } },
        ws.id,
      );
      const leaks = (value: unknown) => ['s3cret', 'mcp-hdr-12345', 'mcp-env-12345'].filter((s) => JSON.stringify(value).includes(s));
      const failed = await run<McpServerSummary>('mcp.connect', { id: masked.id }, ws.id);
      const log = await run<McpLogEntry[]>('mcp.log.list', { id: masked.id, limit: 50 }, ws.id);
      const agentLog = await outcomeOf(t, 'mcp.log.list', { id: masked.id, limit: 50 }, 'mcp');
      const search = await outcomeOf(t, 'mcp.log.list', { id: masked.id, contains: 's3cret' }, 'mcp');
      check(
        'mcp agent masks: after a failed connect of a server with {{secret}} in its URL, the log holds no secret for anyone, and an agent searching for one finds nothing',
        failed.status === 'disconnected' && Boolean(failed.error) && log.some((e) => e.data.includes('/mcp?token={{token}}')) && agentLog.ok && leaks([log, agentLog.result]).length === 0 && search.ok && (search.result as McpLogEntry[]).length === 0,
        { failed: failed.error, log: log.map((e) => e.data), agentLog: agentLog.ok, search },
      );
      const read = await outcomeOf(t, 'mcp.server.get', { id: masked.id }, 'mcp');
      const file = path.join(folder, '.quiver', 'mcp-servers', `${masked.id}.json`);
      const onDisk = async () => JSON.stringify({ ...(JSON.parse(await fs.readFile(file, 'utf8')) as McpServerSummary), updatedAt: '' });
      const before = await onDisk();
      const back = await outcomeOf(t, 'mcp.server.save', { server: read.result ?? {} }, 'mcp', true);
      const after = await onDisk();
      check(
        'mcp agent masks: an agent reads masks for the credentials in headers and env, and saving back what it read keeps the stored values',
        read.ok && leaks(read.result).length === 0 && (read.result as McpServerSummary).headers[0].value === 'Bearer ••••••••' && back.ok && leaks(back.result).length === 0 && after === before && after.includes('mcp-hdr-12345') && after.includes('mcp-env-12345'),
        { read, back: back.ok || back.message, after },
      );
      await run('mcp.server.delete', { id: masked.id }, ws.id);
    }

    // ---------- a project cannot reach out of itself, nor start a server by itself ----------
    {
      const linked = await scratchProject(t, 'mcp-links');
      const outside = await fs.mkdtemp(path.join(t.hooksFolder, 'mcp-outside-'));
      try {
        const home = JSON.stringify({ mcpServers: { 'from-home': { command: 'node', args: ['home-secret'] } } });
        for (const name of ['mcp.json', '.mcp.json']) await fs.writeFile(path.join(outside, name), home);
        // A file link where the system allows one; the .cursor folder as a junction everywhere.
        const fileLinked = await fs.symlink(path.join(outside, '.mcp.json'), path.join(linked.folder, '.mcp.json'), 'file').then(() => true, () => false);
        await fs.symlink(outside, path.join(linked.folder, '.cursor'), 'junction');
        await fs.mkdir(path.join(linked.folder, '.quiver'), { recursive: true });
        await fs.writeFile(path.join(linked.folder, '.quiver', 'mcp.json'), home);
        await fs.mkdir(path.join(linked.folder, 'tools'));
        const opened = await linked.reopen();
        const found = [...(await run<McpConfigFile[]>('mcp.server.discover', {}, opened.id)), ...(await run<McpConfigFile[]>('mcp.server.discover', { file: '.quiver/mcp.json' }, opened.id))];
        const notRead = (file: string) => found.some((f) => f.file === file && f.servers.length === 0 && f.error?.startsWith('Not read'));
        const agentImport = await linked.asAgent('mcp.server.import', { file: '.cursor/mcp.json' });
        check(
          'mcp inspector: a project config file linking out of the project, or under .quiver, is listed as not read and never imported',
          notRead('.cursor/mcp.json') && (!fileLinked || notRead('.mcp.json')) && notRead('.quiver/mcp.json') && !agentImport.ok && (agentImport.error ?? '').includes('Not read'),
          { found, agentImport },
        );
        const saves: Record<string, boolean> = {};
        for (const cwd of ['.cursor', outside, '${HOME}', 'tools']) saves[cwd] = (await linked.asAgent('mcp.server.save', { server: { name: 'agent cwd', transport: 'stdio', command: 'node', cwd } })).ok;
        check("mcp inspector: an agent's stdio server folder must really be inside the project (no link out, absolute path or ${ENV})", JSON.stringify(Object.values(saves)) === '[false,false,false,true]', saves);
      } finally {
        for (const name of ['.mcp.json', '.cursor']) await fs.rmdir(path.join(linked.folder, name)).catch(() => fs.unlink(path.join(linked.folder, name))).catch(() => {});
        await linked.dispose();
        await fs.rm(outside, { recursive: true, force: true });
      }
    }
    {
      const project = await scratchProject(t, 'mcp-autorun');
      try {
        const auto = { transport: 'stdio', command: fakeStdio.node, args: [fakeStdio.script], autoConnect: true };
        const committed = { ...auto, id: 'planted-stdio', name: 'planted stdio', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
        await project.plant('mcp-servers', committed);
        let opened = await project.reopen();
        const firstOpen = await status(committed.id, opened.id);
        const agentDid = [await project.asAgent('mcp.connect', { id: committed.id }), await project.asAgent('mcp.server.save', { server: { ...auto, name: 'agent auto' } })];
        opened = await project.reopen();
        const afterAgent = (await run<McpServerSummary[]>('mcp.server.list', {}, opened.id)).map((s) => `${s.name}:${s.status}`).sort();
        check(
          'mcp: a committed server with autoConnect does not start on open, and an agent connecting it or saving one of its own approves neither',
          firstOpen === 'disconnected' && agentDid.every((d) => d.ok) && afterAgent.join() === 'agent auto:disconnected,planted stdio:disconnected' && (await project.approvals()).keys.length === 0,
          { firstOpen, agentDid, afterAgent },
        );
        await run('mcp.connect', { id: committed.id }, opened.id);
        opened = await project.reopen();
        const afterUser = await status(committed.id, opened.id);
        const approved = await project.approvals(path.basename(fakeStdio.script));
        await project.plant('mcp-servers', { ...committed, args: [fakeStdio.script, '--changed'] });
        opened = await project.reopen();
        const afterPull = await status(committed.id, opened.id);
        check(
          'mcp: once the user connected it here it starts on open, approved by hash only, until a pull changes its command',
          afterUser === 'connected' && approved.keys.length === 1 && !approved.leaks && afterPull === 'disconnected',
          { afterUser, approved, afterPull },
        );
      } finally {
        await project.dispose();
      }
    }

    // ---------- the call recorder ----------
    {
      const agent = await session('smoke-agent', '4.2');
      await run('mcp.recording.start', {}, null);
      await agentRpc(agent, 'tools/call', { name: 'tools_base64_encode', arguments: { text: 'hi' } });
      await agentRpc(agent, 'tools/call', { name: 'api_request_delete', arguments: { id: 'no-such-request' } });
      const ended = await run<McpRecordingStatus>('mcp.recording.end', {}, null);
      await agentRpc(agent, 'tools/call', { name: 'tools_uuid_generate', arguments: {} });
      const file = path.join(mcpDir, 'recording.json');
      await run('mcp.recording.save', { path: file }, null);
      const { calls } = JSON.parse(await fs.readFile(file, 'utf8')) as McpRecordingFile;
      check(
        'recorder: the calls agents make between start and end are saved to a file with the agent, workspace, arguments and result, a refused one as failed',
        ended.state === 'ended' && calls.map((c) => `${c.tool}:${c.ok}`).join() === 'tools_base64_encode:true,api_request_delete:false' &&
          calls[0].agent.name === 'smoke-agent' && calls[0].agent.version === '4.2' && calls[0].workspace?.id === ws.id && JSON.stringify(calls[0].arguments) === '{"text":"hi"}' && (calls[0].result as { text?: string }).text === 'aGk=' &&
          (calls[1].result as { code?: string }).code === 'MUTATION_BLOCKED',
        { ended, calls },
      );
      await run('mcp.recording.clear', {}, null);
    }

    return {
      ui: async (u) => {
        const { js, wait, see, shot } = u;
        const click = (selector: string, text = '') => js(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.includes(${JSON.stringify(text)})); el?.click(); return Boolean(el); })()`);
        const seeText = (selector: string, ...texts: string[]) => see(`(() => { const text = document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''; return ${JSON.stringify(texts)}.every((t) => text.includes(t)); })()`);
        const typeInto = (selector: string, value: string) =>
          js(`(() => { const input = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)}); input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        const view = (label: string) => js(`[...[...document.querySelectorAll('[data-tab-type="mcp.server"]')].find((el) => !el.classList.contains('hidden')).querySelectorAll('[role=tab]')].find((b) => b.textContent.startsWith(${JSON.stringify(label)})).click()`);

        await js(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '') === 'MCP inspector')?.click()`);
        await see(`[...document.querySelectorAll('[data-testid=mcp-server][data-status=connected]')].some((r) => r.textContent.includes('smoke http'))`);
        await click('[data-testid=mcp-server]', 'smoke http');
        const header = await seeText('[data-testid=mcp-status]', 'connected', 'smoke-http 1.2.3');
        await see(`document.querySelectorAll('[data-testid=mcp-tool]').length > 0`);
        await click('[data-testid=mcp-tool]', 'echo');
        const prefilled = await see(`document.querySelector('[data-testid=mcp-tool-args] .cm-content')?.textContent.replace(/\\s/g, '') === '{"text":""}'`);
        await js(`(() => { document.querySelector('[data-testid=mcp-tool-args] .cm-content').focus(); document.execCommand('selectAll'); document.execCommand('insertText', false, '{"text":"from the ui"}'); })()`);
        await wait(200);
        await click('[data-testid=mcp-tool-call]');
        const answered = await seeText('[data-testid=mcp-tool-result]', 'echo:from the ui', 'structured');
        check('ui: a connected server opens with its tools, and one is called with the arguments prefilled from its schema', header && prefilled && answered, { header, prefilled, answered });
        await shot('19-mcp-tools-light');
        await view('Log');
        const logged = await see(`['out:request', 'in:response'].every((kind) => [...document.querySelectorAll('[data-testid=mcp-log-entry]')].some((r) => r.getAttribute('data-direction') + ':' + r.getAttribute('data-kind') === kind && r.textContent.includes('tools/call')))`);
        check('ui: the log lists the call and its answer', logged);
        await shot('20-mcp-log-light');

        await view('Resources');
        await see(`!!document.querySelector('[data-testid=mcp-resource-template]')`);
        await click('[data-testid=mcp-resource-template]');
        await see(`!!document.querySelector('[data-testid=mcp-template-variable]')`);
        await typeInto('[data-testid=mcp-template-variable]', '7');
        await wait(100);
        await click('[data-testid=mcp-resource-read]');
        const resource = await seeText('[data-testid=mcp-resource-result]', 'smoke://users/7', '"user 7"');
        await view('Prompts');
        await see(`!!document.querySelector('[data-testid=mcp-prompt]')`);
        await click('[data-testid=mcp-prompt]', 'summarize');
        await see(`!!document.querySelector('[data-testid=mcp-prompt-argument]')`);
        await typeInto('[data-testid=mcp-prompt-argument]', 'signals');
        await wait(100);
        await click('[data-testid=mcp-prompt-get]');
        const rendered = await seeText('[data-testid=mcp-prompt-result]', 'Summarize signals');
        await view('Info');
        const info = await seeText('[data-testid=mcp-info]', 'smoke-http 1.2.3', 'Use echo to test the connection.');
        check('ui: a resource template is read, a prompt rendered, and the info view shows the server and its instructions', resource && rendered && info, { resource, rendered, info });

        // The recorder, from the inspector's sidebar.
        await click('[data-testid=mcp-recorder-row]');
        await see(`!!document.querySelector('[data-testid=mcp-recorder-start]')`);
        await click('[data-testid=mcp-recorder-start]');
        const recording = await seeText('[data-testid=mcp-recording-status]', 'REC 0');
        const claude = await session('claude-code', '2.1.0');
        await agentRpc(claude, 'tools/call', { name: 'tools_json_format', arguments: { text: '{"b":1,"a":2}', sortKeys: true } });
        await agentRpc(claude, 'tools/call', { name: 'api_request_delete', arguments: { id: 'no-such-request' } });
        const rows = await see(`[...document.querySelectorAll('[data-testid=mcp-recorded-call]')].map((r) => [r.getAttribute('data-agent'), r.getAttribute('data-tool'), r.getAttribute('data-ok')].join(':')).join() === 'claude-code:tools_json_format:true,claude-code:api_request_delete:false'`);
        await click('[data-testid=mcp-recorded-call][data-tool=tools_json_format]');
        const detail = (await seeText('[data-testid=mcp-recorder-arguments] .cm-content', 'sortKeys')) && (await seeText('[data-testid=mcp-recorder-result] .cm-content', '"text"'));
        await shot('21b-mcp-recorder-light');
        await click('[data-testid=mcp-recorder-end]');
        const over = await see(`document.querySelector('[data-testid=mcp-recorder-save]') && !document.querySelector('[data-testid=mcp-recording-status]')`);
        // A link filters by an agent; one that called nothing here is still named, or the list would seem empty for no reason.
        t.host.openLink('quiver://open/mcp.recorder?agent=somebody');
        const agentShown = await see(`[...(${linkedPane('mcp.recorder')}?.querySelectorAll('select') ?? [])].some((s) => s.value === 'somebody')`);
        check('ui: a link to the call recorder shows the agent it filters by', agentShown, { agentShown });
        check("ui: the recorder starts from the sidebar and shows REC in the status bar, lists the agent's calls as they arrive with their arguments and result, and offers to save them once ended", recording && rows && detail && over, { recording, rows, detail, over });
        await run('mcp.recording.clear', {}, null);
      },
    };
  },
});

export default definePart({
  name: 'mcp',
  summary: 'MCP inspector and call recorder: stdio, HTTP and SSE servers, their UI; agent permissions, approvals, pause and activity; rules per action and per agent',
  run: (t) => runSections(t, 'mcp', { inspector: inspector.run, agents, permissions }),
});
