import { promises as fs } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CLI_PATH, CLI_TOKEN_HEADER, appDataFolder } from '@quiver/core';
import { cliHealthProven, newCliChallenge, validCliPort } from '@quiver/core/node';
import type { CliOutcome } from '@quiver/mcp';
import { CLI_ENDPOINT_FILE, CLI_TOKEN_FILE, type CliEndpointInfo } from '../main/cli-files';

/** How a call reaches commands: the running app over HTTP, or a Host in this process (./headless, loaded only then). */
export interface Transport {
  readonly mode: 'connected' | 'headless';
  call(command: string, input: unknown, workspace: string | null, signal?: AbortSignal): Promise<CliOutcome>;
  close(): Promise<void>;
}

/** No running Quiver answered: exit code 3, or the cue to go headless with --headless=auto. */
export class UnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnreachableError';
  }
}

/** The app's user data folder: `--user-data-dir`, `QUIVER_USER_DATA_DIR`, or Electron's default for Quiver. */
export function appUserDataDir(given: string | undefined): string {
  const dir = given ?? process.env.QUIVER_USER_DATA_DIR;
  return dir ? path.resolve(dir) : path.join(appDataFolder(process.platform, process.env, os.homedir()), 'Quiver');
}

/** The headless data folder: `--data-dir`, `QUIVER_DATA_DIR`, or `quiver-cli` beside the app's own. */
export function headlessDataDir(given: string | undefined): string {
  const dir = given ?? process.env.QUIVER_DATA_DIR;
  return dir ? path.resolve(dir) : path.join(appDataFolder(process.platform, process.env, os.homedir()), 'quiver-cli');
}

/** Talk to the running app through the endpoint and token it published, after checking it answers. */
export async function connect(userDataDir: string): Promise<Transport> {
  const notRunning = `Quiver is not running, or its MCP server is off (the command line connects through it; Settings → MCP server). Start it, or add --headless to run without it.`;
  let info: CliEndpointInfo;
  let token: string;
  try {
    info = JSON.parse(await fs.readFile(path.join(userDataDir, CLI_ENDPOINT_FILE), 'utf8')) as CliEndpointInfo;
    token = (await fs.readFile(path.join(userDataDir, CLI_TOKEN_FILE), 'utf8')).trim();
  } catch {
    throw new UnreachableError(notRunning);
  }
  // A file left by a crash may name a port another process has taken since: nothing goes there until the server
  // proves, for a fresh challenge, that it holds this run's token (cliHealthProof); the token itself never crosses.
  if (!validCliPort(info?.port)) throw new UnreachableError(notRunning);
  const base = `http://127.0.0.1:${info.port}`;
  const challenge = newCliChallenge();
  let health: { name?: unknown; proof?: unknown };
  try {
    // Never followed elsewhere: only the server on that port may answer for it.
    health = (await (await fetch(`${base}/health?challenge=${challenge}`, { signal: AbortSignal.timeout(3000), redirect: 'error' })).json()) as { name?: unknown; proof?: unknown };
    if (health.name !== 'quiver') throw new Error('not Quiver');
  } catch {
    throw new UnreachableError(notRunning);
  }
  if (!cliHealthProven(health.proof, token, challenge)) {
    throw new UnreachableError(
      `What answers on port ${info.port}, which ${path.join(userDataDir, CLI_ENDPOINT_FILE)} names, could not prove it is the Quiver that wrote the command line token, so nothing was sent to it. The file may be left from a Quiver that did not shut down cleanly: start Quiver (it rewrites the file), or add --headless.`,
    );
  }
  return {
    mode: 'connected',
    async call(command, input, workspace, signal) {
      let res: { status: number; text: string };
      try {
        res = await post(`${base}${CLI_PATH}`, token, JSON.stringify({ command, input, workspace }), signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new UnreachableError(`Quiver stopped answering: ${(err as Error).message}`);
      }
      if (res.status === 401) throw new UnreachableError('Quiver refused the command line token. It changes on every start of the app: is another Quiver using the same user data folder?');
      let body: CliOutcome | { error?: { message?: string } } | null = null;
      try {
        body = JSON.parse(res.text) as CliOutcome | { error?: { message?: string } };
      } catch {
        // Not JSON: reported below with the status.
      }
      if (res.status !== 200 || !body || !('ok' in body)) throw new Error(`Quiver answered ${res.status}: ${(body as { error?: { message?: string } } | null)?.error?.message ?? 'no body'}`);
      return body;
    },
    async close() {},
  };
}

/**
 * One call to the endpoint with node:http rather than fetch: fetch gives up on an answer whose headers take
 * over 300 s, and a command (a long query, a slow pull) may take longer. Only `--timeout` cuts a call short.
 */
function post(url: string, token: string, body: string, signal?: AbortSignal): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), [CLI_TOKEN_HEADER]: token }, signal }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
