import { describe, expect, it } from 'vitest';
import { callBudgetMs } from './call-budget';

describe('callBudgetMs', () => {
  it('keeps the configured budget when the function has more time than that', () => {
    expect(callBudgetMs(500, 30_000)).toBe(500);
  });

  it('cuts a payment budget to what the function has left, less the margin to answer', () => {
    expect(callBudgetMs(15_000, 3_000)).toBe(2_500);
  });

  it('never returns a budget of zero or less', () => {
    expect(callBudgetMs(500, 200)).toBe(1);
  });

  it('keeps the configured budget outside Lambda', () => {
    expect(callBudgetMs(15_000, undefined)).toBe(15_000);
  });
});
