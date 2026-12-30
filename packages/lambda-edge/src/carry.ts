import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import {
  headerSafePaymentHeaders,
  headerSafeSetCookies,
  type HeaderStep,
  type PaymentInstruction,
  type StepCondition,
} from '@d3-inc/d3-dna-protocol';

/** What DNA puts on a passed response rides this request header from the first function to the second. */
export const CARRY_HEADER = 'x-dna-carry';

/** Beside a visitor's own headers, more than this risks CloudFront refusing the request. */
export const CARRY_MAX_LENGTH = 8_192;

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** A response step the second function can run: it changes headers and never sees a body. */
export type CarriedStep = HeaderStep & { when?: StepCondition };

export type Carried = Pick<PaymentInstruction, 'headers' | 'setCookies'> & { steps?: CarriedStep[] };

/**
 * Seals and opens the carried value. A site's origin request policy may forward every viewer header, and this one
 * can hold a session cookie the origin must not be able to read or replay (PROTOCOL.md, Passing clean). Only the
 * two functions hold the adapter key the seal is derived from.
 */
export function createCarrySeal(apiKey: string) {
  const key = Buffer.from(hkdfSync('sha256', apiKey, '', 'dna-lambda-edge-carry-v1', 32));

  return {
    seal(carried: Carried): string {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const sealed = Buffer.concat([cipher.update(JSON.stringify(carried), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, sealed, cipher.getAuthTag()]).toString('base64url');
    },

    /** `null` for anything the first function did not seal with the same key. */
    open(value: string): Carried | null {
      try {
        const bytes = Buffer.from(value, 'base64url');
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES), {
          authTagLength: TAG_BYTES,
        });
        decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
        const opened = decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES));
        return JSON.parse(Buffer.concat([opened, decipher.final()]).toString('utf8')) as Carried;
      } catch {
        return null;
      }
    },
  };
}

export type CarrySeal = ReturnType<typeof createCarrySeal>;

/** What a pass asks to have on its response, or `null` when it asks for nothing. */
export function carriedBy(
  payment: PaymentInstruction | undefined,
  steps: CarriedStep[] = []
): Carried | null {
  const headers = headerSafePaymentHeaders(payment?.headers);
  const setCookies = headerSafeSetCookies(payment?.setCookies);
  if (Object.keys(headers).length === 0 && setCookies.length === 0 && steps.length === 0) return null;

  return { headers, setCookies, ...(steps.length === 0 ? {} : { steps }) };
}
