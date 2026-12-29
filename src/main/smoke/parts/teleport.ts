import { promises as fs } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { BrowserWindow, session } from 'electron';
import type {
  AgentPermissions,
  DbConnectionSummary,
  DbConnectionTest,
  DbQueryResult,
  KubeActionPreview,
  KubeActionResult,
  KubeHistoryEntry,
  KubePortForward,
  KubePreview,
  KubeRunResult,
  KubeStreamRead,
  PendingApproval,
  TeleportDatabase,
  TeleportKubeCluster,
  TeleportLoginResult,
  TeleportPin,
  TeleportStatus,
  TeleportTunnel,
} from '@quiver/core';
import { teleportSignInPartition } from '@quiver/core';
import { linkedPane, loadLinked, refusedLinks } from '../link-checks';
import { askedOutcome, definePart, outcomeOf, processAlive, until, type Outcome, type SmokeContext, type UiContext } from '../part';

// Journeys against a fake tsh (fake-tsh.ts), whose every call is a process: log in to two clusters, use a database, query
// and change a Kubernetes cluster, keep the certificate renewed, and sign in inside Quiver when it ends. Which argv an
// operation or action becomes, what the catalogues refuse and when a renewal is due have unit tests in packages/core.

/** The first line a TCP server sends, or null when nothing answers. */
function readBanner(port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const sock = connect(port, '127.0.0.1');
    let data = '';
    const done = (value: string | null) => {
      sock.destroy();
      resolve(value);
    };
    sock.setTimeout(2000, () => done(null));
    sock.on('data', (chunk) => {
      data += chunk.toString();
      if (data.includes('\n')) done(data.trim());
    });
    sock.on('error', () => done(null));
    sock.on('end', () => done(data.trim() || null));
  });
}

const clusterOf = (s: TeleportStatus, proxy: string) => s.clusters.find((c) => c.proxy === proxy);
const refusedFor = (o: Outcome, reason: string) => !o.ok && o.code === 'MUTATION_BLOCKED' && o.reason === reason;

/** What the journeys share: the two clusters and what the fake was asked so far. */
function tools(t: SmokeContext) {
  const { fakeTsh } = t.fixtures;
  const { first, second } = fakeTsh.proxies;
  const status = (refresh = false) => t.run<TeleportStatus>('teleport.status', refresh ? { refresh } : {}, null);
  return {
    fakeTsh,
    first,
    second,
    prod: { proxy: first, cluster: 'prod-eks' },
    status,
    tunnelOf: async (target: string) => (await status()).tunnels.find((x) => x.kind === 'teleport' && x.target === target) ?? null,
    renewalOf: async (proxy: string) => clusterOf(await status(), proxy)?.renewal ?? null,
    loginsTo: async (proxy: string) => (await fakeTsh.calls()).filter((a) => a[0] === 'login' && a.includes(`--proxy=${proxy}`)),
    /** What kubectl got, without the private kubeconfig and context at the end. */
    kubectl: async () => (await fakeTsh.kubectlCalls()).map((c) => ({ ...c, args: c.argv.slice(0, -2) })),
    forwards: () => t.run<KubePortForward[]>('teleport.kube.portForward.list', {}, null),
    ping: (connectionId: string, caller: 'ui' | 'mcp' = 'ui') => outcomeOf(t, 'db.query.run', { connectionId, query: 'PING', record: false }, caller),
    pong: (o: Outcome) => o.ok && (o.result as DbQueryResult[])[0]?.value === 'PONG',
  };
}

const SCALE = { action: 'scale', params: { kind: 'deployments', name: 'api', namespace: 'payments', replicas: 3 } };
const API_FORWARD = { kind: 'services', name: 'api', namespace: 'payments', remotePort: 80 };

export default definePart({
  name: 'teleport',
  summary: 'Teleport against a fake tsh: two clusters, database tunnels, Kubernetes queries, actions, protected clusters and port forwards, what agents may do, certificates renewed and signed in to inside Quiver, the sidebar and the query view',
  async run(t) {
    const { check, run } = t;
    const { fakeTsh, first, second, status } = tools(t);
    // A login takes 400 ms unless told otherwise, and there are many.
    await fakeTsh.setLogin({ loginDelayMs: 1 });

    // ---------- two clusters, each with a session of its own ----------
    await run('config.update', { patch: { teleport: { proxies: [first], pins: [], tshPath: fakeTsh.command, loginOnLaunch: false } } }, null);
    const before = await status(true);
    const listedOut = await outcomeOf(t, 'teleport.db.list', { proxy: first });
    check('teleport: tsh comes from the settings, and a configured cluster is logged out, its databases asking for a login', before.tshSource === 'settings' && before.tshVersion === '16.0.0-fake' && clusterOf(before, first)?.state === 'logged-out' && listedOut.code === 'TELEPORT_LOGIN_REQUIRED', { before, listedOut });
    const login = await run<TeleportLoginResult>('teleport.login', {}, null);
    await run('teleport.cluster.add', { proxy: second }, null);
    const both = (await run<TeleportLoginResult>('teleport.login', { proxy: second }, null)).status;
    const [one, two] = [clusterOf(both, first), clusterOf(both, second)];
    check(
      'teleport: login shows the browser link and gives a user and an expiry; an added cluster logs in beside the first',
      login.ok && login.output.some((l) => l.includes('http://127.0.0.1:61234')) && one?.state === 'logged-in' && one.user === 'smoke-user' && new Date(one.validUntil ?? 0).getTime() > Date.now() && two?.state === 'logged-in' && two.current && !one.current,
      { output: login.output, clusters: both.clusters },
    );
    const stored = JSON.stringify(t.host.config.get().teleport);
    const badProxies: Outcome[] = [];
    for (const proxy of ['-oProxyCommand=calc', 'user@teleport.example.com/x --insecure'])
      for (const [id, input] of [['teleport.cluster.add', {}], ['teleport.cluster.autoRenew', { enabled: true }], ['teleport.cluster.inAppSignIn', { enabled: true }], ['teleport.pin', { kind: 'db', name: 'x' }], ['teleport.login', {}]] as const) badProxies.push(await outcomeOf(t, id, { proxy, ...input }));
    check('teleport: a proxy that is not host[:port] is refused wherever it is stored or handed to tsh', badProxies.length === 10 && badProxies.every((o) => o.code === 'INVALID_INPUT') && JSON.stringify(t.host.config.get().teleport) === stored, badProxies.map((o) => o.code ?? 'ok'));

    await run('teleport.kube.login', { cluster: 'dev-eks' }, null);
    const dbs = await run<TeleportDatabase[]>('teleport.db.list', {}, null);
    const kubes = await run<TeleportKubeCluster[]>('teleport.kube.list', {}, null);
    check(
      'teleport: databases and Kubernetes clusters of both clusters are listed, with the one the terminal was pointed at',
      dbs.length === 6 && dbs.find((d) => d.name === 'second-redis')?.proxy === second && dbs.find((d) => d.name === 'orders-mysql')?.allowedUsers.join() === 'app,readonly' && kubes.length === 3 && kubes.filter((k) => k.selected).map((k) => `${k.proxy} ${k.name}`).join() === `${first} dev-eks`,
      { dbs: dbs.map((d) => [d.proxy, d.name]), kubes },
    );

    const connections = await databases(t);
    await kubernetes(t);
    await renewal(t, connections);
    await signInInside(t, connections);

    return {
      ui: (u) => window(t, u),
      after: async () => {
        const out = await run<TeleportStatus>('teleport.logout', { proxy: second }, null);
        const removed = await run<TeleportStatus>('teleport.cluster.remove', { proxy: second }, null);
        const all = await run<TeleportStatus>('teleport.logout', {}, null);
        check(
          'teleport: logging out of one cluster keeps the other, removing it drops its pins, and logging out of all ends every session and tunnel',
          clusterOf(out, second)?.state === 'logged-out' && clusterOf(out, first)?.state === 'logged-in' && removed.clusters.length === 1 && removed.pins.length === 1 && removed.pins[0].proxy === first && all.state === 'logged-out' && all.tunnels.length === 0,
          { out: out.clusters.map((c) => [c.proxy, c.state]), pins: removed.pins, all: [all.state, all.tunnels.length] },
        );
      },
    };
  },
});

