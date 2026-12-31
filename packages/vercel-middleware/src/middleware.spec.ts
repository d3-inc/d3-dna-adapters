import { FORWARDS_ALL_SINCE, type ClientDecision, type ResponseReport } from '@d3-inc/d3-dna-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { D3MiddlewareConfig } from './env';
import { createD3Middleware, type MiddlewareDeps } from './middleware';

const URL = 'https://edge-api.d3.com/v1/decision';
const REPORT_URL = 'https://edge-api.d3.com/v1/report';
const KEY = 'd3_k_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaAAAAAA';
const BASE_CONFIG: D3MiddlewareConfig = { endpoint: URL, apiKey: KEY, timeoutMs: 1000 };

interface Harness {
  deps: MiddlewareDeps;
  nextCalls: Array<{ headers?: HeadersInit; request?: { headers?: Headers } }>;
  rewriteCalls: Array<{ destination: string; request?: { headers?: Headers } }>;
  policyCalls: Array<{ headers: Record<string, string>; body: unknown }>;
  reportCalls: Array<{ headers: Record<string, string>; report: ResponseReport }>;
  flushReports: () => Promise<void>;
}

// Fakes the Vercel seams so the middleware runs in plain Node. `hang` answers
// only when the middleware's own budget aborts the call.
function harness(
  decision: ClientDecision | ClientDecision[] | { status: number } | 'throw' | 'hang'
): Harness {
  const nextCalls: Harness['nextCalls'] = [];
  const rewriteCalls: Harness['rewriteCalls'] = [];
  const policyCalls: Harness['policyCalls'] = [];
  const reportCalls: Harness['reportCalls'] = [];
  const pendingReports: Promise<unknown>[] = [];
  const deps: MiddlewareDeps = {
    next: (init) => {
      nextCalls.push(init ?? {});
      return new Response(null, { status: 200, headers: init?.headers });
    },
    rewrite: (destination, init) => {
      rewriteCalls.push({ destination, request: init?.request });
      return new Response(null, { status: 200, headers: init?.headers });
    },
    ipAddress: () => '203.0.113.7',
    waitUntil: (promise) => {
      pendingReports.push(promise);
    },
    fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === REPORT_URL) {
        reportCalls.push({
          headers: (init?.headers as Record<string, string>) ?? {},
          report: JSON.parse(init?.body as string) as ResponseReport,
        });
        return new Response(null, { status: 202 });
      }

      policyCalls.push({
        headers: (init?.headers as Record<string, string>) ?? {},
        body: init?.body ? JSON.parse(init.body as string) : undefined,
      });
      if (decision === 'throw') throw new Error('boom');

      if (decision === 'hang') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }

      if (!Array.isArray(decision) && 'status' in decision && !('action' in decision)) {
        return new Response('boom', { status: decision.status });
      }

      // A list answers each call in turn, and repeats its last answer.
      return Response.json(
        Array.isArray(decision) ? decision[Math.min(policyCalls.length, decision.length) - 1] : decision
      );
    }) as typeof fetch,
  };
  return {
    deps,
    nextCalls,
    rewriteCalls,
    policyCalls,
    reportCalls,
    flushReports: async () => void (await Promise.all(pendingReports)),
  };
}

function siteRequest(url = 'https://ai.d3.com/page?x=1') {
  return new Request(url, { headers: { 'user-agent': 'GPTBot/1.0' } });
}

