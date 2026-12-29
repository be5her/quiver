import { QuiverError } from './errors';

/**
 * Links into Quiver: `quiver://open/<target>[/<id>]?repo=<host/owner/name>&<params>`. This file knows only what every
 * link shares: its shape, its size and which project it is for. The target and the rest of the parameters belong to
 * the module that registered the target (`links` in `defineModuleUI`), which says what they mean.
 *
 * Any web page can fire a link, so everything in one is untrusted.
 */
export const DEEP_LINK_SCHEME = 'quiver:';

/** Longer links are refused. Windows hands a link over as a command line argument, so it is short of that limit too. */
export const DEEP_LINK_MAX_LENGTH = 4096;

/** The parameters every link may carry; a module cannot use these names for its own. */
export const DEEP_LINK_RESERVED = ['repo', 'workspace'] as const;

export interface DeepLink {
  /** What opens, named like the tab it opens in: `api.request`. */
  target: string;
  id: string | null;
  /** The project by its git remote (`repoKey`), which is the same on every machine. */
  repo: string | null;
  /** The project by its workspace id, for one without a remote: it comes from the folder's path, so only this machine knows it. */
  workspace: string | null;
  /** The target's own parameters, as text; its module checks them. */
  params: Record<string, string>;
}

const TARGET = /^(?=.{3,60}$)[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
const PARAM = /^[a-z][a-z0-9]*$/i;
const CONTROL = /[\u0000-\u001f\u007f]/;
/** The same, but for the line breaks and tabs of a text of several lines; `LinkTarget.lines` says which parameters may have them. */
const CONTROL_IN_LINES = /[\u0000-\u0008\u000b-\u001f\u007f]/;
/** Characters that make the text around them read in another order than it is in. */
export const REORDERING = /[\u202a-\u202e\u2066-\u2069]/;
/** `host/path` as `repoKey` writes it: no spaces and nothing invisible, as Quiver shows it when it has no such project. */
const REPO = /^(?=.{3,300}$)[\w.:[\]-]+(\/[^\s/\p{C}]+)+$/u;

function invalid(why: string): QuiverError {
  return new QuiverError('INVALID_INPUT', `This is not a link Quiver can open: ${why}.`, { reason: 'bad-link' });
}

/** Read a link, or throw INVALID_INPUT saying what is wrong with it. */
export function parseDeepLink(text: string): DeepLink {
  if (text.length > DEEP_LINK_MAX_LENGTH) throw invalid(`it is longer than ${DEEP_LINK_MAX_LENGTH} characters`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid('it is not a URL');
  }
  if (url.protocol !== DEEP_LINK_SCHEME) throw invalid('it does not start with quiver://');
  if (url.hostname.toLowerCase() !== 'open' || url.port || url.username || url.password || url.hash) throw invalid('it does not start with quiver://open/');
  // A browser may add a slash at the end.
  const segments = url.pathname.replace(/^\/|\/$/g, '').split('/');
  if (segments.length > 2) throw invalid('it names more than one item');
  const [target, id] = segments.map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      throw invalid('its address is not encoded properly');
    }
  });
  if (!TARGET.test(target)) throw invalid('it does not say what to open');
  if (id !== undefined && (!id || CONTROL.test(id) || REORDERING.test(id))) throw invalid('the id of its item is not one');
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of url.searchParams) {
    if (!PARAM.test(key)) throw invalid('one of its parameters has no proper name');
    if (key in params) throw invalid(`it gives ${key} twice`);
    if (CONTROL_IN_LINES.test(value)) throw invalid(`${key} holds a control character`);
    // The repository's own check is stricter, and says so.
    if (key !== 'repo' && REORDERING.test(value)) throw invalid(`${key} holds characters that show text in another order`);
    params[key] = value;
  }
  const { repo, workspace, ...own } = params;
  if ((repo && !REPO.test(repo)) || CONTROL.test(repo ?? '') || CONTROL.test(workspace ?? '')) throw invalid('it does not name its project properly');
  return { target, id: id ?? null, repo: repo ? repo.toLowerCase() : null, workspace: workspace || null, params: own };
}