/** Pins, a tunnel and a connection per database, and what a tunnel says when it fails or holds a secret. */
async function databases(t: SmokeContext): Promise<{ first: string; second: string }> {
  const { check, run, ws, fixtures } = t;
  const { fakeTsh, first, second, ping, pong } = tools(t);
  interface ConnectOut {
    tunnel: TeleportTunnel;
    connection: DbConnectionSummary | null;
  }
  const open = (input: unknown) => run<ConnectOut>('teleport.db.connect', input, ws.id);

  await run('teleport.pin', { proxy: first, kind: 'db', name: 'smoke-redis' }, null);
  const pins = await run<TeleportPin[]>('teleport.pin', { proxy: second, kind: 'kube', name: 'eu-eks' }, null);
  const pinned = (await run<TeleportDatabase[]>('teleport.db.list', {}, null)).filter((d) => d.pinned).map((d) => d.name);
  check('teleport: databases and Kubernetes clusters of any cluster can be pinned', pins.length === 2 && pinned.join() === 'smoke-redis', { pins, pinned });

  const redis = await open({ database: 'smoke-redis' });
  const again = await open({ database: 'smoke-redis' });
  const other = await open({ proxy: second, database: 'second-redis' });
  const access = redis.connection?.access;
  check(
    'teleport: connecting finds the cluster and user, starts a tunnel and saves a connection that queries through it; connecting again reuses both, and each cluster has its own',
    access?.type === 'teleport' && access.proxy === first && access.dbUser === 'default' && again.tunnel.id === redis.tunnel.id && again.connection?.id === redis.connection?.id && other.tunnel.proxy === second && pong(await ping(redis.connection!.id)) && pong(await ping(other.connection!.id)),
    { access, again: again.tunnel.id === redis.tunnel.id, other: other.connection?.access },
  );

  const noName = await outcomeOf(t, 'teleport.db.connect', { database: 'analytics-pg', dbUser: 'readonly' });
  const noUser = await outcomeOf(t, 'teleport.db.connect', { database: 'orders-mysql' });
  const pg = await open({ database: 'analytics-pg', dbUser: 'readonly', dbName: 'analytics' });
  check(
    'teleport: a database with several users asks which, and PostgreSQL asks for the database name and tunnels with it',
    noName.code === 'INVALID_INPUT' && /dbName/.test(noName.message ?? '') && /app, readonly/.test(noUser.message ?? '') && pg.tunnel.dbName === 'analytics' && pg.connection?.kind === 'postgres' && pg.connection.database === 'analytics',
    { noName, noUser, tunnel: pg.tunnel },
  );
  await run('teleport.db.disconnect', { tunnelId: pg.tunnel.id }, null);
  await run('db.connection.delete', { id: pg.connection!.id }, ws.id);

  const save = (name: string, target: unknown) => run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name, access: target } }, ws.id);
  const broken = await save('broken', { type: 'teleport', proxy: first, database: 'broken-db', dbUser: 'default' });
  const brokenTest = await outcomeOf(t, 'db.connection.test', { id: broken.id });
  check('teleport: what tsh says when a tunnel fails is the connection error', brokenTest.code === 'REQUEST_FAILED' && /broken-db.*not found/.test(brokenTest.message ?? ''), brokenTest);

  // The program prints the value of `--key={{token}}` alone, as one quoting its settings would.
  const command = await save('via command', { type: 'command', command: `${fakeTsh.command} __forward {port} ${fixtures.fakeRedis.port} --key={{token}} --echo-values` });
  const commandTest = await run<DbConnectionTest>('db.connection.test', { id: command.id }, ws.id);
  const commandTunnel = (s: unknown) => (s as TeleportStatus).tunnels.find((x) => x.kind === 'command');
  const readBy = async (caller: 'ui' | 'mcp') => commandTunnel((await outcomeOf(t, 'teleport.status', {}, caller)).result);
  await until(async () => Boolean((await readBy('ui'))?.output.some((l) => l.startsWith('values '))), 5000);
  const [shown, toAgent] = [await readBy('ui'), await readBy('mcp')];
  check(
    'teleport: a tunnel command runs with its {{variables}} resolved but is shown as saved, and an agent reads its output with their values masked',
    commandTest.serverVersion === 'Redis 7.2.0-fake' && Boolean(shown?.target.includes('--key={{token}}')) && Boolean(shown?.output.includes('values s3cret')) && Boolean(toAgent?.output.includes('values ••••••••')) && !JSON.stringify(toAgent).includes('s3cret'),
    { shown, toAgent },
  );
  for (const { id } of [broken, command]) await run('db.connection.delete', { id }, ws.id);
  return { first: redis.connection!.id, second: other.connection!.id };
}

