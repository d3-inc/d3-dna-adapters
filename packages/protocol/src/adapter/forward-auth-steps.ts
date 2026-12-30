import type { HeaderStep, ResponseStep, StepCondition } from '../types';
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

/**
 * The numbered headers that carry response steps to a proxy whose config runs them, or null when a required step does
 * not fit. A step that does not fit and is not required is left out.
 */
export function forwardAuthResponseSlots(steps: readonly ResponseStep[]): Record<string, string> | null {
  const headers: Record<string, string> = {};
  const used: Record<string, number> = {};
  for (const step of steps) {
    const when = isHeaderStep(step) ? slotCondition(step.when) : null;
    const slot = isHeaderStep(step) ? SLOT_OF[step.do] : undefined;
    const taken = slot === undefined ? 0 : (used[slot] ?? 0);
    if (!isHeaderStep(step) || when === null || slot === undefined || taken === FORWARD_AUTH_SLOTS) {
      if (isRequiredStep(step)) return null;

      continue;
    }

    used[slot] = taken + 1;
    const prefix = `x-d3-${slot}-${taken + 1}`;
    headers[`${prefix}-name`] = step.name;
    if (step.do !== 'header.remove') headers[`${prefix}-value`] = step.value;

    if (when !== undefined) headers[`${prefix}-when`] = when;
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
