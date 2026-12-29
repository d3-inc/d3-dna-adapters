import { describe, expect, it } from 'vitest';
import { carriedBy, createCarrySeal } from './carry';

const seal = createCarrySeal('test-key');
const carried = {
  headers: { 'payment-response': 'receipt' },
  setCookies: ['__Host-d3pay=session; Path=/; Secure'],
};

describe('createCarrySeal', () => {
  it('opens what it sealed', () => {
    expect(seal.open(seal.seal(carried))).toEqual(carried);
  });

  it('shows the origin nothing of what it carries', () => {
    const value = seal.seal(carried);

    expect(value).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(value, 'base64url').toString('latin1')).not.toMatch(/session|receipt|d3pay/);
    expect(seal.seal(carried)).not.toBe(value);
  });

  it('refuses a value sealed with another key', () => {
    expect(createCarrySeal('another-key').open(seal.seal(carried))).toBeNull();
  });

  it('refuses a value changed on the way', () => {
    const bytes = Buffer.from(seal.seal(carried), 'base64url');
    bytes[20]! ^= 1;

    expect(seal.open(bytes.toString('base64url'))).toBeNull();
  });

  it.each(['', 'short', JSON.stringify(carried), 'A'.repeat(200)])('refuses %j', (value) => {
    expect(seal.open(value)).toBeNull();
  });
});

describe('carriedBy', () => {
  it('is nothing for a pass that asks for nothing', () => {
    expect(carriedBy(undefined)).toBeNull();
    expect(carriedBy({ headers: {}, setCookies: [] })).toBeNull();
  });

  it('drops a header that could split the response', () => {
    expect(carriedBy({ headers: { 'x-receipt': 'ok', 'x-bad': 'a\r\nset-cookie: b=1' } })).toEqual({
      headers: { 'x-receipt': 'ok' },
      setCookies: [],
    });
  });
});
