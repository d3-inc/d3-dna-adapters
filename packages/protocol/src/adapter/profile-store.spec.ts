import { describe, expect, it } from 'vitest';
import type { Profile } from '../types';
import { PROFILE_REFRESH_MS, ProfileStore } from './profile-store';

const profile = (id: string, ttlSeconds = 60): Profile => ({ id, ttlSeconds, rules: [] });

describe('ProfileStore', () => {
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

  it('drops the profile held when a decision carries one this build cannot read', () => {
    const store = new ProfileStore();
    store.remember('a.example', profile('p'), 0);

    expect(store.takeFromDecision('a.example', { id: 'q', rules: 'nope' }, 0)).toBe('refused');
    expect(store.current('a.example', 0)).toBeNull();
  });

  it('drops the host held longest past its limit', () => {
    const store = new ProfileStore(2);
    store.remember('a.example', profile('a'), 0);
    store.remember('b.example', profile('b'), 0);
    store.remember('c.example', profile('c'), 0);

    expect(store.current('a.example', 0)).toBeNull();
    expect(store.current('c.example', 0)?.id).toBe('c');
  });

  it('counts blocks per host and rule, and clears them as they are taken', () => {
    const store = new ProfileStore();
    store.countBlock('a.example', 'env');
    store.countBlock('a.example', 'env');
    store.countBlock('a.example', 'git');

    expect(store.beginCall('a.example', 0)).toEqual({ env: 2, git: 1 });
    expect(store.beginCall('a.example', 0)).toBeUndefined();
  });

  it('gives one request a minute per host the call, so a profile that blocks everything can be corrected', () => {
    const store = new ProfileStore();
    store.remember('a.example', profile('p', 3600), 0);

    expect(store.claimRefresh('a.example', PROFILE_REFRESH_MS - 1)).toBe(false);
    expect(store.claimRefresh('a.example', PROFILE_REFRESH_MS)).toBe(true);
    expect(store.claimRefresh('a.example', PROFILE_REFRESH_MS)).toBe(false);
    expect(store.claimRefresh('b.example', PROFILE_REFRESH_MS)).toBe(false);
  });

  it('starts the minute again at every call', () => {
    const store = new ProfileStore();
    store.remember('a.example', profile('p', 3600), 0);
    store.beginCall('a.example', 50_000);

    expect(store.claimRefresh('a.example', PROFILE_REFRESH_MS)).toBe(false);
  });
});
