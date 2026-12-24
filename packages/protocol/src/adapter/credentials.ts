import type { Profile } from '../types';
import { matchesRequest, type RequestFacts } from './local-rules';

/** Whether the request carries a credential the profile names, read the way local rules read it. */
export function presentsProfileCredential(profile: Profile | null, facts: RequestFacts): boolean {
  return (profile?.credentials ?? []).some((credential) => matchesRequest(credential, facts));
}
