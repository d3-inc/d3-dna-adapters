import type { Profile } from '../types';

/** How far DNA may move each budget. Too short and every call fails open; too long and a visitor waits. */
export const BUDGET_BOUNDS = {
  decisionMs: { min: 1_000, max: 10_000 },
  payingMs: { min: 5_000, max: 25_000 },
} as const;

export interface DecisionBudgets {
  timeoutMs: number;
  paymentTimeoutMs: number;
}

export interface SiteBudgets extends DecisionBudgets {
  /** Which of the two the site set itself; a value the site set is never moved. */
  chosenBySite: { timeoutMs: boolean; paymentTimeoutMs: boolean };
}

export function decisionBudgets(site: SiteBudgets, profile: Profile | null): DecisionBudgets {
  return {
    timeoutMs: budgetMs(
      { ms: site.timeoutMs, chosenBySite: site.chosenBySite.timeoutMs },
      profile?.budgets?.decisionMs,
      BUDGET_BOUNDS.decisionMs
    ),
    paymentTimeoutMs: budgetMs(
      { ms: site.paymentTimeoutMs, chosenBySite: site.chosenBySite.paymentTimeoutMs },
      profile?.budgets?.payingMs,
      BUDGET_BOUNDS.payingMs
    ),
  };
}

/** A value the site chose wins; otherwise DNA's ask, within bounds, or the site's default when DNA asked nothing. */
export function budgetMs(
  own: { ms: number; chosenBySite: boolean },
  askedMs: number | undefined,
  bounds: { min: number; max: number }
): number {
  if (own.chosenBySite || askedMs === undefined) return own.ms;

  return Math.min(Math.max(askedMs, bounds.min), bounds.max);
}
