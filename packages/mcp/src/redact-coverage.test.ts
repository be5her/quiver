import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Host } from '../../../src/main/host';
import { buildMcpServer, toolNameFor } from './index';

/**
 * Secrets are masked for agents. A command that returns a saved definition (a request, a server, a connection) masks
 * its credentials with a `redact`; every other command visible to agents is listed here with why it needs none. A new
 * command fails this test until it does one or the other.
 */
const reasons: Record<string, string[]> = {
  'returns ids, names, counts or flags, no credentials': [
    'api.request.delete',
    'api.request.cancel',
    'api.response.save',
    'api.cookie.set',
    'api.cookie.delete',
    'api.cookie.clear',
    'api.oauth2.clear',
    'api.collection.delete',
    'api.collection.run',
    'api.collection.reorder',
    'api.history.clear',
    'api.run.cancel',
    'api.request.stream.stop',
    'api.import.openapi',
    'api.import.postman',
    'api.import.insomnia',
    'api.import.har',
    'api.origins.list',
    'api.origins.forget',
    'api.certificate.delete',
    'mcp.server.delete',
    'mcp.ping',
    'mcp.logging.level',
    'mcp.log.clear',
    'mock.server.delete',
    'mock.request.clear',
    'realtime.connection.delete',
    'realtime.message.clear',
    'runner.task.delete',
    'runner.script.delete',
    'runner.proc.list',
    'runner.proc.start',
    'runner.proc.stop',
    'runner.proc.restart',
    'runner.proc.input',
    'todo.list',
    'todo.add',
    'todo.update',
    'todo.remove',
    'todo.clear',
    'workspace.list',
    'workspace.open',
    'workspace.close',
    'workspace.recent',
    'app.info',
    'app.background.status',
    'app.background.set',
    'app.update.check',
    'app.update.channel',
    'app.update.download',
    'app.update.install',
  ],
  'masked in the handler, with the secrets of that send (its credentials, secret variables, the jar’s cookies); send and introspect also scrub errors from before the send (the OAuth 2.0 step) with their scrubError': [
    'api.request.send',
    'api.request.stream.read',
    'api.graphql.introspect',
    'api.export.curl',
    'api.export.code',
  ],
  'returns the token masked (or only whether one is cached), never the secret; errors scrubbed by its scrubError': ['api.oauth2.token', 'api.oauth2.status'],
  'secret variables are masked by the environment layer itself (left alone on purpose)': [
    'api.environment.list',
    'api.environment.get',
    'api.environment.create',
    'api.environment.save',
    'api.environment.delete',
    'api.environment.active',
    'api.environment.setActive',
    'api.variables.list',
    'api.variables.set',
    'api.variables.define',
  ],
  'certificate views carry no passphrase, and agents get file names only': ['api.certificate.list', 'api.certificate.save'],
  'scrubbed in the handler, before its filters run, with the secrets it was connected or sent with': ['mcp.log.list', 'realtime.message.list', 'realtime.message.wait'],
  'scripts found in the project’s own files, which agents can read anyway': ['runner.task.discover'],
  'the user’s own input; live data': ['db.history.list', 'logs.history.list', 'metabase.history.list', 'queues.history.list'],
  'live data an agent asks for (rows, keys, schema, query results), not a credential of Quiver’s; errors quoting a server’s reply have the connection’s own secret scrubbed where they are built (db: by its scrubError)': [
    'db.connection.databases',
    'db.schema.databases',
    'db.schema.tables',
    'db.schema.table',
    'db.schema.columns',
    'db.table.rows',
    'db.table.apply',
    'db.query.run',
    'db.query.cancel',
    'db.transaction',
    'db.query.list',
    'db.query.get',
    'db.query.save',
    'db.query.delete',
    'db.export',
    'db.history.clear',
    'db.redis.keys',
    'db.redis.suggest',
    'db.redis.key',
    'db.redis.command',
    'db.redis.info',
    'db.grafana.redis.datasources',
    'logs.datasources',
    'logs.query',
    'logs.hits',
    'logs.fields',
    'logs.values',
    'logs.history.clear',
    'metabase.databases',
    'metabase.tables',
    'metabase.collections',
    'metabase.collection.items',
    'metabase.search',
    'metabase.card.get',
    'metabase.card.run',
    'metabase.dashboard.get',
    'metabase.table.rows',
    'metabase.query.run',
    'metabase.export',
    'metabase.history.clear',
    'queues.destination.list',
    'queues.destination.describe',
    'queues.destination.purge',
    'queues.destination.create',
    'queues.destination.delete',
    'queues.message.peek',
    'queues.message.produce',
    'queues.message.wait',
    'queues.consumer.start',
    'queues.consumer.stop',
    'queues.consumer.read',
    'queues.consumer.list',
    'queues.group.list',
    'queues.history.clear',
  ],
  'connection passwords, API keys and sessions are stored encrypted on this machine and never returned (a flag says one is there); an error a server answered with (returned inside a result too: test, session) has the connection’s own secret scrubbed where it is built, db errors by their scrubError': [
    'db.connection.reorder',
    'db.connection.delete',
    'db.connection.test',
    'db.connection.disconnect',
    'db.grafana.session',
    'logs.connection.list',
    'logs.connection.get',
    'logs.connection.save',
    'logs.connection.delete',
    'logs.connection.test',
    'logs.session',
    'logs.signout',
    'metabase.connection.list',
    'metabase.connection.get',
    'metabase.connection.save',
    'metabase.connection.delete',
    'metabase.connection.test',
    'metabase.session',
    'metabase.signout',
    'metabase.apikey.set',
    'metabase.apikey.clear',
    'queues.connection.list',
    'queues.connection.get',
    'queues.connection.save',
    'queues.connection.delete',
    'queues.connection.test',
  ],
  'env file contents, already masked for agents by the env module': [
    'env.file.list',
    'env.file.read',
    'env.file.write',
    'env.file.set',
    'env.file.unset',
    'env.file.create',
    'env.file.delete',
    'env.file.diff',
    'env.file.sync',
    'env.profile.list',
    'env.profile.use',
    'env.backup.list',
    'env.backup.restore',
    'env.file.import',
    'env.file.export',
  ],
  'every value (and the note) of a secret set masked by the env module; the commands that return a value or export are hidden, so never tools': [
    'env.secrets.list',
    'env.secrets.get',
    'env.secrets.create',
    'env.secrets.update',
    'env.secrets.delete',
    'env.secrets.set',
    'env.secrets.rename',
    'env.secrets.unset',
    'env.secrets.import',
  ],
  'a value generated for the agent; with output clipboard it goes to the user’s clipboard and the result holds only facts about it (random-string.test.ts proves it)': ['tools.random.string'],
  'tool results computed from what the agent passed in': [
    'tools.json.format',
    'tools.json.minify',
    'tools.base64.encode',
    'tools.base64.decode',
    'tools.url.encode',
    'tools.url.decode',
    'tools.jwt.decode',
    'tools.jwt.verify',
    'tools.uuid.generate',
    'tools.hash.digest',
    'tools.timestamp.convert',
    'tools.qr.encode',
    'tools.dns.lookup',
    'tools.netscan.interfaces',
    'tools.netscan.run',
    'tools.netscan.cancel',
  ],
};

