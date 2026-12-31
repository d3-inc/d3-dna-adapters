import {
  ADAPTER_SET,
  DEFAULT_POLICY_TIMEOUT_MS,
  type ClientDecision,
  type RequestPayload,
  type ResponseReport,
} from '@d3-inc/d3-dna-protocol';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from './env';
import worker, { withD3Edge } from './index';

type IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const POLICY_URL = 'https://edge-api.d3.com/v1/decision';
const REPORT_URL = 'https://edge-api.d3.com/v1/report';
const KEY = 'd3_k_' + 'a'.repeat(43) + 'AAAAAA';

const BASE_ENV: Env = {
  ...env,
  // Undo the vitest.config.ts ORIGIN stub so tests exercise the fetch() passthrough path.
  ORIGIN: undefined,
  DNA_ENDPOINT: POLICY_URL,
  DNA_API_KEY: KEY,
  DNA_TIMEOUT_MS: '1000',
  DNA_FAIL_MODE: 'open',
};

const UNCONFIGURED: Partial<Env> = { DNA_ENDPOINT: undefined, DNA_API_KEY: undefined };

afterEach(() => {
  vi.unstubAllGlobals();
});

interface FetchLog {
  policyCalls: { headers: Headers; payload: RequestPayload }[];
  originCalls: Request[];
  reportCalls: { headers: Headers; report: ResponseReport }[];
  reportStatus: number;
}

function stubOutbound(
  decision: ClientDecision | ClientDecision[] | { status: number } | 'hang',
  originBody: BodyInit = 'origin says hi',
  originHeaders?: Record<string, string>
): FetchLog {
  const log: FetchLog = { policyCalls: [], originCalls: [], reportCalls: [], reportStatus: 202 };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === REPORT_URL) {
      log.reportCalls.push({
        headers: request.headers,
        report: (await request.json()) as ResponseReport,
      });
      return new Response(null, { status: log.reportStatus });
    }

    if (request.url === POLICY_URL) {
      if (decision === 'hang') {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }

      if (!Array.isArray(decision) && 'status' in decision && !('action' in decision)) {
        return new Response('boom', { status: decision.status });
      }

      log.policyCalls.push({
        headers: request.headers,
        payload: (await request.json()) as RequestPayload,
      });
      // A list answers each call in turn, and repeats its last answer.
      return Response.json(
        Array.isArray(decision) ? decision[Math.min(log.policyCalls.length, decision.length) - 1] : decision
      );
    }

    log.originCalls.push(request);
    return new Response(originBody, { status: 200, headers: originHeaders });
  });
  return log;
}

function siteRequest(init?: RequestInit & { url?: string }): IncomingRequest {
  return new Request(init?.url ?? 'https://ai.d3.com/page?x=1', {
    headers: { 'user-agent': 'GPTBot/1.0', 'cf-connecting-ip': '203.0.113.7' },
    ...init,
  }) as IncomingRequest;
}

async function run(request: IncomingRequest, envOverrides?: Partial<Env>): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, { ...BASE_ENV, ...envOverrides }, ctx);
  // Byte counting resolves only once the body is drained; drain before flushing the report.
  const body = response.body ? await response.arrayBuffer() : null;
  await waitOnExecutionContext(ctx);
  return new Response(body, response);
}

describe('enforcement', () => {
  it('should proxy to origin on pass and tags the response', async () => {
    const log = stubOutbound({ action: 'pass', policyAction: 'log-only' });
    const res = await run(siteRequest());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('origin says hi');
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.originCalls).toHaveLength(1);

    const call = log.policyCalls[0];
    expect(call.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(call.headers.get('dna-adapter')).toBe('cloudflare:0.0.0-test');
    expect(call.payload).toMatchObject({
      method: 'GET',
      url: '/page?x=1',
      host: 'ai.d3.com',
      ip: '203.0.113.7',
      adapterSet: ADAPTER_SET,
      supportsSiteMcp: true,
      supportsSiteMcpOAuth: true,
    });
    expect(call.payload.headers['user-agent']).toBe('GPTBot/1.0');
  });

  it('should build nothing for the origin from a pass verdict', async () => {
    const log = stubOutbound({
      action: 'pass',
      verdict: { verified: false, tier: 'claimed', reason: 'no-signature', identity: 'test-bot' },
    });
    await run(siteRequest({ headers: { 'user-agent': 'GPTBot/1.0', 'x-site': 'kept' } }));

    const sent = [...log.originCalls[0].headers];
    expect(sent.filter(([name, value]) => name.startsWith('x-d3') || value.includes('test-bot'))).toEqual([]);
    expect(log.originCalls[0].headers.get('x-site')).toBe('kept');
  });

  it('should forward a lone visitor id to DNA and keep it from the origin, on a pass and when it fails open', async () => {
    const visitor = { headers: { 'user-agent': 'GPTBot/1.0', cookie: '__Host-d3visitor=V1; theme=dark' } };
    const passed = stubOutbound({ action: 'pass' });
    await run(siteRequest(visitor));
    const failedOpen = stubOutbound({ status: 500 });
    await run(siteRequest(visitor));

    expect(passed.policyCalls[0].payload.cookies?.['__Host-d3visitor']).toBe('V1');
    expect(passed.originCalls[0].headers.get('cookie')).toBe('theme=dark');
    expect(failedOpen.originCalls[0].headers.get('cookie')).toBe('theme=dark');
  });

  it('should return a machine-readable 403 on block without touching the origin', async () => {
    const log = stubOutbound({
      action: 'block',
      policyAction: 'block',
      ruleId: 'block:gptbot',
      verdict: { verified: false, tier: 'derived', reason: 'no-signature', identity: 'gptbot' },
    });
    const res = await run(siteRequest());

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      blocked: true,
      ruleId: 'block:gptbot',
      tier: 'derived',
      identity: 'gptbot',
    });
    expect(res.headers.get('x-d3-edge')).toBe('block');
    expect(log.originCalls).toHaveLength(0);
  });
});

describe('fail-open (§8: enforcement failure must never take the site down)', () => {
  it('should pass traffic when the policy worker errors', async () => {
    const log = stubOutbound({ status: 500 });
    const res = await run(siteRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(log.originCalls).toHaveLength(1);
  });

  it('should still keep our credentials off the origin when it fails open', async () => {
    const log = stubOutbound({ status: 500 });
    // No pay cookie: a paying request never falls open, it answers 502.
    await run(
      siteRequest({
        url: 'https://ai.d3.com/page?d3pay_browser=eyJ4IjoxfQ',
        headers: { cookie: `theme=dark; __Host-d3person=${'p'.repeat(43)}` },
      })
    );

    const origin = log.originCalls[0];
    expect(origin.headers.get('cookie')).toBe('theme=dark');
    expect(origin.headers.get('d3pay-person')).toBeNull();
    expect(origin.url).toBe('https://ai.d3.com/page');
  });

  it('should forward every header but the credentials as debugHeaders only under DNA_DEBUG_LOG_RAW_PAYLOAD', async () => {
    const request = () =>
      siteRequest({
        headers: {
          'user-agent': 'GPTBot/1.0',
          'x-custom': 'v',
          cookie: 'session=secret',
          authorization: 'Bearer t',
        },
      });
    const off = stubOutbound({ action: 'pass' });
    await run(request());
    expect(off.policyCalls[0].payload.debugHeaders).toBeUndefined();

    const on = stubOutbound({ action: 'pass' });
    await run(request(), { DNA_DEBUG_LOG_RAW_PAYLOAD: 'true' });
    const sent = on.policyCalls[0].payload;
    expect(sent.debugHeaders).toEqual({ 'user-agent': 'GPTBot/1.0', 'x-custom': 'v' });
    // Revision 2 forwards the rest either way, but never `authorization` nor the raw `Cookie`.
    expect(Object.keys(sent.headers).sort()).toEqual(['user-agent', 'x-custom']);
    expect(sent.held).toEqual({ headers: [], cookies: ['session'] });
    expect(JSON.stringify(sent)).not.toContain('secret');
  });

  it('should pass traffic when the policy call exceeds its timeout budget', async () => {
    const log = stubOutbound('hang');
    const res = await run(siteRequest(), { DNA_TIMEOUT_MS: '20' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(log.originCalls).toHaveLength(1);
  });

  it('should fall back to the shared default budget when the var is unusable', async () => {
    const log = stubOutbound('hang');
    const started = Date.now();
    const res = await run(siteRequest(), { DNA_TIMEOUT_MS: 'soon' });
    const elapsed = Date.now() - started;

    // Bounded both ways: a lower bound alone also passes on a fallback that
    // picked up some other, larger budget — the payment one is 3x this.
    expect(elapsed).toBeGreaterThanOrEqual(DEFAULT_POLICY_TIMEOUT_MS * 0.8);
    expect(elapsed).toBeLessThan(DEFAULT_POLICY_TIMEOUT_MS * 2);
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(log.originCalls).toHaveLength(1);
  }, 15_000);

  it('should pass traffic on an invalid decision body', async () => {
    stubOutbound({ action: 'self-destruct' } as unknown as ClientDecision);
    const res = await run(siteRequest());
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
  });

  it('should block instead when the site opted into fail-closed', async () => {
    const log = stubOutbound({ status: 500 });
    const res = await run(siteRequest(), { DNA_FAIL_MODE: 'closed' });
    expect(res.status).toBe(403);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(log.originCalls).toHaveLength(0);
  });
});

describe('certificate challenges', () => {
  it('sends an ACME challenge to the origin without asking for a decision', async () => {
    const log = stubOutbound({ action: 'block' });
    const res = await run(siteRequest({ url: 'https://ai.d3.com/.well-known/acme-challenge/tok3n' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls).toHaveLength(0);
    expect(log.originCalls).toHaveLength(1);
  });

  // PROTOCOL.md: no cookie of ours reaches the origin. This path answers without
  // asking DNA, and a browser can still be holding one.
  it('strips ours from the challenge it sends on', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({
        url: 'https://ai.d3.com/.well-known/acme-challenge/tok3n',
        headers: { cookie: 'plan=pro; __Secure-d3visitor=V' },
      })
    );
    expect(log.originCalls[0].headers.get('cookie')).toBe('plan=pro');
  });

  it('still decides on a path that merely mentions the challenge directory', async () => {
    const log = stubOutbound({ action: 'block' });
    const res = await run(siteRequest({ url: 'https://ai.d3.com/blog/.well-known/acme-challenge/' }));
    expect(res.status).toBe(403);
    expect(log.policyCalls).toHaveLength(1);
  });
});

describe('passthrough + proxying modes', () => {
  it('strips ours even with nothing configured', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { cookie: 'plan=pro; __Secure-d3visitor=V' } }), UNCONFIGURED);
    expect(log.originCalls[0].headers.get('cookie')).toBe('plan=pro');
  });

  it('should pass straight through when nothing is configured (M0 mode)', async () => {
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest(), UNCONFIGURED);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('disabled');
    expect(log.policyCalls).toHaveLength(0);
    expect(log.originCalls).toHaveLength(1);
  });

  it('should call the default endpoint when DNA_API_KEY is the only setting', async () => {
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest(), { DNA_ENDPOINT: undefined });
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls[0].headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('should pass straight through under an unquoted DNA_ENABLED = false', async () => {
    const log = stubOutbound({ action: 'block' });
    const res = await run(siteRequest(), { DNA_ENABLED: false as unknown as string });
    expect(res.headers.get('x-d3-edge')).toBe('disabled');
    expect(log.policyCalls).toHaveLength(0);
  });

  it('should pass straight through under DNA_ENABLED=false, key and endpoint set', async () => {
    const log = stubOutbound({ action: 'block' });
    const res = await run(siteRequest(), { DNA_ENABLED: 'false' });
    expect(res.headers.get('x-d3-edge')).toBe('disabled');
    expect(log.policyCalls).toHaveLength(0);
  });

  it('should rewrite to ORIGIN_URL when configured, preserving path and query', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest(), { ORIGIN_URL: 'https://origin.internal:8443' });
    expect(log.originCalls[0].url).toBe('https://origin.internal:8443/page?x=1');
  });

  it('should forward to the ORIGIN service binding when the origin is a Worker', async () => {
    const log = stubOutbound({ action: 'pass' });
    const bindingCalls: Request[] = [];
    const ORIGIN = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        bindingCalls.push(input instanceof Request ? input : new Request(input, init));
        return new Response('worker origin', { status: 200 });
      },
    } as unknown as Fetcher;

    const res = await run(siteRequest(), { ORIGIN, ORIGIN_URL: 'https://ignored.example' });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('worker origin');
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(bindingCalls).toHaveLength(1);
    expect(bindingCalls[0].url).toBe('https://ai.d3.com/page?x=1');
    expect(log.originCalls).toHaveLength(0);
  });
});

