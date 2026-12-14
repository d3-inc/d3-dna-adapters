import { readCheckBody, type CheckBody } from './check-body';
import { printable } from './printable';

export interface ApiAnswer {
  status: number;
  retryAfter: string | null;
  bytes: Uint8Array;
}

export interface CheckedOutcome {
  kind: 'checked';
  body: CheckBody;
  bytes: Uint8Array;
}

export type CheckOutcome =
  | CheckedOutcome
  | { kind: 'rate_limited'; retryAfter: string | null; message: string }
  | { kind: 'failed'; message: string };

export const failed = (message: string): CheckOutcome => ({ kind: 'failed', message });

type ParsedJson = { ok: true; value: unknown } | { ok: false };

function parseJson(bytes: Uint8Array): ParsedJson {
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false };
  }
}

export function apiErrorMessage(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;

  const { error } = value as { error?: { code?: unknown; message?: unknown } };
  if (typeof error?.code !== 'string' || typeof error.message !== 'string') return null;

  return printable(`${error.message} (${error.code})`);
}

const isSuccess = (status: number) => status >= 200 && status < 300;

export function classifyAnswer(answer: ApiAnswer): CheckOutcome {
  const parsed = parseJson(answer.bytes);
  if (isSuccess(answer.status)) {
    if (!parsed.ok) return failed(`api.d3.com answered ${answer.status} with a body that is not JSON`);

    const body = readCheckBody(parsed.value);
    if (body === null) {
      return failed(`api.d3.com answered ${answer.status} with a body this version of dna cannot read`);
    }

    return { kind: 'checked', body, bytes: answer.bytes };
  }

  const message =
    (parsed.ok ? apiErrorMessage(parsed.value) : null) ?? `api.d3.com answered ${answer.status}`;
  if (answer.status === 429) return { kind: 'rate_limited', retryAfter: answer.retryAfter, message };

  return failed(message);
}