/** Read-only queries, write actions and who may run them: the user, agents by their permissions, nobody by accident on a protected cluster. */
async function kubernetes(t: SmokeContext): Promise<void> {
  const { host, check, run, rpc } = t;
  const { fakeTsh, first, second, prod, kubectl } = tools(t);
  const homeBefore = await fs.readFile(fakeTsh.homeKubeconfig, 'utf8');
  const query = (q: unknown, extra: Record<string, unknown> = {}) => run<KubeRunResult>('teleport.kube.query', { ...prod, query: q, ...extra }, null);
  const history = async () => (await run<{ entries: KubeHistoryEntry[] }>('teleport.kube.history.list', prod, null)).entries;

  const pods = { operation: 'list', params: { resource: 'pods', namespace: 'payments' } };
  const preview = await run<KubePreview>('teleport.kube.preview', { ...prod, query: pods }, null);
  const listed = await query(pods);
  const call = (await fakeTsh.kubectlCalls()).at(-1);
  const kubeconfig = call?.argv.at(-2)?.replace(/^--kubeconfig=/, '') ?? '';
  check(
    'kube: a query runs exactly the previewed command, on a private kubeconfig prepared once, and shows its output',
    listed.exitCode === 0 &&
      listed.stdout.includes('api-7d9f-abc12') &&
      !preview.contextConfirmed &&
      preview.setup !== null &&
      listed.setup === preview.setup &&
      listed.command === preview.command &&
      JSON.stringify(listed.argv.slice(-7)) === JSON.stringify(['kubectl', ...(call?.argv ?? [])]) &&
      call?.argv.slice(0, 4).join(' ') === 'get pods --namespace payments' &&
      call.argv.at(-1) === '--context=smoke.teleport.local-prod-eks' &&
      path.resolve(kubeconfig).startsWith(path.resolve(host.api.dataDir ?? '/nowhere')),
    { preview, listed, call },
  );

  // Followed until stopped. tsh kubectl runs kubectl in a second process that shares the output pipe: both have to end.
  await query({ operation: 'logs-follow', params: { pod: 'worker-5c8b-xyz34', namespace: 'payments', tail: 3 } }, { runId: 'smoke-follow' });
  const read = () => run<KubeStreamRead>('teleport.kube.stream.read', { runId: 'smoke-follow' }, null);
  const streamed = await until(async () => (await read()).lines.some((l) => l.endsWith('line 302')));
  const pid = (await kubectl()).findLast((c) => c.argv.includes('--follow'))?.pid;
  const wasAlive = processAlive(pid);
  await run('teleport.kube.cancel', { runId: 'smoke-follow' }, null);
  const ended = await until(async () => !(await read()).running && !processAlive(pid), 5000);
  check('kube: a followed log streams new lines until stopped, which ends the process doing the work and not just tsh', streamed && wasAlive && ended && (await read()).lines[0].endsWith('line 298'), { streamed, wasAlive, ended });

  // A CronJob trigger gets its job name in the preview, so what the preview gave back is what has to run.
  const trigger = await run<KubeActionPreview>('teleport.kube.action.preview', { ...prod, action: { action: 'cronjob-trigger', params: { name: 'nightly-report', namespace: 'payments' } } }, null);
  const triggered = await run<KubeActionResult>('teleport.kube.action', { ...prod, action: trigger.action }, null);
  const jobName = String((trigger.action.params as { jobName?: string }).jobName);
  const entries = await history();
  check(
    'kube actions: an action runs exactly as previewed and goes into the history as an action, never as a command line',
    triggered.exitCode === 0 && triggered.command === trigger.command && (await kubectl()).at(-1)?.args.join(' ') === `create job ${jobName} --from=cronjob/nightly-report --namespace payments` && entries.map((e) => e.kind).join() === 'action,query,query' && !JSON.stringify(entries).includes('kubectl'),
    { command: trigger.command, triggered, entries },
  );
  const actionEntry = entries[0];
  const listEntry = entries[2];

  // The history file edited by hand: read through the same validation as a live call.
  const historyFile = path.join(host.api.dataDir ?? '', 'teleport-kube', 'history.json');
  const onDisk = JSON.parse(await fs.readFile(historyFile, 'utf8')) as { entries: unknown[] };
  onDisk.entries.unshift({ ...listEntry, id: 'tampered-flag', query: { operation: 'list', params: { resource: 'pods', namespace: '--kubeconfig=/etc/passwd' } } }, { ...listEntry, id: 'tampered-op', query: { operation: 'exec', params: { pod: 'x' } } });
  // It is read again when its time changed.
  await new Promise((r) => setTimeout(r, 30));
  await fs.writeFile(historyFile, JSON.stringify(onDisk), 'utf8');
  const tampered = await outcomeOf(t, 'teleport.kube.history.rerun', { id: 'tampered-flag' });
  const rerun = await outcomeOf(t, 'teleport.kube.history.rerun', { id: listEntry.id }, 'mcp');
  check('kube: an agent may rerun a query from the history, and entries edited into the file with flags or other operations are dropped', tampered.code === 'NOT_FOUND' && rerun.ok && (rerun.result as KubeRunResult).stdout === listed.stdout && !(await history()).some((e) => e.id.startsWith('tampered')), { tampered, rerun: rerun.ok || rerun.message });

  // Over MCP, with a command line of its own beside the operation: ignored, never passed on.
  const raw = await rpc('tools/call', { name: 'teleport_kube_query', arguments: { ...prod, query: { operation: 'namespaces', params: {} }, args: ['delete', 'ns', 'payments'], command: 'kubectl delete ns payments' } });
  const rawText = raw.result?.content?.[0]?.text ?? '';
  check('mcp: an agent reads a cluster, and raw arguments it adds are never passed to kubectl', raw.result?.isError !== true && rawText.includes('kube-system') && (await kubectl()).at(-1)?.args.join(' ') === 'get namespaces', rawText.slice(0, 200));

  let calls = (await kubectl()).length;
  const reaches = async () => (await kubectl()).length - calls;
  const outside: Outcome[] = [];
  for (const q of [
    { operation: 'exec', params: { pod: 'api-7d9f-abc12', command: ['sh'] } },
    { operation: 'list', params: { resource: 'secrets' } },
    { operation: 'get', params: { resource: 'pods', name: '-oyaml', namespace: 'payments' } },
  ]) outside.push(await outcomeOf(t, 'teleport.kube.query', { ...prod, query: q }, 'mcp'));
  for (const action of [
    { action: 'exec', params: { pod: 'api-7d9f-abc12', namespace: 'payments', command: ['sh'] } },
    { action: 'delete', params: { kind: 'secrets', name: 'db-password', namespace: 'payments' } },
    { action: 'delete', params: { kind: 'pods', name: '--all', namespace: 'payments' } },
    { action: 'set-image', params: { kind: 'deployments', name: 'api', namespace: 'payments', container: 'api', image: 'nginx; rm -rf /' } },
  ]) outside.push(await outcomeOf(t, 'teleport.kube.action', { ...prod, action }));
  outside.push(await outcomeOf(t, 'teleport.kube.query', { proxy: first, cluster: '--insecure-skip-tls-verify', query: pods }));
  outside.push(await outcomeOf(t, 'teleport.kube.portForward.start', { ...prod, ...API_FORWARD, name: '--address=0.0.0.0' }));
  check('kube: queries, actions and port forwards outside the catalogue (exec, secrets, flags as names) are refused and never reach kubectl', outside.length === 9 && outside.every((o) => o.code === 'INVALID_INPUT') && (await reaches()) === 0, outside.map((o) => o.message ?? 'ok'));

  // ---------- agents ----------
  const configBefore = JSON.stringify(host.config.get().teleport);
  const gated: [string, unknown][] = [
    ['teleport.login', { proxy: first }],
    ['teleport.logout', {}],
    ['teleport.cluster.add', { proxy: 'third.teleport.example.com' }],
    ['teleport.cluster.remove', { proxy: second }],
    ['teleport.cluster.autoRenew', { proxy: first, enabled: true }],
    ['teleport.cluster.inAppSignIn', { proxy: first, enabled: true }],
    ['teleport.pin', { proxy: second, kind: 'db', name: 'second-mysql' }],
    ['teleport.db.disconnect', { database: 'smoke-redis' }],
    ['teleport.kube.login', prod],
    ['teleport.kube.action', { ...prod, action: SCALE }],
    ['teleport.kube.portForward.start', { ...prod, ...API_FORWARD }],
    ['teleport.kube.portForward.stop', { id: 'x' }],
    ['teleport.kube.protect', { ...prod, protected: false }],
    ['teleport.kube.history.rerun', { id: actionEntry.id }],
    ['teleport.kube.history.delete', { id: actionEntry.id }],
    ['teleport.kube.history.clear', {}],
  ];
  const open: string[] = [];
  for (const [id, input] of gated) if ((await outcomeOf(t, id, input, 'mcp')).code !== 'MUTATION_BLOCKED') open.push(id);
  const focus = await outcomeOf(t, 'teleport.window.focus', { focused: true }, 'mcp', true);
  const unnamed = await askedOutcome(t, 'teleport.login', {});
  check(
    'mcp: everything that changes a session, a cluster, a pin, a tunnel, the history or Kubernetes is refused to agents by default; no agent may claim the window is in front, or ask to log in without naming the cluster',
    open.length === 0 && focus.code === 'INVALID_INPUT' && unnamed.code === 'INVALID_INPUT' && !unnamed.asked && (await reaches()) === 0 && JSON.stringify(host.config.get().teleport) === configBefore && (await history()).some((e) => e.id === actionEntry.id),
    { open, focus, unnamed },
  );

  // A rule on one action, teleport.kube.action#delete: only a delete waits for the user, and runs once allowed.
  {
    const mcpBefore = structuredClone(host.config.get().mcp);
    const permissions: AgentPermissions = { mode: 'allow', rules: [{ match: 'teleport.kube.action#delete', action: 'ask' }] };
    await run('config.update', { patch: { mcp: { ...mcpBefore, permissions } } }, null);
    try {
      const scaled = await outcomeOf(t, 'teleport.kube.action', { ...prod, action: SCALE }, 'mcp');
      calls = (await kubectl()).length;
      const deleting = outcomeOf(t, 'teleport.kube.action', { ...prod, action: { action: 'delete', params: { kind: 'pods', name: 'worker-5c8b-xyz34', namespace: 'payments' } } }, 'mcp');
      let asked: PendingApproval | undefined;
      await until(async () => Boolean((asked = (await run<PendingApproval[]>('mcp.approval.list', {}, null)).find((p) => p.commandId === 'teleport.kube.action'))));
      const reachedBefore = await reaches();
      if (asked) await run('mcp.approval.respond', { id: asked.id, choice: 'once' }, null);
      const deleted = await deleting;
      check(
        'mcp: under a rule that asks about deletes a scale runs at once, and a delete waits for an approval that names it',
        scaled.ok && asked?.action === 'delete' && reachedBefore === 0 && deleted.ok && (deleted.result as KubeActionResult).stdout.includes('deleted') && (await reaches()) === 1 && (await history())[0].caller === 'mcp',
        { scaled, asked, reachedBefore, deleted },
      );
    } finally {
      await run('config.update', { patch: { mcp: mcpBefore } }, null);
    }
  }

  // ---------- a protected cluster: the user types its name, agents are refused whatever their permissions ----------
  calls = (await kubectl()).length;
  const protecting = await outcomeOf(t, 'teleport.kube.protect', { ...prod, protected: true }, 'mcp');
  const isProtected = () => host.config.get().teleport.protectedKubes.map((k) => k.name).join() === 'prod-eks';
  const untyped = [
    await outcomeOf(t, 'teleport.kube.action', { ...prod, action: SCALE }),
    await outcomeOf(t, 'teleport.kube.action', { ...prod, action: SCALE, confirmCluster: 'prod' }),
    await outcomeOf(t, 'teleport.kube.history.rerun', { id: actionEntry.id }),
  ];
  check('kube protected: an agent may protect a cluster, and then an action or its rerun needs the cluster name typed', protecting.ok && isProtected() && untyped.every((o) => o.code === 'INVALID_INPUT' && o.reason === 'protected-cluster') && (await reaches()) === 0, { protecting, untyped });

  const refusals: [string, Record<string, unknown>, string][] = [
    ['teleport.kube.action', { ...prod, action: SCALE }, 'protected-cluster'],
    ['teleport.kube.portForward.start', { ...prod, ...API_FORWARD }, 'protected-cluster'],
    ['teleport.kube.protect', { ...prod, protected: false }, 'protected-cluster'],
    // Decided by the rules for the rerun rather than for the action, so agents never get it, on any cluster.
    ['teleport.kube.history.rerun', { id: actionEntry.id }, 'rerun-action'],
  ];
  const wrong: unknown[] = [];
  for (const [id, input, reason] of refusals) {
    const confirmed = id === 'teleport.kube.action' || id === 'teleport.kube.history.rerun' ? { ...input, confirmCluster: 'prod-eks' } : input;
    const allowed = await outcomeOf(t, id, confirmed, 'mcp', true);
    const asked = await askedOutcome(t, id, confirmed);
    if (!refusedFor(allowed, reason) || !refusedFor(asked, reason) || asked.asked) wrong.push({ id, allowed, asked });
  }
  check('kube protected: agents allowed everything, or that would have to ask, are refused actions, port forwards, action reruns and unprotecting, without the user being asked', wrong.length === 0 && isProtected() && (await reaches()) === 0, wrong);

  // tsh kube login also takes other names for a cluster (an auto-discovered one's short name), which would get past the list.
  const otherNames = [
    await outcomeOf(t, 'teleport.kube.action', { proxy: first, cluster: 'PROD-EKS', action: SCALE }, 'mcp', true),
    await outcomeOf(t, 'teleport.kube.portForward.start', { proxy: first, cluster: 'prod', ...API_FORWARD }, 'mcp', true),
    await outcomeOf(t, 'teleport.kube.protect', { proxy: first, cluster: 'DEV-EKS', protected: true }, 'mcp'),
    await outcomeOf(t, 'teleport.kube.action', { proxy: first, cluster: 'prod', action: SCALE }),
  ];
  check('kube protected: changes, port forwards and protecting take the exact listed cluster name only, so another name cannot reach a protected cluster', otherNames.every((o) => o.code === 'NOT_FOUND') && isProtected() && (await reaches()) === 0, otherNames);

  await run('config.update', { patch: { teleport: { ...host.config.get().teleport, agentActionsOnProtected: true } } }, null);
  const switched = await outcomeOf(t, 'teleport.kube.action', { ...prod, action: SCALE }, 'mcp', true);
  await run('config.update', { patch: { teleport: { ...host.config.get().teleport, agentActionsOnProtected: false } } }, null);
  await run('teleport.kube.protect', { ...prod, protected: false }, null);
  check('kube protected: the switch in Settings lets agents act there, and the user can unprotect it', switched.ok && host.config.get().teleport.protectedKubes.length === 0, switched);
  check("kube: the terminal's own kubeconfig is untouched by all of this", homeBefore.includes('current-context: smoke.teleport.local-dev-eks') && (await fs.readFile(fakeTsh.homeKubeconfig, 'utf8')) === homeBefore);
}

