import type { HeaderStep, RequestStep, ResponseStep, StepCondition } from '../types';
import { isHeaderStep, isRequiredStep } from './plan';

/** Each kind of step has this many slots on a forward-auth answer, because a proxy's config names every one. */
export const FORWARD_AUTH_SLOTS = 2;

/** On a forward-auth answer to a build that can add a `link` and nothing else. */
export const FORWARD_AUTH_APPEND_LINK_HEADER = 'x-d3-append-link';

/** The one condition a slot can carry: a proxy's config must spell it out ahead. */
export const FORWARD_AUTH_HTML_CONDITION = 'html-200';

const SLOT_OF: Readonly<Record<HeaderStep['do'], string>> = {
  'header.append': 'append',
  'header.set': 'set',
  'header.remove': 'remove',
};

type ResponseHeaderStep = HeaderStep & { when?: StepCondition };

/** Whether a build that only adds a link can run this step: it never sees the origin's status or type. */
export function isLinkAppend(step: ResponseStep): step is ResponseHeaderStep & { value: string } {
  return step.do === 'header.append' && step.name === 'link' && step.when === undefined;
}

/** The links a build that only adds a link puts on every answer, as one header value; undefined for none. */
export function appendedLinks(steps: readonly ResponseStep[]): string | undefined {
  const links = steps.filter(isLinkAppend).map((step) => step.value);
  return links.length === 0 ? undefined : links.join(', ');
}

/** A header step as a slot holds it. */
interface SlotStep {
  do: HeaderStep['do'];
  name: string;
  value?: string;
  when?: string;
}

/** The proxy runs every remove, then every set, then every append. */
const RUN_ORDER: readonly HeaderStep['do'][] = ['header.remove', 'header.set', 'header.append'];

/**
 * The numbered headers that carry response steps to a proxy whose config runs them, or null when a required step does
 * not fit. A step that does not fit and is not required is left out.
 */
export function forwardAuthResponseSlots(steps: readonly ResponseStep[]): Record<string, string> | null {
  let held: SlotStep[] = [];
  for (const step of steps) {
    const next = isHeaderStep(step) ? heldWith(held, step, slotCondition(step.when)) : null;
    if (next === null && isRequiredStep(step)) return null;

    held = next ?? held;
  }

  return slotHeaders(held, SLOT_OF);
}

/**
 * The held steps with one more, so that the proxy's run order ends where the plan's order does; null when it cannot.
 * A set or a remove takes the place of what it undoes.
 */
function heldWith(
  held: readonly SlotStep[],
  step: HeaderStep,
  when: string | undefined | null
): SlotStep[] | null {
  // A proxy reads `*` in a name as a wildcard.
  if (when === null || step.name.includes('*')) return null;

  const undone = (each: SlotStep) =>
    step.do !== 'header.append' && each.name === step.name && (when === undefined || each.when === when);
  const kept = held.filter((each) => !undone(each));
  const runsTooLate = kept.some(
    (each) => each.name === step.name && RUN_ORDER.indexOf(each.do) > RUN_ORDER.indexOf(step.do)
  );
  const isFull = kept.filter((each) => each.do === step.do).length === FORWARD_AUTH_SLOTS;
  if (runsTooLate || isFull) return null;

  const { do: kind, name } = step;
  return [...kept, { do: kind, name, when, ...(step.do === 'header.remove' ? {} : { value: step.value }) }];
}

function slotHeaders(
  held: readonly SlotStep[],
  slotOf: Readonly<Partial<Record<HeaderStep['do'], string>>>
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const kind of RUN_ORDER) {
    held
      .filter((step) => step.do === kind)
      .forEach(({ name, value, when }, index) => {
        const prefix = `x-d3-${slotOf[kind]}-${index + 1}`;
        headers[`${prefix}-name`] = name;
        if (value !== undefined) headers[`${prefix}-value`] = value;

        if (when !== undefined) headers[`${prefix}-when`] = when;
      });
  }

  return headers;
}

const REQUEST_SLOT_OF: Readonly<Partial<Record<RequestStep['do'], string>>> = {
  'header.set': 'request-set',
  'header.remove': 'request-remove',
};

/**
 * The numbered headers that carry request header steps, under the same rules as `forwardAuthResponseSlots`. A proxy
 * replaces a request header or drops it: no slot adds a value beside the visitor's, or edits a cookie or the query.
 */
export function forwardAuthRequestSlots(steps: readonly RequestStep[]): Record<string, string> | null {
  const headers: Record<string, string> = {};
  const used: Record<string, number> = {};
  for (const step of steps) {
    const slot = REQUEST_SLOT_OF[step.do];
    const taken = slot === undefined ? 0 : (used[slot] ?? 0);
    if (!isHeaderStep(step) || slot === undefined || taken === FORWARD_AUTH_SLOTS) {
      if (isRequiredStep(step)) return null;

      continue;
    }

    used[slot] = taken + 1;
    headers[`x-d3-${slot}-${taken + 1}-name`] = step.name;
    if (step.do === 'header.set') headers[`x-d3-${slot}-${taken + 1}-value`] = step.value;
  }

  return headers;
}

/** The slot's word for a condition, undefined for none, or null for one no slot can carry. */
function slotCondition(when: StepCondition | undefined): string | undefined | null {
  if (when === undefined) return undefined;

  const isHtml200 =
    when.status?.length === 1 &&
    when.status[0] === 200 &&
    when.type?.length === 1 &&
    when.type[0] === 'text/html';
  return isHtml200 ? FORWARD_AUTH_HTML_CONDITION : null;
}
