import { describe, expect, it } from 'vitest';
import type { Profile } from '../types';
import { NO_EXCLUSIONS } from './forward-all';
import { requestFacts } from './local-rules';
import { takeLocalTurn, type LocalTurnInput } from './local-turn';
import { PROFILE_REFRESH_MS, ProfileStore } from './profile-store';

const profile: Profile = {
  id: 'p',
  ttlSeconds: 3600,
  rules: [
    { id: 'env', then: 'block', match: { path: { op: 'exact', value: '/.env' } } },
    { id: 'md', then: 'relay', to: 'markdown', match: { path: { op: 'prefix', value: '/docs' } } },
  ],
};
const SETTINGS: LocalTurnInput['settings'] = {
  localRules: true,
  sampleRate: 1,
  chosenBySite: { timeoutMs: false, paymentTimeoutMs: false, sampleRate: false },
};

function turnAt(store: ProfileStore, path: string, now: number, relays = true) {
  const request = new Request(`https://a.example${path}`);
  return takeLocalTurn({
    profiles: store,
    host: 'a.example',
    profile,
    request,
    facts: requestFacts(request, NO_EXCLUSIONS),
    settings: SETTINGS,
    relays,
    now,
  });
}

function held(): ProfileStore {
  const store = new ProfileStore();
  store.remember('a.example', profile, 0);
  return store;
}

describe('takeLocalTurn', () => {
  it('gives a relay rule the once-a-minute call, as a block rule gets it', () => {
    const store = held();

    expect(turnAt(store, '/docs/a', 1)).toEqual({
      outcome: expect.objectContaining({ kind: 'relay' }),
      refresh: false,
    });
    expect(turnAt(store, '/docs/a', PROFILE_REFRESH_MS).refresh).toBe(true);
    expect(turnAt(store, '/.env', PROFILE_REFRESH_MS).refresh).toBe(false);
  });

  it('skips relay rules while the host has relays paused, and when the build cannot relay', () => {
    const store = held();
    store.pauseRelays('a.example', 0);

    expect(turnAt(store, '/docs/a', 1).outcome).toEqual({ kind: 'none' });
    expect(turnAt(held(), '/docs/a', 1, false).outcome).toEqual({ kind: 'none' });
  });

  describe('a request sampling could skip', () => {
    const turn = (
      store: ProfileStore,
      now: number,
      rate: number,
      bySite: boolean,
      request = new Request('https://a.example/')
    ) =>
      takeLocalTurn({
        profiles: store,
        host: 'a.example',
        profile: bySite
          ? null
          : { ...profile, rules: [{ id: 'site-rate', then: 'sample', rate, match: {} }] },
        request,
        facts: requestFacts(request, NO_EXCLUSIONS),
        settings: bySite
          ? { ...SETTINGS, sampleRate: rate, chosenBySite: { ...SETTINGS.chosenBySite, sampleRate: true } }
          : SETTINGS,
        relays: true,
        now,
      }).refresh;

    it.each([
      ['the profile sets', false],
      ['the site sets', true],
    ])('takes the once-a-minute call at a rate %s', (_, bySite) => {
      const store = held();

      expect(turn(store, PROFILE_REFRESH_MS - 1, 0.1, bySite)).toBe(false);
      expect(turn(store, PROFILE_REFRESH_MS, 0.1, bySite)).toBe(true);
      expect(turn(store, PROFILE_REFRESH_MS, 0.1, bySite)).toBe(false);
    });

    it.each([
      ['a signed request', new Request('https://a.example/', { headers: { signature: 'sig1=:a:' } })],
      ["DNA's own endpoint", new Request('https://a.example/.well-known/d3/pay')],
    ])('gives no turn to %s, which is always sent', (_, request) => {
      expect(turn(new ProfileStore(), 0, 0.1, true, request)).toBe(false);
    });

    it('needs no turn at rate 1, where it takes the call anyway', () => {
      expect(turn(held(), PROFILE_REFRESH_MS, 1, false)).toBe(false);
      expect(turn(held(), PROFILE_REFRESH_MS, 1, true)).toBe(false);
    });
  });

  it('decides nothing without a profile', () => {
    const request = new Request('https://a.example/.env');
    const store = new ProfileStore();

    expect(
      takeLocalTurn({
        profiles: store,
        host: 'a.example',
        profile: null,
        request,
        facts: requestFacts(request, NO_EXCLUSIONS),
        settings: SETTINGS,
        relays: true,
        now: 0,
      })
    ).toEqual({ outcome: { kind: 'none' }, refresh: false });
  });
});
