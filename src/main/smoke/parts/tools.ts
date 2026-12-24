import { generateKeyPairSync, sign } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { dialog } from 'electron';
import type { DnsRecord, McpRecordedCall, NetScanHost } from '@quiver/core';
import { clipboardWrites } from '../fake-clipboard';
import { startFakeDns } from '../fake-dns';
import { definePart, outcomeOf, until, type PartHooks, type RpcResult, type SmokeContext, type UiContext } from '../part';

// The small tools. What they compute has unit tests; this covers what those cannot: Electron's own crypto, real sockets,
// what an agent's call leaves behind, and each tab in the window. The clipboard is a recorder here (fake-clipboard.ts)
// and the page's own is stubbed, so what the user has copied is never touched.

type Lookup = { types: string[]; records: DnsRecord[]; chain: { name: string; target: string }[]; empty: { type: string; code: string }[]; errors: { type: string; code: string }[]; reverse?: { names: string[] } };
type Scan = { scanned: number; total: number; hosts: NetScanHost[]; cancelled: boolean };
type Verified = { signatureValid: boolean; valid: boolean; keyFormat: string; problems: string[] };

/** The tab on screen; the others stay in the page, hidden. */
const PANE = `[...document.querySelectorAll('[data-tab-type="tools.tool"]')].find((el) => !el.classList.contains('hidden'))`;

/** What Chromium keeps of the app's own code and shaders: thousands of files that hold nothing else. */
const CODE_CACHES = /[\\/](?:Cache|Code Cache|GPUCache|Dawn\w*Cache|GrShaderCache|ShaderCache)(?:[\\/]|$)/;

/** The files below these folders that hold one of the texts. */
async function filesHolding(folders: string[], texts: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const folder of folders) {
    for (const entry of await fs.readdir(folder, { withFileTypes: true, recursive: true }).catch(() => [])) {
      if (!entry.isFile() || CODE_CACHES.test(entry.parentPath)) continue;
      const file = path.join(entry.parentPath, entry.name);
      // Chromium keeps some of its own files locked while it runs.
      const content = await fs.readFile(file).catch(() => null);
      if (texts.some((text) => content?.includes(text))) found.push(file);
    }
  }
  return found;
}

/**
 * An auth server's token as an API behind it receives it: RS256, checked against the public key PEM base64-encoded once
 * more, the issuer pinned. It expires five minutes after it is minted, so the window checks mint their own.
 */
