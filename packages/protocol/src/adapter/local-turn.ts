import type { Profile } from '../types';
import type { AdapterSettings } from './adapter-settings';
import { localOutcome, type LocalOutcome, type RequestFacts } from './local-rules';
import type { ProfileStore } from './profile-store';
import { mayBeSkipped, sampleRateFor } from './sampling';

export interface LocalTurn {
  outcome: LocalOutcome;
  /** This request takes the host's once-a-minute call in place of its local block, its relay or its draw. */
  refresh: boolean;
}

export interface LocalTurnInput {
  profiles: ProfileStore;
  host: string;
  profile: Profile | null;
  request: Request;
  facts: RequestFacts;
  settings: Pick<AdapterSettings, 'localRules' | 'sampleRate' | 'chosenBySite'>;
  /** False when this build has no relay endpoint, or relay is switched off. */
  relays: boolean;
  now: number;
}

/**
 * What the held profile decides before any call. A block rule, a relay rule and a rate below 1 give way to the call
 * once a minute per host, so a profile that is out of date is replaced; a relay rule also gives way while the host's
 * relays are paused.
 */
export function takeLocalTurn({
  profiles,
  host,
  profile,
  request,
  facts,
  settings,
  relays,
  now,
}: LocalTurnInput): LocalTurn {
  const outcome: LocalOutcome =
    profile === null
      ? { kind: 'none' }
      : localOutcome(profile, facts, {
          blocks: settings.localRules,
          siteSampleRate: settings.chosenBySite.sampleRate ? settings.sampleRate : null,
          relays: relays && !profiles.relaysPaused(host, now),
        });
  return {
    outcome,
    refresh: mayTakeNoCall(request, outcome, settings.sampleRate) && profiles.claimRefresh(host, now),
  };
}

function mayTakeNoCall(request: Request, outcome: LocalOutcome, siteRate: number): boolean {
  if (outcome.kind === 'block' || outcome.kind === 'relay') return true;

  return mayBeSkipped(request, sampleRateFor(outcome, siteRate));
}
