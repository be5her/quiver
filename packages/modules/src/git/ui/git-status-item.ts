import { Component, computed, inject } from '@angular/core';
import type { GitAccountInfo, GitStatus } from '@quiver/core';
import { AppState, Icon, invokeResource } from '@quiver/ui';
import { ArrowDown, ArrowUp, FolderGit2, GitBranch, ShieldAlert, UserRound } from 'lucide';
import { errorReason } from './git-format';
import { injectGitChanged } from './git-events';

/**
 * The status bar's branch: the current branch (or the detached commit) with ahead and behind, and the GitHub account
 * the workspace chose, if any; a click opens Git. Nothing outside a repository.
 */
@Component({
  selector: 'q-git-status-item',
  imports: [Icon],
  template: `
    @if (untrusted()) {
      <button type="button" class="flex items-center gap-1 min-w-0 text-warning hover:text-fg" data-testid="git-status-untrusted" title="This repository's own git config defines commands git would run. Click to review them and trust the repository in Git." (click)="open()">
        <svg [qIcon]="icons.ShieldAlert" class="size-3 shrink-0"></svg><span class="truncate">untrusted git config</span>
      </button>
    }
    @if (current(); as s) {
      <button type="button" class="flex items-center gap-1 min-w-0 hover:text-fg" data-testid="git-status-item" [attr.data-branch]="s.branch" [attr.data-worktree]="s.worktree?.linked ? s.worktree.mainPath : null" [attr.data-ahead]="s.ahead" [attr.data-behind]="s.behind" [title]="title()" (click)="open()">
        @if (s.worktree?.linked) {
          <svg [qIcon]="icons.FolderGit2" class="size-3 shrink-0 text-accent" data-testid="git-status-worktree"></svg>
        } @else {
          <svg [qIcon]="icons.GitBranch" class="size-3 shrink-0"></svg>
        }
        <span class="truncate max-w-48 font-mono">{{ s.branch ?? s.head?.slice(0, 7) ?? 'no commits' }}</span>
        @if (s.operation) {
          <span class="text-warning">{{ s.operation }}</span>
        }
        @if (s.ahead) {
          <span class="flex items-center shrink-0"><svg [qIcon]="icons.ArrowUp" class="size-3"></svg>{{ s.ahead }}</span>
        }
        @if (s.behind) {
          <span class="flex items-center shrink-0"><svg [qIcon]="icons.ArrowDown" class="size-3"></svg>{{ s.behind }}</span>
        }
        @if (account(); as login) {
          <span class="flex items-center gap-0.5 min-w-0 text-accent" data-testid="git-status-account"><svg [qIcon]="icons.UserRound" class="size-3 shrink-0"></svg><span class="truncate max-w-32">{{ login }}</span></span>
        }
      </button>
    }
  `,
  host: { class: 'contents' },
})
export class GitStatusItem {
  private readonly app = inject(AppState);
  protected readonly icons = { ArrowDown, ArrowUp, FolderGit2, GitBranch, ShieldAlert, UserRound };
  // Only the branch: git leaves out the untracked files and submodules, the bulk of a status in a big repository.
  private readonly status = invokeResource<GitStatus>('git.status', () => ({ files: false }));
  /** The status of the workspace on screen; nothing while another's is the latest, or outside a repository. */
  protected readonly current = computed(() => (this.status.currentError() ? undefined : this.status.current()));
  /** Git is not run here until the repository is trusted (the Git sidebar shows what and offers it). */
  protected readonly untrusted = computed(() => errorReason(this.status.currentError()) === 'untrusted-git-config');
  // The chosen account only: listing gh's accounts would cost a network call per account.
  private readonly accountInfo = invokeResource<GitAccountInfo>('git.account.get', () => ({ accounts: false }), { refreshOnState: ['git.githubAccount'], enabled: () => Boolean(this.current()) });
  protected readonly account = computed(() => this.accountInfo.current()?.account ?? null);
  protected readonly title = computed(() => {
    const s = this.current();
    if (!s) return '';
    const where = s.branch ? `On ${s.branch}` : `Detached at ${s.head?.slice(0, 7) ?? 'no commit'}`;
    const tracking = s.upstream ? `tracking ${s.upstream}: ${s.ahead} ahead, ${s.behind} behind` : 'no upstream';
    const worktree = s.worktree?.linked ? `In a linked worktree of ${s.worktree.mainPath}` : '';
    const account = this.account() ? `Git and gh run as ${this.account()} on github.com` : '';
    return [where, tracking, worktree, s.operation ? `A ${s.operation} is in progress` : '', account, 'Click to open Git'].filter(Boolean).join('\n');
  });

  constructor() {
    // The host's repository watcher announces commits, checkouts and fetches; edits to working files do not move the branch.
    injectGitChanged((p) => {
      if (p.reason === 'status' || p.reason === 'branches') this.status.reload();
    });
  }

  protected open(): void {
    this.app.setActiveModule('git');
  }
}