describe('createD3Middleware', () => {
  it('passes to the site and tags the response on a pass decision', async () => {
    const h = harness({ action: 'pass', policyAction: 'log-only' });
    const mw = createD3Middleware(BASE_CONFIG, h.deps);
    const res = await mw(siteRequest());

    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(h.nextCalls).toHaveLength(1);

    expect(h.policyCalls[0].headers.authorization).toBe(`Bearer ${KEY}`);
    expect(h.policyCalls[0].headers['dna-adapter']).toBe('vercel-middleware:0.0.0-test');
    expect(h.policyCalls[0].body).toMatchObject({
      method: 'GET',
      url: '/page?x=1',
      host: 'ai.d3.com',
      ip: '203.0.113.7',
      adapterSet: FORWARDS_ALL_SINCE,
    });
  });

  it('forwards every header and cookie but what the config keeps back, and echoes it', async () => {
    const h = harness({ action: 'pass' });
    await createD3Middleware(
      { ...BASE_CONFIG, excludeHeaders: ['X-Api-Key'], excludeCookies: 'sid' },
      h.deps
    )(
      new Request('https://ai.d3.com/page', {
        headers: {
          'user-agent': 'GPTBot/1.0',
          'x-api-key': 'k',
          'x-partner': 'acme',
          cookie: 'sid=s; plan=pro',
        },
      })
    );
    const body = h.policyCalls[0].body as {
      headers: Record<string, string>;
      held: unknown;
      excluded: unknown;
    };
    expect(body.headers['x-partner']).toBe('acme');
    expect(body.headers['x-api-key']).toBeUndefined();
    expect(body.held).toEqual({ headers: [], cookies: ['plan'] });
    expect(body.excluded).toEqual({ headers: ['x-api-key'], cookies: ['sid'] });
  });

  it('sends the values an again asks for, then those its profile names, and no other', async () => {
    const profile = { id: 'v1', rules: [], sendValues: { cookies: ['tier'] } };
    const again = { send: ['values'], values: { headers: ['x-api-key'] } };
    const h = harness([{ action: 'pass', profile, again }, { action: 'pass' }, { action: 'pass' }]);
    const middleware = createD3Middleware(BASE_CONFIG, h.deps);
    const visit = () =>
      middleware(
        new Request('https://values.example/offers', {
          headers: { 'x-api-key': 'k3y', cookie: 'tier=gold; session=s3cret' },
        })
      );
    await visit();
    await visit();

    const [first, second, next] = h.policyCalls.map(
      (sent) =>
        sent.body as { headers: Record<string, string>; cookies: unknown; held: unknown; again?: true }
    );
    expect(JSON.stringify(first)).not.toMatch(/k3y|gold|s3cret/);
    expect(second.headers['x-api-key']).toBe('k3y');
    expect(second.cookies).toEqual({ tier: 'gold' });
    expect(next.cookies).toEqual({ tier: 'gold' });
    expect(next.held).toEqual({ headers: ['x-api-key'], cookies: ['session'] });
    expect([first.again, second.again, next.again]).toEqual([undefined, true, undefined]);
  });

  it('forwards every header but the credentials as debugHeaders only when configured', async () => {
    const request = () =>
      new Request('https://ai.d3.com/page', {
        headers: { 'user-agent': 'GPTBot/1.0', 'x-custom': 'v', cookie: 'session=secret' },
      });
    const off = harness({ action: 'pass' });
    await createD3Middleware(BASE_CONFIG, off.deps)(request());
    expect((off.policyCalls[0].body as { debugHeaders?: unknown }).debugHeaders).toBeUndefined();

    const on = harness({ action: 'pass' });
    await createD3Middleware({ ...BASE_CONFIG, debugLogRawPayload: true }, on.deps)(request());
    expect((on.policyCalls[0].body as { debugHeaders: unknown }).debugHeaders).toEqual({
      'user-agent': 'GPTBot/1.0',
      'x-custom': 'v',
    });
  });

  it('returns a machine-readable 403 on block, without calling next()', async () => {
    const h = harness({
      action: 'block',
      policyAction: 'block',
      ruleId: 'block:gptbot',
      verdict: { verified: false, tier: 'derived', reason: 'no-signature', identity: 'gptbot' },
    });
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());

    expect(res.status).toBe(403);
    expect(res.headers.get('x-d3-edge')).toBe('block');
    expect(await res.json()).toEqual({
      blocked: true,
      ruleId: 'block:gptbot',
      tier: 'derived',
      identity: 'gptbot',
    });
    expect(h.nextCalls).toHaveLength(0);
  });

  it('fails open (passes) when the policy call errors', async () => {
    const h = harness('throw');
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
    expect(res.status).toBe(200);
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(h.nextCalls).toHaveLength(1);
  });

  it('still keeps our credentials off the upstream when it fails open', async () => {
    const h = harness('throw');
    // No pay cookie: a paying request never falls open, it answers 502.
    await createD3Middleware(
      BASE_CONFIG,
      h.deps
    )(
      new Request('https://ai.d3.com/page', {
        headers: { 'user-agent': 'GPTBot/1.0', cookie: `theme=dark; __Host-d3person=${'p'.repeat(43)}` },
      })
    );

    const upstream = h.nextCalls[0]?.request?.headers;
    expect(upstream?.get('cookie')).toBe('theme=dark');
    expect(upstream?.get('d3pay-person')).toBeNull();
  });

  it('fails open on a non-2xx policy response', async () => {
    const h = harness({ status: 500 });
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
  });

  it('fails closed (403) when the site opts in', async () => {
    const h = harness('throw');
    const res = await createD3Middleware({ ...BASE_CONFIG, failMode: 'closed' }, h.deps)(siteRequest());
    expect(res.status).toBe(403);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(h.nextCalls).toHaveLength(0);
  });

  it('is a passthrough when no policy worker is configured', async () => {
    const h = harness({ action: 'pass' });
    const res = await createD3Middleware({}, h.deps)(siteRequest());
    expect(res.headers.get('x-d3-edge')).toBe('disabled');
    expect(h.policyCalls).toHaveLength(0);
    expect(h.nextCalls).toHaveLength(1);
  });

  it('calls the default endpoint with the key when the API key is all that is configured', async () => {
    const h = harness({ action: 'pass' });
    const res = await createD3Middleware({ apiKey: KEY }, h.deps)(siteRequest());
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(h.policyCalls).toHaveLength(1);
    expect(h.policyCalls[0].headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('is a passthrough when switched off with enabled: false', async () => {
    const h = harness({ action: 'pass' });
    const res = await createD3Middleware({ apiKey: KEY, enabled: false }, h.deps)(siteRequest());
    expect(res.headers.get('x-d3-edge')).toBe('disabled');
    expect(h.policyCalls).toHaveLength(0);
  });

  describe('outcome reports', () => {
    it('reports a pass via waitUntil with no status (origin response is unobservable)', async () => {
      const h = harness({ action: 'pass', policyAction: 'log-only' });
      await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
      await h.flushReports();

      expect(h.reportCalls).toHaveLength(1);
      const { headers, report } = h.reportCalls[0];
      expect(headers.authorization).toBe(`Bearer ${KEY}`);
      expect(report).toMatchObject({
        requestId: (h.policyCalls[0].body as { requestId: string }).requestId,
        host: 'ai.d3.com',
        path: '/page',
        method: 'GET',
        mode: 'pass',
      });
      expect(report.status).toBeUndefined();
      expect(report.originLatencyMs).toBeUndefined();
    });

    it('reports a block with the 403 it built', async () => {
      const h = harness({ action: 'block', policyAction: 'block' });
      await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
      await h.flushReports();

      expect(h.reportCalls[0].report).toMatchObject({ mode: 'block', status: 403 });
    });

    it('tags a 200 payment instruction as a stub, not as the money gate failing closed', async () => {
      const h = harness({ action: 'pass', payment: { status: 200, headers: {}, body: '{"how":"x"}' } });
      const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
      await h.flushReports();
      expect(res.status).toBe(200);
      expect(res.headers.get('x-d3-edge')).toBe('payment-stub');
      expect(h.reportCalls[0].report).toMatchObject({ mode: 'payment-stub', status: 200 });
    });

    it('carries the answer it built, whole, and nothing for a pass it cannot see', async () => {
      const block = harness({ action: 'block', policyAction: 'block', ruleId: 'block:gptbot' });
      await createD3Middleware(BASE_CONFIG, block.deps)(siteRequest());
      await block.flushReports();
      expect(block.reportCalls[0].report.answer).toEqual({
        headers: { 'content-type': 'application/json; charset=utf-8', 'x-d3-edge': 'block' },
        body: JSON.stringify({ blocked: true, ruleId: 'block:gptbot', tier: undefined, identity: undefined }),
      });

      const challenge = harness({
        action: 'pass',
        payment: {
          status: 402,
          headers: { 'www-authenticate': 'Payment realm="ai.d3.com"' },
          body: '{"error":"payment_required"}',
        },
      });
      await createD3Middleware(BASE_CONFIG, challenge.deps)(siteRequest());
      await challenge.flushReports();
      expect(challenge.reportCalls[0].report).toMatchObject({
        mode: 'payment-required',
        status: 402,
        answer: {
          headers: { 'www-authenticate': 'Payment realm="ai.d3.com"' },
          body: '{"error":"payment_required"}',
        },
      });

      const passed = harness({ action: 'pass' });
      await createD3Middleware(BASE_CONFIG, passed.deps)(siteRequest());
      await passed.flushReports();
      expect(passed.reportCalls[0].report.answer).toBeUndefined();
    });

    it('reports fail-open and fail-closed outcomes', async () => {
      let h = harness('throw');
      await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
      await h.flushReports();
      expect(h.reportCalls[0].report.mode).toBe('fail-open');
      expect(h.reportCalls[0].report.status).toBeUndefined();

      h = harness('throw');
      await createD3Middleware({ ...BASE_CONFIG, failMode: 'closed' }, h.deps)(siteRequest());
      await h.flushReports();
      expect(h.reportCalls[0].report).toMatchObject({ mode: 'fail-closed', status: 403 });
    });

    it('never changes the returned response when the report fetch fails', async () => {
      const h = harness({ action: 'pass' });
      h.deps.fetchImpl = (async (url: RequestInfo | URL) => {
        if (String(url) === REPORT_URL) throw new Error('report endpoint down');
        return Response.json({ action: 'pass' });
      }) as typeof fetch;

      const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
      await expect(h.flushReports()).resolves.toBeUndefined();
      expect(res.status).toBe(200);
      expect(res.headers.get('x-d3-edge')).toBe('pass');
    });

    it('sends no report in disabled mode', async () => {
      const h = harness({ action: 'pass' });
      await createD3Middleware({}, h.deps)(siteRequest());
      await h.flushReports();
      expect(h.reportCalls).toHaveLength(0);
    });
  });
});

describe('paid routes', () => {
  const paying = () =>
    new Request('https://ai.d3.com/premium', {
      headers: { 'user-agent': 'GPTBot/1.0', 'payment-signature': 'eyJ4NDAyVmVyc2lvbiI6Mn0=' },
    });

  it('never continues to the site for a status it was handed', async () => {
    const h = harness({
      action: 'pass',
      payment: { status: 402, headers: { 'payment-required': 'eyJ4IjoxfQ==' } },
    });
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());

    expect(res.status).toBe(402);
    expect(res.headers.get('payment-required')).toBe('eyJ4IjoxfQ==');
    expect(res.headers.get('x-d3-edge')).toBe('payment-required');
    // `next()` is the routing continuation, so not calling it is not reaching
    // the site.
    expect(h.nextCalls).toHaveLength(0);
  });

  it('tags a fail-closed money answer apart from an unpaid one', async () => {
    const h = harness({ action: 'pass', payment: { status: 502, body: '{"error":"x"}' } });
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());

    expect(res.status).toBe(502);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(h.nextCalls).toHaveLength(0);
  });

  it('carries a receipt onto the continuation when nothing terminates', async () => {
    const h = harness({ action: 'pass', payment: { headers: { 'payment-response': 'abc' } } });
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());

    expect(res.status).toBe(200);
    expect(res.headers.get('payment-response')).toBe('abc');
    expect(h.nextCalls).toHaveLength(1);
  });

  it('picks the payment budget per request from one resolved config', async () => {
    // resolveConfig runs ONCE at construction here, unlike the Cloudflare
    // adapter. The budget still has to vary per request.
    const h = harness('hang');
    const mw = createD3Middleware({ ...BASE_CONFIG, timeoutMs: 30, paymentTimeoutMs: 250 }, h.deps);

    const freeStart = Date.now();
    await mw(siteRequest());
    const free = Date.now() - freeStart;

    const paidStart = Date.now();
    await mw(paying());
    const paid = Date.now() - paidStart;

    expect(h.policyCalls).toHaveLength(2);
    // Both fail open once aborted; only the wait before that differs.
    expect(paid).toBeGreaterThan(free);
  });

  it('forwards the payment header to the worker', async () => {
    const h = harness({ action: 'pass', policyAction: 'log-only' });
    await createD3Middleware(BASE_CONFIG, h.deps)(paying());

    const body = h.policyCalls[0].body as { headers: Record<string, string> };
    expect(body.headers['payment-signature']).toBe('eyJ4NDAyVmVyc2lvbiI6Mn0=');
  });
});

