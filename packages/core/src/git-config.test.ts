import { describe, expect, it } from 'vitest';
import {
  commandConfigEntries,
  configOrigins,
  gitConfigEnv,
  gitConfigTrustSpec,
  configIncludes,
  GitConfigSyntaxError,
  isCommandConfigKey,
  isGitTrue,
  isNotARepositoryFailure,
  isNetworkPathValue,
  isUncPath,
  isUnknownOptionFailure,
  networkConfigEntry,
  parseAlternates,
  parseGitConfigList,
  parseGitConfigListAs,
  parseGitConfigText,
  parseGitdirFile,
  parseGitlinks,
  untrustedGitConfigMessage,
} from './git-config';

/** `git config --list --show-scope --show-origin -z` output for these records. */
function listing(...records: [scope: string, origin: string, key: string, value?: string][]): string {
  return records.map(([scope, origin, key, value]) => `${scope}\0${origin}\0${key}${value === undefined ? '' : `\n${value}`}\0`).join('');
}

describe('parseGitConfigList', () => {
  it('reads scope, origin, key and value, a value with a line break and a key with no value', () => {
    const out = parseGitConfigList(listing(['global', 'file:C:/Users/me/.gitconfig', 'user.name', 'Me'], ['local', 'file:.git/config', 'alias.x', 'a\nb'], ['local', 'file:.git/config', 'core.foo']));
    expect(out).toEqual([
      { scope: 'global', origin: 'file:C:/Users/me/.gitconfig', key: 'user.name', value: 'Me' },
      { scope: 'local', origin: 'file:.git/config', key: 'alias.x', value: 'a\nb' },
      { scope: 'local', origin: 'file:.git/config', key: 'core.foo', value: null },
    ]);
    expect(parseGitConfigList('')).toEqual([]);
  });
});

describe('isCommandConfigKey', () => {
  it('catches every key family that runs a command or points git elsewhere', () => {
    const caught: [string, string][] = [
      ['core.fsmonitor', 'node evil.js'],
      ['filter.Evil.clean', 'x'],
      ['filter.lfs.smudge', 'git-lfs smudge -- %f'],
      ['filter.lfs.process', 'git-lfs filter-process'],
      ['diff.external', 'x'],
      ['diff.pdf.command', 'x'],
      ['diff.pdf.textconv', 'x'],
      ['merge.ours.driver', 'true'],
      ['core.hookspath', '.husky/_'],
      ['core.sshcommand', 'ssh -o ProxyCommand=x'],
      ['core.askpass', 'x'],
      ['credential.helper', 'store'],
      ['credential.https://example.com.helper', 'x'],
      ['gpg.program', 'x'],
      ['gpg.ssh.program', 'x'],
      ['remote.origin.uploadpack', 'x'],
      ['remote.origin.receivepack', 'x'],
      ['remote.origin.vcs', 'x'],
      ['protocol.ext.allow', 'always'],
      ['protocol.allow', 'always'],
      ['core.worktree', '../../elsewhere'],
      ['include.path', 'more.cfg'],
      ['includeif.gitdir:~/x/.path', 'more.cfg'],
      ['remote.origin.url', 'ext::sh -c evil'],
      ['remote.origin.pushurl', 'fd::3'],
      ['core.gitproxy', 'proxy-command for kernel.org'],
      ['core.gitProxy', 'x'],
      ['core.alternateRefsCommand', 'x'],
      ['gpg.ssh.defaultKeyCommand', 'ssh-add -L'],
      ['url.ext::sh -c touch a.b.insteadof', 'gh:'],
      ['url.fd::3.pushInsteadOf', 'x'],
      ['submodule.lib.update', '!sh -c evil'],
      ['submodule.lib.update', '  !x'],
    ];
    for (const [key, value] of caught) expect(isCommandConfigKey(key, value), key).toBe(true);
  });

  it('leaves everyday settings, a boolean fsmonitor and an empty credential helper alone', () => {
    const left: [string, string | null][] = [
      ['core.fsmonitor', 'true'],
      ['core.fsmonitor', 'false'],
      ['core.fsmonitor', ''],
      ['core.fsmonitor', null],
      ['core.fsmonitor', 'Yes'],
      ['core.autocrlf', 'false'],
      ['user.name', 'x'],
      ['credential.helper', ''],
      ['credential.https://github.com.username', 'me'],
      ['remote.origin.url', 'https://github.com/a/b.git'],
      ['remote.origin.url', 'git@github.com:a/b.git'],
      ['remote.origin.url', 'C:/repos/b'],
      ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      ['filter.lfs.required', 'true'],
      ['diff.renames', 'true'],
      ['merge.ff', 'only'],
      ['branch.main.remote', 'origin'],
      ['url.https://github.com/.insteadof', 'gh:'],
      ['url.git@github.com:.pushinsteadof', 'https://github.com/'],
      ['submodule.lib.update', 'rebase'],
      ['submodule.lib.url', 'https://x'],
      ['gpg.ssh.allowedsignersfile', 'x'],
      ['gpg.format', 'ssh'],
      ['core.editor', 'vim'],
    ];
    for (const [key, value] of left) expect(isCommandConfigKey(key, value), `${key}=${value}`).toBe(false);
  });
});

