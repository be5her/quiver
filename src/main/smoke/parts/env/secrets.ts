import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ENV_MASK, QuiverError, type EnvBackup, type EnvSecretFormat, type EnvSecretSet, type EnvSecretSetSummary } from '@quiver/core';
import { scratchProject, until, type SmokeSection } from '../../part';

interface Exported {
  keys: number;
  path: string | null;
  text: string | null;
}
interface Imported {
  set: EnvSecretSet;
  created: boolean;
  added: string[];
  replaced: string[];
  notice: string | null;
}

/** The files under a folder whose bytes hold one of these texts, as UTF-8 or UTF-16. */
async function filesHolding(root: string, texts: string[]): Promise<string[]> {
  const needles = texts.flatMap((t) => [Buffer.from(t, 'utf8'), Buffer.from(t, 'utf16le')]);
  const out: string[] = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const bytes = await fs.readFile(file).catch(() => Buffer.alloc(0));
    if (needles.some((n) => bytes.includes(n))) out.push(path.relative(root, file));
  }
  return out;
}

/** Secret sets: encrypted key/value sets under `.quiver/local`, exported on request, never readable by agents. Every value is made up. */
export const envSecretsSection: SmokeSection = async (t) => {
  const { host, check, run, ws, folder, toolNames, rpc } = t;
  const encrypts = host.api.secrets.available;

  // ---------- as an agent, over MCP ----------
  const visible = ['list', 'get', 'create', 'update', 'delete', 'set', 'rename', 'unset', 'import'].map((n) => `env_secrets_${n}`);
  check(
    'mcp lists the secret set tools, and none that reveals or exports',
    visible.every((n) => toolNames.includes(n)) && toolNames.filter((n) => n.startsWith('env_secrets_')).length === visible.length,
    toolNames.filter((n) => n.startsWith('env_secrets_')),
  );
  for (const [tool, args] of [
    ['env_secrets_create', { name: 'X' }],
    ['env_secrets_update', { id: 'x', name: 'Y' }],
    ['env_secrets_delete', { id: 'x' }],
    ['env_secrets_set', { id: 'x', entries: [{ key: 'A', secretValue: '1' }] }],
    ['env_secrets_rename', { id: 'x', key: 'A', to: 'B' }],
    ['env_secrets_unset', { id: 'x', keys: ['A'] }],
    ['env_secrets_import', { name: 'X', secretText: 'A=1' }],
  ] as const) {
    const blocked = await rpc('tools/call', { name: tool, arguments: args });
    check(`mcp blocks ${tool} by default`, blocked.result?.isError === true && (blocked.result.content?.[0]?.text ?? '').includes('MUTATION_BLOCKED'));
  }

  if (!encrypts) {
    const refused = await host.invoke('env.secrets.create', { name: 'Production' }, { caller: 'ui', workspaceId: ws.id });
    check('env secrets: without a keychain a set is refused rather than stored in plain text', !refused.ok && refused.error.code === 'SECRET_UNAVAILABLE' && (await filesHolding(folder, ['"Production"'])).length === 0, refused.ok || refused.error.message);
    console.log('env secrets: no OS encryption here, the other checks are skipped');
    return;
  }

  // ---------- a project of its own, with git ----------
  const project = await scratchProject(t, 'env-secrets');
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'quiver-smoke-env-export-'));
  try {
    const TOKEN = 'fake-token-41c7';
    const AWKWARD = 'fake "q" \'s\' $HOME \\n `x` ünï 🔑\nfake-line-two';
    const PLAIN_NAME = 'fake-app-name-77d2';
    const NOTE = 'fake-note-93ab';
    await fs.writeFile(path.join(project.folder, '.gitignore'), 'ignored/\n');
    await fs.mkdir(path.join(project.folder, 'ignored'));
    const git = await promisify(execFile)('git', ['init', '-q'], { cwd: project.folder, windowsHide: true }).then(() => true, () => false);
    const scratch = await project.reopen();
    const as = (caller: 'ui' | 'mcp') => ({ caller, workspaceId: scratch.id });
    const call = <T>(id: string, input: unknown) => run<T>(id, input, scratch.id);

    const created = await call<EnvSecretSet>('env.secrets.create', { name: 'Production', secretNote: NOTE });
    const id = created.id;
    await call('env.secrets.set', { id, entries: [{ key: 'API_TOKEN', secretValue: TOKEN }, { key: 'APP_NAME', secretValue: PLAIN_NAME }, { key: 'AWKWARD', secretValue: AWKWARD }] });
    const got = await call<EnvSecretSet>('env.secrets.get', { id });
    const listed = await call<EnvSecretSetSummary[]>('env.secrets.list', {});
    check(
      'env secrets: a set is created and filled; reading it back masks every value, whatever the key is called',
      listed.length === 1 && listed[0].name === 'Production' && listed[0].keys.join() === 'API_TOKEN,APP_NAME,AWKWARD' && got.note === NOTE && got.entries.every((e) => e.secretValue === ENV_MASK && e.readable),
      { listed, entries: got.entries },
    );
    const VALUES = [TOKEN, PLAIN_NAME, NOTE, 'fake-line-two'];
    const local = await fs.readFile(path.join(project.folder, '.quiver', 'local', 'env-secrets.json'), 'utf8');
    check(
      'env secrets: after a save no value and no note is in plain text anywhere under the project, and git sees nothing to commit of it',
      (await filesHolding(project.folder, VALUES)).length === 0 && local.includes('API_TOKEN') && (local.match(/"enc:/g) ?? []).length === 4 && (!git || !(await promisify(execFile)('git', ['status', '--porcelain', '-uall'], { cwd: project.folder, windowsHide: true })).stdout.includes('local')),
      await filesHolding(project.folder, VALUES),
    );
    await call('env.secrets.set', { id, entries: [{ key: 'API_TOKEN', secretValue: ENV_MASK }, { key: 'ADDED', secretValue: 'fake-added' }] });
    await call('env.secrets.rename', { id, key: 'ADDED', to: 'MOVED' });
    const pairs = await call<{ key: string; value: string }[]>('env.secrets.reveal', { id });
    check('env secrets: saving the mask back keeps the stored value, and a renamed key keeps its own', pairs.find((p) => p.key === 'API_TOKEN')?.value === TOKEN && pairs.find((p) => p.key === 'MOVED')?.value === 'fake-added' && pairs.find((p) => p.key === 'AWKWARD')?.value === AWKWARD, pairs.map((p) => p.key));
    await call('env.secrets.unset', { id, keys: ['MOVED'] });

    // Export, as text and to a file outside the project.
    const starts: Record<EnvSecretFormat, string> = {
      dotenv: `API_TOKEN=${TOKEN}\nAPP_NAME=${PLAIN_NAME}\nAWKWARD="fake \\"q\\" 's' \\$HOME \\\\n \\\`x\\\` ünï 🔑\nfake-line-two"\n`,
      json: `{\n  "API_TOKEN": "${TOKEN}",\n  "APP_NAME": "${PLAIN_NAME}",\n  "AWKWARD": ${JSON.stringify(AWKWARD)}\n}\n`,
      yaml: `API_TOKEN: "${TOKEN}"\nAPP_NAME: "${PLAIN_NAME}"\nAWKWARD: ${JSON.stringify(AWKWARD)}\n`,
      shell: `export API_TOKEN='${TOKEN}'\nexport APP_NAME='${PLAIN_NAME}'\nexport AWKWARD='${AWKWARD.replace(/'/g, `'\\''`)}'\n`,
      powershell: `$env:API_TOKEN = '${TOKEN}'\n$env:APP_NAME = '${PLAIN_NAME}'\n$env:AWKWARD = '${AWKWARD.replace(/'/g, "''")}'\n`,
    };
    for (const format of Object.keys(starts) as EnvSecretFormat[]) {
      const text = await call<Exported>('env.secrets.export', { id, format });
      const file = path.join(outside, `out.${format}`);
      const saved = await call<Exported>('env.secrets.export', { id, format, path: file });
      const onDisk = await fs.readFile(file, 'utf8');
      check(`env secrets: export as ${format}, to the clipboard and to a file`, text.text === starts[format] && text.path === null && saved.text === null && saved.path === file && onDisk.replace(/^\ufeff/, '') === starts[format] && onDisk.startsWith('\ufeff') === (format === 'powershell'), text.text);
    }
    const reimported = await call<Imported>('env.secrets.import', { name: 'Round trip', secretText: starts.dotenv });
    const back = await call<{ key: string; value: string }[]>('env.secrets.reveal', { id: reimported.set.id });
    check('env secrets: exported .env text imports back to the same values', reimported.created && back.map((p) => p.value).join('|') === [TOKEN, PLAIN_NAME, AWKWARD].join('|'), back.map((p) => p.key));
    await call('env.secrets.delete', { id: reimported.set.id });

    // In another repository: refused too, unless git leaves it out there. And a file is replaced as a whole.
    if (git) {
      const repo = path.join(outside, 'other-repo');
      await fs.mkdir(repo);
      await promisify(execFile)('git', ['init', '-q'], { cwd: repo, windowsHide: true });
      await fs.writeFile(path.join(repo, '.gitignore'), 'ignored.env\n');
      const save = (name: string, insideRepository = false) => host.invoke('env.secrets.export', { id, format: 'dotenv', path: path.join(repo, name), insideRepository }, as('ui'));
      const loose = await save('open.env');
      const looseWritten = await fs.stat(path.join(repo, 'open.env')).then(() => true, () => false);
      await fs.writeFile(path.join(repo, 'ignored.env'), 'OLD=1\n', { mode: 0o644 });
      const ignored = await save('ignored.env');
      const confirmedThere = await save('open.env', true);
      const mode = (await fs.stat(path.join(repo, 'ignored.env'))).mode & 0o777;
      check(
        'env secrets: an export into another git repository asks first when git would commit it; a replaced file is private to the user and nothing is left beside it',
        !loose.ok && (loose.error.details as { reason?: string })?.reason === 'inside-repository' && !looseWritten && ignored.ok && confirmedThere.ok && (await fs.readFile(path.join(repo, 'ignored.env'), 'utf8')) === starts.dotenv && (process.platform === 'win32' || mode === 0o600) && (await fs.readdir(repo)).sort().join() === '.git,.gitignore,ignored.env,open.env',
        { loose: loose.ok || loose.error.message, mode: mode.toString(8), files: await fs.readdir(repo) },
      );
    }

    // Inside the project: refused until confirmed, saying whether git would pick it up; never under .quiver.
    const inside = async (rel: string, insideProject = false) => host.invoke('env.secrets.export', { id, format: 'dotenv', path: path.join(project.folder, rel), insideProject }, as('ui'));
    const open = await inside('prod.env');
    const covered = await inside('ignored/prod.env');
    const reserved = await inside('.quiver/local/prod.env', true);
    const details = (r: typeof open) => (r.ok ? null : (r.error.details as { reason?: string; covered?: boolean | null }));
    check(
      'env secrets: an export into the project is refused until confirmed and tells an ignored file from one git would commit; .quiver is always refused',
      details(open)?.reason === 'inside-project' && details(covered)?.reason === 'inside-project' && (!git || (details(open)?.covered === false && details(covered)?.covered === true)) && !reserved.ok && reserved.error.code === 'INVALID_INPUT' && (await filesHolding(project.folder, VALUES)).length === 0,
      { open: details(open), covered: details(covered), reserved: reserved.ok || reserved.error.message },
    );
    const confirmed = await inside('prod.env', true);
    const suggested = await call<{ path: string }>('env.secrets.exportPath', { id, format: 'dotenv' });
    check(
      'env secrets: once confirmed it is written, nothing goes into the backup history, and the dialog starts outside the project',
      confirmed.ok && (await fs.readFile(path.join(project.folder, 'prod.env'), 'utf8')) === starts.dotenv && (await call<EnvBackup[]>('env.backup.list', { path: 'prod.env' })).length === 0 && (await filesHolding(project.folder, VALUES)).join() === 'prod.env' && path.relative(project.folder, suggested.path).startsWith('..') && path.basename(suggested.path) === 'production.env',
      suggested.path,
    );
    await fs.rm(path.join(project.folder, 'prod.env'));

    // Importing an env file: stored values are not replaced unasked, and the file stays.
    await fs.writeFile(path.join(project.folder, '.env.production'), 'API_TOKEN=fake-from-file\nDB_PASSWORD="fake db pass"\n');
    const clash = await host.invoke('env.secrets.import', { id, path: '.env.production' }, as('ui'));
    const imported = await call<Imported>('env.secrets.import', { id, path: '.env.production', overwrite: true });
    check(
      'env secrets: importing a file asks before replacing a stored value, leaves the file in place and says it is still there',
      !clash.ok && clash.error.code === 'CONFLICT' && clash.error.message.includes('API_TOKEN') && !clash.error.message.includes(TOKEN) && imported.added.join() === 'DB_PASSWORD' && imported.replaced.join() === 'API_TOKEN' && Boolean(imported.notice?.includes('.env.production is still in the project, in plain text')) && !JSON.stringify(imported).includes('fake-from-file') && (await fs.stat(path.join(project.folder, '.env.production'))).isFile(),
      imported.notice,
    );
    await fs.rm(path.join(project.folder, '.env.production'));

    // A secret pasted without quotes: none of it may end up as a key, which is stored readable.
    const pem = await host.invoke('env.secrets.import', { id, secretText: 'PEM=-----BEGIN FAKE KEY-----\nfakeAAAA\nfakeBBB=\n-----END FAKE KEY-----\n' }, as('ui'));
    const piece = await host.invoke('env.secrets.import', { id, secretText: 'ZmFrZQ==\n' }, as('ui'));
    check(
      'env secrets: importing a key without quotes, or a piece of a token, is refused by line and stores nothing of it',
      !pem.ok && pem.error.message.includes('Line 1') && !pem.error.message.includes('fake') && !piece.ok && !piece.error.message.includes('ZmFr') && (await filesHolding(project.folder, ['fakeBBB', 'ZmFrZQ'])).length === 0,
      [pem.ok || pem.error.message, piece.ok || piece.error.message],
    );

    // An agent with every permission: names and masks, never a value, and no way to reveal or export.
    const before = structuredClone(host.config.get().mcp);
    await run('config.update', { patch: { mcp: { ...before, permissions: { mode: 'allow', rules: [] } } } }, null);
    try {
      await fs.writeFile(path.join(project.folder, '.env.agent'), 'AGENT_FILE=fake-agent-file\n');
      const answers = [
        await host.invoke('env.secrets.list', {}, as('mcp')),
        await host.invoke('env.secrets.get', { id }, as('mcp')),
        await host.invoke('env.secrets.set', { id, entries: [{ key: 'API_TOKEN', secretValue: ENV_MASK }, { key: 'AGENT', secretValue: 'fake-agent-value' }] }, as('mcp')),
        await host.invoke('env.secrets.import', { id, path: '.env.agent' }, as('mcp')),
        await host.invoke('env.secrets.import', { id, secretText: 'API_TOKEN=fake-from-file' }, as('mcp')),
      ];
      const refusals = [
        await host.invoke('env.secrets.reveal', { id }, as('mcp')),
        await host.invoke('env.secrets.export', { id, format: 'json' }, as('mcp')),
        await host.invoke('env.secrets.export', { id, format: 'json', path: path.join(outside, 'agent.json') }, as('mcp')),
        await host.invoke('env.secrets.exportPath', { id, format: 'json' }, as('mcp')),
      ];
      const kept = await call<{ value: string }[]>('env.secrets.reveal', { id, keys: ['API_TOKEN'] });
      const said = JSON.stringify([...answers, ...refusals]);
      check(
        'env secrets: an agent allowed everything still gets only masks, keeps a value by saving its mask, and is refused reveal and export',
        answers.slice(0, 4).every((a) => a.ok) && !answers[4].ok && said.includes('API_TOKEN') && !/fake-|ünï/.test(said) && refusals.every((r) => !r.ok) && kept[0].value === 'fake-from-file' && !(await fs.stat(path.join(outside, 'agent.json')).catch(() => null)),
        refusals.map((r) => (r.ok ? 'ok?' : r.error.message)),
      );
      const overMcp = await rpc('tools/call', { name: 'env_secrets_export', arguments: { id, format: 'json' } });
      check('mcp has no env_secrets_export tool to call, with mutations allowed too', overMcp.result?.isError === true || Boolean(overMcp.error), overMcp.result?.content?.[0]?.text ?? overMcp.error);
    } finally {
      await run('config.update', { patch: { mcp: before } }, null);
      await fs.rm(path.join(project.folder, '.env.agent'), { force: true });
    }

    // A cipher is good for its own key only: not for another one, nor for the decrypt every other store shares.
    const docFile = path.join(project.folder, '.quiver', 'local', 'env-secrets.json');
    const sound = await fs.readFile(docFile, 'utf8');
    type StoredDoc = { sets: { note: string; entries: { key: string; value: string }[] }[] };
    const moved = JSON.parse(sound) as StoredDoc;
    const [from, to] = moved.sets[0].entries;
    to.value = from.value;
    moved.sets[0].note = from.value;
    await fs.writeFile(docFile, JSON.stringify(moved));
    const movedSet = await call<EnvSecretSet>('env.secrets.get', { id });
    const noteKept = await host.invoke('env.secrets.update', { id, secretNote: 'fake-new-note' }, as('ui'));
    let shared: unknown = null;
    try {
      shared = host.api.secrets.decrypt(from.value);
    } catch (err) {
      shared = err;
    }
    check(
      'env secrets: an encrypted value moved to another key, to the note or to another store is not read there, and an unreadable note is not replaced unasked',
      movedSet.entries[0].readable && !movedSet.entries[1].readable && !movedSet.noteReadable && movedSet.note === null && !noteKept.ok && noteKept.error.code === 'CONFLICT' && shared instanceof QuiverError && shared.code === 'SECRET_UNAVAILABLE',
      { entries: movedSet.entries, noteReadable: movedSet.noteReadable, note: noteKept.ok || noteKept.error.message, shared: shared instanceof Error ? shared.message : typeof shared },
    );
    // A key Quiver would never store: used nowhere, and the file is left for the user to look at.
    const hostile = JSON.parse(sound) as StoredDoc;
    hostile.sets[0].entries[0].key = 'A=1;fake-command;B';
    await fs.writeFile(docFile, JSON.stringify(hostile));
    const refusedKey = await host.invoke('env.secrets.export', { id, format: 'dotenv' }, as('ui'));
    const refusedSave = await host.invoke('env.secrets.set', { id, entries: [{ key: 'NEW', secretValue: 'x' }] }, as('ui'));
    check(
      'env secrets: a file with an invalid key is refused with what is wrong, never exported or overwritten, and nobody is told to delete it',
      !refusedKey.ok && refusedKey.error.message.includes('invalid key') && !/delete/i.test(refusedKey.error.message) && !refusedSave.ok && (await fs.readFile(docFile, 'utf8')) === JSON.stringify(hostile),
      refusedKey.ok || refusedKey.error.message,
    );
    await fs.writeFile(docFile, sound);

    // A file that came with the project: values this machine did not encrypt are no values.
    const doc = JSON.parse(sound) as StoredDoc;
    const entry = (key: string) => doc.sets[0].entries.find((e) => e.key === key)!;
    entry('API_TOKEN').value = 'plain:fake-planted';
    entry('APP_NAME').value = `enc:${Buffer.from('v10fake-other-machine-ciphertext').toString('base64')}`;
    await fs.writeFile(docFile, JSON.stringify(doc));
    const foreign = await call<EnvSecretSet>('env.secrets.get', { id });
    const foreignReveal = await host.invoke('env.secrets.reveal', { id, keys: ['API_TOKEN'] }, as('ui'));
    const foreignExport = await host.invoke('env.secrets.export', { id, format: 'dotenv' }, as('ui'));
    const readable = (key: string) => foreign.entries.find((e) => e.key === key)?.readable;
    check(
      'env secrets: a value not encrypted on this machine (planted in plain text, or from another machine) is unreadable: not revealed, not exported',
      readable('API_TOKEN') === false && readable('APP_NAME') === false && readable('AWKWARD') === true && !foreignReveal.ok && foreignReveal.error.code === 'SECRET_UNAVAILABLE' && !foreignExport.ok && foreignExport.error.message.includes('API_TOKEN, APP_NAME') && !JSON.stringify([foreign, foreignReveal, foreignExport]).includes('planted'),
      foreignExport.ok || foreignExport.error.message,
    );
    await fs.writeFile(docFile, '{ "version": 1, "sets": [ broken');
    const damaged = await host.invoke('env.secrets.create', { name: 'Other' }, as('ui'));
    check('env secrets: a damaged file is reported and left as it is, not replaced', !damaged.ok && damaged.error.message.includes('damaged') && (await fs.readFile(docFile, 'utf8')).endsWith('broken'), damaged.ok || damaged.error.message);
  } finally {
    await project.dispose();
    await fs.rm(outside, { recursive: true, force: true });
  }

  return {
    ui: async (u) => {
      const { js, wait, shot } = u;
      const q = JSON.stringify;
      // Generous: a list waits on several git processes, slow on a busy machine.
      const appears = (code: string, ms = 20_000) => until(async () => Boolean(await js(`Boolean(${code})`)), ms);
      const pane = `[...document.querySelectorAll('[data-tab-type="env.secrets"]')].find((el) => !el.classList.contains('hidden'))`;
      const click = (selector: string, root = 'document') => js(`(() => { const el = (${root})?.querySelector(${q(selector)}); if (!el || el.disabled) return false; el.click(); return true; })()`);
      const type = (selector: string, text: string) =>
        js(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${q(text)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      const pick = (selector: string, value: string) =>
        js(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.value = ${q(value)}; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      const DIALOG = '.fixed.inset-0.z-50';
      const dialogText = () => js(`document.querySelector(${q(DIALOG)})?.textContent ?? ''`) as Promise<string>;
      /** Press the dialog's button of this name, once it is there, and wait for the dialog to go. */
      const answer = async (label: string) => {
        const press = `(() => { const b = [...document.querySelectorAll(${q(`${DIALOG} button`)})].find((x) => x.textContent.trim() === ${q(label)}); if (!b) return false; b.click(); return true; })()`;
        const pressed = await appears(press);
        await wait(150);
        return pressed;
      };
      const rows = () => js(`[...(${pane})?.querySelectorAll('[data-testid=env-secret]') ?? []].map((r) => r.dataset.key + ':' + r.dataset.shown + ':' + (r.querySelector('[data-testid=env-secret-value]')?.textContent ?? ''))`) as Promise<string[]>;
      const onPage = (text: string) => js(`document.documentElement.outerHTML.includes(${q(text)}) || [...document.querySelectorAll('input,textarea')].some((i) => i.value.includes(${q(text)}))`);
      const copied = () => js(`window.__quiverCopied ?? null`);

      // The clipboard and the save dialog are the user's own: stand-ins for the run.
      await js(`(() => { window.__quiverWriteText = navigator.clipboard.writeText; navigator.clipboard.writeText = async (text) => { window.__quiverCopied = text; }; })()`);
      const pickSavePath = host.registry.get('app.pickSavePath')!.command;
      const realPicker = pickSavePath.handler;
      let picked: string | null = null;
      let offered = '';
      pickSavePath.handler = async (input: { defaultPath?: string }) => {
        offered = input.defaultPath ?? '';
        return { path: picked };
      };
      const importFile = path.join(folder, 'secrets-ui.env');
      const exportFile = path.join(folder, 'exported-secrets.json');
      try {
        await click('button[aria-label="Env files"]');
        const sectionShown = await appears(`document.querySelector('[data-testid=env-secrets-section]')?.textContent.includes('New secret set')`);
        await click('[data-testid=env-secrets-new]');
        await appears(`document.querySelector(${q(`${DIALOG} input`)})`);
        await type(`${DIALOG} input`, 'Production');
        await answer('Create');
        const opened = await appears(`(${pane})?.querySelector('[data-testid=env-secrets-tab]')`);
        const warning = (await js(`(${pane})?.querySelector('[data-testid=env-secrets-warning]')?.textContent ?? ''`)) as string;
        check('ui: the Secrets section creates a set and opens it, saying the values are tied to this machine', sectionShown && opened && warning.includes('cannot be recovered') && warning.includes('not a backup') && (await js(`document.querySelectorAll('[data-testid=env-secret-set][data-name=Production]').length`)) === 1, warning);

        await type('[data-testid=env-secret-add-key]', 'API_TOKEN');
        await type('[data-testid=env-secret-add-value]', 'fake-ui-token');
        await wait(100);
        await click('[data-testid=env-secret-add]');
        const added = await until(async () => (await rows()).join() === `API_TOKEN:false:${ENV_MASK}`, 20_000);
        check('ui: an added value is masked at once and is nowhere on the page', added && (await onPage('fake-ui-token')) === false, await rows());

        await pick('[data-testid=env-secrets-import]', 'text');
        await appears(`document.querySelector(${q(`${DIALOG} textarea`)})`);
        await type(`${DIALOG} textarea`, '{"APP_NAME": "fake-ui-app", "PEM": "fake-ui-line1\\nfake-ui-line2", "EMPTY": ""}');
        await answer('Import');
        const pasted = await until(async () => (await rows()).length === 4, 20_000);
        check('ui: pasted JSON is imported, every value masked', pasted && (await rows()).join() === `API_TOKEN:false:${ENV_MASK},APP_NAME:false:${ENV_MASK},PEM:false:${ENV_MASK},EMPTY:false:(empty)` && (await onPage('fake-ui-app')) === false, await rows());

        await click('[data-testid=env-secrets-edit-note]');
        await appears(`document.querySelector(${q(`${DIALOG} textarea`)})`);
        await type(`${DIALOG} textarea`, 'Rotated every quarter by the platform team.');
        await answer('Save');
        await appears(`document.querySelector('[data-testid=env-secrets-note]')?.textContent.includes('Rotated')`);

        // A note this machine cannot read is not shown as no note.
        const docFile = path.join(folder, '.quiver', 'local', 'env-secrets.json');
        const uiSet = (await run<EnvSecretSetSummary[]>('env.secrets.list', {}, ws.id)).find((s) => s.name === 'Production')!.id;
        const doc = JSON.parse(await fs.readFile(docFile, 'utf8')) as { sets: { id: string; note: string }[] };
        doc.sets.find((s) => s.id === uiSet)!.note = 'plain:planted';
        await fs.writeFile(docFile, JSON.stringify(doc));
        // Any save announces the change; this one keeps the note as it is.
        await run('env.secrets.update', { id: uiSet, name: 'Production' }, ws.id);
        const unreadable = await appears(`document.querySelector('[data-testid=env-secrets-note]')?.textContent.includes('cannot read it')`);
        await click('[data-testid=env-secrets-edit-note]');
        await appears(`document.querySelector('[data-testid=dialog-message]')`);
        const asksFirst = (await dialogText()).includes('Replace the unreadable note');
        await answer('Replace');
        await appears(`document.querySelector(${q(`${DIALOG} textarea`)})`);
        await type(`${DIALOG} textarea`, 'Rotated every quarter by the platform team.');
        await answer('Save');
        const replaced = await appears(`document.querySelector('[data-testid=env-secrets-note]')?.textContent.includes('Rotated')`);
        check('ui: a note this machine cannot read says so, and is replaced only after a warning', unreadable && asksFirst && replaced, { unreadable, asksFirst, replaced });

        // One value copied without showing it, one revealed, then all.
        await click('[data-testid=env-secret][data-key=API_TOKEN] [data-testid=env-secret-copy]');
        const copiedOne = await until(async () => (await copied()) === 'fake-ui-token', 20_000);
        check('ui: a value is copied without being revealed', copiedOne && (await rows())[0] === `API_TOKEN:false:${ENV_MASK}` && (await onPage('fake-ui-token')) === false);
        await shot('25a-env-secrets-masked-light');
        await click('[data-testid=env-secret][data-key=APP_NAME] [data-testid=env-secret-toggle]');
        await until(async () => (await rows())[1] === 'APP_NAME:true:fake-ui-app', 20_000);
        const oneShown = await rows();
        await click('[data-testid=env-secrets-reveal]');
        await until(async () => (await rows())[0].endsWith('fake-ui-token'), 20_000);
        const allShown = await rows();
        check(
          'ui: values are revealed one at a time or all at once, multi-line ones with their lines',
          oneShown.join() === `API_TOKEN:false:${ENV_MASK},APP_NAME:true:fake-ui-app,PEM:false:${ENV_MASK},EMPTY:false:(empty)` && allShown[0] === 'API_TOKEN:true:fake-ui-token' && allShown[2] === 'PEM:true:fake-ui-line1\nfake-ui-line2',
          { oneShown, allShown },
        );

        // Closing the tab drops them; reopened, everything is hidden.
        await js(`[...document.querySelectorAll('[data-testid=tab]')].find((el) => el.dataset.title === 'Production')?.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }))`);
        await appears(`!(${pane})`);
        const goneClosed = (await onPage('fake-ui-')) === false;
        await click('[data-testid=env-secret-set][data-name=Production]');
        await until(async () => (await rows()).length === 4, 20_000);
        check('ui: closing the tab takes the plain values off the page, and the reopened tab hides them all', goneClosed && (await rows()).every((r) => r.includes(':false:')) && (await onPage('fake-ui-')) === false, await rows());

        // A hidden value is replaced without being shown.
        await click('[data-testid=env-secret][data-key=API_TOKEN] [data-testid=env-secret-value]');
        await appears(`document.querySelector('[data-testid=env-secret-input]')`);
        const startsEmpty = (await js(`document.querySelector('[data-testid=env-secret-input]').value`)) === '';
        await type('[data-testid=env-secret-input]', 'fake-ui-rotated');
        await wait(100);
        await click('[data-testid=env-secret-save]');
        await appears(`!document.querySelector('[data-testid=env-secret-input]')`);
        const setId = (await run<EnvSecretSetSummary[]>('env.secrets.list', {}, ws.id)).find((s) => s.name === 'Production')!.id;
        const rotated = await run<{ value: string }[]>('env.secrets.reveal', { id: setId, keys: ['API_TOKEN'] }, ws.id);
        check('ui: a hidden value is changed by typing a new one, never showing the old', startsEmpty && rotated[0].value === 'fake-ui-rotated' && (await rows())[0] === `API_TOKEN:false:${ENV_MASK}`, await rows());

        // Import a file: the message says it is still there.
        // Once the reopened tab has its list of files: a change during that first load does not reload it.
        await appears(`document.querySelector('[data-testid=env-secrets-import] option[value="file:.env"]')`);
        await fs.writeFile(importFile, 'FROM_FILE=fake-ui-file\n');
        await appears(`document.querySelector('[data-testid=env-secrets-import] option[value="file:secrets-ui.env"]')`, 20_000);
        await pick('[data-testid=env-secrets-import]', 'file:secrets-ui.env');
        await appears(`document.querySelector('[data-testid=dialog-message]')`);
        const notice = await dialogText();
        await shot('25b-env-secrets-imported-light');
        await answer('OK');
        check('ui: after importing a file the message says the plain text file is still in the project', notice.includes('secrets-ui.env is still in the project, in plain text') && !notice.includes('fake-ui-file') && (await fs.stat(importFile)).isFile(), notice);
        await fs.rm(importFile);

        // Export: copied as JSON, then saved into the project after the warning.
        await click('[data-testid=env-secrets-export]');
        await appears(`document.querySelector('[data-testid=env-secrets-format]')`);
        await pick('[data-testid=env-secrets-format]', 'json');
        await click('[data-testid=env-secrets-export-copy]');
        const isExport = (text: unknown) => typeof text === 'string' && text.startsWith('{') && (JSON.parse(text) as Record<string, string>).API_TOKEN === 'fake-ui-rotated';
        check('ui: export copies the set in the picked format', await until(async () => isExport(await copied()), 20_000));
        picked = exportFile;
        await click('[data-testid=env-secrets-export-save]');
        await appears(`document.querySelector('[data-testid=dialog-message]')`);
        const inProject = await dialogText();
        await shot('25c-env-secrets-export-warning-light');
        await answer('Cancel');
        const notWritten = !(await fs.stat(exportFile).catch(() => null));
        await click('[data-testid=env-secrets-export-save]');
        await answer('Save anyway');
        const written = await until(async () => isExport(await fs.readFile(exportFile, 'utf8').catch(() => null)), 20_000);
        check(
          'ui: saving starts outside the project; a file inside it is written only after the warning',
          offered.endsWith('production.json') && path.relative(folder, offered).startsWith('..') && inProject.includes('exported-secrets.json is in the project folder') && notWritten && written,
          { offered, inProject },
        );
        await fs.rm(exportFile, { force: true });

        await js(`document.documentElement.classList.add('dark')`);
        await click('[data-testid=env-secret][data-key=APP_NAME] [data-testid=env-secret-toggle]');
        await wait(400);
        await shot('25d-env-secrets-dark');
        await js(`document.documentElement.classList.remove('dark')`);

        // From the tab of an env file into a new set, which is then deleted.
        await js(`[...document.querySelectorAll('[data-testid=tab]')].find((el) => el.dataset.title === '.env')?.click()`);
        await appears(`document.querySelector('[data-testid=env-to-secrets]')`);
        await click('[data-testid=env-to-secrets]');
        await appears(`document.querySelector(${q(`${DIALOG} input`)})`);
        await type(`${DIALOG} input`, 'From file');
        await answer('Import');
        await appears(`document.querySelector('[data-testid=dialog-message]')`);
        const fromTab = await dialogText();
        await answer('OK');
        await until(async () => (await rows()).some((r) => r.startsWith('DB_PASSWORD:')), 20_000);
        const fromFile = await rows();
        await click('[data-testid=env-secret-set][data-name="From file"] button[aria-label="Delete secret set"]');
        await answer('Delete');
        const deleted = await appears(`!document.querySelector('[data-testid=env-secret-set][data-name="From file"]') && ![...document.querySelectorAll('[data-testid=tab]')].some((el) => el.dataset.title === 'From file')`);
        check(
          'ui: To secrets copies an env file into a new set, every value masked, and says its history holds plain text; deleting the set closes its tab',
          /history of \.env holds \d+ earlier versions? in plain text/.test(fromTab) && fromFile.includes(`APP_NAME:false:${ENV_MASK}`) && fromFile.every((r) => r.includes(':false:')) && deleted,
          { fromTab, fromFile },
        );

        // The tab, its state and the history hold nothing of it once the window has saved its layout.
        await wait(1500);
        const leaks = await filesHolding(folder, ['fake-ui-']);
        check('ui: after all of it no value is in plain text anywhere under the project', leaks.length === 0, leaks);
      } finally {
        pickSavePath.handler = realPicker;
        await js(`(() => { if (window.__quiverWriteText) navigator.clipboard.writeText = window.__quiverWriteText; delete window.__quiverWriteText; delete window.__quiverCopied; })()`);
        await fs.rm(importFile, { force: true });
        await fs.rm(exportFile, { force: true });
        await js(`[...document.querySelectorAll('[data-testid=tab]')].find((el) => el.dataset.title === 'Production')?.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }))`);
      }
    },
  };
};
