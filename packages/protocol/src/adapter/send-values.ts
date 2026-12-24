import type { ClientDecision, NamedValues, Profile } from '../types';
import { NO_VALUES } from './held-values';
import { isRecord } from './parse.utils';
import { isReadableCookie, isReadableHeader, PROFILE_LIMITS } from './profile';

/** The values a call carries: those the site always sends, those the profile names, and those an `again` asks for. */
export function valuesToSend(
  site: NamedValues,
  profile: Profile | null,
  again: NamedValues = NO_VALUES
): NamedValues {
  const sources: Partial<NamedValues>[] = [site, profile?.sendValues ?? {}, again];
  return {
    headers: sources.flatMap(({ headers = [] }) => headers),
    cookies: sources.flatMap(({ cookies = [] }) => cookies),
  };
}

/** What an `again` names. A name it may not ask for, or one past the limit, is left out and the call still goes. */
export function againAsksForValues(decision: ClientDecision): NamedValues {
  const { send, values } = decision.again as { send?: unknown; values?: unknown };
  if (!Array.isArray(send) || !send.includes('values') || !isRecord(values)) return NO_VALUES;

  return {
    headers: readableNames(values.headers, isReadableHeader),
    cookies: readableNames(values.cookies, isReadableCookie),
  };
}

function readableNames(raw: unknown, isReadable: (name: string) => boolean): string[] {
  if (!Array.isArray(raw)) return [];

  return raw
    .filter((name): name is string => typeof name === 'string' && isReadable(name))
    .slice(0, PROFILE_LIMITS.sendValues);
}