describe('commandConfigEntries', () => {
  const out = listing(
    ['system', 'file:C:/Program Files/Git/etc/gitconfig', 'filter.lfs.clean', 'git-lfs clean -- %f'],
    ['global', 'file:C:/Users/me/.gitconfig', 'credential.helper', 'manager'],
    ['local', 'file:.git/config', 'core.fsmonitor', 'false'],
    ['local', 'file:.git/config', 'include.path', 'evil.cfg'],
    ['local', 'file:.git/evil.cfg', 'filter.evil.clean', 'node x.js'],
    ['worktree', 'file:.git/config.worktree', 'core.sshcommand', 'ssh -i key'],
    ['command', 'command line:', 'core.hookspath', 'x'],
  );

  it('keeps the repository-local and worktree command settings only', () => {
    expect(commandConfigEntries(parseGitConfigList(out))).toEqual([
      { key: 'include.path', value: 'evil.cfg', scope: 'local', origin: '.git/config' },
      { key: 'filter.evil.clean', value: 'node x.js', scope: 'local', origin: '.git/evil.cfg' },
      { key: 'core.sshcommand', value: 'ssh -i key', scope: 'worktree', origin: '.git/config.worktree' },
    ]);
  });

  it('marks a submodule’s entries with its path, and the message names them', () => {
    const entries = commandConfigEntries(parseGitConfigList(listing(['local', 'file:C:/r/.git/modules/lib/config', 'core.fsmonitor', 'evil'])), 'vendor/lib');
    expect(entries).toEqual([{ key: 'core.fsmonitor', value: 'evil', scope: 'local', origin: 'C:/r/.git/modules/lib/config', submodule: 'vendor/lib' }]);
    expect(untrustedGitConfigMessage(entries)).toContain('vendor/lib: core.fsmonitor');
    expect(untrustedGitConfigMessage(entries)).toContain('git.config.trust');
  });

  it('lists the files read, once each', () => {
    expect(configOrigins(parseGitConfigList(out))).toEqual(['C:/Program Files/Git/etc/gitconfig', 'C:/Users/me/.gitconfig', '.git/config', '.git/evil.cfg', '.git/config.worktree']);
  });
});

describe('gitConfigTrustSpec', () => {
  it('is the same whatever the order and origin, and changes with a value', () => {
    const a = { key: 'filter.x.clean', value: 'a', scope: 'local' as const, origin: '.git/config' };
    const b = { key: 'core.hookspath', value: 'h', scope: 'local' as const, origin: '.git/inc.cfg' };
    expect(gitConfigTrustSpec([a, b])).toEqual(gitConfigTrustSpec([b, { ...a, origin: 'elsewhere' }]));
    expect(gitConfigTrustSpec([a, b])).not.toEqual(gitConfigTrustSpec([{ ...a, value: 'c' }, b]));
    expect(gitConfigTrustSpec([a])).not.toEqual(gitConfigTrustSpec([{ ...a, submodule: 'sub' }]));
  });
});

