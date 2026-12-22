import { promises as fs, readlinkSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { QuiverError, joinCommandLine, type RunnerScript, type WorkspaceApi } from '@quiver/core';
import { pathDirs, realPathOf, whichProgram, whichSync } from '@quiver/core/node';
import { leavesFolder } from './paths';

// What starting a script takes: its interpreter found, its code written to a file of its own, and the argument list
// both go into. The supervisor starts that list without a shell, so nothing in it is ever read as a command line.

/** Where the scripts' files are written, one folder each, relative to the workspace folder. */
const SCRIPTS_DIR = path.join('.quiver', 'local', 'scripts');

export interface ScriptStart {
  program: string;
  args: string[];
  /** Added to the environment. */
  env: Record<string, string>;
  /** The command as the output's first line shows it; nothing runs it. */
  shown: string;
}

// ---------- the interpreter ----------

/**
 * The environment a program is looked up in: PATH without the workspace's own folders, which npm puts there
 * (`node_modules/.bin`) and where whoever wrote the repository could plant a `python.exe`.
 */
function searchEnv(root: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const outside = pathDirs(env.PATH ?? env.Path ?? '').filter((dir) => leavesFolder(path.relative(root, dir)));
  return { ...env, PATH: outside.map((dir) => (dir.includes(path.delimiter) ? `"${dir}"` : dir)).join(path.delimiter) };
}

/**
 * Windows: a Python installed from the Microsoft Store, which is on PATH only as an app execution alias that `stat`
 * cannot open. Without one installed Windows has the same names there, pointing at a stub that only offers the Store.
 */
function storePython(name: string, env: NodeJS.ProcessEnv): string | null {
  if (process.platform !== 'win32') return null;
  for (const dir of pathDirs(env.PATH ?? '')) {
    const file = path.join(dir, `${name}.exe`);
    try {
      if (isStorePython(readlinkSync(file))) return file;
    } catch {
      // Not there, or not a link.
    }
  }
  return null;
}

/** Whether an app execution alias of a `python` name leads to a Python, not to the stub that opens the Store. */
export function isStorePython(target: string): boolean {
  return /\\WindowsApps\\/i.test(target) && !/\\AppInstallerPythonRedirector\.exe$/i.test(target);
}

const PYTHON_NAMES = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];

/** The program a script runs with, by its full path, and the arguments it takes before the script's file. */
export function findInterpreter(root: string, script: Pick<RunnerScript, 'language' | 'interpreter'>, env: NodeJS.ProcessEnv = process.env): { program: string; args: string[] } {
  const search = searchEnv(root, env);
  if (script.language === 'javascript') {
    const node = whichProgram('node', search);
    if (!node) throw new QuiverError('NOT_FOUND', 'Node.js was not found on PATH. Install it from https://nodejs.org, then restart Quiver');
    return { program: node, args: [] };
  }
  if (script.language === 'python') {
    for (const name of PYTHON_NAMES) {
      const python = whichProgram(name, search) ?? storePython(name, search);
      if (python) return { program: python, args: [] };
    }
    throw new QuiverError('NOT_FOUND', `Python was not found on PATH (looked for ${PYTHON_NAMES.join(', ')}). Install Python 3 from https://www.python.org/downloads/, then restart Quiver`);
  }
  const [name = '', ...args] = script.interpreter;
  if (!name.trim()) throw new QuiverError('INVALID_INPUT', 'This script has no interpreter command: give the program that runs it, such as bash or deno run');
  // A name alone is looked for on PATH. One with a folder in it was written out on purpose, so it may be the
  // project's own (`.venv/bin/python`): it is taken from the workspace folder, never from the current one.
  const named = /[\\/]/.test(name);
  const place = named ? path.resolve(root, name) : name;
  if (named && !path.isAbsolute(name) && leavesFolder(path.relative(root, place))) throw new QuiverError('INVALID_INPUT', `The interpreter ${name} is outside the workspace folder; give its full path`);
  const program = whichProgram(place, search);
  if (program) return { program, args };
  const batch = whichSync(place, search);
  if (batch && /\.(?:cmd|bat)$/i.test(batch)) throw new QuiverError('NOT_SUPPORTED', `${name} is ${batch}, a batch file, which Windows only runs through a shell. Give the program it starts instead, such as node with the tool's own file`);
  throw new QuiverError('NOT_FOUND', `The interpreter ${name} was not found${named ? '' : ' on PATH'}. Install it, or give its full path; after installing, restart Quiver`);
}