/**
 * Tools the MCP server registers itself, outside the registry (so no `redact` or the registry's error scrub applies):
 * each with why what it returns carries no credential.
 */
const SERVER_TOOLS: Record<string, string> = {
  workspace_current: 'the bound workspace and the open ones: ids, names and folder paths, no credentials',
};

/** Command id → why it needs no `redact`. */
const NO_REDACT_NEEDED: Record<string, string> = Object.fromEntries(Object.entries(reasons).flatMap(([reason, ids]) => ids.map((id) => [id, reason])));

describe('what agents read of every command', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quiver-redact-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const host = new Host({ userDataDir: dir, version: 'test', secrets: { available: false, encrypt: (s) => s, decrypt: (s) => s }, broadcast: () => {}, serve: false, autoRun: false });
  const visible = host.registry.list().filter((c) => !c.hidden);

  it('every command visible to agents declares a redactor or says why it needs none', () => {
    const missing = visible.filter((c) => !host.registry.get(c.id)!.command.redact && !NO_REDACT_NEEDED[c.id]).map((c) => c.id);
    expect(missing).toEqual([]);
  });

  it('lists no command that declares a redactor, is hidden or does not exist', () => {
    const known = new Map(visible.map((c) => [c.id, c]));
    const stale = Object.keys(NO_REDACT_NEEDED).filter((id) => !known.has(id) || host.registry.get(id)!.command.redact);
    expect(stale).toEqual([]);
  });

  it('every tool the built MCP server lists is a registry command or a server tool that says why it is safe', async () => {
    const server = buildMcpServer({ registry: host.registry, host: host.api, port: 0, version: 'test', resolveWorkspace: async () => undefined }, undefined);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      const commands = new Set(visible.map((c) => toolNameFor(c.id)));
      expect(tools.map((t) => t.name).filter((name) => !commands.has(name) && !SERVER_TOOLS[name])).toEqual([]);
      // And the allowlist names only tools that are there and are not commands.
      expect(Object.keys(SERVER_TOOLS).filter((name) => commands.has(name) || !tools.some((t) => t.name === name))).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
