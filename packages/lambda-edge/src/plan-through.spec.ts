import type { CloudFrontRequest, CloudFrontResponse, CloudFrontResultResponse } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import vectors from '../../protocol/src/vectors/response-steps.json';
import planVectors from '../../protocol/src/vectors/plan-parse.json';
import requestVectors from '../../protocol/src/vectors/request-steps.json';
import { CARRY_HEADER } from './carry';
import { cloudFrontHeaders, viewerRequestEvent, viewerResponseEvent } from './cloudfront-event.fixture';
import type { LambdaEdgeConfig } from './config';
import { createViewerRequestHandler } from './viewer-request';
import { createViewerResponseHandler } from './viewer-response';

const CONFIG: LambdaEdgeConfig = {
  apiKey: 'test-key',
  endpoint: 'https://edge-api.example/v1/decision',
  viewerResponse: true,
};
const NOAI = { do: 'header.set', name: 'x-robots-tag', value: 'noai' };
const RECEIPT = { headers: { 'payment-response': 'receipt' } };

async function first(decision: unknown, config: LambdaEdgeConfig = CONFIG) {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(decision)));
  return createViewerRequestHandler(config, { fetchImpl })(viewerRequestEvent({}));
}

async function second(
  request: CloudFrontRequest,
  status = 200,
  headers: Record<string, string | string[]> = {}
) {
  const { config, response } = viewerResponseEvent({}).Records[0]!.cf;
  const answer = { ...response, status: String(status), headers: cloudFrontHeaders(headers) };
  const event = { Records: [{ cf: { config, request, response: answer } }] };
  return (await createViewerResponseHandler(CONFIG)(event)) as CloudFrontResponse;
}

const valueOf = (response: CloudFrontResponse | CloudFrontResultResponse, name: string) =>
  response.headers?.[name]?.map(({ value }) => value).join(', ') ?? null;

describe('response header steps, through both functions', () => {
  // CloudFront runs no viewer-response function for an answer of 400 or more, nor shows it a 101.
  const seen = vectors.cases.filter(({ status }) => status >= 200 && status < 400);

  it.each(seen.map((test) => [test.name, test] as const))('%s', async (_, test) => {
    const request = (await first({
      action: 'pass',
      plan: { response: test.steps },
    })) as CloudFrontRequest;

    const headers = test.headers as unknown as Record<string, string | string[]>;
    const response = await second(request, test.status, headers);

    for (const [name, value] of Object.entries(test.after)) expect(valueOf(response, name)).toBe(value);
  });

  it('adds the receipt after the steps, so no step can take it away', async () => {
    const plan = { response: [{ do: 'header.remove', name: 'payment-response' }, NOAI] };
    const response = await second(
      (await first({ action: 'pass', payment: RECEIPT, plan })) as CloudFrontRequest
    );

    expect(valueOf(response, 'payment-response')).toBe('receipt');
    expect(valueOf(response, 'x-robots-tag')).toBe('noai');
    expect(valueOf(response, 'x-d3-edge')).toBe('pass');
  });

  it('never touches a header CloudFront answers a 502 for', async () => {
    const steps = ['via', 'warning', 'x-cache', 'x-amz-cf-id', 'client-cert'].map((name) => ({
      do: 'header.set',
      name,
      value: 'x',
    }));
    const removes = [{ do: 'header.remove', name: 'via' }];
    const request = (await first({
      action: 'pass',
      plan: { response: [...steps, ...removes] },
    })) as CloudFrontRequest;

    expect((await second(request, 200, { Via: '1.1 cloudfront' })).headers).toMatchObject({
      via: [{ value: '1.1 cloudfront' }],
    });
    expect(valueOf(await second(request), 'warning')).toBeNull();
    expect(valueOf(await second(request), 'x-cache')).toBeNull();
    expect(valueOf(await second(request), 'client-cert')).toBeNull();
  });
});

describe('request steps, on what CloudFront passes on', () => {
  it.each(requestVectors.cases.map((test) => [test.name, test] as const))('%s', async (_, test) => {
    const [uri, querystring = ''] = test.uri.split('?');
    const headers = test.headers as unknown as Record<string, string>;
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ action: 'pass', plan: { request: test.steps } }))
    );
    const request = (await createViewerRequestHandler(CONFIG, { fetchImpl })(
      viewerRequestEvent({ uri, querystring, headers })
    )) as CloudFrontRequest;

    expect(request.querystring === '' ? request.uri : `${request.uri}?${request.querystring}`).toBe(
      test.after.uri
    );
    for (const [name, value] of Object.entries(test.after.headers)) {
      expect(request.headers[name]?.map((each) => each.value).join(', ') ?? null).toBe(value);
    }
  });

  it('never sets a header CloudFront refuses, nor puts a credential of ours back', async () => {
    const names = ['x-amz-cf-id', 'x-real-ip', 'payment-signature', 'd3pay-session'];
    const request = (await first({
      action: 'pass',
      plan: { request: names.map((name) => ({ do: 'header.set', name, value: 'x' })) },
    })) as CloudFrontRequest;

    for (const name of names) expect(request.headers[name]).toBeUndefined();
  });

  it('runs none on a request that fails open', async () => {
    const plan = { request: [{ do: 'header.set', name: 'x-dna-agent', value: 'a' }], report: 'x' };
    const request = (await first({ action: 'pass', plan })) as CloudFrontRequest;

    expect(request.headers['x-dna-agent']).toBeUndefined();
  });
});

