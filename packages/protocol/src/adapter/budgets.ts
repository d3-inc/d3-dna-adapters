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
    timeoutMs: site.chosenBySite.timeoutMs
      ? site.timeoutMs
      : bounded(profile?.budgets?.decisionMs, BUDGET_BOUNDS.decisionMs, site.timeoutMs),
    paymentTimeoutMs: site.chosenBySite.paymentTimeoutMs
      ? site.paymentTimeoutMs
      : bounded(profile?.budgets?.payingMs, BUDGET_BOUNDS.payingMs, site.paymentTimeoutMs),
  };
}

function bounded(value: number | undefined, bounds: { min: number; max: number }, fallback: number): number {
  return value === undefined ? fallback : Math.min(Math.max(value, bounds.min), bounds.max);
}
