import type { EdgeMode, PaymentInstruction, StepResult } from '../types';
import { withPaymentHeaders } from './payment-response';
import { stepUnavailableResponse, uniformResults, withStepOutcome, type PlannedRelay } from './plan';
import { canFallBackToOrigin, relayUnavailableResponse } from './relay';

export interface RequestRelayTurn {
  relay: PlannedRelay;
  method: string;
  results: StepResult[];
  responseSteps: number;
  payment: PaymentInstruction | undefined;
  /** Sends the stepped request to DNA's relay. Absent when this build cannot relay. */
  relayInstead?: () => Promise<Response | null>;
  /** The origin's answer after a failed relay, carrying these results; it adds the receipt itself. */
  serveOrigin: (results: StepResult[]) => Promise<Response>;
  answerBuilt: (mode: EdgeMode, response: Response, results: StepResult[]) => Response;
  answerRelayed: (response: Response, results: StepResult[]) => Response;
}

/**
 * The answer to a plan that relays in place of the origin, or the request results to go on to the origin with,
 * when this build cannot relay and the step is not `must`. A `must` relay not served answers `step_unavailable`,
 * whatever `onFail` says; any other falls back to the origin only where `canFallBackToOrigin` allows it.
 */
export async function runRequestRelay(
  turn: RequestRelayTurn
): Promise<{ answer: Response } | { results: StepResult[] }> {
  const { relay } = turn;
  const withRelayOutcome = (outcome: StepResult['outcome']): StepResult[] => [
    ...withStepOutcome(turn.results, relay.index, outcome),
    ...uniformResults('response', turn.responseSteps, 'skipped'),
  ];
  if (turn.relayInstead === undefined) {
    if (!relay.must) return { results: withStepOutcome(turn.results, relay.index, 'unsupported') };

    return {
      answer: turn.answerBuilt(
        'fail-closed',
        stepUnavailableResponse(turn.payment),
        withRelayOutcome('unsupported')
      ),
    };
  }

  const served = await turn.relayInstead();
  if (served !== null) {
    return {
      answer: turn.answerRelayed(withPaymentHeaders(served, turn.payment), withRelayOutcome('applied')),
    };
  }

  const failed = withRelayOutcome('failed');
  if (relay.must) {
    return { answer: turn.answerBuilt('fail-closed', stepUnavailableResponse(turn.payment), failed) };
  }

  if (!canFallBackToOrigin(turn.method, relay)) {
    return { answer: turn.answerBuilt('fail-closed', relayUnavailableResponse(turn.payment), failed) };
  }

  return { answer: await turn.serveOrigin(failed) };
}
