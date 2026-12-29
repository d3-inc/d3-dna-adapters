import type { CloudFrontRequest, CloudFrontRequestResult, CloudFrontResultResponse } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { viewerRequestEvent, type RequestShape } from './cloudfront-event.fixture';
import { GENERATED_RESPONSE_MAX_BYTES } from './cloudfront-response';
import type { LambdaEdgeConfig } from './config';
import { createViewerRequestHandler, type ViewerRequestDeps } from './viewer-request';

const ENDPOINT = 'https://edge-api.example/v1/decision';
const CONFIG: LambdaEdgeConfig = { apiKey: 'test-key', endpoint: ENDPOINT };

type FetchMock = ReturnType<typeof vi.fn<typeof fetch>>;

const answering = (decision: unknown, status = 200): FetchMock =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(decision), { status }));

const failing = (): FetchMock =>
  vi.fn<typeof fetch>(async () => {
    throw new TypeError('fetch failed');
  });

const neverAnswering = (): FetchMock =>
  vi.fn<typeof fetch>(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })
  );

function run(
  fetchImpl: FetchMock,
  shape: RequestShape = {},
  config: LambdaEdgeConfig = CONFIG,
  deps: ViewerRequestDeps = {}
): Promise<CloudFrontRequestResult> {
  return createViewerRequestHandler(config, { fetchImpl, ...deps })(viewerRequestEvent(shape));
}

function passedOn(result: CloudFrontRequestResult): CloudFrontRequest {
  expect(result).toHaveProperty('uri');
  return result as CloudFrontRequest;
}

function answered(result: CloudFrontRequestResult): CloudFrontResultResponse {
  expect(result).toHaveProperty('status');
  return result as CloudFrontResultResponse;
}

const edgeModeOf = (result: CloudFrontRequestResult) =>
  (result as CloudFrontRequest | CloudFrontResultResponse).headers?.['x-d3-edge']?.[0]?.value;

function sentPayload(fetchImpl: FetchMock): Record<string, unknown> {
  return JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)) as Record<string, unknown>;
}

function sentHeaders(fetchImpl: FetchMock): Record<string, string> {
  return fetchImpl.mock.calls[0]![1]!.headers as Record<string, string>;
}

describe('the decision call', () => {
  it('describes the request the visitor made, from the address CloudFront saw', async () => {
    const fetchImpl = answering({ action: 'pass' });

    await run(fetchImpl, {
      uri: '/search',
      querystring: 'q=1',
      clientIp: '198.51.100.9',
      headers: { 'User-Agent': 'TestBot/1.0', Cookie: 'session=abc', Authorization: 'Bearer site-token' },
    });

    expect(fetchImpl.mock.calls[0]![0]).toBe(ENDPOINT);
    expect(sentPayload(fetchImpl)).toMatchObject({
      method: 'GET',
      url: '/search?q=1',
      host: 'site.example',
      ip: '198.51.100.9',
      headers: { 'user-agent': 'TestBot/1.0' },
    });
  });

  it('claims no adapter revision, so it forwards no cookie and no credential of the site', async () => {
    const fetchImpl = answering({ action: 'pass' });

    await run(fetchImpl, { headers: { Cookie: 'session=abc', Authorization: 'Bearer site-token' } });

    const payload = sentPayload(fetchImpl);
    expect(payload.adapterSet).toBeUndefined();
    expect(payload.cookies).toBeUndefined();
    expect(JSON.stringify(payload)).not.toContain('site-token');
    expect(JSON.stringify(payload)).not.toContain('session=abc');
  });

  it('authenticates with the key and names its build', async () => {
    const fetchImpl = answering({ action: 'pass' });

    await run(fetchImpl);

    expect(sentHeaders(fetchImpl)).toMatchObject({
      authorization: 'Bearer test-key',
      'dna-adapter': 'lambda-edge:0.0.0-test',
    });
  });

  it('does not forward a content-digest it could not check against the body', async () => {
    const fetchImpl = answering({ action: 'pass' });

    await run(fetchImpl, {
      method: 'POST',
      headers: { 'Content-Length': '12', 'Content-Digest': 'sha-256=:claimed:' },
    });

    expect((sentPayload(fetchImpl).headers as Record<string, string>)['content-digest']).toBeUndefined();
  });
});

