import { describe, expect, it } from 'vitest';
import { performanceMask } from './cores.mjs';

describe('performanceMask', () => {
  it('picks the threads of the performance cores, which are numbered first', () => {
    expect(performanceMask(10, 16)).toBe(0xfff); // 6 performance, 4 efficiency
    expect(performanceMask(14, 20)).toBe(0xfff); // 6 performance, 8 efficiency
    expect(performanceMask(24, 32)).toBe(0xffff); // 8 performance, 16 efficiency
  });

  it('leaves a processor with one kind of core alone, with or without two threads per core', () => {
    expect(performanceMask(8, 16)).toBe(0);
    expect(performanceMask(8, 8)).toBe(0);
    expect(performanceMask(2, 4)).toBe(0);
  });

  it('leaves one it cannot tell or that has too many processors for a mask alone', () => {
    expect(performanceMask(NaN, NaN)).toBe(0);
    expect(performanceMask(0, 0)).toBe(0);
    expect(performanceMask(40, 60)).toBe(0);
  });
});
