import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ENV_MASK, QuiverError, type EnvBackup, type EnvSecretSet } from '@quiver/core';
import { until, type SmokeSection } from '../../part';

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
  const { host, check, run, ws, folder, hooksFolder, toolNames } = t;
  const as = (caller: 'ui' | 'mcp') => ({ caller, workspaceId: ws.id });
  const call = <T>(id: string, input: unknown) => run<T>(id, input, ws.id);

  if (!host.api.secrets.available) {
    const refused = await host.invoke('env.secrets.create', { name: 'Production' }, as('ui'));
    check('env secrets: without a keychain a set is refused rather than stored in plain text', !refused.ok && refused.error.code === 'SECRET_UNAVAILABLE' && (await filesHolding(folder, ['"Production"'])).length === 0, refused.ok || refused.error.message);
    console.log('env secrets: no OS encryption here, the other checks are skipped');
    return;
  }

  const VALUES = { API_TOKEN: 'fake-token-41c7', APP_NAME: 'fake-app-name-77d2', AWKWARD: 'fake "q" \'s\' $HOME \\n `x` ünï 🔑\nfake-line-two' };
  const NOTE = 'fake-note-93ab';
  const plain = [VALUES.API_TOKEN, VALUES.APP_NAME, 'fake-line-two', NOTE];
  const docFile = path.join(folder, '.quiver', 'local', 'env-secrets.json');
  const outside = path.join(hooksFolder, 'env-export.env');
  const inside = path.join(folder, 'prod.env');

  const { id } = await call<EnvSecretSet>('env.secrets.create', { name: 'Host set', secretNote: NOTE });
  await call('env.secrets.set', { id, entries: Object.entries(VALUES).map(([key, secretValue]) => ({ key, secretValue })) });
  const got = await call<EnvSecretSet>('env.secrets.get', { id });
  const sound = await fs.readFile(docFile, 'utf8');
  const holding = await filesHolding(folder, plain);
  check(
    'env secrets: a filled set reads back masked, whatever a key is called, and no value and no note is in plain text anywhere under the project',
    got.note === NOTE && got.entries.map((e) => e.key).join() === Object.keys(VALUES).join() && got.entries.every((e) => e.secretValue === ENV_MASK && e.readable) && holding.length === 0 && (sound.match(/"enc:/g) ?? []).length === 4,
    { entries: got.entries, holding },
  );

  // An agent with every permission: names and masks, never a value, and no way to reveal or export.
  const before = structuredClone(host.config.get().mcp);
  await run('config.update', { patch: { mcp: { ...before, permissions: { mode: 'allow', rules: [] } } } }, null);
  try {
    const answers = [
      await host.invoke('env.secrets.list', {}, as('mcp')),
      await host.invoke('env.secrets.get', { id }, as('mcp')),
      await host.invoke('env.secrets.set', { id, entries: [{ key: 'API_TOKEN', secretValue: ENV_MASK }] }, as('mcp')),
      await host.invoke('env.secrets.import', { name: 'Agent set', secretText: 'AGENT=fake-agent-value' }, as('mcp')),
    ];
    const refusals = [
      await host.invoke('env.secrets.reveal', { id }, as('mcp')),
      await host.invoke('env.secrets.export', { id, format: 'json' }, as('mcp')),
      await host.invoke('env.secrets.export', { id, format: 'json', path: outside }, as('mcp')),
      await host.invoke('env.secrets.exportPath', { id, format: 'json' }, as('mcp')),
    ];
    const said = JSON.stringify([...answers, ...refusals]);
    const tools = toolNames.filter((n) => n.startsWith('env_secrets_'));
    check(
      'env secrets: an agent allowed everything still gets only masks, is refused reveal and export, and has no tool for them',
      answers.every((a) => a.ok) && said.includes('API_TOKEN') && !/fake-|ünï/.test(said) && refusals.every((r) => !r.ok) && !(await fs.stat(outside).catch(() => null)) && tools.includes('env_secrets_get') && !tools.some((n) => /reveal|export/.test(n)),
      { answers: answers.map((a) => a.ok || a.error.message), refusals: refusals.map((r) => (r.ok ? 'ok?' : r.error.message)), tools },
    );
    const agentSet = answers[3];
    if (agentSet.ok) await call('env.secrets.delete', { id: (agentSet.result as { set: EnvSecretSet }).set.id });
  } finally {
    await run('config.update', { patch: { mcp: before } }, null);
  }

  // Out and back in: every value survives the file. Inside the project the file is written only once confirmed.
  try {
    await call('env.secrets.export', { id, format: 'dotenv', path: outside });
    const text = await fs.readFile(outside, 'utf8');
    const back = await call<{ set: EnvSecretSet }>('env.secrets.import', { name: 'Round trip', secretText: text });
    const pairs = await call<{ key: string; value: string }[]>('env.secrets.reveal', { id: back.set.id });
    await call('env.secrets.delete', { id: back.set.id });
    check('env secrets: a set exported to a file outside the project imports back to the same values', JSON.stringify(Object.fromEntries(pairs.map((p) => [p.key, p.value]))) === JSON.stringify(VALUES), pairs.map((p) => p.key));

    const asked = await host.invoke('env.secrets.export', { id, format: 'dotenv', path: inside }, as('ui'));
    const leaked = await filesHolding(folder, plain);
    await call('env.secrets.export', { id, format: 'dotenv', path: inside, insideProject: true });
    const history = await call<EnvBackup[]>('env.backup.list', { path: 'prod.env' });
    check(
      'env secrets: an export into the project is refused until confirmed, and then keeps no copy in the backup history',
      !asked.ok && (asked.error.details as { reason?: string })?.reason === 'inside-project' && leaked.length === 0 && (await fs.readFile(inside, 'utf8')) === text && history.length === 0 && (await filesHolding(folder, plain)).join() === 'prod.env',
      { asked: asked.ok || asked.error.message, leaked, history },
    );
  } finally {
    await fs.rm(outside, { force: true });
    await fs.rm(inside, { force: true });
  }

  // With the real keychain: a cipher is good for its own key only, not for another one nor for the decrypt every other
  // store shares, and a value this machine did not encrypt is no value.
  const doc = JSON.parse(await fs.readFile(docFile, 'utf8')) as { sets: { id: string; entries: { key: string; value: string }[] }[] };
  const [token, name, awkward] = doc.sets.find((s) => s.id === id)!.entries;
  name.value = token.value;
  awkward.value = 'plain:fake-planted';
  await fs.writeFile(docFile, JSON.stringify(doc));
  const moved = await call<EnvSecretSet>('env.secrets.get', { id });
  const exported = await host.invoke('env.secrets.export', { id, format: 'dotenv' }, as('ui'));
  let shared: unknown;
  try {
    shared = host.api.secrets.decrypt(token.value);
  } catch (err) {
    shared = err;
  }
  check(
    'env secrets: an encrypted value moved to another key or another store, and one planted in plain text, are not read or exported',
    moved.entries.map((e) => e.readable).join() === 'true,false,false' && !exported.ok && exported.error.code === 'SECRET_UNAVAILABLE' && !JSON.stringify([moved, exported]).includes('fake-planted') && shared instanceof QuiverError && shared.code === 'SECRET_UNAVAILABLE',
    { readable: moved.entries.map((e) => e.readable), exported: exported.ok || exported.error.message, shared: shared instanceof Error ? shared.message : typeof shared },
  );
  await call('env.secrets.delete', { id });

  return {
    ui: async (u) => {
      const { js, wait, see, shot } = u;
      const q = JSON.stringify;
      const DIALOG = '.fixed.inset-0.z-50';
      const TOKEN = 'fake-ui-token';
      const pane = `[...document.querySelectorAll('[data-tab-type="env.secrets"]')].find((el) => !el.classList.contains('hidden'))`;
      const click = (selector: string) => js(`document.querySelector(${q(selector)})?.click()`);
      const type = (selector: string, text: string) =>
        js(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${q(text)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      /** Press the dialog's button of this name, once it is there, and wait for the dialog to go. */
      const answer = async (label: string) => {
        const pressed = await see(`(() => { const b = [...document.querySelectorAll(${q(`${DIALOG} button`)})].find((x) => x.textContent.trim() === ${q(label)}); b?.click(); return Boolean(b); })()`);
        await wait(150);
        return pressed;
      };
      const row = (shown: boolean, value: string) =>
        see(`[...((${pane})?.querySelectorAll('[data-testid=env-secret]') ?? [])].map((r) => r.dataset.key + ':' + r.dataset.shown + ':' + (r.querySelector('[data-testid=env-secret-value]')?.textContent.trim() ?? '')).join() === ${q(`API_TOKEN:${shown}:${value}`)}`);
      const onPage = () => js(`document.documentElement.outerHTML.includes(${q(TOKEN)}) || [...document.querySelectorAll('input,textarea')].some((i) => i.value.includes(${q(TOKEN)}))`);
      const closeTab = () => js(`[...document.querySelectorAll('[data-testid=tab]')].find((el) => el.dataset.title === 'Production')?.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }))`);

      // The clipboard and the save dialog are the user's own: stand-ins for the run.
      await js(`(() => { window.__quiverWriteText = navigator.clipboard.writeText; navigator.clipboard.writeText = async (text) => { window.__quiverCopied = text; }; })()`);
      const exportFile = path.join(folder, 'exported-secrets.env');
      const pickSavePath = host.registry.get('app.pickSavePath')!.command;
      const realPicker = pickSavePath.handler;
      let offered = '';
      pickSavePath.handler = async (input: { defaultPath?: string }) => {
        offered = input.defaultPath ?? '';
        return { path: exportFile };
      };
      try {
        await see(`!!document.querySelector('[data-testid=env-secrets-new]')`);
        await click('[data-testid=env-secrets-new]');
        await see(`!!document.querySelector(${q(`${DIALOG} input`)})`);
        await type(`${DIALOG} input`, 'Production');
        await answer('Create');
        await see(`!!(${pane})?.querySelector('[data-testid=env-secrets-tab]')`);
        await type('[data-testid=env-secret-add-key]', 'API_TOKEN');
        await type('[data-testid=env-secret-add-value]', TOKEN);
        await wait(100);
        await click('[data-testid=env-secret-add]');
        const added = await row(false, ENV_MASK);
        await click('[data-testid=env-secret][data-key=API_TOKEN] [data-testid=env-secret-copy]');
        const copied = await see(`window.__quiverCopied === ${q(TOKEN)}`);
        check('ui: a value added to a new secret set is masked at once, and copied without ever being on the page', added && copied && (await onPage()) === false, { added, copied });

        await click('[data-testid=env-secret][data-key=API_TOKEN] [data-testid=env-secret-toggle]');
        const shown = await row(true, TOKEN);
        await shot('25d-env-secrets-light');
        await closeTab();
        await see(`!(${pane})`);
        const goneClosed = (await onPage()) === false;
        await click('[data-testid=env-secret-set][data-name=Production]');
        const hiddenAgain = await row(false, ENV_MASK);
        check('ui: a value shows when asked; closing the tab takes it off the page, and the reopened tab hides it', shown && goneClosed && hiddenAgain && (await onPage()) === false, { shown, goneClosed, hiddenAgain });

        await click('[data-testid=env-secrets-export]');
        await see(`!!document.querySelector('[data-testid=env-secrets-export-save]')`);
        await click('[data-testid=env-secrets-export-save]');
        const warned = await see(`document.querySelector('[data-testid=dialog-message]')?.textContent.includes('exported-secrets.env is in the project folder')`);
        await answer('Cancel');
        const notWritten = !(await fs.stat(exportFile).catch(() => null));
        await click('[data-testid=env-secrets-export-save]');
        await answer('Save anyway');
        const written = await until(async () => (await fs.readFile(exportFile, 'utf8').catch(() => '')) === `API_TOKEN=${TOKEN}\n`);
        check('ui: the save dialog of an export starts outside the project, and a file inside it is written only after the warning', path.relative(folder, offered).startsWith('..') && warned && notWritten && written, { offered, warned, notWritten, written });
        await fs.rm(exportFile, { force: true });

        // Once the window has saved its layout: the tab, its state and the history hold nothing of it.
        await wait(1500);
        const leaks = await filesHolding(folder, [TOKEN]);
        check('ui: after all of it the value is in plain text nowhere under the project', leaks.length === 0, leaks);
      } finally {
        pickSavePath.handler = realPicker;
        await js(`(() => { if (window.__quiverWriteText) navigator.clipboard.writeText = window.__quiverWriteText; delete window.__quiverWriteText; delete window.__quiverCopied; })()`);
        await fs.rm(exportFile, { force: true });
        await closeTab();
      }
    },
  };
};