describe('a pass', () => {
  it('returns the request for CloudFront to serve, tagged pass', async () => {
    const result = await run(answering({ action: 'pass' }), { uri: '/page' });

    expect(passedOn(result).uri).toBe('/page');
    expect(edgeModeOf(result)).toBe('pass');
  });

  it('takes our credentials off the request before the origin', async () => {
    const result = await run(answering({ action: 'pass' }), {
      headers: { Cookie: 'session=abc; __Host-d3pay=credential', 'Payment-Signature': 'credential' },
    });

    const request = passedOn(result);
    expect(request.headers.cookie?.[0]?.value).toBe('session=abc');
    expect(request.headers['payment-signature']).toBeUndefined();
  });
});

describe('a block', () => {
  it('answers 403 with the machine-readable body, and never the page', async () => {
    const result = await run(
      answering({ action: 'block', ruleId: 'rule-1', verdict: { tier: 'derived', identity: 'TestBot' } })
    );

    const response = answered(result);
    expect(response.status).toBe('403');
    expect(JSON.parse(response.body!)).toEqual({
      blocked: true,
      ruleId: 'rule-1',
      tier: 'derived',
      identity: 'TestBot',
    });
    expect(edgeModeOf(result)).toBe('block');
  });
});

describe('a failed decision call', () => {
  it('fails open on a transport error', async () => {
    const result = await run(failing(), { uri: '/page' });

    expect(passedOn(result).uri).toBe('/page');
    expect(edgeModeOf(result)).toBe('fail-open');
  });

  it('fails open on a rejected key', async () => {
    const result = await run(answering({ error: 'unknown-key' }, 401));

    expect(edgeModeOf(passedOn(result))).toBe('fail-open');
  });

  it('fails open on an action that is neither pass nor block', async () => {
    const result = await run(answering({ action: 'allow' }));

    expect(edgeModeOf(passedOn(result))).toBe('fail-open');
  });

  it('fails open when the endpoint does not answer within the budget', async () => {
    const result = await run(neverAnswering(), {}, { ...CONFIG, timeoutMs: 10 });

    expect(edgeModeOf(passedOn(result))).toBe('fail-open');
  });

  it('waits one second for a decision unless told otherwise, so a new instance still gets one', async () => {
    vi.useFakeTimers();
    try {
      const slow = (ms: number): FetchMock =>
        vi.fn<typeof fetch>(
          (_url, init) =>
            new Promise((resolve, reject) => {
              setTimeout(() => resolve(new Response(JSON.stringify({ action: 'pass' }))), ms);
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('aborted', 'AbortError'))
              );
            })
        );
      const inTime = run(slow(900));
      const late = run(slow(1_100));
      await vi.advanceTimersByTimeAsync(1_100);

      expect(edgeModeOf(passedOn(await inTime))).toBe('pass');
      expect(edgeModeOf(passedOn(await late))).toBe('fail-open');
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes our credentials off the request it fails open', async () => {
    const result = await run(failing(), { headers: { Cookie: '__Host-d3person=pass; session=abc' } });

    expect(passedOn(result).headers.cookie?.[0]?.value).toBe('session=abc');
  });

  it('blocks instead when the site chose to fail closed', async () => {
    const result = await run(failing(), {}, { ...CONFIG, failMode: 'closed' });

    expect(answered(result).status).toBe('403');
    expect(edgeModeOf(result)).toBe('fail-closed');
  });

  it('never fails open for a request presenting a payment', async () => {
    const result = await run(failing(), { headers: { 'Payment-Signature': 'credential' } });

    const response = answered(result);
    expect(response.status).toBe('502');
    expect(JSON.parse(response.body!)).toEqual({ error: 'payment_unavailable' });
    expect(edgeModeOf(result)).toBe('fail-closed');
  });
});

