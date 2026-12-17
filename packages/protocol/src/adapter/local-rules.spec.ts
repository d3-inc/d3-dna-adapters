import { describe, expect, it } from 'vitest';
import vectorFile from '../../vectors/local-rules.json';
import { NO_EXCLUSIONS, type ForwardExclusions } from './forward-all';
import {
  canonicalLocalPath,
  localOutcome,
  requestFacts,
  type LocalOutcome,
  type LocalRuleSwitches,
} from './local-rules';
import { parseProfile } from './profile';

const ON: LocalRuleSwitches = { blocks: true, sampling: true };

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
  const profile = parseProfile({
    id: 'p',
    rules: [{ id: 'cookie', then: 'block', match: { cookie: { __Host_d3x: { op: 'exists' } } } }],
  })!;

  it('never matches a cookie of ours, which the worker reads elsewhere', () => {
    const ours = parseProfile({
      id: 'p',
      rules: [{ id: 'ours', then: 'block', match: { cookie: { '__Host-d3pay': { op: 'exists' } } } }],
    })!;
    const request = new Request('https://example.com/', { headers: { cookie: '__Host-d3pay=x' } });

    expect(localOutcome(ours, requestFacts(request, NO_EXCLUSIONS), ON)).toEqual({ kind: 'none' });
  });

  it('reads the first of a repeated cookie, as forwarding does', () => {
    const first = parseProfile({
      id: 'p',
      rules: [{ id: 'first', then: 'block', match: { cookie: { role: { op: 'is', value: 'admin' } } } }],
    })!;
    const request = new Request('https://example.com/', { headers: { cookie: 'role=user; role=admin' } });

    expect(localOutcome(first, requestFacts(request, NO_EXCLUSIONS), ON)).toEqual({ kind: 'none' });
  });

  it('matches a cookie by its exact name', () => {
    const request = new Request('https://example.com/', { headers: { cookie: '__Host_d3x=1' } });

    expect(localOutcome(profile, requestFacts(request, NO_EXCLUSIONS), ON)).toEqual({
      kind: 'block',
      ruleId: 'cookie',
    });
  });
});
