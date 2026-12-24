import { describe, expect, it } from 'vitest';
import type { Profile } from '../types';
import { presentsProfileCredential } from './credentials';
import { NO_EXCLUSIONS } from './forward-all';
import { requestFacts } from './local-rules';

const PROFILE: Profile = {
  id: 'p',
  ttlSeconds: 300,
  rules: [],
  credentials: [
    { header: { 'x-site-pay': { op: 'present' } } },
    { cookie: { pass: { op: 'prefix', value: 'v1.' } } },
  ],
};

const facts = (headers: Record<string, string>, exclude = NO_EXCLUSIONS) =>
  requestFacts(new Request('https://ai.d3.com/a', { headers }), exclude);

describe('presentsProfileCredential', () => {
  it('pays on a header or a cookie the profile names', () => {
    expect(presentsProfileCredential(PROFILE, facts({ 'x-site-pay': 'token' }))).toBe(true);
    expect(presentsProfileCredential(PROFILE, facts({ cookie: 'pass=v1.abc' }))).toBe(true);
  });

  it('does not pay without one, or with a value the test refuses', () => {
    expect(presentsProfileCredential(PROFILE, facts({}))).toBe(false);
    expect(presentsProfileCredential(PROFILE, facts({ cookie: 'pass=v2.abc' }))).toBe(false);
  });

  it('does not pay on a name the site keeps back, which DNA would never see', () => {
    const kept = { ...NO_EXCLUSIONS, headers: ['x-site-pay'] };

    expect(presentsProfileCredential(PROFILE, facts({ 'x-site-pay': 'token' }, kept))).toBe(false);
  });

  it('does not pay with no profile', () => {
    expect(presentsProfileCredential(null, facts({ 'x-site-pay': 'token' }))).toBe(false);
  });
});