// An install configured before the DNA_ names must behave exactly as it did.
describe('legacy setting names', () => {
  const LEGACY: Partial<Env> = {
    ...UNCONFIGURED,
    DNA_TIMEOUT_MS: undefined,
    DNA_FAIL_MODE: undefined,
    POLICY_WORKER_URL: POLICY_URL,
    POLICY_ADAPTER_KEY: KEY,
  };

  it('should enforce with POLICY_WORKER_URL and POLICY_ADAPTER_KEY', async () => {
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest(), LEGACY);
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls[0].headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('should still read POLICY_SHARED_SECRET as the key', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest(), { ...LEGACY, POLICY_ADAPTER_KEY: undefined, POLICY_SHARED_SECRET: KEY });
    expect(log.policyCalls[0].headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('should stay a passthrough on a legacy key with POLICY_WORKER_URL unset', async () => {
    const log = stubOutbound({ action: 'block' });
    const res = await run(siteRequest(), { ...LEGACY, POLICY_WORKER_URL: undefined });
    expect(res.headers.get('x-d3-edge')).toBe('disabled');
    expect(log.policyCalls).toHaveLength(0);
  });

  it('should honor FAIL_MODE=closed', async () => {
    stubOutbound({ status: 500 });
    const res = await run(siteRequest(), { ...LEGACY, FAIL_MODE: 'closed' });
    expect(res.status).toBe(403);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
  });

  it('should honor an unquoted TOML number, which wrangler passes as a number', async () => {
    stubOutbound('hang');
    const start = Date.now();
    const res = await run(siteRequest(), { ...LEGACY, POLICY_TIMEOUT_MS: 20 as unknown as string });
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(Date.now() - start).toBeLessThan(DEFAULT_POLICY_TIMEOUT_MS / 2);
  });

  it('should honor POLICY_TIMEOUT_MS', async () => {
    stubOutbound('hang');
    const start = Date.now();
    const res = await run(siteRequest(), { ...LEGACY, POLICY_TIMEOUT_MS: '20' });
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(Date.now() - start).toBeLessThan(DEFAULT_POLICY_TIMEOUT_MS / 2);
  });

  it('should let DNA_FAIL_MODE win over FAIL_MODE when both are set', async () => {
    stubOutbound({ status: 500 });
    const res = await run(siteRequest(), { ...LEGACY, DNA_FAIL_MODE: 'closed', FAIL_MODE: 'open' });
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
  });
});

/** A stand-in for the policy worker behind a service binding, recording what reached it. */
function policyWorkerBinding(decision: ClientDecision): { env: Partial<Env>; calls: Request[] } {
  const calls: Request[] = [];
  const POLICY_WORKER = {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push(request);
      return new URL(request.url).pathname === '/v1/report'
        ? new Response(null, { status: 202 })
        : Response.json(decision);
    },
  } as unknown as Fetcher;
  return { env: { POLICY_WORKER, ...UNCONFIGURED }, calls };
}

const pathOf = (request: Request) => new URL(request.url).pathname;

describe('the fleet deployment: a service binding, no URL, no key (ADR 0029 decision 1)', () => {
  it('should ask over the binding with no bearer and enforce the answer', async () => {
    const outbound = stubOutbound({ action: 'pass', policyAction: 'log-only' });
    const fleet = policyWorkerBinding({ action: 'block', policyAction: 'block', ruleId: 'block:all' });

    const res = await run(siteRequest(), fleet.env);

    expect(res.status).toBe(403);
    expect(outbound.policyCalls).toHaveLength(0);
    const decision = fleet.calls.find((r) => pathOf(r) === '/v1/decision');
    expect(decision).toBeDefined();
    expect(decision!.headers.has('authorization')).toBe(false);
    expect(new URL(decision!.url).hostname).toBe('policy-worker.invalid');
    const payload = await decision!.json();
    expect(payload).toHaveProperty('host', 'ai.d3.com');
    expect(payload).not.toHaveProperty('supportsSiteMcp');
  });

  it('should report over the same binding, also without a bearer', async () => {
    const outbound = stubOutbound({ action: 'pass', policyAction: 'log-only' });
    const fleet = policyWorkerBinding({ action: 'pass', policyAction: 'log-only' });

    await run(siteRequest(), fleet.env);

    expect(outbound.reportCalls).toHaveLength(0);
    const report = fleet.calls.find((r) => pathOf(r) === '/v1/report');
    expect(report).toBeDefined();
    expect(report!.headers.has('authorization')).toBe(false);
    expect(((await report!.json()) as ResponseReport).mode).toBe('pass');
  });

  it('should honor a legacy FAIL_MODE=closed over the binding, which has no POLICY_WORKER_URL', async () => {
    stubOutbound({ action: 'pass' });
    const failing = {
      fetch: async () => new Response('down', { status: 500 }),
    } as unknown as Fetcher;
    const res = await run(siteRequest(), {
      POLICY_WORKER: failing,
      ...UNCONFIGURED,
      DNA_FAIL_MODE: undefined,
      FAIL_MODE: 'closed',
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
  });

  it('should prefer the binding over a URL left in the config', async () => {
    const outbound = stubOutbound({ action: 'pass', policyAction: 'log-only' });
    const fleet = policyWorkerBinding({ action: 'pass', policyAction: 'log-only' });

    await run(siteRequest(), { ...fleet.env, DNA_ENDPOINT: POLICY_URL });

    expect(outbound.policyCalls).toHaveLength(0);
    expect(fleet.calls.some((r) => pathOf(r) === '/v1/decision')).toBe(true);
  });
});

describe('a worker of our own: a service binding and its org key', () => {
  it('should send the key over the binding, with the decision and the report', async () => {
    const outbound = stubOutbound({ action: 'pass', policyAction: 'log-only' });
    const binding = policyWorkerBinding({ action: 'pass', policyAction: 'log-only' });

    const res = await run(siteRequest(), { ...binding.env, DNA_API_KEY: KEY });

    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(outbound.policyCalls).toHaveLength(0);
    expect(outbound.reportCalls).toHaveLength(0);
    const decision = binding.calls.find((r) => pathOf(r) === '/v1/decision');
    const report = binding.calls.find((r) => pathOf(r) === '/v1/report');
    expect(decision?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(await decision!.json()).not.toHaveProperty('supportsSiteMcp');
    expect(report?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('should send no bearer over the binding from a legacy key name alone', async () => {
    stubOutbound({ action: 'pass', policyAction: 'log-only' });
    const binding = policyWorkerBinding({ action: 'pass', policyAction: 'log-only' });

    await run(siteRequest(), { ...binding.env, POLICY_ADAPTER_KEY: KEY, POLICY_SHARED_SECRET: KEY });

    const decision = binding.calls.find((r) => pathOf(r) === '/v1/decision');
    const report = binding.calls.find((r) => pathOf(r) === '/v1/report');
    expect(decision?.headers.has('authorization')).toBe(false);
    expect(report?.headers.has('authorization')).toBe(false);
  });

  it('should pass straight through under DNA_ENABLED=false, binding and key set', async () => {
    const outbound = stubOutbound({ action: 'block' });
    const binding = policyWorkerBinding({ action: 'block', policyAction: 'block', ruleId: 'block:all' });

    const res = await run(siteRequest(), { ...binding.env, DNA_API_KEY: KEY, DNA_ENABLED: 'false' });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('disabled');
    expect(binding.calls).toHaveLength(0);
    expect(outbound.policyCalls).toHaveLength(0);
  });
});

describe('outcome reports', () => {
  it('should report a pass with the origin status and the decision requestId', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest());

    expect(log.reportCalls).toHaveLength(1);
    const { headers, report } = log.reportCalls[0];
    expect(headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(report).toMatchObject({
      requestId: log.policyCalls[0].payload.requestId,
      host: 'ai.d3.com',
      path: '/page',
      method: 'GET',
      mode: 'pass',
      status: 200,
    });
    expect(report.originLatencyMs).toBeGreaterThanOrEqual(0);
  });

  it('should report the declared Content-Length without touching the body', async () => {
    const log = stubOutbound({ action: 'pass' }, 'origin says hi', { 'content-length': '14' });
    await run(siteRequest());
    expect(log.reportCalls[0].report.contentLength).toBe(14);
  });

  it('should count body bytes when the origin streams without Content-Length', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-one|'));
        controller.enqueue(new TextEncoder().encode('chunk-two'));
        controller.close();
      },
    });
    const log = stubOutbound({ action: 'pass' }, stream);

    const res = await run(siteRequest());

    expect(await res.text()).toBe('chunk-one|chunk-two');
    expect(log.reportCalls[0].report.contentLength).toBe('chunk-one|chunk-two'.length);
  });

  it('should report a block without origin latency', async () => {
    const log = stubOutbound({ action: 'block', policyAction: 'block' });
    await run(siteRequest());

    expect(log.reportCalls[0].report).toMatchObject({ mode: 'block', status: 403 });
    expect(log.reportCalls[0].report.originLatencyMs).toBeUndefined();
  });

  it('tags a 200 payment instruction as a stub, not as the money gate failing closed', async () => {
    const log = stubOutbound({
      action: 'pass',
      payment: {
        status: 200,
        headers: { 'www-authenticate': 'Payment realm="ai.d3.com"' },
        body: '{"how":"x"}',
      },
    });
    const res = await run(siteRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('payment-stub');
    expect(await res.text()).toBe('{"how":"x"}');
    expect(log.reportCalls[0].report).toMatchObject({ mode: 'payment-stub', status: 200 });
    expect(log.reportCalls[0].report.answer?.body).toBe('{"how":"x"}');
  });

  it('should carry the answer it built, whole, and never the origin page', async () => {
    const block = stubOutbound({ action: 'block', policyAction: 'block', ruleId: 'block:gptbot' });
    const res = await run(siteRequest());
    expect(await res.text()).toContain('"blocked":true');
    expect(block.reportCalls[0].report.answer).toEqual({
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-d3-edge': 'block' },
      body: JSON.stringify({ blocked: true, ruleId: 'block:gptbot', tier: undefined, identity: undefined }),
    });

    const challenge = stubOutbound({
      action: 'pass',
      payment: {
        status: 402,
        headers: { 'www-authenticate': 'Payment realm="ai.d3.com"' },
        body: '{"error":"payment_required"}',
      },
    });
    await run(siteRequest());
    expect(challenge.reportCalls[0].report).toMatchObject({
      mode: 'payment-required',
      answer: {
        headers: { 'www-authenticate': 'Payment realm="ai.d3.com"', 'x-d3-edge': 'payment-required' },
        body: '{"error":"payment_required"}',
      },
    });

    const redirect = stubOutbound({
      action: 'pass',
      payment: { status: 302, headers: { location: 'https://pay.example/pay' } },
    });
    await run(siteRequest());
    expect(redirect.reportCalls[0].report.answer?.headers.location).toBe('https://pay.example/pay');
    expect(redirect.reportCalls[0].report.answer?.body).toBeUndefined();

    const passed = stubOutbound({ action: 'pass' });
    await run(siteRequest());
    expect(passed.reportCalls[0].report.answer).toBeUndefined();
  });

  it('should report fail-open and fail-closed outcomes', async () => {
    let log = stubOutbound({ status: 500 });
    await run(siteRequest());
    expect(log.reportCalls[0].report).toMatchObject({ mode: 'fail-open', status: 200 });

    log = stubOutbound({ status: 500 });
    await run(siteRequest(), { DNA_FAIL_MODE: 'closed' });
    expect(log.reportCalls[0].report).toMatchObject({ mode: 'fail-closed', status: 403 });
  });

  it('should not let a failing report endpoint affect the client response', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = stubOutbound({ action: 'pass' });
    log.reportStatus = 500;

    const res = await run(siteRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    errorSpy.mockRestore();
  });

  it('should send no report in disabled mode', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest(), UNCONFIGURED);
    expect(log.reportCalls).toHaveLength(0);
  });
});

function wrappedSite() {
  const siteCalls: Request[] = [];
  const site = withD3Edge<Env>({
    async fetch(request) {
      siteCalls.push(request as Request);
      return new Response('site says hi', { status: 201 });
    },
    async scheduled() {},
  });
  return { site, siteCalls };
}

describe('withD3Edge (wrapping an existing worker)', () => {
  async function runWrapped(site: ExportedHandler<Env>, envOverrides?: Partial<Env>): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await site.fetch!(siteRequest(), { ...BASE_ENV, ...envOverrides }, ctx);
    const body = response.body ? await response.arrayBuffer() : null;
    await waitOnExecutionContext(ctx);
    return new Response(body, response);
  }

  it('should invoke the wrapped fetch on pass and tag the response', async () => {
    const log = stubOutbound({ action: 'pass' });
    const { site, siteCalls } = wrappedSite();

    const res = await runWrapped(site);

    expect(res.status).toBe(201);
    expect(await res.text()).toBe('site says hi');
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(siteCalls).toHaveLength(1);
    expect(log.originCalls).toHaveLength(0);
    expect(log.reportCalls[0].report).toMatchObject({ mode: 'pass', status: 201 });
  });

  it('should block without invoking the wrapped fetch', async () => {
    stubOutbound({ action: 'block', policyAction: 'block' });
    const { site, siteCalls } = wrappedSite();

    const res = await runWrapped(site);

    expect(res.status).toBe(403);
    expect(res.headers.get('x-d3-edge')).toBe('block');
    expect(siteCalls).toHaveLength(0);
  });

  it('should fall through to the wrapped fetch on fail-open and when disabled', async () => {
    stubOutbound({ status: 500 });
    const { site, siteCalls } = wrappedSite();
    expect((await runWrapped(site)).headers.get('x-d3-edge')).toBe('fail-open');

    stubOutbound({ action: 'pass' });
    expect((await runWrapped(site, UNCONFIGURED)).headers.get('x-d3-edge')).toBe('disabled');
    expect(siteCalls).toHaveLength(2);
  });

  it('should preserve non-fetch handlers and reject a handler without fetch', () => {
    const { site } = wrappedSite();
    expect(site.scheduled).toBeTypeOf('function');
    expect(() => withD3Edge<Env>({})).toThrow(/no fetch/);
  });
});

