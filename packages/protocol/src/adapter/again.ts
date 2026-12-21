import type { ClientDecision } from '../types';
import { BUDGET_BOUNDS, type DecisionBudgets } from './budgets';

/** A second `again` in a row: the worker asked twice, so the call is treated as failed rather than looped. */
export class RepeatedAgainError extends Error {
  constructor() {
    super('the decision asked for another call twice in a row');
  }
}

/** How long the one extra call may take, or null when the decision is final. Only a pass asks again. */
export function againBudgetMs(
  decision: ClientDecision,
  paying: boolean,
  budgets: DecisionBudgets
): number | null {
  if (decision.again === undefined || decision.action !== 'pass' || decision.payment !== undefined) {
    return null;
  }

  const bounds = paying ? BUDGET_BOUNDS.payingMs : BUDGET_BOUNDS.decisionMs;
  const fallback = paying ? budgets.paymentTimeoutMs : budgets.timeoutMs;
  const raw = decision.again;
  const asked =
    raw !== null && typeof raw === 'object' && typeof (raw as { budgetMs?: unknown }).budgetMs === 'number'
      ? (raw as { budgetMs: number }).budgetMs
      : fallback;
  return Number.isFinite(asked) ? Math.min(Math.max(Math.round(asked), bounds.min), bounds.max) : fallback;
}

/**
 * The first decision, or the answer to the one extra call it asked for. `callAgain` rebuilds the payload with the
 * profile the first answer carried. A second `again` throws, so the caller's failed-call path answers.
 */
export async function decideAllowingOneAgain(
  first: ClientDecision,
  budgetMs: (decision: ClientDecision) => number | null,
  callAgain: (budgetMs: number) => Promise<ClientDecision>
): Promise<ClientDecision> {
  const budget = budgetMs(first);
  if (budget === null) return first;

  const second = await callAgain(budget);
  if (budgetMs(second) !== null) throw new RepeatedAgainError();

  return second;
}
