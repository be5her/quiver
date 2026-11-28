// What Quiver does about a repository's own git configuration: the settings every git call it makes overrides, and
// the repository-local settings that would make git run a command, which wait for the user to trust the repository on
// this machine. Pure: the git module runs git and hands the output here.

/**
 * Settings for every git call Quiver makes, on top of the user's: no colour and paths unquoted (the parsers rely on
 * it), and nothing that runs a program or a background job the call did not ask for. `core.fsmonitor` is a command
 * line in a repository's config, `log.showSignature` runs `gpg.program` on every log, a pager would wait on a terminal,
 * automatic gc and maintenance start processes that outlive the call, `ext::` remotes run a command as the transport,
 * and `safe.bareRepository=explicit` stops git from taking a bare repository it finds inside the working tree (a
 * committed folder holding a crafted `config`) for the repository.
 */
export const GIT_HARDENING: readonly (readonly [string, string])[] = [
  ['color.ui', 'false'],
  ['core.quotepath', 'false'],
  ['core.fsmonitor', 'false'],
  ['safe.bareRepository', 'explicit'],
  ['log.showSignature', 'false'],
  ['core.pager', 'cat'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['protocol.ext.allow', 'never'],
];

/** `GIT_HARDENING` as git's leading arguments: `-c key=value` each. */
export const GIT_BASE_ARGS: readonly string[] = GIT_HARDENING.flatMap(([key, value]) => ['-c', `${key}=${value}`]);

/** The part of the hardening that matters to the git another program starts for itself (gh's `pr checkout`). */
export const GH_GIT_HARDENING: readonly (readonly [string, string])[] = [
  ['core.fsmonitor', 'false'],
  ['safe.bareRepository', 'explicit'],
  ['protocol.ext.allow', 'never'],
];

/**
 * Environment that sets git settings for one process and the gits it starts (GIT_CONFIG_COUNT, git 2.31 and later),
 * after the pairs `env` already carries, so a caller's own pairs and these compose instead of replacing each other.
 */
export function gitConfigEnv(pairs: readonly (readonly [string, string])[], env: Record<string, string | undefined> = {}): Record<string, string> {
  const given = Number(env.GIT_CONFIG_COUNT);
  const n = Number.isInteger(given) && given > 0 ? given : 0;
  const out: Record<string, string> = { GIT_CONFIG_COUNT: String(n + pairs.length) };
  pairs.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = key;
    out[`GIT_CONFIG_VALUE_${n + i}`] = value;
  });
  return out;
}

// ---------- the trust gate ----------

/** One setting of `git config --list --show-scope --show-origin -z`. */
export interface GitConfigRecord {
  scope: string;
  /** Where it came from, as git prints it: `file:.git/config`, `file:C:/x/inc.cfg`, `command line:`. */
  origin: string;
  /** As git prints it: section and name lower case, a subsection as written (`filter.Evil.clean`). */
  key: string;
  /** Null for a key written without `=` (an implicit true). */
  value: string | null;
}

/** A repository-local setting that makes git run a command (or reach where it should not), as the trust gate lists it. */
export interface GitConfigCommandEntry {
  key: string;
  value: string;
  scope: 'local' | 'worktree';
  /** The file it was read from (git's origin without `file:`). */
  origin: string;
  /** The submodule's path in the repository, for a setting of an initialised submodule. */
  submodule?: string;
}

const ORIGIN_KIND = /^(?:file|command line|blob|standard input|submodule-blob):/;

/**
 * The NUL-separated fields of a `-z` listing, `width` per setting. Throws on anything else (a listing cut short, a
 * field out of place): the trust gate refuses rather than read part of a listing.
 */
function listingFields(stdout: string, width: number): string[][] {
  if (!stdout) return [];
  if (!stdout.endsWith('\0')) throw new Error('the git config listing does not end where a setting does');
  const parts = stdout.slice(0, -1).split('\0');
  if (parts.length % width !== 0) throw new Error('the git config listing has a setting cut short');
  const out: string[][] = [];
  for (let i = 0; i < parts.length; i += width) out.push(parts.slice(i, i + width));
  return out;
}

function configRecord(scope: string, origin: string, item: string): GitConfigRecord {
  const nl = item.indexOf('\n');
  const key = nl < 0 ? item : item.slice(0, nl);
  if (!/^[a-z]/i.test(scope) || !ORIGIN_KIND.test(origin) || !/^[^.\s]+\..+$/s.test(key)) throw new Error(`unexpected git config listing entry (${scope} ${origin} ${key})`);
  return { scope, origin, key, value: nl < 0 ? null : item.slice(nl + 1) };
}