describe('paid routes', () => {
  const CRLF = String.fromCharCode(13, 10);

  const paying = () =>
    siteRequest({
      headers: {
        'user-agent': 'GPTBot/1.0',
        'cf-connecting-ip': '203.0.113.7',
        'payment-signature': 'eyJ4NDAyVmVyc2lvbiI6Mn0=',
      },
    });

  it('never reaches the origin for a status it was handed', async () => {
    // The money gate fails closed where enforcement fails open.
    const log = stubOutbound({
      action: 'pass',
      payment: { status: 402, headers: { 'payment-required': 'eyJ4IjoxfQ==' } },
    });

    const res = await run(siteRequest());

    expect(res.status).toBe(402);
    expect(res.headers.get('payment-required')).toBe('eyJ4IjoxfQ==');
    expect(res.headers.get('x-d3-edge')).toBe('payment-required');
    expect(log.originCalls).toHaveLength(0);
  });

  it('tags a fail-closed money answer apart from an unpaid one', async () => {
    const log = stubOutbound({ action: 'pass', payment: { status: 502, body: '{"error":"x"}' } });

    const res = await run(siteRequest());

    expect(res.status).toBe(502);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(log.originCalls).toHaveLength(0);
  });

  it('carries a receipt onto the origin response when nothing terminates', async () => {
    const log = stubOutbound({ action: 'pass', payment: { headers: { 'payment-response': 'abc' } } });

    const res = await run(siteRequest());

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('origin says hi');
    expect(res.headers.get('payment-response')).toBe('abc');
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.originCalls).toHaveLength(1);
  });

  it('drops a header value that could inject into the response', async () => {
    // Built from provider and tenant-authored input, so the adapter re-checks
    // what it was handed rather than trusting the worker's guard alone.
    stubOutbound({
      action: 'pass',
      payment: {
        status: 402,
        headers: { 'payment-required': 'ok', 'x-bad': `a${CRLF}Set-Cookie: b` },
      },
    });

    const res = await run(siteRequest());

    expect(res.headers.get('payment-required')).toBe('ok');
    expect(res.headers.get('x-bad')).toBeNull();
  });

  it('forwards the payment header to the worker under a cap', async () => {
    const log = stubOutbound({ action: 'pass', policyAction: 'log-only' });

    await run(paying());

    expect(log.policyCalls[0].payload.headers['payment-signature']).toBe('eyJ4NDAyVmVyc2lvbiI6Mn0=');
  });

  it('drops an oversized payment header before anything decodes it', async () => {
    const log = stubOutbound({ action: 'pass', policyAction: 'log-only' });

    await run(
      siteRequest({
        headers: { 'user-agent': 'GPTBot/1.0', 'payment-signature': 'a'.repeat(4097) },
      })
    );

    expect(log.policyCalls[0].payload.headers['payment-signature']).toBeUndefined();
  });

  it('waits longer for a request that is presenting a payment', async () => {
    // The short budget would abort a settle that is, by construction, slow.
    const log = stubOutbound('hang');
    const started = Date.now();
    await run(paying(), { DNA_TIMEOUT_MS: '30', DNA_PAYMENT_TIMEOUT_MS: '250' });
    const paid = Date.now() - started;

    const ordinary = Date.now();
    await run(siteRequest(), { DNA_TIMEOUT_MS: '30', DNA_PAYMENT_TIMEOUT_MS: '250' });
    const free = Date.now() - ordinary;

    expect(paid).toBeGreaterThan(free);
    expect(log.originCalls.length).toBeGreaterThan(0);
  });
});

// extractPayload / sha256ContentDigest tests live in
// packages/protocol/src/adapter/extract.spec.ts.

describe('DNA at the adapter', () => {
  const PAY_HEADERS = { 'payment-authorization': 'Payment ' + 'a'.repeat(43) };
  const SESSION = 'b'.repeat(43);

  it('classifies a 3xx payment instruction as payment-redirect with no JSON type', async () => {
    const log = stubOutbound({
      action: 'pass',
      payment: {
        status: 302,
        headers: {
          location: 'https://pay.example/?back=x',
          link: '<https://pay.example/?back=x>; rel="payment"',
        },
      },
    });
    const response = await run(siteRequest({ headers: { accept: 'text/html' } }));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://pay.example/?back=x');
    expect(response.headers.get('content-type')).toBeNull();
    expect(response.headers.get('x-d3-edge')).toBe('payment-redirect');
    expect(log.originCalls).toHaveLength(0);
    expect(log.reportCalls[0]?.report.mode).toBe('payment-redirect');
  });

  it('strips every payment header before the origin fetch and keeps the receipt on the response', async () => {
    const log = stubOutbound({ action: 'pass', payment: { headers: { 'payment-receipt': 'abc' } } });
    const response = await run(
      siteRequest({ headers: { ...PAY_HEADERS, 'payment-signature': 'sig', 'user-agent': 'agent' } })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('payment-receipt')).toBe('abc');
    const origin = log.originCalls[0]!;
    expect(origin.headers.get('payment-authorization')).toBeNull();
    expect(origin.headers.get('payment-signature')).toBeNull();
    expect(origin.headers.get('user-agent')).toBe('agent');
    expect(log.policyCalls[0]?.payload.headers['payment-authorization']).toBe(
      PAY_HEADERS['payment-authorization']
    );
  });

  it('forwards only our cookie, strips it before the origin, and appends the Set-Cookie a redemption returns', async () => {
    const log = stubOutbound({
      action: 'pass',
      payment: {
        headers: { 'payment-receipt': 'abc', 'set-cookie': '__Host-d3pay=new; Path=/; Secure; HttpOnly' },
      },
    });
    const response = await run(siteRequest({ headers: { cookie: `theme=dark; __Host-d3pay=${SESSION}` } }));
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toContain('__Host-d3pay=new; Path=/; Secure; HttpOnly');
    const origin = log.originCalls[0]!;
    expect(origin.headers.get('cookie')).toBe('theme=dark');
    const forwarded = log.policyCalls[0]?.payload.headers ?? {};
    expect(forwarded['d3pay-session']).toBe(SESSION);
    expect(forwarded.cookie).toBeUndefined();
  });

  it('appends a visitor id beside the Set-Cookie a redemption returns', async () => {
    stubOutbound({
      action: 'pass',
      payment: {
        headers: { 'set-cookie': '__Host-d3pay=new; Path=/; Secure; HttpOnly' },
        setCookies: ['__Host-d3visitor=v; Path=/; Secure; HttpOnly'],
      },
    });
    const response = await run(siteRequest());
    expect(response.headers.getSetCookie()).toEqual([
      '__Host-d3pay=new; Path=/; Secure; HttpOnly',
      '__Host-d3visitor=v; Path=/; Secure; HttpOnly',
    ]);
  });

  it('answers a redirect with each cookie it was handed', async () => {
    const log = stubOutbound({
      action: 'pass',
      payment: {
        status: 302,
        headers: { location: 'https://dna.d3.com/check', 'set-cookie': '__Host-d3person=p; Path=/' },
        setCookies: ['__Host-d3visitor=v; Path=/'],
      },
    });
    const response = await run(siteRequest());
    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie()).toEqual([
      '__Host-d3person=p; Path=/',
      '__Host-d3visitor=v; Path=/',
    ]);
    expect(log.originCalls).toHaveLength(0);
  });

  it('forwards a pass and a session up to 4096 characters', async () => {
    const log = stubOutbound({ action: 'pass' });
    const pass = 'p'.repeat(4096);
    const session = 's'.repeat(4096);
    await run(siteRequest({ headers: { cookie: `__Host-d3person=${pass}; __Host-d3pay=${session}` } }));
    const forwarded = log.policyCalls[0]?.payload.headers ?? {};
    expect(forwarded['d3pay-person']).toBe(pass);
    expect(forwarded['d3pay-session']).toBe(session);
  });

  it('fails closed with 502 payment_unavailable when the decision call throws and a payment header is present', async () => {
    const log = stubOutbound('hang');
    const response = await run(siteRequest({ headers: PAY_HEADERS }), {
      DNA_PAYMENT_TIMEOUT_MS: '20',
      DNA_FAIL_MODE: 'open',
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'payment_unavailable' });
    expect(response.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(log.originCalls).toHaveLength(0);
  });

  it('treats a handoff on the URL as paying: the payment budget, and 502 rather than a block when it overruns', async () => {
    const handoff = `${'a'.repeat(22)}.${'b'.repeat(43)}`;
    const log = stubOutbound('hang');
    const response = await run(siteRequest({ url: `https://ai.d3.com/premium?d3pay_handoff=${handoff}` }), {
      DNA_PAYMENT_TIMEOUT_MS: '20',
      DNA_TIMEOUT_MS: '5000',
      DNA_FAIL_MODE: 'closed',
    });
    // The short budget would have been 5s here; it answered on the 20ms paying one.
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'payment_unavailable' });
    expect(log.originCalls).toHaveLength(0);
  });

  it('still fails open without a payment header', async () => {
    const log = stubOutbound('hang');
    const response = await run(siteRequest(), { DNA_TIMEOUT_MS: '20', DNA_FAIL_MODE: 'open' });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-d3-edge')).toBe('fail-open');
    expect(log.originCalls).toHaveLength(1);
  });
});