/** Percent-encoded, with the slashes and colons of paths and repositories left readable and nothing in it that ends a link in Markdown. */
function encode(value: string): string {
  return encodeURIComponent(value)
    .replace(/%2F/gi, '/')
    .replace(/%3A/gi, ':')
    .replace(/[()'*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The first parameter that has a line break or a tab and is not one of `lines`. */
export function brokenLinkParam(params: Record<string, string | undefined>, lines: readonly string[] = []): string | null {
  return Object.entries(params).find(([key, value]) => value !== undefined && !lines.includes(key) && CONTROL.test(value))?.[0] ?? null;
}

/** Write a link; parameters that are undefined or empty are left out. */
export function formatDeepLink(link: { target: string; id?: string | null; repo?: string | null; workspace?: string | null; params?: Record<string, string | undefined> }): string {
  const { target, id, repo, workspace, params } = link;
  // An id is one segment of the path, so its slashes are encoded.
  const path = `quiver://open/${target}${id ? `/${encode(id).replace(/\//g, '%2F')}` : ''}`;
  const query = Object.entries({ repo: repo ?? undefined, workspace: workspace ?? undefined, ...params }).flatMap(([key, value]) => (value ? [`${key}=${encode(value)}`] : []));
  return query.length ? `${path}?${query.join('&')}` : path;
}

/** The link in a command line (the program first), where Windows and Linux put it when one is clicked; null when there is none. */
export function deepLinkInArgs(argv: readonly string[]): string | null {
  return argv.slice(1).find((arg) => arg.toLowerCase().startsWith(DEEP_LINK_SCHEME)) ?? null;
}

/**
 * A git remote as links name the repository: `host/path` in lower case, without credentials, port or `.git`, the same
 * for `https://`, `ssh://` and `git@host:` spellings, also of Azure DevOps, whose paths differ between them. Null for a
 * folder or anything else that means nothing on another machine.
 */
export function repoKey(remoteUrl: string): string | null {
  const url = remoteUrl.trim();
  let host: string;
  let path: string;
  if (/^(https?|(git\+)?ssh|git):\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    // git@host:owner/name; one letter before the colon is a Windows drive.
    const scp = /^(?!file:)(?:[^@/\\:]+@)?([\w.-]{2,}):(?!\/\/)(.+)$/i.exec(url);
    if (!scp) return null;
    [, host, path] = scp;
  }
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not encoded: a path may hold a percent sign of its own.
  }
  host = host.toLowerCase();
  path = path.toLowerCase().replace(/^\/+|\/+$/g, '').replace(/\.git$/, '').replace(/\s/g, '%20');
  if (host === 'ssh.github.com' || host === 'www.github.com') host = 'github.com';
  const key = azureKey(host, path) ?? `${host}/${path}`;
  return REPO.test(key) ? key : null;
}

/**
 * Azure DevOps writes one repository as `dev.azure.com/org/project/_git/repo`, `ssh.dev.azure.com/v3/org/project/repo`
 * and, before it was renamed, `org.visualstudio.com/project/_git/repo`; a project's own repository leaves the project
 * out. All of them are `dev.azure.com/org/project/repo` here.
 */
function azureKey(host: string, path: string): string | null {
  const parts = path.split('/');
  if (host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com') return parts.length === 4 && parts[0] === 'v3' ? `dev.azure.com/${parts.slice(1).join('/')}` : null;
  const old = /^([\w-]+)\.visualstudio\.com$/.exec(host);
  if (host !== 'dev.azure.com' && !old) return null;
  const at = parts.indexOf('_git');
  const repo = parts[at + 1];
  if (at < 0 || !repo) return null;
  const before = parts.slice(0, at).filter((part) => part !== 'defaultcollection');
  const [org, project = repo] = old ? [old[1], ...before] : before;
  return org ? `dev.azure.com/${org}/${project}/${repo}` : null;
}

/**
 * The repositories the remotes of a parsed git config (`parseGitConfigText`) name, the one a project is shared as
 * first: what `gh repo set-default` marked, then upstream, github, origin, then the rest. With a fork that is the
 * repository it was forked from, which everyone working on the project has.
 */
export function reposOfRemotes(entries: readonly { key: string; value: string | null }[]): string[] {
  const remotes: { name: string; repo: string }[] = [];
  const marked = new Set<string>();
  for (const { key, value } of entries) {
    if (!value) continue;
    const match = /^remote\.(.+)\.(url|gh-resolved)$/.exec(key);
    if (!match) continue;
    const [, name, field] = match;
    if (field === 'gh-resolved') {
      if (value === 'base') marked.add(name);
      continue;
    }
    const repo = repoKey(value);
    if (repo) remotes.push({ name, repo });
  }
  const rank = (name: string) => (marked.has(name) ? 0 : ['upstream', 'github', 'origin'].indexOf(name) + 1 || 4);
  return [...new Set(remotes.sort((a, b) => rank(a.name) - rank(b.name)).map((r) => r.repo))];
}

/**
 * The first item of `items` for which `matches` resolves true, checking all of them at once. Resolves as soon as every
 * item before a match has resolved false (slower items after it never hold up the answer); if an earlier item still
 * hangs past `slowGraceMs` once a later one matched, the later match wins instead of waiting for an unreachable folder.
 * With `giveUpMs`, null once that long has passed without an answer.
 */
export function firstMatching<T>(items: readonly T[], matches: (item: T) => Promise<boolean>, slowGraceMs = 300, giveUpMs?: number): Promise<T | null> {
  if (items.length === 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const outcomes: (boolean | undefined)[] = new Array(items.length);
    let done = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    // A match that is in its grace by then is given, not dropped.
    const giveUp = giveUpMs === undefined ? undefined : setTimeout(() => finish(items[earliestMatch()] ?? null), giveUpMs);
    const finish = (found: T | null) => {
      if (done) return;
      done = true;
      if (grace) clearTimeout(grace);
      if (giveUp) clearTimeout(giveUp);
      resolve(found);
    };
    const earliestMatch = () => outcomes.findIndex((o) => o === true);
    const check = () => {
      for (let i = 0; i < outcomes.length; i++) {
        if (outcomes[i] === true) return finish(items[i]);
        if (outcomes[i] === undefined) {
          if (!grace && earliestMatch() > i) {
            grace = setTimeout(() => {
              const idx = earliestMatch();
              if (idx >= 0) finish(items[idx]);
            }, slowGraceMs);
            if (typeof grace === 'object' && grace && 'unref' in grace) (grace as { unref(): void }).unref();
          }
          return;
        }
      }
      finish(null);
    };
    items.forEach((item, i) => {
      matches(item).then(
        (ok) => {
          if (done) return;
          outcomes[i] = ok;
          check();
        },
        () => {
          if (done) return;
          outcomes[i] = false;
          check();
        },
      );
    });
  });
}
