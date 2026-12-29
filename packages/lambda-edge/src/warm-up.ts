import { edgeLogger } from '@d3-inc/d3-dna-protocol';
import { resolveConfig, type LambdaEdgeConfig } from './config';
import { decisionFetchFor } from './keep-alive-fetch';
import { createViewerRequestHandler } from './viewer-request';

const log = edgeLogger('lambda-edge');

const REHEARSAL_EVENT = {
  Records: [
    {
      cf: {
        config: {
          distributionDomainName: 'rehearsal.invalid',
          distributionId: 'REHEARSAL',
          eventType: 'viewer-request' as const,
          requestId: 'rehearsal',
        },
        request: {
          clientIp: '192.0.2.1',
          method: 'GET',
          uri: '/',
          querystring: '',
          headers: {
            host: [{ key: 'Host', value: 'rehearsal.invalid' }],
            'user-agent': [{ key: 'User-Agent', value: 'rehearsal' }],
          },
        },
      },
    },
  ],
};

export interface WarmUpDeps {
  fetchImpl?: typeof fetch;
}

/**
 * Opens the connection the first decision call will reuse. No key goes with it: it decides nothing.
 * A `GET`, because Node closes a connection after a `HEAD`. It waits no longer than a decision may: a visitor waits
 * for it, and it holds a run of the account's concurrency while the endpoint is down.
 */
async function connectTo(endpoint: string, budgetMs: number, fetchImpl: typeof fetch): Promise<void> {
  const response = await fetchImpl(new URL('/', endpoint), {
    method: 'GET',
    signal: AbortSignal.timeout(budgetMs),
  });
  await response.arrayBuffer();
}

/** The site's settings at full sampling: a sampled-out rehearsal would leave the decision path cold. */
export function rehearsalConfigOf(config: LambdaEdgeConfig = {}): LambdaEdgeConfig {
  return { ...config, sampleRate: 1 };
}

/**
 * Runs the request path once with a made-up request and a made-up answer, and connects to the endpoint.
 * Await it at module load. Lambda gives start-up more CPU than a 128 MB run: measured on a distribution, a
 * first request took 2 s and its decision call timed out without this, and about 0.5 s with it.
 * It never throws: a function that fails to start is a 503 for every visitor.
 */
export async function warmUp(config?: LambdaEdgeConfig, deps: WarmUpDeps = {}): Promise<void> {
  try {
    const { endpoint, timeoutMs } = resolveConfig(config);
    const rehearse = createViewerRequestHandler(rehearsalConfigOf(config), {
      fetchImpl: async () => new Response(JSON.stringify({ action: 'pass' })),
    });
    await Promise.all([
      rehearse(REHEARSAL_EVENT),
      endpoint === undefined
        ? undefined
        : connectTo(endpoint, timeoutMs, deps.fetchImpl ?? decisionFetchFor(false)),
    ]);
  } catch (err) {
    log.warn('warm-up failed', { err });
  }
}
