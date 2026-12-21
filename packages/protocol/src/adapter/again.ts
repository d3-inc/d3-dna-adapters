import type { ClientDecision } from '../types';
import { BUDGET_BOUNDS, type DecisionBudgets, type SiteBudgets } from './budgets';

/** A second `again` in a row: the worker asked twice, so the call is treated as failed rather than looped. */
export class RepeatedAgainError extends Error {
  constructor() {
    super('the decision asked for another call twice in a row');
  }
}

/** Only a pass without a payment asks again, and only with an object: `true` or `null` is not an `again`. */
export function asksAgain(decision: ClientDecision): boolean {
  const { again } = decision;
  return (
    again !== null &&
    typeof again === 'object' &&
    !Array.isArray(again) &&
    decision.action === 'pass' &&
    decision.payment === undefined
  );
}

/** How long the one extra call may take: the budget asked for, within the request kind's bounds, unless the site set its own. */
export function againBudgetMs(
  decision: ClientDecision,
  paying: boolean,
  budgets: DecisionBudgets,
  chosenBySite: SiteBudgets['chosenBySite']
): number {
  const own = paying ? budgets.paymentTimeoutMs : budgets.timeoutMs;
  if (paying ? chosenBySite.paymentTimeoutMs : chosenBySite.timeoutMs) return own;

  const asked = (decision.again as { budgetMs?: unknown }).budgetMs;
  if (typeof asked !== 'number' || !Number.isFinite(asked)) return own;

  const bounds = paying ? BUDGET_BOUNDS.payingMs : BUDGET_BOUNDS.decisionMs;
  return Math.min(Math.max(Math.round(asked), bounds.min), bounds.max);
}

/**
 * The first decision, or the answer to the one extra call it asked for. `callAgain` takes the profile the first
 * answer carried and rebuilds the call under it. A second `again` throws, so the caller's failed-call path answers.
 */
export async function decideAllowingOneAgain(
  first: ClientDecision,
  callAgain: () => Promise<ClientDecision>
): Promise<ClientDecision> {
  if (!asksAgain(first)) return first;

  const second = await callAgain();
  if (asksAgain(second)) throw new RepeatedAgainError();

  return second;
}
