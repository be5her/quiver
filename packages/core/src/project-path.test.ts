import { describe, expect, it } from 'vitest';
import { pathSegmentKey, projectPathRefusal } from './project-path';

describe('projectPathRefusal', () => {
  it('lets a path inside the project through, a folder named like ..cache too', () => {
    expect(projectPathRefusal('src/a.json')).toBeNull();
    expect(projectPathRefusal('..cache/x')).toBeNull();
    expect(projectPathRefusal('docs\\.github\\x.md')).toBeNull();
    expect(projectPathRefusal('.gitignore')).toBeNull();
    expect(projectPathRefusal('.quiverrc')).toBeNull();
  });

  it('refuses the folder itself, .. and other roots', () => {
    expect(projectPathRefusal('')).toContain('project folder itself');
    expect(projectPathRefusal('..')).toContain('outside');
    expect(projectPathRefusal('../x')).toContain('outside');
    expect(projectPathRefusal('..\\x')).toContain('outside');
    expect(projectPathRefusal('/etc/passwd')).toContain('outside');
    expect(projectPathRefusal('D:\\x')).toContain('outside');
  });

  it('refuses .git and .quiver at any depth, however spelled', () => {
    for (const rel of ['.git', '.git/hooks/pre-commit', '.GIT/config', '.git /config', '.Git./x', 'sub/.git/config', '.quiver/mcp-servers/x.json', '.quiver./local/secrets.json', '.QUIVER/local/x', '.quiver  /x', 'a\\.quiver\\b']) {
      expect(projectPathRefusal(rel), rel).toMatch(/inside \.(git|quiver)/);
    }
  });

  it('refuses an alternate data stream on Windows only', () => {
    expect(projectPathRefusal('a.txt:hidden', { windows: true })).toContain('alternate data stream');
    expect(projectPathRefusal('dir/x:$DATA', { windows: true })).toContain('alternate data stream');
    expect(projectPathRefusal('a.txt:hidden', { windows: false })).toBeNull();
  });

  it('folds a segment the way Win32 opens it', () => {
    expect(pathSegmentKey('.Quiver. . ')).toBe('.quiver');
    expect(pathSegmentKey('.git')).toBe('.git');
  });
});