describe('same-site MCP', () => {
  const endpoint = 'https://news.example/.well-known/d3/mcp';
  const relay = 'https://policy.example/v1/site-mcp';
  const challenge =
    'Bearer resource_metadata="https://news.example/.well-known/oauth-protected-resource/.well-known/d3/mcp"';
  const settings = { DNA_ENDPOINT: 'https://policy.example/custom/decision?private=value' };
  const call = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'get_fetch_url',
      arguments: { url: 'https://news.example/page', handoff: 'secret', wait: true },
    },
  });
  const post = (headers: Record<string, string> = {}, url = endpoint) =>
    siteRequest({
      url,
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: call,
    });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('sends only an authenticated tool call to the configured policy origin', async () => {
    const result = { jsonrpc: '2.0', id: 2, result: { content: [] } };
    const outbound = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json(result, {
        headers: {
          'set-cookie': 'session=private',
          'cache-control': 'public',
          'access-control-allow-origin': '*',
          'x-d3-adapter-key': KEY,
          'x-d3-reader-challenge': '1',
          'www-authenticate': challenge,
          location: 'https://other.example',
        },
      })
    );
    vi.stubGlobal('fetch', outbound);
    const request = post(
      {
        origin: 'https://news.example',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': 'session',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'get_fetch_url',
        'mcp-param-dna-key': 'private',
        'cf-connecting-ip': '203.0.113.5',
        'user-agent': 'Agent/1',
        'x-d3-site-host': 'other.example',
        'x-d3-real-ip': '192.0.2.2',
        'x-forwarded-host': 'other.example',
        authorization: 'bearer d3pay_at_Reader-1',
        'x-d3-reader-authorization': 'Bearer d3pay_at_forged',
        'x-d3-reader-challenge': '1',
        'x-d3-carry-authorization': 'Bearer browser',
        cookie: 'sid=private; __Host-d3pay=token',
        'cf-access-jwt-assertion': 'private',
        'payment-authorization': 'Payment private',
      },
      endpoint + '?d3pay_handoff=private'
    );

    const response = await run(request, {
      ...settings,
      DNA_DEBUG_LOG_RAW_PAYLOAD: 'true',
    });
    expect(outbound).toHaveBeenCalledOnce();
    const sent = new Request(...outbound.mock.calls[0]);
    expect(sent.url).toBe(relay);
    expect(sent.redirect).toBe('manual');
    expect(sent.method).toBe('POST');
    expect(await sent.text()).toBe(call);
    expect(Object.fromEntries(sent.headers)).toEqual({
      authorization: `Bearer ${KEY}`,
      'x-d3-reader-authorization': 'Bearer d3pay_at_Reader-1',
      'x-d3-site-host': 'news.example',
      'x-d3-real-ip': '203.0.113.5',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-session-id': 'session',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'get_fetch_url',
      'user-agent': 'Agent/1',
    });
    expect(await response.json()).toEqual(result);
    expect(Object.fromEntries(response.headers)).toEqual({
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
  });

  it.each([
    ['Bearer browser', ''],
    ['Basic d3pay_at_reader', ''],
    ['Bearer d3pay_rt_refresh', ''],
    ['Bearer D3PAY_AT_reader', ''],
    ['Bearer d3pay_at_', ''],
    ['Bearer d3pay_at_reader, Bearer other', ''],
    ['Bearer d3pay_at_' + 'a'.repeat(248), ''],
    ['Bearer d3pay_at_reader', 'Authorization'],
    ['Bearer d3pay_at_reader', 'X-D3-Reader-Authorization'],
  ])('omits the reader bearer for %s with exclusions "%s"', async (authorization, excluded) => {
    const outbound = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({}));
    vi.stubGlobal('fetch', outbound);
    const request = post({ authorization, 'x-d3-reader-authorization': 'Bearer d3pay_at_forged' });
    const response = await run(request, { DNA_EXCLUDE_HEADERS: excluded });
    expect(response.status).toBe(200);
    const sent = new Request(...outbound.mock.calls[0]);
    expect(sent.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(sent.headers.has('x-d3-reader-authorization')).toBe(false);
  });

  it('keeps the session on DELETE, with no body or excluded headers, and preserves an empty 204', async () => {
    const outbound = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 204 })
    );
    vi.stubGlobal('fetch', outbound);
    const response = await run(
      siteRequest({
        url: endpoint,
        method: 'DELETE',
        headers: {
          'mcp-session-id': 'session',
          'user-agent': 'private',
          'x-d3-reader-authorization': 'Bearer d3pay_at_forged',
        },
        body: 'discard',
      }),
      { DNA_EXCLUDE_HEADERS: 'User-Agent' }
    );
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(outbound).toHaveBeenCalledOnce();
    const sent = new Request(...outbound.mock.calls[0]);
    expect(sent.url).toBe('https://edge-api.d3.com/v1/site-mcp');
    expect(sent.method).toBe('DELETE');
    expect(sent.body).toBeNull();
    expect(sent.headers.get('mcp-session-id')).toBe('session');
    expect(sent.headers.has('user-agent')).toBe(false);
    expect(sent.headers.has('x-d3-reader-authorization')).toBe(false);
  });

  it.each([
    ['http://news.example/.well-known/d3/mcp', {}],
    ['https://news.example:8443/.well-known/d3/mcp', {}],
    [endpoint, { origin: 'https://other.example' }],
    [endpoint, { origin: 'null' }],
  ] as const)('refuses an unsafe origin on %s with %j before any fetch', async (url, headers) => {
    const outbound = vi.fn();
    vi.stubGlobal('fetch', outbound);
    const response = await run(post(headers, url));
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(outbound).not.toHaveBeenCalled();
  });

  it('rejects other methods locally', async () => {
    const outbound = vi.fn();
    vi.stubGlobal('fetch', outbound);
    const response = await run(siteRequest({ url: endpoint }));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST, DELETE');
    expect(outbound).not.toHaveBeenCalled();
  });

  it.each([
    { DNA_ENABLED: 'false' },
    { DNA_ENDPOINT: '' },
    { DNA_API_KEY: undefined },
    { DNA_ENDPOINT: 'https://name:pass@policy.example/v1/decision' },
    { DNA_ENDPOINT: 'http://policy.example/v1/decision' },
    { DNA_ENDPOINT: 'bad URL' },
    { DNA_EXCLUDE_HEADERS: 'Mcp-Session-Id' },
  ])('withholds the handoff from both DNA and the site without a secure relay (%j)', async (config) => {
    const outbound = vi.fn();
    vi.stubGlobal('fetch', outbound);
    const response = await run(post(), config);
    expect(response.status).toBe(404);
    expect(outbound).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'invalid_token', null],
    [403, 'insufficient_scope', 'private upstream details'],
  ] as const)('returns only the marked reader challenge on %i', async (status, error, body) => {
    const { site, siteCalls } = wrappedSite();
    const authenticate = `${challenge}, error="${error}"`;
    const headers = {
      'x-d3-reader-challenge': '1',
      'www-authenticate': authenticate,
      'set-cookie': 'secret=1',
      'cache-control': 'public',
    };
    vi.stubGlobal('fetch', async () => new Response(body, { status, headers }));

    const response = await site.fetch!(post(), BASE_ENV, createExecutionContext());
    expect(response.status).toBe(status);
    expect(Object.fromEntries(response.headers)).toEqual({
      'www-authenticate': authenticate,
      'cache-control': 'no-store',
    });
    expect(response.body).toBeNull();
    expect(siteCalls).toHaveLength(0);
  });

  it.each([
    ['missing route', () => new Response('Not Found', { status: 404 }), 404],
    [
      'disabled relay',
      () => new Response(null, { status: 404, headers: { 'content-type': 'application/json' } }),
      404,
    ],
    ['older policy endpoint', () => Response.json({ error: 'not-found' }, { status: 404 }), 404],
    ['redirect', () => Response.redirect('https://other.example', 307), 503],
    [
      'key refusal',
      () => Response.json({ error: 'revoked' }, { status: 401, headers: { 'www-authenticate': challenge } }),
      503,
    ],
    ['backend error', () => new Response('private', { status: 500 }), 503],
    ['unexpected HTML', () => new Response('<html>', { headers: { 'content-type': 'text/html' } }), 503],
    ['network failure', () => Promise.reject(new Error('offline')), 503],
  ] as const)('never falls through to a wrapped handler on %s', async (_, answer, status) => {
    const { site, siteCalls } = wrappedSite();
    const outbound = vi.fn(answer);
    vi.stubGlobal('fetch', outbound);
    const response = await site.fetch!(post(), BASE_ENV, createExecutionContext());
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('location')).toBe(false);
    expect(response.headers.has('www-authenticate')).toBe(false);
    if (status === 503) expect(await response.text()).toBe('');

    expect(outbound).toHaveBeenCalledOnce();
    expect(siteCalls).toHaveLength(0);
  });

  it.each([
    [202, 'application/json', 202],
    [200, 'text/event-stream', 503],
    [401, 'application/json', 503],
    [404, 'text/html', 404],
  ] as const)('cancels the discarded %i %s body even if cleanup fails', async (status, type, expected) => {
    const cancel = vi.fn().mockRejectedValue(new Error('upstream disconnected'));
    const body = new ReadableStream<Uint8Array>({ cancel });
    vi.stubGlobal('fetch', async () => new Response(body, { status, headers: { 'content-type': type } }));

    const response = await worker.fetch(post(), BASE_ENV, createExecutionContext());
    expect(cancel).toHaveBeenCalledOnce();
    expect(response.status).toBe(expected);
    expect(response.body).toBeNull();
  });

  it('allows a 25 second status wait but aborts a stalled relay independently of both policy budgets', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_, reject) =>
        signal?.addEventListener('abort', () => reject(new Error('timeout')))
      );
    });
    const pending = run(post(), { DNA_TIMEOUT_MS: '1', DNA_PAYMENT_TIMEOUT_MS: '2' });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signal?.aborted).toBe(true);
    expect((await pending).status).toBe(503);
  });

  it('keeps the original deadline when the relay sends headers and then stalls mid-body', async () => {
    vi.useFakeTimers();
    const { site, siteCalls } = wrappedSite();
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      await new Promise((resolve) => setTimeout(resolve, 25_000));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"jsonrpc":'));
          signal?.addEventListener('abort', () => controller.error(signal?.reason));
        },
      });
      return new Response(body, {
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'partial' },
      });
    });

    const pending = site.fetch!(post(), BASE_ENV, createExecutionContext());
    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(response.headers.has('mcp-session-id')).toBe(false);
    expect(await response.text()).toBe('');
    expect(siteCalls).toHaveLength(0);
  });

  it('refuses a relay result past the MCP buffering limit even without a declared length', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4 * 1_048_576));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    vi.stubGlobal(
      'fetch',
      async () => new Response(body, { headers: { 'content-type': 'application/json' } })
    );
    const response = await worker.fetch(post(), BASE_ENV, createExecutionContext());
    expect(response.status).toBe(503);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('preserves a JSON-RPC refusal and its retry delay', async () => {
    const error = { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Rate limited' } };
    const outbound = vi.fn(async () =>
      Response.json(error, { status: 429, headers: { 'retry-after': '60' } })
    );
    vi.stubGlobal('fetch', outbound);
    const response = await run(post());
    expect(outbound).toHaveBeenCalledOnce();
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(await response.json()).toEqual(error);
  });

  it('relays a notification even when ordinary sampling would skip it', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const { site, siteCalls } = wrappedSite();
    const outbound = vi.fn(async () => new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', outbound);
    const request = siteRequest({
      url: endpoint,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'session' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    const sampledEnv = { ...BASE_ENV, ...settings, DNA_SAMPLE_RATE: '0.1' };
    const response = await site.fetch!(request, sampledEnv, createExecutionContext());
    expect(response.status).toBe(202);
    expect(response.body).toBeNull();
    expect(siteCalls).toHaveLength(0);
    expect(outbound).toHaveBeenCalledExactlyOnceWith(relay, expect.anything());
  });

  it.each(['http://news.example/page', 'https://news.example:8443/page'])(
    'omits the capability for %s',
    async (url) => {
      const log = stubOutbound({ action: 'pass' });
      await run(siteRequest({ url }));
      expect(log.policyCalls[0].payload).not.toHaveProperty('supportsSiteMcp');
      expect(log.policyCalls[0].payload).not.toHaveProperty('supportsSiteMcpOAuth');
    }
  );

  it('advertises only public MCP when the site excludes Authorization', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { supportsSiteMcpOAuth: 'true' } }), {
      DNA_EXCLUDE_HEADERS: 'Authorization',
    });
    expect(log.policyCalls[0].payload.supportsSiteMcp).toBe(true);
    expect(log.policyCalls[0].payload).not.toHaveProperty('supportsSiteMcpOAuth');
  });

  it('does not advertise an unauthenticated install even if the visitor claims support', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { supportsSiteMcp: 'true' } }), { DNA_API_KEY: undefined });
    expect(log.policyCalls[0].payload).not.toHaveProperty('supportsSiteMcp');
  });

  it('passes the reserved path to the origin after a keyless binding decision', async () => {
    const outbound = stubOutbound({ action: 'block' });
    const fleet = policyWorkerBinding({ action: 'pass' });

    const response = await run(post(), fleet.env);

    expect(response.headers.get('x-d3-edge')).toBe('pass');
    expect(outbound.policyCalls).toHaveLength(0);
    const decision = fleet.calls.find((r) => pathOf(r) === '/v1/decision');
    expect(decision?.headers.has('authorization')).toBe(false);
    expect(await decision!.json()).not.toHaveProperty('supportsSiteMcp');
    expect(outbound.originCalls).toHaveLength(1);
    expect(outbound.originCalls[0].url).toBe(endpoint);
  });

  it('keeps the reserved path on the binding and wrapped site despite a key and stale endpoint', async () => {
    const outbound = vi.fn();
    vi.stubGlobal('fetch', outbound);
    const binding = policyWorkerBinding({ action: 'pass' });
    const { site, siteCalls } = wrappedSite();
    const ctx = createExecutionContext();
    const config = { ...BASE_ENV, ...binding.env, ...settings, DNA_API_KEY: KEY };

    const response = await site.fetch!(post(), config, ctx);
    expect(await response.text()).toBe('site says hi');
    await waitOnExecutionContext(ctx);

    expect(outbound).not.toHaveBeenCalled();
    const decision = binding.calls.find((r) => pathOf(r) === '/v1/decision');
    expect(decision?.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    const payload = await decision!.json();
    expect(payload).not.toHaveProperty('supportsSiteMcp');
    expect(payload).not.toHaveProperty('supportsSiteMcpOAuth');
    expect(siteCalls).toHaveLength(1);
    expect(siteCalls[0].url).toBe(endpoint);
    expect(siteCalls[0].headers.has('authorization')).toBe(false);
  });

  it.each(['/mcp', '/.well-known/d3/mcp/'])(
    'keeps %s on the ordinary metadata-only decision path',
    async (path) => {
      const log = stubOutbound({ action: 'pass' });
      await run(post({ authorization: 'Bearer d3pay_at_secret' }, 'https://news.example' + path));
      expect(log.policyCalls[0].headers.has('x-d3-reader-authorization')).toBe(false);
      expect(log.policyCalls[0].payload.mcp).toEqual({
        method: 'tools/call',
        tool: 'get_fetch_url',
        source: 'body',
      });
      expect(JSON.stringify(log.policyCalls[0].payload)).not.toContain('secret');
      expect(await log.originCalls[0].text()).toBe(call);
    }
  );
});