/** Keep me logged in: a certificate about to end is renewed, and what held the old one comes back. */
async function renewal(t: SmokeContext, connections: { first: string }): Promise<void> {
  const { check, run } = t;
  const { fakeTsh, first, second, prod, status, tunnelOf, renewalOf, loginsTo, kubectl, forwards, ping, pong } = tools(t);
  const kubeLogins = async () => (await fakeTsh.calls()).filter((a) => a.slice(0, 3).join(' ') === 'kube login prod-eks').length;
  const forwardPid = async () => (await kubectl()).findLast((c) => c.args[0] === 'port-forward')?.pid;

  const forward = await run<KubePortForward>('teleport.kube.portForward.start', { ...prod, ...API_FORWARD }, null);
  const oldPid = await forwardPid();
  const banner = await readBanner(forward.localPort);
  check(
    'kube port forward: a TCP connection to 127.0.0.1 reaches the target, listening on no other address',
    forward.state === 'running' && banner === 'fake port-forward services/api:80 in payments' && (await kubectl()).at(-1)?.args.join(' ') === `port-forward services/api ${forward.localPort}:80 --address 127.0.0.1 --namespace payments`,
    { forward, banner },
  );

  const [tunnel, otherTunnel] = [await tunnelOf('smoke-redis'), await tunnelOf('second-redis')];
  const [loginsBefore, kubeLoginsBefore] = [(await loginsTo(first)).length, await kubeLogins()];
  await fakeTsh.setValidUntil(first, new Date(Date.now() + 10 * 60_000));
  await run('teleport.cluster.autoRenew', { proxy: first, enabled: true }, null);
  await until(async () => (await renewalOf(first))?.lastResult === 'ok');
  const renewed = clusterOf(await status(), first);
  check(
    'teleport renew: with Keep me logged in on, a certificate about to end is replaced with one login',
    renewed?.renewal?.lastResult === 'ok' && renewed.state === 'logged-in' && new Date(renewed.validUntil ?? 0).getTime() > Date.now() + 60 * 60_000 && (await loginsTo(first)).length === loginsBefore + 1,
    { renewed, logins: (await loginsTo(first)).length - loginsBefore },
  );
  await until(async () => {
    const now = await tunnelOf('smoke-redis');
    return Boolean(now && now.pid !== tunnel?.pid && now.users.length === tunnel?.users.length);
  });
  const restarted = await tunnelOf('smoke-redis');
  check(
    "teleport renew: the cluster's tunnel restarts on the same port and its connection keeps working; another cluster's is left alone",
    Boolean(tunnel?.users.length) && restarted?.pid !== tunnel?.pid && restarted?.port === tunnel?.port && pong(await ping(connections.first)) && Boolean(otherTunnel) && (await tunnelOf('second-redis'))?.pid === otherTunnel?.pid,
    { tunnel, restarted },
  );

  // The forward still holds the old certificate: when its kubectl dies of it, it starts again on the same port.
  const after = await run<KubeRunResult>('teleport.kube.query', { ...prod, query: { operation: 'version', params: {} } }, null);
  if (oldPid) process.kill(oldPid);
  await until(async () => (await forwards()).some((f) => f.state === 'running' && f.id !== forward.id));
  const [back] = await forwards();
  const reached = await readBanner(forward.localPort);
  check(
    'teleport renew: the next query prepares its kubeconfig once more, and a port forward that dies of the old certificate starts again on the same port',
    after.exitCode === 0 && (await kubeLogins()) === kubeLoginsBefore + 1 && Boolean(oldPid) && back?.id !== forward.id && back?.localPort === forward.localPort && reached === banner,
    { kubeLogins: (await kubeLogins()) - kubeLoginsBefore, back, reached },
  );
  const newPid = await forwardPid();
  const wasAlive = processAlive(newPid);
  await run('teleport.kube.portForward.stop', { id: back.id }, null);
  check('kube port forward: stopping it ends its whole process tree and frees the port', wasAlive && (await forwards()).length === 0 && (await until(() => !processAlive(newPid), 5000)) && (await readBanner(forward.localPort)) === null, { wasAlive, alive: processAlive(newPid) });

  // An expired certificate needs the browser, which must not come up while the user works in another app.
  await run('teleport.window.focus', { focused: false }, null);
  const secondLogins = (await loginsTo(second)).length;
  await fakeTsh.expire(second);
  const held = clusterOf(await run<TeleportStatus>('teleport.cluster.autoRenew', { proxy: second, enabled: true }, null), second);
  const heldLogins = (await loginsTo(second)).length - secondLogins;
  await run('teleport.window.focus', { focused: true }, null);
  await until(async () => (await renewalOf(second))?.lastResult === 'ok');
  const inFront = await status();
  check(
    'teleport renew: a renewal that opens the browser waits until Quiver is in front, then runs and shows the browser link',
    held?.state === 'expired' && held.renewal?.waitingForFocus === true && heldLogins === 0 && clusterOf(inFront, second)?.state === 'logged-in' && inFront.loginOutput.some((l) => l.includes('http://127.0.0.1:61234')),
    { held, heldLogins, output: inFront.loginOutput },
  );
  for (const proxy of [first, second]) await run('teleport.cluster.autoRenew', { proxy, enabled: false }, null);
}

