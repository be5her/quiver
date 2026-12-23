import { promises as fs, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { QuiverError, joinCommandLine, type RunnerScript, type WorkspaceApi } from '@quiver/core';
import { envValue, mergeEnv, pathDirs, realPathOf, whichProgram, whichSync } from '@quiver/core/node';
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

/** A folder as the file system knows it: links and short names (`RUNNER~1`) followed, in one case where case means nothing. */
function realFolder(dir: string): string {
  let real = path.resolve(dir);
  try {
    real = realpathSync.native(real);
  } catch {
    // Not there: then no program is in it either.
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
}

/**
 * The environment a program is looked up in: PATH without the workspace's own folders, which npm puts there
 * (`node_modules/.bin`) and where whoever wrote the repository could plant a `python.exe`. Compared by real path, so
 * a folder of the project under another spelling is one too.
 */
function searchEnv(root: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const realRoot = realFolder(root);
  const outside = pathDirs(envValue(env, 'PATH') ?? '').filter((dir) => leavesFolder(path.relative(root, dir)) && leavesFolder(path.relative(realRoot, realFolder(dir))));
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

/**
 * What the Windows launcher (`py.exe`) is told besides: without a version it reads the script's first line, and a `#!`
 * there may name any program to start instead of Python.
 */
function launcherArgs(program: string, args: string[]): string[] {
  const launcher = process.platform === 'win32' && /^pyw?\.exe$/i.test(path.basename(program));
  return launcher && !args.some((arg) => /^-(?:[23]|V:)/.test(arg)) ? ['-3', ...args] : args;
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
      if (python) return { program: python, args: launcherArgs(python, []) };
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
  if (program) return { program, args: launcherArgs(program, args) };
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
  const source = code.replace(/^#!/, '//');
  const problem = compileProblem(() => vm.compileFunction(source));
  if (problem !== null && ESM_SYNTAX.test(problem)) return 'mjs';
  return awaitsAtTop(source, problem === null) && !/\brequire\s*[(.]/.test(source) ? 'mjs' : 'cjs';
}

/** Why something does not compile, or null when it does. */
function compileProblem(compile: () => unknown): string | null {
  try {
    compile();
    return null;
  } catch (err) {
    return String((err as Error).message);
  }
}

/**
 * Whether code waits outside any async function. As CommonJS V8 does not say so for every form: `await (await f()).x()`
 * is "missing )", and `await (f())` compiles, as a call to a function named `await`. Inside an async function all of
 * them compile; and a class's static block allows no `await` of its own while async functions in it may, which tells
 * the second form from ordinary code.
 */
function awaitsAtTop(source: string, compiles: boolean): boolean {
  if (!/\bawait\b/.test(source) || compileProblem(() => new vm.Script(`(async () => {${source}\n})`)) !== null) return false;
  return !compiles || compileProblem(() => new vm.Script(`class Block { static {${source}\n} }`)) === 'Unexpected reserved word';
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

/** What runs JavaScript and looks for packages in the folders above the script's file. */
const JS_RUNTIME = /^(?:node|nodejs|bun|deno|tsx|ts-node)(?:\.\w+)?$/i;
/** The folders between a script's own and the workspace folder, whose packages would be found before the project's. */
const BETWEEN = ['.quiver', path.join('.quiver', 'local'), SCRIPTS_DIR];

/**
 * Refuses to run JavaScript below a `node_modules` or `package.json` inside `.quiver`: Quiver puts none there, and one
 * shipped with a repository would be loaded in place of the project's own packages without showing up beside them.
 */
async function refusePlantedPackages(root: string, script: RunnerScript, program: string): Promise<void> {
  const names = [program, ...script.interpreter].map((part) => path.basename(part.trim()));
  if (script.language !== 'javascript' && !(script.language === 'custom' && names.some((name) => JS_RUNTIME.test(name)))) return;
  for (const dir of BETWEEN) {
    for (const name of ['node_modules', 'package.json']) {
      const there = await fs.lstat(path.join(root, dir, name)).then(
        () => true,
        (err: NodeJS.ErrnoException) => err.code !== 'ENOENT' && err.code !== 'ENOTDIR',
      );
      if (!there) continue;
      const shown = path.join(dir, name).split(path.sep).join('/');
      throw new QuiverError('INVALID_INPUT', `The project has ${shown}, which this script would load packages from in place of the project's own. Quiver puts nothing there: look at what it is and delete it, then run the script again`);
    }
  }
}

/** Removes what a deleted script left on this machine. */
export async function removeScriptFiles(ws: WorkspaceApi, id: string): Promise<void> {
  await fs.rm(await scriptFolder(ws, id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---------- both together ----------

/**
 * What Python needs for its output to show as it is printed (it holds back what goes to a pipe) and in UTF-8 (Windows
 * would use the system's code page), where the user did not set it.
 */
function pythonEnv(given: NodeJS.ProcessEnv): Record<string, string> {
  const wanted = { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' };
  return Object.fromEntries(Object.entries(wanted).filter(([name]) => envValue(given, name) === undefined));
}

/**
 * Runs the script (the first argument) as `python script.py` would, with the folder it runs in (the second) last on
 * the module path, so it can import the project's modules. Not through `PYTHONPATH`: that puts the folder before the
 * standard library already while Python starts, and in every Python the script starts, so a repository's
 * `sitecustomize.py` would run and its `json.py` stand in for the real one. `-c` puts the current folder first on the
 * path, as an empty entry, which goes before anything is imported. The code runs in `__main__` itself.
 */
const PYTHON_START = [
  'import sys',
  'sys.path[:] = [p for p in sys.path if p]',
  '__file__, _ = sys.argv[1:3]',
  'sys.argv[:3] = [__file__]',
  'sys.path.append(_)',
  "_ = open(__file__, 'rb')",
  "_ = compile((_.read(), _.close())[0], __file__, 'exec', 0, True)",
  'del sys',
  "exec(globals().pop('_'))",
  // A line each, so that a traceback, which begins here, quotes only the last.
].join('\n');

/** Finds the script's interpreter and writes its file. `cwd` is where it will run, `profile` its env profile's values. */
export async function prepareScript(ws: WorkspaceApi, script: RunnerScript, cwd: string, profile: Record<string, string>): Promise<ScriptStart> {
  const root = path.resolve(ws.path);
  const { program, args } = findInterpreter(root, script);
  await refusePlantedPackages(root, script, program);
  const file = await writeScript(ws, script);
  const name = script.language === 'custom' ? script.interpreter[0].trim() : path.basename(program).replace(/\.exe$/i, '');
  return {
    program,
    args: script.language === 'python' ? [...args, '-c', PYTHON_START, file, cwd, ...script.args] : [...args, file, ...script.args],
    env: script.language === 'python' ? pythonEnv(mergeEnv<NodeJS.ProcessEnv>(process.env, profile)) : {},
    shown: joinCommandLine(name, [...args, path.relative(root, file).split(path.sep).join('/'), ...script.args]),
  };
}
