import type {
  EdgeMode,
  PaymentInstruction,
  RelayTarget,
  RequestStep,
  ResponseStep,
  StepResult,
} from '../types';
import { withPaymentHeaders } from './payment-response';
import { requestResults, unrunResults } from './plan';
import { canFallBackToOrigin, relayUnavailableResponse } from './relay';

export interface RequestRelayTurn {
  relay: RelayTarget;
  method: string;
  requestSteps: readonly RequestStep[];
  responseSteps: readonly ResponseStep[];
  payment: PaymentInstruction | undefined;
  /** Sends the stepped request to DNA's relay. Absent when this build cannot relay. */
  relayInstead?: () => Promise<Response | null>;
  /** The origin's answer after a failed relay: it runs the response steps and adds the receipt itself. */
  serveOrigin: (requestOutcomes: StepResult[]) => Promise<Response>;
  answerBuilt: (mode: EdgeMode, response: Response, results: StepResult[]) => Response;
  answerRelayed: (response: Response, results: StepResult[]) => Response;
}

/**
 * The answer to a plan that relays in place of the origin, or the request results to go on to the origin with when
 * this build cannot relay and the plan allows the origin: nothing was sent, so any request still can be.
 */
export async function runRequestRelay(
  turn: RequestRelayTurn
): Promise<{ answer: Response } | { results: StepResult[] }> {
  const { relay } = turn;
  const resultsOf = (outcome: StepResult['outcome']): StepResult[] => [
    ...requestResults(turn.requestSteps, outcome),
    ...unrunResults('response', turn.responseSteps),
  ];
  const unavailable = (outcome: StepResult['outcome']) => ({
    answer: turn.answerBuilt('fail-closed', relayUnavailableResponse(turn.payment), resultsOf(outcome)),
  });
  if (turn.relayInstead === undefined) {
    return relay.onFail === 'error'
      ? unavailable('unsupported')
      : { results: requestResults(turn.requestSteps, 'unsupported') };
  }

  const served = await turn.relayInstead();
  if (served !== null) {
    return { answer: turn.answerRelayed(withPaymentHeaders(served, turn.payment), resultsOf('applied')) };
  }

  return canFallBackToOrigin(turn.method, relay)
    ? { answer: await turn.serveOrigin(requestResults(turn.requestSteps, 'failed')) }
    : unavailable('failed');
}
