import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ENV_MASK, type EnvBackup, type EnvDiff, type EnvFileContent, type EnvFileSummary, type EnvProfileGroup, type Environment, type GitStatus } from '@quiver/core';
import { definePart } from '../part';
import { envSecretsSection } from './env/secrets';

export default definePart({
  name: 'env',
  summary: 'Env files: discovery with git flags, edits and backups, profiles, environments, limits, masking for agents, encrypted secret sets, the UI',
  async run(t) {
    const { host, check, run, ws, folder, hooksFolder, rpc } = t;
    const file = (...parts: string[]) => path.join(folder, ...parts);
    const read = (rel: string) => fs.readFile(file(rel), 'utf8');
    const as = (caller: 'ui' | 'mcp') => ({ caller, workspaceId: ws.id });
    const SECRETS = ['p@ss word', 'tok_123', 'app:secret@'];
    const hasSecret = (text: string) => SECRETS.some((s) => text.includes(s));

    const HEAD = '# App\nAPP_NAME=smoke\n';
    const REST = `API_TOKEN='tok_123'\nDATABASE_URL=postgres://app:secret@db/app\nMULTI="line one\nline two"\n`;
    const original = `${HEAD}PORT=3000\nDB_PASSWORD="p@ss word" # keep\n${REST}`;
    await fs.mkdir(file('apps', 'web'), { recursive: true });
    await fs.mkdir(file('node_modules', 'pkg'), { recursive: true });
    for (const [rel, text] of [
      ['.env', original],
      ['.env.example', 'PORT=3000\nDB_PASSWORD=\nNEW_KEY=hello\n'],
      ['.env.staging', 'APP_NAME=smoke-staging\n'],
      ['.env.local', 'LOCAL_ONLY=1\n'],
      ['apps/web/.env', 'VITE_API=http://localhost\n'],
      ['node_modules/pkg/.env', 'IGNORED=1\n'],
      ['.gitignore', '.env.local\nnode_modules/\n.quiver/local/\n'],
    ]) await fs.writeFile(file(rel), text);

    // A repository where .env is committed (the mistake the warning exists for) and .env.local is ignored.
    const gitConfig = path.join(hooksFolder, 'gitconfig');
    await fs.writeFile(gitConfig, '[user]\n\tname = smoke\n\temail = smoke@example.com\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n\thooksPath = /dev/null\n');
    const git = (...args: string[]) =>
      promisify(execFile)('git', args, { cwd: folder, windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1' } }).then(() => true, () => false);
    const hasGit = (await git('init', '-q')) && (await git('add', '.env', '.gitignore')) && (await git('commit', '-q', '-m', 'init'));
    if (!hasGit) console.log('env files: git not available, its checks are skipped');

    // Windows looks for a program in the current folder first. Starting the planted git.exe fails, starting a script
    // leaves the marker, so an answer from git without a marker means the real one ran.
    const planted = hasGit && process.platform === 'win32' ? ['git.exe', 'git.cmd', 'git.bat'] : [];
    const marker = path.join(hooksFolder, 'env-planted-git-ran');
    for (const name of planted) await fs.writeFile(file(name), name === 'git.exe' ? 'not a program' : `@echo off\r\necho 1> "${marker}"\r\n`);
    const files = await run<EnvFileSummary[]>('env.file.list', {}, ws.id);
    const status = hasGit ? await host.invoke('git.status', { files: false }, as('ui')) : null;
    for (const name of planted) await fs.rm(file(name));

    const seen = files.map((f) => `${f.path} ${f.kind}${hasGit ? ` ${f.warning}` : ''}`);
    const expected = [['.env', 'main', 'tracked'], ['.env.example', 'example', 'null'], ['.env.local', 'local', 'null'], ['.env.staging', 'profile', 'unignored'], ['apps/web/.env', 'main', 'unignored']].map((e) => e.slice(0, hasGit ? 3 : 2).join(' '));
    check('env files: the list finds the files of the project with their kinds, skips node_modules, and flags the committed and the unignored one', seen.sort().join() === expected.sort().join(), seen);
    if (planted.length) {
      check(
        'env files: a git.exe, git.cmd or git.bat planted in the project folder is not what runs, for the env files or for the Git module',
        files.some((f) => f.git?.tracked) && status?.ok === true && Boolean((status.result as GitStatus).head) && !(await fs.stat(marker).catch(() => null)),
        { flags: files.map((f) => f.git), status: status?.ok || status?.error.message },
      );
    }

    // Reading: the user gets the values, an agent the masks.
    const mine = await run<EnvFileContent>('env.file.read', { path: '.env' }, ws.id);
    const value = (key: string) => mine.entries.find((e) => e.key === key)?.value;
    const agentRead = await rpc('tools/call', { name: 'env_file_read', arguments: { path: '.env' } });
    const agentText = agentRead.result?.content?.[0]?.text ?? '';
    check(
      'env files: the user reads the values; an agent gets every secret masked, in the entries and in the text',
      value('DB_PASSWORD') === 'p@ss word' && value('API_TOKEN') === 'tok_123' && value('MULTI') === 'line one\nline two' && agentRead.result?.isError !== true && agentText.includes(ENV_MASK) && agentText.includes('APP_NAME=smoke') && !hasSecret(agentText),
      agentText.slice(0, 200),
    );

    // One edit after the other, each keeping the text it replaced; the oldest backup is the file as it was.
    await run('env.file.set', { path: '.env', entries: [{ key: 'DB_PASSWORD', value: 'new pass' }, { key: 'ADDED', value: 'x y' }] }, ws.id);
    await run('env.file.unset', { path: '.env', keys: ['PORT'] }, ws.id);
    const diff = await run<EnvDiff>('env.file.diff', { path: '.env', against: '.env.example' }, ws.id);
    await run('env.file.sync', { path: '.env', from: '.env.example' }, ws.id);
    const edited = await read('.env');
    const backups = await run<EnvBackup[]>('env.backup.list', { path: '.env' }, ws.id);
    await run('env.backup.restore', { path: '.env', id: backups.at(-1)!.id }, ws.id);
    check(
      'env files: set, unset and adding the keys the example has change only their own lines, each keeps a backup naming its cause, and the oldest one brings the file back',
      edited === `${HEAD}DB_PASSWORD="new pass" # keep\n${REST}ADDED="x y"\n\n# Added from .env.example\nPORT=3000\nNEW_KEY=hello\n` &&
        diff.missing.join() === 'PORT,NEW_KEY' &&
        backups.map((b) => b.reason).join('|') === 'added PORT, NEW_KEY from .env.example|removed PORT|set DB_PASSWORD, ADDED' &&
        (await read('.env')) === original,
      { edited, missing: diff.missing, backups: backups.map((b) => b.reason) },
    );

    const switched = await run<{ backup: EnvBackup | null }>('env.profile.use', { path: '.env.staging' }, ws.id);
    const asStaging = await read('.env');
    const groups = await run<EnvProfileGroup[]>('env.profile.list', {}, ws.id);
    await run('env.backup.restore', { path: '.env', id: switched.backup!.id }, ws.id);
    check('env files: switching to a profile copies it over .env and marks it active, and the backup switches back', asStaging === 'APP_NAME=smoke-staging\n' && groups[0]?.profiles[0]?.active === true && (await read('.env')) === original, groups);

    // What is refused, for the user as well: a bad key, writing over a file, anything that is not an env file of the
    // project, and a folder link leading out of it (a repository can ship one).
    const outside = path.join(hooksFolder, 'env-outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, '.env'), 'AWS_SECRET=outside\n');
    await fs.symlink(outside, file('linked'), 'junction');
    try {
      const entries = [{ key: 'X', value: '1' }];
      const accepted: string[] = [];
      for (const [caller, id, input] of [
        ['ui', 'env.file.set', { path: '.env', entries: [{ key: 'bad key', value: '1' }] }],
        ['ui', 'env.file.create', { path: '.env' }],
        ['ui', 'env.file.read', { path: '../.env' }],
        ['ui', 'env.file.write', { path: 'package.json', text: '{}' }],
        ['ui', 'env.file.set', { path: '.quiver/.env', entries }],
        ['ui', 'env.file.read', { path: 'linked/.env' }],
        ['mcp', 'env.file.read', { path: 'linked/.env' }],
        ['ui', 'env.file.set', { path: 'linked/.env', entries }],
        ['ui', 'env.file.create', { path: 'linked/new.env' }],
      ] as const) {
        const out = await host.invoke(id, input, as(caller));
        if (out.ok || out.error.code !== 'INVALID_INPUT') accepted.push(`${caller} ${id} ${input.path}: ${out.ok ? 'accepted' : out.error.message}`);
      }
      check(
        'env files: a bad key, an existing file, a path outside the project or in .quiver, another kind of file and a link out of the project are refused, and nothing is written',
        accepted.length === 0 && (await fs.readFile(path.join(outside, '.env'), 'utf8')) === 'AWS_SECRET=outside\n' && (await fs.readdir(outside)).length === 1 && (await read('.env')) === original,
        accepted,
      );
    } finally {
      // The link itself, never what it leads to.
      await fs.unlink(file('linked'));
      await fs.rm(outside, { recursive: true, force: true });
    }

    // Quiver environments: an agent may bring a file into a new one, and never sees or overwrites a secret by it.
    type ImportOutcome = { environment: Environment; created: boolean };
    const imported = await run<ImportOutcome>('env.file.import', { path: '.env', name: 'from dotenv' }, ws.id);
    const environmentId = imported.environment.id;
    const secretKeys = imported.environment.variables.filter((v) => v.secret).map((v) => v.key).join();
    const committed = await read(`.quiver/environments/${environmentId}.json`);
    const agentNew = await host.invoke('env.file.import', { path: '.env', name: 'agent import' }, as('mcp'));
    check(
      'env files: import makes an environment with the secrets flagged, whose committed file holds none of them; an agent importing one gets it masked',
      imported.created && secretKeys === 'DB_PASSWORD,API_TOKEN,DATABASE_URL' && committed.includes('smoke') && !hasSecret(committed) && agentNew.ok && (agentNew.result as ImportOutcome).created && !hasSecret(JSON.stringify(agentNew.result)),
      { secretKeys, agentNew: agentNew.ok || agentNew.error.message },
    );
    const agentImports: string[] = [];
    for (const input of [{ name: 'agent plain', secrets: 'none' }, { name: 'agent replace', replace: true }, { environmentId }, { name: 'FROM DOTENV' }]) {
      const out = await host.invoke('env.file.import', { path: '.env.example', ...input }, as('mcp'));
      agentImports.push(out.ok ? 'ok' : out.error.code);
    }
    const kept = (await run<Environment>('api.environment.get', { id: environmentId }, ws.id)).variables.find((v) => v.key === 'DB_PASSWORD')?.value;
    check('env files: an agent import that stores plain text, replaces, or goes into an existing environment (by id or by name) needs mutations', agentImports.every((c) => c === 'MUTATION_BLOCKED') && kept === 'p@ss word', agentImports);

    await run('env.file.export', { environmentId, path: 'exported.env', includeSecrets: false }, ws.id);
    const without = await read('exported.env');
    await run('env.file.export', { environmentId, path: 'exported.env' }, ws.id);
    const exported = await read('exported.env');
    const deleted = await run<{ backup: EnvBackup | null }>('env.file.delete', { path: 'exported.env' }, ws.id);
    const gone = !(await fs.stat(file('exported.env')).catch(() => null));
    await run('env.backup.restore', { path: 'exported.env', id: deleted.backup!.id }, ws.id);
    check(
      'env files: an environment is exported with its secrets left out or filled in, and a deleted file comes back from its backup',
      without.includes('APP_NAME=smoke\n') && without.includes('DB_PASSWORD=\n') && !hasSecret(without) && SECRETS.every((s) => exported.includes(s)) && gone && (await read('exported.env')) === exported,
      without,
    );
    await fs.rm(file('exported.env'));

    const dotenv = { path: '.env' };
    const allowed: string[] = [];
    for (const [tool, args] of [
      ['env_file_read', { ...dotenv, reveal: true }],
      ['env_file_set', { ...dotenv, entries: [{ key: 'X', value: '1' }] }],
      ['env_file_write', { ...dotenv, text: '' }],
      ['env_file_unset', { ...dotenv, keys: ['APP_NAME'] }],
      ['env_file_create', { path: '.env.new' }],
      ['env_file_delete', dotenv],
      ['env_file_sync', { ...dotenv, from: '.env.example' }],
      ['env_file_export', { ...dotenv, environmentId }],
      ['env_profile_use', { path: '.env.staging' }],
      ['env_backup_restore', { ...dotenv, id: 'x' }],
      ['env_secrets_create', { name: 'X' }],
      ['env_secrets_update', { id: 'x', name: 'Y' }],
      ['env_secrets_delete', { id: 'x' }],
      ['env_secrets_set', { id: 'x', entries: [{ key: 'A', secretValue: '1' }] }],
      ['env_secrets_rename', { id: 'x', key: 'A', to: 'B' }],
      ['env_secrets_unset', { id: 'x', keys: ['A'] }],
      ['env_secrets_import', { name: 'X', secretText: 'A=1' }],
    ] as const) {
      const out = await rpc('tools/call', { name: tool, arguments: args });
      if (out.result?.isError !== true || !out.result.content?.[0]?.text.includes('MUTATION_BLOCKED')) allowed.push(tool);
    }
    check('mcp: every env tool that reveals a value or changes a file, a profile or a secret set is blocked by default', allowed.length === 0 && (await read('.env')) === original, allowed);

    const secrets = await envSecretsSection(t);

    return {
      ui: async (u) => {
        const { js, wait, see, shot } = u;
        const q = JSON.stringify;
        const click = (selector: string) => js(`(() => { const el = document.querySelector(${q(selector)}); el?.click(); return Boolean(el); })()`);
        const pane = `[...document.querySelectorAll('[data-tab-type="env.file"]')].find((el) => !el.classList.contains('hidden'))`;
        const view = (label: string) => js(`[...((${pane})?.querySelectorAll('[role=tab]') ?? [])].find((b) => b.textContent.startsWith(${q(label)}))?.click()`);
        const shows = (key: string, text: string) => see(`document.querySelector('[data-testid=env-entry][data-key="${key}"] [data-testid=env-value]')?.textContent.trim() === ${q(text)}`);

        // From the sidebar into the file: masked in both views, then revealed.
        await click('[data-testid=activity-item][data-drag-id=env]');
        const listed = await see(`!!document.querySelector('[data-testid=env-file][data-path=".env"]${hasGit ? '[data-warning=tracked]' : ''}')`);
        await click('[data-testid=env-file][data-path=".env"]');
        const maskedRow = (await shows('DB_PASSWORD', ENV_MASK)) && (await shows('APP_NAME', 'smoke'));
        await shot('22-env-keys-light');
        await view('Text');
        await see(`document.querySelector('[data-testid=env-text-masked] .cm-content')?.textContent.includes('DB_PASSWORD')`);
        const maskedPage = String(await js(`(${pane})?.innerText ?? ''`));
        await click('[data-testid=env-reveal]');
        const revealed = await see(`document.querySelector('[data-testid=env-text] .cm-content')?.textContent.includes('p@ss word')`);
        check(
          'ui: a committed .env is marked in the sidebar, and its secrets are masked in the Keys and Text views until revealed',
          listed && maskedRow && maskedPage.includes(`DB_PASSWORD="${ENV_MASK}" # keep`) && !hasSecret(maskedPage) && revealed,
          { listed, maskedRow, revealed, maskedPage: maskedPage.slice(0, 300) },
        );

        // The whole text saved, one value changed in its row, then a change made outside Quiver.
        await js(`(() => { document.querySelector('[data-testid=env-text] .cm-content')?.focus(); document.execCommand('selectAll'); document.execCommand('insertText', false, ${q(`${original}FROM_TEXT=1\n`)}); })()`);
        await see(`document.querySelector('[data-testid=env-save]')?.textContent.trim() === 'Save*'`);
        await click('[data-testid=env-save]');
        await see(`document.querySelector('[data-testid=env-save]')?.textContent.trim() === 'Save'`);
        const saved = await read('.env');
        await view('Keys');
        await shows('FROM_TEXT', '1');
        await click('[data-testid=env-entry][data-key="APP_NAME"] [data-testid=env-value]');
        await see(`!!document.querySelector('[data-testid=env-value-input]')`);
        await js(
          `(() => { const input = document.querySelector('[data-testid=env-value-input]'); if (!input) return; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'edited'); input.dispatchEvent(new Event('input', { bubbles: true })); })()`,
        );
        await wait(100);
        await click('[data-testid=env-value-save]');
        await shows('APP_NAME', 'edited');
        const changed = await read('.env');
        await fs.appendFile(file('.env'), 'FROM_DISK=1\n');
        const watched = await shows('FROM_DISK', '1');
        const wanted = `${original}FROM_TEXT=1\n`;
        check(
          'ui: the text is saved as a whole, a value edited in its row changes only that line, and a change made on disk shows by itself',
          saved === wanted && changed === wanted.replace('APP_NAME=smoke', 'APP_NAME=edited') && watched,
          { saved, changed, watched },
        );

        await view('Compare');
        const missing = await see(`document.querySelector('[data-testid=env-compare-select]')?.value === '.env.example' && [...document.querySelectorAll('[data-testid=env-compare-missing] li > span')].map((s) => s.textContent.trim()).join() === 'NEW_KEY'`);
        await shot('23-env-compare-light');
        await click('[data-testid=env-compare-missing] li button');
        const added = await see(`!document.querySelector('[data-testid=env-compare-missing] li')`);
        const synced = await read('.env');
        check('ui: Compare opens against the example, and Add copies the missing key over', missing && added && synced.endsWith('FROM_DISK=1\n\n# Added from .env.example\nNEW_KEY=hello\n'), { missing, tail: synced.slice(-80) });

        if (secrets) await secrets.ui?.(u);
      },
    };
  },
});
