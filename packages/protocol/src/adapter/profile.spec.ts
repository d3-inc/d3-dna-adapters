import { describe, expect, it } from 'vitest';
import vectors from '../vectors/profile-parse.json';
import { parseProfile, PROFILE_LIMITS, sampleRateOf } from './profile';

describe('parseProfile: the shared vectors', () => {
  for (const vector of vectors.cases) {
    it(`${vector.valid ? 'accepts' : 'refuses'} ${vector.name}`, () => {
      expect(parseProfile(vector.profile) !== null).toBe(vector.valid);
    });
  }
});

describe('parseProfile without the standing mechanism: the shared vectors', () => {
  const cases: { name: string; profile: unknown; valid: boolean; ignoredWithout?: string[] }[] =
    vectors.cases;
  for (const vector of cases) {
    const valid = vector.ignoredWithout?.includes('standing') === true || vector.valid;
    it(`${valid ? 'accepts' : 'refuses'} ${vector.name}`, () => {
      const parsed = parseProfile(vector.profile, { standing: false });

      expect(parsed !== null).toBe(valid);
      expect(parsed?.standing).toBeUndefined();
    });
  }
});

describe('parseProfile', () => {
  it('gives a profile without a life the default one', () => {
    expect(parseProfile({ id: 'a', rules: [] })?.ttlSeconds).toBe(PROFILE_LIMITS.defaultTtlSeconds);
  });

  it('refuses a budget past the cap, and holds one at it', () => {
    const over = PROFILE_LIMITS.budgetMaxMs + 1;

    expect(parseProfile({ id: 'a', rules: [], budgets: { decisionMs: over } })).toBeNull();
    expect(parseProfile({ id: 'a', rules: [], budgets: { payingMs: over } })).toBeNull();
    expect(
      parseProfile({ id: 'a', rules: [], budgets: { payingMs: PROFILE_LIMITS.budgetMaxMs } })?.budgets
    ).toEqual({ payingMs: PROFILE_LIMITS.budgetMaxMs });
  });

  it('refuses more rules than the limit', () => {
    const rules = Array.from({ length: PROFILE_LIMITS.rules + 1 }, (_, i) => ({
      id: `r${i}`,
      then: 'sample',
      rate: 1,
      match: {},
    }));

    expect(parseProfile({ id: 'a', rules })).toBeNull();
  });

  it('refuses a profile past its size limit, however it is made up', () => {
    const value = `/${'a'.repeat(PROFILE_LIMITS.valueLength - 1)}`;
    const rules = Array.from({ length: 20 }, (_, i) => ({
      id: `r${i}`,
      then: 'block',
      match: { path: { op: 'exact', value } },
    }));

    expect(parseProfile({ id: 'a', rules })).toBeNull();
  });

  it('keeps a __proto__ name as a test of its own rather than dropping it', () => {
    const raw = JSON.parse(
      '{"id":"a","rules":[{"id":"r","then":"block","match":{"path":{"op":"exact","value":"/a"},"header":{"__proto__":{"op":"present"}}}}]}'
    );
    const match = parseProfile(raw)?.rules[0].match;

    expect(Object.keys(match?.header ?? {})).toEqual(['__proto__']);
  });

  it('refuses a credential that hides a second name as __proto__', () => {
    const raw = JSON.parse(
      '{"id":"a","rules":[],"credentials":[{"cookie":{"__proto__":{"op":"present"},"site-pass":{"op":"present"}}}]}'
    );

    expect(parseProfile(raw)).toBeNull();
  });

  it.each([null, 'a', [], 1])('refuses %j', (raw) => {
    expect(parseProfile(raw)).toBeNull();
  });
});

describe('sampleRateOf', () => {
  it('takes a rate that is exactly one request in a whole number', () => {
    expect(sampleRateOf(1 / 3)).toBe(1 / 3);
  });

  it('refuses a rate it would have to round, rather than sample more out than asked', () => {
    expect(sampleRateOf(0.3)).toBeNull();
  });

  it.each([0, -1, 1.5, 0.0004, Number.NaN, '0.5'])('refuses %j', (raw) => {
    expect(sampleRateOf(raw)).toBeNull();
  });
});
