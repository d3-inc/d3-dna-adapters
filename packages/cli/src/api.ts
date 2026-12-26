import type { ApiAnswer } from './answer';
import { REQUEST_TIMEOUT_MS, type CheckRequest } from './request';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type ApiCall = { ok: true; answer: ApiAnswer } | { ok: false; message: string };

const isTimeout = (error: unknown) => error instanceof Error && error.name === 'TimeoutError';

function causeMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);

  return error.cause instanceof Error ? error.cause.message : error.message;
}

export function callFailureMessage(error: unknown): string {
  if (isTimeout(error)) return `api.d3.com did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds`;

  return `could not reach api.d3.com: ${causeMessage(error)}`;
}

export async function callCheckApi(request: CheckRequest, fetchApi: FetchLike): Promise<ApiCall> {
  try {
    const response = await fetchApi(request.url, {
      headers: request.headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      ok: true,
      answer: { status: response.status, retryAfter: response.headers.get('retry-after'), bytes },
    };
  } catch (error) {
    return { ok: false, message: callFailureMessage(error) };
  }
}
