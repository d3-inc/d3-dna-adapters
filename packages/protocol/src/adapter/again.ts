import type { ClientDecision, NamedValues, Profile } from '../types';
import { BUDGET_BOUNDS, budgetMs, decisionBudgets, type DecisionBudgets, type SiteBudgets } from './budgets';
import { presentsProfileCredential } from './credentials';
import type { RequestFacts } from './local-rules';
import type { ProfileStore } from './profile-store';
import { profileAsksForBody } from './send-body';
import { againAsksForValues } from './send-values';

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

/** What the answer needs that the call did not carry. A name this build does not know is not sent. */
export function againAsksForBody(decision: ClientDecision): boolean {
  const { send } = decision.again as { send?: unknown };
  return Array.isArray(send) && send.includes('body');
}

/** How long the one extra call may take: the budget asked for, within the request kind's bounds, unless the site set its own. */
export function againBudgetMs(
  decision: ClientDecision,
  paying: boolean,
  budgets: DecisionBudgets,
  chosenBySite: SiteBudgets['chosenBySite']
): number {
  const asked = (decision.again as { budgetMs?: unknown }).budgetMs;
  return budgetMs(
    paying
      ? { ms: budgets.paymentTimeoutMs, chosenBySite: chosenBySite.paymentTimeoutMs }
      : { ms: budgets.timeoutMs, chosenBySite: chosenBySite.timeoutMs },
    typeof asked === 'number' && Number.isFinite(asked) ? Math.round(asked) : undefined,
    paying ? BUDGET_BOUNDS.payingMs : BUDGET_BOUNDS.decisionMs
  );
}

export interface AgainInput {
  profiles: Pick<ProfileStore, 'takeFromDecision' | 'current'>;
  host: string;
  facts: RequestFacts;
  settings: SiteBudgets;
  paying: boolean;
}

export interface AgainTerms {
  profile: Profile | null;
  paying: boolean;
  budgetMs: number;
  sendBody: boolean;
  /** What this one call adds to the values the profile names. */
  sendValues: NamedValues;
}

/** `decideAllowingOneAgain` under the profile the first answer carried, which may make the request pay. */
export function decideWithOneAgain(
  first: ClientDecision,
  input: AgainInput,
  callAgain: (terms: AgainTerms) => Promise<ClientDecision>
): Promise<ClientDecision> {
  return decideAllowingOneAgain(first, () => callAgain(againTerms(first, input)));
}

function againTerms(first: ClientDecision, input: AgainInput): AgainTerms {
  const now = Date.now();
  input.profiles.takeFromDecision(input.host, first.profile, now);
  const profile = input.profiles.current(input.host, now);
  const paying = input.paying || presentsProfileCredential(profile, input.facts);
  const budgets = decisionBudgets(input.settings, profile);
  return {
    profile,
    paying,
    budgetMs: againBudgetMs(first, paying, budgets, input.settings.chosenBySite),
    sendBody: againAsksForBody(first) || profileAsksForBody(profile, input.facts),
    sendValues: againAsksForValues(first),
  };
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
