/// <reference types="node" />
import { createServer, type Server } from 'node:http';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestIssuer,
  DnaKeysUnavailableError,
  quoteAnswer,
  quoteRefusal,
  STAMP_HEADER,
  usdToCents,
  verifyStamp,
  type Purchase,
  type TestIssuer,
  type VerifyOptions,
} from './index';
import { respellings, runSellerCheck } from './seller-check';

const HOST = 'api.seller.example';
const ISSUER = 'http://dna.seller-check.test';
const WORST_DELIVERY_MS = 60_000;

type Flaw =
  'deliversTwice' | 'ignoresDeadline' | 'comparesRequestLine' | 'skipsIssuer' | 'skipsTyp' | 'stallsTwins';

async function looseStamp(token: string | null, options: VerifyOptions, flaw: 'skipsIssuer' | 'skipsTyp') {
  const { payload } = await jwtVerify(token ?? '', createRemoteJWKSet(new URL(options.keysUrl)), {
    issuer: flaw === 'skipsIssuer' ? undefined : options.issuer,
    typ: flaw === 'skipsTyp' ? undefined : 'dna-stamp+jwt',
    audience: options.host,
    algorithms: ['EdDSA'],
  });

  return {
    method: String(payload.method),
    path: String(payload.path),
    query: String(payload.query),
    order: String(payload.order),
    amountUsd: String(payload.amount_usd),
    fulfilBy: Number(payload.fulfil_by),
  };
}

interface Order {
  id: string;
  state: 'pending' | 'fulfilled' | 'failed';
  reason?: string;
  stalled?: boolean;
}

const priceOf = (p: Purchase) =>
  p.method === 'POST' && /^\/renew\/[a-z0-9-]+\.[a-z]+$/.test(p.path) ? '12.49' : null;

function kitSeller(options: VerifyOptions, flaw?: Flaw): typeof fetch {
  const orders = new Map<string, Order>();
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const answer = (o: Order) =>
    o.state === 'failed'
      ? json(409, { order: o.id, state: o.state, reason: o.reason })
      : json(o.state === 'fulfilled' ? 200 : 202, { order: o.id, state: o.state });

  const handle = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    if (url.pathname === '/dna/price') {
      const price = priceOf(JSON.parse(String(init.body)) as Purchase);
      return json(200, price ? quoteAnswer(price) : quoteRefusal(404, 'Nothing to renew at this address'));
    }

    if (url.pathname.startsWith('/dna/orders/')) {
      const o = orders.get(decodeURIComponent(url.pathname.slice('/dna/orders/'.length)));
      if (!o) return json(404, { error: 'unknown_order' });
      return json(200, o.state === 'failed' ? { state: o.state, reason: o.reason } : { state: o.state });
    }

    let stamp;
    try {
      const token = new Headers(init.headers).get(STAMP_HEADER);
      stamp =
        flaw === 'skipsIssuer' || flaw === 'skipsTyp'
          ? await looseStamp(token, options, flaw)
          : await verifyStamp(token, options);
    } catch (error) {
      return json(error instanceof DnaKeysUnavailableError ? 503 : 401, { error: 'stamp' });
    }

    if (flaw === 'comparesRequestLine' && stamp.path !== url.pathname) return json(401, { error: 'path' });

    const known = orders.get(stamp.order);
    if (known && flaw === 'stallsTwins' && known.state === 'pending') known.stalled = true;

    if (known && flaw !== 'deliversTwice') return answer(known);

    const order: Order = { id: stamp.order, state: 'pending' };
    orders.set(order.id, order);
    const price = priceOf(stamp);
    const reason =
      price === null
        ? 'Not something this site sells'
        : usdToCents(stamp.amountUsd) < usdToCents(price)
          ? 'Paid less than the price'
          : flaw !== 'ignoresDeadline' && stamp.fulfilBy * 1000 - Date.now() < WORST_DELIVERY_MS
            ? 'Too close to the deadline to deliver'
            : null;
    if (reason) return answer(Object.assign(order, { state: 'failed', reason }));

    setTimeout(() => {
      if (!order.stalled) order.state = 'fulfilled';
    }, 50);
    return answer(order);
  };

  return handle as unknown as typeof fetch;
}

