/** Kept back from the function's own deadline, to build and return an answer after the call ends. */
export const ANSWER_MARGIN_MS = 500;

/**
 * The decision call's budget, cut to what the function has left. Lambda ends a run at its configured timeout,
 * and CloudFront answers that with a 503: a call that outlasts the run never reaches our own 502 or fail-open.
 * `remainingMs` is absent outside Lambda.
 */
export function callBudgetMs(configuredMs: number, remainingMs: number | undefined): number {
  if (remainingMs === undefined) return configuredMs;

  return Math.max(Math.min(configuredMs, remainingMs - ANSWER_MARGIN_MS), 1);
}
