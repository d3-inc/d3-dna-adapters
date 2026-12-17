import type { Profile } from '../types';
import { parseProfile } from './profile';

/** One key may serve many hosts; past this many, the host held longest is dropped and takes the call again. */
export const PROFILE_STORE_MAX_HOSTS = 256;

/** How often a host's block rules give way to one call, so a rule that matches everything can still be corrected. */
export const PROFILE_REFRESH_MS = 60_000;

interface HeldProfile {
  profile: Profile;
  expiresAt: number;
  lastCallAt: number;
}

/**
 * The profiles one running adapter holds, per host. Lost with the process: a new one holds nothing, so its first
 * request on each host takes the call.
 */
export class ProfileStore {
  private readonly held = new Map<string, HeldProfile>();

  constructor(private readonly maxHosts = PROFILE_STORE_MAX_HOSTS) {}

  current(host: string, now: number): Profile | null {
    const entry = this.held.get(host);
    if (entry === undefined) return null;

    if (now >= entry.expiresAt) {
      this.held.delete(host);
      return null;
    }

    return entry.profile;
  }

  remember(host: string, profile: Profile, now: number): void {
    this.held.delete(host);
    this.held.set(host, { profile, expiresAt: now + profile.ttlSeconds * 1000, lastCallAt: now });
    this.trim(this.held);
  }

  /**
   * Takes the profile a decision carried, if any. One this build cannot read is refused, and the old one goes too,
   * because the worker sent a new one only since the old one is out of date.
   */
  takeFromDecision(host: string, raw: unknown, now: number): 'none' | 'taken' | 'dropped' | 'refused' {
    if (raw === undefined) return 'none';

    if (raw === null) {
      this.held.delete(host);
      return 'dropped';
    }

    const profile = parseProfile(raw);
    if (profile === null) {
      this.held.delete(host);
      return 'refused';
    }

    this.remember(host, profile, now);
    return 'taken';
  }

  /** True once a minute per host: that request takes the call instead of the local block, and claims the turn. */
  claimRefresh(host: string, now: number): boolean {
    const entry = this.held.get(host);
    if (entry === undefined || now - entry.lastCallAt < PROFILE_REFRESH_MS) return false;

    entry.lastCallAt = now;
    return true;
  }

  /** A call is being made, so the host's next refresh turn is a minute from now. */
  noteCall(host: string, now: number): void {
    const entry = this.held.get(host);
    if (entry !== undefined) entry.lastCallAt = now;
  }

  private trim(map: Map<string, unknown>): void {
    while (map.size > this.maxHosts) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) return;

      map.delete(oldest);
    }
  }
}