function mintAuthServerToken() {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ sub: 'auth', iss: 'authservice', iat: now, nbf: now - 60, exp: now + 300 })}`;
  const pem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { token: `${data}.${sign('sha256', Buffer.from(data), pair.privateKey).toString('base64url')}`, key: Buffer.from(pem).toString('base64'), publicKey: pair.publicKey };
}

export default definePart({
  name: 'tools',
  summary: 'Small tools: JWT verification with the keys Electron reads, random strings and an agent that puts one in the clipboard unseen, DNS lookup against a fake DNS server, the network scanner on the loopback block, and the JWT, QR code, random string, DNS and network scanner tabs',
  async run(t): Promise<PartHooks> {
    const { host, check, run } = t;

    // ---------- JWT: Electron's BoringSSL reads the keys, not the OpenSSL the unit tests run on ----------
    {
      const hs256 = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
      const auth = mintAuthServerToken();
      const verify = (input: Record<string, unknown>) => run<Verified>('tools.jwt.verify', input, null);
      const secret = await verify({ token: hs256, key: 'your-256-bit-secret' });
      const forged = await verify({ token: hs256, key: 'not-the-secret' });
      const confused = await outcomeOf(t, 'tools.jwt.verify', { token: hs256, key: auth.publicKey.export({ type: 'spki', format: 'pem' }).toString() }, 'mcp');
      check('jwt: the secret verifies an HS256 token, another secret does not, and a public key offered as the secret is refused', secret.signatureValid && !forged.signatureValid && !confused.ok && /shared secret/.test(confused.message ?? ''), { secret, forged, confused });

      const accepted = await verify({ token: `jwt ${auth.token}`, key: auth.key, issuer: 'authservice', clockSkewSeconds: 30 });
      const bare = await verify({ token: auth.token, key: auth.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') });
      const mislabelled = await verify({ token: auth.token, key: `-----BEGIN PUBLIC KEY-----\n${auth.publicKey.export({ type: 'pkcs1', format: 'der' }).toString('base64')}\n-----END PUBLIC KEY-----` });
      const otherIssuer = await verify({ token: auth.token, key: auth.key, issuer: 'someone-else', audience: 'checkout' });
      check(
        'jwt: an RS256 token is valid against its key as base64-wrapped PEM, bare base64 and mislabelled PKCS#1, and invalid for another issuer or a missing audience',
        accepted.valid && accepted.keyFormat === 'base64 PEM' && bare.signatureValid && bare.keyFormat === 'base64 key' && mislabelled.signatureValid && otherIssuer.signatureValid && !otherIssuer.valid && otherIssuer.problems.length === 2,
        { accepted, bare, mislabelled, otherIssuer },
      );
    }

    await randomInClipboard(t);

    // ---------- DNS lookup and network scanner, against a fake DNS server and a listener of this part's own ----------
    const dns = await startFakeDns();
    const listener = createServer((socket) => socket.destroy());
    const openPort = await new Promise<number>((resolve) => listener.listen(0, '127.0.0.1', () => resolve((listener.address() as { port: number }).port)));
    const close = async () => {
      listener.close();
      await dns.close();
    };
    try {
      const lookup = (name: string, extra: Record<string, unknown> = {}) => run<Lookup>('tools.dns.lookup', { name, server: dns.server, ...extra }, null);
      const [zone, alias, reverse, missing, refused, slow] = await Promise.all([
        lookup('Quiver.Test.'),
        lookup('www.quiver.test', { types: ['CNAME', 'A'] }),
        lookup('192.0.2.10'),
        lookup('missing.quiver.test', { types: ['A'] }),
        lookup('refused.quiver.test', { types: ['A'] }),
        lookup('slow.quiver.test', { types: ['A'], timeoutMs: 500 }),
      ]);
      const mx = zone.records.filter((r) => r.query === 'MX').map((r) => (r.data as { exchange: string }).exchange);
      check(
        'dns: a name returns every default type in order, an alias is followed to its addresses, and an IP address is looked up in reverse',
        zone.records.map((r) => r.query).join() === 'A,A,AAAA,MX,MX,NS,NS,TXT,TXT,SOA,CAA,CAA' &&
          mx.join() === 'mx1.quiver.test,mx2.quiver.test' &&
          alias.chain.map((c) => c.target).join() === 'edge.quiver.test,quiver.test' &&
          alias.records.filter((r) => r.query === 'A').length === 2 &&
          reverse.types.join() === 'PTR' &&
          reverse.reverse?.names.join() === 'quiver.test',
        { zone, alias, reverse },
      );
      const codes = (list: { type: string; code: string }[]) => list.map((e) => `${e.type}:${e.code}`).join();
      check(
        'dns: a name that does not exist is an empty answer, a refused query and a timeout are errors',
        codes(missing.empty) === 'A:ENOTFOUND' && missing.errors.length === 0 && codes(refused.errors) === 'A:EREFUSED' && codes(slow.errors) === 'A:ETIMEOUT',
        { missing, refused, slow },
      );

      // A port that was just free and is closed again: nothing listens there.
      const spare = createServer();
      const closedPort = await new Promise<number>((resolve) => spare.listen(0, '127.0.0.1', () => resolve((spare.address() as { port: number }).port)));
      await new Promise((resolve) => spare.close(resolve));
      const stopping = run<Scan>('tools.netscan.run', { target: '127.0.0.0/22', ports: [openPort], ping: false, timeoutMs: 400, concurrency: 2, scanId: 'smoke-stop' }, null);
      await until(async () => (await run<{ cancelled: boolean }>('tools.netscan.cancel', { scanId: 'smoke-stop' }, null)).cancelled, 2000);
      const [scan, stopped] = await Promise.all([run<Scan>('tools.netscan.run', { target: '127.0.0.1', ports: [closedPort, openPort], timeoutMs: 1500 }, null), stopping]);
      check(
        'netscan: this machine answers a ping and has the listening port open and the other not; a stopped scan ends early',
        scan.hosts.length === 1 && scan.hosts[0].foundBy.join() === 'ping,tcp' && scan.hosts[0].openPorts.join() === String(openPort) && stopped.cancelled && stopped.scanned < stopped.total,
        { scan, stopped: [stopped.scanned, stopped.total] },
      );

      const asked = dns.questions.length;
      const wrote = clipboardWrites.length;
      const refusals = {
        dnsServer: await outcomeOf(t, 'tools.dns.lookup', { name: 'quiver.test', server: 'dns.google' }),
        dnsName: await outcomeOf(t, 'tools.dns.lookup', { name: '--help', server: dns.server }),
        publicScan: await outcomeOf(t, 'tools.netscan.run', { target: '8.8.8.0/30', ports: [53] }),
        agentScan: await outcomeOf(t, 'tools.netscan.run', { target: '127.0.0.1', ports: [openPort], ping: false }, 'mcp'),
        agentClipboard: await outcomeOf(t, 'tools.random.string', { output: 'clipboard' }, 'mcp'),
      };
      check(
        'tools: a host name as DNS server, an option as a name and a public scan target are refused before anything is sent; agents may not scan or write the clipboard by default',
        /must be an IP address/.test(refusals.dnsServer.message ?? '') &&
          /invalid label/.test(refusals.dnsName.message ?? '') &&
          /private/.test(refusals.publicScan.message ?? '') &&
          refusals.agentScan.code === 'MUTATION_BLOCKED' &&
          refusals.agentClipboard.code === 'MUTATION_BLOCKED' &&
          dns.questions.length === asked &&
          clipboardWrites.length === wrote,
        refusals,
      );
    } catch (err) {
      await close();
      throw err;
    }

    return { ui: (u) => tabs(t, u, dns, openPort), after: close };
  },
});

/** The tool as one particular agent calls it, with the whole HTTP answer as it went over the wire. */
async function agentRandom(t: SmokeContext, args: Record<string, unknown>) {
  const res = await fetch(`http://127.0.0.1:${t.mcpPort}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': 'claude-code/2.1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tools_random_string', arguments: args } }),
  });
  const body = await res.text();
  const result = (JSON.parse(body) as RpcResult).result;
  return { raw: `${JSON.stringify([...res.headers])}\n${body}`, isError: result?.isError === true, answer: JSON.parse(result?.content?.[0]?.text ?? 'null') as Record<string, unknown> };
}

