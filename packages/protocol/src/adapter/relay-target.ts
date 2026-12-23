import type { RelayTarget } from '../types';

export const RELAY_BUDGET_MS = { min: 1_000, max: 60_000, default: 30_000 } as const;

const SERVICE = /^[a-z][a-z0-9-]{0,31}$/;

/** The relay fields of a profile rule or a plan step: a service name, a budget within bounds, a failure route. */
export function parseRelayTarget(raw: Record<string, unknown>): RelayTarget | null {
  const { to, budgetMs, onFail, carry } = raw;
  if (typeof to !== 'string' || !SERVICE.test(to)) return null;

  if (budgetMs !== undefined && !isRelayBudget(budgetMs)) return null;

  if (onFail !== undefined && onFail !== 'error' && onFail !== 'origin') return null;

  if (carry !== undefined && carry !== 'all') return null;

  return {
    to,
    ...(budgetMs === undefined ? {} : { budgetMs }),
    ...(onFail === undefined ? {} : { onFail }),
    ...(carry === undefined ? {} : { carry }),
  };
}

function isRelayBudget(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= RELAY_BUDGET_MS.min &&
    value <= RELAY_BUDGET_MS.max
  );
}
