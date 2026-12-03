/**
 * `DNA_TIMEOUT_MS` in cloudflare-worker/wrangler.toml. The adapter alone waits
 * 2000 ms; an upload carries no wrangler.toml to lower it.
 */
export const TEMPLATE_TIMEOUT_MS = '500';

interface TimeoutSettings {
  DNA_TIMEOUT_MS?: unknown;
  POLICY_TIMEOUT_MS?: unknown;
}

/** The template's budget, unless the install set one under either name the adapter reads. */
export function withTemplateTimeout<E extends object>(env: E): E {
  const budgets: TimeoutSettings = env;
  if (isSet(budgets.DNA_TIMEOUT_MS) || isSet(budgets.POLICY_TIMEOUT_MS)) return env;
  return { ...env, DNA_TIMEOUT_MS: TEMPLATE_TIMEOUT_MS };
}

// As the adapter reads a setting: an empty value is unset.
function isSet(value: unknown): boolean {
  return value !== undefined && value !== '';
}