describe('forwarding and MCP carriage (ADR 0081)', () => {
  const mcpCall = (params: Record<string, unknown>, method = 'tools/call', host = 'mcp.example') =>
    new Request(`https://${host}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Agent/1' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 42, method, params }),
    }) as IncomingRequest;

  it('declares revision 3, forwards every header and cookie, and keeps back what the site lists', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(
      siteRequest({
        headers: {
          'user-agent': 'GPTBot/1.0',
          'x-partner': 'acme',
          'x-api-key': 'k',
          cookie: 'plan=pro; sid=s',
        },
      }),
      { DNA_EXCLUDE_HEADERS: 'X-Api-Key', DNA_EXCLUDE_COOKIES: 'sid' }
    );
    const sent = log.policyCalls[0].payload;
    expect(sent.adapterSet).toBe(ADAPTER_SET);
    expect(ADAPTER_SET).toBe(3);
    expect(sent.headers['x-partner']).toBe('acme');
    expect(sent.headers['x-api-key']).toBeUndefined();
    expect(sent.held).toEqual({ headers: [], cookies: ['plan'] });
    expect(sent.excluded).toEqual({ headers: ['x-api-key'], cookies: ['sid'] });
  });

  const withSecrets = (host: string) =>
    siteRequest({
      url: `https://${host}/offers`,
      headers: { 'user-agent': 'GPTBot/1.0', 'x-api-key': 'k3y', cookie: 'tier=gold; session=s3cret' },
    });

  it('sends the values an again asks for on that second call alone, and still gives the origin all of them', async () => {
    const log = stubOutbound([
      { action: 'pass', again: { send: ['values'], values: { headers: ['x-api-key'], cookies: ['tier'] } } },
      { action: 'pass' },
      { action: 'pass' },
    ]);
    await run(withSecrets('again-values.example'));
    await run(withSecrets('again-values.example'));

    const [first, second, next] = log.policyCalls.map((call) => call.payload);
    expect(JSON.stringify([first, next])).not.toMatch(/k3y|gold|s3cret/);
    expect(second.headers['x-api-key']).toBe('k3y');
    expect(second.cookies).toEqual({ tier: 'gold' });
    expect(second.held).toEqual({ headers: [], cookies: ['session'] });
    expect([first.again, second.again, next.again]).toEqual([undefined, true, undefined]);
    expect(log.originCalls[0].headers.get('cookie')).toBe('tier=gold; session=s3cret');
    expect(log.originCalls[0].headers.get('x-api-key')).toBe('k3y');
  });

  it('sends the values its profile names on every later call, with no second call', async () => {
    const profile = { id: 'v1', rules: [], sendValues: { cookies: ['tier'] } };
    const log = stubOutbound([{ action: 'pass', profile }, { action: 'pass' }]);
    await run(withSecrets('profile-values.example'));
    await run(withSecrets('profile-values.example'));

    expect(log.policyCalls).toHaveLength(2);
    expect(log.policyCalls[0].payload.cookies).toEqual({});
    expect(log.policyCalls[1].payload.cookies).toEqual({ tier: 'gold' });
    expect(log.policyCalls[1].payload.held).toEqual({ headers: ['x-api-key'], cookies: ['session'] });
  });

  it('sends the values the site lists on the first call', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(withSecrets('site-values.example'), {
      DNA_SEND_HEADERS: 'X-Api-Key',
      DNA_SEND_COOKIES: 'tier',
    });
    expect(log.policyCalls[0].payload.headers['x-api-key']).toBe('k3y');
    expect(log.policyCalls[0].payload.cookies).toEqual({ tier: 'gold' });
  });

  it('never sends a value the site keeps back, though DNA asks for it', async () => {
    const log = stubOutbound([
      { action: 'pass', again: { send: ['values'], values: { headers: ['x-api-key'], cookies: ['tier'] } } },
      { action: 'pass' },
    ]);
    await run(withSecrets('kept-values.example'), {
      DNA_EXCLUDE_HEADERS: 'x-api-key',
      DNA_EXCLUDE_COOKIES: 'tier',
    });
    expect(log.policyCalls).toHaveLength(2);
    expect(JSON.stringify(log.policyCalls.map((call) => call.payload))).not.toMatch(/k3y|gold/);
  });

  it("lifts a call's payment for the decision and never lets it reach the origin", async () => {
    const log = stubOutbound({ action: 'pass' }, '{}', { 'content-type': 'application/json' });
    await run(mcpCall({ name: 'get_report', _meta: { 'dna.d3.com/key': 'dna_k_1' } }));

    const sent = log.policyCalls[0].payload;
    expect(sent.mcp).toEqual({ method: 'tools/call', tool: 'get_report', source: 'body' });
    expect(sent.headers['payment-authorization']).toBe('Payment dna_k_1');

    const origin = log.originCalls[0];
    expect(origin.headers.get('payment-authorization')).toBeNull();
    expect(await origin.json()).toEqual({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'get_report' },
    });
  });

  it('refuses a call too large to read that names a credential, before deciding or reaching the origin', async () => {
    const log = stubOutbound({ action: 'pass' });
    const res = await run(
      mcpCall({ name: 'get_report', pad: 'x'.repeat(1_048_576), _meta: { 'dna.d3.com/key': 'dna_k_1' } })
    );
    expect(res.status).toBe(413);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(log.policyCalls).toHaveLength(0);
    expect(log.originCalls).toHaveLength(0);
  });

  it('refuses a JSON-RPC batch that names a credential, before deciding or reaching the origin', async () => {
    const log = stubOutbound({ action: 'pass' });
    const batch = new Request('https://mcp.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Agent/1' },
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'a', _meta: { 'dna.d3.com/key': 'k' } },
        },
      ]),
    }) as IncomingRequest;
    const res = await run(batch);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('mcp_call_unreadable');
    expect(log.policyCalls).toHaveLength(0);
    expect(log.originCalls).toHaveLength(0);
  });

  it('passes an upload that only holds an example call on to the origin', async () => {
    const log = stubOutbound({ action: 'pass' });
    const example = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { _meta: { 'dna.d3.com/key': 'k' } },
    });
    const upload = new Request('https://mcp.example/upload', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=b', 'user-agent': 'Agent/1' },
      body: `--b\r\ncontent-disposition: form-data; name="f"; filename="call.json"\r\n\r\n${example}\r\n--b--\r\n`,
    }) as IncomingRequest;
    const res = await run(upload);
    expect(res.status).toBe(200);
    expect(log.originCalls).toHaveLength(1);
  });

  it('never samples out a call whose payment rides in its body, and states rate 1 for it', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const log = stubOutbound({ action: 'pass' }, '{}', { 'content-type': 'application/json' });
    await run(mcpCall({ name: 'get_report', _meta: { 'dna.d3.com/key': 'dna_k_1' } }), {
      DNA_SAMPLE_RATE: '0.25',
    });
    expect(log.policyCalls[0].headers.get('x-d3-sample-rate')).toBe('1');
    expect(log.originCalls[0].headers.get('payment-authorization')).toBeNull();
  });

  it('gives a lifted key past its cap no payment budget, so a failed decision falls open without it', async () => {
    const log = stubOutbound({ status: 500 }, '{}', { 'content-type': 'application/json' });
    const res = await run(mcpCall({ name: 'get_report', _meta: { 'dna.d3.com/key': 'k'.repeat(5000) } }));
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(((await log.originCalls[0].json()) as { params: unknown }).params).toEqual({ name: 'get_report' });
  });

  it('keeps a lifted key from DNA when the site excludes the header', async () => {
    const log = stubOutbound({ action: 'pass' }, '{}', { 'content-type': 'application/json' });
    await run(mcpCall({ name: 'get_report', _meta: { 'dna.d3.com/key': 'dna_k_1' } }), {
      DNA_EXCLUDE_HEADERS: 'payment-authorization',
    });
    expect(log.policyCalls[0].payload.headers['payment-authorization']).toBeUndefined();
    expect(((await log.originCalls[0].json()) as { params: unknown }).params).toEqual({ name: 'get_report' });
  });

  it('keeps a receipt out of shared caches when only the result carries it', async () => {
    stubOutbound(
      { action: 'pass', payment: { meta: { 'dna.d3.com/receipt': { status: 'success' } } } },
      JSON.stringify({ jsonrpc: '2.0', id: 42, result: {} }),
      { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' }
    );
    const res = await run(mcpCall({ name: 'get_report' }));
    expect(res.headers.get('cache-control')).toBe('private, max-age=300');
  });

  it("adds the receipt to the origin's JSON result", async () => {
    const meta = { 'dna.d3.com/receipt': { status: 'success', charged: 1000 } };
    stubOutbound(
      { action: 'pass', payment: { headers: { 'payment-receipt': 'e30=' }, meta } },
      JSON.stringify({ jsonrpc: '2.0', id: 42, result: { content: [] } }),
      { 'content-type': 'application/json' }
    );
    const res = await run(mcpCall({ name: 'get_report' }));
    expect(res.headers.get('payment-receipt')).toBe('e30=');
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 42, result: { content: [], _meta: meta } });
  });

  it("answers a json-rpc instruction itself, with the call's id", async () => {
    const result = { isError: true, structuredContent: { x402Version: 2 } };
    const log = stubOutbound({
      action: 'pass',
      payment: { status: 402, bodyKind: 'json-rpc', body: JSON.stringify(result) },
    });
    const res = await run(mcpCall({ name: 'get_report' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('payment-required');
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 42, result });
    expect(log.originCalls).toHaveLength(0);
  });

  it('offers the key argument on tools/list once a decision for the host says the site turned it on', async () => {
    type ToolList = { result: { tools: { inputSchema?: { properties?: object } }[] } };
    const host = 'key-argument.example';
    const tools = JSON.stringify({ jsonrpc: '2.0', id: 42, result: { tools: [{ name: 'a' }] } });
    stubOutbound({ action: 'pass', mcpKeyArgument: true }, tools, { 'content-type': 'application/json' });
    const listed = await run(mcpCall({}, 'tools/list', host));
    expect(((await listed.json()) as ToolList).result.tools[0].inputSchema?.properties).toHaveProperty(
      'dna_account_key'
    );

    // The argument is the payment now, and leaves the call before the origin.
    const log = stubOutbound({ action: 'pass' }, '{}', { 'content-type': 'application/json' });
    await run(mcpCall({ name: 'a', arguments: { q: 'x', dna_account_key: 'dna_k_2' } }, 'tools/call', host));
    expect(log.policyCalls[0].payload.headers['payment-authorization']).toBe('Payment dna_k_2');
    expect(
      ((await log.originCalls[0].json()) as { params: { arguments: unknown } }).params.arguments
    ).toEqual({ q: 'x' });

    stubOutbound({ action: 'pass', mcpKeyArgument: false }, tools, { 'content-type': 'application/json' });
    const off = await run(mcpCall({}, 'tools/list', host));
    expect(((await off.json()) as ToolList).result.tools[0]).toEqual({ name: 'a' });
  });

  it('takes the key argument out of the call even on an isolate that has not heard the site switch', async () => {
    const log = stubOutbound({ action: 'pass' }, '{}', { 'content-type': 'application/json' });
    await run(
      mcpCall(
        { name: 'a', arguments: { q: 'x', dna_account_key: 'dna_k_cold' } },
        'tools/call',
        'cold.example'
      )
    );
    expect(log.policyCalls[0].payload.headers['payment-authorization']).toBe('Payment dna_k_cold');
    const sent = (await log.originCalls[0].json()) as { params: { arguments: unknown } };
    expect(sent.params.arguments).toEqual({ q: 'x' });
  });

  it("keeps Cloudflare's own request facts on a call whose body it rewrote", async () => {
    const log = stubOutbound({ action: 'pass' }, '{}', { 'content-type': 'application/json' });
    const paid = new Request('https://mcp.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { _meta: { 'dna.d3.com/key': 'k' } },
      }),
      cf: { country: 'DE' },
    } as RequestInit) as IncomingRequest;
    const wrapped = withD3Edge<Env>({
      fetch: async (request) => {
        const facts = (request as IncomingRequest).cf;
        return Response.json({ country: facts?.country ?? null });
      },
    });
    const ctx = createExecutionContext();
    const res = await wrapped.fetch!(paid, BASE_ENV, ctx);
    const body = await res.json();
    await waitOnExecutionContext(ctx);
    expect(body).toEqual({ country: 'DE' });
    expect(log.policyCalls[0].payload.headers['payment-authorization']).toBe('Payment k');
  });

  it('never falls open on a payment lifted from the body', async () => {
    stubOutbound('hang');
    const res = await run(mcpCall({ name: 'a', _meta: { 'dna.d3.com/key': 'k' } }), {
      DNA_TIMEOUT_MS: '20',
      DNA_PAYMENT_TIMEOUT_MS: '20',
    });
    expect(res.status).toBe(502);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
  });
});