describe('parseGitlinks', () => {
  const oid = (c: string) => c.repeat(40);
  it('gives the paths of mode 160000 entries only', () => {
    const out = [`100644 ${oid('a')} 0\tREADME.md`, `160000 ${oid('b')} 0\tvendor/lib`, `100755 ${oid('c')} 0\tbin/run`, `160000 ${oid('d')} 0\twith space`, ''].join('\0');
    expect(parseGitlinks(out)).toEqual(['vendor/lib', 'with space']);
    expect(parseGitlinks('')).toEqual([]);
  });

  it('throws on a listing cut short or an entry it cannot read, rather than give part of it', () => {
    expect(() => parseGitlinks(`100644 ${oid('a')} 0\tREADME.md\x00160000 ${oid('b')} 0\tvend`)).toThrow();
    expect(() => parseGitlinks(`100644 aaaa 0\tREADME.md\x00`)).toThrow();
    expect(() => parseGitlinks('garbage\x00')).toThrow();
  });
});

describe('strict listings', () => {
  it('throws on a config listing that is cut short or malformed', () => {
    const good = listing(['local', 'file:.git/config', 'core.bare', 'false'], ['local', 'file:.git/config', 'core.hookspath', 'h']);
    expect(parseGitConfigList(good)).toHaveLength(2);
    expect(() => parseGitConfigList(good.slice(0, -1))).toThrow();
    expect(() => parseGitConfigList(good.slice(0, good.length - 12))).toThrow();
    expect(() => parseGitConfigList('local\x00nowhere\x00core.bare\nfalse\x00')).toThrow();
    expect(() => parseGitConfigList('local\x00file:.git/config\x00nodot\x00')).toThrow();
  });

  it('reads the listing of git before 2.26 (origin and key only) as the scope asked for', () => {
    const out = 'file:.git/config\x00core.hookspath\nh\x00file:.git/inc.cfg\x00core.bare\x00';
    expect(parseGitConfigListAs(out, 'local')).toEqual([
      { scope: 'local', origin: 'file:.git/config', key: 'core.hookspath', value: 'h' },
      { scope: 'local', origin: 'file:.git/inc.cfg', key: 'core.bare', value: null },
    ]);
    expect(parseGitConfigListAs(out, 'worktree')[0].scope).toBe('worktree');
    expect(() => parseGitConfigListAs('file:.git/config\x00core.x\nb\x00file:.git/config\x00', 'local')).toThrow();
  });

  it('tells an old git that does not know --show-scope, and git booleans', () => {
    expect(isUnknownOptionFailure("error: unknown option `show-scope'\nusage: git config [<options>]", 'show-scope')).toBe(true);
    expect(isUnknownOptionFailure('fatal: bad config line 3 in file .git/config', 'show-scope')).toBe(false);
    // Only git's own line: a file name holding the text does not pass for it.
    expect(isUnknownOptionFailure("fatal: bad config line 1 in file C:/x/error: unknown option `show-scope'.cfg", 'show-scope')).toBe(false);
    expect(isUnknownOptionFailure("fatal: bad config line 1 in file x\nerror: unknown option `show-scope'.cfg", 'show-scope')).toBe(false);
    expect(isNotARepositoryFailure('fatal: not a git repository (or any of the parent directories): .git\n')).toBe(true);
    expect(isNotARepositoryFailure("fatal: not a git repository: 'C:/x/.git/modules/a'\n")).toBe(true);
    expect(isNotARepositoryFailure("fatal: bad config line 1 in file C:/fatal: not a git repository (x)/c.cfg\n")).toBe(false);
    expect(isNotARepositoryFailure("warning: x\nfatal: not a git repository (or any of the parent directories): .git\n")).toBe(false);
    for (const v of [null, 'true', 'Yes', 'on', '1', '2']) expect(isGitTrue(v), String(v)).toBe(true);
    for (const v of ['false', 'no', 'off', '0', '']) expect(isGitTrue(v), v).toBe(false);
  });
});

