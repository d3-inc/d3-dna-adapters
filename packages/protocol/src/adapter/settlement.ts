import type { PaymentInstruction } from '../types';

/** Tells the origin this request paid, and which payment it was. Only DNA sets it; a visitor's copy is dropped. */
export const SETTLEMENT_HEADER = 'x-d3-settlement';

const SETTLEMENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** `X_D3_Settlement` counts: nginx with `underscores_in_headers`, CGI and PHP all read it as the same header. */
export function isSettlementHeaderName(name: string): boolean {
  return name.toLowerCase().replaceAll('_', '-') === SETTLEMENT_HEADER;
}

/** Null for anything but a plain id: the origin stores the value, so nothing else reaches it. */
export function settlementIdOf(payment: PaymentInstruction | undefined): string | null {
  const id = payment?.settlement;
  return typeof id === 'string' && SETTLEMENT_ID.test(id) ? id : null;
}

export function dropSettlementHeaders(headers: Headers): void {
  for (const name of [...headers.keys()].filter(isSettlementHeaderName)) headers.delete(name);
}

/** The origin's request, carrying DNA's settlement id when this request paid. Expects one already stripped. */
export function withSettlementHeader<R extends Request>(
  request: R,
  payment: PaymentInstruction | undefined
): R {
  const id = settlementIdOf(payment);
  if (id === null) return request;

  const headers = new Headers(request.headers);
  headers.set(SETTLEMENT_HEADER, id);
  const Same = request.constructor as new (input: Request, init: RequestInit) => R;
  return new Same(request, { headers });
}
