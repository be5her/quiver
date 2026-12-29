import { QuiverError, defineCommand, firstMatching, type CommandDefinition, type RecentWorkspace, type WorkspaceInfo } from '@quiver/core';
import { workspaceIdFor } from '@quiver/core/node';
import { z } from 'zod';
import * as local from './local';

// Which project a link (`quiver://…?repo=…`) is for. A workspace id comes from the folder's path, so a link names the
// project by its git remote instead, which everyone who has it cloned shares. Both commands are for the window only.

/** How long the folders asked first may take before the next ones are asked too. */
const SLOW_MS = 300;

/** What `git.repo.find` answers: the folder whose repository has the remote asked for, in the list it is from. */
export interface GitRepoFolders {
  open: WorkspaceInfo[];
  /** Folders opened before and closed since, the latest first. */
  recent: RecentWorkspace[];
  /** When none has it: the paths of those whose drive did not answer or is not there, so one of them may. */
  unanswered: string[];
}

const get = defineCommand({
  id: 'git.repo.get',
  title: 'Repository of this workspace',
  description: "The repository the workspace is shared as (host/owner/name, from its git remotes: the one gh repo set-default marked, upstream, github, origin, then the first), or null without a remote other machines could reach. Links to the workspace's items name it.",
  scope: 'workspace',
  hidden: true,
  input: z.object({}),
  handler: async (_i, ctx): Promise<{ repo: string | null }> => {
    const repos = await local.remoteRepos(ctx.workspace!.path);
    if (!repos) throw new QuiverError('REQUEST_FAILED', `${ctx.workspace!.path} could not be reached, so its git remote is not known. Check that the drive is connected and try again.`);
    return { repo: repos[0] ?? null };
  },
});

const find = defineCommand({
  id: 'git.repo.find',
  title: 'Find the folder of a repository',
  description: 'The open workspace, or else the recent folder, that has the repository (host/owner/name) as one of its git remotes.',
  scope: 'global',
  hidden: true,
  input: z.object({ repo: z.string().min(1), prefer: z.string().nullable().optional() }),
  handler: async ({ repo, prefer }, ctx): Promise<GitRepoFolders> => {
    const wanted = repo.toLowerCase();
    const unanswered: string[] = [];
    const hasRepo = async (folder: { path: string }) => {
      const repos = await local.remoteRepos(folder.path);
      if (!repos) unanswered.push(folder.path);
      return repos?.includes(wanted) ?? false;
    };
    const all = ctx.host.workspaces.list();
    const ids = new Set(all.map((w) => w.id));
    const opened = (w: WorkspaceInfo) => ({ path: w.path, found: { open: [w], recent: [], unanswered: [] } as GitRepoFolders });
    // The workspace on screen first, then the other open ones, then the folders opened before. When one has it, those
    // after it are not touched at all, unless it was slow to answer.
    const stages = [
      all.filter((w) => w.id === prefer).map(opened),
      all.filter((w) => w.id !== prefer).map(opened),
      ctx.host.config
        .get()
        .recentWorkspaces.filter((r) => !ids.has(workspaceIdFor(r.path)))
        .map((r) => ({ path: r.path, found: { open: [], recent: [r], unanswered: [] } as GitRepoFolders })),
    ];
    const asked: { found: GitRepoFolders; matches: Promise<boolean> }[] = [];
    for (const [i, stage] of stages.entries()) {
      if (!stage.length && i < stages.length - 1) continue;
      asked.push(...stage.map(({ path, found }) => ({ found, matches: hasRepo({ path }) })));
      const match = await firstMatching(asked, (a) => a.matches, SLOW_MS, i < stages.length - 1 ? SLOW_MS : undefined);
      if (match) return match.found;
    }
    return { open: [], recent: [], unanswered };
  },
});

export const linkCommands: CommandDefinition[] = [get, find];
