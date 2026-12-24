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
  const facts = requestFacts(new Request(`https://a.example${path}`), NO_EXCLUSIONS);
  return takeLocalTurn({
    profiles: store,
    host: 'a.example',
    profile,
    facts,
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

  it('decides nothing without a profile', () => {
    const facts = requestFacts(new Request('https://a.example/.env'), NO_EXCLUSIONS);
    const store = new ProfileStore();

    expect(
      takeLocalTurn({
        profiles: store,
        host: 'a.example',
        profile: null,
        facts,
        settings: SETTINGS,
        relays: true,
        now: 0,
      })
    ).toEqual({ outcome: { kind: 'none' }, refresh: false });
  });
});