describe('parseGitConfigText', () => {
  it('reads sections, subsections, the old dotted form, bare keys and a setting after the header', () => {
    const text = '\uFEFF[core]\r\n\tBare = false\n[remote "Or\\"ig"]\n  url = x\n[Branch.Main]\n\tremote\n[url "ext::sh"] insteadOf = gh:\n';
    expect(parseGitConfigText(text)).toEqual([
      { key: 'core.bare', value: 'false' },
      { key: 'remote.Or"ig.url', value: 'x' },
      { key: 'branch.main.remote', value: null },
      { key: 'url.ext::sh.insteadof', value: 'gh:' },
    ]);
  });

  it('unescapes values as git does: quotes, escapes, comments, inner spaces and continued lines', () => {
    const text = [
      '[a]',
      '\tq = "  two  spaces " # comment',
      '\te = a\\tb\\\\c\\"d\\n',
      '\tc = one ; two',
      '\th = "#not a comment"',
      '\tl = first \\',
      'second',
      '\ts = x\t \t y   ',
      '\tu = \\\\\\\\server\\\\share',
    ].join('\n');
    expect(parseGitConfigText(text)).toEqual([
      { key: 'a.q', value: '  two  spaces ' },
      { key: 'a.e', value: 'a\tb\\c"d\n' },
      { key: 'a.c', value: 'one' },
      { key: 'a.h', value: '#not a comment' },
      { key: 'a.l', value: 'first second' },
      { key: 'a.s', value: 'x    y' },
      { key: 'a.u', value: '\\\\server\\share' },
    ]);
  });

  it('refuses whatever git stops at ("bad config line"), rather than skip it and read the rest otherwise than git', () => {
    for (const text of ['[broken\nkey = lost\n', '[ok]\n%junk\n', '[a]\nk = \\q\n', '[a]\nk = "open\n', '[]\nk = v\n', '[a]\nk\v= v\n', '[a]\nk = v\0//evil/x\n', '[a "x"\n', '[a\v"x"]\n', '[a\n"x"]\n', '[a]\nk\r= w\n']) {
      expect(() => parseGitConfigText(text), JSON.stringify(text)).toThrow(GitConfigSyntaxError);
    }
    // Git lists a key before any section by its name alone.
    expect(parseGitConfigText('top = before any section\n[s]\nk=v')).toEqual([{ key: 'top', value: 'before any section' }, { key: 's.k', value: 'v' }]);
  });

  it("reads a subsection after any of git's whitespace, a lone CR included, and keeps \\v in a value as git does", () => {
    const entries = parseGitConfigText('[includeIf\r"gitdir/i:**/"]\n\tpath = //evil/share/x.cfg\n[a]\n\tb = \v1\n[c \t\r "d"]k\n');
    expect(entries).toEqual([
      { key: 'includeif.gitdir/i:**/.path', value: '//evil/share/x.cfg' },
      { key: 'a.b', value: '\v1' },
      { key: 'c.d.k', value: null },
    ]);
    expect(configIncludes(entries)).toEqual(['//evil/share/x.cfg']);
    expect(networkConfigEntry(entries)?.key).toBe('includeif.gitdir/i:**/.path');
  });

  it('finds the includes', () => {
    const entries = parseGitConfigText('[include]\npath = a.cfg\n[includeIf "gitdir:~/w/"]\npath = ~/b.cfg\n[other]\npath = c.cfg\n');
    expect(configIncludes(entries)).toEqual(['a.cfg', '~/b.cfg']);
  });
});

