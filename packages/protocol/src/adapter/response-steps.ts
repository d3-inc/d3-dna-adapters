import type { HtmlAnchor, Profile, RelayTarget, ResponseStep, StepResult } from '../types';
import { editableBody, editedHeaders, readWholeBody } from './edit-body';
import { renderTag } from './html-tag';
import { isExemptPath, matchesRequest, type RequestFacts } from './local-rules';
import { mediaTypeOf } from './media-type';
import { applyHeaderStep, conditionHolds, isHeaderStep, isRequiredStep, unrunResults } from './plan';
import { relayedHeaders, type ResponseRelay } from './response-relay';

export interface HtmlInsert {
  at: HtmlAnchor;
  html: string;
}

/** A platform's streaming HTML editor. A build without one reports `html.insert` as unsupported. */
export type HtmlInserter = (response: Response, inserts: readonly HtmlInsert[]) => Response;

export interface ResponseStepPowers {
  /** The request's method: a `HEAD` answer has no body to edit. */
  method: string;
  /** The visitor's scheme and host, which every path a tag names is written with. */
  siteOrigin: string;
  /** True where the platform hands over the body already decoded, whatever its `Content-Encoding` says. */
  decoded: boolean;
  insertHtml?: HtmlInserter;
  /** Null when this build cannot relay: it reports a response relay as unsupported. */
  relay: ResponseRelay | null;
}

interface Draft {
  /** The answer as the steps so far left it. Its headers change in place. */
  answer: Response;
  /** The origin's status and headers, or DNA's after a relay: a header step cannot open a body the origin kept closed. */
  source: Response;
  inserts: HtmlInsert[];
}

/**
 * Each response step whose `when` holds, in order. A protocol switch passes untouched: its socket rides the
 * response, and a rebuilt one would lose it.
 */
export async function applyResponseSteps(
  response: Response,
  steps: readonly ResponseStep[],
  powers: ResponseStepPowers
): Promise<{ response: Response; results: StepResult[] }> {
  if (steps.length === 0) return { response, results: [] };

  if (response.status === 101) {
    return { response, results: unrunResults('response', steps) };
  }

  const draft: Draft = {
    answer: new Response(response.body, response),
    source: headOf(response),
    inserts: [],
  };
  const results: StepResult[] = [];
  for (const [index, step] of steps.entries()) {
    results.push({ phase: 'response', index, outcome: await runStep(step, draft, powers) });
  }

  return { response: withInserts(draft, powers.insertHtml), results };
}

async function runStep(
  step: ResponseStep,
  draft: Draft,
  powers: ResponseStepPowers
): Promise<StepResult['outcome']> {
  if (step.do === 'unread') return 'unsupported';

  if (!conditionHolds(step.when, draft.answer)) return 'skipped';

  if (isHeaderStep(step)) {
    applyHeaderStep(draft.answer.headers, step);
    return 'applied';
  }

  const editable = editableBody(draft.source, powers.method, powers.decoded);
  if (step.do === 'relay') return editable ? relayAnswer(step, draft, powers.relay) : 'skipped';

  if (!powers.insertHtml) return 'unsupported';

  const isPage = mediaTypeOf(draft.source.headers.get('content-type')) === 'text/html';
  if (!editable || !isPage || draft.answer.body === null) return 'skipped';

  draft.inserts.push({ at: step.at, html: renderTag(step, powers.siteOrigin) });
  return 'applied';
}

/** Serves what DNA makes of the answer. Until DNA has answered, the origin's own bytes are kept to serve instead. */
async function relayAnswer(
  target: RelayTarget,
  draft: Draft,
  relay: ResponseRelay | null
): Promise<StepResult['outcome']> {
  if (relay === null) return 'unsupported';

  if (!relay.mayShare(target, draft.source)) return 'skipped';

  const read = await readWholeBody(draft.answer);
  if ('untouched' in read) {
    draft.answer = new Response(read.untouched, draft.answer);
    return 'failed';
  }

  const served = await relay.send(target, draft.source, read.bytes);
  if (served === null) {
    draft.answer = withBytes(draft.answer, read.bytes);
    return 'failed';
  }

  draft.answer = new Response(served.body, {
    status: served.status,
    statusText: served.statusText,
    headers: relayedHeaders(editedHeaders(draft.answer.headers), served.headers),
  });
  draft.source = headOf(draft.answer);
  return 'applied';
}

function withInserts({ answer, inserts }: Draft, insertHtml: HtmlInserter | undefined): Response {
  if (inserts.length === 0 || !insertHtml || answer.body === null) return answer;

  return insertHtml(
    new Response(answer.body, {
      status: answer.status,
      statusText: answer.statusText,
      headers: editedHeaders(answer.headers),
    }),
    inserts
  );
}

/** An empty body stays absent: a status that allows none refuses even an empty one. */
function withBytes(answer: Response, bytes: Uint8Array<ArrayBuffer>): Response {
  return new Response(bytes.byteLength === 0 ? null : bytes, answer);
}

/** Status and headers as they stand now, without the body. */
function headOf(response: Response): Response {
  return new Response(null, { status: response.status, headers: response.headers });
}

/** The profile's standing steps for this request, in profile order. Well-known pages are never edited. */
export function standingStepsFor(profile: Profile | null, facts: RequestFacts): ResponseStep[] {
  if (facts.path === null || isExemptPath(facts.path)) return [];

  return (profile?.standing ?? [])
    .filter((entry) => matchesRequest(entry.match, facts))
    .flatMap((entry) => entry.response);
}

/** Whether a required step could not run or apply, which turns the answer into a 502. */
export function requiredStepFailed(steps: readonly ResponseStep[], results: readonly StepResult[]): boolean {
  return results.some(
    ({ index, outcome }) =>
      (outcome === 'unsupported' || outcome === 'failed') &&
      steps[index] !== undefined &&
      isRequiredStep(steps[index])
  );
}
