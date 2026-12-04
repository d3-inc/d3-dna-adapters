/**
 * `DNA_TIMEOUT_MS` in cloudflare-worker/wrangler.toml. The adapter alone waits
 * 2000 ms; an upload carries no wrangler.toml to lower it.
 */
export const TEMPLATE_TIMEOUT_MS = '500';

const TIMEOUT_NAMES = ['DNA_TIMEOUT_MS', 'POLICY_TIMEOUT_MS'] as const;

type TimeoutSettings = Partial<Record<(typeof TIMEOUT_NAMES)[number], unknown>>;

/** The template's budget, unless the install set one the adapter can use. */
export function withTemplateTimeout<E extends object>(env: E): E {
  return isUsableBudget(budgetTheAdapterReads(env)) ? env : { ...env, DNA_TIMEOUT_MS: TEMPLATE_TIMEOUT_MS };
}

// As the adapter reads it: the first name holding a non-empty text, number or boolean.
function budgetTheAdapterReads(env: TimeoutSettings): string | undefined {
  return TIMEOUT_NAMES.map((name) => settingText(env[name])).find(
    (value) => value !== undefined && value !== ''
  );
}

function settingText(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : undefined;
}

// As the adapter's positiveNumber: for any other value it waits its own 2000 ms.
function isUsableBudget(value: string | undefined): boolean {
  const ms = Number(value);
  return value !== undefined && Number.isFinite(ms) && ms > 0;
}