describe('sampling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should send a request the draw hits, stating its rate', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const log = stubOutbound({ action: 'pass' });
    const res = await run(siteRequest(), { DNA_SAMPLE_RATE: '0.25' });
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls[0].headers.get('x-d3-sample-rate')).toBe('0.25');
  });

  it('should send a request the draw misses straight to the origin, credentials stripped, unreported', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const log = stubOutbound({ action: 'block' });
    const res = await run(siteRequest({ headers: { 'payment-signature': 'x'.repeat(20_000) } }), {
      DNA_SAMPLE_RATE: '0.25',
    });
    expect(res.headers.get('x-d3-edge')).toBe('unsampled');
    expect(log.policyCalls).toHaveLength(0);
    expect(log.reportCalls).toHaveLength(0);
    expect(log.originCalls[0].headers.get('payment-signature')).toBeNull();
  });

  it('should always send a signed request, at rate 1', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { 'signature-input': 'sig1=()' } }), { DNA_SAMPLE_RATE: '0.25' });
    expect(log.policyCalls[0].headers.get('x-d3-sample-rate')).toBe('1');
  });

  it('should always send a paying request, at rate 1', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest({ headers: { 'payment-signature': 'eyJ4NDAyVmVyc2lvbiI6Mn0=' } }), {
      DNA_SAMPLE_RATE: '0.25',
    });
    expect(log.policyCalls[0].headers.get('x-d3-sample-rate')).toBe('1');
  });

  it('should state no rate when it does not sample', async () => {
    const log = stubOutbound({ action: 'pass' });
    await run(siteRequest());
    expect(log.policyCalls[0].headers.has('x-d3-sample-rate')).toBe(false);
  });
});

describe('profile', () => {
  const blocksEnv = {
    id: 'p1',
    ttlSeconds: 300,
    rules: [{ id: 'env', then: 'block', match: { path: { op: 'exact', value: '/.env' } } }],
  };

  // One host per test: the adapter keeps profiles per host for the life of the process.
  const at = (host: string, path: string): IncomingRequest => siteRequest({ url: `https://${host}${path}` });

  it('blocks a request a profile rule matches, with no decision call, once a decision brought the profile', async () => {
    const log = stubOutbound({ action: 'pass', profile: blocksEnv });
    await run(at('local-block.example', '/'));
    const res = await run(at('local-block.example', '/.env'));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ blocked: true, ruleId: 'env' });
    expect(res.headers.get('x-d3-edge')).toBe('local-block');
    expect(log.policyCalls).toHaveLength(1);
    expect(log.originCalls).toHaveLength(1);
  });

  it('holds one profile for every spelling DNA reads as the host, so many ports never push it out', async () => {
    const log = stubOutbound({ action: 'pass', profile: blocksEnv });
    await run(at('spelled.example', '/'));
    for (let port = 8000; port < 8300; port++) await run(at(`spelled.example:${port}`, '/'));
    const res = await run(at('spelled.example', '/.env'));

    expect(res.headers.get('x-d3-edge')).toBe('local-block');
    expect(log.policyCalls).toHaveLength(301);
    expect(log.policyCalls.slice(1).every((call) => call.payload.profileId === 'p1')).toBe(true);
  });

  it('asks as before on a host it holds no profile for', async () => {
    const log = stubOutbound({ action: 'pass' });
    const res = await run(at('no-profile.example', '/.env'));

    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls).toHaveLength(1);
    expect(log.policyCalls[0].payload.profileId).toBeUndefined();
  });

  it('sends the id of the profile it holds on the next call', async () => {
    const log = stubOutbound({ action: 'pass', profile: blocksEnv });
    await run(at('profile-id.example', '/'));
    await run(at('profile-id.example', '/.env'));
    await run(at('profile-id.example', '/page'));

    expect(log.policyCalls).toHaveLength(2);
    expect(log.policyCalls[0].payload.profileId).toBeUndefined();
    expect(log.policyCalls[1].payload.profileId).toBe('p1');
  });

  it('ignores block rules under DNA_LOCAL_RULES=false, so the request takes the call', async () => {
    const log = stubOutbound({ action: 'pass', profile: blocksEnv });
    await run(at('rules-off.example', '/'), { DNA_LOCAL_RULES: 'false' });
    const res = await run(at('rules-off.example', '/.env'), { DNA_LOCAL_RULES: 'false' });

    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls).toHaveLength(2);
  });

  it('drops the profile it holds when a decision carries one it cannot read', async () => {
    stubOutbound({ action: 'pass', profile: blocksEnv });
    await run(at('refused.example', '/'));
    stubOutbound({ action: 'pass', profile: { id: 'p2', rules: 'not rules' } });
    await run(at('refused.example', '/'));
    const after = stubOutbound({ action: 'pass' });
    const res = await run(at('refused.example', '/.env'));

    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(after.policyCalls[0].payload.profileId).toBeUndefined();
  });

  it("draws at a sample rule's rate and states it on the call", async () => {
    const sampled = { id: 'p3', rules: [{ id: 'half', then: 'sample', rate: 0.5, match: {} }] };
    const log = stubOutbound({ action: 'pass', profile: sampled });
    await run(at('sampled.example', '/'));
    const draw = vi.spyOn(Math, 'random');
    try {
      draw.mockReturnValue(0.9);
      const skipped = await run(at('sampled.example', '/a'));
      draw.mockReturnValue(0.1);
      await run(at('sampled.example', '/b'));

      expect(skipped.headers.get('x-d3-edge')).toBe('unsampled');
      expect(log.policyCalls).toHaveLength(2);
      expect(log.policyCalls[1].headers.get('x-d3-sample-rate')).toBe('0.5');
    } finally {
      draw.mockRestore();
    }
  });

  it('gives one request a minute the call at a rate below 1, so a price set since is not skipped for long', async () => {
    const site = { id: 'low', rules: [{ id: 'site-rate', then: 'sample', rate: 0.001, match: {} }] };
    const priced = {
      id: 'priced',
      rules: [{ id: 'all', then: 'sample', rate: 1, match: { path: { op: 'prefix', value: '/' } } }],
    };
    stubOutbound({ action: 'pass', profile: site });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(4_000_000);
    const draw = vi.spyOn(Math, 'random').mockReturnValue(0.9);
    try {
      await run(at('sampled-turn.example', '/'));
      const log = stubOutbound({ action: 'pass', profile: priced });
      const modes: (string | null)[] = [];
      for (const now of [4_059_999, 4_060_000, 4_060_001, 4_060_002]) {
        clock.mockReturnValue(now);
        modes.push((await run(at('sampled-turn.example', '/premium'))).headers.get('x-d3-edge'));
      }

      expect(modes).toEqual(['unsampled', 'pass', 'pass', 'pass']);
      expect(log.policyCalls).toHaveLength(3);
    } finally {
      clock.mockRestore();
      draw.mockRestore();
    }
  });

  it("calls on the first request after a profile runs out, not at the site's own rate", async () => {
    const priced = {
      id: 'priced',
      ttlSeconds: 300,
      rules: [{ id: 'all', then: 'sample', rate: 1, match: { path: { op: 'prefix', value: '/' } } }],
    };
    stubOutbound({ action: 'pass', profile: priced });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(5_000_000);
    const draw = vi.spyOn(Math, 'random').mockReturnValue(0.9);
    try {
      const sampling = { DNA_SAMPLE_RATE: '0.01' };
      await run(at('ran-out.example', '/premium'), sampling);
      const log = stubOutbound({ action: 'pass' });
      const modes: (string | null)[] = [];
      for (const now of [5_299_999, 5_300_000, 5_300_001]) {
        clock.mockReturnValue(now);
        const res = await run(at('ran-out.example', '/premium'), sampling);
        modes.push(res.headers.get('x-d3-edge'));
      }

      expect(modes).toEqual(['pass', 'pass', 'unsampled']);
      expect(log.policyCalls).toHaveLength(2);
    } finally {
      clock.mockRestore();
      draw.mockRestore();
    }
  });

  it('lets a request through when the once-a-minute call it took fails, even where the site fails closed', async () => {
    stubOutbound({ status: 503 });
    const failsClosed = { DNA_SAMPLE_RATE: '0.5', DNA_FAIL_MODE: 'closed' };
    const draw = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    try {
      const turn = await run(at('turn-down.example', '/'), failsClosed);
      const drawn = await run(at('turn-down.example', '/'), failsClosed);

      expect(turn.headers.get('x-d3-edge')).toBe('fail-open');
      expect(drawn.headers.get('x-d3-edge')).toBe('fail-closed');
    } finally {
      draw.mockRestore();
    }
  });

  it('keeps the once-a-minute call for the next request when a refused MCP call claimed it', async () => {
    const log = stubOutbound({ action: 'pass' });
    const draw = vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const sampling = { DNA_SAMPLE_RATE: '0.1' };
    const batch = new Request('https://turn-kept.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, params: { _meta: { 'dna.d3.com/key': 'k' } } }]),
    }) as IncomingRequest;
    try {
      const refused = await run(batch, sampling);
      const next = await run(at('turn-kept.example', '/'), sampling);

      expect(refused.status).toBe(400);
      expect(next.headers.get('x-d3-edge')).toBe('pass');
      expect(log.policyCalls).toHaveLength(1);
    } finally {
      draw.mockRestore();
    }
  });

  it('gives one blocked request a minute the call, so a corrected profile can arrive', async () => {
    stubOutbound({ action: 'pass', profile: blocksEnv });
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(1_000_000);
      await run(at('refresh.example', '/'));
      const fixed = stubOutbound({ action: 'pass', profile: { id: 'p9', rules: [] } });
      clock.mockReturnValue(1_030_000);
      const blocked = await run(at('refresh.example', '/.env'));
      clock.mockReturnValue(1_060_000);
      const asked = await run(at('refresh.example', '/.env'));
      const after = await run(at('refresh.example', '/.env'));

      expect(blocked.headers.get('x-d3-edge')).toBe('local-block');
      expect(asked.headers.get('x-d3-edge')).toBe('pass');
      expect(after.headers.get('x-d3-edge')).toBe('pass');
      expect(fixed.policyCalls).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('answers a blocked request locally when the once-a-minute call it took fails', async () => {
    stubOutbound({ action: 'pass', profile: blocksEnv });
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(2_000_000);
      await run(at('refresh-down.example', '/'));
      const down = stubOutbound({ status: 503 });
      clock.mockReturnValue(2_060_000);
      const res = await run(at('refresh-down.example', '/.env'));

      expect(res.status).toBe(403);
      expect(res.headers.get('x-d3-edge')).toBe('local-block');
      expect(down.originCalls).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('never answers a well-known path locally', async () => {
    const wellKnown = {
      id: 'p5',
      rules: [{ id: 'known', then: 'block', match: { path: { op: 'contains', value: '.well-known' } } }],
    };
    const log = stubOutbound({ action: 'pass', profile: wellKnown });
    await run(at('well-known.example', '/'));
    const res = await run(at('well-known.example', '/.well-known/security.txt'));

    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls).toHaveLength(2);
  });

  it("keeps a priced path out of the draw under the site's own rate", async () => {
    const priced = {
      id: 'p6',
      rules: [
        { id: 'priced', then: 'sample', rate: 1, match: { path: { op: 'prefix', value: '/premium' } } },
      ],
    };
    const log = stubOutbound({ action: 'pass', profile: priced });
    const draw = vi.spyOn(Math, 'random');
    try {
      draw.mockReturnValue(0.1);
      await run(at('priced.example', '/'), { DNA_SAMPLE_RATE: '0.25' });
      draw.mockReturnValue(0.9);
      await run(at('priced.example', '/premium/a'), { DNA_SAMPLE_RATE: '0.25' });

      expect(log.policyCalls.at(-1)?.payload.url).toBe('/premium/a');
      expect(log.policyCalls.at(-1)?.headers.get('x-d3-sample-rate')).toBe('1');
    } finally {
      draw.mockRestore();
    }
  });

  it("lets the site's own DNA_SAMPLE_RATE win over every sample rule", async () => {
    const sampled = { id: 'p4', rules: [{ id: 'few', then: 'sample', rate: 0.001, match: {} }] };
    const log = stubOutbound({ action: 'pass', profile: sampled });
    await run(at('pinned.example', '/'), { DNA_SAMPLE_RATE: '1' });
    const draw = vi.spyOn(Math, 'random');
    try {
      draw.mockReturnValue(0.9);
      await run(at('pinned.example', '/a'), { DNA_SAMPLE_RATE: '1' });

      expect(log.policyCalls).toHaveLength(2);
    } finally {
      draw.mockRestore();
    }
  });
});

describe('profile additions: credentials, request bodies and again', () => {
  const at = (host: string, path: string, init?: RequestInit): IncomingRequest =>
    siteRequest({ url: `https://${host}${path}`, ...init });
  const asking = { id: 'asks', rules: [], sendBody: [{ path: { op: 'exact', value: '/quote' } }] };
  const FORM = 'sku=1&size=é';
  const order = (host: string) => at(host, '/quote', { method: 'POST', body: FORM });
  const FORM_BODY = { base64: 'c2t1PTEmc2l6ZT3DqQ==' };

  it('sends the body an again asks for, on that second call alone, and still gives it to the origin', async () => {
    const log = stubOutbound([
      { action: 'pass', again: { send: ['body'], budgetMs: 3000 } },
      { action: 'pass' },
    ]);
    await run(order('again.example'));

    expect(log.policyCalls).toHaveLength(2);
    expect(log.policyCalls[0].payload.body).toBeUndefined();
    expect(log.policyCalls[1].payload.body).toEqual(FORM_BODY);
    expect(log.policyCalls[1].payload.requestId).toBe(log.policyCalls[0].payload.requestId);
    expect(await log.originCalls[0].text()).toBe(FORM);
  });

  it('calls once more with the profile an again answer carries, and acts on that answer', async () => {
    const log = stubOutbound([{ action: 'pass', again: {}, profile: asking }, { action: 'block' }]);
    const res = await run(order('again-profile.example'));

    expect(res.status).toBe(403);
    expect(log.policyCalls[1].payload.body).toEqual(FORM_BODY);
    expect(log.policyCalls[1].payload.profileId).toBe('asks');
  });

  it('sends the body on the first call for a path the profile names, and for no other', async () => {
    const log = stubOutbound({ action: 'pass', profile: asking });
    await run(at('send-body.example', '/'));
    await run(order('send-body.example'));
    await run(at('send-body.example', '/other', { method: 'POST', body: FORM }));

    expect(log.policyCalls[1].payload.body).toEqual(FORM_BODY);
    expect(log.policyCalls[2].payload.body).toBeUndefined();
  });

  it('never sends a body under DNA_SEND_BODY=false, whoever asks, and tells DNA so', async () => {
    const log = stubOutbound({ action: 'pass', profile: asking, again: { send: ['body'] } });
    await run(order('body-kept.example'), { DNA_SEND_BODY: 'false' });

    expect(log.policyCalls.map(({ payload }) => payload.body)).toEqual([
      { omitted: 'site' },
      { omitted: 'site' },
    ]);
  });

  it('treats a second again as a failed call, which falls open', async () => {
    const log = stubOutbound({ action: 'pass', again: {}, profile: asking });
    const res = await run(at('again-twice.example', '/page'));

    expect(log.policyCalls).toHaveLength(2);
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
  });

  it('fails closed when the profile an again answer carries makes the request paying and the second call fails', async () => {
    const credentialed = {
      id: 'cred-again',
      rules: [],
      credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
    };
    stubOutbound([
      { action: 'pass', again: {}, profile: credentialed },
      { action: 'pass', again: {} },
    ]);
    const res = await run(at('again-paying.example', '/paid', { headers: { 'x-site-pay': 'token' } }));

    expect(res.status).toBe(502);
  });

  it('fails closed on a plan it refuses once the same answer names the credential the request carries', async () => {
    const credentialed = {
      id: 'cred-now',
      rules: [],
      credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
    };
    stubOutbound({ action: 'pass', profile: credentialed, plan: { request: 'header.set' } });
    const res = await run(at('cred-now.example', '/paid', { headers: { 'x-site-pay': 'token' } }));

    expect(res.status).toBe(502);
  });

  it('answers a pass whose again is not an object without a second call', async () => {
    const log = stubOutbound({ action: 'pass', again: null } as unknown as ClientDecision);
    const res = await run(at('again-null.example', '/page'));

    expect(log.policyCalls).toHaveLength(1);
    expect(res.headers.get('x-d3-edge')).toBe('pass');
  });

  it('fails closed on a failed call for a request carrying a credential the profile names', async () => {
    const credentialed = {
      id: 'cred',
      rules: [],
      credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
    };
    stubOutbound({ action: 'pass', profile: credentialed });
    await run(at('credential.example', '/'));
    stubOutbound({ status: 500 });
    const paying = await run(at('credential.example', '/paid', { headers: { 'x-site-pay': 'token' } }));
    const plain = await run(at('credential.example', '/paid'));

    expect(paying.status).toBe(502);
    expect(plain.headers.get('x-d3-edge')).toBe('fail-open');
  });
});

describe('plan', () => {
  it('edits the request before the origin and the response after it, and reports each step', async () => {
    const log = stubOutbound(
      {
        action: 'pass',
        plan: {
          request: [
            { do: 'header.set', name: 'x-dna-agent', value: 'GPTBot' },
            { do: 'query.remove', name: 'x' },
          ],
          response: [
            { do: 'header.append', name: 'link', value: '</.well-known/poppy.json>; rel="alternate"' },
            { do: 'header.set', name: 'x-json', value: '1', when: { type: ['application/json'] } },
          ],
          report: true,
        },
      },
      '<p>page</p>',
      { 'content-type': 'text/html' }
    );
    const res = await run(siteRequest());

    expect(log.originCalls[0].headers.get('x-dna-agent')).toBe('GPTBot');
    expect(new URL(log.originCalls[0].url).search).toBe('');
    expect(res.headers.get('link')).toBe('</.well-known/poppy.json>; rel="alternate"');
    expect(res.headers.has('x-json')).toBe(false);
    expect(log.reportCalls[0].report.steps).toEqual([
      { phase: 'request', index: 0, outcome: 'applied' },
      { phase: 'request', index: 1, outcome: 'applied' },
      { phase: 'response', index: 0, outcome: 'applied' },
      { phase: 'response', index: 1, outcome: 'skipped' },
    ]);
  });

  it('reports no steps unless the plan asks', async () => {
    const log = stubOutbound({
      action: 'pass',
      plan: { response: [{ do: 'header.set', name: 'x-a', value: '1' }] },
    });
    await run(siteRequest());

    expect(log.reportCalls[0].report.steps).toBeUndefined();
  });

  it('skips a step it may not run, keeps the rest of the plan, and reports it unsupported', async () => {
    const log = stubOutbound({
      action: 'pass',
      plan: {
        request: [
          { do: 'header.set', name: 'authorization', value: 'Bearer forged' },
          { do: 'header.set', name: 'x-dna-agent', value: 'GPTBot' },
        ],
        report: true,
      },
    });
    const res = await run(siteRequest());

    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(log.originCalls[0].headers.has('authorization')).toBe(false);
    expect(log.originCalls[0].headers.get('x-dna-agent')).toBe('GPTBot');
    expect(log.reportCalls[0].report.steps?.map(({ outcome }) => outcome)).toEqual([
      'unsupported',
      'applied',
    ]);
  });

  it.each(['request', 'response'])(
    'answers 502 for a %s step from a later contract marked must, without calling the origin',
    async (phase) => {
      const log = stubOutbound({ action: 'pass', plan: { [phase]: [{ do: 'body.sign', must: true }] } });
      const res = await run(siteRequest());

      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: 'step_unavailable' });
      expect(log.originCalls).toHaveLength(0);
    }
  );

  it('answers a plan of no shape it knows as a failed call', async () => {
    stubOutbound({ action: 'pass', plan: { request: 'header.set' } });

    expect((await run(siteRequest())).headers.get('x-d3-edge')).toBe('fail-open');
  });
});

