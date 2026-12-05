import { describe, expect, it } from 'vitest';
import {
  dropSettlementHeaders,
  isSettlementHeaderName,
  SETTLEMENT_HEADER,
  settlementIdOf,
  withSettlementHeader,
} from './settlement';

const CRLF = String.fromCharCode(13, 10);
const page = (headers?: Record<string, string>): Request =>
  new Request('https://ai.d3.com/page', { headers });

describe('settlementIdOf', () => {
  it.each(['req_01', 'a.b-c_d:e', 'A'.repeat(128), '0'])('accepts %s', (settlement) => {
    expect(settlementIdOf({ settlement })).toBe(settlement);
  });

  it.each([
    ['empty', ''],
    ['a space', 'a b'],
    ['a CRLF', `abc${CRLF}x-evil: 1`],
    ['a lone LF', 'abc\n'],
    ['a comma', 'a,b'],
    ['a non-ASCII letter', 'café'],
    ['over 128 characters', 'a'.repeat(129)],
  ])('rejects %s', (_, settlement) => {
    expect(settlementIdOf({ settlement })).toBeNull();
  });

  it('rejects a value that is not a string, and a payment without one', () => {
    expect(settlementIdOf({ settlement: 42 as unknown as string })).toBeNull();
    expect(settlementIdOf({ settlement: null as unknown as string })).toBeNull();
    expect(settlementIdOf({})).toBeNull();
    expect(settlementIdOf(undefined)).toBeNull();
  });
});

describe('isSettlementHeaderName', () => {
  it.each(['x-d3-settlement', 'X-D3-Settlement', 'X_D3_Settlement', 'x_d3-SETTLEMENT'])(
    'matches %s',
    (name) => {
      expect(isSettlementHeaderName(name)).toBe(true);
    }
  );

  it.each(['x-d3-tier', 'x-d3-settlement-id', 'settlement', 'x-d3-settlements'])(
    'does not match %s',
    (name) => {
      expect(isSettlementHeaderName(name)).toBe(false);
    }
  );
});

describe('dropSettlementHeaders', () => {
  it('drops the header in every spelling and keeps the rest', () => {
    const headers = new Headers({ 'x-d3-settlement': 'a', 'user-agent': 'agent' });
    headers.set('X_D3_Settlement', 'b');
    dropSettlementHeaders(headers);
    expect([...headers.keys()]).toEqual(['user-agent']);
  });
});

describe('withSettlementHeader', () => {
  it('sets the header from a valid id', () => {
    const request = withSettlementHeader(page({ 'user-agent': 'agent' }), { settlement: 'req_1' });
    expect(request.headers.get(SETTLEMENT_HEADER)).toBe('req_1');
    expect(request.headers.get('user-agent')).toBe('agent');
    expect(request.url).toBe('https://ai.d3.com/page');
  });

  it('returns the request untouched for no id or an invalid one', () => {
    const request = page();
    expect(withSettlementHeader(request, undefined)).toBe(request);
    expect(withSettlementHeader(request, {})).toBe(request);
    expect(withSettlementHeader(request, { settlement: `a${CRLF}b` })).toBe(request);
    expect(withSettlementHeader(request, { settlement: 'a b' }).headers.get(SETTLEMENT_HEADER)).toBeNull();
  });
});
