import type { PaymentInstruction } from '../types';

export const STAMP_HEADER = 'x-d3-stamp';

export const STAMP_MAX_LENGTH = 2048;

const STAMP_CHARSET = /^[A-Za-z0-9._-]+$/;

/** nginx with `underscores_in_headers`, CGI and PHP read `X_D3_Stamp` as the same header. */
export function isStampHeaderName(name: string): boolean {
  return name.toLowerCase().replaceAll('_', '-') === STAMP_HEADER;
}

/** The origin verifies the value, so nothing but a compact token (base64url and dots) reaches it. */
export function stampOf(payment: PaymentInstruction | undefined): string | null {
  const stamp = payment?.stamp;
  return typeof stamp === 'string' && stamp.length <= STAMP_MAX_LENGTH && STAMP_CHARSET.test(stamp)
    ? stamp
    : null;
}

export function dropStampHeaders(headers: Headers): void {
  for (const name of [...headers.keys()].filter(isStampHeaderName)) headers.delete(name);
}

export function withStampHeader<R extends Request>(request: R, payment: PaymentInstruction | undefined): R {
  const stamp = stampOf(payment);
  if (stamp === null) return request;

  const headers = new Headers(request.headers);
  headers.set(STAMP_HEADER, stamp);
  const Same = request.constructor as new (input: Request, init: RequestInit) => R;
  return new Same(request, { headers });
}