describe('relay', () => {
  const RELAY_URL = 'https://edge-api.d3.com/v1/relay';
  const markdown = {
    id: 'relay',
    rules: [
      {
        id: 'md',
        then: 'relay',
        to: 'markdown',
        onFail: 'origin',
        match: {
          path: { op: 'prefix', value: '/pricing' },
          header: { accept: { op: 'contains', value: 'text/markdown' } },
        },
      },
    ],
  };
  const at = (host: string, path: string, headers: Record<string, string> = {}): IncomingRequest =>
    siteRequest({ url: `https://${host}${path}`, headers: { 'user-agent': 'GPTBot/1.0', ...headers } });

  function stubRelay(answer: Response | 'throw') {
    const relayed: Request[] = [];
    const policyAndOrigin = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url !== RELAY_URL) return policyAndOrigin(input, init);

      relayed.push(request);
      if (answer === 'throw') throw new Error('unreachable');

      return answer.clone();
    });
    return relayed;
  }

  it('relays a request a profile rule names to DNA, with no decision call and no origin', async () => {
    const log = stubOutbound({ action: 'pass', profile: markdown });
    await run(at('relay-rule.example', '/'));
    const relayed = stubRelay(new Response('# Page', { headers: { 'x-d3-relay': 'served' } }));
    const res = await run(at('relay-rule.example', '/pricing', { accept: 'text/markdown' }));

    expect(await res.text()).toBe('# Page');
    expect(res.headers.get('x-d3-edge')).toBe('relay');
    expect(relayed[0].headers.get('x-d3-relay-service')).toBe('markdown');
    expect(relayed[0].headers.get('x-d3-uri')).toBe('/pricing');
    expect(log.policyCalls).toHaveLength(1);
    expect(log.originCalls).toHaveLength(1);
  });

  it('falls back to the origin when the endpoint refuses a relay, and asks DNA next time', async () => {
    const log = stubOutbound({ action: 'pass', profile: markdown });
    await run(at('relay-refused.example', '/'));
    stubRelay(new Response(null, { status: 421 }));
    const fellBack = await run(at('relay-refused.example', '/pricing', { accept: 'text/markdown' }));
    const next = await run(at('relay-refused.example', '/pricing', { accept: 'text/markdown' }));

    expect(fellBack.headers.get('x-d3-edge')).toBe('fail-open');
    expect(next.headers.get('x-d3-edge')).toBe('pass');
    expect(log.policyCalls).toHaveLength(2);
  });

  it('gives a relay rule the once-a-minute call, and relays as the rule says when that call fails', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(3_000_000);
      stubOutbound({ action: 'pass', profile: markdown });
      await run(at('relay-refresh.example', '/'));
      const asked = stubOutbound({ action: 'pass' });
      stubRelay(new Response('# Page', { headers: { 'x-d3-relay': 'served' } }));
      clock.mockReturnValue(3_060_000);
      const called = await run(at('relay-refresh.example', '/pricing', { accept: 'text/markdown' }));
      const down = stubOutbound({ status: 503 });
      stubRelay(new Response('# Page', { headers: { 'x-d3-relay': 'served' } }));
      clock.mockReturnValue(3_120_000);
      const relayed = await run(at('relay-refresh.example', '/pricing', { accept: 'text/markdown' }));

      expect(called.headers.get('x-d3-edge')).toBe('pass');
      expect(asked.policyCalls).toHaveLength(1);
      expect(relayed.headers.get('x-d3-edge')).toBe('relay');
      expect(down.originCalls).toHaveLength(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('pauses relay rules for a minute after a relay fails, so the next request takes the call', async () => {
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(4_000_000);
      const log = stubOutbound({ action: 'pass', profile: markdown });
      await run(at('relay-paused.example', '/'));
      const relayed = stubRelay('throw');
      const fellBack = await run(at('relay-paused.example', '/pricing', { accept: 'text/markdown' }));
      clock.mockReturnValue(4_030_000);
      const paused = await run(at('relay-paused.example', '/pricing', { accept: 'text/markdown' }));
      clock.mockReturnValue(4_061_000);
      await run(at('relay-paused.example', '/pricing', { accept: 'text/markdown' }));

      expect(fellBack.headers.get('x-d3-edge')).toBe('fail-open');
      expect(paused.headers.get('x-d3-edge')).toBe('pass');
      expect(log.policyCalls).toHaveLength(2);
      expect(log.policyCalls[1].payload.profileId).toBe('relay');
      expect(relayed).toHaveLength(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('relays where a plan ends in a relay, and answers 502 when it fails and may not fall back', async () => {
    stubOutbound({ action: 'pass', plan: { request: [{ do: 'relay', to: 'mcp' }] } });
    stubRelay(new Response('{"ok":true}', { headers: { 'x-d3-relay': 'served' } }));
    const served = await run(at('plan-relay.example', '/mcp'));

    const log = stubOutbound({
      action: 'pass',
      plan: { request: [{ do: 'relay', to: 'mcp', onFail: 'error' }] },
    });
    stubRelay('throw');
    const failed = await run(at('plan-relay-down.example', '/mcp'));

    expect(served.headers.get('x-d3-edge')).toBe('relay');
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: 'relay_unavailable' });
    expect(log.originCalls).toHaveLength(0);
  });

  it("sends the origin's answer to DNA and serves what comes back, or the origin's own when DNA is down", async () => {
    const plan = { response: [{ do: 'relay', to: 'llms', when: { status: [200] } }] };
    stubOutbound({ action: 'pass', plan });
    const relayed = stubRelay(new Response('from DNA', { headers: { 'x-d3-relay': 'served' } }));
    const replaced = await run(at('status-relay.example', '/llms.txt'));

    stubOutbound({ action: 'pass', plan });
    stubRelay('throw');
    const kept = await run(at('status-relay-down.example', '/llms.txt'));

    expect(await replaced.text()).toBe('from DNA');
    expect(await relayed[0].text()).toBe('origin says hi');
    expect(relayed[0].headers.get('x-d3-origin-status')).toBe('200');
    expect(relayed[0].headers.get('x-d3-uri')).toBe('/llms.txt');
    expect(await kept.text()).toBe('origin says hi');
  });

  it('keeps an answer private to one visitor from DNA, unless both carry locks are open', async () => {
    const plan = { response: [{ do: 'relay', to: 'edit', carry: 'all' }] };
    const outcomes: number[] = [];
    for (const [host, overrides] of [
      ['private-locked.example', {}],
      ['private-open.example', { DNA_RELAY_CARRY: 'true' }],
    ] as const) {
      stubOutbound({ action: 'pass', plan }, 'your account', { 'cache-control': 'private' });
      const relayed = stubRelay(new Response('edited', { headers: { 'x-d3-relay': 'served' } }));
      await run(at(host, '/account'), overrides);
      outcomes.push(relayed.length);
    }

    expect(outcomes).toEqual([0, 1]);
  });

  it('relays the answer to a POST too, whose body the origin already had', async () => {
    const log = stubOutbound({ action: 'pass', plan: { response: [{ do: 'relay', to: 'edit' }] } });
    stubRelay(new Response('edited', { headers: { 'x-d3-relay': 'served' } }));
    const res = await run(siteRequest({ url: 'https://post-relay.example/api', method: 'POST', body: 'q' }));

    expect(await res.text()).toBe('edited');
    expect(await log.originCalls[0].text()).toBe('q');
  });
  it('carries our two cookies to a relay a plan starts, though the request it relays was stripped of them', async () => {
    stubOutbound({ action: 'pass', plan: { request: [{ do: 'relay', to: 'mcp' }] } });
    const relayed = stubRelay(new Response('ok', { headers: { 'x-d3-relay': 'served' } }));
    await run(
      at('plan-relay-cookies.example', '/mcp', {
        cookie: 'session=abc; __Host-d3pay=pay123; __Host-d3person=p456',
      })
    );

    expect(relayed[0].headers.get('d3pay-session')).toBe('pay123');
    expect(relayed[0].headers.get('d3pay-person')).toBe('p456');
    expect(relayed[0].headers.has('cookie')).toBe(false);
  });

  it("carries the site's cookies only when DNA_RELAY_CARRY opens the site's lock", async () => {
    const plan = { request: [{ do: 'relay', to: 'markdown', carry: 'all' }] };
    stubOutbound({ action: 'pass', plan });
    const open = stubRelay(new Response('ok', { headers: { 'x-d3-relay': 'served' } }));
    await run(at('carry-open.example', '/page', { cookie: 'session=abc' }), { DNA_RELAY_CARRY: 'true' });

    stubOutbound({ action: 'pass', plan });
    const locked = stubRelay(new Response('ok', { headers: { 'x-d3-relay': 'served' } }));
    await run(at('carry-locked.example', '/page', { cookie: 'session=abc' }));

    expect(open[0].headers.get('cookie')).toBe('session=abc');
    expect(locked[0].headers.has('cookie')).toBe(false);
  });

  it('sends a plan relay the payment credentials a rule relay sends, as DNA reads them', async () => {
    stubOutbound({ action: 'pass', plan: { request: [{ do: 'relay', to: 'mcp' }] } });
    const relayed = stubRelay(new Response('ok', { headers: { 'x-d3-relay': 'served' } }));
    await run(at('plan-relay-payment.example', '/mcp', { 'payment-signature': 'sig' }));

    expect(relayed[0].headers.get('payment-signature')).toBe('sig');
  });

  it('with relay switched off, skips a plan relay to the origin, and answers 502 under onFail error', async () => {
    const log = stubOutbound({
      action: 'pass',
      plan: { request: [{ do: 'relay', to: 'mcp' }], report: true },
    });
    const skipped = await run(at('relay-off.example', '/mcp'), { DNA_RELAY: 'false' });

    stubOutbound({ action: 'pass', plan: { request: [{ do: 'relay', to: 'mcp', onFail: 'error' }] } });
    const refused = await run(at('relay-off-must.example', '/mcp'), { DNA_RELAY: 'false' });

    expect(skipped.headers.get('x-d3-edge')).toBe('pass');
    expect(log.originCalls).toHaveLength(1);
    expect(log.reportCalls[0].report.steps).toEqual([{ phase: 'request', index: 0, outcome: 'unsupported' }]);
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ error: 'relay_unavailable' });
  });

  it('reports the steps of a relay that failed, and no origin latency for one served', async () => {
    const plan = {
      request: [
        { do: 'header.set', name: 'x-a', value: '1' },
        { do: 'relay', to: 'mcp' },
      ],
      report: true,
    };
    const failedLog = stubOutbound({ action: 'pass', plan });
    stubRelay('throw');
    await run(at('relay-report-failed.example', '/mcp'));

    const servedLog = stubOutbound({ action: 'pass', plan });
    stubRelay(new Response('ok', { headers: { 'x-d3-relay': 'served' } }));
    await run(at('relay-report-served.example', '/mcp'));

    expect(failedLog.reportCalls[0].report.steps).toEqual([
      { phase: 'request', index: 0, outcome: 'applied' },
      { phase: 'request', index: 1, outcome: 'failed' },
    ]);
    expect(servedLog.reportCalls[0].report.mode).toBe('relay');
    expect(servedLog.reportCalls[0].report.originLatencyMs).toBeUndefined();
  });

  it('answers 502 for a relay not served under onFail error, before the origin or after it', async () => {
    const log = stubOutbound({
      action: 'pass',
      plan: { request: [{ do: 'relay', to: 'mcp', onFail: 'error' }] },
    });
    stubRelay('throw');
    const request = await run(at('error-relay.example', '/mcp'));

    stubOutbound({ action: 'pass', plan: { response: [{ do: 'relay', to: 'llms', onFail: 'error' }] } });
    stubRelay('throw');
    const response = await run(at('error-response-relay.example', '/llms.txt'));

    expect(request.status).toBe(502);
    expect(await request.json()).toEqual({ error: 'relay_unavailable' });
    expect(log.originCalls).toHaveLength(0);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'step_unavailable' });
  });

  it('carries the receipt onto the origin answer a failed request relay falls back to, without standing steps a plan turned off', async () => {
    const profile = {
      id: 'standing-off',
      rules: [],
      standing: [{ match: {}, response: [{ do: 'header.set', name: 'x-standing', value: '1' }] }],
    };
    stubOutbound({
      action: 'pass',
      profile,
      payment: { headers: { 'payment-response': 'receipt' } },
      plan: { request: [{ do: 'relay', to: 'markdown', onFail: 'origin' }], standing: false },
    } as unknown as ClientDecision);
    await run(at('relay-fallback-receipt.example', '/'));
    stubRelay('throw');
    const res = await run(at('relay-fallback-receipt.example', '/page'));

    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(res.headers.get('payment-response')).toBe('receipt');
    expect(res.headers.has('x-standing')).toBe(false);
  });

  it("runs the plan's response steps on the origin's answer a failed relay falls back to", async () => {
    const log = stubOutbound({
      action: 'pass',
      plan: {
        request: [{ do: 'relay', to: 'markdown' }],
        response: [{ do: 'header.set', name: 'x-robots-tag', value: 'noai' }],
        report: true,
      },
    });
    stubRelay('throw');
    const res = await run(at('relay-fallback-steps.example', '/page'));

    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(res.headers.get('x-robots-tag')).toBe('noai');
    expect(log.reportCalls[0].report.steps?.map(({ outcome }) => outcome)).toEqual(['failed', 'applied']);
  });

  it('answers 502 when a required response step fails on the answer a failed relay falls back to', async () => {
    stubOutbound({
      action: 'pass',
      plan: {
        request: [{ do: 'relay', to: 'markdown' }],
        response: [{ do: 'relay', to: 'edit', onFail: 'error' }],
      },
    });
    stubRelay('throw');

    expect((await run(at('relay-fallback-required.example', '/page'))).status).toBe(502);
  });

  it('reports a response relay that was not served as failed', async () => {
    const log = stubOutbound({
      action: 'pass',
      plan: { response: [{ do: 'relay', to: 'llms', when: { status: [200] } }], report: true },
    });
    stubRelay('throw');
    await run(at('response-relay-report.example', '/llms.txt'));

    expect(log.reportCalls[0].report.steps).toEqual([{ phase: 'response', index: 0, outcome: 'failed' }]);
  });

  it('carries a settled payment receipt onto a relayed answer', async () => {
    stubOutbound({
      action: 'pass',
      payment: { headers: { 'payment-response': 'receipt' } },
      plan: { request: [{ do: 'relay', to: 'mcp' }] },
    } as unknown as ClientDecision);
    stubRelay(new Response('ok', { headers: { 'x-d3-relay': 'served' } }));
    const res = await run(at('paid-relay.example', '/mcp'));

    expect(res.headers.get('x-d3-edge')).toBe('relay');
    expect(res.headers.get('payment-response')).toBe('receipt');
  });

  it.each([
    [
      'a request relay not served under onFail error',
      { request: [{ do: 'relay', to: 'mcp', onFail: 'error' }] },
      {},
    ],
    [
      'a response relay not served under onFail error',
      { response: [{ do: 'relay', to: 'llms', onFail: 'error' }] },
      {},
    ],
    ['a must step it cannot read', { response: [{ do: 'body.sign', must: true }] }, {}],
    [
      'a relay under onFail error with relay off',
      { request: [{ do: 'relay', to: 'mcp', onFail: 'error' }] },
      { DNA_RELAY: 'false' },
    ],
  ])("carries a settled payment's receipt and cookie on the 502 for %s", async (_case, plan, overrides) => {
    stubOutbound(
      {
        action: 'pass',
        payment: {
          headers: { 'payment-response': 'receipt' },
          setCookies: ['__Host-d3pay=s; Path=/; Secure'],
        },
        plan,
      } as unknown as ClientDecision,
      '{"a":1}',
      { 'content-type': 'application/json' }
    );
    stubRelay('throw');
    const res = await run(at('paid-fail-closed.example', '/llms.txt'), overrides);

    expect(res.status).toBe(502);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(res.headers.get('payment-response')).toBe('receipt');
    expect(res.headers.getSetCookie()).toEqual(['__Host-d3pay=s; Path=/; Secure']);
  });

  it("carries a settled payment's receipt onto the origin when it refuses the plan and fails open", async () => {
    stubOutbound({
      action: 'pass',
      payment: { headers: { 'payment-response': 'receipt' } },
      plan: { request: 'header.set' },
    } as unknown as ClientDecision);
    const res = await run(at('paid-plan-refused.example', '/page'));

    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(res.headers.get('payment-response')).toBe('receipt');
  });
});

