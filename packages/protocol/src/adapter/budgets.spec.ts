import { describe, expect, it } from 'vitest';
import type { Profile } from '../types';
import { BUDGET_BOUNDS, decisionBudgets, type SiteBudgets } from './budgets';

const site = (chosen: boolean): SiteBudgets => ({
  timeoutMs: 5_000,
  paymentTimeoutMs: 15_000,
  chosenBySite: { timeoutMs: chosen, paymentTimeoutMs: chosen },
});

const withBudgets = (budgets: Profile['budgets']): Profile => ({
  id: 'p',
  ttlSeconds: 60,
  rules: [],
  budgets,
});

describe('decisionBudgets', () => {
  it('keeps the defaults with no profile', () => {
    expect(decisionBudgets(site(false), null)).toEqual({ timeoutMs: 5_000, paymentTimeoutMs: 15_000 });
  });

  it("takes the profile's budgets within bounds", () => {
    expect(decisionBudgets(site(false), withBudgets({ decisionMs: 3_000, payingMs: 20_000 }))).toEqual({
      timeoutMs: 3_000,
      paymentTimeoutMs: 20_000,
    });
  });

  it('holds a budget near zero at the floor, so the call is not made to fail open', () => {
    expect(decisionBudgets(site(false), withBudgets({ decisionMs: 1, payingMs: 1 }))).toEqual({
      timeoutMs: BUDGET_BOUNDS.decisionMs.min,
      paymentTimeoutMs: BUDGET_BOUNDS.payingMs.min,
    });
  });

  it('holds a long budget at the ceiling, so a visitor is not held', () => {
    expect(decisionBudgets(site(false), withBudgets({ decisionMs: 600_000, payingMs: 600_000 }))).toEqual({
      timeoutMs: BUDGET_BOUNDS.decisionMs.max,
      paymentTimeoutMs: BUDGET_BOUNDS.payingMs.max,
    });
  });

  it('never moves a budget the site set itself', () => {
    expect(decisionBudgets(site(true), withBudgets({ decisionMs: 3_000, payingMs: 20_000 }))).toEqual({
      timeoutMs: 5_000,
      paymentTimeoutMs: 15_000,
    });
  });
});
