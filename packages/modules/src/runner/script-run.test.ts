import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RunnerScriptSchema, type WorkspaceApi } from '@quiver/core';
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

  it('finds an interpreter on PATH by its full path, never one in the workspace folder', () => {
    program(planted, exe('quiver-lang'));
    expect(() => findInterpreter(root, custom('quiver-lang'), env(planted, '.'))).toThrow(/was not found on PATH/);
    const real = program(bin, exe('quiver-lang'));
    expect(findInterpreter(root, custom('quiver-lang', '-x', 'a b'), env(planted, bin))).toEqual({ program: real, args: ['-x', 'a b'] });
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
});