describe('DNA at the middleware', () => {
  const PAY_HEADERS = { 'payment-authorization': 'Payment ' + 'a'.repeat(43) };
  const SESSION = 'b'.repeat(43);
  const request = (headers: Record<string, string> = {}) =>
    new Request('https://ai.d3.com/premium', { headers: { 'user-agent': 'agent', ...headers } });

  it('classifies a 3xx payment instruction as payment-redirect with no JSON type', async () => {
    const h = harness({
      action: 'pass',
      payment: { status: 302, headers: { location: 'https://pay.example/?back=x' } },
    });
    const response = await createD3Middleware(BASE_CONFIG, h.deps)(request({ accept: 'text/html' }));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://pay.example/?back=x');
    expect(response.headers.get('content-type')).toBeNull();
    expect(response.headers.get('x-d3-edge')).toBe('payment-redirect');
    expect(h.nextCalls).toHaveLength(0);
    await h.flushReports();
    expect(h.reportCalls[0]?.report.mode).toBe('payment-redirect');
  });

  it('rewrites the upstream request without the payment headers on a paying pass', async () => {
    const h = harness({ action: 'pass', payment: { headers: { 'payment-receipt': 'abc' } } });
    const response = await createD3Middleware(
      BASE_CONFIG,
      h.deps
    )(request({ ...PAY_HEADERS, 'payment-signature': 'sig' }));
    expect(response.headers.get('payment-receipt')).toBe('abc');
    const upstream = h.nextCalls[0]?.request?.headers;
    expect(upstream?.get('payment-authorization')).toBeNull();
    expect(upstream?.get('payment-signature')).toBeNull();
    expect(upstream?.get('user-agent')).toBe('agent');
  });

  it('forwards only our cookie, strips it from the upstream request, and sets the cookie a redemption returns', async () => {
    const h = harness({
      action: 'pass',
      payment: { headers: { 'set-cookie': '__Host-d3pay=new; Path=/; Secure; HttpOnly' } },
    });
    const response = await createD3Middleware(
      BASE_CONFIG,
      h.deps
    )(request({ cookie: `theme=dark; __Host-d3pay=${SESSION}` }));
    expect(response.headers.getSetCookie()).toContain('__Host-d3pay=new; Path=/; Secure; HttpOnly');
    const upstream = h.nextCalls[0]?.request?.headers;
    expect(upstream?.get('cookie')).toBe('theme=dark');
    const body = h.policyCalls[0].body as { headers: Record<string, string> };
    expect(body.headers['d3pay-session']).toBe(SESSION);
    expect(body.headers.cookie).toBeUndefined();
  });

  it('fails closed with 502 payment_unavailable when the decision call throws and a payment header is present', async () => {
    const h = harness('throw');
    const response = await createD3Middleware(
      { ...BASE_CONFIG, failMode: 'open' },
      h.deps
    )(request(PAY_HEADERS));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'payment_unavailable' });
    expect(response.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(h.nextCalls).toHaveLength(0);
  });

  it('treats a handoff on the URL as paying: 502 rather than a fail-open pass', async () => {
    const handoff = `${'a'.repeat(22)}.${'b'.repeat(43)}`;
    const h = harness('throw');
    const response = await createD3Middleware(
      { ...BASE_CONFIG, failMode: 'open' },
      h.deps
    )(
      new Request(`https://ai.d3.com/premium?d3pay_handoff=${handoff}`, {
        headers: { 'user-agent': 'agent' },
      })
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'payment_unavailable' });
    expect(h.nextCalls).toHaveLength(0);
  });

  it('still fails open without a payment header', async () => {
    const h = harness('throw');
    const response = await createD3Middleware({ ...BASE_CONFIG, failMode: 'open' }, h.deps)(request());
    expect(response.headers.get('x-d3-edge')).toBe('fail-open');
    expect(h.nextCalls).toHaveLength(1);
  });
});

describe('payment headers never reach the origin', () => {
  it('strips an oversized credential, which does not qualify for the paying path', async () => {
    const h = harness({ action: 'pass' });
    const request = new Request('https://ai.d3.com/premium', {
      headers: {
        'payment-authorization': 'Payment ' + 'a'.repeat(4096),
        'x-payment': 'b'.repeat(8192),
        'user-agent': 'agent',
      },
    });

    await createD3Middleware(BASE_CONFIG, h.deps)(request);

    const upstream = h.nextCalls[0]?.request?.headers;
    expect(upstream?.get('payment-authorization')).toBeNull();
    expect(upstream?.get('x-payment')).toBeNull();
    expect(upstream?.get('user-agent')).toBe('agent');
  });
});

