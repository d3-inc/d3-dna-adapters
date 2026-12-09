export const QUOTE_FIELD_MAX = 200;

export interface QuoteAnswerBody {
  price_usd: string;
  expires_at?: string;
  ref?: string;
  title?: string;
}

export interface QuoteAnswerOptions {
  expiresAt?: Date | number;
  ref?: string;
  title?: string;
}

const PRICE = /^\d+(?:\.\d{1,6})?$/;
const PAYMENT_STATUSES = new Set([402, 407]);

const isoSeconds = (at: Date | number) =>
  new Date(typeof at === 'number' ? at : at.getTime()).toISOString().replace(/\.\d{3}Z$/, 'Z');

export function quoteAnswer(priceUsd: string, options: QuoteAnswerOptions = {}): QuoteAnswerBody {
  if (!PRICE.test(priceUsd) || !/[1-9]/.test(priceUsd)) {
    throw new RangeError('price must be a positive USD amount');
  }

  const { expiresAt, ref, title } = options;
  if (ref !== undefined && (ref.length === 0 || ref.length > QUOTE_FIELD_MAX)) {
    throw new RangeError('ref must be 1 to 200 characters');
  }

  const body: QuoteAnswerBody = { price_usd: priceUsd };
  if (expiresAt !== undefined) body.expires_at = isoSeconds(expiresAt);

  if (ref !== undefined) body.ref = ref;

  if (title) body.title = title.slice(0, QUOTE_FIELD_MAX);

  return body;
}

export function quoteRefusal(status: number, reason: string): { refuse: { status: number; reason: string } } {
  if (!Number.isInteger(status) || status < 400 || status > 499 || PAYMENT_STATUSES.has(status)) {
    throw new RangeError('a refusal status is a 4xx other than 402 and 407');
  }

  return { refuse: { status, reason: (reason || 'refused').slice(0, QUOTE_FIELD_MAX) } };
}
