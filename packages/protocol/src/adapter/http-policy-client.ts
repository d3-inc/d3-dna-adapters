import { edgeLogger } from '../logging/logger';
import { DNA_ADAPTER_HEADER } from './adapter-name';
import { armDeadline } from './deadline';
import { isTimeout } from './policy-failure-log';
import { SAMPLE_RATE_HEADER } from './sampling';
import type { BuiltAnswer, ClientDecision, PolicyClient, RequestPayload, ResponseReport } from '../types';

const log = edgeLogger('policy-client');

export interface HttpPolicyClientOptions {
  url: string;
  /** The org's adapter key, sent as `Authorization: Bearer`. The worker has no
   *  other credential — the shared secret it once fell back to is gone. Absent
   *  over a service binding, which is itself the credential. */
  bearer?: string;
  timeoutMs: number;
  /** This build's `dna-adapter` value (`adapterNameOf`); absent, the call names no build. */
  adapterName?: string;
  /** The rate this request was drawn at; absent on a site that does not sample, which the worker reads as 1. */
  sampleRate?: number;
}

const REPORT_TIMEOUT_MS = 3000;

/**
 * Two budgets: a request presenting a payment waits for it to clear, ordinary
 * traffic does not (ADR 0032 decision 1). Exported because the hot-path budget
 * was written independently in each adapter, which is two places to get the
 * second wrong.
 */
export const DEFAULT_POLICY_TIMEOUT_MS = 5_000;

export const DEFAULT_PAYMENT_TIMEOUT_MS = 15_000;

function jsonHeaders(bearer?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'accept-encoding': 'identity',
  };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  return headers;
}

/**
 * Throws on timeout/transport/HTTP errors — the caller decides fail-open vs
 * fail-closed. Platform-free: only fetch/AbortController/JSON.
 */
export function createHttpPolicyClient(
  opts: HttpPolicyClientOptions,
  fetchImpl: typeof fetch = fetch
): PolicyClient {
  return {
    async getDecision(payload: RequestPayload): Promise<ClientDecision> {
      const controller = new AbortController();
      const cancelDeadline = armDeadline(controller, opts.timeoutMs);
      try {
        const res = await fetchImpl(opts.url, {
          method: 'POST',
          headers: {
            ...jsonHeaders(opts.bearer),
            ...(opts.adapterName === undefined ? {} : { [DNA_ADAPTER_HEADER]: opts.adapterName }),
            ...(opts.sampleRate === undefined ? {} : { [SAMPLE_RATE_HEADER]: String(opts.sampleRate) }),
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (!res.ok) {
          // Auth failures carry an actionable reason (adapter-keys-plan D11:
          // unknown-key / expired / revoked /
          // not-configured). Log + surface it — this line in the CUSTOMER's
          // platform logs is how a dead key gets diagnosed (§9); without it,
          // fail-open makes a misconfigured key look like a working site.
          const reason = await errorReasonOf(res);
          const detail = `policy worker HTTP ${res.status}${reason ? ` (${reason})` : ''}`;
          if (res.status === 401 || res.status === 403) {
            // Over a binding there is no key to check; the reason alone is the diagnosis.
            const hint = opts.bearer ? ' — check DNA_API_KEY / key status' : '';
            log.error(`policy call rejected: ${detail}${hint}`);
          }

          throw new Error(detail);
        }

        const body = (await res.json()) as ClientDecision;
        if (body.action !== 'pass' && body.action !== 'block') {
          throw new Error('policy worker returned an invalid decision');
        }

        return body;
      } finally {
        cancelDeadline();
      }
    },
  };
}

async function errorReasonOf(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body.error === 'string' ? body.error : null;
  } catch {
    return null;
  }
}

/** Fire-and-forget report to /v1/report (resolved against the decision URL); logs errors, never throws (§8). */
/**
 * The headers and body of a response the adapter built, for `ResponseReport.answer`.
 * The clone is taken before the first await: once the client's copy is being read
 * the body is locked and can no longer be cloned, so a caller inside `waitUntil`
 * would be too late.
 */
export function builtAnswerOf(response: Response): Promise<BuiltAnswer> {
  const headers = joinedHeadersOf(response.headers);
  if (response.body === null) return Promise.resolve({ headers });

  return response
    .clone()
    .text()
    .then((body) => ({ headers, body }));
}

/** `get` joins a repeated `Set-Cookie`, where iterating yields each and a record keeps only the last. */
function joinedHeadersOf(source: Headers): Record<string, string> {
  const headers: Record<string, string> = {};
  source.forEach((_, name) => {
    headers[name] = source.get(name) ?? '';
  });
  return headers;
}

export async function sendReport(
  report: ResponseReport,
  opts: Pick<HttpPolicyClientOptions, 'url' | 'bearer'>,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const controller = new AbortController();
  const cancelDeadline = armDeadline(controller, REPORT_TIMEOUT_MS);
  try {
    const res = await fetchImpl(new URL('/v1/report', opts.url).toString(), {
      method: 'POST',
      headers: jsonHeaders(opts.bearer),
      body: JSON.stringify(report),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`report endpoint HTTP ${res.status}`);
  } catch (err) {
    if (isTimeout(err)) log.warning('response report failed', { err });
    else log.error('response report failed', { err });
  } finally {
    cancelDeadline();
  }
}
