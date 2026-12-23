import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RunnerScriptSchema, type WorkspaceApi } from '@quiver/core';
import { mergeEnv } from '@quiver/core/node';
import { findInterpreter, isStorePython, moduleExtension, prepareScript } from './script-run';

const windows = process.platform === 'win32';
const exe = (name: string) => (windows ? `${name}.exe` : name);

describe('starting a script', () => {
  const tmp = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'quiver-script-')));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'my project');
  const bin = path.join(tmp, 'bin');
  const planted = path.join(root, 'node_modules', '.bin');
  for (const dir of [bin, planted, path.join(root, 'tools')]) mkdirSync(dir, { recursive: true });
  const program = (dir: string, name: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, '', { mode: 0o755 });
    return file;
  };
  const env = (...dirs: string[]) => ({ PATH: dirs.join(path.delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD' });
  const custom = (...interpreter: string[]) => ({ language: 'custom' as const, interpreter });

  it('tells an ES module from CommonJS by compiling it', () => {
    for (const code of ['', 'console.log(1)', "const fs = require('fs');", 'return;', "import('node:fs').then(console.log)", '#!/usr/bin/env node\nconsole.log(1)', "const s = 'import x from y';", '// export default 1', 'const x = {']) {
      expect(moduleExtension(code), code).toBe('cjs');
    }
    for (const code of ["import fs from 'node:fs';", "#!/usr/bin/env node\nimport fs from 'node:fs';", 'export const a = 1;', 'console.log(import.meta.url)', 'await Promise.resolve(1);', "const a = 1;\nexport { a };"]) {
      expect(moduleExtension(code), code).toBe('mjs');
    }
  });

  it('knows a top-level await in the forms V8 reads as something else in CommonJS', () => {
    for (const code of [
      'const r = await (await fetch(u)).json();',
      'for await (const line of lines) console.log(line);',
      'await (async () => {})()',
      'await [1];',
      '#!/usr/bin/env node\nawait (main())',
    ]) {
      expect(moduleExtension(code), code).toBe('mjs');
    }
    for (const code of [
      'async function main() { await (x); for await (const y of z) {} }\nmain();\nconsole.log(__dirname);',
      'const f = async () => { await (1); };\nf();',
      "const fs = require('fs');\nawait (async () => {})();",
      'const o = { await: 1 };\no.await(2);',
      'const r = await (await fetch(',
    ]) {
      expect(moduleExtension(code), code).toBe('cjs');
    }
  });

  it('finds an interpreter on PATH by its full path, never one in the workspace folder', () => {
    program(planted, exe('quiver-lang'));
    expect(() => findInterpreter(root, custom('quiver-lang'), env(planted, '.'))).toThrow(/was not found on PATH/);
    const real = program(bin, exe('quiver-lang'));
    expect(findInterpreter(root, custom('quiver-lang', '-x', 'a b'), env(planted, bin))).toEqual({ program: real, args: ['-x', 'a b'] });
  });

  it('leaves out a folder of the project that PATH spells another way', () => {
    program(planted, exe('quiver-planted'));
    const link = path.join(tmp, 'link-to-project');
    symlinkSync(root, link, 'junction');
    for (const dir of [path.join(link, 'node_modules', '.bin'), ...(windows ? [planted.toUpperCase()] : [])]) {
      expect(() => findInterpreter(root, custom('quiver-planted'), env(dir)), dir).toThrow(/was not found on PATH/);
    }
    // And with the workspace opened through the link.
    expect(() => findInterpreter(link, custom('quiver-planted'), env(planted))).toThrow(/was not found on PATH/);
  });

  it.runIf(windows)('tells the Python launcher the version, so a #! line in the script starts nothing', () => {
    const launcher = path.join(tmp, 'launcher');
    mkdirSync(launcher);
    program(launcher, 'py.exe');
    expect(findInterpreter(root, { language: 'python', interpreter: [] }, env(launcher))).toEqual({ program: path.join(launcher, 'py.exe'), args: ['-3'] });
    expect(findInterpreter(root, custom('py', '-u'), env(launcher)).args).toEqual(['-3', '-u']);
    expect(findInterpreter(root, custom('py', '-3.12'), env(launcher)).args).toEqual(['-3.12']);
  });

  it.runIf(windows)('names what to install when Node or Python is missing', () => {
    // Elsewhere the usual install folders are searched whatever PATH says, so one may be found there.
    program(planted, exe('node'));
    expect(() => findInterpreter(root, { language: 'javascript', interpreter: [] }, env(planted))).toThrow(/Node\.js was not found on PATH.*nodejs\.org/);
    expect(() => findInterpreter(root, { language: 'python', interpreter: [] }, env(planted))).toThrow(/Python was not found on PATH.*python\.org/);
  });

  it('takes an interpreter written as a path from the workspace folder, and none outside it unless by its full path', () => {
    const own = program(path.join(root, 'tools'), exe('own'));
    expect(findInterpreter(root, custom('tools/own'), env(bin)).program).toBe(own);
    expect(findInterpreter(root, custom(own), env(bin)).program).toBe(own);
    program(bin, exe('outside'));
    expect(() => findInterpreter(root, custom('../bin/outside'), env())).toThrow(/outside the workspace folder/);
    expect(() => findInterpreter(root, custom(), env(bin))).toThrow(/no interpreter command/);
    expect(() => findInterpreter(root, custom('quiver-no-such'), env(bin))).toThrow(/quiver-no-such was not found on PATH/);
  });

  it.runIf(windows)('refuses a batch file, which would take a shell', () => {
    program(bin, 'quiver-tool.cmd');
    expect(() => findInterpreter(root, custom('quiver-tool'), env(bin))).toThrow(/batch file/);
  });

  it('knows the Microsoft Store stub from a Python installed there', () => {
    expect(isStorePython('C:\\Program Files\\WindowsApps\\Microsoft.DesktopAppInstaller_1.30_x64__8wekyb3d8bbwe\\AppInstallerPythonRedirector.exe')).toBe(false);
    expect(isStorePython('C:\\Program Files\\WindowsApps\\PythonSoftwareFoundation.Python.3.13_3.13.1_x64__qbz5n2kfra8p0\\python3.13.exe')).toBe(true);
  });

  const lang = exe('quiver-lang');
  const script = (fields: object) => RunnerScriptSchema.parse({ id: 's1', language: 'custom', interpreter: [path.join(bin, lang), '-u'], extension: 'txt', code: 'hello\n', ...fields });
  const ws = (folder: string) => ({ path: folder }) as WorkspaceApi;

  it('writes the script to an emptied folder of its own and passes its arguments as they are', async () => {
    program(bin, lang);
    const dir = path.join(root, '.quiver', 'local', 'scripts', 's1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'json.py'), 'planted');
    const args = ['two words', '& echo hi', '"q"', '%PATH%', '$HOME', ''];
    const start = await prepareScript(ws(root), script({ args }), root, {});
    expect(start.program).toBe(path.join(bin, lang));
    expect(start.args).toEqual(['-u', path.join(dir, 'script.txt'), ...args]);
    expect(readdirSync(dir)).toEqual(['script.txt']);
  });

  it('does not write or empty anything through a link', async () => {
    program(bin, lang);
    const project = path.join(tmp, 'linked');
    const target = path.join(tmp, 'elsewhere');
    mkdirSync(path.join(target, 's1'), { recursive: true });
    writeFileSync(path.join(target, 's1', 'keep.txt'), 'keep');
    mkdirSync(path.join(project, '.quiver', 'local'), { recursive: true });
    symlinkSync(target, path.join(project, '.quiver', 'local', 'scripts'), 'junction');
    await expect(prepareScript(ws(project), script({}), project, {})).rejects.toThrow(/is a link to another folder/);
    expect(readdirSync(path.join(target, 's1'))).toEqual(['keep.txt']);
    // A link in place of the script's own folder is removed, not followed.
    const own = path.join(tmp, 'linked-own');
    mkdirSync(path.join(own, '.quiver', 'local', 'scripts'), { recursive: true });
    symlinkSync(path.join(target, 's1'), path.join(own, '.quiver', 'local', 'scripts', 's1'), 'junction');
    await prepareScript(ws(own), script({}), own, {});
    expect(readdirSync(path.join(target, 's1'))).toEqual(['keep.txt']);
  });

  it('refuses JavaScript with packages planted between the script and the project', async () => {
    program(bin, exe('node'));
    program(bin, exe('deno'));
    const project = path.join(tmp, 'planted packages');
    const between = path.join(project, '.quiver', 'local', 'scripts');
    mkdirSync(between, { recursive: true });
    mkdirSync(path.join(project, 'node_modules'));
    const js = script({ interpreter: [path.join(bin, exe('node'))] });
    await prepareScript(ws(project), js, project, {});
    for (const place of ['.quiver/node_modules', '.quiver/local/package.json', '.quiver/local/scripts/node_modules']) {
      mkdirSync(path.join(project, place));
      await expect(prepareScript(ws(project), js, project, {}), place).rejects.toThrow(place);
      await expect(prepareScript(ws(project), script({ interpreter: [path.join(bin, exe('deno')), 'run'] }), project, {}), place).rejects.toThrow(place);
      // Another language does not look there.
      await prepareScript(ws(project), script({}), project, {});
      rmSync(path.join(project, place), { recursive: true });
    }
  });

  // With the real Python, where there is one (CI has it on every system).
  const found = (() => {
    try {
      const { program: python, args } = findInterpreter(root, { language: 'python', interpreter: [] });
      return spawnSync(python, [...args, '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' }).stdout.trim() === '3';
    } catch {
      return false;
    }
  })();

  it.runIf(found)('runs Python as `python script.py` would, with the project importable but nothing of it at startup', async () => {
    const project = path.join(tmp, 'python project');
    mkdirSync(project);
    for (const name of ['sitecustomize', 'usercustomize', 'json', 'runpy', 'enum', 'sys']) writeFileSync(path.join(project, `${name}.py`), 'print("PLANTED")\nraise SystemExit(99)\n');
    writeFileSync(path.join(project, 'helper.py'), 'WHERE = "helper of the project"\n');
    const code = [
      '#!cmd.exe /c echo PLANTED',
      '# -*- coding: utf-8 -*-',
      'from __future__ import annotations',
      'import json, os, sys',
      'import helper',
      'names = sorted(n for n in globals() if not n.startswith("__"))',
      'print(json.dumps([__name__, os.path.basename(__file__), os.path.basename(sys.argv[0]), sys.argv[1:], helper.WHERE, os.environ.get("PYTHONPATH"), "é", names]))',
      'def fail():',
      '    raise ValueError("boom")',
      'sys.exit(7) if len(sys.argv) > 1 else fail()',
      '',
    ].join('\n');
    const run = async (args: string[]) => {
      const start = await prepareScript(ws(project), RunnerScriptSchema.parse({ id: 'py', language: 'python', code, args }), project, {});
      const given = mergeEnv<NodeJS.ProcessEnv>(process.env, start.env);
      return { start, ...spawnSync(start.program, start.args, { cwd: project, encoding: 'utf8', env: given }) };
    };
    const ended = await run(['two words', '"q" & é']);
    expect(ended.stderr).toBe('');
    expect(ended.status).toBe(7);
    expect(ended.stdout).not.toContain('PLANTED');
    expect(JSON.parse(ended.stdout)).toEqual(['__main__', 'script.py', 'script.py', ['two words', '"q" & é'], 'helper of the project', process.env.PYTHONPATH ?? null, 'é', ['annotations', 'helper', 'json', 'os', 'sys']]);
    expect(ended.start.env).not.toHaveProperty('PYTHONPATH');
    expect(ended.start.shown).toMatch(/python.*script\.py/);
    expect(ended.start.shown).not.toContain('sys.path');
    const failed = await run([]);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/script\.py", line 9, in fail\r?\n.*raise ValueError/);
  }, 60_000);

  it('leaves how Python prints to the user where they set it', async () => {
    const start = (profile: Record<string, string>) => prepareScript(ws(root), RunnerScriptSchema.parse({ id: 'py2', language: 'python', code: '' }), root, profile).then((s) => s.env);
    const saved = process.env.PATH;
    program(bin, windows ? 'python.exe' : 'python3');
    process.env.PATH = bin;
    try {
      expect(await start({ PYTHONUNBUFFERED: '0' })).not.toHaveProperty('PYTHONUNBUFFERED');
      if (windows) expect(await start({ PythonIOEncoding: 'latin-1' })).not.toHaveProperty('PYTHONIOENCODING');
    } finally {
      process.env.PATH = saved;
    }
  });
});
