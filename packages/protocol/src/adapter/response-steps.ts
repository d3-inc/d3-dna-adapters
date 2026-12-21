import type { HtmlAnchor, Profile, ResponseStep, StepResult } from '../types';
import { applyJsonPatch, editableBody, editedHeaders, readEditableText, renderTag } from './edit-body';
import { isExemptPath, matchesRequest, type RequestFacts } from './local-rules';
import { applyHeaderStep, conditionHolds, uniformResults } from './plan';

// Text a visitor reads; never script, style or a framework's component stream.
const APPENDABLE_TEXT: ReadonlySet<string> = new Set(['text/plain', 'text/markdown', 'text/csv']);

export interface HtmlInsert {
  at: HtmlAnchor;
  html: string;
}

/** A platform's streaming HTML editor. A build without one reports `html.insert` as unsupported. */
export type HtmlInserter = (response: Response, inserts: readonly HtmlInsert[]) => Response;

export interface ResponseStepPowers {
  /** The request's method: a `HEAD` answer has no body to edit. */
  method: string;
  /** True where the platform hands over the body already decoded, whatever its `Content-Encoding` says. */
  decoded: boolean;
  insertHtml?: HtmlInserter;
}

interface Draft {
  status: number;
  statusText: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  edited: boolean;
}

/**
 * Each response step whose `when` holds, in order. Body edits read at most 4 MiB, and pass anything larger untouched.
 * A protocol switch passes untouched: its socket rides the response, and a rebuilt one would lose it.
 */
export async function applyResponseSteps(
  response: Response,
  steps: readonly ResponseStep[],
  powers: ResponseStepPowers
): Promise<{ response: Response; results: StepResult[] }> {
  if (steps.length === 0) return { response, results: [] };

  if (response.status === 101) {
    return { response, results: uniformResults('response', steps.length, 'skipped') };
  }

  const draft: Draft = {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
    body: response.body,
    edited: false,
  };
  // Read from the origin's own headers, so an earlier header step cannot open a body the origin kept closed.
  const origin = new Response(null, { status: response.status, headers: response.headers });
  const inserts: HtmlInsert[] = [];
  const results: StepResult[] = [];
  for (const [index, step] of steps.entries()) {
    const outcome = await runStep(step, draft, origin, inserts, powers);
    results.push({ phase: 'response', index, outcome });
  }

  let out = responseOf(draft);
  if (inserts.length > 0 && powers.insertHtml) {
    out = powers.insertHtml(
      new Response(out.body, { status: out.status, statusText: out.statusText, headers: editedHeaders(out) }),
      inserts
    );
  }

  return { response: out, results };
}

async function runStep(
  step: ResponseStep,
  draft: Draft,
  origin: Response,
  inserts: HtmlInsert[],
  powers: ResponseStepPowers
): Promise<StepResult['outcome']> {
  if (step.do === 'relay' || !conditionHolds(step.when, responseOf(draft, false))) return 'skipped';

  if (step.do === 'header.set' || step.do === 'header.append' || step.do === 'header.remove') {
    applyHeaderStep(draft.headers, step);
    return 'applied';
  }

  if (step.do === 'html.insert' && !powers.insertHtml) return 'unsupported';

  const kind = mediaTypeOf(origin.headers);
  const editable = draft.body !== null && editableBody(origin, powers.method, powers.decoded);
  if (step.do === 'html.insert') {
    if (!editable || kind !== 'text/html') return 'skipped';

    inserts.push({ at: step.at, html: renderTag(step) });
    return 'applied';
  }

  const fits = step.do === 'json.patch' ? isJsonType(kind) : APPENDABLE_TEXT.has(kind);
  if (!editable || !fits) return 'skipped';

  const read = await readEditableText(responseOf(draft));
  if ('untouched' in read) {
    draft.body = read.untouched;
    return 'failed';
  }

  const edited = editedText(read.text, step);
  draft.body = new Response(edited ?? read.bytes).body;
  if (edited === null) return 'failed';

  draft.edited = true;
  return 'applied';
}

/** The edited body, or null when the edit cannot apply; a document too deep to copy or write counts as one. */
function editedText(text: string, step: ResponseStep): string | null {
  try {
    if (step.do === 'json.patch') return patched(text, step.ops);

    return step.do === 'text.append' ? appended(text, step) : null;
  } catch {
    return null;
  }
}

function patched(text: string, ops: Parameters<typeof applyJsonPatch>[1]): string | null {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return null;
  }

  const result = applyJsonPatch(document, ops);
  return result === null ? null : JSON.stringify(result);
}

function appended(text: string, step: { at: 'start' | 'end'; text: string }): string {
  return step.at === 'start'
    ? `${step.text}\n${text}`
    : `${text}${text.endsWith('\n') ? '' : '\n'}${step.text}\n`;
}

/** `consume` false peeks at status and headers only, leaving the body with the draft. */
function responseOf(draft: Draft, consume = true): Response {
  const headers = draft.edited ? withoutRepresentation(draft.headers) : draft.headers;
  return new Response(consume ? draft.body : null, {
    status: draft.status,
    statusText: draft.statusText,
    headers,
  });
}

function withoutRepresentation(headers: Headers): Headers {
  return editedHeaders(new Response(null, { headers }));
}

function mediaTypeOf(headers: Headers): string {
  return (headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
}

function isJsonType(type: string): boolean {
  return type === 'application/json' || type.endsWith('+json');
}

/** The profile's standing steps for this request, in profile order. Well-known pages are never edited. */
export function standingStepsFor(profile: Profile | null, facts: RequestFacts): ResponseStep[] {
  if (facts.path === null || isExemptPath(facts.path)) return [];

  return (profile?.standing ?? [])
    .filter((entry) => matchesRequest(entry.match, facts))
    .flatMap((entry) => entry.response);
}

/** Whether a step marked `must` could not run or apply, which turns the answer into a 502. */
export function mustStepFailed(steps: readonly ResponseStep[], results: readonly StepResult[]): boolean {
  return results.some(
    (result) =>
      steps[result.index]?.must === true && (result.outcome === 'unsupported' || result.outcome === 'failed')
  );
}
