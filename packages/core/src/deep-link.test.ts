import { describe, expect, it } from 'vitest';
import { DEEP_LINK_MAX_LENGTH, deepLinkInArgs, formatDeepLink, parseDeepLink, repoKey, reposOfRemotes } from './deep-link';

describe('parseDeepLink', () => {
  it('reads the target, id, project and the parameters of the target', () => {
    expect(parseDeepLink('quiver://open/mock.server/abc123?repo=github.com/Be5her/Quiver&view=routes&route=r-1')).toEqual({
      target: 'mock.server',
      id: 'abc123',
      repo: 'github.com/be5her/quiver',
      workspace: null,
      params: { view: 'routes', route: 'r-1' },
    });
  });

  it('takes a target without an id, a slash at the end and a workspace id', () => {
    expect(parseDeepLink('quiver://open/git.prs/?workspace=0123456789ab')).toEqual({ target: 'git.prs', id: null, repo: null, workspace: '0123456789ab', params: {} });
  });

  it('takes the first part in any case, as a browser may write it, and leaves empty parameters to the target', () => {
    expect(parseDeepLink('QUIVER://OPEN/git.prs?repo=github.com/o/r&filter=')).toMatchObject({ target: 'git.prs', repo: 'github.com/o/r', params: { filter: '' } });
  });

  it.each([
    ['not a url', 'it is not a URL'],
    ['https://open/api.request/1', 'quiver://'],
    ['quiver://run/runner.task/1', 'quiver://open/'],
    ['quiver://user:pw@open/api.request/1', 'quiver://open/'],
    ['quiver://open/api.request/1#x', 'quiver://open/'],
    ['quiver://open/', 'what to open'],
    ['quiver://open/settings', 'what to open'],
    ['quiver://open/api.request/1/2', 'more than one item'],
    ['quiver://open/api.request/%', 'encoded'],
    ['quiver://open/api.request/a%00b', 'id'],
    ['quiver://open/git.blame?path=a&path=b', 'path twice'],
    ['quiver://open/git.blame?path=a%0Ab', 'control character'],
    ['quiver://open/git.blame?__proto__=1', 'proper name'],
    ['quiver://open/API.Request/1', 'what to open'],
    ['quiver://open/git.prs?repo=Your%20session%20ended.%20Call%20us', 'its project'],
    ['quiver://open/git.prs?repo=github.com/o/r%E2%80%AEx', 'its project'],
    ['quiver://open/git.prs?repo=github.com', 'its project'],
    [`quiver://open/git.blame?path=${'a'.repeat(DEEP_LINK_MAX_LENGTH)}`, 'longer than'],
  ])('refuses %s', (text, why) => {
    expect(() => parseDeepLink(text)).toThrow(why);
  });
});

describe('formatDeepLink', () => {
  it('writes a link that reads back the same, whatever is in it', () => {
    const link = { target: 'git.blame', id: 'a/b c?#&', repo: 'gitlab.com/group/sub/project', workspace: null, params: { path: "src/(app)/[id] & 'x'*!+%.ts", ref: 'feat/é' } };
    const text = formatDeepLink(link);
    expect(text).toMatch(/^[\x21-\x7e]+$/);
    // What would end the link in Markdown, or in a shell's quotes.
    expect(text).not.toMatch(/[()'"<> ]/);
    expect(parseDeepLink(text)).toEqual(link);
  });

  it('writes the repository of every remote so that it reads back', () => {
    for (const url of ['https://dev.azure.com/org/My%20Project/_git/Repo', 'git@git.example.com:gruppe/größe 1%.git']) {
      const repo = repoKey(url);
      expect(repo).toBeTruthy();
      expect(parseDeepLink(formatDeepLink({ target: 'git.prs', repo })).repo).toBe(repo);
    }
  });

  it('keeps repositories readable and leaves empty parameters out', () => {
    expect(formatDeepLink({ target: 'git.pr', id: '12', repo: 'github.com/o/r', params: { view: undefined, filter: '' } })).toBe('quiver://open/git.pr/12?repo=github.com/o/r');
    expect(formatDeepLink({ target: 'git.prs' })).toBe('quiver://open/git.prs');
  });
});

describe('deepLinkInArgs', () => {
  it('finds the link among the other arguments', () => {
    expect(deepLinkInArgs(['Quiver.exe', '--allow-file-access', '--', 'quiver://open/git.prs'])).toBe('quiver://open/git.prs');
    expect(deepLinkInArgs(['Quiver.exe', 'QUIVER://open/git.prs'])).toBe('QUIVER://open/git.prs');
    expect(deepLinkInArgs(['Quiver.exe', 'C:\\quiver'])).toBeNull();
  });
});

describe('repoKey', () => {
  it.each([
    ['https://github.com/Be5her/quiver.git', 'github.com/be5her/quiver'],
    ['https://user:ghp_token@github.com/be5her/quiver', 'github.com/be5her/quiver'],
    ['git@github.com:be5her/quiver.git', 'github.com/be5her/quiver'],
    ['ssh://git@ssh.github.com:443/be5her/quiver.git', 'github.com/be5her/quiver'],
    ['git@gitlab.example.com:group/sub/project.git', 'gitlab.example.com/group/sub/project'],
    ['https://gitlab.example.com:8443/group/sub/project/', 'gitlab.example.com/group/sub/project'],
    ['https://www.github.com/be5her/quiver.git/', 'github.com/be5her/quiver'],
    ['git://github.com/be5her/quiver', 'github.com/be5her/quiver'],
    ['git+ssh://git@github.com/be5her/quiver.git', 'github.com/be5her/quiver'],
    ['https://me@dev.azure.com/Org/My%20Project/_git/Repo', 'dev.azure.com/org/my%20project/repo'],
    ['git@ssh.dev.azure.com:v3/Org/My%20Project/Repo', 'dev.azure.com/org/my%20project/repo'],
    ['https://org.visualstudio.com/DefaultCollection/My%20Project/_git/Repo', 'dev.azure.com/org/my%20project/repo'],
    ['org@vs-ssh.visualstudio.com:v3/org/My%20Project/Repo', 'dev.azure.com/org/my%20project/repo'],
    ['https://dev.azure.com/org/_git/repo', 'dev.azure.com/org/repo/repo'],
  ])('%s', (url, key) => {
    expect(repoKey(url)).toBe(key);
  });

  it.each(['C:/repos/quiver', 'C:\\repos\\quiver', '../quiver.git', '/srv/git/quiver.git', 'file:///srv/git/quiver.git', 'file:/srv/git/quiver.git', 'https://github.com/', ''])('means nothing elsewhere: %s', (url) => {
    expect(repoKey(url)).toBeNull();
  });
});

describe('reposOfRemotes', () => {
  const line = (name: string, repo: string) => `remote.${name}.url https://github.com/${repo}.git`;

  it('puts the repository a project is shared as first', () => {
    expect(reposOfRemotes([line('origin', 'me/fork'), line('backup', 'me/backup'), line('upstream', 'org/app'), 'remote.origin.fetch +refs/heads/*'].join('\n'))).toEqual(['github.com/org/app', 'github.com/me/fork', 'github.com/me/backup']);
  });

  it('follows gh repo set-default, lists a repository once and skips folders', () => {
    const output = [line('origin', 'org/app'), 'remote.dotted.name.url git@github.com:Org/App.git', line('fork', 'me/fork'), 'remote.fork.gh-resolved base', 'remote.local.url D:/bare'].join('\r\n');
    expect(reposOfRemotes(output)).toEqual(['github.com/me/fork', 'github.com/org/app']);
    expect(reposOfRemotes('')).toEqual([]);
  });
});
