/// <reference types="node" />
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  centsToUsd,
  createTestIssuer,
  DnaAuthError,
  DnaKeysUnavailableError,
  quoteAnswer,
  quoteRefusal,
  usdToCents,
  verifyQuoteCall,
  verifyStamp,
  type TestIssuer,
} from './index';

const HOST = 'api.seller.example';
const ISSUER = 'https://dna.example';
const purchase = { method: 'POST', path: '/v1/dna/renew/example.com', query: 'years=1' };

let issuer: TestIssuer;
let server: Server;
let keysUrl: string;
let brokenKeysUrl: string;

const serve = (answer: () => [number, string]) =>
  new Promise<Server>((resolve) => {
    const s = createServer((_req, res) => {
      const [status, body] = answer();
      res.writeHead(status, { 'content-type': 'application/json' }).end(body);
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
const urlOf = (s: Server) => `http://127.0.0.1:${(s.address() as { port: number }).port}/keys.json`;

let broken: Server;
beforeAll(async () => {
  issuer = await createTestIssuer();
  server = await serve(() => [200, JSON.stringify(issuer.jwks)]);
  broken = await serve(() => [502, 'bad gateway']);
  keysUrl = urlOf(server);
  brokenKeysUrl = urlOf(broken);
});

afterAll(() => {
  server.close();
  broken.close();
});

const options = () => ({ issuer: ISSUER, keysUrl, host: HOST });
const nowS = () => Math.floor(Date.now() / 1000);

describe('verifyStamp', () => {
  const claims = (over: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    aud: HOST,
    host: HOST,
    ...purchase,
    order: 'ord_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    amount_usd: '12.490000',
    funds: 'taken',
    rail: 'x402',
    payer: '0x0000000000000000000000000000000000000001',
    ref: 'r1',
    quote_ref: 'q1',
    iat: nowS(),
    exp: nowS() + 300,
    fulfil_by: nowS() + 900,
    ...over,
  });

  it('returns what the stamp says was bought, whatever the request line said', async () => {
    const stamp = await verifyStamp(await issuer.sign('dna-stamp+jwt', claims()), options());
    expect(stamp).toMatchObject({
      ...purchase,
      order: 'ord_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      amountUsd: '12.490000',
      fulfilBy: expect.any(Number),
    });
  });

  it('ignores claims it does not know', async () => {
    const token = await issuer.sign('dna-stamp+jwt', claims({ some_new_claim: 'x' }));
    await expect(verifyStamp(token, options())).resolves.toMatchObject({ path: purchase.path });
  });

  it.each([
    ['another audience', { aud: 'x.example' }],
    ['another issuer', { iss: 'https://not-dna.example' }],
    ['an expired stamp', { iat: nowS() - 1000, exp: nowS() - 700 }],
    ['funds not taken', { funds: 'held' }],
    ['an order id with odd characters', { order: '../x' }],
    ['a malformed amount', { amount_usd: '1e3' }],
    ['no fulfil_by', { fulfil_by: undefined }],
    ['no path', { path: undefined }],
  ])('refuses %s', async (_name, over) => {
    const token = await issuer.sign('dna-stamp+jwt', claims(over));
    await expect(verifyStamp(token, options())).rejects.toBeInstanceOf(DnaAuthError);
  });

  it('refuses a stamp signed by a key DNA does not publish', async () => {
    const stranger = await createTestIssuer();
    const token = await stranger.sign('dna-stamp+jwt', claims(), { kid: issuer.kid });
    await expect(verifyStamp(token, options())).rejects.toBeInstanceOf(DnaAuthError);
  });

  it('refuses a quote call used as a stamp, a missing token and a malformed one', async () => {
    await expect(verifyStamp(await issuer.sign('dna-quote+jwt', claims()), options())).rejects.toBeInstanceOf(
      DnaAuthError
    );
    await expect(verifyStamp(null, options())).rejects.toBeInstanceOf(DnaAuthError);
    await expect(verifyStamp('a.b.c', options())).rejects.toBeInstanceOf(DnaAuthError);
  });

  it('reports a key document it cannot read apart from a bad stamp', async () => {
    const token = await issuer.sign('dna-stamp+jwt', claims());
    await expect(verifyStamp(token, { ...options(), keysUrl: brokenKeysUrl })).rejects.toBeInstanceOf(
      DnaKeysUnavailableError
    );
    await expect(
      verifyStamp(token, { ...options(), keysUrl: 'http://127.0.0.1:9/keys.json' })
    ).rejects.toBeInstanceOf(DnaKeysUnavailableError);
  });
});

describe('verifyQuoteCall', () => {
  const claims = (over: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    aud: HOST,
    ...purchase,
    iat: nowS(),
    exp: nowS() + 30,
    ...over,
  });

  it('returns the purchase of a good call', async () => {
    const call = await verifyQuoteCall(await issuer.sign('dna-quote+jwt', claims()), purchase, options());
    expect(call).toMatchObject(purchase);
  });

  it.each([
    ['another audience', { aud: 'x.example' }, purchase],
    ['claims unlike the body', {}, { ...purchase, query: 'years=2' }],
  ])('refuses %s', async (_name, over, body) => {
    const token = await issuer.sign('dna-quote+jwt', claims(over));
    await expect(verifyQuoteCall(token, body, options())).rejects.toBeInstanceOf(DnaAuthError);
  });
});

describe('quote bodies and money', () => {
  it('builds a price answer that may name only the price', () => {
    expect(quoteAnswer('12.49')).toEqual({ price_usd: '12.49' });
    expect(quoteAnswer('12.49', { expiresAt: 1_800_000_000_000, ref: 'ref1', title: 'Renew' })).toEqual({
      price_usd: '12.49',
      expires_at: '2027-01-15T08:00:00Z',
      ref: 'ref1',
      title: 'Renew',
    });
    expect(() => quoteAnswer('0.00')).toThrow(RangeError);
    expect(() => quoteAnswer('1', { ref: 'r'.repeat(201) })).toThrow(RangeError);
  });

  it('builds refusals DNA accepts and rejects payment statuses', () => {
    expect(quoteRefusal(409, 'locked')).toEqual({ refuse: { status: 409, reason: 'locked' } });
    expect(quoteRefusal(404, 'x'.repeat(300)).refuse.reason).toHaveLength(200);
    expect(() => quoteRefusal(402, 'pay')).toThrow(RangeError);
    expect(() => quoteRefusal(500, 'no')).toThrow(RangeError);
  });

  it('converts money without floats and never rounds a payment up', () => {
    expect(usdToCents('12.49')).toBe(1249n);
    expect(usdToCents('12.489999')).toBe(1248n);
    expect(usdToCents('7')).toBe(700n);
    expect(() => usdToCents('-1')).toThrow(RangeError);
    expect(centsToUsd(1249n)).toBe('12.49');
    expect(centsToUsd('5')).toBe('0.05');
  });
});
