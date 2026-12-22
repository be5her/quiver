import { describe, expect, it } from 'vitest';
import { RunnerProcRefSchema, RunnerScriptIdSchema, RunnerScriptSchema, RunnerTaskIdSchema, scriptIdOf, scriptRef, scriptTemplate } from './runner';

describe('runner scripts', () => {
  it('have an id that can only name a file and a folder of their own', () => {
    for (const id of ['a', 'clean-up_2', 'f00dfeedf00dfeed']) expect(RunnerScriptIdSchema.safeParse(id).success).toBe(true);
    for (const id of ['', '.', '..', 'a.b', 'a/b', 'a\\b', 'a:b', 'a b', 'x'.repeat(101)]) expect(RunnerScriptIdSchema.safeParse(id).success).toBe(false);
  });

  it('are named script:<id> where runs are, which no task id can be', () => {
    expect(scriptIdOf(scriptRef('abc'))).toBe('abc');
    expect(scriptIdOf('abc')).toBeNull();
    expect(RunnerTaskIdSchema.safeParse(scriptRef('abc')).success).toBe(false);
    expect(RunnerProcRefSchema.safeParse(scriptRef('abc')).success).toBe(true);
    expect(RunnerProcRefSchema.safeParse('a.task').success).toBe(true);
    for (const ref of ['script:', 'other:abc', 'script:a/b', 'script:script:a']) expect(RunnerProcRefSchema.safeParse(ref).success).toBe(false);
  });

  it('take a plain file extension only', () => {
    for (const extension of ['', 'ps1', 'TS']) expect(RunnerScriptSchema.safeParse({ id: 'a', extension }).success).toBe(true);
    for (const extension of ['.ps1', '../x', 'a/b', 'a:b', 'a b']) expect(RunnerScriptSchema.safeParse({ id: 'a', extension }).success).toBe(false);
  });

  it('start from a template in their language', () => {
    expect(scriptTemplate('python')).toContain('print(');
    expect(scriptTemplate('javascript')).toContain('console.log(');
    expect(scriptTemplate('custom')).toContain('echo');
  });
});
