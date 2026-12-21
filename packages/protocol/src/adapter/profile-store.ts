import type { Profile } from '../types';
import { parseProfile, type ProfileReading } from './profile';

/** One key may serve many hosts; past this many, the host held longest is dropped and takes the call again. */
export const PROFILE_STORE_MAX_HOSTS = 256;

/** How often a host's block and relay rules give way to one call, so a rule that matches too much can still be corrected. */
export const PROFILE_REFRESH_MS = 60_000;

/** How long a host's relay rules give way after a relay fails, so a service that is down costs one request, not every page. */
export const RELAY_PAUSE_MS = 60_000;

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

  private readonly relaysPausedUntil = new Map<string, number>();

  private readonly reading: ProfileReading;

  private readonly maxHosts: number;

  constructor({
    standing = true,
    maxHosts = PROFILE_STORE_MAX_HOSTS,
  }: { standing?: boolean; maxHosts?: number } = {}) {
    this.reading = { standing };
    this.maxHosts = maxHosts;
  }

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
    this.trim();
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

    const profile = parseProfile(raw, this.reading);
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

  /** A relay failed: the host's relay rules are skipped, as under `DNA_RELAY=false`, until the pause ends. */
  pauseRelays(host: string, now: number): void {
    this.relaysPausedUntil.delete(host);
    this.relaysPausedUntil.set(host, now + RELAY_PAUSE_MS);
    this.trim();
  }

  relaysPaused(host: string, now: number): boolean {
    const until = this.relaysPausedUntil.get(host);
    if (until === undefined) return false;

    if (now < until) return true;

    this.relaysPausedUntil.delete(host);
    return false;
  }

  private trim(): void {
    for (const map of [this.held, this.relaysPausedUntil]) {
      while (map.size > this.maxHosts) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;

        map.delete(oldest);
      }
    }
  }
}
