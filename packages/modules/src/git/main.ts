import { defineModule, scrubDeep, type CommandContext, type CommandDefinition } from '@quiver/core';
import { asWorkspaceAccount } from './account';
import { accountCommands } from './commands-account';
import { blameCommands } from './commands-blame';
import { conflictCommands } from './commands-conflict';
import { draftCommands } from './commands-draft';
import { linkCommands } from './commands-link';
import { localCommands, localLifecycle } from './commands-local';
import { manageCommands } from './commands-manage';
import { prCommands } from './commands-pr';
import { syncCommands } from './commands-sync';
import { worktreeCommands } from './commands-worktree';
import { withGitWorkspace } from './local';

/**
 * The commands, each with its workspace known to every git it starts, for the trust gate (local.ts): the handler and
 * everything the registry calls before it (`actions.of`, a `mutating` function, `beforeApproval`), which run git too
 * (git.discard's action is read from a status).
 */
export function asWorkspaceGit(commands: CommandDefinition[]): CommandDefinition[] {
  const inWorkspace =
    <I, R>(fn: (input: I, ctx: CommandContext) => R) =>
    (input: I, ctx: CommandContext): R =>
      ctx.workspace ? withGitWorkspace(ctx.workspace, ctx.host, () => fn(input, ctx)) : fn(input, ctx);
  return commands.map((command) => ({
    ...command,
    handler: inWorkspace(command.handler),
    ...(typeof command.mutating === 'function' ? { mutating: inWorkspace(command.mutating) } : {}),
    ...(command.beforeApproval ? { beforeApproval: inWorkspace(command.beforeApproval) } : {}),
    ...(command.actions ? { actions: { ...command.actions, of: inWorkspace(command.actions.of) } } : {}),
  }));
}

/**
 * What agents read of git: every string of a result with the credentials of the URLs in it masked. A remote URL can
 * hold a token or a password (`https://user:token@host/repo.git`), and git's own output names it (fetch, pull, push,
 * a remote branch's message). Errors get the same from the registry.
 */
export function asAgentScrubbed(commands: CommandDefinition[]): CommandDefinition[] {
  return commands.map((command) => (command.redact ? command : { ...command, redact: (result: unknown) => scrubDeep(result) }));
}

export const gitModule = defineModule({
  id: 'git',
  // Every command runs as the GitHub account its workspace chose (account.ts), down to each git and gh it starts,
  // and the trust gate knows the workspace whose approval it checks.
  commands: asAgentScrubbed(asWorkspaceGit(asWorkspaceAccount([...accountCommands, ...localCommands, ...syncCommands, ...manageCommands, ...prCommands, ...draftCommands, ...blameCommands, ...conflictCommands, ...worktreeCommands, ...linkCommands]))),
  ...localLifecycle,
});
