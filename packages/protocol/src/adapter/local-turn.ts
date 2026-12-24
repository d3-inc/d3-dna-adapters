import type { Profile } from '../types';
import type { AdapterSettings } from './adapter-settings';
import { localOutcome, type LocalOutcome, type RequestFacts } from './local-rules';
import type { ProfileStore } from './profile-store';

export interface LocalTurn {
  outcome: LocalOutcome;
  /** This request takes the host's once-a-minute call in place of its local block or relay. */
  refresh: boolean;
}

export interface LocalTurnInput {
  profiles: ProfileStore;
  host: string;
  profile: Profile | null;
  facts: RequestFacts;
  settings: Pick<AdapterSettings, 'localRules' | 'sampleRate' | 'chosenBySite'>;
  /** False when this build has no relay endpoint, or relay is switched off. */
  relays: boolean;
  now: number;
}

const NO_PROFILE: LocalTurn = { outcome: { kind: 'none' }, refresh: false };

/**
 * What the held profile decides before any call. A block or relay rule gives way to the call once a minute per host,
 * so a rule that matches too much is corrected; a relay rule also gives way while the host's relays are paused.
 */
export function takeLocalTurn({
  profiles,
  host,
  profile,
  facts,
  settings,
  relays,
  now,
}: LocalTurnInput): LocalTurn {
  if (profile === null) return NO_PROFILE;

  const outcome = localOutcome(profile, facts, {
    blocks: settings.localRules,
    siteSampleRate: settings.chosenBySite.sampleRate ? settings.sampleRate : null,
    relays: relays && !profiles.relaysPaused(host, now),
  });
  const ruled = outcome.kind === 'block' || outcome.kind === 'relay';
  return { outcome, refresh: ruled && profiles.claimRefresh(host, now) };
}