describe('the request the site receives', () => {
  const PASS_AND_FAIL_OPEN = [
    ['pass', { action: 'pass' }],
    ['fail-open', 'throw'],
  ] as const;

  it('serves the site its own URL and cookies, none of ours, on a pass and when it fails open', async () => {
    for (const [mode, decision] of PASS_AND_FAIL_OPEN) {
      const h = harness(decision);
      const res = await createD3Middleware(
        BASE_CONFIG,
        h.deps
      )(
        new Request('https://ai.d3.com/page?x=1&d3pay_browser=e30&y=2&d3pay_later=1', {
          headers: { 'user-agent': 'GPTBot/1.0', cookie: 'theme=dark; __Host-d3visitor=V1' },
        })
      );

      expect(res.headers.get('x-d3-edge')).toBe(mode);
      expect(h.nextCalls).toHaveLength(0);
      expect(h.rewriteCalls[0]?.destination).toBe('https://ai.d3.com/page?x=1&y=2');
      expect(h.rewriteCalls[0]?.request?.headers?.get('cookie')).toBe('theme=dark');
    }
  });

  it('forwards a lone visitor id to DNA and keeps it from the site, on a pass and when it fails open', async () => {
    for (const [mode, decision] of PASS_AND_FAIL_OPEN) {
      const h = harness(decision);
      const res = await createD3Middleware(
        BASE_CONFIG,
        h.deps
      )(
        new Request('https://ai.d3.com/page', {
          headers: { 'user-agent': 'GPTBot/1.0', cookie: 'theme=dark; __Host-d3visitor=V1' },
        })
      );

      expect(res.headers.get('x-d3-edge')).toBe(mode);
      expect((h.policyCalls[0].body as { cookies: unknown }).cookies).toEqual({ '__Host-d3visitor': 'V1' });
      expect(h.nextCalls[0]?.request?.headers?.get('cookie')).toBe('theme=dark');
    }
  });

  it('continues with only what the visitor sent, building nothing from the verdict', async () => {
    const h = harness({
      action: 'pass',
      verdict: { verified: false, tier: 'claimed', reason: 'unknown-key', identity: 'test-bot' },
    });
    await createD3Middleware(
      BASE_CONFIG,
      h.deps
    )(
      new Request('https://ai.d3.com/page', {
        headers: { 'user-agent': 'TestBot/1.0', 'x-d3-tier': 'verified' },
      })
    );

    expect(Object.fromEntries(h.nextCalls[0]?.request?.headers ?? [])).toEqual({
      'user-agent': 'TestBot/1.0',
      'x-d3-tier': 'verified',
    });
  });
});

describe('sampling', () => {
  const SAMPLED: D3MiddlewareConfig = { ...BASE_CONFIG, sampleRate: 0.25 };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends a request the draw hits, stating its rate', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const h = harness({ action: 'pass' });
    const middleware = createD3Middleware(SAMPLED, h.deps);
    await middleware(siteRequest());
    await middleware(siteRequest());
    expect(h.policyCalls.map((call) => call.headers['x-d3-sample-rate'])).toEqual(['1', '0.25']);
  });

  it('calls once a minute whatever the draw says, so a newly priced page is not served free for long', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const clock = vi.spyOn(Date, 'now');
    const h = harness({ action: 'pass' });
    const middleware = createD3Middleware(SAMPLED, h.deps);
    const modes: (string | null)[] = [];
    for (const at of [3_000_000, 3_059_999, 3_060_000, 3_060_001]) {
      clock.mockReturnValue(at);
      modes.push((await middleware(siteRequest())).headers.get('x-d3-edge'));
    }

    expect(modes).toEqual(['pass', 'unsampled', 'pass', 'unsampled']);
    expect(h.policyCalls.map((call) => call.headers['x-d3-sample-rate'])).toEqual(['1', '1']);
  });

  it('lets a request through when the once-a-minute call it took fails, even where the site fails closed', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const h = harness({ action: 'pass' });
    const middleware = createD3Middleware(
      { ...SAMPLED, failMode: 'closed' },
      { ...h.deps, fetchImpl: (async () => new Response('boom', { status: 503 })) as typeof fetch }
    );
    const turn = await middleware(siteRequest());
    const drawn = await middleware(siteRequest());

    expect(turn.headers.get('x-d3-edge')).toBe('fail-open');
    expect(drawn.headers.get('x-d3-edge')).toBe('fail-closed');
  });

  it('never lets a paying request through when the once-a-minute call it took fails', async () => {
    const h = harness({ action: 'pass' });
    const paying = new Request('https://ai.d3.com/page', {
      headers: { 'payment-signature': 'eyJ4NDAyVmVyc2lvbiI6Mn0=' },
    });
    const res = await createD3Middleware(SAMPLED, {
      ...h.deps,
      fetchImpl: (async () => new Response('boom', { status: 503 })) as typeof fetch,
    })(paying);

    expect(res.status).toBe(502);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
  });

  it('continues a request the draw misses without a decision or a report, credentials stripped', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const h = harness({ action: 'block' });
    const request = new Request('https://ai.d3.com/page', { headers: { 'x-payment': 'b'.repeat(8192) } });
    const middleware = createD3Middleware(SAMPLED, h.deps);
    await middleware(siteRequest());
    await h.flushReports();
    const called = { decisions: h.policyCalls.length, reports: h.reportCalls.length };
    const res = await middleware(request);
    await h.flushReports();

    expect(res.headers.get('x-d3-edge')).toBe('unsampled');
    expect({ decisions: h.policyCalls.length, reports: h.reportCalls.length }).toEqual(called);
    expect(h.nextCalls.at(-1)?.request?.headers?.get('x-payment')).toBeNull();
  });

  it('always sends a signed or paying request, at rate 1', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    const h = harness({ action: 'pass' });
    const mw = createD3Middleware(SAMPLED, h.deps);
    await mw(new Request('https://ai.d3.com/page', { headers: { signature: 'sig1=:abc:' } }));
    await mw(
      new Request('https://ai.d3.com/page', { headers: { 'payment-signature': 'eyJ4NDAyVmVyc2lvbiI6Mn0=' } })
    );
    expect(h.policyCalls.map((c) => c.headers['x-d3-sample-rate'])).toEqual(['1', '1']);
  });

  it('states no rate when it does not sample', async () => {
    const h = harness({ action: 'pass' });
    await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
    expect(h.policyCalls[0].headers).not.toHaveProperty('x-d3-sample-rate');
  });
});