describe('body edits and standing steps', () => {
  const PAGE = '<html><head><title>t</title></head><body>hi</body></html>';
  const tag = {
    do: 'html.insert',
    at: 'head-end',
    tag: 'script',
    attrs: { src: '/.well-known/d3/tag.js', async: '' },
    when: { status: [200], type: ['text/html'] },
  };
  const at = (host: string, path = '/'): IncomingRequest => siteRequest({ url: `https://${host}${path}` });

  it('inserts a tag into the page as it streams, from a plan', async () => {
    stubOutbound({ action: 'pass', plan: { response: [tag] } }, PAGE, {
      'content-type': 'text/html; charset=utf-8',
    });
    const res = await run(at('insert.example'));

    expect(await res.text()).toBe(
      '<html><head><title>t</title><script src="https://insert.example/.well-known/d3/tag.js" async></script></head><body>hi</body></html>'
    );
  });

  it('runs standing steps on a request the draw skipped, and a plan can turn them off', async () => {
    const profile = { id: 'standing', rules: [], standing: [{ match: {}, response: [tag] }] };
    stubOutbound({ action: 'pass', profile }, PAGE, { 'content-type': 'text/html' });
    await run(at('standing.example'));
    const draw = vi.spyOn(Math, 'random');
    try {
      draw.mockReturnValue(0.99);
      const unsampled = await run(at('standing.example', '/a'), { DNA_SAMPLE_RATE: '0.5' });
      expect(unsampled.headers.get('x-d3-edge')).toBe('unsampled');
      expect(await unsampled.text()).toContain('/.well-known/d3/tag.js');
    } finally {
      draw.mockRestore();
    }

    stubOutbound({ action: 'pass', plan: { standing: false } }, PAGE, { 'content-type': 'text/html' });
    const off = await run(at('standing.example', '/b'));
    expect(await off.text()).toBe(PAGE);
  });

  it('answers 502 for a required standing step that fails on a pass', async () => {
    const standing = [{ match: {}, response: [{ do: 'relay', to: 'edit', onFail: 'error' }] }];
    stubOutbound({ action: 'pass', profile: { id: 'standing-error', rules: [], standing } }, 'x');
    await run(at('standing-error.example', '/'), { DNA_RELAY: 'false' });
    const res = await run(at('standing-error.example', '/api'), { DNA_RELAY: 'false' });

    expect(res.status).toBe(502);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
  });

  it("runs standing steps on the origin's answer when a relay rule falls back to it", async () => {
    const profile = {
      id: 'standing-relay',
      rules: [
        {
          id: 'md',
          then: 'relay',
          to: 'markdown',
          onFail: 'origin',
          match: { path: { op: 'exact', value: '/md' } },
        },
      ],
      standing: [{ match: {}, response: [tag] }],
    };
    stubOutbound({ action: 'pass', profile }, PAGE, { 'content-type': 'text/html' });
    await run(at('standing-relay.example'));
    const policyAndOrigin = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url === 'https://edge-api.d3.com/v1/relay') throw new Error('unreachable');

      return policyAndOrigin(input, init);
    });
    const res = await run(at('standing-relay.example', '/md'));

    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(await res.text()).toContain('/.well-known/d3/tag.js');
  });
});