/** Parse `git config --list --show-scope --show-origin -z`: `scope NUL origin NUL key [LF value] NUL`, repeated. Throws on malformed output. */
export function parseGitConfigList(stdout: string): GitConfigRecord[] {
  return listingFields(stdout, 3).map(([scope, origin, item]) => configRecord(scope, origin, item));
}

/**
 * Parse `git config --local|--worktree --list --show-origin -z` (git before 2.26 has no `--show-scope`): `origin NUL
 * key [LF value] NUL`, every setting taken as of `scope`, the one the listing was asked for. Throws on malformed output.
 */
export function parseGitConfigListAs(stdout: string, scope: 'local' | 'worktree'): GitConfigRecord[] {
  return listingFields(stdout, 2).map(([origin, item]) => configRecord(scope, origin, item));
}

/**
 * Whether git's listing failed because the option is unknown to it (`--show-scope` needs git 2.26): git's own
 * `error: unknown option` at the start of a line, so a file name in some other message cannot pass for it.
 */
export function isUnknownOptionFailure(stderr: string, option: string): boolean {
  return new RegExp(`^error: unknown option [\`'"]?${option.replace(/[^a-z-]/gi, '')}[\`'"]?$`, 'm').test(stderr.replace(/\r/g, ''));
}

/**
 * Whether git stopped because the folder is in no repository: git's own `fatal: not a git repository (or any of the
 * parent directories): .git` or `fatal: not a git repository: <path>`, as the first line it printed.
 */