describe('profile', () => {
  const profile = {
    id: 'p1',
    ttlSeconds: 300,
    rules: [{ id: 'env', then: 'block', match: { path: { op: 'exact', value: '/.env' } } }],
  };

  it('blocks a request a profile rule matches, with no decision call, and sends its profile id on the next', async () => {
    const h = harness({ action: 'pass', profile });
    const middleware = createD3Middleware(BASE_CONFIG, h.deps);
    await middleware(siteRequest('https://ai.d3.com/'));
    const blocked = await middleware(siteRequest('https://ai.d3.com/.env'));
    await middleware(siteRequest('https://ai.d3.com/page'));

    expect(blocked.status).toBe(403);
    expect(blocked.headers.get('x-d3-edge')).toBe('local-block');
    expect(await blocked.json()).toEqual({ blocked: true, ruleId: 'env' });
    expect(h.policyCalls).toHaveLength(2);
    expect(h.policyCalls[1].body).toMatchObject({ profileId: 'p1' });
  });

  it('holds one profile for every spelling DNA reads as the host, so many ports never push it out', async () => {
    const h = harness({ action: 'pass', profile });
    const middleware = createD3Middleware(BASE_CONFIG, h.deps);
    await middleware(siteRequest('https://spelled.example/'));
    for (let port = 8000; port < 8300; port++) {
      await middleware(siteRequest(`https://spelled.example:${port}/`));
    }

    const blocked = await middleware(siteRequest('https://spelled.example/.env'));

    expect(blocked.headers.get('x-d3-edge')).toBe('local-block');
    expect(
      h.policyCalls.slice(1).every((call) => (call.body as { profileId?: string }).profileId === 'p1')
    ).toBe(true);
  });

  it('answers a blocked request locally when the once-a-minute call it took fails', async () => {
    const h = harness({ action: 'pass', profile });
    let down = false;
    const middleware = createD3Middleware(BASE_CONFIG, {
      ...h.deps,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) =>
        down && String(url) === URL
          ? new Response('boom', { status: 503 })
          : h.deps.fetchImpl!(url, init)) as typeof fetch,
    });
    const clock = vi.spyOn(Date, 'now');
    try {
      clock.mockReturnValue(2_000_000);
      await middleware(siteRequest('https://ai.d3.com/'));
      down = true;
      clock.mockReturnValue(2_060_000);
      const res = await middleware(siteRequest('https://ai.d3.com/.env'));

      expect(res.status).toBe(403);
      expect(res.headers.get('x-d3-edge')).toBe('local-block');
      expect(h.nextCalls).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("draws at a sample rule's rate and states it on the call", async () => {
    const sampled = { id: 'p3', rules: [{ id: 'half', then: 'sample', rate: 0.5, match: {} }] };
    const h = harness({ action: 'pass', profile: sampled });
    const middleware = createD3Middleware(BASE_CONFIG, h.deps);
    await middleware(siteRequest('https://ai.d3.com/'));
    const draw = vi.spyOn(Math, 'random');
    try {
      draw.mockReturnValue(0.9);
      const skipped = await middleware(siteRequest('https://ai.d3.com/a'));
      draw.mockReturnValue(0.1);
      await middleware(siteRequest('https://ai.d3.com/b'));

      expect(skipped.headers.get('x-d3-edge')).toBe('unsampled');
      expect(h.policyCalls).toHaveLength(2);
      expect(h.policyCalls[1].headers['x-d3-sample-rate']).toBe('0.5');
    } finally {
      draw.mockRestore();
    }
  });

  it('drops the profile it holds when a decision carries one it cannot read', async () => {
    const h = harness([
      { action: 'pass', profile },
      { action: 'pass', profile: { id: 'p2', rules: 'not rules' } },
      { action: 'pass' },
    ]);
    const middleware = createD3Middleware(BASE_CONFIG, h.deps);
    await middleware(siteRequest('https://ai.d3.com/'));
    await middleware(siteRequest('https://ai.d3.com/'));
    const res = await middleware(siteRequest('https://ai.d3.com/.env'));

    expect(h.policyCalls[1].body).toMatchObject({ profileId: profile.id });
    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(h.policyCalls[2].body).not.toHaveProperty('profileId');
  });

  it('never answers a well-known path locally', async () => {
    const wellKnown = {
      id: 'p5',
      rules: [{ id: 'known', then: 'block', match: { path: { op: 'contains', value: '.well-known' } } }],
    };
    const h = harness({ action: 'pass', profile: wellKnown });
    const middleware = createD3Middleware(BASE_CONFIG, h.deps);
    await middleware(siteRequest('https://ai.d3.com/'));
    const res = await middleware(siteRequest('https://ai.d3.com/.well-known/acme-challenge/x'));

    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(h.policyCalls).toHaveLength(2);
  });

  it('ignores block rules when localRules is false', async () => {
    const h = harness({ action: 'pass', profile });
    const middleware = createD3Middleware({ ...BASE_CONFIG, localRules: false }, h.deps);
    await middleware(siteRequest('https://ai.d3.com/'));
    const res = await middleware(siteRequest('https://ai.d3.com/.env'));

    expect(res.headers.get('x-d3-edge')).toBe('pass');
    expect(h.policyCalls).toHaveLength(2);
  });
});

describe('same-site MCP', () => {
  const path = '/.well-known/d3/mcp';
  const url = 'https://news.example' + path;

  it('matches the MCP and OAuth metadata paths and advertises the relay', async () => {
    const { config } = await import('./index');
    const matcher = new RegExp('^' + config.matcher + '$');
    expect(matcher.test(path)).toBe(true);
    expect(matcher.test('/.well-known/oauth-protected-resource')).toBe(true);
    expect(matcher.test('/.well-known/oauth-protected-resource' + path)).toBe(true);
    const h = harness({ action: 'pass' });
    await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
    expect(h.policyCalls[0].body).toMatchObject({ supportsSiteMcp: true, supportsSiteMcpOAuth: true });
  });

  it('relays a tool call before sampling with the Vercel address and a separate reader bearer', async () => {
    const h = harness('throw');
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const sent = new Request(input, init);
      expect(sent.url).toBe('https://edge-api.d3.com/v1/site-mcp');
      expect(sent.redirect).toBe('manual');
      expect(Object.fromEntries(sent.headers)).toEqual({
        authorization: 'Bearer ' + KEY,
        'x-d3-reader-authorization': 'Bearer d3pay_at_reader',
        'content-type': 'application/json',
        'mcp-session-id': 'session',
        'x-d3-site-host': 'news.example',
        'x-d3-real-ip': '203.0.113.7',
      });
      expect(await sent.text()).toBe('{"method":"tools/call"}');
      return Response.json({ result: 'pending' }, { headers: { 'set-cookie': 'no' } });
    });
    const mw = createD3Middleware({ ...BASE_CONFIG, sampleRate: 0.001 }, { ...h.deps, fetchImpl });
    const res = await mw(
      new Request(url + '?private', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'mcp-session-id': 'session',
          'cf-connecting-ip': 'spoof',
          'x-d3-real-ip': 'spoof',
          cookie: 'sid=secret',
          authorization: 'Bearer d3pay_at_reader',
          'x-d3-reader-authorization': 'Bearer d3pay_at_forged',
        },
        body: '{"method":"tools/call"}',
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: 'pending' });
    expect(res.headers.has('set-cookie')).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.nextCalls).toHaveLength(0);
  });

  const challenge = 'Bearer resource_metadata="https://news.example/.well-known/oauth-protected-resource"';
  it.each([
    [401, '1', challenge, 401],
    [403, '1', challenge, 403],
    [401, null, challenge, 503],
    [403, null, challenge, 503],
    [403, '0', challenge, 503],
    [401, '1', null, 503],
    [401, '1', 'Basic realm="admin"', 503],
  ] as const)(
    'handles %i with marker %s and challenge %s',
    async (status, marker, authenticate, expected) => {
      const h = harness('throw');
      const headers = new Headers();
      if (marker) headers.set('x-d3-reader-challenge', marker);

      if (authenticate) headers.set('www-authenticate', authenticate);
      const fetchImpl = async () => new Response(null, { status, headers });
      const mw = createD3Middleware(BASE_CONFIG, { ...h.deps, fetchImpl });
      const res = await mw(new Request(url, { method: 'POST', headers: { 'x-d3-reader-challenge': '1' } }));
      expect(res.status).toBe(expected);
      expect(res.headers.get('www-authenticate')).toBe(expected === 503 ? null : challenge);
      expect(res.body).toBeNull();
      expect(h.nextCalls).toHaveLength(0);
      expect(h.rewriteCalls).toHaveLength(0);
    }
  );

  it.each([
    [{ enabled: false }, 404],
    [{ excludeHeaders: 'Mcp-Session-Id' }, 404],
    [{ endpoint: 'http://policy.example' }, 404],
    [{}, 503],
  ] as const)('never continues the reserved path on failure with %j', async (options, status) => {
    const h = harness('throw');
    const mw = createD3Middleware({ ...BASE_CONFIG, ...options }, h.deps);
    expect((await mw(new Request(url, { method: 'DELETE' }))).status).toBe(status);
    expect(h.nextCalls).toHaveLength(0);
    expect(h.rewriteCalls).toHaveLength(0);
    expect(h.reportCalls).toHaveLength(0);
  });

  it('does not advertise a relay for an unsupported origin or excluded session header', async () => {
    const h = harness({ action: 'pass' });
    await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest('https://news.example:8443/'));
    await createD3Middleware({ ...BASE_CONFIG, excludeHeaders: 'Mcp-Session-Id' }, h.deps)(siteRequest());
    for (const { body } of h.policyCalls) {
      expect(body).not.toHaveProperty('supportsSiteMcp');
      expect(body).not.toHaveProperty('supportsSiteMcpOAuth');
    }
  });

  it('advertises only public MCP when the site excludes the reader header', async () => {
    const h = harness({ action: 'pass' });
    const config = { ...BASE_CONFIG, excludeHeaders: 'X-D3-Reader-Authorization' };
    await createD3Middleware(config, h.deps)(siteRequest());
    expect(h.policyCalls[0].body).toHaveProperty('supportsSiteMcp', true);
    expect(h.policyCalls[0].body).not.toHaveProperty('supportsSiteMcpOAuth');
  });

  it('leaves time to return a response within the Edge deadline', async () => {
    vi.useFakeTimers();
    try {
      const h = harness('hang');
      const res = createD3Middleware(BASE_CONFIG, h.deps)(new Request(url, { method: 'DELETE' }));
      await vi.advanceTimersByTimeAsync(23_000);
      expect((await res).status).toBe(503);
      expect(h.nextCalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('profile additions: credentials, request bodies and again', () => {
  const order = () => new Request('https://ai.d3.com/quote', { method: 'POST', body: 'sku=1&size=é' });
  const FORM_BODY = { base64: 'c2t1PTEmc2l6ZT3DqQ==' };
  const asking = { id: 'asks', rules: [], sendBody: [{ path: { op: 'exact', value: '/quote' } }] };

  it('calls once more with the profile an again answer carries, and acts on that answer', async () => {
    const h = harness([{ action: 'pass', again: { budgetMs: 3000 }, profile: asking }, { action: 'block' }]);
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(order());

    expect(res.status).toBe(403);
    expect(h.policyCalls).toHaveLength(2);
    expect(h.policyCalls[0].body).not.toHaveProperty('body');
    expect(h.policyCalls[1].body).toMatchObject({ body: FORM_BODY, profileId: 'asks' });
  });

  it('sends the body an again asks for, and none when the site keeps bodies back', async () => {
    const asked = harness([{ action: 'pass', again: { send: ['body'] } }, { action: 'pass' }]);
    await createD3Middleware(BASE_CONFIG, asked.deps)(order());
    const kept = harness([{ action: 'pass', again: { send: ['body'] } }, { action: 'pass' }]);
    await createD3Middleware({ ...BASE_CONFIG, sendBody: false }, kept.deps)(order());

    expect(asked.policyCalls[1].body).toMatchObject({ body: FORM_BODY });
    expect(kept.policyCalls[1].body).toMatchObject({ body: { omitted: 'site' } });
  });

  it('treats a second again as a failed call, which falls open', async () => {
    const h = harness({ action: 'pass', again: {}, profile: asking });
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());

    expect(h.policyCalls).toHaveLength(2);
    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
  });

  it('fails closed when the profile an again answer carries makes the request paying and the second call fails', async () => {
    const credentialed = {
      id: 'cred-again',
      rules: [],
      credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
    };
    const h = harness([
      { action: 'pass', again: {}, profile: credentialed },
      { action: 'pass', again: {} },
    ]);
    const res = await createD3Middleware(
      BASE_CONFIG,
      h.deps
    )(
      new Request('https://ai.d3.com/paid', {
        headers: { 'user-agent': 'GPTBot/1.0', 'x-site-pay': 'token' },
      })
    );

    expect(res.status).toBe(502);
  });

  it('fails closed on a plan it refuses once the same answer names the credential the request carries', async () => {
    const credentialed = {
      id: 'cred-now',
      rules: [],
      credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
    };
    const h = harness({ action: 'pass', profile: credentialed, plan: { request: 'header.set' } });
    const request = new Request('https://ai.d3.com/paid', { headers: { 'x-site-pay': 'token' } });

    expect((await createD3Middleware(BASE_CONFIG, h.deps)(request)).status).toBe(502);
  });

  it('gives a paying first call no more than the time left before the platform deadline', async () => {
    vi.useFakeTimers();
    try {
      const h = harness('hang');
      const middleware = createD3Middleware({ ...BASE_CONFIG, paymentTimeoutMs: 25_000 }, h.deps);
      let settled = false;
      const res = middleware(
        new Request('https://ai.d3.com/paid', {
          headers: { 'user-agent': 'GPTBot/1.0', 'payment-signature': 'x' },
        })
      ).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(23_000);

      expect(settled).toBe(true);
      expect((await res).status).toBe(502);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the second call only the time left before the platform deadline', async () => {
    vi.useFakeTimers();
    try {
      const h = harness('hang');
      let calls = 0;
      const middleware = createD3Middleware(
        { ...BASE_CONFIG, paymentTimeoutMs: 25_000 },
        {
          ...h.deps,
          fetchImpl: (async (...args: Parameters<typeof fetch>) => {
            if (calls++ > 0) return h.deps.fetchImpl!(...args);

            vi.setSystemTime(Date.now() + 20_000);
            return Response.json({ action: 'pass', again: { budgetMs: 25_000 } });
          }) as typeof fetch,
        }
      );
      const res = middleware(
        new Request('https://ai.d3.com/paid', {
          headers: { 'user-agent': 'GPTBot/1.0', 'payment-signature': 'x' },
        })
      );
      await vi.advanceTimersByTimeAsync(3_000);

      expect((await res).status).toBe(502);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed on a failed call for a request carrying a credential the profile names', async () => {
    const credentialed = {
      id: 'cred',
      rules: [],
      credentials: [{ header: { 'x-site-pay': { op: 'present' } } }],
    };
    const learn = harness({ action: 'pass', profile: credentialed });
    const failing = harness({ status: 500 });
    let calls = 0;
    const middleware = createD3Middleware(BASE_CONFIG, {
      ...learn.deps,
      fetchImpl: ((...args: Parameters<typeof fetch>) =>
        calls++ === 0 ? learn.deps.fetchImpl!(...args) : failing.deps.fetchImpl!(...args)) as typeof fetch,
    });
    await middleware(siteRequest('https://ai.d3.com/'));
    const paying = await middleware(
      new Request('https://ai.d3.com/paid', {
        headers: { 'user-agent': 'GPTBot/1.0', 'x-site-pay': 'token' },
      })
    );
    const plain = await middleware(siteRequest('https://ai.d3.com/paid'));

    expect(paying.status).toBe(502);
    expect(plain.headers.get('x-d3-edge')).toBe('fail-open');
  });
});

describe('plan', () => {
  it('runs the request steps on the request next() hands the site', async () => {
    const h = harness({
      action: 'pass',
      plan: { request: [{ do: 'header.set', name: 'x-dna-agent', value: 'GPTBot' }], report: true },
    });
    await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
    await h.flushReports();

    expect(h.rewriteCalls).toHaveLength(0);
    expect(h.nextCalls[0].request?.headers?.get('x-dna-agent')).toBe('GPTBot');
    expect(h.reportCalls[0].report.steps).toEqual([{ phase: 'request', index: 0, outcome: 'applied' }]);
  });

  it('answers 502 for a must response step it cannot run, and reports one it skips', async () => {
    const must = harness({
      action: 'pass',
      plan: { response: [{ do: 'header.set', name: 'x-a', value: '1', must: true }] },
    });
    const refused = await createD3Middleware(BASE_CONFIG, must.deps)(siteRequest());

    const optional = harness({
      action: 'pass',
      plan: { response: [{ do: 'header.set', name: 'x-a', value: '1' }], report: true },
    });
    await createD3Middleware(BASE_CONFIG, optional.deps)(siteRequest());
    await optional.flushReports();

    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ error: 'step_unavailable' });
    expect(must.nextCalls).toHaveLength(0);
    expect(optional.reportCalls[0].report.steps).toEqual([
      { phase: 'response', index: 0, outcome: 'unsupported' },
    ]);
  });

  it('adds a link to what the site sends, and runs no other response step', async () => {
    const h = harness({
      action: 'pass',
      plan: {
        response: [
          { do: 'header.append', name: 'link', value: '</a>; rel="alternate"', must: true },
          { do: 'header.append', name: 'link', value: '</b>; rel="alternate"', when: { status: [200] } },
          { do: 'header.set', name: 'x-robots-tag', value: 'noai' },
        ],
        report: true,
      },
    });
    await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
    await h.flushReports();

    const sent = new Headers(h.nextCalls[0].headers);
    expect(sent.get('link')).toBe('</a>; rel="alternate"');
    expect(sent.has('x-robots-tag')).toBe(false);
    expect(h.reportCalls[0].report.steps?.map(({ outcome }) => outcome)).toEqual([
      'applied',
      'unsupported',
      'unsupported',
    ]);
  });

  it('adds no link to a block, a payment answer or a failed call', async () => {
    const plan = { response: [{ do: 'header.append', name: 'link', value: '</a>; rel="alternate"' }] };
    for (const decision of [
      { action: 'block', plan },
      { action: 'pass', payment: { status: 402, body: '{}' }, plan },
      'throw',
    ] as const) {
      const h = harness(decision as ClientDecision | 'throw');
      const answer = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());

      expect(answer.headers.has('link')).toBe(false);
    }
  });

  it('adds a link when the URL loses a parameter of ours', async () => {
    const h = harness({
      action: 'pass',
      plan: { response: [{ do: 'header.append', name: 'link', value: '</a>; rel="alternate"' }] },
    });
    const answer = await createD3Middleware(
      BASE_CONFIG,
      h.deps
    )(siteRequest('https://ai.d3.com/page?d3pay_check=1'));

    expect(h.rewriteCalls).toHaveLength(1);
    expect(answer.headers.get('link')).toBe('</a>; rel="alternate"');
  });

  it('reports every step of a plan it refused with a 502', async () => {
    const h = harness({
      action: 'pass',
      plan: {
        request: [{ do: 'header.set', name: 'x-dna-agent', value: 'GPTBot' }],
        response: [{ do: 'header.set', name: 'x-a', value: '1', must: true }],
        report: true,
      },
    });
    await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());
    await h.flushReports();

    expect(h.reportCalls[0].report.steps).toEqual([
      { phase: 'request', index: 0, outcome: 'skipped' },
      { phase: 'response', index: 0, outcome: 'unsupported' },
    ]);
  });

  it('continues with next() when a query step names a parameter the URL does not carry', async () => {
    const h = harness({ action: 'pass', plan: { request: [{ do: 'query.remove', name: 'utm_source' }] } });
    await createD3Middleware(BASE_CONFIG, h.deps)(new Request('https://ai.d3.com/a?b=c%20d&flag'));

    expect(h.nextCalls).toHaveLength(1);
    expect(h.rewriteCalls).toHaveLength(0);
  });
});

describe('relay', () => {
  it('relays a request a profile rule names, and never sends the site its body', async () => {
    const markdown = {
      id: 'relay',
      rules: [{ id: 'md', then: 'relay', to: 'markdown', match: { path: { op: 'exact', value: '/md' } } }],
    };
    const h = harness({ action: 'pass', profile: markdown });
    const learnFetch = h.deps.fetchImpl!;
    const relayed: Array<{ url: string; headers: Headers }> = [];
    const middleware = createD3Middleware(BASE_CONFIG, {
      ...h.deps,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url) === 'https://edge-api.d3.com/v1/relay') {
          relayed.push({ url: String(url), headers: new Headers(init?.headers) });
          return new Response('# md', { headers: { 'x-d3-relay': 'served' } });
        }

        return learnFetch(url, init);
      }) as typeof fetch,
    });
    await middleware(siteRequest('https://ai.d3.com/'));
    const res = await middleware(siteRequest('https://ai.d3.com/md'));

    expect(await res.text()).toBe('# md');
    expect(relayed[0].headers.get('x-d3-relay-service')).toBe('markdown');
    expect(h.nextCalls).toHaveLength(1);
  });
  function withRelay(h: Harness, answer: () => Response) {
    const relayed: Headers[] = [];
    const deps: MiddlewareDeps = {
      ...h.deps,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url) !== 'https://edge-api.d3.com/v1/relay') return h.deps.fetchImpl!(url, init);

        relayed.push(new Headers(init?.headers));
        return answer();
      }) as typeof fetch,
    };
    return { deps, relayed };
  }

  it('sends a plan relay our cookies as headers and the payment credentials, as a rule relay does', async () => {
    const h = harness({ action: 'pass', plan: { request: [{ do: 'relay', to: 'mcp' }] } });
    const { deps, relayed } = withRelay(h, () => new Response('ok', { headers: { 'x-d3-relay': 'served' } }));
    await createD3Middleware(
      BASE_CONFIG,
      deps
    )(
      new Request('https://ai.d3.com/mcp', {
        headers: {
          'user-agent': 'GPTBot/1.0',
          cookie: 'session=abc; __Host-d3pay=pay123',
          'payment-signature': 'sig',
        },
      })
    );

    expect(relayed[0].get('d3pay-session')).toBe('pay123');
    expect(relayed[0].get('payment-signature')).toBe('sig');
    expect(relayed[0].has('cookie')).toBe(false);
  });

  it('carries a settled payment receipt onto a relayed answer', async () => {
    const h = harness({
      action: 'pass',
      payment: { headers: { 'payment-response': 'receipt' } },
      plan: { request: [{ do: 'relay', to: 'mcp' }] },
    } as unknown as ClientDecision);
    const { deps } = withRelay(h, () => new Response('ok', { headers: { 'x-d3-relay': 'served' } }));
    const res = await createD3Middleware(BASE_CONFIG, deps)(siteRequest('https://ai.d3.com/mcp'));

    expect(res.headers.get('payment-response')).toBe('receipt');
  });

  it('carries a settled payment receipt onto the site answer a failed relay falls back to', async () => {
    const h = harness({
      action: 'pass',
      payment: { headers: { 'payment-response': 'receipt' } },
      plan: { request: [{ do: 'relay', to: 'markdown', onFail: 'origin' }] },
    } as unknown as ClientDecision);
    const { deps } = withRelay(h, () => {
      throw new Error('unreachable');
    });
    const res = await createD3Middleware(BASE_CONFIG, deps)(siteRequest());

    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(res.headers.get('payment-response')).toBe('receipt');
  });

  it('with relay switched off, skips a plan relay to the site, and answers 502 under onFail error', async () => {
    const skip = harness({ action: 'pass', plan: { request: [{ do: 'relay', to: 'mcp' }] } });
    const skipped = await createD3Middleware({ ...BASE_CONFIG, relay: false }, skip.deps)(siteRequest());

    const must = harness({
      action: 'pass',
      plan: { request: [{ do: 'relay', to: 'mcp', onFail: 'error' }] },
    });
    const refused = await createD3Middleware({ ...BASE_CONFIG, relay: false }, must.deps)(siteRequest());

    expect(skipped.headers.get('x-d3-edge')).toBe('pass');
    expect(skip.nextCalls).toHaveLength(1);
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ error: 'relay_unavailable' });
  });

  it('answers 502 for a relay that fails under onFail error', async () => {
    const h = harness({
      action: 'pass',
      plan: { request: [{ do: 'relay', to: 'mcp', onFail: 'error' }] },
    });
    const { deps } = withRelay(h, () => {
      throw new Error('unreachable');
    });
    const res = await createD3Middleware(BASE_CONFIG, deps)(siteRequest());

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'relay_unavailable' });
    expect(h.nextCalls).toHaveLength(0);
  });

  it('answers 502 for a response relay under onFail error, which this build can never run', async () => {
    const h = harness({
      action: 'pass',
      plan: { response: [{ do: 'relay', to: 'edit', onFail: 'error' }] },
    });
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());

    expect(res.status).toBe(502);
    expect(h.nextCalls).toHaveLength(0);
  });

  it.each([
    [
      'a must response step it cannot run',
      { response: [{ do: 'header.set', name: 'x-a', value: '1', must: true }] },
      {},
    ],
    ['a must step it cannot read', { request: [{ do: 'body.sign', must: true }] }, {}],
    ['a relay that fails under onFail error', { request: [{ do: 'relay', to: 'mcp', onFail: 'error' }] }, {}],
    [
      'a relay under onFail error with relay off',
      { request: [{ do: 'relay', to: 'mcp', onFail: 'error' }] },
      { relay: false },
    ],
  ])("carries a settled payment's receipt and cookie on the 502 for %s", async (_case, plan, config) => {
    const h = harness({
      action: 'pass',
      payment: { headers: { 'payment-response': 'receipt' }, setCookies: ['__Host-d3pay=s; Path=/; Secure'] },
      plan,
    } as unknown as ClientDecision);
    const { deps } = withRelay(h, () => {
      throw new Error('unreachable');
    });
    const res = await createD3Middleware({ ...BASE_CONFIG, ...config }, deps)(siteRequest());

    expect(res.status).toBe(502);
    expect(res.headers.get('x-d3-edge')).toBe('fail-closed');
    expect(res.headers.get('payment-response')).toBe('receipt');
    expect(res.headers.getSetCookie()).toEqual(['__Host-d3pay=s; Path=/; Secure']);
  });

  it("carries a settled payment's receipt onto the site when it refuses the plan and fails open", async () => {
    const h = harness({
      action: 'pass',
      payment: { headers: { 'payment-response': 'receipt' } },
      plan: { request: 'header.set' },
    } as unknown as ClientDecision);
    const res = await createD3Middleware(BASE_CONFIG, h.deps)(siteRequest());

    expect(res.headers.get('x-d3-edge')).toBe('fail-open');
    expect(res.headers.get('payment-response')).toBe('receipt');
  });
});

describe('standing steps', () => {
  it('ignores standing steps, must or not, which are not its mechanism, and keeps the rules beside them', async () => {
    const profile = {
      id: 'standing',
      rules: [{ id: 'env', then: 'block', match: { path: { op: 'exact', value: '/.env' } } }],
      standing: [{ match: {}, response: [{ do: 'html.insert', at: 'head-end', tag: 'nope', must: true }] }],
    };
    const h = harness({ action: 'pass', profile });
    const middleware = createD3Middleware(BASE_CONFIG, h.deps);
    await middleware(siteRequest('https://ai.d3.com/'));
    const page = await middleware(siteRequest('https://ai.d3.com/page'));
    const blocked = await middleware(siteRequest('https://ai.d3.com/.env'));

    expect(page.headers.get('x-d3-edge')).toBe('pass');
    expect(blocked.headers.get('x-d3-edge')).toBe('local-block');
    expect(h.policyCalls[1].body).toMatchObject({ profileId: 'standing' });
  });
});
