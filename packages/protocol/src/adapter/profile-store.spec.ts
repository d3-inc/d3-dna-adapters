import { describe, expect, it } from 'vitest';
import type { Profile } from '../types';
import vectors from '../vectors/profile-host.json';
import { PROFILE_REFRESH_MS, ProfileStore, profileHostOf, RELAY_PAUSE_MS } from './profile-store';

const profile = (id: string, ttlSeconds = 60): Profile => ({ id, ttlSeconds, rules: [] });

describe('profileHostOf', () => {
  it.each(vectors.cases)('$name', ({ host, expect: key }) => {
    expect(profileHostOf(host)).toBe(key);
  });
});

describe('ProfileStore', () => {
  it("holds every spelling DNA reads as one host under one key, so a visitor naming spellings never evicts another host's profile", () => {
    const store = new ProfileStore({ maxHosts: 2 });
    store.takeFromDecision('shop.example', { id: 'shop', rules: [] }, 0);
    for (let port = 1; port <= 50; port++) {
      store.takeFromDecision(`Site.Example.:${port}`, { id: 'site', rules: [] }, 0);
    }

    expect(store.current('shop.example', 0)?.id).toBe('shop');
    expect(store.current('site.example', 0)?.id).toBe('site');
  });

  it('holds no profile for a host it cannot key, and drops none for it', () => {
    const store = new ProfileStore({ maxHosts: 1 });
    store.takeFromDecision('shop.example', { id: 'shop', rules: [] }, 0);

    expect(store.takeFromDecision('b\u00fccher.example', { id: 'x', rules: [] }, 0)).toBe('none');
    expect(store.current('b\u00fccher.example', 0)).toBeNull();
    expect(store.current('shop.example', 0)?.id).toBe('shop');
  });

  it('holds a profile per host until its life runs out', () => {
    const store = new ProfileStore();
    store.remember('a.example', profile('p'), 0);

    expect(store.current('a.example', 59_999)?.id).toBe('p');
    expect(store.current('b.example', 0)).toBeNull();
    expect(store.current('a.example', 60_000)).toBeNull();
  });

  it("takes a decision's profile, and keeps the one held when a decision carries none", () => {
    const store = new ProfileStore();

    expect(store.takeFromDecision('a.example', { id: 'p', rules: [] }, 0)).toBe('taken');
    expect(store.takeFromDecision('a.example', undefined, 0)).toBe('none');
    expect(store.current('a.example', 0)?.id).toBe('p');
  });

  it('drops the profile held when a decision says null, the endpoint having none to send', () => {
    const store = new ProfileStore();
    store.remember('a.example', profile('p'), 0);

    expect(store.takeFromDecision('a.example', null, 0)).toBe('dropped');
    expect(store.current('a.example', 0)).toBeNull();
  });

  it('drops the profile held when a decision carries one this build cannot read', () => {
    const store = new ProfileStore();
    store.remember('a.example', profile('p'), 0);

    expect(store.takeFromDecision('a.example', { id: 'q', rules: 'nope' }, 0)).toBe('refused');
    expect(store.current('a.example', 0)).toBeNull();
  });

  it('drops the host held longest past its limit', () => {
    const store = new ProfileStore({ maxHosts: 2 });
    store.remember('a.example', profile('a'), 0);
    store.remember('b.example', profile('b'), 0);
    store.remember('c.example', profile('c'), 0);

    expect(store.current('a.example', 0)).toBeNull();
    expect(store.current('c.example', 0)?.id).toBe('c');
  });

  it('gives one request a minute per host the call, so a profile that blocks everything can be corrected', () => {
    const store = new ProfileStore();
    store.remember('a.example', profile('p', 3600), 0);

    expect(store.claimRefresh('a.example', PROFILE_REFRESH_MS - 1)).toBe(false);
    expect(store.claimRefresh('a.example', PROFILE_REFRESH_MS)).toBe(true);
    expect(store.claimRefresh('a.example', PROFILE_REFRESH_MS)).toBe(false);
  });

  it('gives the first request on a host it holds nothing for the call, then one a minute', () => {
    const store = new ProfileStore();

    expect(store.claimRefresh('a.example', 0)).toBe(true);
    expect(store.claimRefresh('A.example:443', PROFILE_REFRESH_MS - 1)).toBe(false);
    expect(store.claimRefresh('b.example', 1)).toBe(true);
    expect(store.claimRefresh('a.example', PROFILE_REFRESH_MS)).toBe(true);
  });

  it('gives the first request after a profile runs out the call, however recent the last one', () => {
    const store = new ProfileStore();
    store.remember('a.example', profile('p', 60), 0);
    store.noteCall('a.example', 59_000);

    expect(store.current('a.example', 60_000)).toBeNull();
    expect(store.claimRefresh('a.example', 60_000)).toBe(true);
    expect(store.claimRefresh('a.example', 60_001)).toBe(false);
  });

  it('gives each host one turn a minute past its host limit, and no turn it could not remember', () => {
    const store = new ProfileStore({ maxHosts: 2 });
    const claims = (now: number) => ['a', 'b', 'c'].map((name) => store.claimRefresh(`${name}.example`, now));

    expect(claims(0)).toEqual([true, true, false]);
    expect(claims(1)).toEqual([false, false, false]);
    expect(claims(PROFILE_REFRESH_MS)).toEqual([true, true, false]);
  });

  it('gives the turn to the next request where the one that claimed it made no call', () => {
    const store = new ProfileStore();
    store.claimRefresh('a.example', 0);
    store.giveBackTurn('a.example');

    expect(store.claimRefresh('a.example', 1)).toBe(true);
  });

  it('gives no turn to a host it cannot key, which it could not remember giving one', () => {
    expect(new ProfileStore().claimRefresh('b\u00fccher.example', 0)).toBe(false);
  });

  it('starts the minute again at every call', () => {
    const store = new ProfileStore();
    store.remember('a.example', profile('p', 3600), 0);
    store.noteCall('a.example', 50_000);

    expect(store.claimRefresh('a.example', PROFILE_REFRESH_MS)).toBe(false);
  });

  it("pauses a host's relays for a while after one fails, and for that host alone", () => {
    const store = new ProfileStore();
    store.pauseRelays('a.example', 0);

    expect(store.relaysPaused('a.example', RELAY_PAUSE_MS - 1)).toBe(true);
    expect(store.relaysPaused('b.example', 0)).toBe(false);
    expect(store.relaysPaused('a.example', RELAY_PAUSE_MS)).toBe(false);
  });

  it('reads a profile without standing steps for a build that cannot run them', () => {
    const store = new ProfileStore({ standing: false });
    const raw = { id: 'p', rules: [], standing: [{ match: {}, response: [] }] };

    expect(store.takeFromDecision('a.example', raw, 0)).toBe('taken');
    expect(store.current('a.example', 0)?.standing).toBeUndefined();
  });
});
