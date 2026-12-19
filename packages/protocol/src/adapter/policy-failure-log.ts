import type { Logger } from '../logging/logger';
import type { AdapterSettings } from './adapter-settings';

export function isTimeout(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

/**
 * A timeout the site serves through is a warning. Any other failure, or a timeout on a paying or fail-closed
 * request, is an error. The facts are logged with it.
 */
export function logPolicyCallFailure(
  log: Logger,
  err: unknown,
  facts: { paying: boolean; failMode: AdapterSettings['failMode'] | undefined; [fact: string]: unknown }
): void {
  const failsOpen = !facts.paying && facts.failMode !== 'closed';
  const properties = { err, ...facts };
  if (failsOpen && isTimeout(err)) log.warning('policy call failed', properties);
  else log.error('policy call failed', properties);
}