export function isNotARepositoryFailure(stderr: string): boolean {
  return /^fatal: not a git repository(?::| \()/.test(stderr.replace(/\r/g, '').split('\n', 1)[0]);
}

/** True for a value git reads as a boolean true (a key with no `=`, `true`, `yes`, `on`, a non-zero number). */
export function isGitTrue(value: string | null): boolean {
  if (value === null) return true;
  const v = value.trim().toLowerCase();
  if (v === 'true' || v === 'yes' || v === 'on') return true;
  return /^-?\d+$/.test(v) && Number(v) !== 0;
}

const BOOLEAN_WORDS = new Set(['', 'true', 'false', 'yes', 'no', 'on', 'off', '1', '0']);

/** `<transport>::<address>`: git runs `git-remote-<transport>`, e.g. `ext::` which runs a command line. */
const REMOTE_HELPER_URL = /^[A-Za-z0-9][A-Za-z0-9+.-]*::/;

/**
 * Whether a setting makes git run a command (or read a file or folder) that the repository chose. `key` is as git
 * prints it; it is matched without case, as git does for section and name.
 */
export function isCommandConfigKey(key: string, value: string | null): boolean {
  const k = key.toLowerCase();
  const parts = k.split('.');
  const section = parts[0];
  const name = parts[parts.length - 1];
  const sub = parts.length > 2;
  // The subsection as written (it may hold dots: `url.ext::sh -c a.b.insteadof`).
  const subsection = sub ? key.slice(section.length + 1, key.length - name.length - 1) : '';
  switch (section) {
    case 'core':
      if (sub) return false;
      // A boolean turns git's own fsmonitor daemon on or off; anything else is a hook command.
      if (name === 'fsmonitor') return !BOOLEAN_WORDS.has((value ?? '').trim().toLowerCase());
      return ['hookspath', 'sshcommand', 'askpass', 'worktree', 'gitproxy', 'alternaterefscommand'].includes(name);
    case 'url':
      // A rewrite to a remote-helper URL (`ext::<command line>`) runs the helper for every remote it rewrites.
      return sub && (name === 'insteadof' || name === 'pushinsteadof') && REMOTE_HELPER_URL.test(subsection);
    case 'submodule':
      // `update = !<command>` runs that command on `git submodule update`.
      return sub && name === 'update' && (value ?? '').trimStart().startsWith('!');
    case 'filter':
      return sub && (name === 'clean' || name === 'smudge' || name === 'process');
    case 'diff':
      return sub ? name === 'command' || name === 'textconv' : name === 'external';
    case 'merge':
      return sub && name === 'driver';
    case 'credential':
      // An empty value only clears the helpers configured before it.
      return name === 'helper' && Boolean(value?.trim());
    case 'gpg':
      return name === 'program' || (subsection.toLowerCase() === 'ssh' && name === 'defaultkeycommand');
    case 'remote':
      if (!sub) return false;
      if (name === 'uploadpack' || name === 'receivepack' || name === 'vcs') return true;
      return (name === 'url' || name === 'pushurl') && REMOTE_HELPER_URL.test(value ?? '');
    case 'protocol':
      return name === 'allow';
    case 'include':
      return !sub && name === 'path';
    case 'includeif':
      return sub && name === 'path';
    default:
      return false;
  }
}

/** The settings of a config listing the trust gate cares about: the repository's own (local and worktree scope) that `isCommandConfigKey` matches. */
export function commandConfigEntries(records: readonly GitConfigRecord[], submodule?: string): GitConfigCommandEntry[] {
  const out: GitConfigCommandEntry[] = [];
  for (const r of records) {
    if (r.scope !== 'local' && r.scope !== 'worktree') continue;
    if (!isCommandConfigKey(r.key, r.value)) continue;
    out.push({ key: r.key, value: r.value ?? '', scope: r.scope, origin: r.origin.replace(/^file:/, ''), ...(submodule ? { submodule } : {}) });
  }
  return out;
}

/** The files a listing read its settings from (`file:` origins only), as git printed them. */
export function configOrigins(records: readonly GitConfigRecord[]): string[] {
  return [...new Set(records.filter((r) => r.origin.startsWith('file:')).map((r) => r.origin.slice('file:'.length)))];
}

/** One entry of `git ls-files --stage`: mode, object name, stage, then a tab and the path. */
const STAGE_ENTRY = /^([0-7]{6}) [0-9a-f]{40,64} [0-3]\t(.+)$/s;

/** The submodule paths of `git ls-files --stage -z`: entries of mode 160000 (gitlinks). Throws on malformed output. */
export function parseGitlinks(stdout: string): string[] {
  if (!stdout) return [];
  if (!stdout.endsWith('\0')) throw new Error('the git ls-files listing does not end where an entry does');
  const out: string[] = [];
  for (const entry of stdout.slice(0, -1).split('\0')) {
    const m = STAGE_ENTRY.exec(entry);
    if (!m) throw new Error(`unexpected git ls-files entry (${entry.slice(0, 80)})`);
    if (m[1] === '160000' && !out.includes(m[2])) out.push(m[2]);
  }
  return out;
}

// ---------- config files read as text ----------

/** One setting of a config file as `parseGitConfigText` reads it: the key as git names it, the value unescaped. */
export interface GitConfigTextEntry {
  /** Section and name lower case, a subsection as written: `remote.Origin.url`. */
  key: string;
  /** Null for a key written without `=` (an implicit true). */
  value: string | null;
}

const KEY_CHAR = /[A-Za-z0-9-]/;

/** Git's `isspace`: space, tab, line feed and carriage return only (not `\v` or `\f`, and nothing beyond ASCII). */
function isGitSpace(c: string | undefined): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r';
}

/** Thrown by `parseGitConfigText` for text git would refuse, or that it might read otherwise than the parser does. */
export class GitConfigSyntaxError extends Error {}

/**
 * The settings of a git config file, read from its text the way git's own lexer (config.c) reads it: `[section]`,
 * `[section "subsection"]` (git's whitespace, a lone carriage return included, between the two) and the old
 * `[section.subsection]`, `name = value` or a bare `name`, `#` and `;` comments, double quotes, the escapes `\n` `\t`
 * `\b` `\"` `\\`, and a backslash at the end of a line continuing the value. A key before any section is named by
 * itself, as git lists it. Strict where git is: anything git stops at with "bad config line" (an unknown escape, a
 * quote left open, a header it cannot read) throws `GitConfigSyntaxError`, and so does a NUL, which ends a value early
 * for git. It is the check that runs before git may read the file at all, so it must never read a line differently
 * from git; refusing what it does not understand is how it stays on the safe side.
 */
