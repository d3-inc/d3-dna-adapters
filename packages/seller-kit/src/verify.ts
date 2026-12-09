import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { DnaAuthError, DnaKeysUnavailableError } from './errors';
import type { DnaTokenType } from './issuer';

export const STAMP_HEADER = 'x-d3-stamp';
export const QUOTE_AUTH_HEADER = 'x-d3-quote-auth';
export const STATUS_AUTH_HEADER = 'x-d3-status-auth';

export interface VerifyOptions {
  issuer: string;
  keysUrl: string;
  host: string;
}

export interface Purchase {
  method: string;
  path: string;
  query: string;
}

export interface QuoteCall extends Purchase {
  claims: JWTPayload;
}

export interface Stamp extends Purchase {
  order: string;
  amountUsd: string;
  fulfilBy: number;
  payer: string | null;
  ref: string;
  claims: JWTPayload;
}

const ORDER = /^[A-Za-z0-9_-]{1,64}$/;
const AMOUNT = /^\d+(?:\.\d{1,6})?$/;
// jose reports a key document it could not fetch or parse with these codes, or with a plain fetch error.
const KEYS_UNREADABLE = new Set(['ERR_JWKS_TIMEOUT', 'ERR_JWKS_INVALID', 'ERR_JOSE_GENERIC']);

const keySets = new Map<string, JWTVerifyGetKey>();

function keySetFor(url: string): JWTVerifyGetKey {
  let keys = keySets.get(url);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(url));
    keySets.set(url, keys);
  }

  return keys;
}

async function verifyToken(
  token: string | null | undefined,
  typ: DnaTokenType,
  options: VerifyOptions
): Promise<JWTPayload> {
  if (!token) throw new DnaAuthError('missing token');

  try {
    const { payload } = await jwtVerify(token, keySetFor(options.keysUrl), {
      issuer: options.issuer,
      audience: options.host,
      typ,
      algorithms: ['EdDSA'],
      clockTolerance: 30,
    });

    return payload;
  } catch (error) {
    if (!(error instanceof errors.JOSEError) || KEYS_UNREADABLE.has(error.code)) {
      throw new DnaKeysUnavailableError(`DNA key document could not be read: ${(error as Error).message}`);
    }

    throw new DnaAuthError(error.code);
  }
}

const purchaseOf = (value: unknown): Purchase | null => {
  const v = value as Partial<Purchase> | null;

  return typeof v === 'object' &&
    v !== null &&
    typeof v.method === 'string' &&
    typeof v.path === 'string' &&
    typeof v.query === 'string'
    ? { method: v.method, path: v.path, query: v.query }
    : null;
};

export async function verifyQuoteCall(
  token: string | null | undefined,
  body: unknown,
  options: VerifyOptions
): Promise<QuoteCall> {
  const claims = await verifyToken(token, 'dna-quote+jwt', options);
  const asked = purchaseOf(body);
  const signed = purchaseOf(claims);
  if (
    !asked ||
    !signed ||
    asked.method !== signed.method ||
    asked.path !== signed.path ||
    asked.query !== signed.query
  ) {
    throw new DnaAuthError('claims do not match the body');
  }

  return { ...asked, claims };
}

/**
 * The purchase comes from the stamp, never from the request line: DNA signs a cleaned path, so
 * `/x/`, `//x` and `%61` spellings of a paid request must still deliver what was paid for.
 */
export async function verifyStamp(token: string | null | undefined, options: VerifyOptions): Promise<Stamp> {
  const claims = await verifyToken(token, 'dna-stamp+jwt', options);
  const purchase = purchaseOf(claims);
  const { order, amount_usd: amountUsd, fulfil_by: fulfilBy, payer, ref } = claims;
  if (
    !purchase ||
    typeof order !== 'string' ||
    !ORDER.test(order) ||
    typeof amountUsd !== 'string' ||
    !AMOUNT.test(amountUsd) ||
    typeof fulfilBy !== 'number' ||
    (payer !== null && typeof payer !== 'string') ||
    typeof ref !== 'string' ||
    claims.funds !== 'taken'
  ) {
    throw new DnaAuthError('stamp claims are incomplete');
  }

  return { ...purchase, order, amountUsd, fulfilBy, payer: payer as string | null, ref, claims };
}
