import { definePart, runSections } from '../part';
import account from './git/account';
import blame from './git/blame';
import conflict from './git/conflict';
import draft from './git/draft';
import local from './git/local';
import manage from './git/manage';
import pr from './git/pr';
import sync from './git/sync';
import tree from './git/tree';
import trust from './git/trust';
import ui from './git/ui';
import worktrees from './git/worktrees';

export default definePart({
  name: 'git',
  summary: 'Git: local repository, branch management, pulling and pushing branches without switching to them, pull requests through gh and their drafts, the GitHub account per workspace, blame, the conflict editor, worktrees, changed files as a tree, and the trust gate for a repository whose own git config defines commands',
  run: (t) => runSections(t, [local, trust, manage, sync, pr, account, ui, blame, conflict, draft, worktrees, tree]),
});