describe('seller-check', () => {
  let issuer: TestIssuer;
  let keys: Server;
  let keysUrl: string;

  beforeAll(async () => {
    issuer = await createTestIssuer();
    keys = createServer((_req, res) => res.end(JSON.stringify(issuer.jwks)));
    await new Promise<void>((resolve) => keys.listen(0, '127.0.0.1', resolve));
    keysUrl = `http://127.0.0.1:${(keys.address() as { port: number }).port}/.well-known/d3-dna-keys.json`;
  });

  afterAll(() => keys.close());

  const run = (flaw?: Flaw) =>
    runSellerCheck({
      seller: `https://${HOST}`,
      host: HOST,
      issuer,
      issuerName: ISSUER,
      pricePath: '/dna/price',
      statusPath: '/dna/orders/{order}',
      paidPath: '/renew/example.com',
      query: 'years=1',
      outcomeWaitMs: 2000,
      fetch: kitSeller({ issuer: ISSUER, keysUrl, host: HOST }, flaw),
    });

  it('passes every case against a seller built on the kit', async () => {
    const results = await run();
    expect(results.filter((r) => !r.pass)).toEqual([]);
    expect(results.length).toBe(22);
  });

  it.each([
    [
      'delivers twice for one order',
      'deliversTwice',
      ['paid: the same order again answers with what was stored'],
    ],
    ['ignores fulfil_by', 'ignoresDeadline', ['paid: a fulfil_by 2 seconds away ends failed']],
    [
      'compares the stamp path with the raw request path',
      'comparesRequestLine',
      [
        'paid: a stamp for /renew/example.com/not-for-sale, which is not for sale ends failed',
        'paid: a request line with %65 in place of "e" (/renew/%65xample.com) is accepted and delivered',
        'paid: a request line with a trailing slash (/renew/example.com/) is accepted and delivered',
      ],
    ],
    [
      'skips the issuer check',
      'skipsIssuer',
      ['paid: a stamp from another issuer is refused with 401 and nothing is recorded'],
    ],
    [
      'leaves an order paid twice at once pending',
      'stallsTwins',
      ['paid: two copies of one order at once answer alike and the order is fulfilled'],
    ],
    [
      'skips the typ check',
      'skipsTyp',
      ['paid: a stamp typed dna-quote+jwt is refused with 401 and nothing is recorded'],
    ],
  ] as const)('fails a seller that %s', async (_name, flaw, failing) => {
    const failed = (await run(flaw)).filter((r) => !r.pass).map((r) => r.name);
    expect(failed).toEqual(failing);
  });
});

it('fails with a clear message when the seller cannot be reached', async () => {
  const results = await runSellerCheck({
    seller: 'http://127.0.0.1:9',
    host: HOST,
    issuer: await createTestIssuer(),
    issuerName: ISSUER,
    pricePath: '/dna/price',
    statusPath: '/dna/orders/{order}',
    paidPath: '/renew/example.com',
  });
  expect(results).toEqual([
    {
      name: 'seller: http://127.0.0.1:9 answers',
      pass: false,
      detail: expect.stringMatching(/^\/dna\/price gave no answer \(.+\)$/),
    },
  ]);
});

it('fails a seller that sends headers and never finishes the body', async () => {
  const stuck = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{');
  });
  await new Promise<void>((resolve) => stuck.listen(0, '127.0.0.1', resolve));
  try {
    const results = await runSellerCheck({
      seller: `http://127.0.0.1:${(stuck.address() as { port: number }).port}`,
      host: HOST,
      issuer: await createTestIssuer(),
      issuerName: ISSUER,
      pricePath: '/dna/price',
      statusPath: '/dna/orders/{order}',
      paidPath: '/renew/example.com',
      requestTimeoutMs: 300,
    });
    expect(results).toEqual([
      expect.objectContaining({ pass: false, detail: expect.stringMatching(/^\/dna\/price gave no answer/) }),
    ]);
  } finally {
    stuck.closeAllConnections();
    stuck.close();
  }
});

describe('respellings', () => {
  it('escapes the first letter of the last segment and toggles a trailing slash', () => {
    expect(respellings('/v1/dna/renew/example.com')).toEqual([
      ['%65 in place of "e"', '/v1/dna/renew/%65xample.com'],
      ['a trailing slash', '/v1/dna/renew/example.com/'],
    ]);
    expect(respellings('/renew/123/')).toEqual([['a trailing slash', '/renew/123']]);
  });
});