/** Let agents write the clipboard while `body` runs. */
async function allowingAgents<T>(t: SmokeContext, body: () => Promise<T>): Promise<T> {
  const before = structuredClone(t.host.config.get().mcp);
  await t.run('config.update', { patch: { mcp: { ...before, permissions: { mode: 'allow', rules: [] } } } }, null);
  try {
    return await body();
  } finally {
    await t.run('config.update', { patch: { mcp: before } }, null);
  }
}

/**
 * An agent has a random string put in the user's clipboard without ever seeing it: the value is looked for in everything
 * Quiver answers, records, logs, announces and writes to disk, also when the clipboard fails and quotes it in its error.
 */
async function randomInClipboard(t: SmokeContext): Promise<void> {
  const { host, check, run, folder } = t;
  const heard: string[] = [];
  const emit = host.emit;
  const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const consoleBefore = consoleMethods.map((m) => console[m]);
  const clipboard = host.api.clipboard!;
  const writeText = clipboard.writeText;
  const before = clipboardWrites.length;
  await run('mcp.recording.start', {}, null);
  host.emit = ((event: string, payload: unknown) => {
    heard.push(`${event} ${JSON.stringify(payload)}`);
    return emit.call(host, event as never, payload as never);
  }) as typeof host.emit;
  consoleMethods.forEach((m) => (console[m] = (...args: unknown[]) => void heard.push(`console ${args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' ')}`)));
  const { copied, failed, recorded, seen } = await allowingAgents(t, async () => {
    const copied = await agentRandom(t, { output: 'clipboard' });
    clipboard.writeText = async (text) => {
      clipboardWrites.push(text);
      throw new Error(`could not write ${text}`);
    };
    const failed = await agentRandom(t, { output: 'clipboard' });
    const activity = await run('mcp.activity.list', {}, null);
    const list = await run<{ calls: { id: string }[] }>('mcp.recording.list', {}, null);
    const recorded = await Promise.all(list.calls.map((c) => run<McpRecordedCall>('mcp.recording.get', { id: c.id }, null)));
    // The activity feed and the recording announce bursts of calls a moment later.
    await new Promise((r) => setTimeout(r, 400));
    return { copied, failed, recorded, seen: JSON.stringify({ heard, activity, list, recorded, file: host.recorder.export('smoke') }) };
  }).finally(async () => {
    clipboard.writeText = writeText;
    host.emit = emit;
    consoleMethods.forEach((m, i) => (console[m] = consoleBefore[i]));
    await run('mcp.recording.clear', {}, null);
  });
  const values = clipboardWrites.slice(before);
  const onDisk = await filesHolding([folder, host.api.dataDir ?? folder], values);
  check(
    'random: an agent puts a value in the clipboard and is told only facts about it; the value is in no answer, activity log, recording, event, console line or file, also when the clipboard fails',
    values.length === 2 &&
      values.every((v) => /^[A-Za-z0-9]{32}$/.test(v) && !seen.includes(v) && !copied.raw.includes(v) && !failed.raw.includes(v)) &&
      copied.answer.copied === true &&
      copied.answer.length === 32 &&
      failed.isError &&
      recorded.length === 2 &&
      heard.some((h) => h.startsWith('tools.random.copied')) &&
      onDisk.length === 0,
    // Never the values themselves: this line goes to the smoke's output.
    { answer: copied.answer, writes: values.length, failed: failed.answer.code, recorded: recorded.length, heard: heard.length, onDisk },
  );
}