export function parseGitConfigText(text: string): GitConfigTextEntry[] {
  if (text.includes('\0')) throw new GitConfigSyntaxError('it holds a NUL character');
  // get_next_char: a CR before LF is dropped; a CR elsewhere is kept, and is whitespace.
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const out: GitConfigTextEntry[] = [];
  let section: string | null = null;
  let i = 0;
  const bad = (at: number): never => {
    throw new GitConfigSyntaxError(`bad config line ${src.slice(0, at).split('\n').length}`);
  };
  while (i < src.length) {
    const c = src[i];
    if (isGitSpace(c)) {
      i++;
    } else if (c === '#' || c === ';') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '[') {
      const header = readSectionHeader(src, i + 1);
      if (!header) bad(i);
      section = header!.section;
      i = header!.end;
    } else if (/[A-Za-z]/.test(c)) {
      const start = i;
      let name = '';
      while (i < src.length && KEY_CHAR.test(src[i])) name += src[i++];
      // get_value: only spaces and tabs between the name and `=` or the end of the line.
      while (src[i] === ' ' || src[i] === '\t') i++;
      const key = section === null ? name.toLowerCase() : `${section}.${name.toLowerCase()}`;
      if (i >= src.length || src[i] === '\n') {
        out.push({ key, value: null });
      } else if (src[i] === '=') {
        const value = readValue(src, i + 1);
        if (!value) bad(start);
        out.push({ key, value: value!.value });
        i = value!.end;
      } else bad(start);
    } else bad(i);
  }
  return out;
}

/**
 * `[section]`, `[section "sub"]` or `[section.sub]` from just after the `[` (get_base_var and
 * get_extended_base_var): the section as keys begin with, and where reading goes on; null where git stops.
 */
function readSectionHeader(src: string, from: number): { section: string; end: number } | null {
  let i = from;
  let name = '';
  for (;;) {
    if (i >= src.length) return null;
    const c = src[i++];
    if (c === ']') return name ? { section: name, end: i } : null;
    if (isGitSpace(c)) break;
    if (!KEY_CHAR.test(c) && c !== '.') return null;
    name += c.toLowerCase();
  }
  // The whitespace before the quote, which may not hold a line end.
  i--;
  while (isGitSpace(src[i])) {
    if (src[i] === '\n') return null;
    i++;
  }
  if (src[i] !== '"') return null;
  i++;
  let sub = '';
  for (;;) {
    if (i >= src.length) return null;
    let c = src[i++];
    if (c === '\n') return null;
    if (c === '"') break;
    if (c === '\\') {
      if (i >= src.length) return null;
      c = src[i++];
      if (c === '\n') return null;
    }
    sub += c;
  }
  if (src[i] !== ']') return null;
  return { section: `${name}.${sub}`, end: i + 1 };
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', b: '\b', '"': '"', '\\': '\\' };

/** A value from just after its `=` to the end of its (possibly continued) line (parse_value); null where git stops. */
function readValue(src: string, from: number): { value: string; end: number } | null {
  let i = from;
  let value = '';
  let quoted = false;
  let comment = false;
  let spaces = 0;
  for (;;) {
    // At the end of the text git reads a line end.
    const c = i < src.length ? src[i++] : '\n';
    if (c === '\n') return quoted ? null : { value, end: i };
    if (comment) continue;
    if (!quoted && isGitSpace(c)) {
      if (value) spaces++;
      continue;
    }
    if (!quoted && (c === '#' || c === ';')) {
      comment = true;
      continue;
    }
    value += ' '.repeat(spaces);
    spaces = 0;
    if (c === '\\') {
      const next = i < src.length ? src[i++] : '\n';
      if (next === '\n') continue;
      const escaped = ESCAPES[next];
      if (escaped === undefined) return null;
      value += escaped;
    } else if (c === '"') {
      quoted = !quoted;
    } else value += c;
  }
}

/**
 * A value that names a place on another machine: `\\server\share`, `//server/share` (git on Windows reads both as a
 * network path, and opening one hands the server the user's credentials), or a `file://` URL with a host. Local
 * device paths (`\\?\C:\…`) are not; an ordinary URL (`https://…`, `ssh://…`) does not start with `//`.
 */
export function isNetworkPathValue(value: string): boolean {
  const v = value.trim();
  if (isUncPath(v)) return true;
  const file = /^file:(.*)$/is.exec(v);
  if (!file) return false;
  const rest = file[1];
  if (!rest.startsWith('//')) return isUncPath(rest);
  const afterScheme = rest.slice(2);
  // `file:///C:/x` and `file:///home/x` have no host; `file:////server/share` is a network path again.
  return !afterScheme.startsWith('/') || isUncPath(afterScheme);
}

/**
 * The first setting of a config file read as text that would have git reach another machine on its own: any value
 * that names a network path (`isNetworkPathValue`; checked for every key, since many name a file: an include, a
 * hooks folder, an excludes or attributes file, a worktree, a remote), or a `url.<base>` rewrite whose base does.
 */
export function networkConfigEntry(entries: readonly GitConfigTextEntry[]): GitConfigTextEntry | undefined {
  return entries.find((e) => {
    if (e.value !== null && isNetworkPathValue(e.value)) return true;
    const m = /^url\.(.*)\.[^.]+$/s.exec(e.key);
    return Boolean(m && isNetworkPathValue(m[1]));
  });
}

/** The files a config file includes (`include.path`, `includeIf.<condition>.path`), as written. */
export function configIncludes(entries: readonly GitConfigTextEntry[]): string[] {
  return entries.filter((e) => /^include(?:if\..*)?\.path$/is.test(e.key) && e.value).map((e) => e.value as string);
}

/**
 * The object folders an `objects/info/alternates` file names, one per line (`#` comments and blank lines skipped, a
 * line in double quotes unquoted the way git does).
 */
export function parseAlternates(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    out.push(line.startsWith('"') ? unquoteC(line) : line);
  }
  return out;
}

