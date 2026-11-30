import { describe, expect, it } from 'vitest';
import { clientIpResolver, cloudflareConnectingIp } from './client-ip';

const EDGE = '104.22.109.49';
const VISITOR = '66.249.66.1';
const platformIp = () => EDGE;
const request = (headers: Record<string, string> = {}) => new Request('https://ai.d3.com/', { headers });

describe('cloudflareConnectingIp', () => {
  it('reads one IPv4 or IPv6 address', () => {
    expect(cloudflareConnectingIp(request({ 'cf-connecting-ip': VISITOR }))).toBe(VISITOR);
    expect(cloudflareConnectingIp(request({ 'cf-connecting-ip': '2001:4860:4801:4004::1' }))).toBe(
      '2001:4860:4801:4004::1'
    );
  });

  it('refuses a missing, empty or listed value, and anything that is not an address', () => {
    expect(cloudflareConnectingIp(request())).toBeUndefined();
    expect(cloudflareConnectingIp(request({ 'cf-connecting-ip': '' }))).toBeUndefined();
    expect(
      cloudflareConnectingIp(request({ 'cf-connecting-ip': `${VISITOR}, 203.0.113.9` }))
    ).toBeUndefined();
    expect(cloudflareConnectingIp(request({ 'cf-connecting-ip': 'googlebot.com' }))).toBeUndefined();
  });
});

describe('clientIpResolver', () => {
  it('ignores CF-Connecting-IP unless the site opts in', () => {
    expect(clientIpResolver(false, platformIp)(request({ 'cf-connecting-ip': VISITOR }))).toBe(EDGE);
  });

  it('takes CF-Connecting-IP once the site opts in', () => {
    expect(clientIpResolver(true, platformIp)(request({ 'cf-connecting-ip': VISITOR }))).toBe(VISITOR);
  });

  it('falls back to the address Vercel saw when the header is absent or unusable', () => {
    const ip = clientIpResolver(true, platformIp);
    expect(ip(request())).toBe(EDGE);
    expect(ip(request({ 'cf-connecting-ip': `${VISITOR}, 203.0.113.9` }))).toBe(EDGE);
  });
});
