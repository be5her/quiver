import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { McpRecordedCall, McpRecordingStatus } from '@quiver/core';
import { clipboardWrites } from '../../fake-clipboard';
import { until, type RpcResult, type SmokeSection } from '../../part';

// The random string generator: values from the cryptographic source and from a seed, and an agent that has one put in
// the user's clipboard without ever seeing it: the value is looked for in everything Quiver answers, records, logs,
// announces and writes to disk. The clipboard is a recorder here (fake-clipboard.ts), and the page's own is stubbed, so
// what the user has copied is never touched.

interface RandomResult {
  text: string;
  values: string[];
  length: number;
  count: number;
  characterTypes: string[];
  alphabetSize: number;
  seeded: boolean;
  strengthBits: number | null;
}

const SEEDED = 'BEhWTej0esraD1JOLCKwYJDDhN9lBKuT';

/** The files under a folder whose content holds one of the texts. */
async function filesHolding(folder: string, texts: string[]): Promise<string[]> {
  const entries = await fs.readdir(folder, { withFileTypes: true, recursive: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    // Chromium keeps some of its own files locked while it runs.
    const content = await fs.readFile(file).catch(() => null);
    if (content && texts.some((text) => content.includes(text))) found.push(file);
  }
  return found;
}

const random: SmokeSection = async (t) => {
  const { host, check, run, mcpPort, toolNames, folder } = t;

  /** The tool as an agent calls it, with the whole HTTP answer as it went over the wire. */
  const agentCall = async (args: Record<string, unknown>): Promise<{ raw: string; isError: boolean; answer: Record<string, unknown> }> => {
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': 'claude-code/2.1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tools_random_string', arguments: args } }),
    });
    const body = await res.text();
    const result = (JSON.parse(body) as RpcResult).result;
    return { raw: `${JSON.stringify([...res.headers])}\n${body}`, isError: result?.isError === true, answer: JSON.parse(result?.content?.[0]?.text ?? 'null') as Record<string, unknown> };
  };

  check('mcp lists tools_random_string', toolNames.includes('tools_random_string'));

  const plain = await agentCall({ length: 24, count: 3, symbols: true, requireEach: true });
  const values = plain.answer.values as string[];
  check(
    'random: an agent gets strings of the length and types asked for, with their strength',
    !plain.isError && values.length === 3 && new Set(values).size === 3 && values.every((v) => v.length === 24 && [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].every((type) => type.test(v))) && plain.answer.strengthBits === 155.7,
    plain.answer,
  );

  const seeded = await run<RandomResult>('tools.random.string', { seed: 'quiver' }, null);
  const again = await agentCall({ seed: 'quiver' });
  const other = await run<RandomResult>('tools.random.string', { seed: 'quiver2' }, null);
  check(
    'random: a seed gives the same string every time and to every caller, with no strength claimed for it',
    seeded.text === SEEDED && again.answer.text === SEEDED && other.text !== SEEDED && seeded.seeded && seeded.strengthBits === null,
    { seeded: seeded.text, again: again.answer.text, other: other.text },
  );

  const empty = await agentCall({ lowercase: false, uppercase: false, digits: false });
  const short = await agentCall({ length: 2, requireEach: true });
  check(
    'random: no characters to pick from, and a length too short for one of each type, are refused',
    empty.isError && /No characters to pick from/.test(String(empty.answer.message)) && short.isError && /use 3 or more/.test(String(short.answer.message)),
    { empty: empty.answer, short: short.answer },
  );

  // Putting it in the clipboard changes something of the user's, so the permissions decide; returning it does not.
  const mcpBefore = structuredClone(host.config.get().mcp);
  const permissions = (mode: 'read-only' | 'allow') => run('config.update', { patch: { mcp: { ...host.config.get().mcp, permissions: { mode, rules: [] } } } }, null);
  const written = clipboardWrites.length;
  await permissions('read-only');
  const gated = await agentCall({ output: 'clipboard' });
  check(
    'random: output clipboard is refused to read-only agents, who are told not to take the value with output return instead',
    gated.isError && gated.answer.code === 'MUTATION_BLOCKED' && /Do not request the value with output "return" instead/.test(String(gated.answer.message)) && clipboardWrites.length === written,
    gated.answer,
  );
  await permissions('allow');
  const weak = [
    await agentCall({ output: 'clipboard', length: 10 }),
    await agentCall({ output: 'clipboard', count: 2 }),
    await agentCall({ output: 'clipboard', extra: ' ' }),
    await agentCall({ output: 'clipboard', lowercase: false, uppercase: false, digits: false, extra: 'ab', length: 200 }),
  ].map((r) => String(r.answer.message));
  check(
    'random: an agent allowed everything cannot put a weak value, several lines, blanks or an alphabet of its own in the clipboard',
    /at least 64/.test(weak[0]) && /Set count to 1/.test(weak[1]) && /without spaces/.test(weak[2]) && /at least one of lowercase/.test(weak[3]) && clipboardWrites.length === written,
    weak,
  );

  // Clipboard mode, with a recording on and everything the host announces and logs kept.
  const heard: string[] = [];
  const emit = host.emit;
  const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const consoleBefore = consoleMethods.map((m) => console[m]);
  await run<McpRecordingStatus>('mcp.recording.start', {}, null);
  const before = clipboardWrites.length;
  let copy: Awaited<ReturnType<typeof agentCall>>;
  let copyAgain: Awaited<ReturnType<typeof agentCall>>;
  let refused: Awaited<ReturnType<typeof agentCall>>;
  let blocked: Awaited<ReturnType<typeof agentCall>>;
  let seen: string;
  let copiedEvents: string[];
  let recorded: McpRecordedCall[];
  let activity: { calls: { tool: string; ok: boolean; agent: { name: string } }[] };
  host.emit = ((event: string, payload: unknown) => {
    heard.push(`${event} ${JSON.stringify(payload)}`);
    return emit.call(host, event as never, payload as never);
  }) as typeof host.emit;
  consoleMethods.forEach((m) => (console[m] = (...args: unknown[]) => void heard.push(`console ${args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' ')}`)));
  try {
    copy = await agentCall({ output: 'clipboard' });
    copyAgain = await agentCall({ output: 'clipboard' });
    refused = await agentCall({ output: 'clipboard', seed: 'quiver' });
    // A clipboard that cannot be written, and quotes the value in its error.
    const clipboard = host.api.clipboard!;
    const writeText = clipboard.writeText;
    clipboard.writeText = async (text) => {
      clipboardWrites.push(text);
      throw new Error(`could not write ${text}`);
    };
    try {
      blocked = await agentCall({ output: 'clipboard' });
    } finally {
      clipboard.writeText = writeText;
    }
    activity = await run('mcp.activity.list', {}, null);
    const calls = await run<{ calls: { id: string }[] }>('mcp.recording.list', {}, null);
    recorded = await Promise.all(calls.calls.map((c) => run<McpRecordedCall>('mcp.recording.get', { id: c.id }, null)));
    // The activity feed and the recording announce bursts of calls a moment later.
    await new Promise((r) => setTimeout(r, 400));
    copiedEvents = heard.filter((h) => h.startsWith('tools.random.copied'));
    seen = JSON.stringify({ heard, activity, calls, recorded, file: host.recorder.export('smoke') });
  } finally {
    host.emit = emit;
    consoleMethods.forEach((m, i) => (console[m] = consoleBefore[i]));
    await run('mcp.recording.clear', {}, null);
    await run('config.update', { patch: { mcp: mcpBefore } }, null);
  }
  const secrets = clipboardWrites.slice(before);
  const facts = { copied: true, length: 32, count: 1, characterTypes: ['lowercase', 'uppercase', 'digits'], alphabetSize: 62, seeded: false, strengthBits: 190.5 };
  check(
    'random: with output clipboard the value is in the clipboard, and two values get the agent the same answer, of facts only',
    secrets.length === 3 && secrets.every((s) => /^[A-Za-z0-9]{32}$/.test(s)) && new Set(secrets).size === 3 && JSON.stringify(copy.answer) === JSON.stringify(facts) && JSON.stringify(copyAgain.answer) === JSON.stringify(facts),
    // Never the values themselves: this line goes to the smoke's output.
    { answer: copy.answer, again: copyAgain.answer, writes: secrets.length },
  );
  const answers = [copy.raw, copyAgain.raw, refused.raw, blocked.raw];
  const onDisk = [...(await filesHolding(folder, secrets)), ...(await filesHolding(host.api.dataDir ?? folder, secrets))];
  check(
    'random: the value is in no answer, the activity log, the recording, a host event, the console or a file',
    secrets.every((s) => !seen.includes(s) && answers.every((a) => !a.includes(s))) && onDisk.length === 0 && recorded.length === 4 && activity.calls.filter((c) => c.tool === 'tools.random.string').length >= 4 && activity.calls[0].agent.name === 'claude-code',
    { recorded: recorded.length, activity: activity.calls.slice(0, 4).map((c) => `${c.tool} ${c.ok}`), heard: heard.length, onDisk },
  );
  check(
    'random: the window hears which agent wrote to the clipboard and how strong the value is, once per value that got there',
    copiedEvents.length === 2 && copiedEvents.every((e) => e === 'tools.random.copied {"agent":"claude-code","length":32,"strengthBits":190.5}'),
    copiedEvents,
  );
  check(
    'random: a clipboard that cannot be written fails without quoting the value',
    blocked.isError && blocked.answer.code === 'INTERNAL' && /could not be put in the clipboard/.test(String(blocked.answer.message)),
    { code: blocked.answer.code },
  );
  check('random: an agent is refused a seed together with output clipboard', refused.isError && refused.answer.code === 'INVALID_INPUT' && /A seed cannot be used with output clipboard/.test(String(refused.answer.message)), refused.answer);

  // The headless command line has no clipboard.
  const headless = await host.registry.execute('tools.random.string', { output: 'clipboard' }, { caller: 'cli', host: { ...host.api, clipboard: undefined } }).then(
    (result) => ({ code: 'none', message: JSON.stringify(result) }),
    (err: { code: string; message: string }) => ({ code: err.code, message: err.message }),
  );
  check('random: without a clipboard it fails and says so, instead of returning the value', headless.code === 'NOT_SUPPORTED' && /no clipboard here/.test(headless.message), headless);

  return {
    ui: async ({ js, wait, shot }) => {
      const pane = `[...document.querySelectorAll('[data-tab-type="tools.tool"]')].find((el) => !el.classList.contains('hidden'))`;
      const find = (testid: string) => `${pane}?.querySelector('[data-testid=random-${testid}]')`;
      const text = (testid: string) => js(`${find(testid)}?.textContent.trim() ?? null`) as Promise<string | null>;
      const click = (testid: string) => js(`(() => { const el = ${find(testid)}; if (el) el.click(); return Boolean(el); })()`);
      const type = (testid: string, value: string) => js(`(() => { const i = ${find(testid)}; if (!i) return false; i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const generate = async () => {
        const last = (await text('output')) ?? (await text('error'));
        await click('generate');
        await until(async () => ((await text('output')) ?? (await text('error'))) !== last, 3000);
      };

      await js(`document.documentElement.classList.remove('dark')`);
      await js(`(() => { const btn = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.title || '') === 'Tools'); if (btn) btn.click(); })()`);
      await wait(300);
      const opened = await js(`(() => { const btn = [...document.querySelectorAll('aside button')].find((b) => b.textContent.includes('Random string')); if (btn) btn.click(); return Boolean(btn); })()`);
      await until(() => js(`Boolean(${find('generate')})`) as Promise<boolean>, 5000);
      // Copy in the page writes to the real clipboard, so it is stubbed here.
      await js(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { window.__smokeCopied = text; } } })`);
      try {
        await generate();
        const first = await text('output');
        const firstStrength = await text('strength');
        await generate();
        const second = await text('output');
        await click('copy');
        await wait(100);
        const copied = await js('window.__smokeCopied ?? null');
        check(
          'ui: the random string tab generates a new value each time, says how strong it is, and copies it',
          opened === true && /^[A-Za-z0-9]{32}$/.test(first ?? '') && /^[A-Za-z0-9]{32}$/.test(second ?? '') && first !== second && firstStrength === '32 characters from 62 · 190.5 bits, strong enough for a key' && copied === second,
          { opened, first, second, firstStrength, copied },
        );

        await type('length', '20');
        await type('count', '3');
        await type('extra', '€');
        for (const option of ['symbols', 'look-alikes', 'require-each']) await click(option);
        await generate();
        const several = ((await text('output')) ?? '').split('\n');
        const severalStrength = await text('strength');
        await shot('tools-random-string');
        check(
          'ui: the random string options reach the command',
          several.length === 3 && several.every((v) => v.length === 20 && v.includes('€') && !/[0Oo1lI|]/.test(v) && /[^A-Za-z0-9€]/.test(v)) && /^20 characters from 84 · 125.3 bits each, strong enough for a key$/.test(severalStrength ?? ''),
          { several, severalStrength },
        );

        await type('length', '4');
        await generate();
        const tooShort = await text('error');
        check('ui: a length too short for one of each type says why, and shows no value', /use 5 or more/.test(tooShort ?? '') && (await text('output')) === null, tooShort);

        await type('length', '32');
        await type('count', '1');
        await type('extra', '');
        for (const option of ['symbols', 'look-alikes', 'require-each']) await click(option);
        await type('seed', 'quiver');
        await wait(100);
        const warning = await text('seed-warning');
        await generate();
        const seededText = await text('output');
        const seededStrength = await text('strength');
        await js(`document.documentElement.classList.add('dark')`);
        // An agent puts two in the clipboard while the user looks at the tab: one toast, of the latest, without the value.
        const writes = clipboardWrites.length;
        const mcpNow = structuredClone(host.config.get().mcp);
        await permissions('allow');
        await agentCall({ output: 'clipboard' });
        await agentCall({ output: 'clipboard', length: 40 });
        await run('config.update', { patch: { mcp: mcpNow } }, null);
        const toasts = () => js(`[...document.querySelectorAll('q-toast-host span')].map((s) => s.textContent.trim()).filter((s) => s.includes('clipboard'))`) as Promise<string[]>;
        await until(async () => (await toasts()).some((s) => s.includes('40 characters')), 2500);
        const notices = await toasts();
        await shot('tools-random-string-seed-dark');
        check(
          'ui: a seeded value is the same as over MCP, and the tab warns that a seed is no secret',
          seededText === SEEDED && /Anyone who knows the seed/.test(warning ?? '') && seededStrength === '32 characters from 62 · from a seed: not a secret',
          { seededText, warning, seededStrength },
        );
        const wrote = clipboardWrites.slice(writes);
        const page = String(await js('document.documentElement.outerHTML'));
        check(
          'ui: one toast says which agent put a generated value in the clipboard, its length and strength, and the page never has the value',
          notices.join('|') === 'claude-code put a generated value (40 characters, 238.1 bits) in your clipboard, replacing what was there' && wrote.length === 2 && wrote.every((v) => !page.includes(v)),
          { notices, wrote: wrote.length },
        );
      } finally {
        await js(`delete navigator.clipboard; delete window.__smokeCopied; document.documentElement.classList.remove('dark')`);
      }
      await js(`(() => { const tab = document.querySelector('[data-testid=tab][aria-selected=true] [aria-label="Close tab"]'); if (tab) tab.click(); })()`);
      await wait(200);
    },
  };
};

export default random;