/** Each tab once: it opens, takes input as typed and shows what the host found. */
async function tabs(t: SmokeContext, { js, wait, see, shot }: UiContext, dns: { server: string; port: number }, openPort: number): Promise<void> {
  const { check, run, folder } = t;
  const find = (testid: string) => `${PANE}?.querySelector('[data-testid=${testid}]')`;
  const text = (testid: string) => js(`${find(testid)}?.textContent.trim() ?? null`) as Promise<string | null>;
  const click = (testid: string) => js(`${find(testid)}?.click()`);
  const setInput = (testid: string, value: string) => js(`(() => { const i = ${find(testid)}; if (!i) return false; i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const typeInto = (editor: string, value: string) => js(`(() => { const c = ${PANE}?.querySelector('${editor} .cm-content'); if (!c) return false; c.focus(); document.execCommand('selectAll'); document.execCommand('insertText', false, ${JSON.stringify(value)}); return true; })()`);
  /** Open a tool from the sidebar, wait for its tab, and close that again after `body`. */
  const withTool = async (label: string, ready: string, body: () => Promise<void>) => {
    const row = `[...document.querySelectorAll('aside button')].find((b) => b.textContent.includes('${label}'))`;
    await js(`[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '') === 'Tools')?.click()`);
    await see(row);
    await js(`${row}?.click()`);
    await see(`${PANE}?.querySelector('${ready}')`);
    await body();
    await js(`document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]')?.click()`);
    await wait(200);
  };

  await withTool('verify its signature', '[data-testid=tool-second-input] .cm-content', async () => {
    const auth = mintAuthServerToken();
    await typeInto(':scope', `jwt ${auth.token}`);
    await typeInto('[data-testid=tool-second-input]', auth.key);
    await see(`${find('tool-summary')}?.textContent.includes('Valid:')`);
    const valid = await text('tool-summary');
    await shot('08b-jwt-verify');
    await setInput('tool-option-issuer', 'someone-else');
    await see(`${find('tool-summary')}?.textContent.includes('Invalid')`);
    const invalid = await text('tool-summary');
    check(
      'ui: the JWT tab validates a pasted token against its key, and says why it is invalid for another issuer',
      /^Valid: signature verified \(RS256, base64 PEM\), expires/.test(valid ?? '') && invalid === 'Invalid (RS256, base64 PEM): issuer is "authservice", expected "someone-else"',
      { valid, invalid },
    );
  });

  await withTool('QR code', '.cm-content', async () => {
    const url = 'https://quiver.test/smoke/qr?from=tools';
    const code = await run<{ modules: string[]; size: number }>('tools.qr.encode', { text: url }, null);
    const dark = code.modules.join('').replace(/0/g, '').length;
    await typeInto(':scope', url);
    const drawn = await see(`(${PANE}?.querySelector('[data-testid=qr-svg] path')?.getAttribute('d')?.match(/h1v1h-1z/g) ?? []).length === ${dark}`);
    await shot('08d-qr-code');
    // The save dialog answers with a path in the workspace.
    const file = path.join(folder, 'qr-smoke.png');
    const showSaveDialog = dialog.showSaveDialog;
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: file })) as unknown as typeof dialog.showSaveDialog;
    let png = Buffer.alloc(0);
    try {
      await click('qr-save');
      // The width and height of a PNG are in its first 24 bytes.
      await until(async () => (png = await fs.readFile(file).catch(() => Buffer.alloc(0))).length > 24, 5000);
    } finally {
      dialog.showSaveDialog = showSaveDialog;
    }
    const side = (code.size + 8) * 8;
    check('ui: the QR tab draws the code of a typed URL and saves it as a PNG of its size', drawn && png.length > 24 && png.subarray(1, 4).toString() === 'PNG' && png.readUInt32BE(16) === side && png.readUInt32BE(20) === side, { drawn, dark, bytes: png.length, side });
  });

  await withTool('Random string', '[data-testid=random-generate]', async () => {
    // Copy in the page writes to the real clipboard, so it is stubbed here.
    await js(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.__smokeCopied = text; } } })`);
    try {
      await click('random-generate');
      await see(find('random-output'));
      const value = await text('random-output');
      await click('random-copy');
      await see('window.__smokeCopied');
      check('ui: the random string tab generates a value and copies it', /^[A-Za-z0-9]{32}$/.test(value ?? '') && (await js('window.__smokeCopied ?? null')) === value, { length: value?.length });

      // An agent puts one in the clipboard while the user looks on: a toast says so, without the value.
      const writes = clipboardWrites.length;
      await allowingAgents(t, () => agentRandom(t, { output: 'clipboard', length: 40 }));
      const toast = `[...document.querySelectorAll('q-toast-host span')].map((s) => s.textContent.trim()).find((s) => s.includes('clipboard'))`;
      await see(toast);
      const notice = await js(`${toast} ?? null`);
      await shot('tools-random-string');
      const wrote = clipboardWrites.slice(writes);
      const page = String(await js('document.documentElement.outerHTML'));
      check('ui: a toast says which agent put a generated value in the clipboard, and the page never has the value', /^claude-code put a generated value \(40 characters/.test(String(notice)) && wrote.length === 1 && !page.includes(wrote[0]), { notice, wrote: wrote.length });
    } finally {
      await js(`delete navigator.clipboard; delete window.__smokeCopied`);
    }
  });

  await withTool('DNS lookup', '[data-testid=dns-name]', async () => {
    await setInput('dns-name', 'www.quiver.test');
    await setInput('dns-server', dns.server);
    await js(`${find('dns-name')}?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    await see(find('dns-meta'));
    const chain = await text('dns-chain');
    const meta = await text('dns-meta');
    const rows = (type: string) => js(`[...(${PANE}?.querySelectorAll('[data-testid=dns-group-${type}] [data-testid=dns-row]') ?? [])].map((r) => [...r.cells].map((c) => c.textContent.trim()).join(' '))`) as Promise<string[]>;
    const [a, mx] = [await rows('A'), await rows('MX')];
    await shot('08f-dns-lookup');
    check(
      'ui: the DNS lookup tab shows the CNAME chain, the resolver and a table per type',
      chain === 'www.quiver.test → edge.quiver.test → quiver.test' && (meta ?? '').startsWith(`Resolver 127.0.0.1:${dns.port} `) && a.join('|') === 'quiver.test 300 192.0.2.10|quiver.test 300 192.0.2.11' && mx.length === 2,
      { chain, meta, a, mx },
    );
  });

  await withTool('Network scanner', '[data-testid=netscan-target]', async () => {
    await setInput('netscan-target', '127.0.0.1-2');
    await setInput('netscan-ports', String(openPort));
    await click('netscan-run');
    // The Scan button is back once the scan has ended.
    await see(`${find('netscan-meta')} && ${find('netscan-run')}`);
    const ports = await js(`[...(${PANE}?.querySelectorAll('[data-testid=netscan-row][data-address="127.0.0.1"] [data-testid=netscan-port]') ?? [])].map((p) => p.textContent.trim()).join()`);
    await shot('tools-netscan');
    check('ui: the network scanner tab scans a typed range and shows the host with its open port', ports === String(openPort), { ports, meta: await text('netscan-meta') });
  });
}
