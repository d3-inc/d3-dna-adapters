import type { Profile } from '../types';
import { parseProfile, type ProfileReading } from './profile';

/** One key may serve many hosts; past this many, the host held longest is dropped and takes the call again. */
export const PROFILE_STORE_MAX_HOSTS = 256;

/** The longest a host goes without a call while requests arrive that a held rule or sampling would answer without one. */
export const PROFILE_REFRESH_MS = 60_000;

/** How long a host's relay rules give way after a relay fails, so a service that is down costs one request, not every page. */
export const RELAY_PAUSE_MS = 60_000;

const PRINTABLE_ASCII = /^[\x21-\x7e]*$/;

const PLAIN_HOST = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/;

export function profileHostOf(host: string): string | null {
  if (!PRINTABLE_ASCII.test(host)) return null;

  const lowered = host.toLowerCase();
  const portAt = lowered.startsWith('[') ? lowered.indexOf(']:') + 1 : lowered.indexOf(':');
  const named = (portAt > 0 ? lowered.slice(0, portAt) : lowered).replace(/\.+$/, '');
  return PLAIN_HOST.test(named) ? named : null;
}

interface HeldProfile {
  profile: Profile;
  expiresAt: number;
}

/**
 * The profiles one running adapter holds, per host. Lost with the process: a new one holds nothing, so its first
 * request on each host takes the call, sampled or not.
 */
export class ProfileStore {
  private readonly held = new Map<string, HeldProfile>();

  private readonly lastCallAt = new Map<string, number>();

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
    const key = profileHostOf(host);
    if (key === null) return null;

    const entry = this.held.get(key);
    if (entry === undefined) return null;

    if (now >= entry.expiresAt) {
      this.held.delete(key);
      // Its rate-1 rules went with it, so the next request asks again rather than being drawn at the site's own rate.
      this.lastCallAt.delete(key);
      return null;
    }

    return entry.profile;
  }

  remember(host: string, profile: Profile, now: number): void {
    const key = profileHostOf(host);
    if (key === null) return;

    this.held.delete(key);
    this.held.set(key, { profile, expiresAt: now + profile.ttlSeconds * 1000 });
    this.rememberCall(key, now);
    this.trim();
  }

  /**
   * Takes the profile a decision carried, if any. One this build cannot read is refused, and the old one goes too,
   * because the worker sent a new one only since the old one is out of date.
   */
  takeFromDecision(host: string, raw: unknown, now: number): 'none' | 'taken' | 'dropped' | 'refused' {
    const key = profileHostOf(host);
    if (raw === undefined || key === null) return 'none';

    if (raw === null) {
      this.held.delete(key);
      return 'dropped';
    }

    const profile = parseProfile(raw, this.reading);
    if (profile === null) {
      this.held.delete(key);
      return 'refused';
    }

    this.remember(key, profile, now);
    return 'taken';
  }

  /** True where the host has had no call for a minute: that request takes one, and claims the turn. */
  claimRefresh(host: string, now: number): boolean {
    const key = profileHostOf(host);
    if (key === null) return false;

    const last = this.lastCallAt.get(key);
    if (last !== undefined && now - last < PROFILE_REFRESH_MS) return false;

    return this.rememberCall(key, now);
  }

  /** The request that claimed the host's turn ended without a call, so the next one may claim it. */
  giveBackTurn(host: string): void {
    const key = profileHostOf(host);
    if (key !== null) this.lastCallAt.delete(key);
  }

  /** A call is being made, so the host's next refresh turn is a minute from now. */
  noteCall(host: string, now: number): void {
    const key = profileHostOf(host);
    if (key !== null) this.rememberCall(key, now);
  }

  /** A relay failed: the host's relay rules are skipped, as under `DNA_RELAY=false`, until the pause ends. */
  pauseRelays(host: string, now: number): void {
    const key = profileHostOf(host);
    if (key === null) return;

    this.relaysPausedUntil.delete(key);
    this.relaysPausedUntil.set(key, now + RELAY_PAUSE_MS);
    this.trim();
  }

  relaysPaused(host: string, now: number): boolean {
    const key = profileHostOf(host);
    if (key === null) return false;

    const until = this.relaysPausedUntil.get(key);
    if (until === undefined) return false;

    if (now < until) return true;

    this.relaysPausedUntil.delete(key);
    return false;
  }

  /**
   * False where remembering this call would forget another host's from the last minute. Past that many busy hosts every
   * request would otherwise find its host forgotten, claim a turn, and switch sampling off.
   */
  private rememberCall(key: string, now: number): boolean {
    const oldest = this.lastCallAt.entries().next().value;
    if (oldest !== undefined && !this.lastCallAt.has(key) && this.lastCallAt.size >= this.maxHosts) {
      if (now - oldest[1] < PROFILE_REFRESH_MS) return false;

      this.lastCallAt.delete(oldest[0]);
    }

    this.lastCallAt.delete(key);
    this.lastCallAt.set(key, now);
    return true;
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