/** Sign in inside Quiver: the identity provider's session is kept, so an ended certificate is replaced without the browser. */
async function signInInside(t: SmokeContext, connections: { first: string; second: string }): Promise<void> {
  const { host, check, run, ws } = t;
  const { fakeTsh, first, second, status, tunnelOf, renewalOf, loginsTo, ping, pong } = tools(t);
  // Saved cookies get 1.5 s (instead of 4) to finish the sign-in before its window shows.
  process.env.QUIVER_TELEPORT_SIGNIN_REVEAL_MS = '1500';
  const events = async (since = 0) => (await fakeTsh.ssoEvents()).slice(since).map((e) => e.event);
  const relogins = async () => (await events()).filter((e) => e === 'tunnel-relogin').length;
  const logins = async () => (await loginsTo(first)).length;
  const windows = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.getTitle().startsWith('Sign in to Teleport'));
  const cookie = async () => (await session.fromPartition(teleportSignInPartition(first)).cookies.get({ url: 'http://127.0.0.1/', name: 'fake_idp' }))[0]?.value ?? null;
  const setting = (id: 'autoRenew' | 'inAppSignIn', enabled: boolean) => run<TeleportStatus>(`teleport.cluster.${id}`, { proxy: first, enabled }, null);
  /** Wait for the sign-in window to stop at the identity provider's form, then sign in there as the user would. */
  const signInAtForm = async (since: number): Promise<boolean> => {
    if (!(await until(async () => (await events(since)).includes('form')))) return false;
    const win = windows()[0];
    if (!win || !(await until(() => !win.isDestroyed() && !win.webContents.isLoading() && win.webContents.getURL().includes('/idp/authorize')))) return false;
    await win.webContents.executeJavaScript(`document.getElementById('fake-idp-sign-in').click()`);
    return true;
  };

  await fakeTsh.expire(first);
  await status(true);
  const loginsBefore = await logins();
  const ended = await host.invoke('db.query.run', { connectionId: connections.first, query: 'PING', record: false }, { caller: 'ui', workspaceId: ws.id });
  check(
    'teleport: a query on an expired certificate asks for a login to that cluster, while the other cluster keeps working',
    !ended.ok && ended.error.code === 'TELEPORT_LOGIN_REQUIRED' && (ended.error.details as { proxy?: string }).proxy === first && (await logins()) === loginsBefore && pong(await ping(connections.second)),
    ended,
  );

  await setting('inAppSignIn', true);
  let since = (await events()).length;
  const signingIn = run<TeleportLoginResult>('teleport.login', { proxy: first }, null);
  const signedIn = await signInAtForm(since);
  const result = await signingIn;
  check(
    'teleport sign-in: with Sign in inside Quiver on, the link opens in a Quiver window instead of the browser; signing in there logs in, closes it and keeps the cookie in a jar of its own',
    signedIn && result.ok && Boolean((await loginsTo(first)).at(-1)?.includes('--browser=none')) && (await events(since)).join() === 'form,signed-in,silent,callback' && (await cookie()) === 'signed-in' && (await until(() => windows().length === 0)),
    { signedIn, output: result.output, events: await events(since), windows: windows().length },
  );

  // The certificate ends while the user works in another app: the poll finds it, and the kept sign-in replaces it unseen.
  process.env.QUIVER_TELEPORT_POLL_MS = '200';
  await run('teleport.window.focus', { focused: false }, null);
  await setting('autoRenew', true);
  since = (await events()).length;
  await fakeTsh.expire(first);
  await until(async () => (await renewalOf(first))?.lastResult === 'ok');
  check('teleport sign-in: in the background an expired certificate is noticed and renewed on the kept sign-in, without a form', clusterOf(await status(), first)?.state === 'logged-in' && (await events(since)).join() === 'silent,callback', { events: await events(since), renewal: await renewalOf(first) });
  delete process.env.QUIVER_TELEPORT_POLL_MS;
  // Off and on again also forgets that renewal, which the ten minutes between attempts would hold against the next.
  await setting('autoRenew', false);

  await setting('inAppSignIn', false);
  check('teleport sign-in: turning it off forgets the kept sign-in', (await cookie()) === null, await cookie());
  await setting('inAppSignIn', true);
  since = (await events()).length;
  await fakeTsh.expire(first);
  await setting('autoRenew', true);
  const waits = await until(async () => (await renewalOf(first))?.waitingForFocus === true);
  const quiet = await status();
  const unseen = (await events(since)).join() === 'form' && !quiet.loginInProgress && !clusterOf(quiet, first)?.renewal?.lastError && (await until(() => windows().length === 0));
  since = (await events()).length;
  await run('teleport.window.focus', { focused: true }, null);
  const atForm = await signInAtForm(since);
  const done = await until(async () => (await renewalOf(first))?.lastResult === 'ok');
  check('teleport sign-in: a background renewal that needs the user shows no window and waits, then asks once Quiver is in front', waits && unseen && atForm && done, { waits, unseen, atForm, renewal: await renewalOf(first), events: await events(since) });
  await setting('autoRenew', false);

  // A tunnel's own tsh that meets an ended certificate logs in by itself in the system browser. Quiver stops the tunnel
  // first; the user's next query logs in through Quiver, an agent's does not.
  const relogged = await relogins();
  const tunnelUp = pong(await ping(connections.first)) && (await tunnelOf('smoke-redis')) !== null;
  await fakeTsh.setValidUntil(first, new Date(Date.now() + 30_000));
  await status(true);
  const stopped = await until(async () => (await tunnelOf('smoke-redis')) === null);
  let count = await logins();
  const agent = await ping(connections.first, 'mcp');
  check('teleport sign-in db: a certificate about to end stops its database tunnel, and an agent that queries then starts no login', tunnelUp && stopped && agent.code === 'TELEPORT_LOGIN_REQUIRED' && (await logins()) === count, { tunnelUp, stopped, agent });
  await fakeTsh.expire(first);
  await status(true);
  since = (await events()).length;
  const mine = await ping(connections.first);
  check(
    "teleport sign-in db: the user's query on an expired certificate signs in inside Quiver on the kept sign-in, and runs",
    pong(mine) && (await logins()) === count + 1 && Boolean((await loginsTo(first)).at(-1)?.includes('--browser=none')) && (await events(since)).join() === 'silent,callback' && (await relogins()) === relogged,
    { mine, events: await events(since) },
  );

  // The certificate ends behind Quiver's back: the tunnel's tsh starts a login on its next connection, and is stopped.
  await status(true);
  const running = await tunnelOf('smoke-redis');
  await fakeTsh.expire(first);
  await readBanner(running?.port ?? 0);
  check('teleport sign-in db: a tunnel whose tsh starts a login of its own is stopped at once', Boolean(running) && (await until(async () => (await tunnelOf('smoke-redis')) === null)) && (await relogins()) === relogged + 1, { running, relogins: (await relogins()) - relogged });
  await status(true);

  // A connection whose proxy is a {{variable}} goes by the cluster it resolves to, since no cluster has the variable's name.
  const envFile = path.join(t.folder, '.env');
  const envBefore = await fs.readFile(envFile, 'utf8').catch(() => null);
  await fs.writeFile(envFile, `TELEPORT_PROXY=${first}\n`, 'utf8');
  const templated = await run<DbConnectionSummary>('db.connection.save', { connection: { kind: 'redis', name: 'templated teleport', access: { type: 'teleport', proxy: '{{TELEPORT_PROXY}}', database: 'smoke-redis', dbUser: 'default' } } }, ws.id);
  count = await logins();
  const refused = await ping(templated.id, 'mcp');
  const refusedLogins = (await logins()) - count;
  const ran = await ping(templated.id);
  check('teleport sign-in db: a connection whose proxy is a {{variable}} is held to the same, by the cluster it resolves to', refused.code === 'TELEPORT_LOGIN_REQUIRED' && refusedLogins === 0 && pong(ran) && (await logins()) === count + 1 && (await relogins()) === relogged + 1, { refused, ran });
  await run('db.connection.delete', { id: templated.id }, ws.id);
  if (envBefore === null) await fs.rm(envFile, { force: true });
  else await fs.writeFile(envFile, envBefore, 'utf8');

  await setting('inAppSignIn', false);
  delete process.env.QUIVER_TELEPORT_SIGNIN_REVEAL_MS;
}

