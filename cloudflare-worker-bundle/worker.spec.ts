import { readFileSync } from 'node:fs';
import { Miniflare, Response as WorkerdResponse } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WORKER_RELEASE } from '../scripts/worker-bundle.ts';

const WORKER = readFileSync(new URL('./worker.js', import.meta.url), 'utf8');

const KEY = 'd3_k_' + 'a'.repeat(43) + 'AAAAAA';

const DNA_HOST = 'edge-api.d3.com';

const OVERRIDE_HOST = 'dna.example.net';

const DNA_HOSTS = [DNA_HOST, OVERRIDE_HOST];

const SITE = 'https://www.example.com/pricing?plan=pro';

interface Outbound {
  url: string;
  authorization: string | null;
  adapter: string | null;
}

let outbound: Outbound[];
let decide: () => WorkerdResponse | Promise<WorkerdResponse>;

// The file alone, as an upload holds it: one ES module, loaded by workerd, with
// every fetch it makes answered here in place of DNA and the site's origin.
function uploaded(bindings: Record<string, string>): Miniflare {
  return new Miniflare({
    modules: [{ type: 'ESModule', path: 'worker.js', contents: WORKER }],
    compatibilityDate: '2025-06-01',
    bindings,
    outboundService(request) {
      const url = new URL(request.url);
      outbound.push({
        url: request.url,
        authorization: request.headers.get('authorization'),
        adapter: request.headers.get('dna-adapter'),
      });
      if (!DNA_HOSTS.includes(url.host)) return new WorkerdResponse('the origin page');

      return url.pathname === '/v1/decision' ? decide() : new WorkerdResponse(null, { status: 204 });
    },
  });
}

const to = (host: string) => outbound.filter((call) => new URL(call.url).host === host);

const decisionCalls = () => to(DNA_HOST).filter((call) => call.url.endsWith('/v1/decision'));

// Past the template's 500 ms budget, inside the adapter's own 2000 ms default.
const SLOW_DECISION_MS = 1000;

const decideSlowly = () =>
  new Promise<WorkerdResponse>((resolve) =>
    setTimeout(() => resolve(WorkerdResponse.json({ action: 'pass' })), SLOW_DECISION_MS)
  );

beforeEach(() => {
  outbound = [];
  decide = () => WorkerdResponse.json({ action: 'pass' });
});

describe('worker.js with DNA_API_KEY set', () => {
  let worker: Miniflare;

  beforeAll(() => {
    worker = uploaded({ DNA_API_KEY: KEY });
  });

  afterAll(() => worker.dispose());

  it('should ask DNA with the secret as its bearer, name its release, and reach the origin', async () => {
    const response = await worker.dispatchFetch(SITE);

    expect(decisionCalls()).toEqual([
      {
        url: `https://${DNA_HOST}/v1/decision`,
        authorization: `Bearer ${KEY}`,
        adapter: expect.stringMatching(
          new RegExp(`^cloudflare:${WORKER_RELEASE.replaceAll('.', '\\.')}\\+bundle\\.[0-9a-f]{12}$`)
        ),
      },
    ]);
    expect(to('www.example.com')).toEqual([{ url: SITE, authorization: null, adapter: null }]);
    expect(response.headers.get('x-d3-edge')).toBe('pass');
    expect(await response.text()).toBe('the origin page');
  });

  it('should answer 403 on a block without reaching the origin', async () => {
    decide = () => WorkerdResponse.json({ action: 'block', reason: 'policy' });

    const response = await worker.dispatchFetch(SITE);
    await response.arrayBuffer();

    expect(response.status).toBe(403);
    expect(to('www.example.com')).toEqual([]);
  });

  it('should fail open, and say so, when DNA refuses the key', async () => {
    // The path that logs through the stand-in: a throw there would be a 500 here.
    decide = () => WorkerdResponse.json({ error: 'unknown-key' }, { status: 401 });

    const response = await worker.dispatchFetch(SITE);

    expect(response.headers.get('x-d3-edge')).toBe('fail-open');
    expect(await response.text()).toBe('the origin page');
  });
});

