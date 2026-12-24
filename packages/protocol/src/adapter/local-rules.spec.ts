import { describe, expect, it } from 'vitest';
import vectorFile from '../vectors/local-rules.json';
import { NO_EXCLUSIONS, type ForwardExclusions } from './forward-all';
import {
  canonicalLocalPath,
  localOutcome,
  requestFacts,
  type LocalOutcome,
  type LocalRuleSwitches,
} from './local-rules';
import type { Profile, ValueTest } from '../types';
import { parseProfile } from './profile';

const ON: LocalRuleSwitches = { blocks: true, siteSampleRate: null, relays: true };

interface VectorRequest {
  method?: string;
  url: string;
  headers?: Record<string, string>;
}

interface Vector {
  name: string;
  request: VectorRequest;
  exclude?: ForwardExclusions;
  switches?: LocalRuleSwitches;
  expect: LocalOutcome;
}

const vectors = vectorFile as { groups: { name: string; profile: unknown; cases: Vector[] }[] };

function requestOf({ method, url, headers }: VectorRequest): Request {
  return new Request(url, { method: method ?? 'GET', headers });
}

describe('local rules: the shared vectors', () => {
  for (const group of vectors.groups) {
    describe(group.name, () => {
      const profile = parseProfile(group.profile);

      it('reads the group profile', () => {
        expect(profile).not.toBeNull();
      });

      for (const vector of group.cases) {
        it(vector.name, () => {
          const facts = requestFacts(requestOf(vector.request), vector.exclude ?? NO_EXCLUSIONS);
          const switches = vector.switches ?? ON;

          expect(localOutcome(profile!, facts, switches)).toEqual(vector.expect);
        });
      }
    });
  }
});

describe('canonicalLocalPath', () => {
  it('reads a plain path as the worker does', () => {
    expect(canonicalLocalPath('/a/./b//c/../d')).toBe('/a/b/d');
  });

  it.each(['/a%2Fb', '/a%20b', '/a\\b', '/a;b', '/café', 'relative'])('leaves %s to the worker', (path) => {
    expect(canonicalLocalPath(path)).toBeNull();
  });
});

describe('localOutcome: a request the worker might read another way', () => {
  const blockOnCookie = (name: string, test: ValueTest): Profile => ({
    id: 'p',
    ttlSeconds: 60,
    rules: [
      {
        id: 'cookie',
        then: 'block',
        match: { path: { op: 'exact', value: '/a' }, cookie: { [name]: test } },
      },
    ],
  });
  const facts = (cookie: string) =>
    requestFacts(new Request('https://example.com/a', { headers: { cookie } }), NO_EXCLUSIONS);

  it('never matches a cookie of ours, even on a profile built without the parser', () => {
    expect(
      localOutcome(blockOnCookie('__Host-d3pay', { op: 'present' }), facts('__Host-d3pay=x'), ON)
    ).toEqual({
      kind: 'none',
    });
  });

  it('reads the first of a repeated cookie, as forwarding does', () => {
    const profile = blockOnCookie('role', { op: 'exact', value: 'admin' });
    expect(localOutcome(profile, facts('role=user; role=admin'), ON)).toEqual({ kind: 'none' });
  });

  it('matches a cookie by its exact name', () => {
    expect(localOutcome(blockOnCookie('__Host_d3x', { op: 'present' }), facts('__Host_d3x=1'), ON)).toEqual({
      kind: 'block',
      ruleId: 'cookie',
    });
  });
});

describe('localOutcome: an absent name the worker may not know is absent', () => {
  const profile = parseProfile({
    id: 'p',
    rules: [
      {
        id: 'no-auth',
        then: 'block',
        match: { path: { op: 'prefix', value: '/admin' }, header: { 'x-token': { op: 'absent' } } },
      },
    ],
  })!;

  it('holds absent on a request with few headers', () => {
    const request = new Request('https://example.com/admin');
    expect(localOutcome(profile, requestFacts(request, NO_EXCLUSIONS), ON)).toEqual({
      kind: 'block',
      ruleId: 'no-auth',
    });
  });

  it('never holds absent where forwarding could have dropped the name unnamed', () => {
    const headers = new Headers();
    for (let i = 0; i < 200; i++) headers.set(`x-pad-${i}`, '1');
    const request = new Request('https://example.com/admin', { headers });
    expect(localOutcome(profile, requestFacts(request, NO_EXCLUSIONS), ON)).toEqual({ kind: 'none' });
  });
});
