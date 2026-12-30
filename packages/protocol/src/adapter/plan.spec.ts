import { describe, expect, it } from 'vitest';
import type { Plan } from '../types';
import vectors from '../vectors/plan-parse.json';
import stepVectors from '../vectors/request-steps.json';
import {
  applyRequestSteps,
  hasUnreadRequiredStep,
  isProtectedHeader,
  parsePlan,
  parsePlanWith,
  removeQueryParam,
  requestResults,
} from './plan';

const stepsOf = (plan: Plan) => [...plan.request, ...plan.response];

describe('parsePlan: the shared vectors', () => {
  it.each(vectors.cases)('reads $reads of $name', ({ plan, reads }) => {
    const parsed = parsePlan(plan);

    expect(parsed === null).toBe(reads === 'none');
    if (parsed) expect(stepsOf(parsed).some((step) => step.do === 'unread')).toBe(reads === 'some');
  });

  it.each(vectors.cases.filter(({ name, reads }) => reads === 'some' && !name.startsWith('must ')))(
    'answers 502 rather than skip $name once it is marked must',
    ({ plan }) => {
      const required = Object.fromEntries(
        Object.entries(plan).map(([phase, steps]) => [
          phase,
          Array.isArray(steps) ? steps.map((step) => ({ ...(step as object), must: true })) : steps,
        ])
      );

      expect(hasUnreadRequiredStep(stepsOf(parsePlan(required)!))).toBe(true);
    }
  );
});

describe('parsePlan', () => {
  it('reads no plan as undefined, apart from a plan it refuses', () => {
    expect(parsePlan(undefined)).toBeUndefined();
    expect(parsePlan(null)).toBeNull();
  });

  it('keeps an unread step in its place, so the steps around it report under their own index', () => {
    const plan = parsePlan({
      request: [
        { do: 'header.set', name: 'x-a', value: '1' },
        { do: 'body.sign' },
        { do: 'query.remove', name: 'q' },
      ],
    })!;

    expect(plan.request[1]).toEqual({ do: 'unread' });
    expect(requestResults(plan.request).map(({ outcome }) => outcome)).toEqual([
      'applied',
      'unsupported',
      'applied',
    ]);
  });

  it('reads a must it does not understand as required', () => {
    const plan = parsePlan({ request: [{ do: 'body.sign', must: 'when-paid' }] })!;

    expect(hasUnreadRequiredStep(plan.request)).toBe(true);
  });
});

describe('parsePlanWith', () => {
  const insert = { do: 'html.insert', at: 'head-end', tag: 'meta', attrs: { name: 'a', content: 'b' } };

  it('leaves a page edit unread on a build whose reader takes none', () => {
    expect(parsePlanWith({ response: [insert] }, () => null)?.response).toEqual([{ do: 'unread' }]);
    expect(parsePlan({ response: [insert] })?.response).toEqual([insert]);
  });
});

describe('isProtectedHeader', () => {
  it('keeps CORS on the response only', () => {
    expect(isProtectedHeader('response', 'access-control-allow-origin')).toBe(true);
    expect(isProtectedHeader('request', 'access-control-request-method')).toBe(false);
  });

  it.each([
    'mcp-param-dna-key',
    'cf-access-jwt-assertion',
    'cf-access-client-secret',
    'x-vercel-oidc-token',
    'cf-access-authenticated-user-email',
    'x-forwarded-for',
    'origin',
    'referer',
    'sec-fetch-site',
    'x-forwarded-host',
    'forwarded',
    'x-real-ip',
    'true-client-ip',
    'x-original-url',
    'x-http-method-override',
    'x-middleware-rewrite',
    'content-type',
  ])(
    'keeps %s on the request, which the origin trusts as a credential or a fact about the visitor',
    (name) => {
      expect(isProtectedHeader('request', name)).toBe(true);
    }
  );

  it.each(['location', 'refresh', 'clear-site-data', 'content-type', 'reporting-endpoints'])(
    'keeps %s on the response, which moves or wipes the visitor',
    (name) => {
      expect(isProtectedHeader('response', name)).toBe(true);
    }
  );

  it("leaves a header of DNA's own open on both", () => {
    expect(isProtectedHeader('request', 'x-dna-agent')).toBe(false);
    expect(isProtectedHeader('response', 'link')).toBe(false);
  });
});

describe('applyRequestSteps', () => {
  it('edits headers, one cookie and one parameter, in order, and keeps the method and body', async () => {
    const request = new Request('https://ai.d3.com/a?keep=1&utm_source=x', {
      method: 'POST',
      headers: { cookie: 'tracking=1; session=abc', 'x-debug': '1' },
      body: 'payload',
    });
    const edited = applyRequestSteps(request, [
      { do: 'unread' },
      { do: 'header.set', name: 'x-agent', value: 'GPTBot' },
      { do: 'header.remove', name: 'x-debug' },
      { do: 'cookie.remove', name: 'tracking' },
      { do: 'query.remove', name: 'utm_source' },
    ]);

    expect(edited.url).toBe('https://ai.d3.com/a?keep=1');
    expect(edited.method).toBe('POST');
    expect(await edited.text()).toBe('payload');
    expect(edited.headers.get('x-agent')).toBe('GPTBot');
    expect(edited.headers.has('x-debug')).toBe(false);
    expect(edited.headers.get('cookie')).toBe('session=abc');
  });

  it('removes a parameter and leaves every other byte of the query as sent', () => {
    const url = new URL('https://ai.d3.com/a?a=b%20c&utm_source=x&q=~&flag&s=1;t=2');
    removeQueryParam(url, 'utm_source');

    expect(url.search).toBe('?a=b%20c&q=~&flag&s=1;t=2');
  });

  it('leaves the URL as sent when the parameter is absent', () => {
    const request = new Request('https://ai.d3.com/a?a=b%20c&flag');

    expect(applyRequestSteps(request, [{ do: 'query.remove', name: 'utm_source' }]).url).toBe(request.url);
  });

  it('removes a parameter sent encoded, by its decoded name', () => {
    const url = new URL('https://ai.d3.com/a?utm%5Fsource=x&keep=1');
    removeQueryParam(url, 'utm_source');

    expect(url.search).toBe('?keep=1');
  });

  it('drops the cookie header when its last cookie is removed', () => {
    const request = new Request('https://ai.d3.com/a', { headers: { cookie: 'tracking=1' } });

    expect(
      applyRequestSteps(request, [{ do: 'cookie.remove', name: 'tracking' }]).headers.has('cookie')
    ).toBe(false);
  });
});

describe('the shared request step cases', () => {
  it.each(stepVectors.cases.map((test) => [test.name, test] as const))('%s', (_, test) => {
    const headers = test.headers as unknown as Record<string, string>;
    const steps = parsePlan({ request: test.steps })!.request;

    const edited = applyRequestSteps(new Request(`https://www.example.com${test.uri}`, { headers }), steps);

    expect(edited.url).toBe(`https://www.example.com${test.after.uri}`);
    for (const [name, value] of Object.entries(test.after.headers)) {
      expect(edited.headers.get(name)).toBe(value);
    }

    expect(requestResults(steps).map(({ outcome }) => outcome)).toEqual(test.outcomes);
  });
});
