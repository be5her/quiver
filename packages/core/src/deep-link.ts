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

const TARGET = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/i;
const PARAM = /^[a-z][a-z0-9]*$/i;
const CONTROL = /[\u0000-\u001f\u007f]/;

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
  if (url.hostname !== 'open' || url.port || url.username || url.password || url.hash) throw invalid('it does not start with quiver://open/');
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
  if (id !== undefined && (!id || CONTROL.test(id))) throw invalid('the id of its item is not one');
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of url.searchParams) {
    if (!PARAM.test(key)) throw invalid('one of its parameters has no proper name');
    if (key in params) throw invalid(`it gives ${key} twice`);
    if (CONTROL.test(value)) throw invalid(`${key} holds a control character`);
    params[key] = value;
  }
  const { repo, workspace, ...own } = params;
  return { target, id: id ?? null, repo: repo ? repo.toLowerCase() : null, workspace: workspace || null, params: own };
}

/** Percent-encoded, with the slashes and colons of paths and repositories left readable and nothing in it that ends a link in Markdown. */
function encode(value: string): string {
  return encodeURIComponent(value)
    .replace(/%2F/gi, '/')
    .replace(/%3A/gi, ':')
    .replace(/[()'*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Write a link; parameters that are undefined or empty are left out. */
export function formatDeepLink(link: { target: string; id?: string | null; repo?: string | null; workspace?: string | null; params?: Record<string, string | undefined> }): string {
  const { target, id, repo, workspace, params } = link;
  // An id is one segment of the path, so its slashes are encoded.
  const path = `quiver://open/${target}${id ? `/${encode(id).replace(/\//g, '%2F')}` : ''}`;
  const query = Object.entries({ repo: repo ?? undefined, workspace: workspace ?? undefined, ...params }).flatMap(([key, value]) => (value ? [`${key}=${encode(value)}`] : []));
  return query.length ? `${path}?${query.join('&')}` : path;
}

/** The link in a command line, where Windows and Linux put it when one is clicked; null when there is none. */
export function deepLinkInArgs(argv: readonly string[]): string | null {
  return argv.find((arg) => arg.toLowerCase().startsWith(DEEP_LINK_SCHEME)) ?? null;
}

/**
 * A git remote as links name the repository: `host/path` in lower case, without credentials, port or `.git`, the same
 * for `https://`, `ssh://` and `git@host:` spellings. Null for a folder or anything else that means nothing on
 * another machine.
 */
export function repoKey(remoteUrl: string): string | null {
  const url = remoteUrl.trim();
  let host: string;
  let path: string;
  if (/^(https?|ssh|git):\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      path = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
  } else {
    // git@host:owner/name; one letter before the colon is a Windows drive.
    const scp = /^(?:[^@/\\:]+@)?([\w.-]{2,}):(?!\/\/)(.+)$/.exec(url);
    if (!scp) return null;
    [, host, path] = scp;
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!host || !path || CONTROL.test(path)) return null;
  host = host.toLowerCase();
  if (host === 'ssh.github.com' || host === 'www.github.com') host = 'github.com';
  return `${host}/${path.toLowerCase()}`;
}

/**
 * The repositories in `git config --get-regexp` output of `remote.<name>.url` and `remote.<name>.gh-resolved`, the one
 * a project is shared as first: what `gh repo set-default` marked, then upstream, github, origin, then the rest. With
 * a fork that is the repository it was forked from, which everyone working on the project has.
 */
export function reposOfRemotes(configOutput: string): string[] {
  const remotes: { name: string; repo: string }[] = [];
  const marked = new Set<string>();
  for (const line of configOutput.split(/\r?\n/)) {
    const match = /^remote\.(.+)\.(url|gh-resolved) (.+)$/.exec(line);
    if (!match) continue;
    const [, name, key, value] = match;
    if (key === 'gh-resolved') {
      if (value === 'base') marked.add(name);
      continue;
    }
    const repo = repoKey(value);
    if (repo) remotes.push({ name, repo });
  }
  const rank = (name: string) => (marked.has(name) ? 0 : ['upstream', 'github', 'origin'].indexOf(name) + 1 || 4);
  return [...new Set(remotes.sort((a, b) => rank(a.name) - rank(b.name)).map((r) => r.repo))];
}
