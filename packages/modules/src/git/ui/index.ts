import { inject, untracked } from '@angular/core';
import { GitArgSchema } from '@quiver/core';
import { AppState, DeepLinks, HostBridge, defineModuleUI, linkTarget, linkText } from '@quiver/ui';
import { GitBranch } from 'lucide';
import { z } from 'zod';
import { GitActions } from './git-actions';
import { PR_FILTERS, PR_VIEWS, diffLink, diffOfLink, type DiffSource, type GitShowResult } from './git-format';
import { GitStatusItem } from './git-status-item';
import { GitWorktreeActions } from './worktree-actions';

export const gitModuleUI = defineModuleUI({
  id: 'git',
  title: 'Git',
  icon: GitBranch,
  order: 35,
  availability: 'workspace',
  sidebar: () => import('./git-sidebar').then((m) => m.GitSidebar),
  statusItems: [GitStatusItem],
  tabs: {
    'git.diff': () => import('./diff-tab').then((m) => m.GitDiffTab),
    'git.history': () => import('./history-tab').then((m) => m.GitHistoryTab),
    'git.branches': () => import('./branches-tab').then((m) => m.GitBranchesTab),
    'git.prs': () => import('./prs-tab').then((m) => m.GitPrsTab),
    'git.pr': () => import('./pr-tab').then((m) => m.GitPrTab),
    'git.blame': () => import('./blame-tab').then((m) => m.GitBlameTab),
    'git.conflict': () => import('./conflict-tab').then((m) => m.GitConflictTab),
  },
  actions: () => {
    const git = inject(GitActions);
    const worktrees = inject(GitWorktreeActions);
    const app = inject(AppState);
    const hasWorkspace = () => untracked(app.hasWorkspace);
    return [
      { id: 'git.ui.switchBranch', title: 'Switch branch', group: 'Git', keywords: ['checkout', 'git'], run: () => git.switchBranch(), when: hasWorkspace },
      { id: 'git.ui.newBranch', title: 'New branch', group: 'Git', keywords: ['create', 'git'], run: () => git.newBranch(), when: hasWorkspace },
      { id: 'git.ui.commit', title: 'Commit staged changes', group: 'Git', keywords: ['git', 'commit'], run: () => git.commitFromPalette(), when: hasWorkspace },
      { id: 'git.ui.history', title: 'Git history', group: 'Git', keywords: ['log', 'commits'], run: () => git.openHistory(), when: hasWorkspace },
      { id: 'git.ui.branches', title: 'Branches', group: 'Git', keywords: ['git', 'tags', 'clean up', 'delete'], run: () => git.openBranches(), when: hasWorkspace },
      { id: 'git.ui.pullAll', title: 'Pull all branches', group: 'Git', keywords: ['git', 'update', 'fast-forward', 'fetch'], run: () => git.syncBranches(undefined, false), when: hasWorkspace },
      { id: 'git.ui.pullBranch', title: 'Pull a branch', group: 'Git', keywords: ['git', 'update', 'fast-forward', 'other branch'], run: () => git.syncBranchFromPalette(false), when: hasWorkspace },
      { id: 'git.ui.syncBranch', title: 'Sync a branch (pull, then push)', group: 'Git', keywords: ['git', 'push', 'other branch'], run: () => git.syncBranchFromPalette(true), when: hasWorkspace },
      { id: 'git.ui.stash', title: 'Stash changes', group: 'Git', keywords: ['git', 'stash', 'shelve'], run: () => git.stashChanges(), when: hasWorkspace },
      { id: 'git.ui.merge', title: 'Merge branch into current', group: 'Git', keywords: ['git', 'merge'], run: () => git.mergeOrRebaseFromPalette('merge'), when: hasWorkspace },
      { id: 'git.ui.rebase', title: 'Rebase onto', group: 'Git', keywords: ['git', 'rebase'], run: () => git.mergeOrRebaseFromPalette('rebase'), when: hasWorkspace },
      // The same ids as the host commands, which they wrap with the banner's questions.
      { id: 'git.operation.continue', title: 'Continue merge or rebase', group: 'Git', keywords: ['git', 'cherry-pick', 'revert'], run: () => git.operationFromPalette('continue'), when: hasWorkspace },
      { id: 'git.operation.skip', title: 'Skip commit in rebase', group: 'Git', keywords: ['git', 'cherry-pick', 'revert'], run: () => git.operationFromPalette('skip'), when: hasWorkspace },
      { id: 'git.operation.abort', title: 'Abort merge or rebase', group: 'Git', keywords: ['git', 'cherry-pick', 'revert'], run: () => git.operationFromPalette('abort'), when: hasWorkspace },
      { id: 'git.ui.deleteBranch', title: 'Delete branch', group: 'Git', keywords: ['git', 'remove', 'branch'], run: () => git.deleteBranchFromPalette(), when: hasWorkspace },
      { id: 'git.ui.prs', title: 'Open pull requests', group: 'Git', keywords: ['github', 'pr', 'gh'], run: () => git.openPullRequests(), when: hasWorkspace },
      { id: 'git.ui.prsReview', title: 'Pull requests waiting on my review', group: 'Git', keywords: ['github', 'pr', 'review'], run: () => git.openPullRequests({ filter: 'review-requested', view: 'list' }), when: hasWorkspace },
      { id: 'git.ui.prNew', title: 'New pull request', group: 'Git', keywords: ['github', 'pr', 'create'], run: () => git.openPullRequests({ view: 'new' }), when: hasWorkspace },
      { id: 'git.ui.blame', title: 'Blame file', group: 'Git', keywords: ['git', 'blame', 'annotate', 'who changed'], run: () => git.blameFromPalette(), when: hasWorkspace },
      { id: 'git.ui.newWorktree', title: 'New worktree', group: 'Git', keywords: ['git', 'worktree', 'branch', 'folder'], run: () => void worktrees.newWorktree(), when: hasWorkspace },
    ];
  },
  links: () => {
    const git = inject(GitActions);
    const host = inject(HostBridge);
    const links = inject(DeepLinks);
    return {
      'git.pr': linkTarget({
        item: true,
        id: z.string().regex(/^[1-9]\d{0,8}$/, 'it is not the number of a pull request'),
        // The tab takes the title once it has read the pull request.
        params: z.object({ view: z.enum(PR_VIEWS).optional() }),
        open: ({ id }, { view }) => git.openPullRequest({ number: Number(id), title: '' }, view),
        ofTab: (data) => (typeof data['id'] === 'number' ? { id: String(data['id']) } : null),
      }),
      'git.prs': linkTarget({
        item: false,
        params: z.object({ filter: z.enum(PR_FILTERS).optional() }),
        open: (_item, { filter }) => git.openPullRequests(filter ? { filter } : { view: 'list' }),
        ofTab: () => ({}),
      }),
      'git.history': linkTarget({
        item: false,
        params: z.object({ commit: GitArgSchema.optional() }),
        // The whole hash, so the list marks its row, and an answer when this clone does not have the commit.
        find: async (_id, workspaceId, { commit }) => ({ id: commit ? (await host.invoke<GitShowResult>('git.show', { ref: commit, statOnly: true }, workspaceId)).commit.hash : '' }),
        open: ({ id }) => links.openTab({ type: 'git.history', title: 'History', data: { id: 'history', commit: id || undefined } }),
        ofTab: (data) => ({ params: { commit: linkText(data['commit']) } }),
      }),
      'git.branches': linkTarget({
        item: false,
        params: z.object({ filter: z.string().optional() }),
        open: (_item, { filter }) => links.openTab({ type: 'git.branches', title: 'Branches', data: { id: 'branches', filter } }),
        ofTab: (data) => ({ params: { filter: linkText(data['filter']) } }),
      }),
      'git.blame': linkTarget({
        item: false,
        params: z.object({ path: GitArgSchema, ref: GitArgSchema.optional() }),
        open: (_item, { path, ref }) => git.openBlame(path, ref),
        ofTab: ({ path, ref }) => (typeof path === 'string' ? { params: { path, ref: typeof ref === 'string' ? ref : undefined } } : null),
      }),
      'git.diff': linkTarget({
        item: false,
        params: z.object({ commit: GitArgSchema.optional(), from: GitArgSchema.optional(), to: GitArgSchema.optional(), path: GitArgSchema.optional() }).transform(diffOfLink),
        open: (_item, source) => git.openDiff(source),
        ofTab: ({ source }) => {
          const params = diffLink(source as DiffSource | undefined);
          return params && { params };
        },
      }),
    };
  },
});
