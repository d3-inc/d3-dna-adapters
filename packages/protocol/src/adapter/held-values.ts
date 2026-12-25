import type { NamedValues } from '../types';

/** Asks for nothing beyond what every call carries. */
export const NO_VALUES: NamedValues = { headers: [], cookies: [] };

const SECRET_WORD = /auth|token|secret|key|session|cookie|passw|csrf|xsrf|jwt|credential|oidc|nonce/;

/** Secret-looking names whose value DNA itself verifies, or that hold no secret. */
const ALWAYS_SENT: ReadonlySet<string> = new Set([
  'payment-authorization',
  'x-ans-status-token',
  'idempotency-key',
  'signature-key',
]);

/** A header whose lowercase name reads like a credential: its value stays at the site until it is asked for by name. */
export function isHeldHeader(name: string): boolean {
  return SECRET_WORD.test(name) && !name.startsWith('sec-') && !ALWAYS_SENT.has(name);
}
