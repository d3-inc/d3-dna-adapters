import { describe, expect, it } from 'vitest';
import { apiKeyFrom, buildCheckRequest, CHECK_ENDPOINT, userAgent } from './request';

describe('buildCheckRequest', () => {
  it('asks the HTTPS API for the domain', () => {
    const request = buildCheckRequest({ domain: 'example.com', fresh: false }, null, '1.2.3');
    expect(CHECK_ENDPOINT).toBe('https://api.d3.com/v1/check');
    expect(request.url).toBe('https://api.d3.com/v1/check?domain=example.com');
  });

  it('asks for a fresh check only when told to', () => {
    const request = buildCheckRequest({ domain: 'example.com', fresh: true }, 'd3_k_test', '1.2.3');
    expect(request.url).toBe('https://api.d3.com/v1/check?domain=example.com&fresh=true');
  });

  it('keeps the domain inside its own query parameter', () => {
    const request = buildCheckRequest({ domain: 'a.com&fresh=true#x', fresh: false }, null, '1.2.3');
    const url = new URL(request.url);
    expect(url.origin).toBe('https://api.d3.com');
    expect(url.searchParams.get('domain')).toBe('a.com&fresh=true#x');
    expect(url.searchParams.has('fresh')).toBe(false);
  });

  it('sends the key as a bearer token when there is one', () => {
    const request = buildCheckRequest({ domain: 'example.com', fresh: false }, 'd3_k_test', '1.2.3');
    expect(request.headers.authorization).toBe('Bearer d3_k_test');
  });

  it('sends no Authorization without a key', () => {
    const request = buildCheckRequest({ domain: 'example.com', fresh: false }, null, '1.2.3');
    expect(request.headers).not.toHaveProperty('authorization');
  });

  it('names the CLI and its version in User-Agent', () => {
    const request = buildCheckRequest({ domain: 'example.com', fresh: false }, null, '1.2.3');
    expect(request.headers['user-agent']).toBe('dna-cli/1.2.3 (+https://ai.d3.com/docs/cli)');
    expect(userAgent('0.10.0')).toBe('dna-cli/0.10.0 (+https://ai.d3.com/docs/cli)');
  });
});

describe('apiKeyFrom', () => {
  it('reads D3_API_KEY, trimmed', () => {
    expect(apiKeyFrom({ D3_API_KEY: ' d3_k_test\n' })).toBe('d3_k_test');
  });

  it('reads no key when the variable is unset, empty or blank', () => {
    expect(apiKeyFrom({})).toBeNull();
    expect(apiKeyFrom({ D3_API_KEY: '' })).toBeNull();
    expect(apiKeyFrom({ D3_API_KEY: '  ' })).toBeNull();
  });
});