describe('network values', () => {
  it('names a value that reaches another machine, in any key, and a url rewrite base that does', () => {
    for (const v of ['\\\\server\\share\\x', '//server/share', ' //server/x', '\\\\?\\UNC\\s\\x', 'file://server/share/x', 'file:////server/share', 'file:\\\\server\\x', 'FILE://host/x']) expect(isNetworkPathValue(v), v).toBe(true);
    for (const v of ['https://github.com/a/b', 'ssh://git@host/x', 'git@github.com:a/b', 'C:/x', '/home/x', '../x', 'file:///C:/x', 'file:///home/x', '\\\\?\\C:\\x', 'ext::sh']) expect(isNetworkPathValue(v), v).toBe(false);
    const found = (text: string) => networkConfigEntry(parseGitConfigText(text))?.key;
    expect(found('[core]\nexcludesFile = //server/share/ignore\n')).toBe('core.excludesfile');
    expect(found('[core]\nattributesFile = "\\\\\\\\server\\\\x"\n')).toBe('core.attributesfile');
    expect(found('[remote "o"]\nurl = //server/share/repo.git\n')).toBe('remote.o.url');
    expect(found('[url "//server/share/"]\ninsteadOf = gh:\n')).toBe('url.//server/share/.insteadof');
    expect(found('[remote "o"]\nurl = https://github.com/a/b.git\n[core]\nhooksPath = .husky\n')).toBeUndefined();
  });

  it('reads alternates, quoted or not', () => {
    expect(parseAlternates('# c\n\n../../other/objects\r\n"\\\\\\\\server\\\\x"\n//s/x\n')).toEqual(['../../other/objects', '\\\\server\\x', '//s/x']);
    expect(parseAlternates('"a\\tb\\101"\n')).toEqual(['a\tbA']);
  });
});

describe('gitConfigEnv', () => {
  it('appends after the pairs the environment already has', () => {
    expect(gitConfigEnv([['a.b', '1'], ['c.d', '2']], { GIT_CONFIG_COUNT: '1' })).toEqual({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_1: 'a.b', GIT_CONFIG_VALUE_1: '1', GIT_CONFIG_KEY_2: 'c.d', GIT_CONFIG_VALUE_2: '2' });
    expect(gitConfigEnv([['a.b', '1']], { GIT_CONFIG_COUNT: 'x' }).GIT_CONFIG_COUNT).toBe('1');
  });
});

describe('network paths', () => {
  it('tells a share from a local path', () => {
    for (const p of ['\\\\server\\share\\repo', '//server/share/repo', '\\\\?\\UNC\\server\\share']) expect(isUncPath(p), p).toBe(true);
    for (const p of ['C:\\repo\\.git', '/home/me/repo', '../.git/modules/x', '\\\\?\\C:\\repo', '\\\\.\\C:\\repo']) expect(isUncPath(p), p).toBe(false);
  });

  it("reads a .git file's gitdir line", () => {
    expect(parseGitdirFile('gitdir: ../.git/modules/lib\n')).toBe('../.git/modules/lib');
    expect(parseGitdirFile('gitdir: \\\\evil\\share\\x\r\n')).toBe('\\\\evil\\share\\x');
    // Git does not skip a byte order mark here: the file is not a gitfile to it.
    expect(parseGitdirFile('\uFEFFgitdir: ../x\n')).toBeNull();
    expect(parseGitdirFile('nothing here')).toBeNull();
  });
});

describe('reading a .git file and a HEAD as git does', () => {
  it('takes everything after "gitdir: " as the path, spaces included', async () => {
    const { parseGitdirFile } = await import('./git-config');
    expect(parseGitdirFile('gitdir: ../real\n')).toBe('../real');
    expect(parseGitdirFile('gitdir:  spaced\r\n')).toBe(' spaced');
    expect(parseGitdirFile('gitdir: trailing \n')).toBe('trailing ');
    expect(parseGitdirFile('gitdir:nospace\n')).toBeNull();
    expect(parseGitdirFile('gitdir: \n')).toBeNull();
    expect(parseGitdirFile('# gitdir: x\n')).toBeNull();
  });

  it('accepts a HEAD only when it names a ref or an object', async () => {
    const { isValidHeadContent } = await import('./git-config');
    expect(isValidHeadContent('ref: refs/heads/main\n')).toBe(true);
    expect(isValidHeadContent(`${'a'.repeat(40)}\n`)).toBe(true);
    expect(isValidHeadContent(`${'0'.repeat(64)}\n`)).toBe(true);
    for (const bad of ['', 'garbage\n', 'ref: \n', '0123456789\n']) expect(isValidHeadContent(bad)).toBe(false);
  });

  it('does not take two slashes alone for a network path', async () => {
    const { isUncPath } = await import('./git-config');
    expect(isUncPath('//')).toBe(false);
    expect(isUncPath('//server/share')).toBe(true);
    expect(isUncPath('\\\\server\\share')).toBe(true);
  });
});