describe('a payment answer', () => {
  it('answers with the instruction instead of the origin', async () => {
    const result = await run(
      answering({
        action: 'pass',
        payment: { status: 402, headers: { 'payment-required': 'offer' }, body: '{"price":"0.01"}' },
      })
    );

    const response = answered(result);
    expect(response.status).toBe('402');
    expect(response.body).toBe('{"price":"0.01"}');
    expect(response.headers?.['payment-required']?.[0]?.value).toBe('offer');
    expect(edgeModeOf(result)).toBe('payment-required');
  });

  it('answers 502, not the page, when the instruction carries a status no response can have', async () => {
    const result = await run(
      answering({ action: 'pass', payment: { status: 99, headers: {}, body: '{"price":"0.01"}' } }),
      { headers: { Cookie: 'session=abc; __Secure-d3visitor=v1' } }
    );

    const response = answered(result);
    expect(response.status).toBe('502');
    expect(JSON.parse(response.body!)).toEqual({ error: 'payment_unavailable' });
    expect(edgeModeOf(result)).toBe('fail-closed');
  });

  it('answers 502, not the page, when the instruction is past the generated response limit', async () => {
    const result = await run(
      answering({
        action: 'pass',
        payment: { status: 402, headers: {}, body: 'x'.repeat(GENERATED_RESPONSE_MAX_BYTES + 1) },
      })
    );

    const response = answered(result);
    expect(response.status).toBe('502');
    expect(JSON.parse(response.body!)).toEqual({ error: 'answer_too_large' });
    expect(edgeModeOf(result)).toBe('fail-closed');
  });
});

describe('the kill switch', () => {
  it('makes no call when no endpoint or key is set, and still strips our credentials', async () => {
    const fetchImpl = answering({ action: 'block' });

    const result = await run(fetchImpl, { headers: { Cookie: '__Host-d3pay=credential' } }, {});

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(passedOn(result).headers.cookie).toBeUndefined();
    expect(edgeModeOf(result)).toBe('disabled');
  });

  it('makes no call when DNA is disabled with a key in place', async () => {
    const fetchImpl = answering({ action: 'block' });

    const result = await run(fetchImpl, {}, { ...CONFIG, enabled: false });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(edgeModeOf(passedOn(result))).toBe('disabled');
  });
});