describe('a step this build cannot run', () => {
  it('answers 502 for one that is required, with the receipt', async () => {
    for (const plan of [
      { response: [{ do: 'relay', to: 'llms', onFail: 'error' }] },
      { request: [{ do: 'path.set', value: '/b', must: true }] },
      { response: [{ do: 'header.rename', name: 'x-a', must: true }] },
    ]) {
      const answer = (await first({ action: 'pass', payment: RECEIPT, plan })) as CloudFrontResultResponse;

      expect(answer.status).toBe('502');
      expect(JSON.parse(answer.body!)).toEqual({ error: 'step_unavailable' });
      expect(valueOf(answer, 'payment-response')).toBe('receipt');
    }
  });

  it('answers a relay that may not fall back as a failed relay, with the receipt', async () => {
    const plan = { request: [{ do: 'relay', to: 'markdown', onFail: 'error' }] };
    const answer = (await first({ action: 'pass', payment: RECEIPT, plan })) as CloudFrontResultResponse;

    expect(answer.status).toBe('502');
    expect(JSON.parse(answer.body!)).toEqual({ error: 'relay_unavailable' });
    expect(valueOf(answer, 'payment-response')).toBe('receipt');
  });

  it('skips one that is not required, and runs the header step beside it', async () => {
    const plan = { request: [{ do: 'relay', to: 'markdown' }], response: [{ do: 'later' }, NOAI] };
    const response = await second((await first({ action: 'pass', plan })) as CloudFrontRequest);

    expect(valueOf(response, 'x-robots-tag')).toBe('noai');
  });

  it('answers 502 for a required header step when no second function is attached', async () => {
    const plan = { response: [{ ...NOAI, must: true }] };
    const alone = { ...CONFIG, viewerResponse: false };

    expect(((await first({ action: 'pass', plan }, alone)) as CloudFrontResultResponse).status).toBe('502');
    expect(
      ((await first({ action: 'pass', plan: { response: [NOAI] } }, alone)) as CloudFrontRequest).uri
    ).toBeDefined();
  });

  it('gives up optional steps that do not fit beside the receipt, and answers 502 for a required one', async () => {
    const long = Array.from({ length: 3 }, (_, i) => ({
      do: 'header.set',
      name: `x-long-${i}`,
      value: 'v'.repeat(4000),
    }));
    const passed = (await first({
      action: 'pass',
      payment: RECEIPT,
      plan: { response: long },
    })) as CloudFrontRequest;
    const refused = await first({
      action: 'pass',
      payment: RECEIPT,
      plan: { response: [...long, { ...NOAI, must: true }] },
    });

    expect(valueOf(await second(passed), 'payment-response')).toBe('receipt');
    expect(valueOf(await second(passed), 'x-long-0')).toBeNull();
    expect((refused as CloudFrontResultResponse).status).toBe('502');
  });
});

describe('a plan this build cannot read', () => {
  it('is a failed call, for every shape the shared cases refuse', async () => {
    for (const { plan } of planVectors.cases.filter(({ reads }) => reads === 'none')) {
      const passed = (await first({ action: 'pass', payment: RECEIPT, plan })) as CloudFrontRequest;

      expect(passed.headers['x-d3-edge']?.[0]?.value).toBe('fail-open');
      expect(valueOf(await second(passed), 'payment-response')).toBe('receipt');
    }
  });

  it('answers 403 where the site fails closed, and 502 to a payment, both with the receipt', async () => {
    const decision = { action: 'pass', payment: RECEIPT, plan: { request: 'x' } };
    const closed = await first(decision, { ...CONFIG, failMode: 'closed' });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(decision)));
    const paid = await createViewerRequestHandler(CONFIG, { fetchImpl })(
      viewerRequestEvent({ headers: { 'payment-signature': 'x' } })
    );

    for (const [answer, status] of [
      [closed, '403'],
      [paid, '502'],
    ] as const) {
      expect((answer as CloudFrontResultResponse).status).toBe(status);
      expect(valueOf(answer as CloudFrontResultResponse, 'payment-response')).toBe('receipt');
    }
  });
});

it('leaves nothing on the request for a pass with no plan and no payment', async () => {
  expect(((await first({ action: 'pass' })) as CloudFrontRequest).headers[CARRY_HEADER]).toBeUndefined();
});
