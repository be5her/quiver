import { defineCommand, type CommandDefinition, type RecentWorkspace, type WorkspaceInfo } from '@quiver/core';
import { workspaceIdFor } from '@quiver/core/node';
import { z } from 'zod';
import * as local from './local';

// Which project a link (`quiver://…?repo=…`) is for. A workspace id comes from the folder's path, so a link names the
// project by its git remote instead, which everyone who has it cloned shares. Both commands are for the window only.

/** What `git.repo.find` answers: the folders whose repository has the remote asked for. */
export interface GitRepoFolders {
  open: WorkspaceInfo[];
  /** Folders opened before and closed since, the latest first. */
  recent: RecentWorkspace[];
}

const get = defineCommand({
  id: 'git.repo.get',
  title: 'Repository of this workspace',
  description: "The repository the workspace is shared as (host/owner/name, from its git remotes: the one gh repo set-default marked, upstream, github, origin, then the first), or null without a remote other machines could reach. Links to the workspace's items name it.",
  scope: 'workspace',
  hidden: true,
  input: z.object({}),
  handler: async (_i, ctx): Promise<{ repo: string | null }> => ({ repo: (await local.remoteRepos(ctx.workspace!.path))[0] ?? null }),
});

const find = defineCommand({
  id: 'git.repo.find',
  title: 'Find the folders of a repository',
  description: 'The open workspaces and the recent folders that have the repository (host/owner/name) as one of their git remotes.',
  scope: 'global',
  hidden: true,
  input: z.object({ repo: z.string().min(1) }),
  handler: async ({ repo }, ctx): Promise<GitRepoFolders> => {
    const wanted = repo.toLowerCase();
    const matching = async <T extends { path: string }>(folders: T[]): Promise<T[]> => {
      const has = await Promise.all(folders.map(async (f) => (await local.remoteRepos(f.path)).includes(wanted)));
      return folders.filter((_, i) => has[i]);
    };
    const all = ctx.host.workspaces.list();
    const open = await matching(all);
    // The folders opened before are only looked at when no open one will do.
    if (open.length) return { open, recent: [] };
    const ids = new Set(all.map((w) => w.id));
    return { open, recent: await matching(ctx.host.config.get().recentWorkspaces.filter((r) => !ids.has(workspaceIdFor(r.path)))) };
  },
});

export const linkCommands: CommandDefinition[] = [get, find];