/** The sidebar, then the query view of one Kubernetes cluster: a query, a followed log, actions behind their confirmation, a port forward. */
async function window(t: SmokeContext, u: UiContext): Promise<void> {
  const { js, wait, see, shot } = u;
  const { host, check, run, ws } = t;
  const { second, prod, status, kubectl, forwards } = tools(t);
  const find = (testid: string) => `document.querySelector('[data-testid=${testid}]')`;
  const row = (testid: string, name: string) => `[...document.querySelectorAll('[data-testid=${testid}]')].find((r) => r.textContent.includes('${name}'))`;
  const text = (testid: string) => js(`${find(testid)}?.textContent ?? null`) as Promise<string | null>;
  const click = (testid: string) => js(`${find(testid)}?.click()`);
  const openModule = () => js(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '') === 'Teleport')?.click()`);
  // Set the value as a user would: the native setter, then the events a browser fires (a select fires input, then change).
  const setField = async (testid: string, value: string) => {
    await see(find(testid));
    await js(`(() => {
      const el = ${find(testid)};
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      if (el instanceof HTMLSelectElement) el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  };
  /** Press a button once the form allows it: after a change it checks the fields again first. */
  const press = async (testid: string) => {
    await see(`${find(testid)}?.disabled === false`);
    await click(testid);
  };

  await run('teleport.db.connect', { database: 'smoke-redis' }, ws.id);
  await js(`document.documentElement.classList.add('dark')`);
  await openModule();
  // Every list comes from tsh processes of its own.
  const filled = await see(
    `document.querySelectorAll('[data-testid=teleport-db]').length === 6 && document.querySelectorAll('[data-testid=teleport-kube]').length === 3 && ${row('teleport-kube', 'dev-eks')}?.textContent.includes('terminal') && /:\\d+/.test(${row('teleport-db', 'smoke-redis')}?.textContent ?? '')`,
  );
  const clusters = (await js(`[...document.querySelectorAll('[data-testid=teleport-cluster]')].map((r) => r.getAttribute('data-state') + ' ' + r.textContent)`)) as string[];
  const pins = await js(`document.querySelectorAll('[data-testid=teleport-pin]').length`);
  check('ui: the sidebar lists both clusters with the time left, their databases with the running tunnel, their Kubernetes clusters and the pins', filled && clusters.length === 2 && clusters.every((c) => c.startsWith('logged-in ') && /\d+h \d+m/.test(c)) && pins === 2, { filled, clusters, pins });
  await shot('09-teleport-dark');

  const secondCluster = `document.querySelector('[data-testid=teleport-cluster][data-proxy="${second}"]')`;
  await js(`${secondCluster}?.querySelector('[data-testid=teleport-cluster-menu]')?.click()`);
  await see(find('teleport-menu-auto-renew'));
  await click('teleport-menu-auto-renew');
  const saysSo = await see(`${secondCluster}?.querySelector('[data-testid=teleport-renew-auto]')`);
  check('ui: Keep me logged in is turned on from the cluster menu, and the cluster then says so', saysSo && host.config.get().teleport.autoRenew.includes(second), host.config.get().teleport.autoRenew);
  await run('teleport.cluster.autoRenew', { proxy: second, enabled: false }, null);

  await js(`[...(${row('teleport-db', 'smoke-redis')}?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === 'Stop')?.click()`);
  const tunnelGone = (await see(`!/:\\d+/.test(${row('teleport-db', 'smoke-redis')}?.textContent ?? ':0')`)) && !(await status()).tunnels.some((x) => x.target === 'smoke-redis');
  await js(`${row('teleport-pin', 'smoke-redis')}?.click()`);
  const revealed = await see(`document.querySelector('[data-tab-type="db.redis"]') && document.querySelector('aside')?.textContent.includes('Databases') && document.querySelector('aside').textContent.includes('smoke-redis')`);
  check('ui: a tunnel is stopped from its row, and its pin connects again and opens the database in the Databases tree', tunnelGone && revealed, { tunnelGone, revealed });

  // ---------- the query view ----------
  await js(`document.documentElement.classList.remove('dark')`);
  await openModule();
  await see(row('teleport-kube', 'prod-eks'));
  await js(`${row('teleport-kube', 'prod-eks')}.click()`);
  await setField('kube-field-namespace', 'payments');
  await press('kube-run');
  await see(`${find('kube-output')}?.textContent.includes('api-7d9f-abc12') && ${find('kube-status')}?.dataset.exit === '0'`);
  const listing = await text('kube-output');
  check('ui: clicking a Kubernetes cluster opens its query view, which previews and runs a query', (await js(`${find('kube-query')}?.dataset.cluster`)) === 'prod-eks' && (await text('kube-preview')) === 'kubectl get pods --namespace payments' && Boolean(listing?.includes('api-7d9f-abc12')), { preview: await text('kube-preview'), listing });
  await shot('11b-kube-query-light');

  await setField('kube-operation', 'logs-follow');
  await setField('kube-field-pod', 'worker-5c8b-xyz34');
  await press('kube-run');
  const following = await see(`${find('kube-status')}?.dataset.state === 'running' && ${find('kube-output')}?.textContent.includes('line 302')`);
  const followPid = (await kubectl()).findLast((c) => c.argv.includes('--follow'))?.pid;
  await click('kube-stop');
  const formBack = await see(find('kube-run'));
  check('ui: a log is followed until Stop, which frees the form and ends the process', following && Boolean(followPid) && formBack && (await until(() => !processAlive(followPid), 5000)), { following, formBack, alive: processAlive(followPid) });

  const dialog = () => js(`(() => { const d = ${find('kube-action-confirm')}; return d && { command: ${find('kube-confirm-command')}?.textContent ?? '', disabled: ${find('kube-confirm-run')}?.disabled, name: Boolean(${find('kube-confirm-name')}), cluster: Boolean(${find('kube-confirm-cluster')}) }; })()`) as Promise<{ command: string; disabled: boolean; name: boolean; cluster: boolean } | null>;
  const sent = async (verb: string) => (await kubectl()).filter((c) => c.args.join(' ').startsWith(verb)).length;
  const scalesBefore = await sent('scale');
  await setField('kube-operation', 'scale');
  await setField('kube-field-name', 'api');
  await setField('kube-field-replicas', '0');
  await press('kube-run');
  await see(find('kube-action-confirm'));
  const scaling = await dialog();
  await shot('11d-kube-action-confirm');
  const unconfirmed = (await sent('scale')) - scalesBefore;
  await setField('kube-confirm-name', 'api');
  await press('kube-confirm-run');
  const scaled = await see(`${find('kube-output')}?.textContent.includes('deployment.apps/api scaled')`);
  check(
    'ui: an action shows the exact command first, a destructive one runs only once the name is typed, and then runs once',
    Boolean(scaling?.command.includes(' kubectl scale deployments api --namespace payments --replicas 0 --kubeconfig=')) && scaling?.disabled === true && scaling.name && !scaling.cluster && unconfirmed === 0 && scaled && (await sent('scale')) === scalesBefore + 1,
    { scaling, unconfirmed, scaled },
  );

  await js(`(() => { const r = ${row('teleport-kube', 'prod-eks')}; const box = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 20, clientY: box.top + 5 })); })()`);
  await see(find('kube-menu-protect'));
  await click('kube-menu-protect');
  const marked = await see(`${find('kube-protected')} && ${row('teleport-kube', 'prod-eks')}?.dataset.protected === 'true'`);
  await setField('kube-operation', 'rollout-restart');
  await press('kube-run');
  await see(find('kube-action-confirm'));
  const restarting = await dialog();
  await setField('kube-confirm-cluster', 'prod-eks');
  await press('kube-confirm-run');
  const restarted = await see(`${find('kube-output')}?.textContent.includes('deployment.apps/api restarted')`);
  check('ui: a cluster protected from its context menu is marked, and an action on it asks for the cluster name', marked && restarting?.disabled === true && restarting.cluster && restarted, { marked, restarting, restarted });
  await run('teleport.kube.protect', { ...prod, protected: false }, null);

  await click('kube-forward-new');
  await setField('kube-forward-name', 'api');
  await setField('kube-forward-remote', '80');
  await press('kube-forward-start');
  await see(`${find('kube-forward')}?.dataset.state === 'running'`);
  const [forward] = await forwards();
  const shown = await text('kube-forward');
  const banner = forward ? await readBanner(forward.localPort) : null;
  await shot('11f-kube-forwards');
  await click('kube-forward-stop');
  const gone = await see(`!${find('kube-forward')}`);
  check(
    'ui: the Port forwards panel starts a forward, shows its local port and stops it',
    Boolean(shown?.includes('services/api:80') && shown.includes(`:${forward?.localPort}`)) && banner === 'fake port-forward services/api:80 in payments' && gone && (await forwards()).length === 0,
    { shown, banner, gone },
  );
  await js(`document.querySelector('[role=tab][aria-selected=true] [aria-label="Close tab"]')?.click()`);
  await wait(200);

  // The link of a read of a cluster: nothing of tsh or kubectl runs for it before Load, and the query itself takes Run.
  const ran = (await kubectl()).length;
  const target = { proxy: prod.proxy, cluster: prod.cluster };
  const loadedLink = await loadLinked(t, u, 'teleport.kube', undefined, { ...target, values: 'namespace=payments' }, async () => (await kubectl()).length === ran);
  const pane = linkedPane('teleport.kube');
  const previewed = await see(`${pane}?.querySelector('[data-testid=kube-preview]')?.textContent.includes('kubectl get pods --namespace payments')`);
  await shot('11g-kube-from-link');
  const notRun = (await js(`${pane}?.querySelector('[data-testid=kube-output]')?.textContent.includes('api-7d9f-abc12') ?? false`)) === false;
  const refused = await refusedLinks(t, u, [{ target: 'teleport.kube', params: { ...target, operation: 'scale', values: 'name=api&replicas=0' } }]);
  // One that names no namespace does not take the one last used on this machine: the sender saw something else.
  const loadedBare = await loadLinked(t, u, 'teleport.kube', undefined, { ...target, values: 'resource=services' });
  const bare = await see(`${pane}?.querySelector('[data-testid=kube-preview]')?.textContent.includes('kubectl get services')`);
  await wait(300);
  const preview = String(await js(`${pane}?.querySelector('[data-testid=kube-preview]')?.textContent.trim()`));
  const noNamespace = loadedBare && bare && !preview.includes('payments');
  await js(`document.querySelector('[role=tab][aria-selected=true] [aria-label="Close tab"]')?.click()`);
  await wait(200);
  check(
    'ui: a link to a query of a Kubernetes cluster waits for Load, which fills in what it names and leaves Run to the user; one with an action is refused',
    loadedLink && previewed && notRun && noNamespace && refused[0]!.includes('operations that read'),
    { loadedLink, previewed, notRun, preview, refused },
  );
  await js(`document.querySelector('[role=tab][aria-selected=true] [aria-label="Close tab"]')?.click()`);
  await wait(200);
}