describe('the circuit breaker', () => {
  const circuitBreaker = { failuresToOpen: 2, openForMs: 1_000 };

  async function handlerAfterTwoFailures(now: () => number) {
    const fetchImpl = failing();
    const handler = createViewerRequestHandler(CONFIG, { fetchImpl, now, circuitBreaker });
    await handler(viewerRequestEvent());
    await handler(viewerRequestEvent());
    fetchImpl.mockClear();
    return { handler, fetchImpl };
  }

  it('stops calling after repeated failures, and fails open without the wait', async () => {
    const { handler, fetchImpl } = await handlerAfterTwoFailures(() => 0);

    const result = await handler(viewerRequestEvent());

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(edgeModeOf(passedOn(result))).toBe('fail-open');
  });

  it('calls again once the open period has passed', async () => {
    let time = 0;
    const { handler, fetchImpl } = await handlerAfterTwoFailures(() => time);
    time = 1_000;

    await handler(viewerRequestEvent());

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('still calls for a request presenting a payment while open', async () => {
    const { handler, fetchImpl } = await handlerAfterTwoFailures(() => 0);

    const result = await handler(viewerRequestEvent({ headers: { 'Payment-Signature': 'credential' } }));

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(answered(result).status).toBe('502');
  });

  it('blocks without calling while open, when the site chose to fail closed', async () => {
    const fetchImpl = failing();
    const handler = createViewerRequestHandler(
      { ...CONFIG, failMode: 'closed' },
      { fetchImpl, now: () => 0, circuitBreaker }
    );
    await handler(viewerRequestEvent());
    await handler(viewerRequestEvent());
    fetchImpl.mockClear();

    const result = await handler(viewerRequestEvent());

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(answered(result).status).toBe('403');
  });
});

describe('an error in the adapter itself', () => {
  it('serves the site rather than throw, which CloudFront would answer with a 503', async () => {
    const fetchImpl = answering({ action: 'block' });

    const result = await run(fetchImpl, { method: 'TRACE', uri: '/page' });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(passedOn(result).uri).toBe('/page');
    expect(edgeModeOf(result)).toBe('fail-open');
  });

  it("does not let a visitor's x-d3-edge stand in for the outcome", async () => {
    const result = await run(answering({ action: 'block' }), {
      method: 'TRACE',
      headers: { 'X-D3-Edge': 'pass' },
    });

    expect(edgeModeOf(passedOn(result))).toBe('fail-open');
  });

  it('takes our credentials off the request it could not read', async () => {
    const result = await run(answering({ action: 'pass' }), {
      method: 'TRACE',
      querystring: `page=2&d3pay_browser=answer`,
      headers: { Cookie: 'session=abc; __Secure-d3visitor=v1' },
    });

    const request = passedOn(result);
    expect(request.headers.cookie?.[0]?.value).toBe('session=abc');
    expect(request.querystring).toBe('page=2');
  });

  it('answers 502, not the page, when that request presents a payment', async () => {
    const result = await run(answering({ action: 'pass' }), {
      method: 'TRACE',
      headers: { 'Payment-Signature': 'credential' },
    });

    expect(answered(result).status).toBe('502');
    expect(edgeModeOf(result)).toBe('fail-closed');
  });

  it('blocks instead when the site chose to fail closed', async () => {
    const result = await run(
      answering({ action: 'pass' }),
      { method: 'TRACE' },
      { ...CONFIG, failMode: 'closed' }
    );

    expect(answered(result).status).toBe('403');
  });
});

describe('an error while answering its own error', () => {
  function eventWithUnreadableHeader(shape: RequestShape) {
    const event = viewerRequestEvent(shape);
    Reflect.set(event.Records[0]!.cf.request.headers, 'x-custom', 'not the list CloudFront sends');
    return event;
  }

  it('still serves the site, with our credentials removed', async () => {
    const fetchImpl = answering({ action: 'block' });
    const handler = createViewerRequestHandler(CONFIG, { fetchImpl });

    const result = await handler(
      eventWithUnreadableHeader({
        uri: '/page',
        querystring: 'page=2&d3pay_browser=answer',
        headers: { Cookie: 'session=abc; __Secure-d3visitor=v1' },
      })
    );

    const request = passedOn(result);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(request.headers.cookie?.[0]?.value).toBe('session=abc');
    expect(request.querystring).toBe('page=2');
    expect(edgeModeOf(result)).toBe('fail-open');
  });

  it('answers 502, never the page, when that request presents a payment', async () => {
    const handler = createViewerRequestHandler(CONFIG, { fetchImpl: answering({ action: 'pass' }) });

    const result = await handler(
      eventWithUnreadableHeader({ headers: { 'Payment-Signature': 'credential' } })
    );

    expect(answered(result).status).toBe('502');
  });
});

describe("the function's own deadline", () => {
  it('ends a payment call before Lambda ends the run, so the visitor gets our 502 and not a 503', async () => {
    const handler = createViewerRequestHandler(CONFIG, { fetchImpl: neverAnswering() });

    const result = await handler(viewerRequestEvent({ headers: { 'Payment-Signature': 'credential' } }), {
      getRemainingTimeInMillis: () => 600,
    });

    expect(answered(result).status).toBe('502');
    expect(JSON.parse(answered(result).body!)).toEqual({ error: 'payment_unavailable' });
  });
});