/** Git's C-style quoting (`"a\\tb\\042"`), as alternates and `core.quotepath` use it. Unclosed: as written. */
function unquoteC(quoted: string): string {
  let out = '';
  for (let i = 1; i < quoted.length; i++) {
    const c = quoted[i];
    if (c === '"') return out;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const next = quoted[++i] ?? '';
    if (/[0-3]/.test(next) && /^[0-7]{2}$/.test(quoted.slice(i + 1, i + 3))) {
      out += String.fromCharCode(parseInt(quoted.slice(i, i + 3), 8));
      i += 2;
    } else out += { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }[next] ?? next;
  }
  return quoted;
}

/** What an approval holds: the entries in a stable order, without where they were read from. */
export function gitConfigTrustSpec(entries: readonly GitConfigCommandEntry[]): { submodule: string; key: string; value: string }[] {
  return entries
    .map((e) => ({ submodule: e.submodule ?? '', key: e.key, value: e.value }))
    .sort((a, b) => (a.submodule + '\0' + a.key + '\0' + a.value < b.submodule + '\0' + b.key + '\0' + b.value ? -1 : 1));
}

/** One entry as the refusal and the banner name it: `sub: key`. */
export function gitConfigEntryName(e: Pick<GitConfigCommandEntry, 'key' | 'submodule'>): string {
  return e.submodule ? `${e.submodule}: ${e.key}` : e.key;
}

/** The refusal while a repository with such settings is not trusted here. */
export function untrustedGitConfigMessage(entries: readonly GitConfigCommandEntry[]): string {
  const keys = [...new Set(entries.map(gitConfigEntryName))].join(', ');
  return `This repository's own git config defines commands git would run (${keys}). Quiver runs no git command here until you trust it: Trust this repository in the Git view, or run \`quiver git.config.trust\` in the workspace folder.`;
}

// ---------- where the repository is ----------

/**
 * A network path (`\\server\share`, `//server/share`, `\\?\UNC\…`); `\\?\C:\…` and `\\.\C:\…` are local. Git
 * reading a repository there contacts the server, which on Windows hands it the user's credentials.
 */
export function isUncPath(p: string): boolean {
  // Two separators and then a server name: `//` alone (a comment prefix, say) names nothing.
  if (!/^[\\/]{2}[^\\/]/.test(p)) return false;
  return !/^[\\/]{2}[?.][\\/](?:[A-Za-z]:|Volume\{)/i.test(p);
}

/**
 * The path a `.git` file names (a linked worktree or submodule), read exactly as git reads it: the file starts with
 * `gitdir: ` (one space) and the rest is the path, less the line ends at its end. Further spaces belong to the path,
 * so a more forgiving reading would look at another folder than git opens. Null when git would refuse the file.
 */
export function parseGitdirFile(text: string): string | null {
  const prefix = 'gitdir: ';
  if (!text.startsWith(prefix)) return null;
  const target = text.slice(prefix.length).replace(/[\r\n]+$/, '');
  return target ? target : null;
}

/**
 * Whether git takes a `HEAD` file's content as one (`validate_headref`): `ref:` and a name, or an object id. A git
 * dir whose HEAD is anything else is not one to git, which looks further up.
 */
export function isValidHeadContent(text: string): boolean {
  const ref = /^ref:[ \t\r\n]*(\S)/.exec(text);
  if (ref) return true;
  return /^(?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-f])/i.test(text);
}
