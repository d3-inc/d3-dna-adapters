import type { Profile, RequestBody } from '../types';
import { matchesRequest, type RequestFacts } from './local-rules';

/** Raw bytes. A larger body is named as kept back, never cut: a cut one would parse as something else. */
export const SEND_BODY_MAX_BYTES = 1_048_576;

const BASE64_CHUNK = 0x8000;

export function profileAsksForBody(profile: Profile | null, facts: RequestFacts): boolean {
  return profile?.sendBody?.some((match) => matchesRequest(match, facts)) ?? false;
}

/** What the call says of the body. A site that keeps bodies back says so on every call, so DNA never asks in vain. */
export function requestBodyField(
  body: ArrayBuffer,
  { asked, allowed }: { asked: boolean; allowed: boolean }
): { body?: RequestBody } {
  if (!allowed) return { body: { omitted: 'site' } };

  if (!asked) return {};

  return {
    body: body.byteLength > SEND_BODY_MAX_BYTES ? { omitted: 'too-large' } : { base64: base64Of(body) },
  };
}

function base64Of(body: ArrayBuffer): string {
  const bytes = new Uint8Array(body);
  let binary = '';
  for (let at = 0; at < bytes.length; at += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(at, at + BASE64_CHUNK));
  }

  return btoa(binary);
}
