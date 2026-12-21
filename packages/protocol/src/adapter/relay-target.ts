import type { RelayTarget } from '../types';

export const RELAY_BUDGET_MS = { min: 1_000, max: 60_000, default: 30_000 } as const;

const SERVICE = /^[a-z][a-z0-9-]{0,31}$/;

/** The relay fields of a profile rule or a plan step: a service name, a budget within bounds, a failure route. */
export function parseRelayTarget(raw: Record<string, unknown>): RelayTarget | null {
  if (typeof raw.to !== 'string' || !SERVICE.test(raw.to)) return null;

  const { budgetMs, onFail, carry } = raw;
  if (
    budgetMs !== undefined &&
    (typeof budgetMs !== 'number' ||
      !Number.isInteger(budgetMs) ||
      budgetMs < RELAY_BUDGET_MS.min ||
      budgetMs > RELAY_BUDGET_MS.max)
  ) {
    return null;
  }

  if (onFail !== undefined && onFail !== 'error' && onFail !== 'origin') return null;

  if (carry !== undefined && carry !== 'all') return null;

  return {
    to: raw.to,
    ...(budgetMs === undefined ? {} : { budgetMs }),
    ...(onFail === undefined ? {} : { onFail }),
    ...(carry === undefined ? {} : { carry }),
  };
}