describe('worker.js and its budget for the decision call', () => {
  const workers: Miniflare[] = [];
  const started = (bindings: Record<string, string>) => {
    const worker = uploaded(bindings);
    workers.push(worker);
    return worker;
  };

  afterAll(() => Promise.all(workers.map((worker) => worker.dispose())));

  it("should give DNA the worker template's 500 ms when only the secret is set, and fail open past it", async () => {
    decide = decideSlowly;

    const response = await started({ DNA_API_KEY: KEY }).dispatchFetch(SITE);

    expect(response.headers.get('x-d3-edge')).toBe('fail-open');
    expect(await response.text()).toBe('the origin page');
  });

  it.each([['DNA_TIMEOUT_MS'], ['POLICY_TIMEOUT_MS']])(
    'should keep the budget the install set in %s',
    async (name) => {
      decide = decideSlowly;

      const response = await started({ DNA_API_KEY: KEY, [name]: '3000' }).dispatchFetch(SITE);
      await response.arrayBuffer();

      expect(response.headers.get('x-d3-edge')).toBe('pass');
    }
  );

  it.each([
    ['zero', { DNA_TIMEOUT_MS: '0' }],
    ['not a number', { DNA_TIMEOUT_MS: '500ms' }],
    ['unusable, ahead of a usable legacy one', { DNA_TIMEOUT_MS: '500ms', POLICY_TIMEOUT_MS: '3000' }],
  ])('should give DNA 500 ms, not the adapter’s 2000, when the budget set is %s', async (_kind, budget) => {
    decide = decideSlowly;

    const response = await started({ DNA_API_KEY: KEY, ...budget }).dispatchFetch(SITE);

    expect(response.headers.get('x-d3-edge')).toBe('fail-open');
    expect(await response.text()).toBe('the origin page');
  });
});

describe('worker.js with DNA_ENDPOINT set', () => {
  let worker: Miniflare;

  beforeAll(() => {
    worker = uploaded({ DNA_API_KEY: KEY, DNA_ENDPOINT: `https://${OVERRIDE_HOST}/v1/decision` });
  });

  afterAll(() => worker.dispose());

  it('should ask that endpoint, with the secret as its bearer, and never the default one', async () => {
    const response = await worker.dispatchFetch(SITE);
    await response.arrayBuffer();

    expect(to(OVERRIDE_HOST).find((call) => call.url.endsWith('/v1/decision'))?.authorization).toBe(
      `Bearer ${KEY}`
    );
    expect(to(DNA_HOST)).toEqual([]);
    expect(response.headers.get('x-d3-edge')).toBe('pass');
  });
});

describe('worker.js with no secret', () => {
  let worker: Miniflare;

  beforeAll(() => {
    worker = uploaded({});
  });

  afterAll(() => worker.dispose());

  it('should pass every request to the origin without calling DNA, as the adapter does unconfigured', async () => {
    const response = await worker.dispatchFetch(SITE);

    expect(to(DNA_HOST)).toEqual([]);
    expect(to('www.example.com')).toEqual([{ url: SITE, authorization: null, adapter: null }]);
    expect(response.headers.get('x-d3-edge')).toBe('disabled');
    expect(await response.text()).toBe('the origin page');
  });
});

describe('worker.js as a file', () => {
  it('should import nothing, so one upload is the whole Worker', () => {
    expect(WORKER).not.toMatch(/^\s*import\b/m);
    expect(WORKER).not.toMatch(/\b(?:import|require)\(/);
    expect(WORKER.match(/^export .*$/gm)).toEqual(['export { worker_default as default };']);
  });

  it('should hold no key, only the name of the secret it reads', () => {
    expect(WORKER).not.toContain('d3_k_');
    expect(WORKER).toContain("'DNA_API_KEY'");
  });
});