// ---------- the file ----------

/** V8's complaints about a CommonJS file that is really an ES module, the ones Node itself goes by. */
const ESM_SYNTAX = /Cannot use import statement outside a module|Unexpected token 'export'|Cannot use 'import\.meta' outside a module|await is only valid in async function/;

/**
 * Whether JavaScript is CommonJS (`require`) or an ES module (`import`, `export`, top-level `await`), judged by
 * compiling it, which runs nothing. The file's extension then says so, whatever the project's package.json does.
 * Code that is neither stays CommonJS, for node to report its syntax error.
 */
export function moduleExtension(code: string): 'cjs' | 'mjs' {
  try {
    vm.compileFunction(code.replace(/^#!/, '//'));
    return 'cjs';
  } catch (err) {
    return ESM_SYNTAX.test(String((err as Error).message)) ? 'mjs' : 'cjs';
  }
}

function fileName(script: RunnerScript): string {
  if (script.language === 'python') return 'script.py';
  if (script.language === 'javascript') return `script.${moduleExtension(script.code)}`;
  return script.extension ? `script.${script.extension}` : 'script';
}

/**
 * The script's own folder, once `.quiver/local/scripts` is known to be really there: a repository can ship
 * `.quiver/local`, and a link in it would have the file written, or a folder emptied, wherever it points.
 */
async function scriptFolder(ws: WorkspaceApi, id: string): Promise<string> {
  const root = path.resolve(ws.path);
  const [realRoot, real] = await Promise.all([realPathOf(root), realPathOf(path.join(root, SCRIPTS_DIR))]);
  if (path.relative(path.join(realRoot, SCRIPTS_DIR), real) !== '') throw new QuiverError('INVALID_INPUT', `${SCRIPTS_DIR} is a link to another folder (${real}); Quiver does not write scripts through one`);
  return path.join(root, SCRIPTS_DIR, id);
}

/**
 * Writes the script to `.quiver/local/scripts/<id>/`, emptied first: Python looks for modules beside the script, so
 * a `json.py` shipped with the repository there would be imported in place of its own.
 */
async function writeScript(ws: WorkspaceApi, script: RunnerScript): Promise<string> {
  const dir = await scriptFolder(ws, script.id);
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, fileName(script));
  await fs.writeFile(file, script.code, { encoding: 'utf8', flag: 'wx' });
  return file;
}

/** Removes what a deleted script left on this machine. */
export async function removeScriptFiles(ws: WorkspaceApi, id: string): Promise<void> {
  await fs.rm(await scriptFolder(ws, id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---------- both together ----------

/**
 * What Python needs for its output to show as it is printed (it holds back what goes to a pipe) and in UTF-8 (Windows
 * would use the system's code page), unless the user set it otherwise; and the working folder on its module path, as
 * `python x.py` in that folder would have it, since the file itself is elsewhere.
 */
function pythonEnv(cwd: string, given: NodeJS.ProcessEnv): Record<string, string> {
  return {
    PYTHONUNBUFFERED: given.PYTHONUNBUFFERED ?? '1',
    PYTHONIOENCODING: given.PYTHONIOENCODING ?? 'utf-8',
    PYTHONPATH: [cwd, given.PYTHONPATH].filter(Boolean).join(path.delimiter),
  };
}

/** Finds the script's interpreter and writes its file. `cwd` is where it will run, `profile` its env profile's values. */
export async function prepareScript(ws: WorkspaceApi, script: RunnerScript, cwd: string, profile: Record<string, string>): Promise<ScriptStart> {
  const root = path.resolve(ws.path);
  const { program, args } = findInterpreter(root, script);
  const file = await writeScript(ws, script);
  const name = script.language === 'custom' ? script.interpreter[0].trim() : path.basename(program).replace(/\.exe$/i, '');
  return {
    program,
    args: [...args, file, ...script.args],
    env: script.language === 'python' ? pythonEnv(cwd, { ...process.env, ...profile }) : {},
    shown: joinCommandLine(name, [...args, path.relative(root, file).split(path.sep).join('/'), ...script.args]),
  };
}
