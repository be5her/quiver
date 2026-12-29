import { defineCommand, firstMatching, type CommandDefinition, type RecentWorkspace, type WorkspaceInfo } from '@quiver/core';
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
  input: z.object({ repo: z.string().min(1), prefer: z.string().nullable().optional() }),
  handler: async ({ repo, prefer }, ctx): Promise<GitRepoFolders> => {
    const wanted = repo.toLowerCase();
    const hasRepo = async (folder: { path: string }) => (await local.remoteRepos(folder.path)).includes(wanted);
    const all = ctx.host.workspaces.list();
    // Check the workspace on screen first: when it matches, no other folder needs to be touched at all.
    const preferred = prefer ? all.find((w) => w.id === prefer) : undefined;
    if (preferred && (await hasRepo(preferred))) return { open: [preferred], recent: [] };
    const others = preferred ? all.filter((w) => w.id !== preferred.id) : all;
    const openMatch = await firstMatching(others, hasRepo);
    if (openMatch) return { open: [openMatch], recent: [] };
    // The folders opened before are only looked at when no open one will do.
    const ids = new Set(all.map((w) => w.id));
    const recentMatch = await firstMatching(
      ctx.host.config.get().recentWorkspaces.filter((r) => !ids.has(workspaceIdFor(r.path))),
      hasRepo,
    );
    return { open: [], recent: recentMatch ? [recentMatch] : [] };
  },
});

export const linkCommands: CommandDefinition[] = [get, find];
